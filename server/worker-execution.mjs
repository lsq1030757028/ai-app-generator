import { MaxTurnsExceededError } from '@openai/agents';
import { generateApplication, isIncompleteModelResponse, ModelCallCapacityError } from './runner/generate.mjs';
import { resolveJobToolchain } from './runner/isolation.mjs';
import { changeConfirmationPrefix, confirmsChange, specConversionQuestion } from './runner/contracts.mjs';

function answerText({ answer, confirmedDraft }) {
  if (!confirmedDraft) return answer;
  return [`已确认的规格目标：${confirmedDraft.goal}`, ...confirmedDraft.features.map((feature) => `必需功能：${feature}`),
    ...confirmedDraft.assumptions.map((assumption) => `已审阅的假设：${assumption}`)].join('\n');
}

const unfinished = '应用尚未达到可交付条件。你的需求和已有版本仍保留，可以检查过程记录并继续调整。';
const resourceLimit = /budget|Max turns/i;

export async function executeRun(job, { repository, dailyLimit, lifetime, generate = generateApplication }) {
  const epoch = job.lease_epoch;
  const interrupted = new AbortController();
  const signal = AbortSignal.any([lifetime, interrupted.signal, AbortSignal.timeout(180_000)]);
  const heartbeat = setInterval(() => {
    try {
      if (!repository.heartbeat(job.id, epoch)) interrupted.abort();
    } catch {
      interrupted.abort();
    }
  }, 2500);
  const fail = (reason, code) => {
    if (resourceLimit.test(reason)) {
      repository.event(job.id, epoch, 'run.execution_stopped', { category: 'resource_limit' });
      repository.fail(job.id, epoch, unfinished, code ?? 'resource_limit');
    } else repository.fail(job.id, epoch, reason, code);
  };
  try {
    const baseline = repository.baseline(job);
    const answers = repository.answers(job.id);
    const latest = answers.at(-1);
    const confirmedDraft = answers.findLast(({ confirmedDraft }) => confirmedDraft)?.confirmedDraft;
    const instruction = answers.length ? JSON.stringify({ original: job.instruction,
      clarificationAnswers: answers.map(({ question_id, question, ...entry }) => ({ question_id, question, answer: answerText(entry) })) }) : job.instruction;
    const changeApproval = answers.findLast(({ question }) => question?.startsWith(changeConfirmationPrefix));
    const statedRemoval = baseline.project.selectedVersionId && job.instruction.split(/[.!?。！？\n]/u).some((sentence) =>
      /^(?:(?:please\s+)?(?:only\s+)?(?:remove|delete|drop|disable)\b|(?:请\s*)?(?:仅|只)?(?:移除|删除|去掉))/iu.test(sentence.trim()));
    const explicitChangeConfirmation = changeApproval
      ? !confirmsChange(changeApproval.answer) ? 'rejected' : changeApproval.approvalPlan ? 'confirmed' : 'required'
      : statedRemoval || /ask (?:me )?for confirmation before|先确认再|先.{0,10}确认.{0,10}再/i.test(job.instruction) ? 'required' : undefined;
    const conversionApproval = answers.findLast(({ question }) => question === specConversionQuestion);
    const approvedPlan = explicitChangeConfirmation === 'confirmed' ? changeApproval.approvalPlan
      : conversionApproval?.answer.trim() === '确认转换' ? conversionApproval.approvalPlan : undefined;
    const wantsPresentation = /\bpptx\b|PowerPoint|演示文稿|幻灯片/i.test(instruction) && /\bexport\b|\bdownload\b|导出|下载/i.test(instruction);
    const onEvent = (kind, payload) => {
      if (kind !== 'workspace.changed') repository.event(job.id, epoch, kind, payload);
    };
    const result = await generate({
      instruction, originalInstruction: job.instruction, baseFiles: baseline.files, previousPlan: baseline.previousPlan,
      userAnswers: answers.filter(({ confirmedDraft }) => !confirmedDraft).map(({ answer }) => answer),
      projectFacts: baseline.project, acceptedPlan: baseline.plan, approvedPlan, signal,
      modelProfile: repository.models?.runModel(job.id),
      confirmedDraft, priorDraft: latest?.confirmedDraft ? undefined : latest?.draft,
      readOnly: baseline.readOnly,
      conversionAnswer: conversionApproval?.approvalPlan ? conversionApproval.answer.trim() : undefined,
      explicitChangeConfirmation,
      previousExport: baseline.previousExport,
      allowExportRemoval: /(?:remove|delete|disable) (?:the )?(?:pptx|export)|(?:取消|移除|删除).{0,8}(?:PPTX|导出)/i.test(job.instruction),
      enableSpecs: Boolean(baseline.baseRepresentation || baseline.previousExport) ||
        (process.env.APP_GENERATION_APPSPEC === '1' && (!baseline.project.selectedVersionId || wantsPresentation)),
      baseRepresentation: baseline.baseRepresentation,
      specCheckpoint: baseline.specCheckpoint,
      readBaseArtifact: baseline.readBaseArtifact,
      checkpointSpec: (checkpoint) => repository.checkpointAppSpec(job.id, epoch, checkpoint),
      reserve: (item) => repository.reserve(job.id, epoch, item, dailyLimit),
      onPlan: async (plan) => {
        const toolchain = await resolveJobToolchain(baseline.toolchain, { signal });
        repository.savePlan(job.id, epoch, plan, toolchain);
        return toolchain;
      },
      onCheckpoint: (checkpoint) => repository.checkpoint(job.id, epoch, checkpoint),
      findToolReceipt: (callId, inputDigest) => repository.toolReceipt(job.id, epoch, callId, inputDigest),
      sourceBuild: baseline.sourceBuild,
      sourceDraftRestored: baseline.sourceDraftRestored,
      sourceBuildLimit: baseline.sourceBuildLimit,
      sourceVerification: baseline.sourceVerification,
      retryEvidence: baseline.retryEvidence,
      onSourceBuild: (candidate) => repository.saveSourceBuild(job.id, epoch, candidate),
      onEvent,
    });
    signal.throwIfAborted();
    if (result.status === 'needs_clarification') {
      repository.requestClarification(job.id, epoch, result.question, result.approvalPlan, { suggestion: result.suggestion, draft: result.draft });
    } else if (result.status === 'ready') {
      onEvent('run.progress', { phase: 'delivery', state: 'started' });
      repository.commit(job.id, epoch, result);
    } else if (result.status === 'source_unverified') {
      if (!repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit, { verificationGrowthOnly: true })) {
        repository.fail(job.id, epoch, unfinished, result.code ?? 'verification_failed');
      }
    } else if (result.status === 'inspected' || result.status === 'lifecycle') {
      repository.finishWithoutVersion(job.id, epoch, result);
    } else fail(result.reason, result.code);
  } catch (error) {
    if (!lifetime.aborted && !interrupted.signal.aborted) {
      try {
        if (error instanceof ModelCallCapacityError) {
          if (repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit, { cachedBuildOnly: true })) return;
          if (repository.deferForDailyCapacity(job.id, epoch, dailyLimit)) return;
        }
        if (isIncompleteModelResponse(error)) {
          if (repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit, { incompleteAfterModelCalls: job.used_model_calls })) return;
          repository.event(job.id, epoch, 'run.execution_stopped', { category: 'model_incomplete' });
          repository.fail(job.id, epoch, '模型响应在生成过程中中断。已保留原需求和当前可用版本。', 'model_incomplete');
          return;
        }
        if ((error instanceof MaxTurnsExceededError || signal.aborted) &&
          repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit)) return;
        const reason = signal.aborted ? 'Run exceeded its time budget' : typeof error.status === 'number'
          ? '模型服务请求失败。请在模型设置中检测 Key 后重试。'
          : String(error.message).replace(/\bsk-[\w-]{6,}/gu, '[redacted]').slice(0, 280);
        const code = error instanceof ModelCallCapacityError ? 'resource_limit' : signal.aborted ? 'timeout'
          : error instanceof MaxTurnsExceededError ? 'resource_limit' : typeof error.status === 'number' ? 'model_request_failed' : undefined;
        fail(reason, code);
      } catch (storageError) {
        if (storageError.statusCode !== 409) throw storageError;
      }
    }
  } finally {
    clearInterval(heartbeat);
  }
}

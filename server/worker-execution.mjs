import { MaxTurnsExceededError } from '@openai/agents';
import { generateApplication } from './runner/generate.mjs';
import { isIncompleteModelResponse, withModelRunDiagnostics } from './model-provider.mjs';
import { resolveJobToolchain } from './runner/isolation.mjs';
import { changeConfirmationPrefix, confirmsChange, specConversionQuestion } from './runner/contracts.mjs';
import { ModelCallCapacityError, RunFailure } from './runner/run-failure.mjs';

function answerText({ answer, confirmedDraft }) {
  if (!confirmedDraft) return answer;
  return [`已确认的规格目标：${confirmedDraft.goal}`, ...confirmedDraft.features.map((feature) => `必需功能：${feature}`),
    ...confirmedDraft.assumptions.map((assumption) => `已审阅的假设：${assumption}`)].join('\n');
}

const unfinished = '应用尚未达到可交付条件。你的需求和已有版本仍保留，可以检查过程记录并继续调整。';
const internalFailure = '生成任务遇到内部异常。原需求和已有版本已保留。';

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
  const fail = (reason, code = 'internal_error', missingCapabilities) => {
    if (code === 'resource_limit' || code === 'model_incomplete') {
      repository.event(job.id, epoch, 'run.execution_stopped', { category: code });
    }
    repository.fail(job.id, epoch, code === 'resource_limit' ? unfinished : reason || internalFailure, code, missingCapabilities);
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
    const result = await withModelRunDiagnostics({ runId: job.id, leaseEpoch: epoch }, () => generate({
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
        let toolchain;
        try {
          toolchain = await resolveJobToolchain(baseline.toolchain, { signal });
        } catch {
          signal.throwIfAborted();
          throw new RunFailure('build_environment_unavailable', '暂时无法启动构建环境。需求已保留，可以重试。');
        }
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
    }));
    signal.throwIfAborted();
    if (result.status === 'needs_clarification') {
      repository.requestClarification(job.id, epoch, result.question, result.approvalPlan, { suggestion: result.suggestion, draft: result.draft });
    } else if (result.status === 'ready') {
      onEvent('run.progress', { phase: 'delivery', state: 'started' });
      try {
        repository.commit(job.id, epoch, result);
      } catch (error) {
        throw new RunFailure(error.statusCode === 409 ? 'delivery_conflict' : 'delivery_failed',
          error.statusCode === 409 ? '交付时项目或运行状态发生变化，请重新核对版本。' : '应用已生成，保存交付版本失败。');
      }
    } else if (result.status === 'source_unverified') {
      if (!repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit, { verificationGrowthOnly: true })) {
        fail(unfinished, result.code ?? 'verification_failed');
      }
    } else if (result.status === 'inspected' || result.status === 'lifecycle') {
      repository.finishWithoutVersion(job.id, epoch, result);
    } else fail(result.reason, result.code, result.missingCapabilities);
  } catch (error) {
    if (!lifetime.aborted && !interrupted.signal.aborted) {
      try {
        if (error instanceof ModelCallCapacityError) {
          if (repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit, { cachedBuildOnly: true })) return;
          if (repository.deferForDailyCapacity(job.id, epoch, dailyLimit)) return;
        }
        if (isIncompleteModelResponse(error)) {
          if (repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit, { incompleteAfterModelCalls: job.used_model_calls })) return;
          fail('模型响应在生成过程中中断。已保留原需求和当前可用版本。', 'model_incomplete');
          return;
        }
        if ((error instanceof MaxTurnsExceededError || signal.aborted) &&
          repository.continueSourceRun(job.id, epoch, job.checkpoint_digest, dailyLimit)) return;
        if (signal.aborted) fail('本轮运行超时。已保留需求和运行进展。', 'timeout');
        else if (error instanceof MaxTurnsExceededError) fail(unfinished, 'resource_limit');
        else if (error instanceof RunFailure) fail(error.message, error.code);
        else fail(internalFailure, 'internal_error');
      } catch (storageError) {
        if (storageError.statusCode !== 409) throw storageError;
      }
    }
  } finally {
    clearInterval(heartbeat);
  }
}

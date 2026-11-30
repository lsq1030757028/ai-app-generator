import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaxTurnsExceededError, ModelBehaviorError } from '@openai/agents';
import { digest } from '../server/runner/contracts.mjs';
import { generateApplication, ModelCallCapacityError } from '../server/runner/generate.mjs';
import { unsupportedAppScope } from '../server/runner/spec-draft.mjs';
import { openRepository } from '../server/storage/repository.mjs';
import { executeRun } from '../server/worker-execution.mjs';

const pythonRequest = '我想要一个能在网页里执行代码的python云端IDE';
const preflightEvents = [];
const blocked = await generateApplication({ instruction: pythonRequest,
  reserve() { throw new Error('Missing runtime must be checked before calling the model'); },
  onPlan() { throw new Error('Missing runtime must be checked before accepting a plan'); },
  onEvent(kind, payload) { preflightEvents.push({ kind, payload }); } });
assert.equal(blocked.code, 'runtime_unsupported');
assert.match(blocked.reason, /当前预览不提供 Python 运行环境/u);
assert.equal(preflightEvents.at(-1).kind, 'requirements.adjustment_required');
for (const text of ['做个只编辑并导出 Python 脚本的工具，不需要执行 Python', '做个报名名单，运行分组筛选', 'An editor without a Python runtime',
  '做个教程页面，教初学者如何运行 Python 脚本，页面只显示文字和示例代码', '移除运行 Python 脚本的按钮，保留编辑器',
  '归档这个运行 Python 的项目', '做个用于记录 Python 解释器版本的离线清单', '做个静态页面介绍在浏览器中运行 Python 的原理',
  'Build a static guide that explains the steps to run Python in a browser']) {
  assert.equal(unsupportedAppScope([text]).some(({ id }) => id === 'python_execution'), false, text);
}
for (const text of ['点击运行后在浏览器内 Python 运行时执行，捕获标准输出与异常',
  'Build a web IDE that can run user-supplied Python code in the browser']) {
  assert.equal(unsupportedAppScope([text]).some(({ id }) => id === 'python_execution'), true, text);
}

const directory = mkdtempSync(join(tmpdir(), 'appgen-continuation-'));
let repository = openRepository(directory);
const owner = repository.createSession();
const project = repository.createProject(owner, 'PPT 提案和恢复');
const task = repository.enqueue(owner, project.id, {
  requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: '我想要做一个PPT工具',
});
const first = repository.claim();
const suggestion = '请你给一份符合本机范围的规格，说明主要功能和默认假设。';
repository.requestClarification(first.id, first.lease_epoch, '请问这个工具给谁使用？', undefined, { suggestion });
const firstQuestion = repository.run(owner, task.id);
assert.equal(repository.events(owner, task.id, 0).at(-1).payload.suggestion, suggestion);
const confirmation = JSON.stringify({ kind: 'confirm-spec-draft', goal: 'PPT 工具', features: ['添加标题', '导出 PPTX'], assumptions: [] });
assert.throws(() => repository.answer(owner, task.id, { questionId: firstQuestion.question_id, requestId: randomUUID(), answer: confirmation }), { statusCode: 409 });
repository.answer(owner, task.id, { questionId: firstQuestion.question_id, requestId: randomUUID(), answer: '你给一份规格' });

const second = repository.claim();
const draft = { goal: '制作可以导出的演示稿', features: ['编辑标题和正文'], assumptions: ['初版在内存中工作'],
  evidence: [{ statement: '我想要做一个PPT工具', source: 'user' }] };
repository.requestClarification(second.id, second.lease_epoch, '请审阅规格草案。', undefined, { draft });
assert.deepEqual(repository.events(owner, task.id, 0).at(-1).payload.draft, draft);
const draftQuestion = repository.run(owner, task.id);
const answer = { questionId: draftQuestion.question_id, requestId: randomUUID(), answer: confirmation };
repository.answer(owner, task.id, answer);
repository.answer(owner, task.id, answer);
assert.equal(repository.answers(task.id).length, 2);
assert.equal(repository.answers(task.id).at(-1).confirmedDraft.features[1], '导出 PPTX');

const running = repository.claim();
const plan = { route: 'source', digest: digest('frozen acceptance'), goal: 'PPT 工具', cases: [{ id: 'R1' }] };
const files = { 'src/main.tsx': 'export const ppt = true;' };
const revision = digest(files);
repository.savePlan(task.id, running.lease_epoch, plan);
assert.equal(repository.continueSourceRun(task.id, running.lease_epoch, running.checkpoint_digest, 20), false);
repository.checkpoint(task.id, running.lease_epoch, { files, revision, previousRevision: digest({}) });
assert.equal(repository.reserve(task.id, running.lease_epoch, 'model', 20), true);
assert.equal(repository.continueSourceRun(task.id, running.lease_epoch, running.checkpoint_digest, 20), true);
assert.equal(repository.run(owner, task.id).status, 'queued');
assert.equal(repository.project(owner, project.id).head_version_id, null);
assert.throws(() => repository.continueSourceRun(task.id, running.lease_epoch, running.checkpoint_digest, 20), { statusCode: 409 });
repository.close();

repository = openRepository(directory);
const continued = repository.claim();
assert.equal(continued.id, task.id);
assert.ok(continued.lease_epoch > running.lease_epoch);
assert.equal(continued.used_model_calls, 1);
assert.deepEqual(repository.baseline(continued).files, files);
assert.deepEqual(repository.baseline(continued).plan, plan);
assert.equal(repository.continueSourceRun(task.id, continued.lease_epoch, continued.checkpoint_digest, 20), false);
assert.deepEqual(repository.events(owner, task.id, 0).filter(({ kind }) => kind === 'run.progress').map(({ payload }) => [payload.phase, payload.state]),
  [['generation', 'continuing']]);

const lifetime = new AbortController().signal;
const artifact = { 'index.html': '<p>Verified presentation</p>', 'app.js': '' };
const build = { status: 'built', artifact, artifactDigest: digest(artifact), sourceDigest: revision, configDigest: digest('pinned config') };
const verified = { status: 'verified', artifactDigest: build.artifactDigest, requirementsDigest: plan.digest, results: [{ id: 'R1', passed: true }] };
const capacityRepository = openRepository(mkdtempSync(join(tmpdir(), 'appgen-cached-capacity-')));
const capacityOwner = capacityRepository.createSession();
const capacityProject = capacityRepository.createProject(capacityOwner, 'Cached application');
const capacityRun = capacityRepository.enqueue(capacityOwner, capacityProject.id, {
  requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: 'Verify a completed build',
});
const capacityJob = capacityRepository.claim();
capacityRepository.savePlan(capacityRun.id, capacityJob.lease_epoch, plan);
capacityRepository.checkpoint(capacityRun.id, capacityJob.lease_epoch, { files, revision, previousRevision: digest({}) });
capacityRepository.saveSourceBuild(capacityRun.id, capacityJob.lease_epoch, build);
assert.equal(capacityRepository.runSnapshot(capacityOwner, capacityRun.id).draft.canContinue, false);
assert.throws(() => capacityRepository.issueDraftTicket(capacityOwner, capacityRun.id, digest('older candidate')), { statusCode: 409 });
assert.throws(() => capacityRepository.draftSource(capacityOwner, capacityRun.id, digest('older source')), { statusCode: 409 });
const activeTicket = capacityRepository.issueDraftTicket(capacityOwner, capacityRun.id, build.artifactDigest);
for (let i = 0; i < 20; i += 1) assert.equal(capacityRepository.reserve(capacityRun.id, capacityJob.lease_epoch, 'model', 60), true);
await executeRun(capacityJob, { repository: capacityRepository, dailyLimit: 60, lifetime,
  generate() { throw new ModelCallCapacityError(); } });
assert.equal(capacityRepository.run(capacityOwner, capacityRun.id).status, 'queued');
assert.deepEqual(capacityRepository.ticketArtifact(activeTicket.token), artifact);
assert.equal(capacityRepository.runSnapshot(capacityOwner, capacityRun.id).draft.artifactDigest, build.artifactDigest);
const verificationOnly = capacityRepository.claim();
assert.equal(verificationOnly.used_model_calls, 20);
assert.equal(capacityRepository.baseline(verificationOnly).sourceBuild.artifactDigest, build.artifactDigest);
assert.equal(capacityRepository.continueSourceRun(capacityRun.id, verificationOnly.lease_epoch, revision, 60, { cachedBuildOnly: true }), false);
capacityRepository.close();

const priorCredential = process.env.DEEPSEEK_API_KEY;
const progressEvents = [];
try {
  process.env.DEEPSEEK_API_KEY = 'cache-test-no-provider-call';
  const cached = await generateApplication({ instruction: 'Resume the cached verified candidate', originalInstruction: 'Resume the cached verified candidate',
    acceptedPlan: plan, baseFiles: files, sourceBuild: build, sourceVerification: verified,
    reserve() { throw new Error('An already verified candidate has no generation work'); },
    onEvent(kind, payload) { progressEvents.push({ kind, payload }); } });
  assert.equal(cached.status, 'ready');
  assert.deepEqual(progressEvents, []);
} finally {
  if (priorCredential === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = priorCredential;
}
repository.saveSourceBuild(task.id, continued.lease_epoch, build);
repository.event(task.id, continued.lease_epoch, 'verification.completed', {
  status: 'check_failed', artifactDigest: build.artifactDigest, requirementsDigest: plan.digest, results: [{ id: 'R1', passed: false }],
});
assert.deepEqual(repository.baseline(continued).retryEvidence.verification.results, [{ id: 'R1', passed: false }]);
await executeRun(continued, { repository, dailyLimit: 20, lifetime, async generate({ sourceBuild, acceptedPlan, confirmedDraft, instruction }) {
  assert.deepEqual(sourceBuild, build);
  assert.deepEqual(acceptedPlan, plan);
  assert.deepEqual(confirmedDraft.features, ['添加标题', '导出 PPTX']);
  assert.match(JSON.parse(instruction).clarificationAnswers.at(-1).answer, /必需功能：导出 PPTX/);
  throw new MaxTurnsExceededError('Max turns (10) exceeded');
} });
assert.equal(repository.run(owner, task.id).status, 'failed');
assert.doesNotMatch(repository.events(owner, task.id, 0).at(-1).payload.reason, /budget|Max turns/iu);
assert.equal(repository.project(owner, project.id).head_version_id, null);

assert.deepEqual(repository.runSnapshot(owner, task.id).draft, {
  artifactDigest: build.artifactDigest, sourceDigest: revision, expectedHeadVersionId: null, canContinue: true,
});
const otherOwner = repository.createSession();
assert.throws(() => repository.issueDraftTicket(otherOwner, task.id), { statusCode: 404 });
assert.throws(() => repository.draftSource(otherOwner, task.id), { statusCode: 404 });
assert.deepEqual(repository.draftSource(owner, task.id), files);
const draftTicket = repository.issueDraftTicket(owner, task.id);
assert.deepEqual(repository.ticketArtifact(draftTicket.token), artifact);
repository.setArchived(owner, project.id, true);
assert.throws(() => repository.ticketArtifact(draftTicket.token), { statusCode: 404 });
assert.equal(repository.runSnapshot(owner, task.id).draft, undefined);
repository.setArchived(owner, project.id, false);
assert.throws(() => repository.ticketArtifact(draftTicket.token), { statusCode: 404 });
const reopenedDraft = repository.issueDraftTicket(owner, task.id);
const resumeDraft = repository.enqueue(owner, project.id, {
  requestId: randomUUID(), retryOfRunId: task.id, sourceBaseVersionId: null, expectedHeadVersionId: null,
  instruction: repository.run(owner, task.id).instruction,
});
const draftJob = repository.claim();
assert.equal(draftJob.id, resumeDraft.id);
assert.deepEqual(repository.baseline(draftJob).plan, plan);
assert.deepEqual(repository.baseline(draftJob).files, files);
assert.deepEqual(repository.answers(resumeDraft.id), repository.answers(task.id));
assert.deepEqual(repository.ticketArtifact(reopenedDraft.token), artifact);
await executeRun(draftJob, { repository, dailyLimit: 20, lifetime, async generate() { throw new Error('Retry failed before verification'); } });
assert.deepEqual(repository.runSnapshot(owner, resumeDraft.id).draft, repository.runSnapshot(owner, task.id).draft);
const retryAgain = repository.enqueue(owner, project.id, {
  requestId: randomUUID(), retryOfRunId: resumeDraft.id, sourceBaseVersionId: null, expectedHeadVersionId: null,
  instruction: repository.run(owner, task.id).instruction,
});
await executeRun(repository.claim(), { repository, dailyLimit: 20, lifetime, async generate({ confirmedDraft }) {
  assert.deepEqual(confirmedDraft.features, ['添加标题', '导出 PPTX']);
  throw new Error('Second retry failed before verification');
} });
assert.deepEqual(repository.ticketArtifact(repository.issueDraftTicket(owner, retryAgain.id).token), artifact);
assert.equal(repository.project(owner, project.id).head_version_id, null);

const next = repository.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: '以同一个任务接续' });
await executeRun(repository.claim(), { repository, dailyLimit: 20, lifetime, async generate({ onCheckpoint, reserve }) {
  repository.savePlan(next.id, 1, plan);
  assert.equal(reserve('model'), true);
  await onCheckpoint({ files, revision, previousRevision: digest({}) });
  throw new MaxTurnsExceededError('Max turns (10) exceeded');
} });
assert.equal(repository.run(owner, next.id).status, 'queued');
await executeRun(repository.claim(), { repository, dailyLimit: 20, lifetime, async generate({ acceptedPlan, baseFiles }) {
  assert.deepEqual(acceptedPlan, plan);
  assert.deepEqual(baseFiles, files);
  const verification = { status: 'verified', artifactDigest: build.artifactDigest, requirementsDigest: plan.digest, results: [{ id: 'R1', passed: true }] };
  return { status: 'ready', files, plan, build, verification, summary: 'PPT 工具' };
} });
assert.equal(repository.run(owner, next.id).status, 'succeeded');
assert.ok(repository.project(owner, project.id).head_version_id);
assert.deepEqual(repository.events(owner, next.id, 0).filter(({ kind }) => kind === 'run.progress').map(({ payload }) => [payload.phase, payload.state]),
  [['generation', 'continuing'], ['delivery', 'started'], ['delivery', 'completed']]);

const previousHead = repository.project(owner, project.id).head_version_id;
const recover = repository.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: previousHead,
  expectedHeadVersionId: previousHead, instruction: '从已有检查点恢复未完成的模型执行' });
const start = repository.claim();
const changedFiles = { 'src/main.tsx': 'export const ppt = 2;' };
const changedRevision = digest(changedFiles);
repository.savePlan(recover.id, start.lease_epoch, plan);
repository.checkpoint(recover.id, start.lease_epoch, { files: changedFiles, revision: changedRevision, previousRevision: revision });
assert.equal(repository.continueSourceRun(recover.id, start.lease_epoch, start.checkpoint_digest, 20), true);
const interruptedModel = () => new ModelBehaviorError('OpenAI Responses request ended with unsuccessful terminal state "response.incomplete".');
const firstModelAttempt = repository.claim();
await executeRun(firstModelAttempt, { repository, dailyLimit: 20, lifetime, async generate({ acceptedPlan, baseFiles, reserve }) {
  assert.deepEqual(acceptedPlan, plan);
  assert.deepEqual(baseFiles, changedFiles);
  assert.equal(reserve('model'), true);
  throw interruptedModel();
} });
assert.equal(repository.run(owner, recover.id).status, 'queued');
assert.equal(repository.project(owner, project.id).head_version_id, previousHead);
assert.throws(() => repository.event(recover.id, firstModelAttempt.lease_epoch, 'stale', {}), { statusCode: 409 });
repository.close();
repository = openRepository(directory);
const sameCheckpoint = repository.claim();
assert.equal(sameCheckpoint.id, recover.id);
assert.equal(sameCheckpoint.checkpoint_digest, changedRevision);
assert.equal(sameCheckpoint.used_model_calls, 1);
await executeRun(sameCheckpoint, { repository, dailyLimit: 20, lifetime, async generate({ reserve }) {
  assert.equal(reserve('model'), true);
  throw interruptedModel();
} });
assert.equal(repository.run(owner, recover.id).status, 'failed');
assert.equal(repository.events(owner, recover.id, 0).at(-1).payload.code, 'model_incomplete');
assert.equal(repository.project(owner, project.id).head_version_id, previousHead);
assert.doesNotMatch(repository.events(owner, recover.id, 0).at(-1).payload.reason, /response\.incomplete|OpenAI/iu);
assert.deepEqual(repository.events(owner, recover.id, 0).filter(({ kind, payload }) => kind === 'run.progress' && payload.cause === 'model_incomplete')
  .map(({ payload }) => payload), [{ phase: 'generation', state: 'continuing', checkpointDigest: changedRevision, cause: 'model_incomplete' }]);

const neverStaged = repository.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: previousHead,
  expectedHeadVersionId: previousHead, instruction: '未建立检查点时不重试' });
const unstaged = repository.claim();
repository.savePlan(neverStaged.id, unstaged.lease_epoch, plan);
await executeRun(unstaged, { repository, dailyLimit: 20, lifetime, async generate({ reserve }) {
  assert.equal(reserve('model'), true);
  throw interruptedModel();
} });
assert.equal(repository.run(owner, neverStaged.id).status, 'failed');
assert.doesNotMatch(repository.events(owner, neverStaged.id, 0).at(-1).payload.reason, /response\.incomplete|OpenAI/iu);

const capped = repository.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: previousHead,
  expectedHeadVersionId: previousHead, instruction: '没有可用构建时不重试' });
const exhausted = repository.claim();
repository.savePlan(capped.id, exhausted.lease_epoch, plan);
repository.checkpoint(capped.id, exhausted.lease_epoch, { files: changedFiles, revision: changedRevision, previousRevision: revision });
await executeRun(exhausted, { repository, dailyLimit: 20, lifetime, async generate({ reserve }) {
  assert.equal(reserve('model'), true);
  for (let i = 0; i < 3; i += 1) assert.equal(reserve('build'), true);
  throw interruptedModel();
} });
assert.equal(repository.run(owner, capped.id).status, 'failed');
assert.equal(repository.events(owner, capped.id, 0).some(({ payload }) => payload?.cause === 'model_incomplete'), false);
assert.equal(repository.project(owner, project.id).head_version_id, previousHead);
repository.close();
console.log('PASS persisted draft, confirmation identity, restart, cached diagnostics, bounded worker continuation, incomplete model recovery and verified commit');

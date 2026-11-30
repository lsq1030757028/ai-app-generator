import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaxTurnsExceededError } from '@openai/agents';
import { digest } from '../server/runner/contracts.mjs';
import { previewEntryReceipt, previewVerifier } from '../server/runner/preview-entry.mjs';
import { openRepository } from '../server/storage/repository.mjs';
import { executeRun } from '../server/worker-execution.mjs';

const lifetime = new AbortController().signal;
const plan = { digest: digest('original six frozen cases'), route: 'source', goal: 'A six-check application',
  cases: Array.from({ length: 6 }, (_, index) => ({ id: `case-${index + 1}` })) };
const fileSet = (value) => ({ 'src/main.tsx': `export const sample = ${JSON.stringify(value)};` });

async function fixture(progress, { finish, otherDigest, repeat, modelCalls = 16 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'appgen-verification-growth-'));
  let repository = openRepository(directory);
  const owner = repository.createSession();
  const project = repository.createProject(owner, 'Repair only when frozen verification progresses');
  const task = repository.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: null,
    expectedHeadVersionId: null, instruction: 'Complete the existing application.' });
  const first = repository.claim();
  repository.savePlan(task.id, first.lease_epoch, plan);
  const loadReport = async ({ onCheckpoint, onSourceBuild, onEvent, reserve }, previousRevision, value, passes, requirementsDigest = plan.digest, repeatedArtifact) => {
    const files = fileSet(value);
    const revision = digest(files);
    await onCheckpoint({ files, revision, previousRevision });
    assert.equal(reserve('build'), true);
    const artifact = repeatedArtifact ?? { 'index.html': `<main>${value}</main>`, 'app.js': '' };
    const build = { status: 'built', sourceDigest: revision, artifact, artifactDigest: digest(artifact), configDigest: digest('test config') };
    await onSourceBuild(build);
    onEvent('build.completed', { artifactDigest: build.artifactDigest });
    const report = { status: passes.length === plan.cases.length ? 'verified' : 'check_failed', artifactDigest: build.artifactDigest,
      requirementsDigest, verifier: previewVerifier, preview: previewEntryReceipt(artifact),
      results: plan.cases.map(({ id }, index) => ({ id, passed: passes.includes(index) })) };
    onEvent('verification.completed', report);
    return { revision, files, build, report };
  };
  let last;
  await executeRun(first, { repository, dailyLimit: 100, lifetime, async generate(args) {
    for (let i = 0; i < modelCalls; i++) assert.equal(args.reserve('model'), true);
    for (const [index, passes] of progress.entries()) {
      last = await loadReport(args, last?.revision ?? digest({}), `candidate-${index}`, passes,
        otherDigest && index === progress.length - 1 ? digest('another frozen acceptance') : plan.digest,
        repeat && index === progress.length - 1 ? last.build.artifact : undefined);
    }
    if (finish === 'ordinary-return') return { status: 'source_unverified', reason: 'No current candidate passed all frozen checks' };
    throw new MaxTurnsExceededError('Max turns (10) exceeded');
  } });
  const current = () => repository.run(owner, task.id);
  const continued = () => repository.events(owner, task.id, 0).filter(({ kind, payload }) => kind === 'run.progress' && payload.state === 'continuing');
  return { get repository() { return repository; }, current, continued, task, first, project, owner, last, loadReport,
    restart() { repository.close(); repository = openRepository(directory); } };
}

const actual = await fixture([[], [1, 2, 4], [0, 1, 2, 4, 5]]);
assert.equal(actual.current().status, 'queued');
assert.equal(actual.current().used_builds, 3);
assert.equal(actual.continued().length, 1);
assert.equal(actual.continued()[0].payload.cause, 'verification_growth');
assert.equal(actual.repository.project(actual.owner, actual.project.id).head_version_id, null);
assert.throws(() => actual.repository.continueSourceRun(actual.task.id, actual.first.lease_epoch, null, 100), { statusCode: 409 });
actual.restart();
const resumed = actual.repository.claim();
assert.equal(resumed.id, actual.task.id);
assert.equal(resumed.used_model_calls, 16);
await executeRun(resumed, { repository: actual.repository, dailyLimit: 100, lifetime, async generate(args) {
  assert.deepEqual(args.baseFiles, actual.last.files);
  assert.deepEqual(args.acceptedPlan, plan);
  assert.deepEqual(args.retryEvidence.verification, actual.last.report);
  assert.equal(args.sourceBuildLimit, 1);
  const fixed = await actual.loadReport(args, actual.last.revision, 'repair-last-failure', [0, 1, 2, 3, 4, 5]);
  assert.equal(args.reserve('build'), false);
  return { status: 'ready', plan, files: fixed.files, build: fixed.build, verification: fixed.report, summary: 'Delivered actual repairs' };
} });
assert.equal(actual.current().status, 'succeeded');
assert.equal(actual.current().used_builds, 4);
assert.equal(actual.continued().length, 1);
actual.repository.close();

const improving = await fixture([[], [0], [0, 1]], { finish: 'ordinary-return' });
assert.equal(improving.current().status, 'queued');
const repair = improving.repository.claim();
await executeRun(repair, { repository: improving.repository, dailyLimit: 100, lifetime, async generate(args) {
  const next = await improving.loadReport(args, improving.last.revision, 'retains-and-improves', [0, 1, 2]);
  assert.equal(args.reserve('build'), false);
  return { status: 'source_unverified', reason: next.report.status };
} });
assert.equal(improving.current().status, 'queued');
assert.equal(improving.continued().length, 2);
const stalled = improving.repository.claim();
await executeRun(stalled, { repository: improving.repository, dailyLimit: 100, lifetime, async generate(args) {
  assert.equal(args.sourceBuildLimit, 1);
  return { status: 'source_unverified', reason: 'No additional observation' };
} });
assert.equal(improving.current().status, 'failed');
assert.equal(improving.continued().length, 2);
improving.repository.close();

for (const [passes, settings] of [
  [[[], [0, 1, 2], [0, 1, 2]], {}],
  [[[], [0, 1, 2], [1, 2, 3, 4]], {}],
  [[[], [0, 1], [0, 1, 2]], { otherDigest: true }],
  [[[], [0, 1], [0, 1, 2]], { repeat: true }],
  [[[], [0, 1], [0, 1, 2]], { modelCalls: 20 }],
]) {
  const blocked = await fixture(passes, settings);
  assert.equal(blocked.current().status, 'failed');
  assert.equal(blocked.continued().length, 0);
  assert.equal(blocked.repository.project(blocked.owner, blocked.project.id).head_version_id, null);
  blocked.repository.close();
}
console.log('PASS one persisted same-task build per strict frozen verification improvement, restart, no regression, replay, stale lease or hard-cap bypass');

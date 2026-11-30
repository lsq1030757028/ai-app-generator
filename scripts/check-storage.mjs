import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeApprovalQuestion, changeConfirmationPrefix, confirmsChange, digest } from '../server/runner/contracts.mjs';
import { openRepository } from '../server/storage/repository.mjs';

let time = Date.now();
const directory = mkdtempSync(join(tmpdir(), 'app-generation-storage-'));
const original = openRepository(directory, () => time);
const owner = original.createSession();
const stranger = original.createSession();
const project = original.createProject(owner, 'Version and recovery smoke');
assert.throws(() => original.project(stranger, project.id), { statusCode: 404 });

const initialInput = { requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: 'Generate a calculator' };
const initial = original.enqueue(owner, project.id, initialInput);
assert.equal(original.enqueue(owner, project.id, initialInput).id, initial.id);
assert.throws(() => original.enqueue(owner, project.id, { ...initialInput, instruction: 'Different input' }), { statusCode: 409 });
const attempt = original.claim(1000);
original.requestClarification(attempt.id, attempt.lease_epoch, 'What currency?');
const waiting = original.run(owner, initial.id);
const answer = { requestId: randomUUID(), questionId: waiting.question_id, answer: 'USD' };
original.answer(owner, initial.id, answer);
original.answer(owner, initial.id, answer);
assert.equal(original.answers(initial.id).length, 1);
const secondAttempt = original.claim(1000);
const staged = { digest: digest('approved-scope'), goal: 'Remove Help, retain Reset', cases: [{ id: 'R1' }] };
original.requestClarification(initial.id, secondAttempt.lease_epoch, `${changeConfirmationPrefix} Remove Help, retain Reset`, staged);
const approval = original.run(owner, initial.id);
const consent = { requestId: randomUUID(), questionId: approval.question_id, answer: '确认修改' };
assert.ok(confirmsChange(consent.answer));
assert.equal(confirmsChange('确认取消，请保留 Help'), false);
const fullScope = changeApprovalQuestion('Remove Help and Reports, keep Search.', 'Help will no longer be accessible.');
assert.match(fullScope, /Remove Help and Reports, keep Search/);
assert.match(fullScope, /Help will no longer be accessible/);
assert.match(fullScope, /应用内的数据.*重新打开会重置/);
original.answer(owner, initial.id, consent);
const approvedAttempt = original.claim(1000);
const files = { 'src/main.tsx': 'export const fixture = 1' };
const revision = digest(files);
original.checkpoint(initial.id, approvedAttempt.lease_epoch, { files, revision, previousRevision: digest({}), callId: 'fixed-call', inputDigest: digest('input') });
original.close();

time += 1500;
const reopened = openRepository(directory, () => time);
const recovered = reopened.claim(20_000);
assert.equal(recovered.id, initial.id);
assert.deepEqual(reopened.answers(initial.id).at(-1).approvalPlan, staged);
assert.equal(reopened.answers(initial.id)[0].approvalPlan, undefined);
assert.deepEqual(reopened.baseline(recovered).files, files);
assert.equal(reopened.toolReceipt(initial.id, recovered.lease_epoch, 'fixed-call', digest('input')).revision, revision);
assert.throws(() => reopened.toolReceipt(initial.id, recovered.lease_epoch, 'fixed-call', digest('other')), { statusCode: 409 });
assert.throws(() => reopened.event(initial.id, secondAttempt.lease_epoch, 'stale', {}), { statusCode: 409 });
const plan = { digest: digest('plan'), goal: 'Calculator', cases: [{ id: 'R1' }] };
const artifact = { 'index.html': '<p>fixture</p>', 'app.js': '' };
const artifactDigest = digest(artifact);
const candidate = { files, plan, build: { status: 'built', sourceDigest: revision, artifactDigest, artifact, configDigest: digest('config') },
  verification: { status: 'verified', artifactDigest, requirementsDigest: plan.digest, results: [{ id: 'R1', passed: true }] }, summary: 'Calculator' };
reopened.savePlan(initial.id, recovered.lease_epoch, plan);
assert.throws(() => reopened.commit(initial.id, recovered.lease_epoch, {
  ...candidate, verification: { ...candidate.verification, results: [{ id: 'R1', passed: false }] },
}), { statusCode: 409 });
assert.equal(reopened.project(owner, project.id).head_version_id, null);
const version = reopened.commit(initial.id, recovered.lease_epoch, candidate);
assert.equal(reopened.commit(initial.id, recovered.lease_epoch, candidate).id, version.id);
assert.equal(reopened.enqueue(owner, project.id, initialInput).id, initial.id);
assert.throws(() => reopened.issueTicket(stranger, version.id), { statusCode: 404 });
const ticket = reopened.issueTicket(owner, version.id);
assert.deepEqual(reopened.ticketArtifact(ticket.token), artifact);
reopened.setArchived(owner, project.id, true);
assert.throws(() => reopened.ticketArtifact(ticket.token), { statusCode: 404 });
reopened.setArchived(owner, project.id, false);
assert.throws(() => reopened.ticketArtifact(ticket.token), { statusCode: 404 });
const retry = reopened.enqueue(owner, project.id, {
  requestId: randomUUID(), sourceBaseVersionId: version.id, expectedHeadVersionId: version.id, instruction: 'Add another currency',
});
const next = reopened.claim();
reopened.fail(retry.id, next.lease_epoch, 'fixture build failed');
assert.equal(reopened.project(owner, project.id).head_version_id, version.id);
assert.equal(reopened.versions(owner, project.id).length, 1);
const inspected = reopened.enqueue(owner, project.id, {
  requestId: randomUUID(), sourceBaseVersionId: version.id, expectedHeadVersionId: version.id, instruction: 'How does it work?',
});
const inspector = reopened.claim();
reopened.finishWithoutVersion(inspected.id, inspector.lease_epoch, { status: 'inspected', summary: 'Read src/main.tsx' });
assert.equal(reopened.versions(owner, project.id).length, 1);
assert.equal(reopened.events(owner, inspected.id).at(-1).kind, 'project.inspected');
function promote(sourceBaseVersionId, expectedHeadVersionId, text) {
  const job = reopened.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId, expectedHeadVersionId, instruction: text });
  const claimed = reopened.claim();
  const source = { 'src/main.tsx': `export const fixture = ${JSON.stringify(text)}` };
  const nextDigest = digest(source);
  const baseline = digest(reopened.baseline(claimed).files);
  reopened.savePlan(job.id, claimed.lease_epoch, plan);
  reopened.checkpoint(job.id, claimed.lease_epoch, { files: source, revision: nextDigest, previousRevision: baseline });
  return reopened.commit(job.id, claimed.lease_epoch, { ...candidate, files: source, build: { ...candidate.build, sourceDigest: nextDigest } });
}
const changed = promote(version.id, version.id, 'from current');
const older = promote(version.id, changed.id, 'from historical');
assert.equal(older.parent_version_id, version.id);
assert.equal(reopened.project(owner, project.id).head_version_id, older.id);
assert.deepEqual(reopened.versions(owner, project.id).map(({ id }) => id).sort(), [version.id, changed.id, older.id].sort());
assert.ok(reopened.events(owner, initial.id).some((event) => event.kind === 'run.recovered'));
assert.throws(() => reopened.events(stranger, initial.id), { statusCode: 404 });
const allEvents = reopened.events(owner, initial.id);
assert.deepEqual(reopened.events(owner, initial.id, allEvents[0].seq), allEvents.slice(1));

const cancellable = reopened.enqueue(owner, project.id, {
  requestId: randomUUID(), sourceBaseVersionId: older.id, expectedHeadVersionId: older.id, instruction: 'Cancelled fixture',
});
const leased = reopened.claim();
assert.equal(leased.id, cancellable.id);
assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'model', 1), true);
assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'model', 1), false);
for (let i = 1; i < 12; i += 1) assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'model', 100), true);
assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'model', 100), false);
reopened.savePlan(leased.id, leased.lease_epoch, plan);
for (let i = 12; i < 20; i += 1) assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'model', 100), true);
assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'model', 100), false);
for (let i = 0; i < 3; i += 1) assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'build', 1), true);
assert.equal(reopened.reserve(leased.id, leased.lease_epoch, 'build', 1), false);
assert.equal(reopened.cancel(owner, leased.id).status, 'cancelled');
assert.equal(reopened.heartbeat(leased.id, leased.lease_epoch), false);
assert.throws(() => reopened.event(leased.id, leased.lease_epoch, 'late', {}), { statusCode: 409 });
assert.equal(reopened.project(owner, project.id).head_version_id, older.id);
reopened.close();
console.log('PASS storage ownership, idempotency, resume, historical baseline, fenced commit, archive revocation, queries, last successful version, event replay, cancellation and budgets');

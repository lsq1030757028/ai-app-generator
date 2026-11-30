import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, freezeRulePlan, specConversionQuestion } from '../server/runner/contracts.mjs';
import { isolatedJob, resolveJobToolchain } from '../server/runner/isolation.mjs';
import { openRepository } from '../server/storage/repository.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const requiredRules = [{ rule: 'task.count', capability: 'count-boolean' }];
const spec = {
  schemaVersion: 1, catalogVersion: 'core@1', title: 'Checklist',
  state: [{ id: 'marked', initial: false }],
  view: [{ id: 'mark', kind: 'checkbox', label: 'Read', state: 'marked' },
    { id: 'remaining', kind: 'count-result', action: 'count', testId: 'remaining' }],
  actions: [{ id: 'count', kind: 'count-boolean', states: ['marked'], match: false, suffix: ' remaining' }],
  bindings: [{ rule: 'task.count', target: 'count' }],
};
const plan = freezeRulePlan({ schema: 'rule-plan/v1', goal: 'Mark a checklist item',
  rules: [{ id: 'task.count', description: 'Marking Read leaves zero remaining' }],
  cases: [{ id: 'mark-item', ruleId: 'task.count', title: 'Mark the only remaining item', steps: [
    { action: 'click', target: { by: 'role', role: 'checkbox', name: 'Read' }, value: '' },
    { action: 'text', target: { by: 'testid', role: '', name: 'remaining' }, value: '0 remaining' },
  ] }],
});

const directory = mkdtempSync(join(tmpdir(), 'app-generation-versioned-spec-'));
const toolchain = await resolveJobToolchain(null, { configuredImage: image });
let time = Date.now();
const original = openRepository(directory, () => time);
const owner = original.createSession();
const project = original.createProject(owner, 'Versioned specifications');
const command = (head) => ({ requestId: randomUUID(), sourceBaseVersionId: head, expectedHeadVersionId: head, instruction: 'Keep the checklist correct' });
const first = original.enqueue(owner, project.id, command(null));
const job = original.claim(1000);
original.savePlan(job.id, job.lease_epoch, plan, toolchain);
assert.throws(() => original.checkpointAppSpec(job.id, job.lease_epoch, { spec, requiredRules: [], previousRevision: digest({}) }), { statusCode: 409 });
const compiled = original.checkpointAppSpec(job.id, job.lease_epoch, { spec, requiredRules, previousRevision: digest({}) });
original.close();

time += 1100;
const repository = openRepository(directory, () => time);
try {
  const resumed = repository.claim(15_000);
  assert.equal(resumed.id, first.id);
  assert.deepEqual(repository.baseline(resumed).specCheckpoint.spec, spec);
  assert.throws(() => repository.checkpoint(first.id, resumed.lease_epoch,
    { files: compiled.files, revision: compiled.sourceDigest, previousRevision: compiled.sourceDigest }), { statusCode: 409 });
  const build = await isolatedJob('build', { files: compiled.files }, { toolchain });
  const verification = await isolatedJob('verify', { artifact: build.artifact, artifactDigest: build.artifactDigest, plan }, { toolchain });
  assert.equal(verification.status, 'verified');
  const candidate = { files: compiled.files, build, plan, verification, toolchain, summary: 'Tested checklist' };
  assert.throws(() => repository.commit(resumed.id, resumed.lease_epoch,
    { ...candidate, verification: { ...verification, preview: undefined } }), { statusCode: 409 });
  const version = repository.commit(resumed.id, resumed.lease_epoch, candidate);
  const queryCommand = { ...command(version.id), mode: 'inspect' };
  const query = repository.enqueue(owner, project.id, queryCommand);
  assert.equal(repository.enqueue(owner, project.id, queryCommand).id, query.id);
  assert.throws(() => repository.enqueue(owner, project.id, { ...queryCommand, mode: undefined }), { statusCode: 409 });
  const reader = repository.claim(15_000);
  assert.equal(repository.baseline(reader).readOnly, true);
  assert.throws(() => repository.checkpoint(reader.id, reader.lease_epoch,
    { files: compiled.files, revision: compiled.sourceDigest, previousRevision: compiled.sourceDigest }), /read-only/);
  assert.throws(() => repository.finishWithoutVersion(reader.id, reader.lease_epoch, { status: 'lifecycle', command: 'archive' }), /read-only/);
  repository.finishWithoutVersion(reader.id, reader.lease_epoch, { status: 'inspected', summary: 'Reads the saved project' });
  assert.equal(repository.project(owner, project.id).head_version_id, version.id);
  assert.equal(repository.events(owner, reader.id).at(-1).payload.versionId, version.id);
  const next = repository.enqueue(owner, project.id, command(version.id));
  const followUp = repository.claim(15_000);
  assert.equal(next.id, followUp.id);
  const baseline = repository.baseline(followUp);
  assert.deepEqual(baseline.baseRepresentation.spec, spec);
  assert.equal(baseline.baseRepresentation.manifest.build.sourceDigest, build.sourceDigest);
  assert.equal(baseline.baseRepresentation.manifest.build.entryDigest, verification.preview.entryDigest);
  assert.deepEqual(baseline.baseRepresentation.manifest.toolchain, toolchain);
  assert.equal(baseline.baseRepresentation.manifest.run.sourceBaseVersionId, null);
  const ticket = repository.issueTicket(owner, version.id);
  assert.deepEqual(repository.ticketArtifact(ticket.token, { includeReadiness: true }).artifact, build.artifact);
  const { digest: previousPlanDigest, ...ruleInput } = plan;
  const convertedPlan = freezeRulePlan({ ...ruleInput, route: 'source', transition: 'appspec-to-source' });
  assert.throws(() => repository.savePlan(followUp.id, followUp.lease_epoch, convertedPlan, toolchain), /no confirmed request/);
  repository.requestClarification(followUp.id, followUp.lease_epoch, specConversionQuestion);
  const questionId = repository.run(owner, followUp.id).question_id;
  repository.answer(owner, followUp.id, { requestId: randomUUID(), questionId, answer: '确认转换' });
  const conversion = repository.claim(15_000);
  repository.savePlan(conversion.id, conversion.lease_epoch, convertedPlan, toolchain);
  repository.checkpoint(conversion.id, conversion.lease_epoch, { files: compiled.files, revision: compiled.sourceDigest,
    previousRevision: compiled.sourceDigest });
  const convertedReport = await isolatedJob('verify', { artifact: build.artifact, artifactDigest: build.artifactDigest, plan: convertedPlan }, { toolchain });
  assert.equal(convertedReport.status, 'verified');
  const converted = repository.commit(conversion.id, conversion.lease_epoch, { ...candidate, plan: convertedPlan, verification: convertedReport });
  assert.equal(converted.parent_version_id, version.id);
  assert.deepEqual(repository.ticketArtifact(ticket.token, { includeReadiness: true }).artifact, build.artifact);
  console.log(JSON.stringify({ status: 'passed', image, versionId: version.id, manifest: baseline.baseRepresentation.manifest,
    resumedSpecification: true, rawOverwriteRejected: true, erasedPreviewReceiptRejected: true, useOfSavedPreview: true,
    readOnlyModePreservesProjectAndVersion: true, unconfirmedConversionRejected: true, confirmedConversionKeepsOriginalVersion: true }, null, 2));
} finally { repository.close(); }

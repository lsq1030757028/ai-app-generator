import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, freezePlan } from '../server/runner/contracts.mjs';
import { isolatedJob, resolveJobToolchain } from '../server/runner/isolation.mjs';
import { openRepository } from '../server/storage/repository.mjs';

const [oldModule, configuredImage, legacyImage = configuredImage] = process.argv.slice(2);
const { openRepository: openLegacyRepository } = await import(pathToFileURL(resolve(oldModule)).href);
const toolchain = await resolveJobToolchain(null, { configuredImage });
const directory = mkdtempSync(join(tmpdir(), 'app-generation-repository-upgrade-'));
const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function Planner() {
  const [open, setOpen] = useState(false);
  return <><button type="button" onClick={() => setOpen(true)}>Open</button>{open && <h1>Saved planner</h1>}</>;
}
createRoot(document.getElementById('root')!).render(<Planner />);` };
const steps = [
  { action: 'click', target: { by: 'role', role: 'button', name: 'Open' }, value: '' },
  { action: 'visible', target: { by: 'role', role: 'heading', name: 'Saved planner' }, value: '' },
];
const plan = freezePlan({ question: '', goal: 'A readable planner', cases: [{ title: 'Can open the planner', steps }] });
const build = await isolatedJob('build', { files }, { toolchain });
const verification = await isolatedJob('verify', { artifact: build.artifact, artifactDigest: build.artifactDigest,
  cases: plan.cases, requirementsDigest: plan.digest }, { toolchain });
assert.equal(verification.status, 'verified');
const oldBuild = legacyImage === configuredImage ? build : await isolatedJob('build', { files }, { image: legacyImage });
const oldVerification = legacyImage === configuredImage ? verification : await isolatedJob('verify', { artifact: oldBuild.artifact,
  artifactDigest: oldBuild.artifactDigest, cases: plan.cases, requirementsDigest: plan.digest }, { image: legacyImage });
assert.equal(oldVerification.status, 'verified');

function write(repository, owner, project, parent, pinned, selectedBuild = build, selectedReport = verification) {
  const queued = repository.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: parent,
    expectedHeadVersionId: parent, instruction: 'Keep the planner available' });
  const job = repository.claim(10_000);
  assert.equal(job.id, queued.id);
  repository.savePlan(job.id, job.lease_epoch, plan, pinned);
  repository.checkpoint(job.id, job.lease_epoch, { files, previousRevision: parent ? selectedBuild.sourceDigest : digest({}), revision: selectedBuild.sourceDigest });
  return repository.commit(job.id, job.lease_epoch, { files, build: selectedBuild, plan, verification: selectedReport, toolchain: pinned, summary: 'Saved planner' });
}

let owner;
let project;
let before;
const legacy = openLegacyRepository(directory);
try {
  owner = legacy.createSession();
  project = legacy.createProject(owner, 'Schema compatibility');
  before = write(legacy, owner, project, null, undefined, oldBuild, oldVerification);
} finally { legacy.close(); }

let after;
const upgraded = openRepository(directory);
try {
  assert.deepEqual({ ...upgraded.version(owner, before.id) }, { ...before, archived_at: null });
  const ticket = upgraded.issueTicket(owner, before.id);
  assert.deepEqual(upgraded.ticketArtifact(ticket.token, { includeReadiness: true }).artifact, oldBuild.artifact);
  assert.throws(() => upgraded.issueTicket(upgraded.createSession(), before.id), { statusCode: 404 });
  after = write(upgraded, owner, project, before.id, toolchain);
  assert.equal(after.parent_version_id, before.id);
} finally { upgraded.close(); }

const reopenedLegacy = openLegacyRepository(directory);
try {
  assert.equal(reopenedLegacy.project(owner, project.id).head_version_id, after.id);
  const legacyWrite = write(reopenedLegacy, owner, project, after.id);
  assert.equal(legacyWrite.parent_version_id, after.id);
  assert.equal(reopenedLegacy.versions(owner, project.id).length, 3);
} finally { reopenedLegacy.close(); }

console.log(JSON.stringify({ status: 'passed', sourceRepository: resolve(oldModule), image: toolchain.imageId,
  legacyImage, historicalVerifier: oldVerification.verifier, currentVerifier: verification.verifier,
  priorVersionReadable: true, priorVersionPreviewable: true, unrelatedOwnerRejected: true, upgradedVersionWritten: true,
  legacyReaderAndUnpinnedWriterCompatibleAfterQuiescence: true, artifactDigest: build.artifactDigest }, null, 2));

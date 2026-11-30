import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../server/runner/contracts.mjs';
import { isolatedJob, resolveJobToolchain } from '../server/runner/isolation.mjs';
import { openRepository } from '../server/storage/repository.mjs';

const configured = process.argv[2];
const alternate = process.argv[3];
assert.ok(configured && alternate);
const selected = await resolveJobToolchain(null, { configuredImage: configured });
const newer = await resolveJobToolchain(null, { configuredImage: alternate });
assert.notEqual(selected.imageId, newer.imageId);
assert.match(selected.imageId, /^sha256:[a-f0-9]{64}$/);

const dir = mkdtempSync(join(tmpdir(), 'app-generation-toolchain-'));
let now = Date.now();
const repo = openRepository(dir, () => now);
const owner = repo.createSession();
const project = repo.createProject(owner, 'Pinned toolchain');
const queued = repo.enqueue(owner, project.id, { requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: 'Make an application' });
const first = repo.claim(1000);
const plan = { digest: digest('toolchain fixture'), goal: 'Fixture', cases: [{ id: 'R1' }] };
repo.savePlan(first.id, first.lease_epoch, plan, selected);
repo.savePlan(first.id, first.lease_epoch, plan, selected);
assert.throws(() => repo.savePlan(first.id, first.lease_epoch, plan, newer), { statusCode: 409 });
repo.close();

now += 1500;
const reopened = openRepository(dir, () => now);
try {
  const leased = reopened.claim(10_000);
  assert.equal(leased.id, queued.id);
  const baseline = reopened.baseline(leased);
  assert.deepEqual(baseline.toolchain, selected);
  const resolved = await resolveJobToolchain(baseline.toolchain, { configuredImage: alternate });
  assert.deepEqual(resolved, selected, 'Changing the configured tag cannot change the resumed run');
  await assert.rejects(resolveJobToolchain({ ...selected, imageId: 'sha256:' + '0'.repeat(64) }, { configuredImage: alternate }), /unavailable/);
  await assert.rejects(resolveJobToolchain({ ...selected, seccompDigest: '0'.repeat(64) }, { configuredImage: alternate }), /profile changed/);
  const files = { 'src/main.tsx': 'export const fixture = 1' };
  const build = await isolatedJob('build', { files }, { toolchain: resolved });
  assert.equal(build.status, 'built');
  reopened.checkpoint(leased.id, leased.lease_epoch, { files, revision: build.sourceDigest, previousRevision: digest({}) });
  const verification = { status: 'verified', requirementsDigest: plan.digest, artifactDigest: build.artifactDigest, results: [{ id: 'R1', passed: true }] };
  const candidate = { files, build, plan, verification, summary: 'Fixture used for storage identity only' };
  assert.throws(() => reopened.commit(leased.id, leased.lease_epoch, { ...candidate, toolchain: newer }), { statusCode: 409 });
  assert.equal(reopened.project(owner, project.id).head_version_id, null);
  const version = reopened.commit(leased.id, leased.lease_epoch, { ...candidate, toolchain: resolved });
  assert.equal(reopened.project(owner, project.id).head_version_id, version.id);
  console.log(JSON.stringify({ status: 'passed', pinnedImage: selected.imageId, otherImage: newer.imageId,
    seccompDigest: selected.seccompDigest, resumedWithOriginal: true, changedConfigIgnored: true, missingImageRejected: true,
    changedProfileRejected: true, mismatchedCommitRejected: true, builtWithResumedToolchain: true }, null, 2));
} finally { reopened.close(); }

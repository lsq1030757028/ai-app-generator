import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRepository } from '../server/storage/repository.mjs';
import { executeRun } from '../server/worker-execution.mjs';
import * as generator from '../server/runner/generate.mjs';

const directory = mkdtempSync(join(tmpdir(), 'appgen-capacity-'));
let now = Date.parse('2026-11-30T15:59:53.000Z');
const nextDay = Date.parse('2026-11-30T16:00:00.000Z');
let repository = openRepository(directory, () => now);
const owner = repository.createSession();
const project = repository.createProject(owner, 'Persistent same-task capacity hold');
const create = (instruction) => repository.enqueue(owner, project.id, {
  requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction,
});
const task = create('A task waiting on temporarily exhausted shared capacity');
const first = repository.claim();
assert.equal(repository.reserve(task.id, first.lease_epoch, 'model', 1), true);
await executeRun(first, { repository, dailyLimit: 1, lifetime: new AbortController().signal, async generate({ reserve }) {
  assert.equal(reserve('model'), false);
  throw new generator.ModelCallCapacityError();
} });
assert.equal(repository.run(owner, task.id).status, 'queued');
assert.deepEqual(repository.events(owner, task.id, 0).at(-1), { kind: 'run.paused', seq: 3, payload: { reason: 'service_capacity', resumeAt: nextDay } });
assert.throws(() => repository.event(task.id, first.lease_epoch, 'stale', {}), { statusCode: 409 });
assert.equal(repository.claim(), null);
repository.close();

now = nextDay;
repository = openRepository(directory, () => now);
const resumed = repository.claim();
assert.equal(resumed.id, task.id);
assert.ok(resumed.lease_epoch > first.lease_epoch);
assert.equal(resumed.used_model_calls, 1);
assert.equal(repository.events(owner, task.id, 0).at(-1).kind, 'run.recovered');
assert.ok(repository.reserve(task.id, resumed.lease_epoch, 'model', 1));
assert.ok(repository.deferForDailyCapacity(task.id, resumed.lease_epoch, 1));
assert.equal(repository.cancel(owner, task.id, randomUUID()).status, 'cancelled');
now += 24 * 60 * 60 * 1000;
assert.equal(repository.claim(), null);

const exhausted = create('A task that reached the true per-run fence');
const hard = repository.claim();
for (let i = 0; i < 12; i += 1) assert.ok(repository.reserve(exhausted.id, hard.lease_epoch, 'model', 12));
await executeRun(hard, { repository, dailyLimit: 12, lifetime: new AbortController().signal, async generate({ reserve }) {
  assert.equal(reserve('model'), false);
  throw new generator.ModelCallCapacityError();
} });
assert.equal(repository.run(owner, exhausted.id).status, 'failed');
assert.equal(repository.events(owner, exhausted.id, 0).some(({ kind }) => kind === 'run.paused'), false);
assert.doesNotMatch(repository.events(owner, exhausted.id, 0).at(-1).payload.reason, /budget|Max turns|额度/iu);
repository.close();
console.log('PASS delayed same-task daily capacity, exact resume boundary, stale lease, cancellation, and hard per-run bounds');

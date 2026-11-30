import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, copyFile, cp, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';

const origin = 'http://127.0.0.1:4178';
const fixture = process.argv[2] ?? JSON.parse(await readFile('data/local-browser-check/evidence.json', 'utf8')).fixtureDirectory;
assert.ok(fixture, 'Pass the directory of a successful check:local fixture');
const sourceDirectory = resolve(fixture);
const parent = relative(tmpdir(), sourceDirectory);
assert.equal(parent, basename(sourceDirectory));
assert.match(parent, /^app-generation-browser-/);
const directory = await mkdtemp(join(tmpdir(), 'app-generation-recovery-'));
await copyFile(join(sourceDirectory, 'metadata.sqlite'), join(directory, 'metadata.sqlite'));
await cp(join(sourceDirectory, 'objects'), join(directory, 'objects'), { recursive: true });

const seed = new DatabaseSync(join(directory, 'metadata.sqlite'), { readOnly: true });
const original = seed.prepare("SELECT * FROM projects WHERE title = 'Workshop checklist'").get();
seed.close();
assert.ok(original?.head_version_id);
const events = [];
const starts = [];

function start(service, additions = {}) {
  const env = { ...process.env, APP_GENERATION_DATA: directory, ...additions };
  if (service !== 'worker') {
    delete env.DEEPSEEK_API_KEY;
    delete env.OPENAI_API_KEY;
  }
  const child = spawn(process.execPath, [`server/${service}.mjs`], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  starts.push(child);
  return child;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function api(path, body) {
  const mutation = body !== undefined;
  const response = await fetch(`${origin}/api${path}`, {
    method: mutation ? 'POST' : 'GET',
    headers: { Cookie: `app_session=${original.owner_id}`, ...(mutation ? { Origin: origin, 'Content-Type': 'application/json' } : {}) },
    ...(mutation ? { body: JSON.stringify(body) } : {}),
  });
  assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
}

async function observe(id, predicate, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const current = await api(`/runs/${id}`);
    if (predicate(current)) return current;
    if (['failed', 'cancelled', 'waiting_for_user'].includes(current.status)) {
      throw new Error(`Run stopped: ${JSON.stringify(current.events.slice(-2))}`);
    }
    await wait(400);
  }
  throw new Error(`Timed out observing run ${id}`);
}

const projectPath = `/projects/${original.id}`;
async function addRun(baseline, instruction) {
  return api(`${projectPath}/runs`, { requestId: randomUUID(), sourceBaseVersionId: baseline, expectedHeadVersionId: baseline, instruction });
}

try {
  start('api');
  let worker = start('worker');
  for (let i = 0; i < 30; i += 1) {
    try { await api(projectPath); break; } catch (error) { if (i === 29) throw error; }
    await wait(250);
  }

  const change = await addRun(original.head_version_id,
    'Modify this workshop checklist. Change the starting item text from Charge laptop to Charge workshop laptop. Add a visible button labeled Clear all that removes all checklist items. Preserve the New item input, Add item button, updating remaining count, and Clear completed button.');
  const before = await observe(change.id, ({ events }) => events.some(({ kind }) => kind === 'workspace.changed'), 120);
  const checkpoint = before.events.find(({ kind }) => kind === 'workspace.changed').payload.revision;
  assert.equal(before.status, 'running');
  await stop(worker);
  assert.equal((await api(projectPath)).head_version_id, original.head_version_id);
  worker = start('worker');
  const resumed = await observe(change.id, ({ status }) => status === 'succeeded', 215);
  assert.ok(resumed.events.some(({ kind }) => kind === 'run.recovered'));
  const versionId = (await api(projectPath)).head_version_id;
  assert.notEqual(versionId, original.head_version_id);
  assert.ok(resumed.events.some(({ kind, payload }) => kind === 'version.committed' && payload.versionId === versionId));
  const report = await api(`/versions/${versionId}/evidence`);
  assert.ok(report.results.length && report.results.every(({ passed }) => passed));
  events.push({ stage: 'modified', checkpoint, runId: change.id, versionId, report, events: resumed.events });
  console.log(`PASS killed and restarted worker after ${checkpoint.slice(0, 12)}; saved the new verified version`);

  const inspect = await addRun(versionId, 'Query only. Which exact saved source file implements the Clear all button? Cite the file path. Do not change any files.');
  const query = await observe(inspect.id, ({ status }) => status === 'succeeded', 85);
  const answer = query.events.find(({ kind }) => kind === 'project.inspected')?.payload.summary;
  assert.match(answer, /src\/[^\s]+\.(tsx?|css)/);
  assert.equal((await api(projectPath)).head_version_id, versionId);
  assert.ok(!query.events.some(({ kind }) => kind === 'workspace.changed'));
  events.push({ stage: 'queried', answer, runId: inspect.id });
  console.log('PASS natural-language query cited source and left the version unchanged');

  const remove = await addRun(versionId,
    'Remove only the Clear all feature and its button. Keep the existing Charge workshop laptop starting item and the Add item, count, and Clear completed behavior.');
  const removed = await observe(remove.id, ({ status }) => status === 'succeeded', 190);
  const nextVersion = (await api(projectPath)).head_version_id;
  assert.notEqual(nextVersion, versionId);
  const removedSource = await api(`/versions/${nextVersion}/source`);
  assert.ok(!Object.values(removedSource).some((value) => value.includes('Clear all')));
  events.push({ stage: 'feature_removed', runId: remove.id, versionId: nextVersion, events: removed.events });
  console.log('PASS removed the feature and committed an independently verified revision');

  await stop(worker);
  worker = start('worker', { APP_GENERATION_JOB_IMAGE: 'app-generation-missing-fixture:local' });
  const failure = await addRun(nextVersion, 'Increase the font size of the remaining count to 26 pixels. Preserve all behaviors.');
  const failed = await observe(failure.id, ({ status }) => status === 'failed', 155);
  assert.equal((await api(projectPath)).head_version_id, nextVersion);
  assert.ok(failed.events.some(({ kind }) => kind === 'run.failed'));
  events.push({ stage: 'failed_candidate_preserved_head', runId: failure.id, versionId: nextVersion, events: failed.events });
  console.log('PASS failed runtime candidate did not replace the last available version');
} finally {
  await Promise.all(starts.map(stop));
  await mkdir('data/local-recovery-check', { recursive: true });
  await writeFile('data/local-recovery-check/evidence.json', JSON.stringify({ fixtureDirectory: directory, projectId: original.id, originalVersionId: original.head_version_id, stages: events }, null, 2));
}

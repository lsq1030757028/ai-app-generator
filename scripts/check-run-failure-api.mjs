import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { RunContext } from '@openai/agents';
import { generateApplication, planRequirements } from '../server/runner/generate.mjs';
import { openRepository } from '../server/storage/repository.mjs';
import { executeRun } from '../server/worker-execution.mjs';

const directory = mkdtempSync(join(tmpdir(), 'appgen-failure-contract-'));
const repository = openRepository(directory);
const owner = repository.createSession();
const other = repository.createSession();
const project = repository.createProject(owner, 'Release regression');
const lifetime = new AbortController().signal;
const expected = new Map();
const instruction = 'Show the current temperature from a live weather service.';
const runtime = { capability: 'external_service', certainty: 'required', detail: 'Live weather API', quote: instruction };
for (const code of ['runtime_unsupported', 'acceptance_plan_invalid', 'acceptance_plan_missing']) {
  const run = repository.enqueue(owner, project.id, {
    requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction,
  });
  const current = repository.claim();
  const controller = { async run({ tools: [tool] }) {
    if (tool.name === 'submit_request_scope') {
      await tool.invoke(new RunContext(), JSON.stringify({ required: false, requirement: 'Weather', removesFeature: false, question: '',
        countRestoreTargets: [], countIsolation: { names: [], quote: '', selectedQuote: '' }, runtimeRequirements: code === 'runtime_unsupported' ? [runtime] : [] }));
    } else if (tool.name === 'submit_runtime_review') {
      await tool.invoke(new RunContext(), JSON.stringify({ runtimeRequirements: [runtime] }));
    } else if (code === 'acceptance_plan_invalid') {
      await tool.invoke(new RunContext(), JSON.stringify({ plan: {}, runtimeRequirements: [] }));
    }
  } };
  await executeRun(current, { repository, dailyLimit: 20, lifetime, async generate({ onEvent, signal }) {
    const plan = await planRequirements(controller, { instruction }, signal, true, {}, onEvent);
    assert.equal(plan.status, 'unsupported');
    return generateApplication({ instruction, acceptedPlan: plan, onEvent, signal });
  } });
  expected.set(run.id, code);
}
repository.close();

const port = 4699;
const origin = 'http://127.0.0.1:' + port;
const api = spawn(process.execPath, ['server/api.mjs'], { stdio: ['ignore', 'inherit', 'inherit'], env: {
  ...process.env, APP_GENERATION_DATA: directory, APP_GENERATION_WEB_ORIGIN: origin, APP_GENERATION_WEB_PORT: String(port),
  APP_GENERATION_PREVIEW_ORIGIN: 'http://localhost:4700', APP_GENERATION_PREVIEW_PORT: '4700',
  APP_GENERATION_SINGLE_IP: '', APP_GENERATION_INVITES_FILE: '',
} });
try {
  for (let attempt = 0; ; attempt += 1) {
    if (await fetch(origin + '/api/access').then((response) => response.ok, () => false)) break;
    assert.ok(attempt < 140 && api.exitCode === null, 'Local API failed to start');
    await wait(100);
  }
  for (const [id, code] of expected) {
    const path = origin + '/api/runs/' + id;
    const response = await fetch(path, { headers: { Cookie: 'app_session=' + owner } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'failed');
    assert.equal(body.failure.code, code);
    assert.deepEqual(body.failure, body.events.at(-1).payload);
    assert.ok(!body.events.some(({ kind }) => ['requirements.accepted', 'generation.routed', 'build.completed'].includes(kind)));
    if (code === 'runtime_unsupported') {
      assert.deepEqual(body.failure.missingCapabilities, [{
        capability: 'external_service', detail: runtime.detail, quote: instruction, limitation: '当前应用预览没有外部服务连接。',
      }]);
      assert.deepEqual(body.failure.missingCapabilities,
        body.events.find(({ kind }) => kind === 'requirements.adjustment_required').payload.missingCapabilities);
    } else assert.equal(body.failure.missingCapabilities, undefined);
    const foreign = await fetch(path, { headers: { Cookie: 'app_session=' + other } });
    assert.equal(foreign.status, 404);
  }
  console.log('PASS API failure envelopes for missing runtime, invalid and absent plans, with run ownership');
} finally {
  if (api.exitCode === null && api.kill()) await once(api, 'exit');
}

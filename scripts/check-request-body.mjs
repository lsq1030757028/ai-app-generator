import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRepository } from '../server/storage/repository.mjs';

const socket = createServer();
socket.listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
const origin = `http://127.0.0.1:${port}`;
const temporaryRoot = await realpath(tmpdir());
const prefix = 'app-generation-body-limit-';
const data = await mkdtemp(join(temporaryRoot, prefix));
const api = spawn(process.execPath, ['server/api.mjs'], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  env: { ...process.env, APP_GENERATION_DATA: data, APP_GENERATION_WEB_ORIGIN: origin,
    APP_GENERATION_PREVIEW_ORIGIN: 'http://localhost:4179' },
  stdio: ['ignore', 'pipe', 'inherit'],
});

try {
  const expected = `App generation API listening on ${origin}`;
  let output = '';
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`API did not start on ${origin}`)), 10_000);
    api.once('error', (error) => { clearTimeout(timeout); reject(error); });
    api.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`API exited with ${code}`)); });
    api.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.includes(expected)) { clearTimeout(timeout); resolve(); }
    });
  });
  const headers = { 'content-type': 'application/json', origin };
  const post = (path, body) => fetch(`${origin}${path}`, {
    method: 'POST', headers,
    body: JSON.stringify(body).replace(/[^\x00-\x7f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`),
  });
  const projects = await post('/api/projects', { title: 'Long request regression' });
  assert.equal(projects.status, 201);
  headers.cookie = projects.headers.get('set-cookie').split(';', 1)[0];
  const project = await projects.json();
  const postRun = (instruction) => post(`/api/projects/${project.id}/runs`, {
    requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction,
  });
  const goal = '中文应用需求\n'.repeat(1142) + '核对需求正文';
  assert.equal(goal.length, 8000);
  const invalidWhitespace = await postRun(`${goal}\n`);
  assert.equal(invalidWhitespace.status, 400, 'The original length must be checked before trimming a final newline');
  const accepted = await postRun(goal);
  assert.equal(accepted.status, 202, 'An escaped 8,000-character instruction must start a run');
  const queued = await accepted.json();
  assert.equal(queued.instruction, goal);
  const invalid = await postRun(`${goal}多`);
  assert.equal(invalid.status, 400, 'A decoded 8,001-character instruction must fail validation');
  const oversized = await postRun('测'.repeat(20_000));
  assert.equal(oversized.status, 413, 'The bounded wire payload must still be enforced');
  const fixture = openRepository(data);
  try {
    const run = fixture.claim();
    assert.equal(run.id, queued.id);
    fixture.requestClarification(run.id, run.lease_epoch, 'Which format should be used?');
  } finally { fixture.close(); }
  const waiting = await (await fetch(`${origin}/api/runs/${queued.id}`, { headers })).json();
  assert.equal(waiting.status, 'waiting_for_user');
  const answer = '答'.repeat(3000);
  const postAnswer = (text) => post(`/api/runs/${queued.id}/answer`, {
    requestId: randomUUID(), questionId: waiting.questionId, answer: text,
  });
  assert.equal((await postAnswer(`${answer}\n`)).status, 400, 'Clarification length must be checked before trimming');
  assert.equal((await postAnswer(answer)).status, 200);
  const title = '名'.repeat(100);
  assert.equal((await post('/api/projects', { title: `${title} ` })).status, 400);
  assert.equal((await post('/api/projects', { title })).status, 201);
  console.log(JSON.stringify({ verdict: 'pass', escaped_instruction_8000: 202, instruction_8001: 400,
    instruction_8001_with_final_newline: 400, oversized: 413, answer_3001_with_final_newline: 400, answer_3000: 200,
    title_101_with_final_space: 400, title_100: 201 }));
} finally {
  if (api.exitCode === null && api.signalCode === null && api.pid) {
    const finished = once(api, 'exit');
    api.kill();
    await finished;
  }
  const resolved = await realpath(data);
  assert.equal(dirname(resolved), temporaryRoot);
  assert.ok(basename(resolved).startsWith(prefix));
  await rm(resolved, { recursive: true, maxRetries: 3 });
}

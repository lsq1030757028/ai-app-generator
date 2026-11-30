import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';

async function reservePort() {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  return reservation;
}
const [webPort, previewPort] = await Promise.all([reservePort(), reservePort()]);
const origin = `http://127.0.0.1:${webPort.address().port}`;
const previewOrigin = `http://localhost:${previewPort.address().port}`;
await Promise.all([webPort, previewPort].map((server) => new Promise((resolveClose) => server.close(resolveClose))));
const prior = process.argv[2] ? resolve(process.argv[2]) : null;
const directory = prior ?? await mkdtemp(join(tmpdir(), 'app-generation-clarification-'));
if (prior) {
  assert.equal(relative(tmpdir(), prior), basename(prior));
  assert.match(basename(prior), /^app-generation-clarification-/);
}
const children = ['api', 'preview', 'worker'].map((service) => {
  const env = { ...process.env, APP_GENERATION_DATA: directory,
    APP_GENERATION_WEB_ORIGIN: origin, APP_GENERATION_PREVIEW_ORIGIN: previewOrigin };
  if (service !== 'worker') {
    delete env.DEEPSEEK_API_KEY;
    delete env.OPENAI_API_KEY;
  }
  return spawn(process.execPath, [`server/${service}.mjs`], { env, stdio: ['ignore', 'pipe', 'inherit'] });
});
const startup = [`App generation API listening on ${origin}`, `Preview listening on ${previewOrigin}`, 'App generation worker ready'];
const readiness = Promise.all(children.map((child, index) => new Promise((ready, reject) => {
  let log = '';
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    if (log === null) return;
    log += chunk.toString();
    if (log.includes(startup[index])) {
      log = null;
      ready();
    }
  });
  child.once('error', reject);
  child.once('exit', () => reject(new Error(`Isolated fixture exited before ${startup[index]}`)));
})));

let session;
let browser;
let priorProject;
if (prior) {
  const database = new DatabaseSync(join(prior, 'metadata.sqlite'), { readOnly: true });
  priorProject = database.prepare(`SELECT p.id, p.owner_id, r.id AS run_id FROM projects p JOIN versions v ON p.head_version_id = v.id
    JOIN runs r ON v.run_id = r.id WHERE p.title = 'Temperature converter'`).get();
  database.close();
  assert.ok(priorProject, 'The supplied fixture must contain a committed converter');
  session = `app_session=${priorProject.owner_id}`;
}
async function call(path, body) {
  const change = body !== undefined;
  const response = await fetch(`${origin}/api${path}`, {
    method: change ? 'POST' : 'GET',
    headers: { ...(session ? { Cookie: session } : {}), ...(change ? { Origin: origin, 'Content-Type': 'application/json' } : {}) },
    ...(change ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
  if (!session) session = response.headers.get('set-cookie')?.split(';')[0];
  return data;
}

async function waitForRun(id, status, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const current = await call(`/runs/${id}`);
    if (current.status === status) return current;
    if (['succeeded', 'failed', 'cancelled', 'waiting_for_user'].includes(current.status)) {
      throw new Error(`Expected ${status}, got ${current.status}: ${JSON.stringify(current.events.slice(-2))}`);
    }
    await wait(350);
  }
  throw new Error(`Run did not reach ${status}`);
}

try {
  const readyWithin = AbortSignal.timeout(12000);
  await Promise.race([readiness, once(readyWithin, 'abort').then(() => { throw new Error('Isolated fixture startup timed out'); })]);
  await call('/projects');
  const project = priorProject ?? await call('/projects', { title: 'Temperature converter' });
  const prefix = `/projects/${project.id}`;
  const submit = (version, instruction) => call(`${prefix}/runs`, {
    requestId: randomUUID(), sourceBaseVersionId: version, expectedHeadVersionId: version, instruction,
  });
  let generatedId = priorProject?.run_id;
  if (!generatedId) {
    const generated = await submit(null,
      'Generate a small English temperature converter with one input, a Convert button, and a result using data-testid conversion-result. I have not said which direction to convert. Ask me whether I want Celsius to Fahrenheit or Fahrenheit to Celsius before you write any code. Do not choose the direction for me.');
    generatedId = generated.id;
    const waiting = await waitForRun(generatedId, 'waiting_for_user', 55);
    assert.match(waiting.question, /celsius|fahrenheit/i);
    assert.ok(!waiting.events.some(({ kind }) => kind === 'workspace.changed'));
    const clarification = { requestId: randomUUID(), questionId: waiting.questionId, answer: 'Use Celsius to Fahrenheit. Label the input Celsius. Click Convert to display the result, e.g. 100 becomes 212 °F and 0 becomes 32 °F.' };
    await call(`/runs/${generatedId}/answer`, clarification);
    await call(`/runs/${generatedId}/answer`, clarification);
  }
  const verified = await waitForRun(generatedId, 'succeeded', 175);
  assert.equal(verified.events.filter(({ kind }) => kind === 'clarification.received').length, 1);
  assert.ok(verified.events.findIndex(({ kind }) => kind === 'clarification.received') < verified.events.findIndex(({ kind }) => kind === 'workspace.changed'));
  assert.ok(verified.events.some(({ kind }) => kind === 'version.committed'));
  const latest = await call(prefix);
  assert.ok(latest.head_version_id);
  console.log('PASS real clarification arrived before source changes and the same run produced a verified version');

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  await context.addCookies([{ name: 'app_session', value: session.split('=')[1], url: origin }]);
  const page = await context.newPage();
  await page.goto(origin);
  const app = page.frameLocator('iframe[title="生成应用"]');
  const input = app.getByLabel('Celsius', { exact: true });
  await input.fill('100');
  assert.equal(await input.inputValue(), '100');
  await app.getByRole('button', { name: 'Convert', exact: true }).click();
  assert.match(await app.getByTestId('conversion-result').innerText(), /212\s*°\s*F/);
  const box = await page.getByTitle('生成应用', { exact: true }).boundingBox();
  const inner = await app.locator('html').evaluate((root) => root.clientWidth);
  assert.ok(box.width > 390 && Math.abs(box.width - inner) < 20, `Unexpected preview widths ${box.width} / ${inner}`);
  await app.locator('body').evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await mkdir('data/local-clarification-check', { recursive: true });
  await page.screenshot({ path: 'data/local-clarification-check/workbench.png' });
  await browser.close();
  browser = null;

  const previousTicket = await call(`/versions/${latest.head_version_id}/preview-ticket`, {});
  const archiving = await submit(latest.head_version_id, 'Archive this entire selected project. Preserve all existing versions.');
  const archived = await waitForRun(archiving.id, 'succeeded', 65);
  assert.ok(archived.events.some(({ kind, payload }) => kind === 'project.lifecycle' && payload.archived));
  assert.equal((await fetch(previousTicket.url)).status, 404);
  const restoring = await submit(latest.head_version_id, 'Restore this archived project. Keep the same saved application version.');
  const restored = await waitForRun(restoring.id, 'succeeded', 65);
  assert.ok(restored.events.some(({ kind, payload }) => kind === 'project.lifecycle' && !payload.archived));
  assert.equal((await call(prefix)).head_version_id, latest.head_version_id);
  assert.equal((await fetch(previousTicket.url)).status, 404);
  await writeFile('data/local-clarification-check/evidence.json', JSON.stringify({
    projectId: project.id, versionId: latest.head_version_id, viewport: { outer: box.width, inner }, verified, archived, restored,
  }, null, 2));
  console.log('PASS workbench preview rendered correctly; natural-language archive and restore preserved the saved version and revoked old tickets');
} finally {
  await browser?.close();
  await Promise.all(children.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }));
}

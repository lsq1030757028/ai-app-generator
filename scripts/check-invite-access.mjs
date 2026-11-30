import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import { hashInvite } from '../server/invite-access.mjs';

const data = await mkdtemp(join(tmpdir(), 'appgen-invite-check-'));
const path = join(data, 'invites.json');
const owner = 'fixture-owner-code';
const reviewer = 'fixture-reviewer-code';
await writeFile(path, JSON.stringify({ owner: await hashInvite(owner), reviewer: await hashInvite(reviewer) }), { mode: 0o600 });
const origin = 'http://127.0.0.1:5384';
const processEnv = { ...process.env, APP_GENERATION_DATA: data, APP_GENERATION_INVITES_FILE: path,
  APP_GENERATION_WEB_ORIGIN: origin, APP_GENERATION_PREVIEW_ORIGIN: 'http://localhost:5385',
  APP_GENERATION_WEB_PORT: '5384', APP_GENERATION_PREVIEW_PORT: '5385', APP_GENERATION_HAS_ENV_KEY: '0' };
const publicWithoutInvites = spawn(process.execPath, ['server/api.mjs'], { env: { ...processEnv, APP_GENERATION_INVITES_FILE: '',
  APP_GENERATION_WEB_ORIGIN: 'https://app.example.com', APP_GENERATION_PREVIEW_ORIGIN: 'https://preview.example.com' },
stdio: ['ignore', 'ignore', 'ignore'] });
assert.equal((await once(publicWithoutInvites, 'exit'))[0], 1);
const child = spawn(process.execPath, ['server/api.mjs'], { env: processEnv, stdio: ['ignore', 'inherit', 'inherit'] });
let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 40 && child.exitCode === null; attempt++) {
    try { if ((await fetch(`${origin}/api/access`)).ok) { ready = true; break; } } catch {}
    await wait(100);
  }
  assert.ok(ready, 'Invite test app started');
  assert.equal((await fetch(`${origin}/api/projects`)).status, 401);
  assert.equal((await fetch(`${origin}/api/model-settings`)).status, 401);
  assert.equal((await fetch(`${origin}/api/access`, { method: 'POST', headers: { Origin: 'https://other.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: owner }) })).status, 403);
  for (const path of ['/%61pi/access', '/api/%61ccess']) {
    const encoded = await fetch(`${origin}${path}`, { method: 'POST',
      headers: { Origin: 'https://other.invalid', 'Content-Type': 'application/json' }, body: JSON.stringify({ code: owner }) });
    assert.ok(encoded.status === 403 || encoded.status === 404);
    assert.equal(encoded.headers.has('set-cookie'), false);
  }
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ownContext = await browser.newContext();
  const ownPage = await ownContext.newPage();
  const login = async (page, code) => {
    await page.goto(origin);
    await page.getByLabel('邀请码').fill(code);
    await page.getByRole('button', { name: '进入工作台' }).click();
    await page.getByRole('button', { name: '退出工作台' }).waitFor();
  };
  await ownPage.goto(origin);
  await ownPage.getByLabel('邀请码').fill('invalid-fixture-access');
  await ownPage.getByRole('button', { name: '进入工作台' }).click();
  await ownPage.getByRole('alert').getByText('邀请码无效，请核对后重试。').waitFor();
  assert.equal(await ownPage.getByLabel('邀请码').inputValue(), '');
  await login(ownPage, owner);
  await ownPage.getByRole('textbox', { name: '项目名称' }).fill('Owner project');
  await ownPage.getByRole('button', { name: '创建项目，下一步描述应用' }).click();
  await ownPage.getByRole('textbox', { name: '应用需求' }).waitFor();
  assert.equal((await ownContext.request.post(`${origin}/api/model-settings/keys`, {
    headers: { Origin: origin }, data: { label: 'Owner model key', key: 'synthetic-invite-key' },
  })).status(), 201);
  const owner2 = await browser.newContext();
  await login(await owner2.newPage(), owner);
  assert.equal((await (await owner2.request.get(`${origin}/api/projects`)).json())[0].title, 'Owner project');
  assert.equal((await (await owner2.request.get(`${origin}/api/model-settings`)).json()).keys[0].label, 'Owner model key');

  const judgeA = await browser.newContext();
  const judgeB = await browser.newContext();
  const judgePage = await judgeA.newPage();
  await login(judgePage, reviewer);
  await login(await judgeB.newPage(), reviewer);
  assert.deepEqual(await (await judgeA.request.get(`${origin}/api/projects`)).json(), []);
  assert.deepEqual((await (await judgeB.request.get(`${origin}/api/model-settings`)).json()).keys, []);
  assert.equal((await judgeA.request.post(`${origin}/api/projects`, { headers: { Origin: origin }, data: { title: 'Judge project' } })).status(), 201);
  assert.deepEqual(await (await judgeB.request.get(`${origin}/api/projects`)).json(), []);
  await judgePage.reload();
  await judgePage.getByRole('button', { name: '退出工作台' }).click();
  await judgePage.getByLabel('邀请码').waitFor();
  assert.equal((await judgeA.request.get(`${origin}/api/projects`)).status(), 401);
  assert.equal(await judgePage.evaluate(() => Object.values(localStorage).some((value) => value.includes('fixture-reviewer-code'))), false);
  console.log('PASS invite-only login, project owner recovery, reviewer isolation, API Key privacy and sign-out');
} finally {
  await browser?.close();
  if (child.exitCode === null) {
    const ended = once(child, 'exit');
    child.kill();
    await ended;
  }
}

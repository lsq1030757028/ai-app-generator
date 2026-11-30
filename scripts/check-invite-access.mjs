import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import { hashInvite } from '../server/invite-access.mjs';
import { openRepository } from '../server/storage/repository.mjs';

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
  const defaultModel = 'deepseek-flash';
  async function finishFixtureCheck(context, credentialId, status) {
    const cookies = await context.cookies();
    const invitation = cookies.find(({ name }) => name === 'appgen_access');
    assert.ok(invitation);
    const repository = openRepository(data);
    try {
      const { owner_id: ownerId } = repository.inviteSession(invitation.value);
      const { checkId } = repository.models.startCheck(ownerId, credentialId);
      repository.models.finishCheck(ownerId, credentialId, checkId, { status,
        ...(status === 'ready' ? { models: [{ id: defaultModel, name: 'DeepSeek Flash' }] } : {}) });
    } finally { repository.close(); }
  }
  async function configureModel(page, context, label, assertBlocked) {
    await page.getByRole('button', { name: '配置 API Key 和模型' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Key 名称').fill(label);
    await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-invite-key');
    await dialog.getByRole('button', { name: '保存 Key', exact: true }).click();
    await dialog.getByText('Key 已保存。检测连接后即可选择可用模型。').waitFor();
    if (assertBlocked) await assertBlocked();
    const { keys } = await (await context.request.get(`${origin}/api/model-settings`)).json();
    assert.equal(keys[0].status, 'unchecked');
    await finishFixtureCheck(context, keys[0].id, 'ready');
    if (assertBlocked) await assertBlocked();
    await dialog.getByRole('button', { name: '刷新设置' }).click();
    await dialog.getByLabel('可用模型').selectOption({ label: 'DeepSeek Flash' });
    await dialog.getByRole('button', { name: '设为默认' }).click();
    await dialog.getByText('默认模型已更新。', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    return keys[0].id;
  }
  await configureModel(ownPage, ownContext, 'Owner model key');
  await ownPage.getByRole('textbox', { name: '项目名称' }).fill('Owner project');
  await ownPage.getByRole('button', { name: '创建项目，下一步描述应用' }).click();
  await ownPage.getByRole('textbox', { name: '应用需求' }).waitFor();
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
  await judgePage.getByRole('heading', { name: '先配置模型，再新建项目' }).waitFor();
  assert.equal(await judgePage.getByRole('textbox', { name: '项目名称' }).count(), 0);
  const create = { headers: { Origin: origin }, data: { title: 'Judge project', requestId: randomUUID() } };
  const assertBlocked = async () => {
    assert.equal((await judgeA.request.post(`${origin}/api/projects`, create)).status(), 428);
    assert.deepEqual(await (await judgeA.request.get(`${origin}/api/projects`)).json(), []);
  };
  await assertBlocked();
  const judgeKey = await configureModel(judgePage, judgeA, 'Reviewer model key', assertBlocked);
  await judgePage.getByRole('textbox', { name: '项目名称' }).fill(create.data.title);
  await judgePage.getByRole('button', { name: '创建项目，下一步描述应用' }).click();
  await judgePage.getByRole('textbox', { name: '应用需求' }).waitFor();
  assert.equal((await judgeA.request.post(`${origin}/api/projects`, { ...create, data: { ...create.data, title: 'Original receipt' } })).status(), 201);
  await judgePage.getByRole('button', { name: '新建项目', exact: true }).click();
  await judgePage.getByRole('textbox', { name: '项目名称' }).fill('Unconfirmed project');
  await judgePage.route(`${origin}/api/projects`, (route) => route.request().method() === 'POST' ? route.abort() : route.continue());
  await judgePage.getByRole('button', { name: '创建项目，下一步描述应用' }).click();
  await judgePage.getByText('尚未确认项目是否创建，请先核对本次请求。').waitFor();
  await judgePage.unroute(`${origin}/api/projects`);
  await finishFixtureCheck(judgeA, judgeKey, 'invalid');
  assert.equal((await judgeA.request.post(`${origin}/api/projects`, { ...create, data: { ...create.data, title: 'Original receipt' } })).status(), 201);
  assert.equal((await judgeA.request.post(`${origin}/api/projects`, { ...create, data: { title: 'Blocked after invalidation' } })).status(), 428);
  await judgePage.reload();
  await judgePage.getByRole('button', { name: '核对创建请求' }).click();
  await judgePage.getByRole('button', { name: '用原请求重试创建' }).click();
  await judgePage.getByText('已保留原请求。可以核对是否已创建，或配置模型后用同一请求重试。').waitFor();
  await judgePage.getByRole('button', { name: 'Judge project', exact: true }).click();
  await judgePage.getByRole('textbox', { name: '应用需求' }).waitFor();
  await judgePage.getByRole('button', { name: '新建项目', exact: true }).click();
  await judgePage.getByRole('heading', { name: '先配置模型，再新建项目' }).waitFor();
  const projectList = judgePage.getByRole('navigation', { name: '项目列表' });
  const filter = judgePage.getByLabel('项目范围');
  assert.equal(await filter.inputValue(), 'active');
  await projectList.getByRole('button', { name: 'Judge project', exact: true }).click();
  let releaseArchive;
  let receivedArchive;
  const holdArchive = new Promise((resolve) => { releaseArchive = resolve; });
  const committedArchive = new Promise((resolve) => { receivedArchive = resolve; });
  await judgePage.route('**/archive', async (route) => {
    const response = await route.fetch();
    receivedArchive(response.status());
    await holdArchive;
    await route.fulfill({ response });
  });
  try {
    await judgePage.getByRole('button', { name: '归档项目', exact: true }).click();
    await judgePage.getByRole('button', { name: '确认归档', exact: true }).click();
    assert.equal(await committedArchive, 200);
    await filter.selectOption('archived');
  } finally { releaseArchive(); }
  await projectList.getByRole('button', { name: /Judge project/ }).waitFor();
  await judgePage.unroute('**/archive');
  await filter.selectOption('active');
  await projectList.getByRole('button', { name: 'Original receipt', exact: true }).click();
  await judgePage.getByRole('textbox', { name: '应用需求' }).fill('请归档整个项目。');
  const runResponse = judgePage.waitForResponse((response) => /\/runs$/.test(response.url()) && response.request().method() === 'POST');
  await judgePage.getByRole('button', { name: '生成应用', exact: true }).click();
  const { id: archiveRun } = await (await runResponse).json();
  const work = openRepository(data);
  try {
    const job = work.claim();
    assert.equal(job.id, archiveRun);
    work.finishWithoutVersion(job.id, job.lease_epoch, { status: 'lifecycle', command: 'archive' });
  } finally { work.close(); }
  await projectList.getByRole('button', { name: 'Original receipt', exact: true }).waitFor({ state: 'hidden' });
  await judgePage.getByRole('heading', { name: '没有进行中的项目' }).waitFor();
  await judgePage.getByRole('button', { name: '查看已归档的项目' }).click();
  await projectList.getByRole('button', { name: /Original receipt/ }).click();
  await judgePage.waitForFunction(() => [...document.querySelectorAll('button')].some((button) =>
    button.textContent === '恢复项目' && !button.disabled));
  await projectList.getByRole('button', { name: /Judge project/ }).click();
  await judgePage.getByRole('button', { name: '恢复项目', exact: true }).click();
  await projectList.getByRole('button', { name: /Judge project/ }).waitFor({ state: 'hidden' });
  await judgePage.reload();
  await projectList.getByRole('button', { name: 'Judge project', exact: true }).waitFor();
  assert.equal(await filter.inputValue(), 'active');
  assert.equal(await projectList.getByRole('button', { name: /Original receipt/ }).count(), 0);
  assert.deepEqual(await (await judgeB.request.get(`${origin}/api/projects`)).json(), []);
  await judgePage.getByRole('button', { name: '退出工作台' }).click();
  await judgePage.getByLabel('邀请码').waitFor();
  assert.equal((await judgeA.request.get(`${origin}/api/projects`)).status(), 401);
  assert.equal(await judgePage.evaluate(() => Object.values(localStorage).some((value) => value.includes('fixture-reviewer-code'))), false);
  console.log('PASS invite access, reviewer model setup, retained creation, active and archived project lists, reviewer isolation and sign-out');
} finally {
  await browser?.close();
  if (child.exitCode === null) {
    const ended = once(child, 'exit');
    child.kill();
    await ended;
  }
}

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import JSZip from 'jszip';
import { hashInvite } from '../server/invite-access.mjs';

const localOrigin = 'http://127.0.0.1:5478';
const target = process.argv[2];
const origin = target ? new URL(target).origin : localOrigin;
const preview = target ? process.argv[3] : 'http://localhost:5479';
const prefix = target ? '/appgen-api' : '/api';
const recruiter = target ? process.env.APPGEN_TEST_RECRUITER_INVITE : 'fixture-company-code';
const reviewer = target ? process.env.APPGEN_TEST_REVIEWER_INVITE : 'fixture-reviewer-code';
const owner = target ? undefined : 'fixture-owner-code';
assert.ok(recruiter && reviewer && preview);

const services = [];
let browser;
const endpoint = (path) => origin + prefix + path;
try {
  if (!target) {
    const directory = await mkdtemp(join(tmpdir(), 'appgen-examples-'));
    const invitesFile = join(directory, 'invites.json');
    await writeFile(invitesFile, JSON.stringify({
      owner: await hashInvite(owner), reviewer: await hashInvite(reviewer), recruiter: await hashInvite(recruiter),
    }), { mode: 0o600 });
    const env = { ...process.env, APP_GENERATION_SINGLE_IP: '0', APP_GENERATION_DATA: directory, APP_GENERATION_INVITES_FILE: invitesFile,
      APP_GENERATION_WEB_ORIGIN: origin, APP_GENERATION_WEB_PORT: '5478', APP_GENERATION_PREVIEW_ORIGIN: preview, APP_GENERATION_PREVIEW_PORT: '5479' };
    for (const entry of ['server/api.mjs', 'server/preview.mjs']) {
      services.push(spawn(process.execPath, [entry], { env, stdio: ['ignore', 'inherit', 'inherit'] }));
    }
    for (let attempt = 0; ; attempt += 1) {
      if (await fetch(endpoint('/access')).then((r) => r.ok, () => false)) break;
      assert.ok(attempt < 120 && services.every((child) => child.exitCode === null), 'Local app did not start');
      await wait(100);
    }
  }
  const anonymousCatalog = await fetch(endpoint('/examples'));
  assert.equal(anonymousCatalog.headers.has('set-cookie'), false);
  const { examples } = await anonymousCatalog.json();
  assert.deepEqual(examples.map(({ id }) => id), ['ledger', 'nutrition', 'ppt']);
  assert.ok(examples.every(({ request, versionLabel, checks }) => request && versionLabel && checks.length > 1));
  assert.equal((await fetch(endpoint('/projects'))).status, 401);
  assert.equal((await fetch(endpoint('/model-settings'))).status, 401);
  for (const { url } of examples) {
    assert.equal(new URL(url).origin, preview);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts;.*connect-src 'none'/u);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const privateTicket = '0'.repeat(43);
  assert.equal((await fetch(preview + '/p/' + privateTicket + '/index.html')).status, 404);

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const company = await browser.newContext();
  const page = await company.newPage();
  await page.goto(origin + '/#examples');
  await page.getByRole('main', { name: '公开案例', exact: true }).waitFor();
  const caseNav = page.getByRole('navigation', { name: '示例项目列表' });
  await page.getByRole('link', { name: '返回登录' }).waitFor();
  await page.getByRole('heading', { name: '需求与生成', exact: true }).waitFor();
  await page.getByRole('heading', { name: '应用预览', exact: true }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: '应用需求' }).getAttribute('readonly'), '');
  const ledger = page.frameLocator('iframe[title="家庭记账本案例预览"]');
  await ledger.locator('input[name="date"]').fill('2026-11-10');
  await ledger.locator('select[name="kind"]').selectOption('支出');
  await ledger.locator('select[name="category"]').selectOption('餐饮');
  await ledger.locator('input[name="amount"]').pressSequentially('200');
  await ledger.locator('input[name="note"]').pressSequentially('Demo grocery');
  await ledger.getByRole('button', { name: '添加账目' }).click();
  await ledger.getByText('Demo grocery', { exact: true }).waitFor();
  await ledger.getByTestId('monthly-balance').filter({ hasText: /200\.00/u }).waitFor();
  await caseNav.getByRole('button', { name: '健身每日摄入营养生成器', exact: true }).click();
  const nutrition = page.frameLocator('iframe[title="健身每日摄入营养生成器案例预览"]');
  await nutrition.getByLabel('身高（厘米）', { exact: true }).fill('175');
  await nutrition.getByLabel('体重（公斤）', { exact: true }).fill('70');
  await nutrition.getByRole('button', { name: /计算/u }).click();
  await nutrition.getByText('每日目标热量', { exact: true }).waitFor();
  await nutrition.getByText(/2,?310/u).first().waitFor();
  await page.goto(origin + '/#examples/ppt');
  const ppt = page.frameLocator('iframe[title="PPT 制作工具案例预览"]');
  await ppt.getByLabel('演示标题').fill('产品体验');
  await ppt.getByLabel('幻灯片大纲').fill('目标 | 验证业务闭环\n行动 | 发布三个样例');
  await ppt.getByRole('button', { name: '生成幻灯片' }).click();
  await ppt.getByText('验证业务闭环', { exact: true }).waitFor();
  await ppt.getByRole('button', { name: '导出 PPTX' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 PPTX', exact: true }).click();
  const exported = await download;
  assert.equal(exported.suggestedFilename(), 'presentation.pptx');
  const archive = await JSZip.loadAsync(await readFile(await exported.path()));
  assert.match(await archive.file('ppt/slides/slide1.xml').async('string'), /验证业务闭环/u);
  assert.deepEqual(await company.cookies(), []);

  await page.getByRole('link', { name: '去登录', exact: true }).click();
  await page.getByLabel('邀请码', { exact: true }).fill(recruiter);
  await page.getByRole('button', { name: '进入工作台' }).click();
  await page.getByRole('button', { name: '退出工作台' }).waitFor();
  const read = async (context, path) => {
    const response = await context.request.get(endpoint(path));
    assert.equal(response.status(), 200, path);
    return response.json();
  };
  const companyAccess = await read(company, '/access');
  assert.ok(companyAccess.workspace);
  assert.deepEqual(await read(company, '/projects'), []);
  assert.equal((await read(company, '/model-settings')).canCreateProject, false);
  await page.getByRole('link', { name: '体验案例', exact: true }).click();
  await page.getByRole('link', { name: '返回工作台' }).waitFor();

  for (const code of [reviewer, owner].filter(Boolean)) {
    const context = await browser.newContext();
    const response = await context.request.post(endpoint('/access'), { headers: { Origin: origin }, data: { code } });
    assert.equal(response.status(), 200);
    assert.notEqual((await response.json()).workspace, companyAccess.workspace);
    assert.deepEqual(await read(context, '/examples'), { examples });
    await context.request.delete(endpoint('/access'), { headers: { Origin: origin } });
    await context.close();
  }
  const switchInvite = async (code) => {
    const response = await company.request.post(endpoint('/access'), { headers: { Origin: origin }, data: { code } });
    assert.equal(response.status(), 200);
    return (await response.json()).workspace;
  };
  assert.equal(await switchInvite(recruiter), companyAccess.workspace);
  const reviewerWorkspace = await switchInvite(reviewer);
  assert.notEqual(reviewerWorkspace, companyAccess.workspace);
  assert.equal(await switchInvite(reviewer), reviewerWorkspace);
  const newCompanyWorkspace = await switchInvite(recruiter);
  assert.notEqual(newCompanyWorkspace, reviewerWorkspace);
  assert.notEqual(newCompanyWorkspace, companyAccess.workspace);
  await company.request.delete(endpoint('/access'), { headers: { Origin: origin } });
  console.log('PASS native anonymous workbench, ledger, nutrition, valid PPTX download, existing and recruiting invites, and model gate');
} finally {
  await browser?.close();
  await Promise.all(services.map(async (child) => {
    if (child.exitCode === null && child.kill()) await once(child, 'exit');
  }));
}

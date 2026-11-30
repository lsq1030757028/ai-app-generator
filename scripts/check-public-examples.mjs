import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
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
  assert.deepEqual(examples.map(({ id }) => id), ['temperature', 'checklist']);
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
  await page.getByRole('heading', { name: '体验案例', exact: true }).waitFor();
  await page.getByRole('link', { name: '返回登录' }).waitFor();
  const converter = page.frameLocator('iframe[title="温度换算案例预览"]');
  const temperature = converter.getByRole('spinbutton', { name: '摄氏温度' });
  await temperature.pressSequentially('37');
  assert.equal(await temperature.inputValue(), '37');
  await converter.getByRole('button', { name: '换算' }).click();
  await converter.getByTestId('temperature-output').filter({ hasText: '98.60 °F' }).waitFor();
  await page.getByRole('button', { name: '活动准备清单', exact: true }).click();
  const checklist = page.frameLocator('iframe[title="活动准备清单案例预览"]');
  const venue = checklist.getByRole('checkbox', { name: '确认活动场地' });
  await checklist.getByText('3 项待完成', { exact: true }).waitFor();
  await venue.check();
  await checklist.getByText('2 项待完成', { exact: true }).waitFor();
  await venue.uncheck();
  await checklist.getByText('3 项待完成', { exact: true }).waitFor();
  assert.deepEqual(await company.cookies(), []);

  await page.getByRole('link', { name: '返回登录' }).click();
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
  console.log('PASS anonymous sample interactions, preview isolation, recruiting invite, existing invites and model gate');
} finally {
  await browser?.close();
  await Promise.all(services.map(async (child) => {
    if (child.exitCode === null && child.kill()) await once(child, 'exit');
  }));
}

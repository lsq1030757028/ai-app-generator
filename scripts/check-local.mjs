import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import { digest } from '../server/runner/contracts.mjs';
import { readyFile } from '../server/runner/preview-entry.mjs';

const directory = await mkdtemp(join(tmpdir(), 'app-generation-browser-'));
const origin = process.env.APP_GENERATION_WEB_ORIGIN ?? 'http://127.0.0.1:4178';
let stopped = false;
const processes = ['api', 'preview', 'worker'].map((service) => {
  const env = { ...process.env, APP_GENERATION_DATA: directory };
  if (service !== 'worker') {
    delete env.DEEPSEEK_API_KEY;
    delete env.OPENAI_API_KEY;
  }
  const child = spawn(process.execPath, [`server/${service}.mjs`], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  child.once('exit', () => { stopped = true; });
  return child;
});

async function waitForService() {
  for (let i = 0; i < 40 && !stopped; i += 1) {
    try { if ((await fetch(origin)).ok) return; } catch { /* server is starting */ }
    await wait(250);
  }
  throw new Error('Local application did not start on the project port');
}

let browser;
try {
  await waitForService();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByRole('textbox', { name: '项目名称' }).fill('Workshop checklist');
  await page.getByRole('button', { name: '创建项目，下一步描述应用' }).click();
  await page.getByRole('textbox', { name: '应用需求' }).fill(
    'Build a workshop checklist in English. Start with one unchecked item called Charge laptop. Let the user enter an item using a field labeled New item and add it using the Add item button. Each item has a checkbox labeled by its own text. Display a live count as "N remaining". A Clear completed button removes completed items and preserves unchecked items.',
  );
  await page.getByRole('button', { name: '生成应用' }).click();
  const confirm = page.getByRole('button', { name: '按此方案生成' });
  const frame = page.frameLocator('iframe[title="生成应用"]');
  await Promise.race([
    frame.getByRole('checkbox', { name: 'Charge laptop', exact: true }).waitFor({ timeout: 180_000 }),
    confirm.waitFor({ timeout: 180_000 }).then(async () => {
      await confirm.click();
      await frame.getByRole('checkbox', { name: 'Charge laptop', exact: true }).waitFor({ timeout: 180_000 });
    }),
  ]);
  await frame.getByRole('textbox', { name: 'New item', exact: true }).fill('Pack projector');
  await frame.getByRole('button', { name: 'Add item', exact: true }).click();
  await frame.getByRole('checkbox', { name: 'Pack projector', exact: true }).check();
  await frame.getByRole('button', { name: 'Clear completed', exact: true }).click();
  await frame.getByRole('checkbox', { name: 'Pack projector', exact: true }).waitFor({ state: 'hidden' });
  await frame.getByRole('checkbox', { name: 'Charge laptop', exact: true }).waitFor();
  await frame.getByText('1 remaining', { exact: true }).waitFor();

  const versionId = await page.getByLabel('应用版本').inputValue();
  const preview = await page.getByTitle('生成应用', { exact: true }).getAttribute('src');
  const report = await (await context.request.get(`${origin}/api/versions/${versionId}/evidence`)).json();
  assert.equal(digest(report.preview.entries), report.preview.entryDigest);
  for (const { name, contentDigest } of report.preview.entries) {
    const response = await context.request.get(new URL(name, preview).href);
    assert.ok(response.ok(), `Preview entry unavailable: ${name}`);
    if (name !== readyFile) assert.equal(digest(await response.text()), contentDigest);
  }
  const rejected = await fetch(`${origin}/api/versions/${versionId}/source`);
  assert.equal(rejected.status, 404);
  await page.reload();
  await frame.getByRole('checkbox', { name: 'Charge laptop', exact: true }).waitFor();
  const frameBox = await page.getByTitle('生成应用', { exact: true }).boundingBox();
  const renderedWidth = await frame.locator('html').evaluate((root) => root.clientWidth);
  assert.ok(frameBox.width > 390 && Math.abs(frameBox.width - renderedWidth) < 20, `Unexpected preview widths ${frameBox.width} / ${renderedWidth}`);
  const projects = await (await context.request.get(`${origin}/api/projects`)).json();
  const created = projects.find(({ title }) => title === 'Workshop checklist');
  assert.ok(created, 'The created project should be visible to the browser session');
  const project = await (await context.request.get(`${origin}/api/projects/${created.id}`)).json();
  assert.equal(project.head_version_id, versionId);
  const run = await (await context.request.get(`${origin}/api/runs/${project.latestRun}`)).json();
  assert.equal(run.status, 'succeeded');

  await mkdir('data/local-browser-check', { recursive: true });
  await frame.locator('body').evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'data/local-browser-check/workbench.png' });
  await writeFile('data/local-browser-check/evidence.json', JSON.stringify({ fixtureDirectory: directory, projectId: project.id, versionId, report, run, browserInteraction: 'Add, check, clear, keep unchecked, count, refresh' }, null, 2));
  console.log(JSON.stringify({ result: 'passed', projectId: project.id, versionId, artifactDigest: report.artifactDigest, browserChecks: report.results.length, events: run.events.map(({ kind }) => kind) }));
} finally {
  await browser?.close();
  await Promise.all(processes.map(async (child) => {
    if (child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }));
}

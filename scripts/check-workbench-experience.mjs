import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const projectId = '671eec77-dbd2-4b5b-8fb3-25a4740360f1';
const runId = 'bc31e96e-4053-4c13-953b-12219819981f';
const clarificationId = '57cde66e-853d-439c-a693-88067022b688';
const proposalId = '65d39c83-93d2-4bcd-a17e-b416f99e35fd';
const revisedProposalId = 'dbee067a-2f56-4c45-bba8-e7ed2dd1f4de';
const artifact = 'a'.repeat(64);
const versionId = '97d633b1-6817-4158-9220-acf720912351';
const optScreenshotDir = process.argv[2];
const suggestion = '先做一版：输入演示大纲，自动拆页并预览，最后导出 PPTX。';
const proposal = {
  goal: '给团队做一个 PPT 工具',
  features: ['填写内容并预览', '导出 PPTX'],
  assumptions: ['无需登录'],
  evidence: [{ statement: '原需求希望制作 PPT 工具', source: 'user' }],
};
const project = { id: projectId, title: 'PPT工具', head_version_id: null, archived_at: null };
const run = { id: runId, projectId, instruction: '我想要做一个PPT工具', status: 'waiting_for_user',
  sourceBaseVersionId: null, questionId: clarificationId, question: '你希望这个工具解决什么问题？', events: [] };
const answers = [];
const streams = new Set();
const focusedRegressions = [];
let blockStream = false;

function addEvent(kind, payload) {
  const item = { seq: run.events.length + 1, kind, payload };
  run.events.push(item);
  for (const stream of streams) stream.write(`id: ${item.seq}\ndata: ${JSON.stringify(item)}\n\n`);
}

addEvent('clarification.requested', { questionId: clarificationId, question: run.question, suggestion });

function reply(res, payload, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

async function fixture(req, res, next) {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/fixture-preview') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html lang="zh-CN"><label>保留的编辑内容<input></label></html>');
  }
  if (!path.startsWith('/api/')) return next();
  if (path === '/api/access') return reply(res, { required: false, workspace: null });
  if (path === '/api/session') return reply(res, { epoch: 'fixture-epoch' });
  if (path === '/api/projects') return reply(res, [project]);
  if (path === `/api/projects/${projectId}`) return reply(res, { ...project, activeRun: run.status === 'succeeded' ? null : run.id,
    latestRun: run.id, observedAt: Date.now(), runEventSequence: run.events.length });
  if (path === `/api/projects/${projectId}/versions`) return reply(res, project.head_version_id ?
    [{ id: versionId, project_id: projectId, run_id: runId, artifact_digest: artifact }] : []);
  if (path === `/api/versions/${versionId}/preview-ticket`) return reply(res, { url: 'http://127.0.0.1:4693/fixture-preview',
    expiresAt: Date.now() + 30_000, readinessToken: 'fixture' });
  if (path === `/api/runs/${runId}`) return reply(res, run);
  if (path === `/api/runs/${runId}/events`) {
    if (blockStream) return reply(res, { error: 'fixture offline' }, 503);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': open\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
    return;
  }
  if (path === `/api/runs/${runId}/answer` && req.method === 'POST') {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    answers.push(body);
    if (run.questionId === clarificationId) {
      run.questionId = proposalId;
      run.question = '查看草案，确认后生成。';
      addEvent('clarification.requested', { questionId: proposalId, question: run.question, draft: proposal });
    } else if (body.answer === '让输出适合五分钟汇报') {
      run.status = 'running';
      run.questionId = null;
      run.question = null;
      addEvent('clarification.received', { questionId: proposalId });
      addEvent('run.progress', { phase: 'requirements', state: 'started' });
    } else {
      run.status = 'running';
      run.questionId = null;
      run.question = null;
      addEvent('specification.confirmed', { questionId: body.questionId, confirmationDigest: 'fixture' });
      addEvent('run.progress', { phase: 'build', state: 'started' });
    }
    return reply(res, run);
  }
  return reply(res, { error: 'Missing fixture' }, 404);
}

const server = await createServer({ configFile: false, cacheDir: await mkdtemp(join(tmpdir(), 'appgen-workbench-ui-')),
  server: { host: '127.0.0.1', port: 4693, strictPort: true },
  plugins: [{ name: 'workbench-experience-fixture', configureServer(app) { app.middlewares.use(fixture); } }] });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  await page.goto('http://127.0.0.1:4693/');
  const input = page.getByRole('textbox', { name: '澄清答复' });
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  await page.getByText(suggestion, { exact: true }).waitFor({ timeout: 3500 });
  await page.getByText('0 / 3000 字。', { exact: true }).waitFor();
  if (optScreenshotDir) await page.screenshot({ path: join(optScreenshotDir, 'ui-clarification-1360.png') });
  await page.getByRole('button', { name: '发送答复并继续' }).click();
  await page.getByRole('alert').getByText('请填写答复。', { exact: true }).waitFor();
  assert.equal(answers.length, 0);
  await input.focus();
  await input.press('Escape');
  assert.equal(await page.getByText(suggestion, { exact: true }).isVisible(), false);
  await page.reload();
  await input.focus();
  await input.dispatchEvent('compositionstart');
  await input.dispatchEvent('keydown', { key: 'Tab', isComposing: true });
  assert.equal(await input.inputValue(), '');
  await input.dispatchEvent('compositionend');
  await input.press('Tab');
  assert.equal(await input.inputValue(), suggestion);
  assert.equal(await input.evaluate((element) => element === document.activeElement), true);
  assert.equal(answers.length, 0);
  await input.press('Tab');
  assert.equal(await input.evaluate((element) => element === document.activeElement), false);
  await input.fill('你给一份规格');
  await page.getByRole('button', { name: '发送答复并继续' }).click();
  const draft = page.getByRole('region', { name: '规格草案' });
  await draft.waitFor();
  assert.equal(answers[0].answer, '你给一份规格');
  assert.equal(await draft.getByText('原需求希望制作 PPT 工具').isVisible(), true);
  const draftGoal = draft.getByRole('textbox', { name: '目标', exact: true });
  await draftGoal.fill('');
  await draft.getByRole('button', { name: '按此方案生成' }).click();
  await draft.getByText('请补充方案目标。').waitFor();
  assert.equal(await draftGoal.evaluate((element) => element === document.activeElement), true);
  assert.equal(answers.length, 1);
  await draftGoal.fill('我已编辑的规格目标');
  await page.getByText('正在保存草稿…', { exact: false }).waitFor({ state: 'hidden' });
  await page.reload();
  assert.equal(await draftGoal.inputValue(), '我已编辑的规格目标');
  await draft.getByRole('textbox', { name: '默认假设', exact: true }).fill('');
  await page.getByText('正在保存草稿…', { exact: false }).waitFor({ state: 'hidden' });
  await draft.getByRole('button', { name: '让 AI 调整方案' }).click();
  const revisionRequest = page.getByRole('textbox', { name: '希望怎样调整方案？' });
  assert.equal(await revisionRequest.evaluate((element) => element === document.activeElement), true);
  await revisionRequest.fill('让输出适合五分钟汇报');
  await page.getByRole('button', { name: '发送调整要求' }).click();
  await page.getByRole('progressbar', { name: '正在梳理需求' }).waitFor();
  assert.equal(await draftGoal.inputValue(), '我已编辑的规格目标');
  const revisedGoal = '给团队做一个五分钟汇报 PPT 工具';
  run.status = 'waiting_for_user';
  run.questionId = revisedProposalId;
  run.question = '核对调整后的规格。';
  addEvent('clarification.requested', { questionId: revisedProposalId, question: run.question, draft: { ...proposal, goal: revisedGoal } });
  await page.getByText(run.question, { exact: true }).first().waitFor();
  assert.equal(await draftGoal.inputValue(), revisedGoal);
  await draft.getByRole('button', { name: '按此方案生成' }).waitFor();
  await page.getByText('保留的规格编辑', { exact: true }).click();
  const keptAssumptions = page.getByRole('button', { name: '恢复默认假设：已清空' });
  if (await keptAssumptions.count()) {
    await keptAssumptions.click();
    assert.equal(await draft.getByRole('textbox', { name: '默认假设', exact: true }).inputValue(), '');
  } else focusedRegressions.push('a previous expressly empty assumptions edit must be recoverable');
  if (optScreenshotDir) await page.screenshot({ path: join(optScreenshotDir, 'ui-specification-1360.png') });
  const featureField = draft.getByRole('textbox', { name: '主要功能' });
  await featureField.fill(Array.from({ length: 7 }, (_, index) => `可验收的功能 ${index + 1}`).join('\n'));
  await draft.getByRole('button', { name: '按此方案生成' }).click();
  await draft.getByText('可保留 1–6 项功能，每项最多 200 字。', { exact: true }).waitFor({ timeout: 3500 });
  assert.equal(answers.length, 2);
  await featureField.fill('填写内容并预览\n用户可追加要求后重新生成\n导出 PPTX');
  await draft.getByRole('button', { name: '按此方案生成' }).click();
  const progress = page.getByRole('list', { name: '生成阶段' });
  await progress.locator('[aria-current="step"]').getByText('构建', { exact: true }).waitFor();
  await page.getByRole('progressbar', { name: '正在构建应用' }).waitFor();
  await page.getByRole('region', { name: '应用预览' }).locator('.preview-build-skeleton').waitFor();
  assert.equal(answers[2].questionId, revisedProposalId);
  const confirmation = JSON.parse(answers[2].answer);
  assert.deepEqual({ ...confirmation, assumptions: [] }, { kind: 'confirm-spec-draft', goal: revisedGoal,
    features: ['填写内容并预览', '用户可追加要求后重新生成', '导出 PPTX'], assumptions: [] });
  if (confirmation.assumptions.length) focusedRegressions.push('draft confirmation must forward restored empty assumptions');
  addEvent('run.progress', { phase: 'verification', state: 'repairing' });
  await progress.locator('[aria-current="step"]').getByText('检查交互', { exact: true }).waitFor();
  await page.getByRole('progressbar', { name: '正在修正并复验' }).waitFor();
  addEvent('run.progress', { phase: 'verification', state: 'started' });
  await page.getByRole('progressbar', { name: '正在检查交互' }).waitFor();
  addEvent('run.recovered', {});
  await page.getByRole('progressbar', { name: '正在接续任务' }).waitFor();
  if (await progress.locator('[aria-current="step"]').getAttribute('data-phase') !== 'verification') {
    focusedRegressions.push('a worker recovery without a new user answer must retain the confirmed verification phase');
  }
  addEvent('clarification.received', { questionId: revisedProposalId });
  addEvent('run.recovered', {});
  await progress.locator('[aria-current="step"][data-phase="requirements"]').waitFor();
  addEvent('run.progress', { phase: 'generation', state: 'continuing' });
  await page.getByRole('progressbar', { name: '正在接续任务' }).waitFor();
  if (optScreenshotDir) await page.screenshot({ path: join(optScreenshotDir, 'ui-continuing-1360.png') });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.getByRole('progressbar', { name: '正在接续任务' }).evaluate((node) => getComputedStyle(node).animationName), 'none');
  blockStream = true;
  for (const stream of streams) stream.end();
  await page.getByText('运行状态待核对', { exact: true }).waitFor();
  assert.equal(await progress.getAttribute('data-progress-mode'), 'unknown');
  assert.equal(await progress.getByRole('progressbar').count(), 0);
  blockStream = false;
  await page.getByRole('progressbar', { name: '正在接续任务' }).waitFor();
  assert.equal(answers.length, 3);
  run.status = 'queued';
  addEvent('run.paused', { reason: 'service_capacity', resumeAt: Date.now() + 60_000 });
  await page.getByRole('heading', { name: '任务已暂停', exact: true }).waitFor();
  assert.equal(await progress.getAttribute('data-progress-mode'), 'paused');
  assert.equal(await progress.getByRole('progressbar').count(), 0);
  await page.getByRole('button', { name: '取消运行' }).waitFor();
  run.status = 'running';
  addEvent('run.recovered', {});
  addEvent('run.progress', { phase: 'verification', state: 'continuing' });
  await page.getByRole('progressbar', { name: '正在接续任务' }).waitFor();
  project.head_version_id = versionId;
  run.status = 'succeeded';
  addEvent('version.committed', { versionId, artifactDigest: artifact });
  await page.getByRole('heading', { name: '已提交可用版本', exact: true }).waitFor();
  assert.equal(await progress.locator('[data-phase-state="done"]').count(), 5);
  await page.frameLocator('iframe[title="生成应用"]').getByRole('textbox', { name: '保留的编辑内容' }).waitFor();

  project.head_version_id = null;
  run.status = 'failed';
  run.events.length = 0;
  addEvent('run.progress', { phase: 'requirements', state: 'started' });
  addEvent('clarification.requested', { questionId: clarificationId, question: '项目标题是否使用 Quarterly Review？' });
  addEvent('specification.rejected', { reason: 'A user reference must be an exact substring of a userFacts entry.' });
  addEvent('requirements.rejected', { reason: 'Max turns (3) exceeded' });
  addEvent('requirements.rejected', { reason: 'rules: Too big: expected array to have <=6 items' });
  addEvent('build.failed', { diagnostics: [{ text: 'Internal compiler fixture diagnostic' }] });
  addEvent('private.unknown', { reason: 'Internal fixture event' });
  addEvent('verification.completed', { results: [
    { title: '保存后更新列表', passed: true },
    { title: '导出的文件保留每页正文', passed: false, error: 'Internal browser fixture' },
  ] });
  run.failure = { code: 'acceptance_plan_invalid', reason: 'Fixture message resembles a build failure.' };
  addEvent('run.failed', run.failure);
  await page.reload();
  await page.getByRole('heading', { name: '验收条件未通过校验', exact: true }).waitFor();
  await page.getByRole('button', { name: '编辑保留的需求', exact: true }).waitFor();
  assert.equal(await page.getByText('暂未确认执行中间文件的保存位置。', { exact: false }).count(), 0);
  const history = page.locator('details.run-history').first();
  await history.getByText('本次需求与过程记录', { exact: true }).click();
  const historyText = await history.innerText();
  if (/specification\.rejected|private\.unknown|Internal .*fixture|exact substring|Max turns|Too big|Acceptance planning/i.test(historyText)) {
    focusedRegressions.push('user-visible history must keep internal drafting, budget and planning diagnostics out');
  }
  assert.match(historyText, /我想要做一个PPT工具/u);
  assert.match(historyText, /项目标题是否使用 Quarterly Review？/u);
  assert.match(historyText, /正在调整方案/u);
  assert.match(historyText, /正在校准验收条件/u);
  assert.match(historyText, /1\/2 条检查通过/u);
  assert.match(historyText, /导出的文件保留每页正文/u);
  run.events.pop();
  run.failure = { code: 'runtime_unsupported', reason: 'Fixture message without a known phrase', missingCapabilities: [
    { capability: 'persistent_data', detail: '账目跨刷新可见', quote: '保存账目', limitation: '应用数据刷新后会重置。' },
    { capability: 'external_service', detail: '实时汇率接口', quote: '读取汇率', limitation: '当前预览无法连接外部服务。' },
  ] };
  addEvent('run.failed', run.failure);
  await page.reload();
  await page.getByRole('heading', { name: '当前应用环境暂不支持这项需求', exact: true }).waitFor();
  const missing = page.getByRole('list', { name: '缺少的运行能力' });
  assert.deepEqual(await missing.getByRole('listitem').allTextContents(), [
    '账目跨刷新可见 应用数据刷新后会重置。', '实时汇率接口 当前预览无法连接外部服务。',
  ]);
  run.events.pop();
  delete run.failure;
  const fileNameAdvice = 'PPTX 导出使用一个固定的 ASCII 文件名，可用 presentation.pptx。文稿标题仍可使用中文。';
  addEvent('requirements.adjustment_required', { category: 'verification_limit', summary: fileNameAdvice });
  addEvent('run.failed', { reason: fileNameAdvice });
  await page.reload();
  await page.getByRole('heading', { name: '调整这一项后可以继续', exact: true }).waitFor();
  await page.locator('.run-card').getByText(fileNameAdvice, { exact: true }).waitFor();
  assert.deepEqual(focusedRegressions, []);
  console.log('PASS workbench clarification, Tab, editable proposal, real progress, recovery, delivery and user-readable failure history');
} finally {
  await browser?.close();
  for (const stream of streams) stream.end();
  await server.close();
}

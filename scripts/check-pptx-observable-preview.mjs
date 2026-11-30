import assert from 'node:assert/strict';
import { freezeRulePlan, pptxPreviewLandmark, pptxPreviewTestIds, rulePlanSchema, verificationJobInput } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/, 'Pass the immutable verification image ID');
const heading = { by: 'testid', role: '', name: pptxPreviewTestIds.appendHeading };
const body = { by: 'testid', role: '', name: pptxPreviewTestIds.appendBody };
const outlineHeading = { by: 'testid', role: '', name: pptxPreviewTestIds.outlineHeading };
const outlineBody = { by: 'testid', role: '', name: pptxPreviewTestIds.outlineBody };
const plan = freezeRulePlan({ schema: rulePlanSchema, route: 'source', goal: 'The appended slide appears after applying the command',
  rules: [{ id: 'observed-preview', description: 'Previously absent slide heading and body appear and are readable' }],
  cases: [{ id: 'check-preview', ruleId: 'observed-preview', title: 'Apply and read the appended slide', steps: [
    { action: 'visible', target: outlineHeading, value: '' }, { action: 'text', target: outlineHeading, value: 'Existing slide' },
    { action: 'visible', target: outlineBody, value: '' }, { action: 'text', target: outlineBody, value: 'Existing details' },
    { action: 'hidden', target: heading, value: '' }, { action: 'hidden', target: body, value: '' },
    { action: 'click', target: { by: 'role', role: 'button', name: 'Apply' }, value: '' },
    { action: 'visible', target: heading, value: '' }, { action: 'text', target: heading, value: '下一步计划' },
    { action: 'visible', target: body, value: '' }, { action: 'text', target: body, value: '下季度进入两个新城市。' },
  ] }] });

async function check(mode) {
  const previewContent = mode === 'feedback' ? '<div role="status">{appended}</div>' : '{appended}';
  const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function App() {
  const [applied, setApplied] = useState(false);
  const appended = <><h2 data-testid="${heading.name}">下一步计划</h2>
    <p data-testid="${body.name}"><span style={{opacity: ${mode === 'opacity' ? 0 : 1}}}>下季度进入两个新城市。</span></p></>;
  return <><button onClick={() => setApplied(true)}>Apply</button>
    <aside><h2 data-testid="${outlineHeading.name}">Not a slide</h2></aside>
    <section data-testid="${pptxPreviewLandmark}" aria-label="Slide preview">
      <h2 data-testid="${outlineHeading.name}">Existing slide</h2><p data-testid="${outlineBody.name}">Existing details</p>
      <h2 data-testid="${outlineHeading.name}">Second slide</h2><p data-testid="${outlineBody.name}">Second details</p>
      ${mode !== 'off-preview' ? `{(applied || ${mode === 'preexisting'}) && <div style={{opacity: applied ? 1 : 0}}>${previewContent}</div>}` : ''}
    </section>
    ${mode === 'off-preview' ? '{applied && <aside role="status">{appended}</aside>}' : ''}
  </>;
}
createRoot(document.getElementById('root')!).render(<App />);` };
  const build = await isolatedJob('build', { files }, { image });
  assert.equal(build.status, 'built');
  return isolatedJob('verify', verificationJobInput(build, plan), { image });
}

const visible = await check('visible');
assert.equal(visible.status, 'verified', JSON.stringify(visible.results));
for (const [mode, error] of [
  ['preexisting', /detached/iu], ['opacity', /visually rendered/iu],
  ['off-preview', /belong to the slide preview/iu], ['feedback', /belong to the slide preview/iu],
]) {
  const result = await check(mode);
  assert.equal(result.status, 'check_failed', `${mode}: ${JSON.stringify(result.results)}`);
  assert.match(result.results[0].error, error);
}
console.log('PASS actual browser scopes outline markers to first slide in preview, verifies new appendix and rejects preexisting elements, opacity-zero text and feedback copy');

const changedTitle = '状态回显新标题';
const changedBullet = '收入稳中向好';
const titleTarget = { by: 'testid', role: '', name: 'live-title' };
const bulletTarget = { by: 'testid', role: '', name: 'live-bullet' };
const literalEdit = (target, inputLabel, input, expected) => [
  { action: 'hidden', target, value: expected, previewTextChange: 'before-input' },
  { action: 'fill', target: { by: 'label', role: '', name: inputLabel }, value: input },
  { action: 'text', target, value: expected, previewTextChange: 'after-input' },
];
const livePlan = { schema: rulePlanSchema, route: 'source', goal: 'Preview title and bullets update while typing',
  rules: [{ id: 'live-preview', description: 'Real editable content follows both fields' }],
  cases: [{ id: 'live-edit', ruleId: 'live-preview', title: 'Title and multiline text change immediately in the preview', steps: [
    ...literalEdit(titleTarget, 'Title', changedTitle, changedTitle),
    ...literalEdit(bulletTarget, 'Body', `${changedBullet}\n下季度继续跟踪。`, changedBullet),
    { action: 'click', target: { by: 'role', role: 'button', name: 'Next' }, value: '' },
    { action: 'text', target: { by: 'testid', role: '', name: 'page-number' }, value: '2' },
  ] }] };
const frozenLivePlan = freezeRulePlan(livePlan);
const mismatched = structuredClone(livePlan);
mismatched.cases[0].steps[1].value = '别的标题';
assert.throws(() => freezeRulePlan(mismatched), /matching field edit/iu);

async function checkLive(mode) {
  const showTitle = `<h2 data-testid="${titleTarget.name}">{${mode === 'static' ? JSON.stringify(changedTitle) : 'title'}}</h2>`;
  const previewTitle = mode === 'outside' ? '<h2>原始标题</h2>' : mode === 'status' ? `<aside role="status">${showTitle}</aside>` : showTitle;
  const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function App() {
  const [title, setTitle] = useState('原始标题');
  const [body, setBody] = useState('原始正文');
  const [page, setPage] = useState(1);
  return <><label htmlFor="title-input">Title</label><input id="title-input" value={title} onChange={(event) => setTitle(event.currentTarget.value)} />
    <label htmlFor="body-input">Body</label><textarea id="body-input" value={body} onChange={(event) => setBody(event.currentTarget.value)} />
    <button type="button" onClick={() => setPage(2)}>Next</button>
    ${mode === 'outside' ? `<aside role="status">${showTitle}</aside>` : ''}
    <section data-testid="${pptxPreviewLandmark}" aria-label="Slide preview">
      ${previewTitle}
      <p data-testid="${bulletTarget.name}"><span style={{opacity: ${mode === 'live-opacity' ? 0 : 1}}}>{body.split('\\n')[0]}</span></p>
      <span data-testid="page-number">{page}</span>
    </section>
  </>;
}
createRoot(document.getElementById('root')!).render(<App />);` };
  const build = await isolatedJob('build', { files }, { image });
  assert.equal(build.status, 'built');
  return isolatedJob('verify', verificationJobInput(build, frozenLivePlan), { image });
}

const live = await checkLive('positive');
assert.equal(live.status, 'verified', JSON.stringify(live.results));
for (const [mode, error] of [
  ['static', /already present before/iu], ['outside', /actual slide preview/iu],
  ['status', /belong to the slide preview/iu], ['live-opacity', /visually rendered/iu],
]) {
  const checked = await checkLive(mode);
  assert.equal(checked.status, 'check_failed', `${mode}: ${JSON.stringify(checked.results)}`);
  assert.match(checked.results[0].error, error);
}
console.log('PASS actual browser proves title and multiline body edit the preview before page navigation, rejects static and status text or invisible input echoes');

const pageCount = { by: 'testid', role: '', name: 'preview-slide-count' };
const pageText = { by: 'testid', role: '', name: 'preview-slide-body' };
const navigationPlan = freezeRulePlan({ schema: rulePlanSchema, route: 'source', goal: 'Show the opening slide and view another real slide',
  rules: [{ id: 'page-state', description: 'Preview shows actual content and changes it after navigation' }],
  cases: [{ id: 'initial-and-next', ruleId: 'page-state', title: 'Opening slide count and page navigation', steps: [
    { action: 'text', target: pageCount, value: '3 页', previewTextChange: 'initial-state' },
    { action: 'text', target: pageText, value: '第一页内容', previewTextChange: 'initial-state' },
    { action: 'hidden', target: pageText, value: '第二页正文', previewTextChange: 'before-navigation' },
    { action: 'click', target: { by: 'role', role: 'button', name: '下一页' }, value: '' },
    { action: 'text', target: pageText, value: '第二页正文', previewTextChange: 'after-navigation' },
  ] }] });

async function checkNavigation(mode) {
  const counts = `<span data-testid="${pageCount.name}">{slides.length} 页</span>`;
  const body = ` <p data-testid="${pageText.name}">{slides[selected]}</p>`;
  const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function App() {
  const slides = ['第一页内容', '第二页正文', '第三页结论'];
  const [selected, setSelected] = useState(0);
  return <><button type="button" onClick={() => setSelected((current) => Math.min(current + 1, slides.length - 1))}>下一页</button>
    ${mode === 'initial-feedback' ? `<aside role="status">${counts}</aside>` : ''}
    <section data-testid="${pptxPreviewLandmark}" aria-label="Slide preview">
      ${mode !== 'initial-feedback' ? counts : ''}
      ${mode === 'navigation-feedback' ? `<p data-testid="${pageText.name}">{slides[0]}</p>{selected > 0 && <aside role="status">第二页正文</aside>}` : body}
    </section>
  </>;
}
createRoot(document.getElementById('root')!).render(<App />);` };
  const build = await isolatedJob('build', { files }, { image });
  assert.equal(build.status, 'built');
  return isolatedJob('verify', verificationJobInput(build, navigationPlan), { image });
}

const nextPage = await checkNavigation('actual');
assert.equal(nextPage.status, 'verified', JSON.stringify(nextPage.results));
const initialFeedback = await checkNavigation('initial-feedback');
assert.equal(initialFeedback.status, 'check_failed');
assert.match(initialFeedback.results[0].error, /actual slide preview/iu);
const navFeedback = await checkNavigation('navigation-feedback');
assert.equal(navFeedback.status, 'check_failed');
assert.deepEqual(navFeedback.results[0].checks.at(-1), { expected: '第二页正文', actual: '第一页内容' });
console.log('PASS painted initial preview and true slide changes; rejects a readiness count outside preview and a navigation toast over unchanged content');

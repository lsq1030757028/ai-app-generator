import assert from 'node:assert/strict';
import { freezeRulePlan, rulePlanSchema, verificationJobInput } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/, 'Pass the immutable verification image ID');
const title = '年度战略规划 Q1';
const heading = '本季度目标';
const paragraphs = ['提升客户留存；打好基础。', '扩展海外市场！'];
const second = { heading: '后续跟进', description: '每月检查一次。' };
const fileName = 'presentation.pptx';
const trigger = '导出 PPTX';
const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import PptxGenJS from 'pptxgenjs';
function App() {
  const [title, setTitle] = useState('初始文档');
  const [heading, setHeading] = useState('示例标题');
  const [body, setBody] = useState('示例正文');
  async function exportDeck() {
    const deck = new PptxGenJS();
    deck.title = title;
    const first = deck.addSlide();
    first.addText(heading, {x: 1, y: 0.5, w: 8, h: 0.4});
    body.split('\\n').forEach((line, index) => first.addText(line, {x: 1, y: 1 + index * 0.5, w: 8, h: 0.4}));
    const second = deck.addSlide();
    second.addText(${JSON.stringify(second.heading)}, {x: 1, y: 0.5, w: 8, h: 0.4});
    second.addText(${JSON.stringify(second.description)}, {x: 1, y: 1, w: 8, h: 0.4});
    const bytes = await deck.write({outputType: 'arraybuffer'});
    (window as any).workbenchDownloadPptx(${JSON.stringify(fileName)}, bytes);
  }
  return <><label htmlFor="title">文档标题</label><input id="title" value={title} onChange={event => setTitle(event.currentTarget.value)} />
    <label htmlFor="heading">该页标题</label><input id="heading" value={heading} onChange={event => setHeading(event.currentTarget.value)} />
    <label htmlFor="body">该页正文</label><textarea id="body" value={body} onChange={event => setBody(event.currentTarget.value)} />
    <button type="button" onClick={exportDeck}>${trigger}</button></>;
}
createRoot(document.getElementById('root')!).render(<App />);` };
const build = await isolatedJob('build', { files, pptxExport: { fileName, trigger } }, { image });
assert.equal(build.status, 'built', JSON.stringify(build));

const edited = { heading, paragraphs };
const expectations = [
  ['exact', title, [edited, second]],
  ['punctuation', title, [{ heading, paragraphs: paragraphs.map((line) => line.replace(/[。！]/gu, '')) }, second]],
  ['body-order', title, [{ heading, paragraphs: [...paragraphs].reverse() }, second]],
  ['extra-actual-line', title, [{ heading, paragraphs: paragraphs.slice(0, 1) }, second]],
  ['slide-order', title, [second, edited]],
  ['metadata', '错误文档标题', [edited, second]],
  ['legacy-no-reinterpretation', title, [{ heading, description: paragraphs.join('；') }, second]],
];
const fill = (name, value) => ({ action: 'fill', target: { by: 'label', role: '', name }, value });
const cases = expectations.map(([id, expectedTitle, slides]) => ({ id, ruleId: 'export', title: id, steps: [
  fill('文档标题', title), fill('该页标题', heading), fill('该页正文', paragraphs.join('\n')),
  { action: 'download', target: { by: 'role', role: 'button', name: trigger }, value: fileName, deck: { title: expectedTitle, slides } },
] }));
// Keep the same six-case limit as production. The second batch proves a legacy exact assertion stays exact.
for (const batch of [cases.slice(0, 6), cases.slice(6)]) {
  const plan = freezeRulePlan({ schema: rulePlanSchema, goal: 'Download two actual slides with the exact edited body as ordered paragraphs',
    route: 'source', delivery: 'pptx', rules: [{ id: 'export', description: 'Use actual PowerPoint bytes' }], cases: batch });
  const result = await isolatedJob('verify', verificationJobInput(build, plan), { image });
  assert.equal(result.status, 'check_failed');
  for (const entry of result.results) {
    assert.equal(entry.passed, entry.id === 'exact', JSON.stringify(entry));
    if (entry.passed) {
      assert.equal(entry.checks.at(-1).slides, 2);
      assert.match(entry.checks.at(-1).downloadDigest, /^[a-f0-9]{64}$/u);
    } else assert.match(entry.error, /expected outline text|title metadata/iu);
  }
}
console.log('PASS actual Chromium downloads verify exact ordered paragraphs, punctuation, slide order and metadata; old single-paragraph receipts stay exact');

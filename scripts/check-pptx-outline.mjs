import assert from 'node:assert/strict';
import { freezeRulePlan, verificationJobInput } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/u);
const slides = [
  { heading: 'Overview', description: 'Findings & decisions' },
  { heading: 'Reliability', description: '98 percent pass rate' },
  { heading: 'Actions', description: 'Verify the recovery flow' },
];
const title = 'Quality & review';
const button = { by: 'role', role: 'button', name: 'Export PPTX' };
const fileName = 'generated-presentation.pptx';
const plan = freezeRulePlan({
  schema: 'rule-plan/v1', goal: 'Export the three ordered outline slides without a cover', route: 'source', delivery: 'pptx',
  rules: [{ id: 'outline-export', description: 'Write the provided outline and title to the file', capability: 'missing' }],
  cases: [{ id: 'outline-file', ruleId: 'outline-export', title: 'Verify the PPTX file', steps: [
    { action: 'visible', target: button, value: '' },
    { action: 'download', target: button, value: fileName, deck: { title, slides } },
  ] }],
});

async function check(label, exportedSlides, exportedTitle, expectedFailure) {
  const source = `import { createRoot } from 'react-dom/client';
import pptxgen from 'pptxgenjs';
async function save() {
  const deck = new pptxgen();
  deck.title = ${JSON.stringify(exportedTitle)};
  for (const row of ${JSON.stringify(exportedSlides)}) {
    const slide = deck.addSlide();
    if (${label === 'wrong-template-heading'}) slide.addText('Summary', { x: 0.5, y: 0.1, w: 8, h: 0.3 });
    slide.addText(row.heading, { x: 0.5, y: 0.5, w: 8, h: 0.6 });
    slide.addText(row.description, { x: 0.5, y: 1.4, w: 8, h: 0.6 });
  }
  const bytes = await deck.write({ outputType: 'arraybuffer' });
  window.workbenchDownloadPptx('${fileName}', bytes as ArrayBuffer);
}
createRoot(document.getElementById('root')!).render(<button onClick={save}>Export PPTX</button>);`;
  const built = await isolatedJob('build', { files: { 'src/main.tsx': source },
    pptxExport: { fileName, trigger: button.name } }, { image });
  assert.equal(built.status, 'built', JSON.stringify(built));
  const report = await isolatedJob('verify', verificationJobInput(built, plan), { image });
  assert.equal(report.status, expectedFailure ? 'check_failed' : 'verified', JSON.stringify(report));
  if (expectedFailure) assert.match(report.results[0].error, expectedFailure);
  return { label, check: report.results[0] };
}

const observations = [
  await check('correct-deck', slides, title),
  await check('extra-cover', [{ heading: title, description: 'Cover' }, ...slides], title, /Expected 3 PowerPoint slides, found 4/),
  await check('wrong-order', [slides[1], slides[0], slides[2]], title, /slide 1 does not match/),
  await check('wrong-content', [slides[0], { ...slides[1], description: '89 percent pass rate' }, slides[2]], title, /slide 2 does not match/),
  await check('swapped-fields', [slides[0], { heading: slides[1].description, description: slides[1].heading }, slides[2]], title, /slide 2 does not match/),
  await check('wrong-template-heading', slides, title, /slide 1 does not match/),
  await check('rich-text-heading', [{ ...slides[0], heading: [{ text: 'Over', options: { bold: true } }, { text: 'view' }] }, ...slides.slice(1)], title),
  await check('wrong-title', slides, 'Wrong metadata', /title metadata/),
];
console.log(JSON.stringify({ verdict: 'pass', job_image: image, observations }));

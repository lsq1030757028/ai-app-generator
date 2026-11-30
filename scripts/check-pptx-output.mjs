import assert from 'node:assert/strict';
import { freezeRulePlan, verificationJobInput } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const input = {
  files: { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import pptxgen from 'pptxgenjs';
async function save() {
  const deck = new pptxgen();
  for (const title of ['Quarterly review', 'Availability', 'Actions']) {
    deck.addSlide().addText(title, { x: 0.5, y: 0.5 });
  }
  const bytes = await deck.write({ outputType: 'arraybuffer' });
  window.workbenchDownloadPptx('review.pptx', bytes as ArrayBuffer);
}
function App() {
  const [status, setStatus] = useState('Checking download');
  useEffect(() => { save().then(() => setStatus('Unexpected automatic download'), () => setStatus('Automatic export blocked')); }, []);
  return <main><h1>Quarterly review</h1><p>{status}</p><button type="button" onClick={() => save().then(() => setStatus('Unexpected help download'), () => setStatus('Help click cannot export'))}>Help</button><button type="button" onClick={save}>Export PPTX</button></main>;
}
createRoot(document.getElementById('root')!).render(<App />);
` },
};
const denied = await isolatedJob('build', input, { image });
assert.equal(denied.status, 'build_error');
assert.match(denied.diagnostics[0].text, /Import not available/);
const build = await isolatedJob('build', { ...input, pptxExport: { fileName: 'review.pptx', trigger: 'Export PPTX' } }, { image });
assert.equal(build.status, 'built', JSON.stringify(build.diagnostics));
const target = (role, name) => ({ by: 'role', role, name });
const plan = freezeRulePlan({ schema: 'rule-plan/v1', goal: 'Export a three-slide presentation', route: 'source', delivery: 'pptx',
  rules: [{ id: 'slides.export', description: 'Export the deck as a PowerPoint file', capability: 'missing' }],
  cases: [{ id: 'download-deck', ruleId: 'slides.export', title: 'The export control saves the deck', steps: [
    { action: 'visible', target: { by: 'text', role: '', name: 'Automatic export blocked' }, value: '' },
    { action: 'click', target: target('button', 'Help'), value: '' },
    { action: 'visible', target: { by: 'text', role: '', name: 'Help click cannot export' }, value: '' },
    { action: 'download', target: target('button', 'Export PPTX'), value: 'review.pptx' },
  ] }],
});
const report = await isolatedJob('verify', verificationJobInput(build, plan), { image });
assert.equal(report.status, 'verified', JSON.stringify(report.results));
assert.match(report.results[0].checks.at(-1).downloadDigest, /^[a-f0-9]{64}$/);
assert.equal(report.results[0].checks.at(-1).slides, 3);
assert.match(report.preview.deliveryHandlerDigest, /^[a-f0-9]{64}$/);
console.log(JSON.stringify({ status: 'passed', image, importDeniedWithoutAuthorization: true, exportRequiresUserClick: true,
  artifactDigest: build.artifactDigest, result: report.results[0] }, null, 2));

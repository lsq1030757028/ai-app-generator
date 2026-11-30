import assert from 'node:assert/strict';
import { digest, freezePlan } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const cases = [{ title: 'Help can be opened', steps: [
  { action: 'click', value: '', target: { by: 'role', role: 'button', name: 'Help' } },
  { action: 'visible', value: '', target: { by: 'text', role: '', name: 'Help is open' } },
] }];
const plan = freezePlan({ question: '', goal: 'A readable page with a working Help control', cases });

async function verify({ head = 'Loading dock schedule', content = '', busy = false, acceptance = plan } = {}) {
  const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function App() {
  const [open, setOpen] = useState(false);
  return <main ${busy ? 'aria-busy="true"' : ''}><h1>${head}</h1>${content}<button type="button" onClick={() => setOpen(true)}>Help</button>{open && <p>Help is open</p>}</main>;
}
createRoot(document.getElementById('root')!).render(<App />);
` };
  const build = await isolatedJob('build', { files }, { image });
  assert.equal(build.status, 'built');
  const result = await isolatedJob('verify', { artifact: build.artifact, artifactDigest: build.artifactDigest,
    cases: acceptance.cases, requirementsDigest: acceptance.digest }, { image });
  assert.equal(result.artifactDigest, build.artifactDigest);
  return result;
}

const unfinished = await verify({ content: '<span>Loading preview</span>', busy: true });
assert.equal(unfinished.status, 'check_failed', 'A clickable Help button must never mask an application still loading in the workbench preview');
assert.match(unfinished.results[0].error, /preview did not become ready/);
const healthy = await verify();
assert.equal(healthy.status, 'verified');
assert.match(healthy.preview.wrapperDigest, /^[a-f0-9]{64}$/);
assert.equal(healthy.preview.entryDigest, digest(healthy.preview.entries));
assert.equal(unfinished.preview.wrapperDigest, healthy.preview.wrapperDigest);
const workingWithOptionalLoad = await verify({ head: 'Support portal', content: '<section><p role="status">Loading...</p></section>' });
assert.equal(workingWithOptionalLoad.status, 'verified', 'The verifier must exercise primary behavior with optional work in progress');
const nestedLabelPlan = freezePlan({ question: '', goal: 'Choose a transaction category', cases: [{
  title: 'A nested dropdown has the exact label and selectable option',
  steps: [
    { action: 'select', value: '交通', target: { by: 'label', role: '', name: '分类' } },
    { action: 'value', value: 'travel', target: { by: 'label', role: '', name: '分类' } },
  ],
}] });
const nested = '<label><span>分类</span><select><option value="">请选择分类</option><option value="travel">交通</option></select></label>';
const nestedLabel = await verify({ content: nested, acceptance: nestedLabelPlan });
assert.equal(nestedLabel.status, 'verified');
const duplicateLabel = await verify({ content: nested + nested, acceptance: nestedLabelPlan });
assert.equal(duplicateLabel.status, 'check_failed', 'A fallback must not select one of two controls with the same label');
console.log(JSON.stringify({ status: 'passed', image, healthy, unfinished, workingWithOptionalLoad, nestedLabel, duplicateLabel }, null, 2));

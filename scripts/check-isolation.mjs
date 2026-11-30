import assert from 'node:assert/strict';
import { digest } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';
import { createWorkspace } from '../server/runner/workspace.mjs';

let lastCheckpoint;
const workspace = createWorkspace({}, (checkpoint) => { lastCheckpoint = checkpoint; });
const entry = 'src/main.tsx';
const revision = workspace.current().revision;
const failed = await workspace.patch(revision, [
  { action: 'create', path: entry, content: 'export const =' },
  { action: 'create', path: '../outside.ts', content: '' },
]);
assert.equal(failed.status, 'invalid_path');
assert.deepEqual(workspace.current().files, {});
assert.equal(lastCheckpoint, undefined);
const editWorkspace = createWorkspace({ [entry]: 'const count = 1;\n' });
const edited = await editWorkspace.patch(editWorkspace.current().revision, [
  { action: 'edit', path: entry, content: '@@\n-const count = 1;\n+const count = 2;\n' },
]);
assert.equal(edited.status, 'applied');
assert.equal(editWorkspace.current().files[entry], 'const count = 2;\n');
const badEdit = await editWorkspace.patch(edited.revision, [{ action: 'edit', path: entry, content: '@@\n-absent\n+no\n' }]);
assert.equal(badEdit.status, 'invalid_diff');
assert.equal(editWorkspace.current().revision, edited.revision);

const bad = await isolatedJob('build', { files: { [entry]: 'export const =' } });
assert.equal(bad.status, 'build_error');
assert.ok(bad.diagnostics[0].text);
const forbidden = await isolatedJob('build', { files: { [entry]: 'import "node:fs";' } });
assert.equal(forbidden.status, 'build_error');
assert.match(forbidden.diagnostics[0].text, /Import not available/);

const source = `import {createRoot} from 'react-dom/client';
import {useState} from 'react';
import './style.css';
function App(){
  const [count,setCount]=useState(0);
  const [policy,setPolicy]=useState('Pending');
  const [shift,setShift]=useState('');
  async function checkPolicy(){
    let parentBlocked=false;
    let networkBlocked=false;
    try { void window.parent.document; } catch { parentBlocked=true; }
    try { await fetch('https://example.invalid/'); } catch { networkBlocked=true; }
    setPolicy(parentBlocked && networkBlocked ? 'Isolated' : 'Unexpected access');
  }
  return <><button onClick={()=>setCount(count+1)}>Count {count}</button><button onClick={checkPolicy}>Check policy</button><p data-testid="isolation">{policy}</p>
    <ul><li>Alice <button data-testid="cancel-alice" onClick={()=>setPolicy('Cancelled Alice')}>Cancel registration</button></li>
    <li>Blair <button data-testid="cancel-blair" onClick={()=>setPolicy('Cancelled Blair')}>Cancel registration</button></li></ul>
    <select aria-label="Shift" value={shift} onChange={(event)=>setShift(event.target.value)}>
      <option value="">Choose a shift</option><option value="morning">Morning</option>
    </select><p data-testid="shift-value">{shift || 'No shift'}</p>
    <select aria-label="Required shift" defaultValue="morning">
      <option value="" disabled>Choose a shift</option><option value="morning">Morning</option>
    </select><section aria-label="Notes"><label htmlFor="notes">Notes</label><textarea id="notes" /></section></>;
}
createRoot(document.getElementById('root')!).render(<App/>);`;
await workspace.patch(revision, [
  { action: 'create', path: entry, content: source },
  { action: 'create', path: 'src/style.css', content: 'button{font-size:18px}' },
]);
assert.equal(lastCheckpoint.revision, workspace.current().revision);
const candidate = await isolatedJob('build', { files: lastCheckpoint.files });
assert.equal(candidate.status, 'built', JSON.stringify(candidate.diagnostics));
assert.equal(candidate.sourceDigest, lastCheckpoint.revision);
assert.match(candidate.artifact['app.css'], /18px/);
const cases = [{ id: 'R1', title: 'Increment the counter', steps: [
  { action: 'click', target: { by: 'role', role: 'button', name: 'Count 0' }, value: '' },
  { action: 'visible', target: { by: 'role', role: 'button', name: 'Count 1' }, value: '' },
] }, { id: 'R2', title: 'Deny host DOM and outbound fetch', steps: [
  { action: 'click', target: { by: 'role', role: 'button', name: 'Check policy' }, value: '' },
  { action: 'visible', target: { by: 'text', role: '', name: 'Isolated' }, value: '' },
] }, { id: 'R3', title: 'Repeated labeled controls are visible and an identified row can be cancelled', steps: [
  { action: 'visible', target: { by: 'role', role: 'button', name: 'Cancel registration' }, value: '' },
  { action: 'click', target: { by: 'testid', role: '', name: 'cancel-alice' }, value: '' },
  { action: 'text', target: { by: 'testid', role: '', name: 'isolation' }, value: 'Cancelled Alice' },
] }, { id: 'R4', title: 'Clear a dropdown whose empty option has a visible placeholder', steps: [
  { action: 'select', target: { by: 'label', role: '', name: 'Shift' }, value: 'Morning' },
  { action: 'text', target: { by: 'testid', role: '', name: 'shift-value' }, value: 'morning' },
  { action: 'select', target: { by: 'label', role: '', name: 'Shift' }, value: '' },
  { action: 'text', target: { by: 'testid', role: '', name: 'shift-value' }, value: 'No shift' },
] }, { id: 'R7', title: 'Fill a labeled field even if its containing region has the same title', steps: [
  { action: 'fill', target: { by: 'label', role: '', name: 'Notes' }, value: 'Bring gloves.' },
  { action: 'value', target: { by: 'role', role: 'textbox', name: 'Notes' }, value: 'Bring gloves.' },
] }];
const input = { artifact: candidate.artifact, artifactDigest: candidate.artifactDigest, cases, requirementsDigest: digest(cases) };
const result = await isolatedJob('verify', input);
assert.equal(result.status, 'verified', JSON.stringify(result));
assert.equal(result.artifactDigest, candidate.artifactDigest);
const unperformable = [{ id: 'R5', title: 'A click needs an identified row', steps: [
  { action: 'click', target: { by: 'role', role: 'button', name: 'Cancel registration' }, value: '' },
  { action: 'text', target: { by: 'testid', role: '', name: 'isolation' }, value: 'Cancelled Alice' },
] }, { id: 'R6', title: 'A disabled placeholder cannot be selected by the user', steps: [
  { action: 'select', target: { by: 'label', role: '', name: 'Required shift' }, value: '' },
  { action: 'value', target: { by: 'label', role: '', name: 'Required shift' }, value: '' },
] }];
const rejected = await isolatedJob('verify', { ...input, cases: unperformable, requirementsDigest: digest(unperformable) });
assert.equal(rejected.status, 'check_failed');
assert.match(rejected.results[0].error, /strict mode violation/u);
assert.match(rejected.results[1].error, /not have a selectable empty option/u);
await assert.rejects(isolatedJob('verify', { ...input, artifactDigest: 'wrong-digest' }), /mismatch/);
console.log(JSON.stringify({ status: 'passed', cases: ['atomic workspace patch', 'build error', 'blocked import', 'sandboxed Chromium interaction', 'host DOM and network denial', 'observable repeated controls and unambiguous clicks', 'labeled dropdown placeholder and unselectable empty option', 'rejected artifact mismatch'], candidateDigest: candidate.artifactDigest, result }, null, 2));

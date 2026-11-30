import assert from 'node:assert/strict';
import { compileAppSpec } from '../server/runner/appspec/compiler.mjs';
import { decideAppSpecRoute } from '../server/runner/appspec/routing.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';
import { verificationJobInput } from '../server/runner/contracts.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const label = { by: 'label', role: '', name: 'Reading' };
const action = { by: 'role', role: 'button', name: 'Calculate' };
const output = { by: 'testid', role: '', name: 'result' };
const cases = [[-3, '9.00'], [4, '16.00'], [-5, '25.00']].map(([input, expected]) => ({ title: `Square ${input}`, ruleId: 'reading.square', steps: [
  { action: 'fill', target: label, value: String(input) }, { action: 'click', target: action, value: '' },
  { action: 'text', target: output, value: `The result is ${expected}.` },
] }));
const plan = decideAppSpecRoute({ intent: 'change', question: '', goal: 'Square a reading and keep two decimals', runtime: 'in-memory', delivery: null,
  removesFeature: false, removalImpact: '',
  reason: 'Squaring is nonlinear', rules: [{ id: 'reading.square', description: 'Square a signed reading', capability: 'formula-number' }], cases });
assert.equal(plan.route, 'extension');
const spec = { schemaVersion: 1, catalogVersion: 'core@1', title: 'Squared reading',
  state: [{ id: 'reading', initial: '' }, { id: 'result', initial: '' }],
  view: [{ id: 'field', kind: 'number-input', label: 'Reading', state: 'reading' }, { id: 'submit', kind: 'button', label: 'Calculate', action: 'run' },
    { id: 'out', kind: 'result', state: 'result', testId: 'result' }],
  actions: [{ id: 'run', kind: 'formula-number', input: 'reading', output: 'result', expression: ['input', 'input', 'multiply'], digits: 2,
    prefix: 'The result is ', unit: '.', invalidText: 'Enter a reading' }], bindings: [{ rule: 'reading.square', target: 'run' }] };
const required = [{ rule: 'reading.square', capability: 'formula-number' }];
assert.equal(compileAppSpec({ ...spec, actions: [{ ...spec.actions[0], expression: ['multiply'] }] }, required).status, 'invalid');
assert.equal(compileAppSpec({ ...spec, actions: [{ ...spec.actions[0], expression: ['input', 'window.alert'] }] }, required).status, 'invalid');
const compiled = compileAppSpec(spec, required);
assert.equal(compiled.status, 'compiled', JSON.stringify(compiled.diagnostics));
assert.ok(compiled.files['src/number-formula.ts']);
const build = await isolatedJob('build', { files: compiled.files }, { image });
assert.equal(build.status, 'built', JSON.stringify(build.diagnostics));
const result = await isolatedJob('verify', verificationJobInput(build, plan), { image });
assert.equal(result.status, 'verified', JSON.stringify(result.results));
console.log(JSON.stringify({ status: 'passed', route: plan.route, image, artifactDigest: build.artifactDigest, checks: result.results }, null, 2));

import assert from 'node:assert/strict';
import { entrypoint, freezeRulePlan, rulePlanSchema } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';
import { compileAppSpec, catalog } from '../server/runner/appspec/compiler.mjs';

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/, 'Pass the immutable isolated job image ID');

const byLabel = (name) => ({ by: 'label', role: '', name });
const button = (name) => ({ by: 'role', role: 'button', name });
const byId = (name) => ({ by: 'testid', role: '', name });
const step = (action, target, value = '') => ({ action, target, value });

const converter = {
  schemaVersion: 1,
  catalogVersion: 'core@1',
  title: 'Temperature converter',
  state: [{ id: 'celsius', initial: '' }, { id: 'result', initial: '' }],
  view: [
    { id: 'input', kind: 'number-input', label: 'Celsius', state: 'celsius' },
    { id: 'convert-button', kind: 'button', label: 'Convert', action: 'calculate' },
    { id: 'clear-button', kind: 'button', label: 'Clear', action: 'reset' },
    { id: 'output', kind: 'result', state: 'result', testId: 'temperature-result' },
  ],
  actions: [
    { id: 'calculate', kind: 'linear-number', input: 'celsius', output: 'result',
      factor: 1.8, offset: 32, digits: 2, minimum: -273.15, unit: ' °F', invalidText: 'Enter a temperature at or above absolute zero.' },
    { id: 'reset', kind: 'reset-state', states: ['celsius', 'result'] },
  ],
  bindings: [
    { rule: 'temperature.conversion', target: 'calculate' },
    { rule: 'temperature.minimum', target: 'calculate' },
    { rule: 'temperature.clear', target: 'reset' },
  ],
};

const oracle = [
  { rule: 'temperature.conversion', capability: 'linear-number', title: 'Convert known values, retaining two decimal places', steps: [
    step('fill', byLabel('Celsius'), '100'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), '212.00 °F'),
    step('fill', byLabel('Celsius'), '-40'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), '-40.00 °F'),
    step('fill', byLabel('Celsius'), '0.03'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), '32.05 °F'),
    step('fill', byLabel('Celsius'), '0.02'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), '32.04 °F'),
  ] },
  { rule: 'temperature.minimum', capability: 'linear-number', title: 'Reject a temperature below absolute zero', steps: [
    step('fill', byLabel('Celsius'), '-273.15'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), '-459.67 °F'),
    step('fill', byLabel('Celsius'), '-273.16'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), 'Enter a temperature at or above absolute zero.'),
  ] },
  { rule: 'temperature.clear', capability: 'reset-state', title: 'Clear both fields after a calculation', steps: [
    step('fill', byLabel('Celsius'), '100'),
    step('click', button('Convert')),
    step('text', byId('temperature-result'), '212.00 °F'),
    step('click', button('Clear')),
    step('value', byLabel('Celsius'), ''),
    step('text', byId('temperature-result'), ''),
  ] },
];

async function buildSpec(input, required) {
  const result = compileAppSpec(input, required);
  assert.equal(result.status, 'compiled', JSON.stringify(result.diagnostics));
  const build = await isolatedJob('build', { files: result.files }, { image });
  assert.equal(build.status, 'built', JSON.stringify(build.diagnostics));
  assert.equal(build.sourceDigest, result.sourceDigest);
  return { specification: result, build };
}

function verify(build, plan) {
  return isolatedJob('verify', { artifact: build.artifact, artifactDigest: build.artifactDigest, plan }, { image });
}

async function testConverter() {
  const required = oracle.map(({ rule, capability }) => ({ rule, capability }));
  const plan = freezeRulePlan({
    schema: rulePlanSchema,
    goal: 'Temperature conversion, boundary and clear',
    rules: oracle.map(({ rule, title }) => ({ id: rule, description: title })),
    cases: oracle.map(({ rule, title, steps }) => ({ id: `verify.${rule}`, ruleId: rule, title, steps })),
  });
  assert.equal(catalog.version, 'core@1');
  const missing = compileAppSpec({ ...converter, bindings: converter.bindings.slice(0, -1) }, required);
  assert.equal(missing.status, 'invalid');
  assert.ok(missing.diagnostics.some(({ code, rule }) => code === 'missing_rule' && rule === 'temperature.clear'));
  assert.equal(missing.files, undefined);
  const brokenReference = structuredClone(converter);
  brokenReference.view[1].action = 'unbound-action';
  const rejected = compileAppSpec(brokenReference, required);
  assert.equal(rejected.status, 'invalid');
  assert.ok(rejected.diagnostics.some(({ code }) => code === 'unknown_action'));
  const unreachable = structuredClone(converter);
  unreachable.actions.push({ ...unreachable.actions[0], id: 'hidden-conversion' });
  unreachable.bindings[0].target = 'hidden-conversion';
  const unbound = compileAppSpec(unreachable, required);
  assert.equal(unbound.status, 'invalid');
  assert.ok(unbound.diagnostics.some(({ code, rule }) => code === 'unreachable_rule_action' && rule === 'temperature.conversion'));

  const { specification, build } = await buildSpec(converter, required);
  const report = await verify(build, plan);
  assert.equal(report.status, 'verified', JSON.stringify(report.results));
  assert.equal(report.artifactDigest, build.artifactDigest);
  assert.equal(report.requirementsDigest, plan.digest);
  const repeat = await buildSpec(JSON.parse(JSON.stringify(converter)), required);
  assert.equal(repeat.specification.specDigest, specification.specDigest);
  assert.equal(repeat.build.sourceDigest, build.sourceDigest);
  assert.equal(repeat.build.artifactDigest, build.artifactDigest);

  const mutants = [];
  for (const [label, edit, failedRule] of [
    ['wrong conversion factor', (spec) => { spec.actions[0].factor = 2; }, 'temperature.conversion'],
    ['wrong precision', (spec) => { spec.actions[0].digits = 1; }, 'temperature.conversion'],
    ['wrong absolute-zero cutoff', (spec) => { spec.actions[0].minimum = -273.5; }, 'temperature.minimum'],
    ['clear leaves prior result', (spec) => { spec.actions[1].states = ['celsius']; }, 'temperature.clear'],
  ]) {
    const mutant = structuredClone(converter);
    edit(mutant);
    const compromised = await buildSpec(mutant, required);
    const rejection = await verify(compromised.build, plan);
    assert.equal(rejection.status, 'check_failed', label);
    const target = plan.cases[oracle.findIndex(({ rule }) => rule === failedRule)].id;
    assert.equal(rejection.results.find(({ id }) => id === target)?.passed, false, label);
    mutants.push({ label, failedRule, failed: rejection.results.filter(({ passed }) => !passed).map(({ title, checks }) => ({ title, checks })) });
  }

  const normalSource = specification.files[entrypoint];
  const truncatingSource = normalSource.replace('result.toFixed(action.digits)',
    '(Math.trunc(result * 10 ** action.digits) / 10 ** action.digits).toFixed(action.digits)');
  assert.notEqual(truncatingSource, normalSource);
  const truncatingBuild = await isolatedJob('build', { files: { ...specification.files, [entrypoint]: truncatingSource } }, { image });
  assert.equal(truncatingBuild.status, 'built', JSON.stringify(truncatingBuild.diagnostics));
  const truncation = await verify(truncatingBuild, plan);
  assert.equal(truncation.status, 'check_failed');
  assert.deepEqual(truncation.results[0].checks.at(-1), { expected: '32.04 °F', actual: '32.03 °F' });
  mutants.push({ label: 'truncate at the same two decimal places', failedRule: 'temperature.conversion',
    failed: [{ title: truncation.results[0].title, checks: truncation.results[0].checks }] });

  const adaptive = structuredClone(converter);
  adaptive.actions[0].trimTrailingZeros = true;
  adaptive.bindings = [adaptive.bindings[0]];
  const adaptivePlan = freezeRulePlan({ schema: rulePlanSchema, goal: 'Show whole values without padding, while keeping a meaningful fraction',
    rules: [{ id: 'temperature.conversion', description: 'Show the converted value with meaningful decimals' }],
    cases: [{ id: 'adaptive.precision', ruleId: 'temperature.conversion', title: 'Retain only meaningful decimals', steps: [
      step('fill', byLabel('Celsius'), '0'), step('click', button('Convert')), step('text', byId('temperature-result'), '32 °F'),
      step('fill', byLabel('Celsius'), '37'), step('click', button('Convert')), step('text', byId('temperature-result'), '98.6 °F'),
      step('fill', byLabel('Celsius'), '-40'), step('click', button('Convert')), step('text', byId('temperature-result'), '-40 °F'),
      step('fill', byLabel('Celsius'), '6.25e29'), step('click', button('Convert')), step('text', byId('temperature-result'), '1.125e+30 °F'),
    ] }] });
  const adaptiveBuild = await buildSpec(adaptive, [required[0]]);
  const mixedPrecision = await verify(adaptiveBuild.build, adaptivePlan);
  assert.equal(mixedPrecision.status, 'verified', JSON.stringify(mixedPrecision.results));

  return { scope: 'AppSpec temperature converter with independent rules',
    image, specDigest: specification.specDigest, sourceDigest: build.sourceDigest, buildConfigDigest: build.configDigest,
    artifactDigest: build.artifactDigest, requirementsDigest: plan.digest, coverage: specification.coverage, report, mutants, mixedPrecision };
}

async function testChecklist() {
  const spec = {
    schemaVersion: 1,
    catalogVersion: 'core@1',
    title: 'Grocery checklist',
    state: [{ id: 'apples', initial: false }, { id: 'bread', initial: false }],
    view: [
      { id: 'apple-checkbox', kind: 'checkbox', label: 'Apples', state: 'apples', testId: 'C#-apple-checkbox' },
      { id: 'bread-checkbox', kind: 'checkbox', label: 'Bread', state: 'bread' },
      { id: 'remaining-output', kind: 'count-result', action: 'remaining-count', testId: 'remaining' },
    ],
    actions: [{ id: 'remaining-count', kind: 'count-boolean', states: ['apples', 'bread'], match: false, suffix: ' remaining' }],
    bindings: [
      { rule: 'checklist.remaining', target: 'remaining-count' },
      { rule: 'checklist.reopen', target: 'remaining-count' },
    ],
  };
  const required = [
    { rule: 'checklist.remaining', capability: 'count-boolean' },
    { rule: 'checklist.reopen', capability: 'count-boolean' },
  ];
  const plan = freezeRulePlan({ schema: rulePlanSchema, goal: 'Count remaining items and allow undoing checks',
    rules: [
      { id: 'checklist.remaining', description: 'Count exactly the unchecked items' },
      { id: 'checklist.reopen', description: 'Undo a check and count the item as remaining again' },
    ], cases: [
    { id: 'verify.checklist.remaining', ruleId: 'checklist.remaining', title: 'Count unchecked items accurately', steps: [
      step('text', byId('remaining'), '2 remaining'),
      step('checked', byId('C#-apple-checkbox'), 'unchecked'),
      step('click', byLabel('Apples')),
      step('checked', byId('C#-apple-checkbox'), 'checked'),
      step('text', byId('remaining'), '1 remaining'),
      step('click', byLabel('Bread')),
      step('text', byId('remaining'), '0 remaining'),
    ] },
    { id: 'verify.checklist.reopen', ruleId: 'checklist.reopen', title: 'Undo checking an item to add it back to the count', steps: [
      step('click', byLabel('Bread')),
      step('text', byId('remaining'), '1 remaining'),
      step('click', byLabel('Bread')),
      step('text', byId('remaining'), '2 remaining'),
    ] },
  ] });
  const { specification, build } = await buildSpec(spec, required);
  const report = await verify(build, plan);
  assert.equal(report.status, 'verified', JSON.stringify(report.results));
  assert.deepEqual(report.results[0].checks.filter(({ expected }) => /^(checked|unchecked)$/.test(expected)), [
    { expected: 'unchecked', actual: 'unchecked' }, { expected: 'checked', actual: 'checked' },
  ]);
  assert.equal(report.requirementsDigest, plan.digest);
  const repeat = await buildSpec(spec, required);
  assert.equal(repeat.build.artifactDigest, build.artifactDigest);
  assert.equal(repeat.build.sourceDigest, build.sourceDigest);

  const wrongCount = structuredClone(spec);
  wrongCount.actions[0].match = true;
  const altered = await buildSpec(wrongCount, required);
  const rejection = await verify(altered.build, plan);
  assert.equal(rejection.status, 'check_failed');
  assert.deepEqual(rejection.results[0].checks[0], { expected: '2 remaining', actual: '0 remaining' });

  const wrongType = structuredClone(spec);
  wrongType.state[0].initial = 'false';
  const rejected = compileAppSpec(wrongType, required);
  assert.equal(rejected.status, 'invalid');
  assert.ok(rejected.diagnostics.some(({ code, state }) => code === 'wrong_state_type' && state === 'apples'));

  return { scope: 'AppSpec checklist and remaining count', image, specDigest: specification.specDigest,
    sourceDigest: build.sourceDigest, buildConfigDigest: build.configDigest, artifactDigest: build.artifactDigest,
    requirementsDigest: plan.digest, coverage: specification.coverage, report, wrongCount: rejection };
}

const scope = process.argv[3] ?? 'all';
assert.ok(['converter', 'checklist', 'all'].includes(scope));
const proofs = {};
if (scope !== 'checklist') proofs.converter = await testConverter();
if (scope !== 'converter') proofs.checklist = await testChecklist();
console.log(JSON.stringify({ status: 'passed', proofs }, null, 2));

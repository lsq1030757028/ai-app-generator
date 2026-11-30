import assert from 'node:assert/strict';
import { decideAppSpecRoute, requireObservableCountChanges } from '../server/runner/appspec/routing.mjs';

const input = {
  intent: 'change', question: '', goal: 'A converter', runtime: 'in-memory', reason: '', delivery: null,
  removesFeature: false, removalImpact: '',
  rules: [{ id: 'temperature.convert', description: 'Convert Celsius to Fahrenheit', capability: 'linear-number' }],
  cases: [{ title: 'Water boils at 212 °F', ruleId: 'temperature.convert', steps: [
    { action: 'fill', target: { by: 'label', role: '', name: 'Celsius' }, value: '100' },
    { action: 'click', target: { by: 'role', role: 'button', name: 'Convert' }, value: '' },
    { action: 'text', target: { by: 'testid', role: '', name: 'result' }, value: '212 °F' },
  ] }],
};
for (const [value, expected] of [['0', '32 °F'], ['-40', '-40 °F']]) {
  const sample = structuredClone(input.cases[0]);
  sample.steps[0].value = value;
  sample.steps.at(-1).value = expected;
  input.cases.push(sample);
}
const appSpec = decideAppSpecRoute(input);
assert.equal(appSpec.route, 'appspec');
assert.equal(appSpec.rules[0].capability, 'linear-number');
assert.equal(appSpec.cases[0].ruleId, 'temperature.convert');
const textOutput = structuredClone(input);
for (const { steps } of textOutput.cases) {
  const step = steps.at(-1);
  step.target = { by: 'text', role: '', name: step.value };
}
assert.equal(decideAppSpecRoute(textOutput).route, 'appspec');
const fieldText = structuredClone(input);
fieldText.cases[0].steps.unshift({ ...fieldText.cases[0].steps[0], action: 'text', value: 'Celsius' });
assert.throws(() => decideAppSpecRoute(fieldText), /DOM text on an editable field/);
const blankExpectedText = structuredClone(input);
blankExpectedText.cases[0].steps.push({ action: 'text', target: { by: 'text', role: '', name: 'Conversion complete' }, value: '' });
assert.throws(() => decideAppSpecRoute(blankExpectedText), /cannot assert empty text/);
const missing = { ...input, rules: input.rules.map((rule) => ({ ...rule, capability: 'missing' })) };
assert.throws(() => decideAppSpecRoute(missing), /reason/);
assert.equal(decideAppSpecRoute({ ...missing, reason: 'Custom multivariate expression' }).route, 'source');
assert.equal(decideAppSpecRoute({ ...input, question: 'Which direction?' }).question, 'Which direction?');
assert.equal(decideAppSpecRoute({ ...input, runtime: 'persistent', reason: 'The checklist must survive reload' }).status, 'unsupported');
assert.throws(() => decideAppSpecRoute({ ...input, rules: [{ ...input.rules[0], capability: 'invented' }] }));
const onlyVisibility = structuredClone(input);
for (const { steps } of onlyVisibility.cases) steps.at(-1).action = 'visible';
assert.throws(() => decideAppSpecRoute(onlyVisibility), /expected results/);
assert.throws(() => decideAppSpecRoute(input, { needsShortcut: true }), /keyboard shortcut/);
const shortcut = { ...input, reason: 'The user requires a custom keyboard shortcut',
  rules: [{ ...input.rules[0], capability: 'missing' }], cases: input.cases.map(({ steps, ...item }) => ({ ...item, steps: [
    { action: 'press', target: steps[1].target, value: 's' }, steps[2],
  ] })) };
assert.equal(decideAppSpecRoute(shortcut, { needsShortcut: true }).route, 'source');
assert.throws(() => decideAppSpecRoute(input, { needsClockDisplay: true }), /clock assertions/);
const withTimestamp = structuredClone(input);
withTimestamp.reason = 'The timestamp is drawn from the current clock.';
withTimestamp.rules.push({ id: 'update-timestamp', description: 'Display the clock timestamp after converting', capability: 'missing' });
withTimestamp.cases.push({ title: 'Clear the timestamp placeholder after converting', ruleId: 'update-timestamp', steps: [
  { action: 'click', target: input.cases[0].steps[1].target, value: '' },
  { action: 'hidden', target: { by: 'text', role: '', name: 'Not updated' }, value: '' },
  { action: 'visible', target: { by: 'testid', role: '', name: 'updated-timestamp' }, value: '' },
] });
assert.throws(() => decideAppSpecRoute(withTimestamp, { needsClockDisplay: true }), /clock assertion/);
withTimestamp.cases.at(-1).steps.at(-1).action = 'clock';
withTimestamp.cases.at(-1).steps.at(-1).value = 'HH:mm:ss';
assert.throws(() => decideAppSpecRoute(withTimestamp, { needsClockDisplay: true }), /after two clicks/);
withTimestamp.cases.at(-1).steps.push(withTimestamp.cases.at(-1).steps[0], withTimestamp.cases.at(-1).steps.at(-1));
assert.equal(decideAppSpecRoute(withTimestamp, { needsClockDisplay: true }).route, 'source');
assert.throws(() => decideAppSpecRoute(withTimestamp, { needsClockDisplay: true, requiredClockFormat: 'YYYY-MM-DD HH:mm:ss' }), /requested format/);
assert.equal(decideAppSpecRoute(withTimestamp, { needsClockDisplay: true, requiredClockTrigger: 'convert' }).route, 'source');
assert.throws(() => decideAppSpecRoute(withTimestamp, { needsClockDisplay: true, requiredClockTrigger: 'record' }), /requested trigger/);
const squarePoints = structuredClone(input);
squarePoints.goal = 'Calculate the square of the reading';
squarePoints.cases.length = 1;
squarePoints.cases[0].steps.at(-1).value = '9.00';
squarePoints.cases[0].steps[0].value = '-3';
assert.throws(() => decideAppSpecRoute(squarePoints), /three distinct inputs/);
for (const [value, expected] of [['4', '16.00'], ['-5', '25.00']]) {
  const sample = structuredClone(squarePoints.cases[0]);
  sample.steps[0].value = value;
  sample.steps.at(-1).value = expected;
  squarePoints.cases.push(sample);
}
assert.throws(() => decideAppSpecRoute(squarePoints), /not affine/);
squarePoints.rules[0].capability = 'formula-number';
squarePoints.reason = 'Squaring is nonlinear';
assert.equal(decideAppSpecRoute(squarePoints).route, 'extension');
const labelAsMissing = structuredClone(squarePoints);
labelAsMissing.rules.push({ id: 'existing-reading-label', description: 'Show the existing number input label', capability: 'missing' });
const existingFill = labelAsMissing.cases[0].steps[0];
labelAsMissing.cases.push({ title: 'The same field is labeled', ruleId: 'existing-reading-label',
  steps: [{ action: 'visible', target: existingFill.target, value: '' }, existingFill,
    { action: 'value', target: existingFill.target, value: existingFill.value }] });
assert.throws(() => decideAppSpecRoute(labelAsMissing), /already covered by a catalog action/);
const extraRange = structuredClone(labelAsMissing);
extraRange.cases.at(-1).steps[1] = { ...existingFill, value: '-10000' };
extraRange.cases.at(-1).steps[2].value = '-10000';
assert.equal(decideAppSpecRoute(extraRange).route, 'source');
const conditionalDetails = structuredClone(squarePoints);
const details = { by: 'role', role: 'button', name: 'Details' };
conditionalDetails.rules.push({ id: 'details-action', description: 'Open the explanation', capability: 'reset-state' },
  { id: 'reveal-details', description: 'At 10, reveal a separate Details button', capability: 'missing' });
conditionalDetails.cases.push({ title: 'Use Details', ruleId: 'details-action', steps: [
  { action: 'click', target: details, value: '' }, { action: 'text', target: { by: 'testid', role: '', name: 'details' }, value: 'Formula explanation' },
] }, { title: 'At 10, Details becomes visible', ruleId: 'reveal-details', steps: [
  { ...existingFill, value: '10' }, { action: 'visible', target: details, value: '' },
] });
assert.equal(decideAppSpecRoute(conditionalDetails).route, 'source');
const conditionalRate = structuredClone(squarePoints);
const mode = { by: 'label', role: '', name: 'Mode' };
const rate = { ...existingFill.target, name: 'Rate' };
const selectCustom = { action: 'select', target: mode, value: 'Custom' };
const editRate = { action: 'fill', target: rate, value: '10' };
conditionalRate.cases[0].steps.unshift(selectCustom, editRate);
conditionalRate.rules.push({ id: 'custom-rate-reveal', description: 'Custom mode reveals the Rate field', capability: 'missing' });
conditionalRate.cases.push({ title: 'Custom shows Rate', ruleId: 'custom-rate-reveal', steps: [
  selectCustom, { action: 'visible', target: rate, value: '' }, editRate, { action: 'value', target: rate, value: '10' },
] });
assert.equal(decideAppSpecRoute(conditionalRate).route, 'source');
conditionalRate.cases.at(-1).steps.unshift({ action: 'hidden', target: rate, value: '' });
assert.equal(decideAppSpecRoute(conditionalRate).route, 'source');
const redundantGap = structuredClone(squarePoints);
redundantGap.rules.push({ id: 'field-label', description: 'Show the existing input label', capability: 'missing' });
const existingInteraction = structuredClone(redundantGap.cases[0]);
existingInteraction.ruleId = 'field-label';
existingInteraction.steps.unshift({ action: 'visible', target: existingInteraction.steps[0].target, value: '' });
redundantGap.cases.push(existingInteraction);
assert.throws(() => decideAppSpecRoute(redundantGap), /already covered by a catalog action/);
const conversionLabelGap = structuredClone(input);
conversionLabelGap.reason = 'The input label is already part of the conversion UI.';
conversionLabelGap.rules.push({ id: 'field-label', description: 'The converter shows a Celsius input.', capability: 'missing' });
const additionalSample = structuredClone(input.cases[0]);
additionalSample.ruleId = 'field-label';
additionalSample.steps[0].value = '25';
additionalSample.steps.at(-1).value = '77 °F';
additionalSample.steps.splice(1, 0, { action: 'visible', target: { by: 'text', role: '', name: 'Celsius' }, value: '' });
conversionLabelGap.cases.push(additionalSample);
assert.throws(() => decideAppSpecRoute(conversionLabelGap), /already covered by a catalog action/);
const conversionControlsGap = structuredClone(conversionLabelGap);
const conversionCase = conversionControlsGap.cases.at(-1);
const [sampleInput,, sampleButton, sampleResult] = conversionCase.steps;
const seeInput = { action: 'visible', target: sampleInput.target, value: '' };
const seeButton = { action: 'visible', target: sampleButton.target, value: '' };
conversionCase.steps = [seeInput, seeButton, sampleInput, sampleButton, sampleResult];
assert.throws(() => decideAppSpecRoute(conversionControlsGap), /already covered by a catalog action/);
conversionCase.steps = [seeInput, sampleInput, seeButton, sampleButton, sampleResult];
assert.equal(decideAppSpecRoute(conversionControlsGap).route, 'source');
const extraValidation = structuredClone(conversionLabelGap);
extraValidation.cases.at(-1).steps[0].value = '-300';
extraValidation.cases.at(-1).steps.at(-1).value = 'Below absolute zero';
assert.equal(decideAppSpecRoute(extraValidation).route, 'source');
const earlyVisibility = structuredClone(squarePoints);
earlyVisibility.rules.push({ id: 'initial-control', description: 'Show Calculate before entering a value', capability: 'missing' });
const earlyInteraction = structuredClone(earlyVisibility.cases[0]);
earlyInteraction.ruleId = 'initial-control';
earlyInteraction.steps.unshift({ action: 'visible', target: earlyInteraction.steps[1].target, value: '' });
earlyVisibility.cases.push(earlyInteraction);
assert.equal(decideAppSpecRoute(earlyVisibility).route, 'source');
const prefixedSquare = structuredClone(squarePoints);
for (const { steps } of prefixedSquare.cases) steps.at(-1).value = `The result is ${steps.at(-1).value}.`;
assert.equal(decideAppSpecRoute(prefixedSquare).route, 'extension');
for (const { steps } of prefixedSquare.cases) steps.at(-1).value = 'Result pending. Example squares: 9, 16, 25.';
assert.throws(() => decideAppSpecRoute(prefixedSquare), /different results/);
const twoFormulas = structuredClone(squarePoints);
twoFormulas.rules.push({ id: 'cube', description: 'Cube the reading', capability: 'formula-number' });
const cube = structuredClone(twoFormulas.cases[0]);
cube.ruleId = 'cube';
cube.steps[0].value = '1';
cube.steps[1].target.name = 'Cube';
cube.steps.at(-1).value = '1.00';
twoFormulas.cases.push(cube);
assert.throws(() => decideAppSpecRoute(twoFormulas), /cube.*three distinct inputs/);
const removal = { ...missing, reason: 'Absence of a removed button is a new capability',
  cases: [{ ...input.cases[0], steps: [input.cases[0].steps[1], { ...input.cases[0].steps[1], action: 'hidden' }] }] };
assert.throws(() => decideAppSpecRoute(removal), /observable retained or added behavior/);
assert.throws(() => decideAppSpecRoute({ ...missing, reason: 'Verify the absence of the removed control' }, {
  preserveRepresentationOnRemoval: true,
}), /Removal-only/);
const mislabeledRemoval = structuredClone(removal);
mislabeledRemoval.rules[0].capability = 'reset-state';
assert.throws(() => decideAppSpecRoute(mislabeledRemoval, { preserveRepresentationOnRemoval: true, resetControls: ['Convert'] }), /Removal-only/);
const keptReset = structuredClone(input);
keptReset.rules[0].capability = 'reset-state';
for (const { steps } of keptReset.cases) {
  steps.push({ action: 'hidden', target: { by: 'role', role: 'button', name: 'Help' }, value: '' });
}
assert.equal(decideAppSpecRoute(keptReset, { preserveRepresentationOnRemoval: true, resetControls: ['Convert'] }).route, 'appspec');
const increment = { ...input, goal: 'A vote counter titled Square the Number.', rules: [{ ...input.rules[0], capability: 'increment-number' }] };
increment.cases = [{ ...input.cases[0], title: 'Starts at zero and adds one', steps: [
  { ...input.cases[0].steps[2], value: '0' }, input.cases[0].steps[1], { ...input.cases[0].steps[2], value: '1' },
] }];
assert.equal(decideAppSpecRoute(increment).route, 'appspec');
const score = structuredClone(increment);
const vote = score.cases[0].steps[1];
const result = score.cases[0].steps[2];
const afterReset = { ...score.cases[0], ruleId: 'score.reset', steps: [
  { ...vote, target: { ...vote.target, name: 'Reset score' } }, { ...result, value: '0' }, vote, { ...result, value: '1' },
] };
score.rules.push({ id: 'score.reset', description: 'Reset score to zero', capability: 'reset-state' });
score.cases = [{ ...score.cases[0], steps: [{ ...result, value: '0' }, vote, { ...result, value: '2' }] }, afterReset];
assert.throws(() => decideAppSpecRoute(score), /same increment/);
afterReset.steps.at(-1).value = '2';
assert.equal(decideAppSpecRoute(score).route, 'appspec');
const readNextScore = { ...result, target: { ...result.target, name: 'blue-score' }, value: '0' };
score.cases.push({ ...score.cases[0], steps: [{ ...result, value: '0' }, vote, { ...result, value: '2' }, readNextScore, vote, { ...result, value: '4' }] });
assert.equal(decideAppSpecRoute(score).route, 'appspec');
const averagesIncrement = structuredClone(score);
averagesIncrement.cases[0].steps = [{ ...result, value: '0' }, vote, vote, { ...result, value: '4' }];
assert.throws(() => decideAppSpecRoute(averagesIncrement), /after each click/);
const carriesStateBetweenCases = structuredClone(score);
carriesStateBetweenCases.cases.push({ ...score.cases[0], title: 'Further click from the prior case', steps: [vote, { ...result, value: '4' }] });
assert.throws(() => decideAppSpecRoute(carriesStateBetweenCases), /clean page/);
carriesStateBetweenCases.cases.at(-1).steps.unshift({ ...result, value: '2' });
assert.throws(() => decideAppSpecRoute(carriesStateBetweenCases), /same starting score/);
const initialCount = { ...input, rules: [
  { id: 'updated-count', description: 'Show initial count and update it when checking or unchecking an item', capability: 'count-boolean' },
], cases: [
  { title: 'Count across both transitions', ruleId: 'updated-count', steps: [
    { ...result, value: '2 remaining' }, vote, { ...result, value: '1 remaining' }, vote, { ...result, value: '2 remaining' },
  ] },
] };
assert.equal(decideAppSpecRoute(initialCount).route, 'appspec');
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(initialCount), ['']));
const partialCount = structuredClone(initialCount);
partialCount.cases[0].steps.splice(3);
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(partialCount), ['']), /requires undoing a selection/);
const twoCounters = structuredClone(initialCount);
twoCounters.cases[0].title = 'Packing count restores';
const packItem = { ...vote, target: { ...result.target, name: 'packing-socks' } };
const shopItem = { ...vote, target: { ...result.target, name: 'shopping-apples' } };
for (const step of twoCounters.cases[0].steps) {
  step.target = step.action === 'click' ? packItem.target : { ...result.target, name: 'packing-remaining' };
}
twoCounters.cases[0].steps.splice(3, 0, { ...result, target: { ...result.target, name: 'help' }, value: 'Select packed items' });
const shopping = { ...result, target: { ...result.target, name: 'shopping-remaining' } };
twoCounters.rules.push({ id: 'shopping-count', description: 'Shopping count', capability: 'count-boolean' });
twoCounters.cases.push({ title: 'Shopping count', ruleId: 'shopping-count', steps: [
  { ...shopping, value: '2 remaining' }, packItem, { ...shopping, value: '1 remaining' },
] });
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), ['Packing']));
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), ['Packing', 'Shopping']), /for shopping/i);
twoCounters.cases[1].steps.push(packItem, { ...shopping, value: '2 remaining' });
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), ['Packing', 'Shopping']), /for shopping/i);
twoCounters.cases[1].steps[1] = shopItem;
twoCounters.cases[1].steps[3] = shopItem;
const listNames = ['Packing', 'Shopping'];
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), listNames));
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), listNames, { isolation: listNames }), /stays unchanged/);
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), [], { isolation: listNames }), /stays unchanged/);
const packingReadback = { ...result, target: { ...result.target, name: 'packing-remaining' }, value: '2 remaining' };
const shoppingReadback = { ...shopping, value: '2 remaining' };
for (const [test, other] of [[twoCounters.cases[0], shoppingReadback], [twoCounters.cases[1], packingReadback]]) {
  test.steps = test.steps.flatMap((step) => step.action === 'text' && step.target.name !== 'help' ? [step, other] : [step]);
}
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), listNames, { isolation: listNames }));
const checkOnly = structuredClone(twoCounters);
for (const test of checkOnly.cases) test.steps = test.steps.slice(0, test.steps.findLastIndex(({ action }) => action === 'click'));
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(checkOnly), [], { isolation: listNames }));
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(checkOnly), [], { isolation: listNames,
  collective: true, collectiveUndo: true }), /stays unchanged/);
const preselection = { isolation: listNames, peerSelection: 'checked' };
const checkedAs = (control, value = 'checked') => ({ ...control, action: 'checked', value });
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), listNames, preselection), /peer checkbox remains checked/);
const preservesOriginalSelection = { isolation: listNames, peerSelection: 'unchanged' };
const preservesUnchecked = structuredClone(checkOnly);
for (const [test, peer, control] of [[preservesUnchecked.cases[0], shoppingReadback, shopItem], [preservesUnchecked.cases[1], packingReadback, packItem]]) {
  test.steps = test.steps.flatMap((step) => step.target.name === peer.target.name ? [step, checkedAs(control, 'unchecked')] : [step]);
}
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(preservesUnchecked), [], preservesOriginalSelection));
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(preservesUnchecked), [], { isolation: listNames, peerSelection: 'unchecked' }));
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(preservesUnchecked), [], preselection), /peer checkbox remains checked/);
const bothPeerStates = { isolation: listNames, peerSelection: 'both' };
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(preservesUnchecked), [], bothPeerStates), /both checked and unchecked/);
const preservesBoth = structuredClone(preservesUnchecked);
for (const item of structuredClone(preservesUnchecked.cases)) {
  item.title += ' with a checked peer';
  for (const step of item.steps) if (step.action === 'checked') step.value = 'checked';
  preservesBoth.cases.push(item);
}
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(preservesBoth), [], bothPeerStates));
const simultaneousPeerStates = { isolation: listNames, peerSelection: 'mixed' };
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(preservesBoth), [], simultaneousPeerStates), /same active operation/);
const preservesMixed = structuredClone(preservesUnchecked);
for (const item of preservesMixed.cases) {
  item.steps = item.steps.flatMap((step) => step.action === 'checked'
    ? [step, { ...step, target: { ...step.target, name: `${step.target.name}-second` }, value: 'checked' }] : [step]);
}
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(preservesMixed), [], simultaneousPeerStates));
preservesMixed.cases[0].steps.findLast(({ action }) => action === 'checked').target.name += '-unseen';
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(preservesMixed), [], simultaneousPeerStates), /same active operation/);
preservesUnchecked.cases[0].steps.findLast(({ action }) => action === 'checked').value = 'checked';
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(preservesUnchecked), [], preservesOriginalSelection), /original checked or unchecked state/);
const clearedBefore = structuredClone(checkOnly);
for (const [test, other, control] of [[clearedBefore.cases[0], shoppingReadback, shopItem], [clearedBefore.cases[1], packingReadback, packItem]]) {
  test.steps = [{ ...other, value: '1 remaining' }, checkedAs(control), control,
    ...test.steps.flatMap((step) => step.target.name === other.target.name ? [step, checkedAs(control, 'unchecked')] : [step])];
}
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(clearedBefore), [], preselection), /peer checkbox remains checked/);
for (const [test, other, control] of [[twoCounters.cases[0], shoppingReadback, shopItem], [twoCounters.cases[1], packingReadback, packItem]]) {
  const occupied = { ...other, value: '1 remaining' };
  test.steps = [other, control, occupied, ...test.steps.flatMap((step) => step.target.name === other.target.name ? [occupied, checkedAs(control)] : [step])];
}
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(twoCounters), listNames, preselection));
const symbols = structuredClone(checkOnly);
for (const test of symbols.cases) for (const step of test.steps) {
  step.target.name = step.target.name.replace('packing-', 'A+-').replace('shopping-', 'A−-');
}
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(symbols), [], { isolation: ['A+', 'A−'] }));
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(symbols), [], { isolation: ['A+'] }), /two or more/);
for (const test of symbols.cases) for (const step of test.steps) step.target.name = step.target.name.replace('A+-', 'C-').replace('A−-', 'C#-');
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(symbols), [], { isolation: ['C', 'C#'] }));

const names = ['Packing', 'Shopping', 'Chores'];
const countControl = (name) => ({ ...vote, target: { ...result.target, name: `${name}-item` } });
const readCount = (name, value) => ({ ...result, target: { ...result.target, name: `${name}-remaining` }, value: `${value} remaining` });
const selection = (name) => [readCount(name, 2), countControl(name), readCount(name, 1)];
const isolationPlan = (allTogether) => ({ ...input,
  rules: names.map((name) => ({ id: name.toLowerCase(), description: `Remaining ${name}`, capability: 'count-boolean' })),
  cases: names.flatMap((active) => {
    const other = names.filter((name) => name !== active);
    return (allTogether ? [other] : other.map((name) => [name])).map((selected) => ({
      title: `Select ${active}`, ruleId: active.toLowerCase(), steps: [
        ...selected.map((name) => readCount(name, 2)),
        ...selected.flatMap((name, index) => selection(name).slice(index === 0 ? 1 : 0)), readCount(active, 2),
        ...selected.flatMap((name) => [readCount(name, 1), checkedAs(countControl(name))]),
        countControl(active), readCount(active, 1), ...selected.flatMap((name) => [readCount(name, 1), checkedAs(countControl(name))]),
      ],
    }));
  }),
});
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(isolationPlan(false)), [], { isolation: names, peerSelection: 'checked' }), /same case/);
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(isolationPlan(true)), [], { isolation: names, peerSelection: 'checked' }));
assert.throws(() => requireObservableCountChanges(decideAppSpecRoute(isolationPlan(false)), [],
  { isolation: listNames, peerSelection: 'checked', collective: true }), /same case/);
const aggregateCounts = structuredClone(checkOnly);
for (const test of aggregateCounts.cases) {
  test.steps.unshift(readCount('Combined', 4));
  test.steps.push(readCount('Combined', 3));
}
aggregateCounts.cases[0].steps.unshift(readCount('Completed', 0));
aggregateCounts.cases[0].steps.push(readCount('Completed', 1));
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(aggregateCounts), [], { isolation: listNames }));
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(aggregateCounts), [], { isolation: listNames, collective: true }));
const fiveLists = ['Packing', 'Shopping', 'Chores', 'Office', 'Travel'];
const fiveListPlan = { ...input,
  rules: fiveLists.map((name) => ({ id: name.toLowerCase(), description: `Remaining ${name}`, capability: 'count-boolean' })),
  cases: fiveLists.map((active) => {
    const peers = fiveLists.filter((name) => name !== active);
    const preselected = peers.flatMap((name) => [readCount(name, 1), checkedAs(countControl(name))]);
    return { title: `Select and clear ${active}`, ruleId: active.toLowerCase(), steps: [
      readCount(active, 1), ...preselected, countControl(active), readCount(active, 0), ...preselected,
      countControl(active), readCount(active, 1), ...preselected,
    ] };
  }),
};
assert.equal(fiveListPlan.cases[0].steps.length, 29);
assert.doesNotThrow(() => requireObservableCountChanges(decideAppSpecRoute(fiveListPlan), fiveLists, { isolation: fiveLists, peerSelection: 'checked' }));
const staticDeselect = structuredClone(initialCount);
staticDeselect.cases[0].steps.splice(3);
staticDeselect.rules.push({ id: 'uncheck', description: 'Restore the count after deselecting', capability: 'count-boolean' });
staticDeselect.cases.push({ title: 'Alleged count after deselecting', ruleId: 'uncheck', steps: [
  { ...result, action: 'visible', value: '' }, { ...result, value: '2 remaining' },
] });
assert.throws(() => decideAppSpecRoute(staticDeselect), /Count rule uncheck needs its own click/);
console.log('PASS source fallback, clarification, runtime boundary, nonlinear coverage, removal checks and explicit increment capability');

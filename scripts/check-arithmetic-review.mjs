import assert from 'node:assert/strict';
import { OpenAIProvider, Runner } from '@openai/agents';
import { readRequestScope, reviewArithmetic } from '../server/runner/generate.mjs';

const apiKey = process.env.DEEPSEEK_API_KEY;
assert.ok(apiKey, 'Configure the existing local DeepSeek credential');
const runner = new Runner({ tracingDisabled: true,
  modelProvider: new OpenAIProvider({ apiKey, baseURL: 'https://api.deepseek.com', useResponses: true }) });
const field = { by: 'label', role: '', name: 'Reading' };
const button = { by: 'role', role: 'button', name: 'Calculate' };
const output = { by: 'testid', role: '', name: 'result' };
const plan = (capability, values) => ({
  rules: [{ id: 'calculation', capability }],
  cases: [{ id: 'case-1', ruleId: 'calculation', steps: values.flatMap((value, index) => [
    { action: 'fill', target: field, value: String(index + 2) },
    { action: 'click', target: button, value: '' },
    { action: 'text', target: output, value },
  ]) }],
});
const signal = AbortSignal.timeout(90_000);
const review = (instruction, capability, values) => reviewArithmetic(runner, { instruction }, plan(capability, values), signal);

const rejectedPlan = (error) => error.code === 'arithmetic_mismatch';
await assert.rejects(review('For each entered reading, show its square to two decimal places.', 'linear-number', ['4.00', '6.00', '8.00']), rejectedPlan);
await assert.rejects(review('Square the entered reading and show two decimals.', 'formula-number', ['4', '9', '16']), rejectedPlan);
await assert.rejects(review('Show the square of each reading to two decimals and let me reset the field.', 'reset-state', ['', '', '']), rejectedPlan);
assert.ok(await review('Square the input, then add one and display the result.', 'formula-number', ['5', '10', '17']));
assert.ok(await review('Square the entered reading and show two decimals.', 'formula-number', ['4.00', '9.00', '16.00']));
const count = { rules: [{ id: 'selected', capability: 'count-boolean' }], cases: [{ id: 'count', ruleId: 'selected', steps: [
  { action: 'text', target: output, value: '0 selected' },
  { action: 'click', target: { by: 'role', role: 'checkbox', name: 'Apples' }, value: '' },
  { action: 'text', target: output, value: '1 selected' },
] }] };
assert.ok(await reviewArithmetic(runner, { instruction: 'Create a checklist with unchecked Apples and Bread. Show 0 selected initially and 1 selected after I check Apples.' }, count, signal));
const converterQuestion = 'Build an English temperature app. Ask me which direction, Celsius to Fahrenheit or Fahrenheit to Celsius, before writing any code.';
const beforeAnswer = await readRequestScope(runner, { instruction: converterQuestion }, signal);
assert.match(beforeAnswer.question, /Celsius/i);
assert.match(beforeAnswer.question, /Fahrenheit/i);
const afterAnswer = await readRequestScope(runner, { instruction: JSON.stringify({ original: converterQuestion,
  clarificationAnswers: [{ question: beforeAnswer.question, answer: 'Use Celsius to Fahrenheit' }] }) }, signal);
assert.equal(afterAnswer.question, '');
console.log('PASS real independent arithmetic review: paraphrased square, explicit precision, omitted rule, composite formula and selected-item count');

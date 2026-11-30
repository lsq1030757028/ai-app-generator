import assert from 'node:assert/strict';
import { MaxTurnsExceededError, RunContext } from '@openai/agents';
import { planRequirements } from '../server/runner/generate.mjs';
import { changeApprovalQuestion } from '../server/runner/contracts.mjs';
import { RunFailure } from '../server/runner/run-failure.mjs';

const question = 'Which direction should the converter use?';
const basePlan = { intent: 'inspect', question: '', goal: '', cases: [], removesFeature: false, removalImpact: '' };
const appSpecPlan = { ...basePlan, runtime: 'in-memory', delivery: null, reason: '', rules: [] };
const noCountIsolation = { names: [], quote: '', selectedQuote: '' };
const invoke = (tool, data) => tool.invoke(new RunContext(), JSON.stringify(
  tool.name === 'submit_acceptance_plan' ? { plan: data, runtimeRequirements: [] }
    : tool.name === 'submit_request_scope' ? { runtimeRequirements: [], ...data } : data));

const runtimeCases = [
  ['additional_runtime', '我想要一个能在网页里执行代码的python云端IDE', 'Python 解释器'],
  ['additional_runtime', '在线编译用户提交的 C++，并返回编译报错', 'C++ 编译器'],
  ['external_service', '打开页面显示所在城市的实时气温', '实时天气数据'],
  ['persistent_data', '家庭支出刷新页面后仍然能查到', '跨刷新保存账目'],
  ['server_execution', '每天零点由服务器执行一次清理', '服务端定时任务'],
  ['other', '网页自动对 USB 标签机执行打印', 'USB 标签机接入'],
];
const baseScope = { required: false, requirement: 'Browser interaction', question: '', removesFeature: false,
  countRestoreTargets: [], countIsolation: noCountIsolation };
const runtimeRunner = (requirements, onScope = () => {}) => ({ async run({ tools: [tool] }, payload) {
  if (tool.name === 'submit_runtime_review') return invoke(tool, { runtimeRequirements: requirements });
  assert.equal(tool.name, 'submit_request_scope', 'Runtime must be checked before any draft or acceptance work');
  onScope(JSON.parse(payload));
  const forged = await invoke(tool, { ...baseScope, runtimeRequirements: requirements.map((item) => ({ ...item, quote: 'invented quotation' })) });
  assert.equal(forged.status, 'rejected');
  assert.equal((await invoke(tool, { ...baseScope, runtimeRequirements: requirements })).status, 'recorded');
} });
for (const [capability, instruction, detail] of runtimeCases) {
  for (const enableSpecs of [true, false]) {
    const result = await planRequirements(runtimeRunner([{ capability, certainty: 'required', detail, quote: instruction }]),
      { instruction: `${instruction}。先给我一份规格。` }, undefined, enableSpecs, {}, async () => {});
    assert.equal(result.status, 'unsupported');
    assert.ok(result.reason.includes(detail));
    assert.deepEqual(result.missingCapabilities.map(({ capability, detail, quote }) => [capability, detail, quote]), [[capability, detail, instruction]]);
  }
}
const ambiguousRuntime = '做个交通状态看板';
const clarifyRuntime = await planRequirements(runtimeRunner([{ capability: 'external_service', certainty: 'uncertain',
  detail: '实时交通接口', quote: ambiguousRuntime }]), { instruction: ambiguousRuntime }, undefined, false, {}, async () => {});
assert.match(clarifyRuntime.question, /必须实际使用「实时交通接口」/u);

const originalRuntime = '做家庭支出工具';
const runtimeAnswer = '已确认的规格目标：我要求刷新页面后还能查到所有账目';
const confirmedRuntime = await planRequirements(runtimeRunner([{ capability: 'persistent_data', certainty: 'required',
  detail: '账目持久化', quote: runtimeAnswer }], ({ userStatements }) => assert.deepEqual(userStatements, [originalRuntime, runtimeAnswer])), {
  originalInstruction: originalRuntime,
  instruction: JSON.stringify({ original: originalRuntime, clarificationAnswers: [{ question: '你希望保存多久？', answer: runtimeAnswer }] }),
}, undefined, true, {}, async () => {});
assert.equal(confirmedRuntime.status, 'unsupported');

const recoveredRuntime = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, baseScope);
  const [capability, quote, detail] = runtimeCases[2];
  const runtimeRequirements = [{ capability, quote, detail, certainty: 'required' }];
  if (tool.name === 'submit_runtime_review') return invoke(tool, { runtimeRequirements });
  assert.equal(tool.name, 'submit_acceptance_plan');
  assert.equal((await tool.invoke(new RunContext(), JSON.stringify({ plan: basePlan, runtimeRequirements }))).status, 'recorded');
} }, { instruction: runtimeCases[2][1] }, undefined, false, {}, async () => {});
assert.equal(recoveredRuntime.status, 'unsupported', 'The acceptance planner must catch a runtime dependency the first reader missed');
assert.equal(recoveredRuntime.missingCapabilities[0].capability, 'external_service');
const referenceOnly = '展示如何编译代码的示例和说明，离线按主题筛选。页面本身不编译代码。';
const noFalseDependency = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...baseScope,
    runtimeRequirements: [{ capability: 'additional_runtime', detail: 'Offline browser UI', quote: '离线按主题筛选', certainty: 'required' }] });
  if (tool.name === 'submit_runtime_review') return invoke(tool, { runtimeRequirements: [] });
  assert.equal(tool.name, 'submit_acceptance_plan');
  await invoke(tool, basePlan);
} }, { instruction: referenceOnly }, undefined, false, {}, async () => {});
assert.deepEqual(noFalseDependency, { intent: 'inspect' });

const withoutPlan = { async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, baseScope);
} };
await assert.rejects(planRequirements(withoutPlan, { instruction: 'Build a counter.' }, undefined, true, {}, async () => {}),
  { code: 'acceptance_plan_missing' });
const withRejectedPlan = { async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, baseScope);
  await invoke(tool, {});
} };
await assert.rejects(planRequirements(withRejectedPlan, { instruction: 'Build a counter.' }, undefined, true, {}, async () => {}),
  { code: 'acceptance_plan_invalid' });
const ungroundedRuntime = { async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, baseScope);
  const response = await invoke(tool, { ...appSpecPlan, intent: 'change', runtime: 'external', reason: 'Requires a weather API' });
  assert.match(response.message, /backed by runtimeRequirements/);
} };
await assert.rejects(planRequirements(ungroundedRuntime, { instruction: 'Build a counter.' }, undefined, true, {}, async () => {}),
  { code: 'acceptance_plan_invalid' });

const powerPointTitleRequest = 'Create a PPTX exporter. Use Title and Outline fields. Treat each Heading | Description row as a slide, with no cover slide. Use the Title field as the PowerPoint title metadata.';
const outlineDownloadPlan = { ...appSpecPlan, intent: 'change', goal: 'Export the outline', delivery: 'pptx',
  reason: 'PowerPoint export requires generated source.',
  rules: [{ id: 'export-deck', description: 'Export the exact outline as PPTX', capability: 'missing' }],
  cases: [{ title: 'Export the sample', ruleId: 'export-deck', steps: [
    { action: 'fill', target: { by: 'label', role: '', name: 'Title' }, value: 'Quarterly review' },
    { action: 'fill', target: { by: 'label', role: '', name: 'Outline' }, value: 'Quarterly results | Revenue grew' },
    { action: 'download', target: { by: 'role', role: 'button', name: 'Export PPTX' }, value: 'review.pptx' },
  ] }],
};
const outlineDownloads = { async run({ tools: [tool] }) {
  return invoke(tool, tool.name === 'submit_request_scope' ? {
    required: false, requirement: 'Export the ordered outline and title in a PPTX file', removesFeature: false,
    question: '', countRestoreTargets: [], countIsolation: noCountIsolation,
  } : outlineDownloadPlan);
} };
const outlinePlan = await planRequirements(outlineDownloads, { instruction: powerPointTitleRequest }, undefined, true, {}, async () => {});
assert.deepEqual(outlinePlan.cases[0].steps.at(-1).deck, {
  title: 'Quarterly review', slides: [{ heading: 'Quarterly results', description: 'Revenue grew' }],
});
const singleTemplate = powerPointTitleRequest.replace('Use Title and Outline fields.', 'Use one template with Title and Outline fields.')
  .replace('Treat each Heading | Description row as a slide', 'Use each outline line as one slide in Heading | Description format');
assert.equal((await planRequirements(outlineDownloads, { instruction: singleTemplate }, undefined, true, {}, async () => {})).route, 'source');
const explicitSingleSource = singleTemplate.replace('Use the Title field as the PowerPoint title metadata',
  'Set per-template PowerPoint title metadata from the Title field alone');
const singleSourcePlan = await planRequirements(outlineDownloads, { instruction: explicitSingleSource }, undefined, true, {}, async () => {});
assert.equal(singleSourcePlan.cases[0].steps.at(-1).deck.title, 'Quarterly review');
const reusableTemplateRequest = 'Use one reusable template with Title and Outline fields. Set PowerPoint title metadata separately for each template instance from its Title field alone. Use each Heading | Description outline row as one slide. Preview three slides and export slides.pptx without a cover slide.';
const reusableTemplatePlan = await planRequirements(outlineDownloads, { instruction: reusableTemplateRequest }, undefined, true, {}, async () => {});
assert.equal(reusableTemplatePlan.cases?.[0].steps.at(-1).deck.title, 'Quarterly review');
const competingPptxFields = structuredClone(outlineDownloadPlan);
competingPptxFields.cases[0].steps.splice(1, 0, { action: 'fill',
  target: { by: 'label', role: '', name: 'Document name' }, value: 'Board report' });
competingPptxFields.cases[0].steps.at(-1).deck = outlinePlan.cases[0].steps.at(-1).deck;
const titleAndDocumentName = { async run(agent) {
  if (agent.tools[0].name === 'submit_request_scope') return outlineDownloads.run(agent);
  return invoke(agent.tools[0], competingPptxFields);
} };
const competingTitle = powerPointTitleRequest.replace(
  'Use Title and Outline fields.',
  'Use Title and Outline fields for the first template and Document name and Outline for the second.',
).replace(
  'Use the Title field as the PowerPoint title metadata.',
  'For the first template take title metadata from Title. For the second template take title metadata from Document name.',
);
const competingPlan = await planRequirements(titleAndDocumentName, { instruction: competingTitle }, undefined, true, {}, async () => {});
assert.equal(competingPlan.status, 'verification_limit');
assert.match(competingPlan.reason, /已有版本会保留/);
const witnessedSources = (sources) => ({ async run({ tools: [tool] }) {
  return invoke(tool, tool.name === 'submit_request_scope' ? {
    required: false, requirement: 'Export the outline in a PPTX file', removesFeature: false, question: '',
    countRestoreTargets: [], countIsolation: noCountIsolation, pptxTitleSources: sources,
  } : outlineDownloadPlan);
} });
const separateSources = witnessedSources([
  { name: 'Title', quote: 'For the first template take title metadata from Title.' },
  { name: 'Document name', quote: 'For the second template take title metadata from Document name.' },
]);
const omittedTemplateChecks = await planRequirements(separateSources, { instruction: competingTitle }, undefined, true, {}, async () => {});
assert.equal(omittedTemplateChecks.status, 'verification_limit');
assert.equal((await planRequirements(separateSources, { instruction: reusableTemplateRequest }, undefined, true, {}, async () => {})).route, 'source');
const sharedTitleClause = 'Use Title and Document name, respectively, as their PowerPoint title metadata.';
const sharedTitleRequest = `Build Standard and Board templates. ${sharedTitleClause} Preview a three-slide deck with a cover and two content slides, and export slides.pptx.`;
const sharedClauseSources = witnessedSources(['Title', 'Document name'].map((name) => ({ name, quote: sharedTitleClause })));
assert.equal((await planRequirements(sharedClauseSources, { instruction: sharedTitleRequest }, undefined, true, {}, async () => {})).status, 'verification_limit');

async function plan(enableSpecs, instruction, clarification, intent = 'inspect', initialReply = null) {
  const calls = [];
  const runner = {
    async run(agent) {
      const [tool] = agent.tools;
      calls.push(tool.name);
      if (initialReply === 'turn-limit' && calls.length === 2) throw new MaxTurnsExceededError('Fixture stopped before a tool result');
      if (initialReply === 'plain-text' && calls.length === 2) return;
      const proposal = { ...(enableSpecs ? appSpecPlan : basePlan), intent };
      const data = tool.name === 'submit_request_scope'
        ? { required: false, requirement: 'No arithmetic samples yet', removesFeature: false, question: clarification, countRestoreTargets: [], countIsolation: noCountIsolation }
        : proposal;
      await invoke(tool, data);
    },
  };
  const result = await planRequirements(runner, { instruction }, undefined, enableSpecs, {}, async () => {});
  assert.deepEqual(calls, ['submit_request_scope', ...(clarification ? [] : ['submit_acceptance_plan']),
    ...(initialReply ? ['submit_acceptance_plan'] : [])]);
  return result;
}

for (const enableSpecs of [false, true]) {
  assert.deepEqual(await plan(enableSpecs, 'Make a converter. Ask me which direction before building.', question), { question });
  assert.deepEqual(await plan(enableSpecs, 'Show which version is saved.', ''), { intent: 'inspect' });
  assert.deepEqual(await plan(enableSpecs, 'Archive this project.', '', 'archive'), { intent: 'archive' });
  assert.deepEqual(await plan(enableSpecs, 'Show which version is saved.', '', 'inspect', 'turn-limit'), { intent: 'inspect' });
  assert.deepEqual(await plan(enableSpecs, 'Show which version is saved.', '', 'inspect', 'plain-text'), { intent: 'inspect' });
}

const scorePlan = { ...basePlan, intent: 'change', goal: 'Keep the reset score button', cases: [{ title: 'Reset the current score', steps: [
  { action: 'click', target: { by: 'role', role: 'button', name: 'Reset score' }, value: '' },
  { action: 'text', target: { by: 'testid', role: '', name: 'score' }, value: '0' },
] }] };
const resetIntent = { async run(agent) {
  const [tool] = agent.tools;
  const data = tool.name === 'submit_request_scope' ? { required: true, requirement: 'Reset the score', removesFeature: false, question: '',
    countRestoreTargets: [{ name: 'score', quote: 'Use Reset score to restore its initial value' }], countIsolation: noCountIsolation } : scorePlan;
  await invoke(tool, data);
} };
assert.equal((await planRequirements(resetIntent, { instruction: 'Use Reset score to restore its initial value' }, undefined, false, {}, async () => {})).goal,
  scorePlan.goal);
const omitClock = { async run(agent) {
  const [tool] = agent.tools;
  if (tool.name === 'submit_arithmetic_review') {
    await invoke(tool, { requestedArithmetic: 'required', planArithmetic: 'matches', reason: 'A single click displays one point.' });
    return;
  }
  const proposed = { ...appSpecPlan, intent: 'change', goal: 'One point per click',
    rules: [{ id: 'increment', description: 'Add point increases the score', capability: 'increment-number' }],
    cases: [{ title: 'Add point', ruleId: 'increment', steps: [
      { action: 'text', target: { by: 'testid', role: '', name: 'score' }, value: '0' },
      { action: 'click', target: { by: 'role', role: 'button', name: 'Add point' }, value: '' },
      { action: 'text', target: { by: 'testid', role: '', name: 'score' }, value: '1' },
    ] }] };
  await invoke(tool, tool.name === 'submit_request_scope' ? { required: false, requirement: 'Leave the clock absent.', removesFeature: false,
    question: '', clockOutputQuote: '', countRestoreTargets: [], countIsolation: noCountIsolation } : proposed);
} };
assert.equal((await planRequirements(omitClock, { instruction: 'Make a plus-one counter. Do not display the current time.' },
  undefined, true, {}, async () => {})).route, 'appspec');
let clockButton = 'Record';
let clockRole = 'button';
let clockFormat = 'HH:mm';
let scopeClockButton = '';
let scopeClockQuote = 'current time';
let namedClockDecision = 'full';
let addIndependentDate = false;
let clockOutputRegions = [];
const clockAndHelp = { async run(agent) {
  const [tool] = agent.tools;
  if (tool.name === 'resolve_unquoted_clock_trigger') return invoke(tool, { choice: namedClockDecision });
  const stamp = { action: 'clock', target: { by: 'testid', role: '', name: 'timestamp' }, value: clockFormat };
  const click = { action: 'click', target: { by: 'role', role: clockRole, name: clockButton }, value: '' };
  const outputs = clockOutputRegions.length ? clockOutputRegions.map((name) => {
    const region = name.replace(/^!/u, '');
    return { ...stamp, target: { ...stamp.target, name: `${region}-stamp`, region },
      ...(name.startsWith('!') ? { clockAbsent: true } : {}) };
  }) : [stamp];
  const proposal = { ...appSpecPlan, intent: 'change', goal: 'Show the local clock',
    reason: 'A live clock is outside the specification catalog.',
    rules: [{ id: 'record-clock', description: 'Read the time of the action', capability: 'missing' }],
    cases: [{ title: 'Record twice', ruleId: 'record-clock', steps: [click, ...outputs, click, ...outputs] }] };
  if (addIndependentDate) {
    const today = { ...click, target: { by: 'role', role: 'button', name: 'Today' } };
    const date = { ...stamp, target: { by: 'testid', role: '', name: 'date' }, value: 'YYYY-MM-DD' };
    proposal.rules.unshift({ id: 'show-date', description: 'Read today’s current date', capability: 'missing' });
    proposal.cases.unshift({ title: 'Read date twice', ruleId: 'show-date', steps: [today, date, today, date] });
  }
  await invoke(tool, tool.name === 'submit_request_scope' ? { required: false, requirement: 'Show the time of the action.',
    removesFeature: false, question: '', clockOutputQuote: scopeClockQuote, clockTrigger: scopeClockButton, countRestoreTargets: [], countIsolation: noCountIsolation } : proposal);
} };
const clockAndHelpRequest = { instruction: 'Show the current time as HH:mm when I click Record. Add static help text “Dates use YYYY-MM-DD” below the button.' };
assert.equal((await planRequirements(clockAndHelp, clockAndHelpRequest, undefined, true, {}, async () => {})).route, 'source');
clockButton = 'Clear';
await assert.rejects(planRequirements(clockAndHelp, clockAndHelpRequest, undefined, true, {}, async () => {}), /valid test plan/);
clockButton = 'Record';
clockFormat = 'YYYY-MM-DD HH:mm:ss';
assert.equal((await planRequirements(clockAndHelp, { instruction: 'Use YYYY-MM-DD HH:mm:ss for the current time when I click Record.' },
  undefined, true, {}, async () => {})).route, 'source');
clockFormat = 'HH:mm';
const homonymTrigger = { instruction: 'Show the current time as HH:mm when I click the Record button. Also include a checkbox labeled Record.' };
assert.equal((await planRequirements(clockAndHelp, homonymTrigger, undefined, true, {}, async () => {})).route, 'source');
clockRole = 'checkbox';
await assert.rejects(planRequirements(clockAndHelp, homonymTrigger, undefined, true, {}, async () => {}), /valid test plan/);
const sameClauseControls = { instruction: 'Beside the Record checkbox show the current time as HH:mm when I click the Record button.' };
await assert.rejects(planRequirements(clockAndHelp, sameClauseControls, undefined, true, {}, async () => {}), /valid test plan/);
clockRole = 'button';
assert.equal((await planRequirements(clockAndHelp, sameClauseControls, undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the Record button show the current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
const outputBesideHelp = { instruction: 'When I click Record show the current time as HH:mm beside the Help button.' };
assert.equal((await planRequirements(clockAndHelp, outputBesideHelp, undefined, true, {}, async () => {})).route, 'source');
const exactOutputBesideHelp = { instruction: 'When I click Record show the exact current time as HH:mm beside the Help button.' };
assert.equal((await planRequirements(clockAndHelp, exactOutputBesideHelp, undefined, true, {}, async () => {})).route, 'source');
clockButton = 'Help';
await assert.rejects(planRequirements(clockAndHelp, outputBesideHelp, undefined, true, {}, async () => {}), /valid test plan/);
await assert.rejects(planRequirements(clockAndHelp, exactOutputBesideHelp, undefined, true, {}, async () => {}), /valid test plan/);
clockButton = 'Record';
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the button named Record show the current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the button named Record to show the current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the button named Record in order to show the current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
clockButton = 'Daily Record';
assert.equal((await planRequirements(clockAndHelp, { instruction: "Show the current time as HH:mm when I click the 'Daily Record' button." },
  undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { instruction: "When I click the button named 'Daily Record' show the current time as HH:mm." },
  undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the Daily Record button show the exact current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
for (const label of ['Ready, Set', 'Ready. Set', 'Ready? Set']) {
  clockButton = label;
  assert.equal((await planRequirements(clockAndHelp, { instruction: `When I click the button named '${label}' show the current time as HH:mm.` },
    undefined, true, {}, async () => {})).route, 'source');
}
clockButton = "Recorder's Note";
assert.equal((await planRequirements(clockAndHelp, { instruction: "Show the current time as HH:mm when I click the \"Recorder's Note\" button." },
  undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { instruction: "When I click the button named 'Recorder's Note' show the current time as HH:mm." },
  undefined, true, {}, async () => {})).route, 'source');
scopeClockButton = 'Recorder';
assert.equal((await planRequirements(clockAndHelp, { instruction: "When I click the button named 'Recorder's Note' show the current time as HH:mm." },
  undefined, true, {}, async () => {})).route, 'source');
clockButton = "Players' Choice";
scopeClockButton = clockButton;
const pluralPossessive = { instruction: "When I click the button named 'Players' Choice' show the current time as HH:mm." };
assert.equal((await planRequirements(clockAndHelp, pluralPossessive, undefined, true, {}, async () => {})).route, 'source');
clockButton = 'Players';
await assert.rejects(planRequirements(clockAndHelp, pluralPossessive, undefined, true, {}, async () => {}), /valid test plan/);
for (const [first, second] of [['Record', 'Help'], ['Options', 'Help']]) {
  const adjacentControls = { instruction: `When I click the button named '${first}' beside '${second}' show the current time as HH:mm.` };
  scopeClockButton = `${first}' beside '${second}`;
  clockButton = first;
  assert.equal((await planRequirements(clockAndHelp, adjacentControls, undefined, true, {}, async () => {})).route, 'source');
  clockButton = second;
  await assert.rejects(planRequirements(clockAndHelp, adjacentControls, undefined, true, {}, async () => {}), /valid test plan/);
}
scopeClockButton = 'Daily';
clockButton = 'Daily Record';
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the Daily Record button show the current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
const unquotedNeighbors = { instruction: 'When I click the button named Record beside Help show the current time as HH:mm.' };
scopeClockButton = 'Record';
clockButton = 'Record';
namedClockDecision = 'scope';
assert.equal((await planRequirements(clockAndHelp, unquotedNeighbors, undefined, true, {}, async () => {})).route, 'source');
const neighboringPhrases = ['immediately beside Help', 'on the far side of Help', 'over by the Help button'];
for (const location of neighboringPhrases) {
  const requirement = { instruction: `When I click the button named Record ${location} show the current time as HH:mm.` };
  assert.equal((await planRequirements(clockAndHelp, requirement, undefined, true, {}, async () => {})).route, 'source');
}
clockButton = 'Help';
await assert.rejects(planRequirements(clockAndHelp, unquotedNeighbors, undefined, true, {}, async () => {}), /valid test plan/);
scopeClockButton = 'Stay';
clockButton = 'Stay Near Home';
namedClockDecision = 'full';
assert.equal((await planRequirements(clockAndHelp, { instruction: 'When I click the button named Stay Near Home show the current time as HH:mm.' },
  undefined, true, {}, async () => {})).route, 'source');
scopeClockButton = 'Record';
clockButton = 'Record';
namedClockDecision = 'unclear';
const clockLabelQuestion = (await planRequirements(clockAndHelp, unquotedNeighbors, undefined, true, {}, async () => {})).question;
assert.match(clockLabelQuestion, /控件名称/);
const namedReply = { originalInstruction: unquotedNeighbors.instruction, instruction: JSON.stringify({
  original: unquotedNeighbors.instruction, clarificationAnswers: [{ question: clockLabelQuestion, answer: 'Record' }],
}) };
assert.equal((await planRequirements(clockAndHelp, namedReply, undefined, true, {}, async () => {})).route, 'source');
scopeClockButton = 'Help';
assert.equal((await planRequirements(clockAndHelp, namedReply, undefined, true, {}, async () => {})).route, 'source');
scopeClockButton = 'Record';
clockButton = 'Save';
for (const answer of ['Save', '「Save」', '"Save"']) {
  const renamedReply = { originalInstruction: unquotedNeighbors.instruction, instruction: JSON.stringify({
    original: unquotedNeighbors.instruction, clarificationAnswers: [{ question: clockLabelQuestion, answer }],
  }) };
  const reviewed = await planRequirements(clockAndHelp, renamedReply, undefined, true, {}, async () => {});
  assert.equal(reviewed.route, 'source');
  assert.equal(reviewed.cases[0].steps[0].target.name, 'Save');
  assert.equal(reviewed.cases[0].steps[1].value, 'HH:mm');
}
const twoClockControls = 'When I click Today show the current date as YYYY-MM-DD. ' + unquotedNeighbors.instruction;
const secondClockQuestion = (await planRequirements(clockAndHelp, { instruction: twoClockControls },
  undefined, true, {}, async () => {})).question;
for (const newScope of ['', 'current date']) {
  scopeClockQuote = newScope;
  const answerOnSecondClause = { originalInstruction: twoClockControls, instruction: JSON.stringify({
    original: twoClockControls, clarificationAnswers: [{ question: secondClockQuestion, answer: 'Save' }],
  }) };
  await assert.rejects(planRequirements(clockAndHelp, answerOnSecondClause, undefined, true, {}, async () => {}), /valid test plan/);
  addIndependentDate = true;
  const reviewed = await planRequirements(clockAndHelp, answerOnSecondClause, undefined, true, {}, async () => {});
  for (const [label, format] of [['Today', 'YYYY-MM-DD'], ['Save', 'HH:mm']]) {
    const check = reviewed.cases.find(({ steps }) => steps.some(({ action, target }) => action === 'click' && target.name === label));
    assert.deepEqual(check.steps.map(({ action, target, value }) => action === 'click' ? target.name : value),
      [label, format, label, format]);
  }
  addIndependentDate = false;
}
scopeClockQuote = 'current time';
scopeClockButton = '';
const clickingClause = { instruction: 'Show the current date as YYYY-MM-DD when I click the button named ‘Today’. Clicking the button named ‘Save’ should display the current time as HH:mm.' };
clockButton = 'Today';
clockFormat = 'YYYY-MM-DD';
scopeClockQuote = 'current date';
await assert.rejects(planRequirements(clockAndHelp, clickingClause, undefined, true, {}, async () => {}), /valid test plan/);
clockButton = 'Save';
clockFormat = 'HH:mm';
addIndependentDate = true;
assert.equal((await planRequirements(clockAndHelp, clickingClause, undefined, true, {}, async () => {})).cases.length, 2);
addIndependentDate = false;
clockButton = 'Record';
scopeClockQuote = 'current time';
const separateLocations = { instruction: 'Show the current time as HH:mm in the header when I click the button named ‘Record’. Show the current time as HH:mm in the footer when I click the button named ‘Record’.' };
const pageLocations = { instruction: separateLocations.instruction.replace('the header', 'the page header').replace('the footer', 'the page footer') };
clockOutputRegions = ['header'];
await assert.rejects(planRequirements(clockAndHelp, separateLocations, undefined, true, {}, async () => {}), /valid test plan/);
await assert.rejects(planRequirements(clockAndHelp, pageLocations, undefined, true, {}, async () => {}), /valid test plan/);
const excludesFooter = { instruction: 'Show the current time as HH:mm in the page header, never in the footer, when I click the ‘Record’ button.' };
const footerLimit = await planRequirements(clockAndHelp, excludesFooter, undefined, true, {}, async () => {});
assert.equal(footerLimit.status, 'verification_limit');
assert.match(footerLimit.reason, /已有版本会保留/);
clockOutputRegions = ['header', '!footer'];
const unconstrainedClock = { instruction: 'Show the current time as HH:mm in the page header when I click the ‘Record’ button.' };
let clockPlanAttempts = 0;
const correctClockPlan = { async run(agent) {
  if (agent.tools[0].name === 'submit_acceptance_plan') {
    clockPlanAttempts++;
    await clockAndHelp.run(agent);
    clockOutputRegions = ['header'];
    clockPlanAttempts++;
  }
  return clockAndHelp.run(agent);
} };
const repairedClockPlan = await planRequirements(correctClockPlan, unconstrainedClock, undefined, true, {}, async () => {});
assert.equal(clockPlanAttempts, 2);
assert.equal(repairedClockPlan.route, 'source');
clockOutputRegions = ['header', 'footer'];
const separateLocationPlan = await planRequirements(clockAndHelp, separateLocations, undefined, true, {}, async () => {});
assert.deepEqual(separateLocationPlan.cases[0].steps.filter(({ action }) => action === 'clock').map(({ target }) => target.region),
  ['header', 'footer', 'header', 'footer']);
clockOutputRegions = [];
clockButton = 'HH:mm';
clockFormat = 'HH:mm:ss';
const formatNamedButton = { instruction: "When I click the button named 'HH:mm' show the current time as HH:mm:ss." };
assert.equal((await planRequirements(clockAndHelp, formatNamedButton, undefined, true, {}, async () => {})).route, 'source');
clockFormat = 'HH:mm';
await assert.rejects(planRequirements(clockAndHelp, formatNamedButton, undefined, true, {}, async () => {}), /valid test plan/);
clockButton = 'Record';
clockFormat = 'HH:mm:ss';
assert.equal((await planRequirements(clockAndHelp, { instruction: 'Use HH:mm:ss instead of HH:mm for the current time when I click Record.' },
  undefined, true, {}, async () => {})).route, 'source');
const ambiguousClock = 'Use HH:mm:ss or HH:mm for the current time when I click Record.';
const clockQuestion = (await planRequirements(clockAndHelp, { instruction: ambiguousClock }, undefined, true, {}, async () => {})).question;
assert.match(clockQuestion, /哪一种显示格式/);
assert.equal((await planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Use HH:mm:ss.' }],
}) }, undefined, true, {}, async () => {})).route, 'source');
assert.equal((await planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Do not use HH:mm.' }],
}) }, undefined, true, {}, async () => {})).route, 'source');
const exceptMinutes = { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Either except HH:mm.' }],
}) };
assert.equal((await planRequirements(clockAndHelp, exceptMinutes, undefined, true, {}, async () => {})).route, 'source');
for (const answer of ['Use anything but HH:mm.', 'Use anything but the HH:mm format.', 'HH:mm:ss please', 'HH:mm:ss, please',
  'Use HH:mm:ss instead of HH:mm.', 'Use the HH:mm:ss format instead of HH:mm.']) {
  assert.equal((await planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
    original: ambiguousClock, clarificationAnswers: [{ question: '请确认当前时间或日期应使用哪一种显示格式。', answer }],
  }) }, undefined, true, {}, async () => {})).route, 'source');
}
clockFormat = 'HH:mm';
await assert.rejects(planRequirements(clockAndHelp, exceptMinutes, undefined, true, {}, async () => {}), /valid test plan/);
await assert.rejects(planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Use anything but the HH:mm format.' }],
}) }, undefined, true, {}, async () => {}), /valid test plan/);
assert.equal((await planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Use the other option besides HH:mm, maybe.' }],
}) }, undefined, true, {}, async () => {})).question, clockQuestion);
assert.equal((await planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Why not HH:mm?' }],
}) }, undefined, true, {}, async () => {})).question, clockQuestion);
assert.equal((await planRequirements(clockAndHelp, { originalInstruction: ambiguousClock, instruction: JSON.stringify({
  original: ambiguousClock, clarificationAnswers: [{ question: clockQuestion, answer: 'Explain why not HH:mm.' }],
}) }, undefined, true, {}, async () => {})).question, clockQuestion);

let requiresCalculation = false;
const literalNumber = { async run(agent) {
  const [tool] = agent.tools;
  const scope = { required: true, requirement: 'The source text mentions 98 percent.', removesFeature: false,
    question: '', countRestoreTargets: [], countIsolation: noCountIsolation };
  const proposal = { ...appSpecPlan, intent: 'change', goal: 'Render the slide description exactly',
    reason: 'The slide preview is outside the capability catalog.',
    rules: [{ id: 'preview-slide', description: 'Show the literal description', capability: 'missing' }],
    cases: [{ title: 'Preview description', ruleId: 'preview-slide', steps: [
      { action: 'click', target: { by: 'role', role: 'button', name: 'Generate' }, value: '' },
      { action: 'visible', target: { by: 'text', role: '', name: '98 percent pass rate' }, value: '' },
    ] }] };
  await invoke(tool, tool.name === 'submit_request_scope' ? scope : tool.name === 'submit_arithmetic_review'
    ? { requestedArithmetic: requiresCalculation ? 'required' : 'not_requested', planArithmetic: requiresCalculation ? 'matches' : 'not_applicable',
      reason: requiresCalculation ? 'The request separately requires a rate calculation.' : 'The rate is slide text.' }
    : proposal);
} };
assert.equal((await planRequirements(literalNumber, { instruction: 'Preview the slide description 98 percent pass rate as literal text.' },
  undefined, true, {}, async () => {})).route, 'source');
requiresCalculation = true;
await assert.rejects(planRequirements(literalNumber, { instruction: 'Calculate and show the pass rate.' },
  undefined, true, {}, async () => {}), /valid test plan/);

const clearingQuote = 'Clearing a checked box must bring the remaining count back up by one.';
let clearingEvidence = clearingQuote;
const checklistPlan = { ...scorePlan, goal: 'A checklist with a remaining count', cases: [{ title: 'Check an item', steps: [
  { action: 'click', target: { by: 'role', role: 'checkbox', name: 'Apples' }, value: '' },
  { action: 'text', target: { by: 'testid', role: '', name: 'remaining' }, value: '1 remaining' },
] }] };
const checklistIntent = { async run(agent) {
  const [tool] = agent.tools;
  const data = tool.name === 'submit_request_scope' ? { required: true, requirement: 'Check and clear the item', removesFeature: false, question: '',
    countRestoreTargets: [{ name: 'remaining', quote: clearingEvidence }], countIsolation: noCountIsolation } : checklistPlan;
  await invoke(tool, data);
} };
const rejected = [];
await assert.rejects(planRequirements(checklistIntent, { instruction: `Build a checklist with two items. ${clearingQuote}` }, undefined, false, {},
  async (event, payload) => rejected.push({ event, ...payload })), /valid test plan/);
assert.match(rejected[0].reason, /requires undoing a selection for remaining/);
for (const undoClause of ['Clearing a box restores the remaining count by one.', 'Removing a check mark restores the remaining count by one.',
  'Removing a checkmark restores the remaining count by one.', 'The remaining count goes back up when the item is no longer selected.']) {
  clearingEvidence = undoClause;
  await assert.rejects(planRequirements(checklistIntent, { instruction: `Build a checklist with two items. ${undoClause}` },
    undefined, false, {}, async () => {}), /valid test plan/);
}
clearingEvidence = 'Checking a box leaves the other list’s count unchanged.';
assert.equal((await planRequirements(checklistIntent, { instruction: `Build a checklist with two items. ${clearingEvidence}` },
  undefined, false, {}, async () => {})).goal, checklistPlan.goal);
let scopeCalls = 0;
const recoverScope = { async run(agent) {
  if (agent.tools[0].name === 'submit_request_scope' && ++scopeCalls === 1) throw new MaxTurnsExceededError('Fixture stopped before a tool result');
  await checklistIntent.run(agent);
} };
assert.equal((await planRequirements(recoverScope, { instruction: `Build a checklist with two items. ${clearingEvidence}` },
  undefined, false, {}, async () => {})).goal, checklistPlan.goal);
assert.equal(scopeCalls, 2);
await assert.rejects(planRequirements({ async run() { throw new RunFailure('model_incomplete', 'Fixture transport stopped'); } },
  { instruction: 'Build a checklist.' }, undefined, false, {}, async () => {}), { code: 'requirements_analysis_failed' });

const nineNames = ['Packing', 'Shopping', 'Chores', 'Office', 'Travel', 'Sports', 'Study', 'Kitchen', 'Garden'];
const isolateQuote = 'An action must keep every other list unchanged.';
const capacityCalls = [];
const oversized = { async run(agent) {
  const [tool] = agent.tools;
  capacityCalls.push(tool.name);
  const data = tool.name === 'submit_request_scope' ? { required: true, requirement: 'Preserve the peers', removesFeature: false, question: '',
    countRestoreTargets: [], countIsolation: { names: nineNames.slice(0, 2), quote: isolateQuote, selectedQuote: '' } } : {
      names: nineNames, allowedSharedCounts: [], undoAllQuote: '', undoSubsetQuote: '',
    };
  await invoke(tool, data);
} };
const tooMany = await planRequirements(oversized, { instruction: `Use the checklists ${nineNames.join(', ')}. ${isolateQuote}` }, undefined, true, {}, async () => {});
assert.equal(tooMany.status, 'verification_limit');
assert.match(tooMany.reason, /6 张独立清单/);
assert.deepEqual(capacityCalls, ['submit_request_scope', 'record_independent_count_peers']);

const registrationRequest = '我想做一个供组织者在本机用的周末志愿者报名工具。请先直接给一份可用的初版方案，我确认后再生成。用「志愿者姓名」和「班次」下拉框登记，选项是「周六上午」「周日上午」，点击「报名」。每班最多 2 人，满员时拒绝报名。显示名单和各班剩余名额，例如「周六上午剩余 2 个名额」。每条记录可「取消报名」并释放名额。交付可操作预览、同版本源码和验收结果。';
const registrationDraft = { goal: '按班次记录周末志愿者，限制人数并可取消报名。', features: [
  '表单包含「志愿者姓名」下拉框和「班次」下拉框（周六上午 / 周日上午），以及「报名」按钮。',
  '容量规则：每个班次最多 2 人；满员时拒绝报名并给出明确提示，不产生记录。',
  '名额显示：实时展示每个班次剩余名额，文案形如「周六上午剩余 2 个名额」。',
  '名单展示：按班次分组列出已报名志愿者姓名，每条记录带「取消报名」按钮。',
  '取消报名：移除该记录并立即释放该班次名额，剩余名额与名单同步更新。',
  '输入校验：姓名为下拉选项，同一人在同一班次重复报名时提示已报名并拒绝。',
], assumptions: ['数据只在当前页面内存使用。'] };
const registrationRuleNames = ['form', 'full', 'count', 'list', 'cancel', 'dedupe'];
const selectRegistration = (value, name = '班次') => ({ action: 'select', target: { by: 'label', role: '', name }, value });
const bookingButton = (name = '报名') => ({ action: 'click', target: { by: 'role', role: 'button', name }, value: '' });
const register = (name, shift) => [selectRegistration(shift), selectRegistration(name, '志愿者姓名'), bookingButton()];
const seatCount = (label, count) => ({ action: 'visible', target: { by: 'text', role: '', name: `${label}剩余 ${count} 个名额` }, value: '' });
const notice = (value) => ({ action: 'text', target: { by: 'testid', role: '', name: '报名反馈' }, value });
const record = (action, name) => ({ action, target: { by: 'text', role: '', name }, value: '' });
const sat = '周六上午';
const sun = '周日上午';
const visibleForm = [
  { action: 'visible', target: { by: 'label', role: '', name: '志愿者姓名' }, value: '' },
  { action: 'visible', target: { by: 'role', role: 'listbox', name: '班次' }, value: '' },
  { action: 'visible', target: { by: 'role', role: 'button', name: '报名' }, value: '' },
];
const registrationCases = [
  visibleForm,
  [...register('张伟', sat), ...register('李娜', sat), ...register('王芳', sat), notice('班次已满'), seatCount(sat, 0)],
  [seatCount(sat, 2), seatCount(sun, 2), ...register('张伟', sat), seatCount(sat, 1), seatCount(sun, 2)],
  [...register('李娜', sun), { action: 'text', target: { by: 'testid', role: '', name: 'sunday-roster' }, value: '李娜' }],
  [...register('张伟', sat), ...register('李娜', sat), record('visible', '张伟'), record('visible', '李娜'),
    bookingButton('取消报名：张伟'), record('hidden', '张伟'), record('visible', '李娜'), seatCount(sat, 1)],
  [...register('张伟', sat), ...register('张伟', sat), notice('已报名')],
];
const registrationPlan = { ...appSpecPlan, intent: 'change', goal: registrationDraft.goal, reason: 'Branching capacity and record operations require source generation.',
  featureCoverage: registrationRuleNames.map((ruleId, featureIndex) => ({ ruleId, featureIndex })),
  rules: registrationRuleNames.map((id) => ({ id, capability: 'missing', description: id })),
  cases: registrationRuleNames.map((ruleId, i) => ({ title: ruleId, ruleId, steps: registrationCases[i] })) };
let registrationReview = 'matches';
const appointments = await planRequirements({ async run({ tools: [tool] }, payload) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { required: true, requirement: '每班独立保留两个名额', removesFeature: false, question: '',
    countRestoreTargets: [], countIsolation: { names: [sat, sun], quote: '每班最多 2 人，满员时拒绝报名', selectedQuote: '' } });
  if (tool.name === 'record_independent_count_peers') return invoke(tool, { names: [sat, sun], allowedSharedCounts: [], undoAllQuote: '', undoSubsetQuote: '' });
  if (tool.name === 'submit_arithmetic_review') return invoke(tool, { requestedArithmetic: 'required', planArithmetic: registrationReview,
    reason: 'The selected shift decrements, while the other remains at two.' });
  const incompleteForm = structuredClone(registrationPlan);
  incompleteForm.cases[0].steps.pop();
  const missing = await invoke(tool, incompleteForm);
  assert.match(missing.message, /visible check for each declared form control/u);
  const incompleteOptions = structuredClone(registrationPlan);
  incompleteOptions.cases[3].steps[0].value = sat;
  assert.match((await invoke(tool, incompleteOptions)).message, /executable selection of declared 班次 options: 周日上午/u);
  const ambiguousCancel = structuredClone(registrationPlan);
  ambiguousCancel.cases[4].steps[8] = bookingButton('取消报名');
  assert.match((await invoke(tool, ambiguousCancel)).message, /action appears on each record/u);
  ambiguousCancel.cases[4].steps[8] = { ...bookingButton('取消报名'), action: 'press', value: 'Enter' };
  assert.match((await invoke(tool, ambiguousCancel)).message, /action appears on each record/u);
  ambiguousCancel.cases[4].title = '取消报名';
  ambiguousCancel.cases[4].steps = [...register('张伟', sat), record('visible', '张伟'),
    { ...bookingButton('cancel-signup'), target: { by: 'testid', role: '', name: 'cancel-signup' } }, record('hidden', '张伟'), seatCount(sat, 2)];
  assert.match((await invoke(tool, ambiguousCancel)).message, /identify two visible records/u);
  const candidate = structuredClone(registrationPlan);
  candidate.cases[2].steps.at(-1).target.name = `${sun}剩余 1 个名额`;
  const failure = await invoke(tool, candidate);
  assert.match(failure.message, /other named group retains its capacity/u);
  registrationReview = 'mismatch';
  const mismatch = await invoke(tool, registrationPlan);
  assert.equal(mismatch.status, 'invalid_plan');
  registrationReview = 'not_applicable';
  const inconsistent = await invoke(tool, registrationPlan);
  assert.match(inconsistent.message, /consistent arithmetic assessment/u);
  registrationReview = 'matches';
  const result = await invoke(tool, registrationPlan);
  assert.equal(result.status, 'recorded', JSON.stringify(result));
} }, { instruction: registrationRequest, originalInstruction: registrationRequest, confirmedDraft: registrationDraft }, undefined, true, {}, async () => {});
assert.equal(appointments.route, 'source');
assert.deepEqual(appointments.cases[0].steps.map(({ target }) => [target.by, target.role, target.name]), [
  ['role', 'combobox', '志愿者姓名'], ['role', 'combobox', '班次'], ['role', 'button', '报名'],
]);
assert.ok(appointments.cases.flatMap(({ steps }) => steps).some(({ action, target }) => action === 'select' &&
  target.by === 'role' && target.role === 'combobox' && target.name === '班次'));
const mixedDraft = { ...registrationDraft, features: [registrationDraft.features[0].slice(0, -1) + '，报名后将该姓名加入名单。',
  ...registrationDraft.features.slice(1)] };
await assert.rejects(planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { required: true, requirement: '志愿者登记', removesFeature: false, question: '',
    countRestoreTargets: [], countIsolation: { names: [], quote: '', selectedQuote: '' } });
  const result = await invoke(tool, registrationPlan);
  assert.match(result.message, /Confirmed feature 1 needs its own observable behavior/u);
} }, { instruction: '生成志愿者报名工具', confirmedDraft: mixedDraft }, undefined, true, {}, async () => {}), /did not produce a valid test plan/u);
const removalPlan = { ...scorePlan, goal: 'Remove Reset score, keep Add point', removesFeature: true,
  removalImpact: 'The Reset score control disappears. Add point keeps working.' };
let scopeQuestion = 'Confirm removing the Reset score button from this version?';
let removalTargetAnswer = '';
let removalNavigation = [];
let proposedRemoval = removalPlan;
const consentIntent = { async run(agent) {
  const [tool] = agent.tools;
  if (tool.name === 'record_implicit_removal') {
    await invoke(tool, { intent: 'remove' });
    return;
  }
  const data = tool.name === 'submit_request_scope' ? { required: false, requirement: 'Keep Add point', removesFeature: true,
    question: scopeQuestion, removalTargetAnswer, removalNavigation, countRestoreTargets: [], countIsolation: noCountIsolation } : proposedRemoval;
  await invoke(tool, data);
} };
const ordinaryEdit = { async run(agent) {
  const [tool] = agent.tools;
  const scope = { required: true, requirement: 'Change the increment to two.', removesFeature: true,
    question: 'Confirm removal of an existing control?', countRestoreTargets: [], countIsolation: noCountIsolation };
  await invoke(tool, tool.name === 'submit_request_scope' ? scope
    : tool.name === 'record_implicit_removal' ? { intent: 'change' }
    : { ...scorePlan, goal: 'Keep the controls and increment by two' });
} };
const retainedControls = await planRequirements(ordinaryEdit, {
  instruction: 'Change Add point to add two points. Keep the Add point and Reset score buttons. Preserve the S key shortcut.',
  project: { selectedVersionId: 'saved' },
}, undefined, false, {}, async () => {});
assert.equal(retainedControls.goal, 'Keep the controls and increment by two');
assert.equal(retainedControls.plannedRemoval, undefined);
const removal = await planRequirements(consentIntent, { instruction: 'Remove Reset score after asking me to confirm.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async () => {});
assert.equal(removal.goal, removalPlan.goal);
assert.match(removal.plannedRemoval, /修改后的预览中将不可用/);
const malformedTitleCheck = { action: 'text', target: { by: 'text', role: '', name: 'deck-title' }, value: 'Quality review' };
proposedRemoval = structuredClone(removalPlan);
proposedRemoval.cases[0].steps.push(malformedTitleCheck);
const locatorRejection = [];
await assert.rejects(planRequirements(consentIntent, { instruction: 'Remove Reset score.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async (kind, payload) => locatorRejection.push({ kind, payload })), /valid test plan/);
assert.match(locatorRejection[0].payload.reason, /For data-testid use by testid/);
malformedTitleCheck.target.by = 'testid';
assert.equal((await planRequirements(consentIntent, { instruction: 'Remove Reset score.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async () => {})).goal, removalPlan.goal);
proposedRemoval = removalPlan;
scopeQuestion = 'The removal target is the "Reset score" button; this is unambiguous, so no business question is needed beyond the host’s consent step.';
assert.equal((await planRequirements(consentIntent, { instruction: 'Remove Reset score.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async () => {})).goal, removalPlan.goal);
scopeQuestion = 'How should the removal of the Reset score button proceed / please confirm the removal after reviewing its effects?';
const confirmedHostPlan = await planRequirements(consentIntent, { instruction: 'Remove the Reset score button. Explain the effects and ask for confirmation.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async () => {});
assert.equal(confirmedHostPlan.goal, removalPlan.goal);
assert.match(confirmedHostPlan.plannedRemoval, /修改后的预览中将不可用/);
scopeQuestion = 'How should the removal of Reset score or Reset history proceed / please confirm the removal after reviewing its effects?';
const unresolvedRemovalTarget = await planRequirements(consentIntent, { instruction: 'Remove the reset feature and ask me to confirm.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async () => {});
assert.equal(unresolvedRemovalTarget.question, scopeQuestion);
assert.equal(unresolvedRemovalTarget.plannedRemoval, undefined);
scopeQuestion = '';
proposedRemoval = { ...removalPlan, question: 'No further clarification is needed.' };
await assert.rejects(planRequirements(consentIntent, { instruction: 'Remove Reset score.', mustConfirm: true,
  project: { selectedVersionId: 'saved' } }, undefined, false, {}, async () => {}), /valid test plan/);
proposedRemoval = removalPlan;
const buttonControl = (name) => ({ name, role: 'button' });
const removalChoice = { instruction: 'Remove a reset control but first ask me to choose.', mustConfirm: true,
  project: { selectedVersionId: 'saved' }, knownRemovalControls: ['Reset round', 'Reset match'].map(buttonControl), completeRemovalInventory: true };
for (const wording of ['Can you confirm whether you mean Reset round or Reset match?', 'Please confirm: Reset round or Reset match?',
  'Please confirm the control to remove: Reset round / Reset match?', 'Please confirm the control to remove: Reset round/Reset match?',
  'Which one: the round button or the match button?']) {
  scopeQuestion = wording;
  const asked = await planRequirements(consentIntent, removalChoice, undefined, false, {}, async () => {});
  assert.ok(asked.question.endsWith(wording));
}
scopeQuestion = 'Please confirm removal of Reset round, yes or no?';
const unselected = await planRequirements(consentIntent, removalChoice, undefined, false, {}, async () => {});
assert.match(unselected.question, /请先选定要移除/);
assert.doesNotMatch(unselected.question, /reset round/i);
const choicePrefix = '请先选定要移除的功能或控件。';
const continuation = (answer, prefix = choicePrefix) => ({ ...removalChoice, originalInstruction: removalChoice.instruction, instruction: JSON.stringify({
  original: removalChoice.instruction, clarificationAnswers: [{ question_id: 'question-1', question: `${prefix}Which one: the round button or the match button?`, answer }],
}) });
removalTargetAnswer = "I haven't decided yet";
assert.match((await planRequirements(consentIntent, continuation(removalTargetAnswer), undefined, false, {}, async () => {})).question,
  /请先选定要移除/);
removalTargetAnswer = 'The round button';
scopeQuestion = '';
proposedRemoval = { ...removalPlan, goal: 'Remove Reset round, keep Add point', cases: removalPlan.cases.map((test) => ({ ...test, steps: [
  { action: 'hidden', target: { by: 'role', role: 'button', name: 'Reset round' }, value: '' }, ...test.steps,
] })) };
proposedRemoval.removalImpact = 'Reset round disappears, so the current round score can no longer be cleared with that control. Existing score state and saved versions are unchanged.';
for (const prefix of ['', choicePrefix]) {
  const selected = await planRequirements(consentIntent, continuation(removalTargetAnswer, prefix), undefined, false, {}, async () => {});
  assert.equal(selected.goal, proposedRemoval.goal);
  assert.match(selected.plannedRemoval, /Reset round/);
  assert.doesNotMatch(selected.plannedRemoval, /Reset score/);
  assert.match(selected.plannedRemoval, /无法继续通过它操作/);
  assert.match(changeApprovalQuestion(removalChoice.instruction, selected.plannedRemoval), /不会迁移到修改后的版本/);
}
const correctRemoval = proposedRemoval;
removalTargetAnswer = 'Reset round';
proposedRemoval = structuredClone(correctRemoval);
proposedRemoval.cases[0].steps.find(({ action }) => action === 'hidden').target.name = 'Reset round history';
await assert.rejects(planRequirements(consentIntent, continuation(removalTargetAnswer), undefined, false, {}, async () => {}), /valid test plan/);
removalTargetAnswer = 'The round button';
const ambiguous = { ...continuation(removalTargetAnswer), knownRemovalControls: ['Reset round', 'Reset round history'].map(buttonControl) };
assert.match((await planRequirements(consentIntent, ambiguous, undefined, false, {}, async () => {})).question, /完整控件名称/);
removalTargetAnswer = 'Reset round';
proposedRemoval = { ...correctRemoval, removalImpact: 'Reset round disappears. The effect on existing scores is unknown.' };
assert.match((await planRequirements(consentIntent, continuation(removalTargetAnswer), undefined, false, {}, async () => {})).plannedRemoval, /移除「Reset round」/);
proposedRemoval = correctRemoval;
const sourceAnswer = { ...continuation(removalTargetAnswer), knownRemovalControls: [buttonControl('Reset match')], completeRemovalInventory: false,
  async inspectRemovalControl(name) { assert.equal(name, 'Reset round'); return { matches: 1, control: buttonControl(name) }; } };
assert.equal((await planRequirements(consentIntent, sourceAnswer, undefined, false, {}, async () => {})).goal, correctRemoval.goal);
const ordinaryQuestion = { ...sourceAnswer, originalInstruction: 'Remove one reset control.', instruction: JSON.stringify({
  original: 'Remove one reset control.', clarificationAnswers: [{ question: 'Which reset control should be removed?', answer: removalTargetAnswer }],
}) };
assert.match((await planRequirements(consentIntent, ordinaryQuestion, undefined, false, {}, async () => {})).plannedRemoval, /移除「Reset round」/);
const indirectQuestion = { ...ordinaryQuestion, mustConfirm: false, originalInstruction: 'I want one of the reset controls gone.',
  instruction: JSON.stringify({ original: 'I want one of the reset controls gone.',
    clarificationAnswers: [{ question: 'Which reset control should be removed?', answer: removalTargetAnswer }] }) };
assert.match((await planRequirements(consentIntent, indirectQuestion, undefined, false, {}, async () => {})).plannedRemoval, /移除「Reset round」/);
proposedRemoval = structuredClone(correctRemoval);
proposedRemoval.cases[0].steps.find(({ action }) => action === 'hidden').target.name = 'Reset match';
await assert.rejects(planRequirements(consentIntent, ordinaryQuestion, undefined, false, {}, async () => {}), /valid test plan/);
await assert.rejects(planRequirements(consentIntent, indirectQuestion, undefined, false, {}, async () => {}), /valid test plan/);
proposedRemoval = correctRemoval;
const hiddenSource = { ...sourceAnswer, async inspectRemovalControl() { return { matches: 0 }; } };
const navigationQuestion = (await planRequirements(consentIntent, hiddenSource, undefined, false, {}, async () => {})).question;
assert.match(navigationQuestion, /请提供该控件的打开路径/);
const navigationAnswer = 'Click Settings first.';
const resumedNavigation = JSON.parse(sourceAnswer.instruction);
resumedNavigation.clarificationAnswers.push({ question_id: 'question-2', question: navigationQuestion, answer: navigationAnswer });
removalNavigation = [{ name: 'Settings', quote: navigationAnswer }, { name: 'Unrequested', quote: 'Open Unrequested.' }];
const afterNavigation = { ...sourceAnswer, instruction: JSON.stringify(resumedNavigation), async inspectRemovalControl(name, path) {
  assert.equal(name, 'Reset round');
  assert.deepEqual(path, ['Settings']);
  return { matches: 1, control: buttonControl(name), navigation: [{ role: 'radio', name: 'Settings' }] };
} };
await assert.rejects(planRequirements(consentIntent, afterNavigation, undefined, false, {}, async () => {}), /valid test plan/);
proposedRemoval = structuredClone(correctRemoval);
proposedRemoval.cases[0].steps.unshift({ action: 'click', target: { by: 'role', role: 'radio', name: 'Settings' }, value: '' });
const hiddenTarget = proposedRemoval.cases[0].steps.find(({ action }) => action === 'hidden').target;
hiddenTarget.role = 'textbox';
await assert.rejects(planRequirements(consentIntent, afterNavigation, undefined, false, {}, async () => {}), /valid test plan/);
hiddenTarget.role = 'button';
hiddenTarget.name = 'reset round';
await assert.rejects(planRequirements(consentIntent, afterNavigation, undefined, false, {}, async () => {}), /valid test plan/);
hiddenTarget.name = 'Reset round';
assert.equal((await planRequirements(consentIntent, afterNavigation, undefined, false, {}, async () => {})).goal, correctRemoval.goal);
proposedRemoval = structuredClone(proposedRemoval);
proposedRemoval.cases[0].steps.splice(1, 0, { action: 'download', target: { by: 'role', role: 'button', name: 'Export' }, value: 'export.pptx' });
await assert.rejects(planRequirements(consentIntent, afterNavigation, undefined, false, {}, async () => {}), /valid test plan/);
removalNavigation = [];
proposedRemoval = { ...correctRemoval, removalImpact: 'The button “Reset round” is deleted.' };
assert.match((await planRequirements(consentIntent, continuation(removalTargetAnswer), undefined, false, {}, async () => {})).plannedRemoval,
  /移除「Reset round」/);
proposedRemoval = { ...correctRemoval, removalImpact: 'The Reset round button is removed. Your current score will be copied to the modified version.' };
const safeImpact = (await planRequirements(consentIntent, continuation(removalTargetAnswer), undefined, false, {}, async () => {})).plannedRemoval;
assert.doesNotMatch(safeImpact, /score will be copied/);
assert.match(changeApprovalQuestion(removalChoice.instruction, safeImpact), /不会迁移到修改后的版本/);
removalTargetAnswer = 'Reset score';
proposedRemoval = removalPlan;
assert.match((await planRequirements(consentIntent, continuation(removalTargetAnswer), undefined, false, {}, async () => {})).question, /完整控件名称/);

const forward = 'Checking any item must leave every other list’s count unchanged';
const reverse = 'In every list, unchecking an item must restore its previous count.';
const packingSort = 'for Packing only, keep checked items at the top.';
const listTitle = ['Packing', 'Shopping', 'Travel'];
const locator = (name) => ({ by: 'testid', role: '', name });
const readCount = (name, value) => ({ action: 'text', target: locator(`${name}-remaining`), value: String(value) });
const fixtures = { ...checklistPlan, goal: 'Generate independent lists with counters', cases: listTitle.map((name, i) => {
  const peer = listTitle[i === 0 ? 1 : 0];
  const peerCount = i < 2 ? [readCount(peer, 2)] : [];
  const toggle = { action: 'click', target: locator(`${name}-item`), value: '' };
  return { title: name, steps: [readCount(name, 2), ...peerCount, toggle, readCount(name, 1), ...peerCount,
    toggle, readCount(name, 2), ...peerCount] };
}) };
const sideConstraint = { async run(agent) {
  const [tool] = agent.tools;
  const peers = listTitle.slice(0, 2);
  const data = tool.name === 'submit_request_scope' ? { required: true, requirement: 'Independent list counts', removesFeature: false,
    question: '', countRestoreTargets: [], countIsolation: { names: peers, quote: forward, selectedQuote: '' } }
    : tool.name === 'record_independent_count_peers' ? {
      names: peers, allowedSharedCounts: [{ source: 'Shopping', name: 'Packing', during: 'checking', quote: `${forward}, and ${packingSort}` }],
      undoAllQuote: reverse, undoSubsetQuote: '',
    } : fixtures;
  await invoke(tool, data);
} };
const independentRejection = [];
await assert.rejects(planRequirements(sideConstraint, { instruction: `Build Packing, Shopping and Travel. ${forward}, and ${packingSort} ${reverse}` },
  undefined, false, {}, async (event, payload) => independentRejection.push({ event, ...payload })), /valid test plan/);
assert.match(independentRejection[0].reason, /each other list count stays unchanged/);

const explicitCoupling = 'Travel count may also change when Packing is checked.';
const selectiveForward = 'Packing and Shopping counts must keep each other unchanged.';
const directionalFixtures = { ...fixtures, cases: listTitle.map((active) => {
  const others = listTitle.filter((name) => name !== active);
  const target = locator(`${active}-item`);
  const toggle = { action: 'click', target, value: '' };
  const observe = (phase) => [readCount(active, phase === 1 ? 1 : 2), { action: 'checked', target, value: phase === 1 ? 'checked' : 'unchecked' },
    ...others.map((name) => readCount(name, active === 'Packing' && name === 'Travel' && phase > 0 ? 1 : 2))];
  return { title: active, steps: [...observe(0), toggle, ...observe(1), toggle, ...observe(2)] };
}) };
let directionPlan = fixtures;
let authorizes = { source: 'Packing', name: 'Travel', during: 'checking', quote: explicitCoupling };
let qualifierAssessment = 'numeric_condition';
let qualifierReads = 0;
let selectedEvidence = '';
const actualSubset = { async run(agent) {
  const [tool] = agent.tools;
  if (tool.name === 'record_count_qualifier') {
    qualifierReads += 1;
    await invoke(tool, { assessment: qualifierAssessment });
    return;
  }
  const names = listTitle.slice(0, 2);
  const data = tool.name === 'submit_request_scope' ? { required: true, requirement: 'Only two counts are isolated', removesFeature: false,
    question: '', countRestoreTargets: [], countIsolation: { names, quote: selectiveForward, selectedQuote: selectedEvidence } }
    : tool.name === 'record_independent_count_peers' ? {
      names, allowedSharedCounts: [authorizes], undoAllQuote: '', undoSubsetQuote: '',
    } : directionPlan;
  await invoke(tool, data);
} };
const directedRequest = { instruction: `Build Packing, Shopping and Travel. ${selectiveForward} ${explicitCoupling} Checking Shopping must leave Travel unchanged.` };
await assert.rejects(planRequirements(actualSubset, directedRequest, undefined, false, {}, async () => {}), /valid test plan/);
directionPlan = directionalFixtures;
const scopedPlan = await planRequirements(actualSubset, directedRequest,
  undefined, false, {}, async () => {});
assert.equal(scopedPlan.goal, fixtures.goal);
authorizes = { source: 'Travel', name: 'Packing', during: 'checking', quote: explicitCoupling };
assert.equal((await planRequirements(actualSubset, directedRequest, undefined, false, {}, async () => {})).goal, directionPlan.goal);
directionPlan = structuredClone(directionalFixtures);
for (const { title, steps } of directionPlan.cases) {
  const changed = steps.findIndex(({ action }) => action === 'click');
  for (const step of steps.slice(changed + 1)) {
    if (title === 'Travel' && step.target.name === 'Packing-remaining') step.value = '1';
    if (title === 'Packing' && step.target.name === 'Travel-remaining') step.value = '2';
  }
}
await assert.rejects(planRequirements(actualSubset, directedRequest, undefined, false, {}, async () => {}), /valid test plan/);
const combinedQuotes = 'Travel count may change when Shopping is checked. When Packing is checked, Travel must stay unchanged.';
authorizes = { source: 'Packing', name: 'Travel', during: 'checking', quote: combinedQuotes };
directionPlan = directionalFixtures;
const grouped = { instruction: `Build all three lists. ${selectiveForward} ${combinedQuotes}` };
await assert.rejects(planRequirements(actualSubset, grouped, undefined, false, {}, async () => {}), /valid test plan/);
directionPlan = structuredClone(directionalFixtures);
for (const { title, steps } of directionPlan.cases) {
  const changed = steps.findIndex(({ action }) => action === 'click');
  for (const step of steps.slice(changed + 1)) if (step.target.name === 'Travel-remaining') {
    if (title === 'Packing') step.value = '2';
    if (title === 'Shopping') step.value = '1';
  }
}
assert.equal((await planRequirements(actualSubset, grouped, undefined, false, {}, async () => {})).goal, directionalFixtures.goal);
directionPlan = directionalFixtures;
const mandatory = 'Travel count must change when Packing is checked.';
authorizes = { source: 'Packing', name: 'Travel', during: 'checking', quote: mandatory };
const requiredEffect = { instruction: `Build all three lists. ${selectiveForward} ${mandatory}` };
assert.equal((await planRequirements(actualSubset, requiredEffect, undefined, false, {}, async () => {})).goal, directionalFixtures.goal);
directionPlan = structuredClone(directionalFixtures);
for (const step of directionPlan.cases[0].steps) if (step.target.name === 'Travel-remaining') step.value = '2';
await assert.rejects(planRequirements(actualSubset, requiredEffect, undefined, false, {}, async () => {}), /valid test plan/);
const fixedOnly = 'Travel count must change only when Packing is checked.';
authorizes = { source: 'Packing', name: 'Travel', during: 'checking', quote: fixedOnly };
directionPlan = directionalFixtures;
assert.equal((await planRequirements(actualSubset, { instruction: `Build all three lists. ${selectiveForward} ${fixedOnly}` },
  undefined, false, {}, async () => {})).goal, directionalFixtures.goal);
for (const condition of ['only if linked mode is on', 'if linked mode is on']) {
  const conditional = `Travel count must change when Packing is checked ${condition}.`;
  for (const quote of [conditional, 'Travel count must change when Packing is checked']) {
    authorizes = { source: 'Packing', name: 'Travel', during: 'checking', quote };
    const limited = await planRequirements(actualSubset, { instruction: `Build all three lists. ${selectiveForward} ${conditional}` },
      undefined, false, {}, async () => {});
    assert.equal(limited.status, 'verification_limit');
    assert.match(limited.reason, /带模式或其他条件/);
  }
}
const partlyConditional = 'Travel count may change when Shopping is checked. In linked mode only, checking Packing also changes Travel.';
authorizes = { source: 'Shopping', name: 'Travel', during: 'checking', quote: partlyConditional };
assert.equal((await planRequirements(actualSubset, { instruction: `Build all three lists. ${selectiveForward} ${partlyConditional}` },
  undefined, false, {}, async () => {})).status, 'verification_limit');
authorizes = { source: 'Shopping', name: 'Travel', during: 'checking', quote: 'Absent shared effect.' };
directionPlan = { ...fixtures, cases: fixtures.cases.slice(0, 2) };
for (const displayOnly of ['In compact mode, Packing and Shopping each display the date of the last count change.',
  'In compact mode, display the date of the last count updates for Packing and Shopping.',
  'In compact mode, display the date of the last count updates when space permits.',
  'For Packing and Shopping, Packing count changes should be timestamped.',
  'Checking Packing updates Shopping’s timestamp only.',
  'Checking Packing updates Shopping’s remaining count color to blue.',
  'Checking Packing updates Shopping’s count to blue.',
  'Checking Packing updates Shopping’s remaining count to 2 decimal places.',
  'Checking Packing updates Shopping’s remaining count to 2.5 rem in compact mode.',
  'Checking Packing updates Shopping’s remaining count with a trailing zero for display.',
  'Checking Packing updates Shopping’s remaining count as a rate for display.',
  'With a compact layout, Shopping’s remaining count should update to 2 decimal places after checking Packing.',
  'When necessary, checking Packing updates the date shown for Shopping.',
  'In compact mode, Packing and Shopping display the date of the last count updates when space permits.']) {
  const displayInput = { instruction: `Build two checklists. ${selectiveForward} ${displayOnly}` };
  assert.equal((await planRequirements(actualSubset, displayInput, undefined, false, {}, async () => {})).goal, directionPlan.goal);
}
const conditionalCount = 'In linked mode, checking Packing changes Shopping’s remaining count.';
assert.equal((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${conditionalCount}` },
  undefined, false, {}, async () => {})).status, 'verification_limit');
const numericPeerChange = 'Checking Packing updates Shopping’s remaining count to 2 only if linked mode is enabled.';
assert.equal((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${numericPeerChange}` },
  undefined, false, {}, async () => {})).status, 'verification_limit');
const timestampOnly = 'Checking Packing updates Shopping’s timestamp only.';
authorizes = { source: 'Packing', name: 'Shopping', during: 'checking', quote: timestampOnly, conditionQuote: 'timestamp only' };
const readsBeforeTimestamp = qualifierReads;
assert.equal((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${timestampOnly}` },
  undefined, false, {}, async () => {})).goal, directionPlan.goal);
assert.equal(qualifierReads, readsBeforeTimestamp);
const directShoppingEffect = 'Shopping count can change when Packing is checked.';
for (const gate of ['This applies only if linked mode is enabled.', 'That exception applies only when linked mode is enabled.',
  'That exception applies only when the compact display is enabled.',
  'Display mode permits that exception only when compact view is enabled.',
  'The exception is limited to linked mode.']) {
  authorizes = { source: 'Packing', name: 'Shopping', during: 'checking', quote: directShoppingEffect, conditionQuote: gate };
  assert.equal((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${directShoppingEffect} ${gate}` },
    undefined, false, {}, async () => {})).status, 'verification_limit');
}
authorizes = { source: 'Packing', name: 'Shopping', during: 'checking', quote: directShoppingEffect };
assert.equal((await planRequirements(actualSubset,
  { instruction: `Build two checklists. ${selectiveForward} ${directShoppingEffect} Display mode permits that exception only when compact view is enabled.` },
  undefined, false, {}, async () => {})).status, 'verification_limit');
authorizes = { source: 'Packing', name: 'Shopping', during: 'checking', quote: directShoppingEffect, conditionQuote: 'only when compact mode is on' };
qualifierAssessment = 'separate_requirement';
directionPlan = { ...directionalFixtures, cases: directionalFixtures.cases.slice(0, 2).map((item) => ({
  ...item, steps: item.steps.filter(({ target }) => target.name !== 'Travel-remaining'),
})) };
assert.equal((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${directShoppingEffect} Show the timestamp only when compact mode is on.` },
  undefined, false, {}, async () => {})).goal, directionPlan.goal);
qualifierAssessment = 'unclear';
assert.match((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${directShoppingEffect} Consider it only when compact mode is on.` },
  undefined, false, {}, async () => {})).question, /只控制显示/);
const incompletePeers = { async run(agent) {
  if (agent.tools[0].name === 'record_independent_count_peers') throw new RunFailure('model_incomplete', 'Fixture transport stopped');
  await actualSubset.run(agent);
} };
await assert.rejects(planRequirements(incompletePeers, directedRequest, undefined, false, {}, async () => {}),
  /模型暂未完成清单独立性核对/);
authorizes = { source: 'Packing', name: 'Shopping', during: 'checking', quote: 'No separate effect.' };
directionPlan = { ...directionalFixtures, cases: directionalFixtures.cases.slice(0, 2).map((item) => {
  const peer = item.title === 'Packing' ? 'Shopping' : 'Packing';
  return { ...item, steps: item.steps.filter(({ target }) => target.name !== 'Travel-remaining').flatMap((step) =>
    step.target.name === `${peer}-remaining` ? [step, { action: 'checked', target: locator(`${peer}-item`), value: 'unchecked' }] : [step]) };
}) };
selectedEvidence = 'Keep the checked items in the other list checked.';
await assert.rejects(planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${selectedEvidence}` },
  undefined, false, {}, async () => {}), /valid test plan/);
selectedEvidence = 'In the other list, keep checked items checked and unchecked items unchecked.';
await assert.rejects(planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${selectedEvidence}` },
  undefined, false, {}, async () => {}), /valid test plan/);
for (const state of ['Keep the unchecked items in the other list unchecked.', 'Keep the other checkboxes in their original state.']) {
  selectedEvidence = state;
  assert.equal((await planRequirements(actualSubset, { instruction: `Build two checklists. ${selectiveForward} ${state}` },
    undefined, false, {}, async () => {})).goal, directionPlan.goal);
}
selectedEvidence = '';
authorizes = { source: 'Shopping', name: 'Travel', during: 'checking', quote: 'Travel count may change when Shopping is checked.' };
assert.equal((await planRequirements(actualSubset, { instruction: `Build all three lists. ${selectiveForward} ${partlyConditional}` },
  undefined, false, {}, async () => {})).status, 'verification_limit');
console.log('PASS explicit clarification reaches its own state even if initially classified as inspection');

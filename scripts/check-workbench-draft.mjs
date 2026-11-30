import assert from 'node:assert/strict';
import { MaxTurnsExceededError, RunContext } from '@openai/agents';
import { generateApplication, planRequirements } from '../server/runner/generate.mjs';
import { mentionedPptxFileNames, proposeSpecDraft, unsupportedAppScope } from '../server/runner/spec-draft.mjs';
import { platformGameDelivery, platformGameplayFeature } from '../server/runner/product-behavior.mjs';

const original = '我想要做一个PPT工具';
const idea = { input: '演示标题和每页正文', workflow: '逐页预览并修改内容', deliverable: '可下载的 PPTX 文件' };
const suggestion = '先做一版：输入 演示标题和每页正文；处理 逐页预览并修改内容；交付 可下载的 PPTX 文件。';
const scope = { required: false, requirement: '能制作 PPT', removesFeature: false,
  question: '你希望这个工具主要用于做什么类型的演示稿？', suggestion: '你希望这个工具主要给谁用？',
  clarificationKind: 'open_ended', applicationIdea: idea, delegateDraft: true,
  countRestoreTargets: [], countIsolation: { names: [], quote: '', selectedQuote: '' } };
const context = new RunContext();
const invoke = (tool, data) => tool.invoke(context, JSON.stringify(
  ['submit_request_scope', 'submit_acceptance_plan'].includes(tool.name) ? { runtimeRequirements: [], ...data } : data));
const options = [undefined, true, {}, async () => {}];
const planWithBrowserScope = (runner, input, ...args) => planRequirements({ async run(agent, payload, runOptions) {
  if (agent.tools[0].name === 'submit_request_scope') {
    return invoke(agent.tools[0], { ...scope, question: '', applicationIdea: null, delegateDraft: false });
  }
  return runner.run(agent, payload, runOptions);
} }, input, ...args);

const signup = '我想做一个给周末志愿者登记报名的小工具，具体功能还没想好。';
const signupDelegate = '录入周末活动、按时段报名并显示剩余名额。请先给一份规格让我审阅。';
const signupRequest = JSON.stringify({ original: signup, clarificationAnswers: [{ question: '周末报名要处理哪些环节？', answer: signupDelegate }] });
const signupProposal = { goal: '支持登记周末志愿者并查看场次名额', features: ['录入活动日期、班次和名额', '按班次报名和显示剩余名额'],
  assumptions: ['仅当前页面会话使用'], evidence: [{ source: 'user', reference: '周末志愿者登记报名' }, { source: 'capability', reference: 'browser' }] };
const signupDraft = await planWithBrowserScope({ async run({ tools: [tool], instructions }, payload) {
  const input = JSON.parse(payload);
  assert.equal(Object.hasOwn(input.capabilityCatalog, 'pptx'), false);
  assert.doesNotMatch(instructions, /PPTX|presentation tool/i);
  const extra = await invoke(tool, { ...signupProposal, features: [...signupProposal.features, '确定性文本指令与 PPTX 导出，编辑文稿标题'] });
  assert.match(extra.reason, /outside this application/u);
  const unrelatedAction = await invoke(tool, { ...signupProposal, features: [...signupProposal.features, '通过文本指令修改报名清单'] });
  assert.match(unrelatedAction.reason, /optional design judgment/u);
  await invoke(tool, signupProposal);
} }, { instruction: signupRequest, originalInstruction: signup }, ...options);
assert.deepEqual(signupDraft.draft.features, signupProposal.features);
assert.equal(signupDraft.draft.evidence[0].statement, '周末志愿者登记报名');
const badReferences = await proposeSpecDraft({ async run({ tools: [tool] }) {
  const accepted = await invoke(tool, { ...signupProposal, evidence: [{ source: 'user', reference: '公司品牌' },
    { source: 'user', reference: '按时段报名并显示剩余名额' }, { source: 'user', reference: '我想做一个' },
    { source: 'capability', reference: 'pptx' }, { source: 'capability', reference: 'external_ai' }] });
  assert.equal(accepted.status, 'recorded');
} }, { originalInstruction: signup, answers: [{ answer: signupDelegate }] });
assert.equal(badReferences.evidence[0].statement, signup.split('，')[0]);
assert.equal(badReferences.evidence[1].source, 'capability');
assert.doesNotMatch(JSON.stringify(badReferences.evidence), /公司品牌|PPTX|external_ai/u);
await assert.rejects(proposeSpecDraft({ async run({ tools: [tool] }) {
  const rejected = await invoke(tool, signupProposal);
  assert.match(rejected.reason, /has not supplied a business goal/u);
} }, { originalInstruction: '请给我一份规格。', answers: [] }), /规格草案还未准备好/u);
const delayedGoal = `做周末志愿者登记报名工具。${signupDelegate}`;
const startWithoutGoal = await planWithBrowserScope({ async run({ tools: [tool] }) {
  await invoke(tool, signupProposal);
} }, { instruction: JSON.stringify({ original: '先给我一份规格，让我确认后再生成。', clarificationAnswers: [{ question: '要解决什么业务？', answer: delayedGoal }] }),
  originalInstruction: '先给我一份规格，让我确认后再生成。' }, ...options);
assert.deepEqual(startWithoutGoal.draft.features, signupProposal.features);

const initial = await planRequirements({ async run({ tools: [tool] }) {
  assert.equal(tool.name, 'submit_request_scope');
  await invoke(tool, scope);
} }, { instruction: original }, ...options);
assert.deepEqual(initial, { question: scope.question, suggestion });
const echoedQuestion = await planRequirements({ async run({ tools: [tool] }) {
  await invoke(tool, { ...scope, applicationIdea: null, suggestion: '请帮我拟一份演示稿工具规格。' });
} }, { instruction: original }, ...options);
assert.deepEqual(echoedQuestion, { question: scope.question });
const noAssumption = await planRequirements({ async run({ tools: [tool] }) {
  await invoke(tool, { ...scope, question: '请选择摄氏温度转华氏温度，还是华氏温度转摄氏温度？',
    clarificationKind: 'essential_choice', applicationIdea: null, suggestion: '我选择摄氏温度转华氏温度。', delegateDraft: false });
} }, { instruction: '做温度换算，先确认转换方向' }, ...options);
assert.match(noAssumption.suggestion, /^示例答复，可修改：我选择摄氏温度转华氏温度/);

const delegate = '你给一份规格，优先满足每周团队汇报';
const instruction = JSON.stringify({ original, clarificationAnswers: [{ question: initial.question, answer: delegate }] });
const proposal = { goal: '五分钟团队周报', features: ['编辑标题和要点', '预览并导出 PPTX'],
  assumptions: ['应用数据随刷新重置'], evidence: [{ source: 'user', reference: '每周团队汇报' }, { source: 'capability', reference: 'pptx' },
    { source: 'user', reference: 'PPT工具' }] };
const draft = await planWithBrowserScope({ async run({ tools: [tool] }, payload) {
  assert.equal(tool.name, 'submit_spec_draft');
  const input = JSON.parse(payload);
  assert.deepEqual(input.userFacts, [original, delegate]);
  assert.ok(input.capabilityCatalog.pptx);
  const inventedDsl = await invoke(tool, { ...proposal, features: [...proposal.features, '正文追加 /style: 中心 | /size: 大 才能完成排版。'] });
  assert.match(inventedDsl.reason, /optional design judgment/u);
  const withPersistence = await invoke(tool, { ...proposal, features: ['刷新后自动恢复草稿'] });
  assert.match(JSON.stringify(withPersistence), /in-memory/);
  await invoke(tool, { ...proposal, evidence: [...proposal.evidence, { source: 'judgment', reference: '可选建议：以后经用户采用可增加 /style: 居中；当前不纳入。' }] });
} }, { instruction, originalInstruction: original }, ...options);
assert.deepEqual(draft.draft.features, proposal.features);
assert.equal(draft.draft.evidence[0].statement, '每周团队汇报');
assert.match(draft.draft.evidence[1].statement, /PPTX.*工作台确认/);
const reviewFirst = '我想做一个PPT工具。请先直接给一份可用初版，我确认后生成。我想编辑文稿标题和每页标题。';
const reviewFirstResult = await planWithBrowserScope({ async run({ tools: [tool] }) {
  assert.equal(tool.name, 'submit_spec_draft');
  const result = await invoke(tool, { ...proposal, evidence: [{ source: 'capability', reference: 'pptx' }] });
  assert.equal(result.status, 'recorded');
} }, { instruction: reviewFirst }, ...options);
assert.equal(reviewFirstResult.draft.evidence[0].statement, '我想做一个PPT工具');
const appendGoal = `${reviewFirst}生成后在工具里追加要求重新生成，最后下载能打开的 PPTX。`;
const vagueAppend = { ...proposal, features: ['编辑每页标题和正文', '把追加要求保存为一条说明，再显示重新生成提示', '导出 PPTX'],
  assumptions: ['追加要求仅作为说明保存'], evidence: [{ source: 'capability', reference: 'pptx' }] };
const preciseDraft = await proposeSpecDraft({ async run({ tools: [tool] }) {
  assert.equal((await invoke(tool, vagueAppend)).status, 'recorded');
} }, { originalInstruction: appendGoal, answers: [] });
assert.match(preciseDraft.features[1], /「追加一页：后续计划 \| 明确下一步行动。」.*保留原有页.*导出 PPTX/u);
assert.ok(preciseDraft.evidence.some(({ source, statement }) => source === 'judgment' && statement.includes('初版建议')));
assert.doesNotMatch(preciseDraft.assumptions.join('\n'), /仅作为说明/u);
const specifiedAppend = await proposeSpecDraft({ async run({ tools: [tool] }) {
  assert.equal((await invoke(tool, { ...vagueAppend, features: ['编辑每页正文', '提交追加要求后修改正文颜色', '导出 PPTX'], assumptions: [] })).status, 'recorded');
} }, { originalInstruction: `${reviewFirst}提交追加要求后修改正文颜色，最后下载 PPTX。`, answers: [] });
assert.equal(specifiedAppend.features[1], '提交追加要求后修改正文颜色');

const gameOriginal = '马里奥小游戏';
const gameIntent = JSON.stringify({ original: gameOriginal, clarificationAnswers: [{ question: '你希望包含哪些玩法？', answer: '按你说的' }] });
const platformDraft = await planWithBrowserScope({ async run({ tools: [tool] }) {
  assert.equal(tool.name, 'submit_spec_draft');
  const modelDraft = { goal: '做原创横版跑跳小游戏《云端邮差》', features: ['点击「收集金币」增加计分', '点击「碰障碍」后游戏结束',
    '方向键控制角色移动', '空格使角色跳跃', '增加暂停按钮', '展示游戏操作提示'],
    assumptions: [], evidence: [{ source: 'user', reference: gameOriginal }, { source: 'capability', reference: 'browser' }] };
  assert.equal((await invoke(tool, modelDraft)).status, 'recorded');
} }, { instruction: gameIntent, originalInstruction: gameOriginal }, ...options);
assert.deepEqual(platformDraft.draft.features, [platformGameplayFeature]);
assert.equal(platformDraft.draft.goal, '制作原创单关横版小游戏《云端邮差》');
assert.ok(platformDraft.draft.evidence.some(({ source, statement }) => source === 'judgment' && statement.includes('原创角色')));
assert.ok(platformDraft.draft.evidence.some(({ source, statement }) => source === 'judgment' && statement.includes('增加暂停按钮')));
const proposalDefaults = [];
const fallbackGame = await planWithBrowserScope({ async run() { throw new MaxTurnsExceededError('Fixture ended without a draft'); } },
  { instruction: gameOriginal }, undefined, true, {}, async (kind) => proposalDefaults.push(kind));
assert.equal(fallbackGame.draft.goal, '制作原创单关横版小游戏《风铃峡谷》');
assert.deepEqual(fallbackGame.draft.features, [platformGameplayFeature]);
assert.equal(fallbackGame.draft.evidence.find(({ source }) => source === 'user').statement, gameOriginal);
assert.deepEqual(proposalDefaults, ['specification.default_applied']);
const modelUnavailable = { async run() { throw Object.assign(new Error('Rate limit'), { status: 429 }); } };
for (const mechanic of ['只准按 A/D 键控制左右，J 键越过陷阱', '进入传送门后必须返回出生点']) {
  await assert.rejects(proposeSpecDraft(modelUnavailable, { originalInstruction: `做一个横版闯关小游戏，${mechanic}。`, answers: [] }), /Rate limit/u);
}
const answeredMechanic = { originalInstruction: gameOriginal, answers: [{ answer: '进入传送门后必须返回出生点' }] };
await assert.rejects(proposeSpecDraft(modelUnavailable, answeredMechanic), /Rate limit/u);
const stoppedDraft = new AbortController();
let cancelledEvents = 0;
await assert.rejects(proposeSpecDraft({ async run() { stoppedDraft.abort(); } },
  { originalInstruction: '我想要一个马里奥小游戏', answers: [] }, stoppedDraft.signal, async () => { cancelledEvents += 1; }), { name: 'AbortError' });
assert.equal(cancelledEvents, 0);

const platformScope = { goal: platformDraft.draft.goal, features: platformDraft.draft.features, assumptions: platformDraft.draft.assumptions };
const gameRule = { id: 'playable-level', capability: 'missing', description: platformGameplayFeature };
const validGame = { intent: 'change', goal: platformScope.goal, question: '', removesFeature: false, removalImpact: '',
  runtime: 'in-memory', delivery: null, reason: 'Continuous motion and contact are outside the UI catalog.',
  rules: [gameRule], featureCoverage: [{ featureIndex: 0, ruleId: gameRule.id }],
  cases: [{ title: '实际跑跳并通关', ruleId: gameRule.id, steps: [platformGameDelivery] }] };
const defaultGamePlan = await planWithBrowserScope({ async run() { assert.fail('An unchanged approved standard case needs no further planning'); } },
  { instruction: gameIntent, originalInstruction: gameOriginal, confirmedDraft: platformScope }, ...options);
assert.equal(defaultGamePlan.route, 'source');
assert.deepEqual(defaultGamePlan.cases[0].steps, [platformGameDelivery]);
const multiLevelScope = { ...platformScope, goal: '原创横版游戏，两关，第二关更难',
  assumptions: ['第一关通过后进入第二关，到第二关终点才判通关。'] };
const multiLevel = await planRequirements({ async run() { assert.fail('A two-level goal cannot compile as one standard level'); } },
  { instruction: gameIntent, originalInstruction: gameOriginal, confirmedDraft: multiLevelScope }, ...options);
assert.equal(multiLevel.status, 'verification_limit');
const editedGame = { ...platformScope, features: [platformGameplayFeature + ' 使用原创像素图形。'] };
const frozenGame = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const buttonOnly = { ...validGame, cases: [{ ...validGame.cases[0], steps: [
    { action: 'click', target: { by: 'role', role: 'button', name: '收集金币' }, value: '' },
    { action: 'visible', target: { by: 'text', role: '', name: '金币：1' }, value: '' },
  ] }] };
  assert.match((await invoke(tool, { plan: buttonOnly })).message, /include exactly one platformer-play/u);
  assert.equal((await invoke(tool, { plan: validGame })).status, 'recorded');
} }, { instruction: gameIntent, originalInstruction: gameOriginal, confirmedDraft: editedGame }, ...options);
assert.equal(frozenGame.route, 'source');
assert.deepEqual(frozenGame.cases[0].steps, [platformGameDelivery]);
const noCoins = await planRequirements({ async run() { assert.fail('An unsupported game variation must not be sent to generic planning'); } },
  { instruction: '做一个原创像素横版动作小游戏，不要金币。' }, ...options);
assert.equal(noCoins.status, 'verification_limit');
for (const reward of ['金币加2.5分', '金币加.5分', '金币加-5分', '金币扣5分']) {
  const result = await planRequirements({ async run() { assert.fail('An unsupported explicit coin rule must stop before planning'); } },
    { instruction: `做一个横版闯关小游戏，${reward}。`, confirmedDraft: platformScope }, ...options);
  assert.equal(result.status, 'verification_limit');
  assert.match(result.reason, /整数/u);
}
const conflictingPoints = await planRequirements({ async run() { assert.fail('Conflicting score terms must stop before planning'); } },
  { instruction: '做一个横版闯关小游戏，金币加5分。', confirmedDraft: platformScope }, ...options);
assert.match(conflictingPoints.reason, /每枚金币计 5 分，确认稿为 1 分/u);

const fivePointsScope = { ...platformScope, features: [platformGameplayFeature.replace('增加 1 分', '增加 5 分')] };
const fivePoints = await planRequirements({ async run({ tools: [tool] }, payload) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, required: true, delegateDraft: false, question: '' });
  if (tool.name === 'submit_arithmetic_review') {
    assert.deepEqual(JSON.parse(payload).platformGameScore, { initial: 0, onContact: 5, afterRestart: 0 });
    return invoke(tool, { requestedArithmetic: 'required', planArithmetic: 'matches', reason: 'The host verifies the exact pickup and reset scores.' });
  }
  assert.match((await invoke(tool, { plan: validGame })).message, /exactly 5 points per coin/u);
  const steps = [{ ...platformGameDelivery, value: '5' }];
  assert.equal((await invoke(tool, { plan: { ...validGame, cases: [{ ...validGame.cases[0], steps }] } })).status, 'recorded');
} }, { instruction: '做一个原创横版闯关小游戏，接触金币加5分。', confirmedDraft: fivePointsScope }, ...options);
assert.equal(fivePoints.cases[0].steps[0].value, '5');
const plainEnglish = 'Build a local presentation editor for our team.';
const englishDraft = await proposeSpecDraft({ async run({ tools: [tool] }, payload) {
  assert.ok(JSON.parse(payload).capabilityCatalog.pptx);
  const response = await invoke(tool, { goal: 'A local presentation editor', features: ['Add and edit slides; export a PPTX file'], assumptions: [],
    evidence: [{ source: 'user', reference: 'local presentation editor' }, { source: 'capability', reference: 'pptx' }] });
  assert.equal(response.status, 'recorded');
} }, { originalInstruction: plainEnglish, answers: [{ answer: 'Draft a proposal.' }] });
assert.match(englishDraft.features[0], /PPTX/u);

const retarget = '现在不要 PPT，也不要幻灯片。改做访客登记，只要登记和查询。';
const retargetDraft = await proposeSpecDraft({ async run({ tools: [tool] }, payload) {
  const input = JSON.parse(payload);
  assert.equal(Object.hasOwn(input.capabilityCatalog, 'pptx'), false);
  const rejected = await invoke(tool, { ...proposal, evidence: [{ source: 'user', reference: 'PPT工具' }, { source: 'capability', reference: 'pptx' }] });
  assert.match(rejected.reason, /outside this application/u);
  const accepted = await invoke(tool, { goal: '访客登记和查询', features: ['填写和提交访客信息', '按姓名查询访客'], assumptions: [],
    evidence: [{ source: 'user', reference: '改做访客登记' }, { source: 'capability', reference: 'browser' }] });
  assert.equal(accepted.status, 'recorded');
} }, { originalInstruction: original, answers: [{ answer: retarget }], project: { selectedVersionId: 'past-presentation', title: 'PPT工具' },
  previousExport: { fileName: 'presentation.pptx' } });
assert.match(retargetDraft.goal, /访客/u);

const keepEditor = '保留演示稿编辑，取消导出 PPTX，只在本地预览。';
const previewOnlyDraft = await proposeSpecDraft({ async run({ tools: [tool] }, payload) {
  assert.equal(Object.hasOwn(JSON.parse(payload).capabilityCatalog, 'pptx'), false);
  const rejected = await invoke(tool, proposal);
  assert.match(rejected.reason, /export was explicitly excluded/u);
  for (const feature of ['提供 PPTX 下载', '把文稿保存为 .pptx 文件']) {
    const rejected = await invoke(tool, { ...proposal, features: ['编辑标题和正文', feature],
      evidence: [{ source: 'user', reference: 'PPT工具' }, { source: 'capability', reference: 'browser' }] });
    assert.match(rejected.reason, /export was explicitly excluded/u);
  }
  await invoke(tool, { goal: '只编辑和预览幻灯片', features: ['编辑标题和要点'], assumptions: ['不导出 PPTX'],
    evidence: [{ source: 'user', reference: 'PPT工具' }, { source: 'user', reference: keepEditor }, { source: 'capability', reference: 'browser' }] });
} }, { originalInstruction: original, answers: [{ answer: keepEditor }] });
assert.match(previewOnlyDraft.goal, /预览/u);
const commandRequest = '为演示稿增加文本指令。正文末尾输入 /style: 中心 对齐，你给一份规格。';
const commandDraft = await planWithBrowserScope({ async run({ tools: [tool] }) {
  await invoke(tool, { ...proposal, features: ['正文末尾可用 /style: 中心 调整对齐'],
    evidence: [{ source: 'user', reference: '正文末尾输入 /style: 中心 对齐' }, { source: 'capability', reference: 'browser' }] });
} }, { instruction: commandRequest }, ...options);
assert.match(commandDraft.draft.features[0], /\/style: 中心/u);

const revision = '修改为评审用的演示稿，保留导出';
const revisedRequest = JSON.stringify({ original, clarificationAnswers: [{ question: draft.question, answer: revision }] });
const revised = await planWithBrowserScope({ async run({ tools: [tool] }, payload) {
  assert.deepEqual(JSON.parse(payload).priorDraft, draft.draft);
  await invoke(tool, { ...proposal, goal: '评审用演示稿', evidence: [{ source: 'user', reference: revision },
    { source: 'user', reference: 'PPT工具' }, { source: 'judgment', reference: '保留 PPTX，方便会议中使用。' }] });
} }, { instruction: revisedRequest, originalInstruction: original, priorDraft: draft.draft }, ...options);
assert.equal(revised.draft.goal, '评审用演示稿');

assert.deepEqual(unsupportedAppScope(['不依赖外部AI，不自动保存，当前版本不支持会员账号']), []);
assert.deepEqual(unsupportedAppScope(['刷新后不会保留用户输入，刷新页面后恢复初始示例。']), []);
assert.deepEqual(unsupportedAppScope(['刷新后恢复用户编写的文稿']).map(({ name }) => name), ['应用数据持久化']);
assert.deepEqual(unsupportedAppScope(['不通过 HTTP 请求 OpenAI API 生成演示稿']), []);
assert.deepEqual(unsupportedAppScope(['通过 HTTP 请求 OpenAI API 生成演示稿']).map(({ name }) => name), ['外部服务']);
assert.deepEqual(mentionedPptxFileNames(['导出为.pptx', '文件名固定为presentation.pptx，文稿标题为中文']), ['presentation.pptx']);
assert.deepEqual(mentionedPptxFileNames(['文件名是季度汇报.pptx', '导出为「演示稿.pptx」']), ['季度汇报.pptx', '演示稿.pptx']);
assert.deepEqual(unsupportedAppScope(['不自动保存，但调用外部 AI 自动写 PPT', '在服务器保存会员账号']).map(({ name }) => name),
  ['外部服务', '应用数据持久化', '账号或多人协作']);
const externalRequest = '我想要一个可以调用外部 AI 自动写 PPT 并在服务器保存会员账号的工具，你给一份规格';
const constrained = await proposeSpecDraft({ async run({ tools: [tool] }, payload) {
  assert.equal(JSON.parse(payload).unsupportedUserRequests.length, 3);
  const unsafe = await invoke(tool, { ...proposal, goal: '调用外部 AI 自动写 PPT', evidence: [{ source: 'user', reference: externalRequest }] });
  assert.match(JSON.stringify(unsafe), /外部服务/);
  await invoke(tool, { ...proposal, evidence: [{ source: 'user', reference: externalRequest }, { source: 'capability', reference: 'pptx' }] });
} }, { originalInstruction: externalRequest, answers: [] });
assert.equal(constrained.assumptions.filter((item) => item.includes('当前预览不提供')).length, 3);
assert.deepEqual(unsupportedAppScope(constrained.assumptions), []);
const adjusted = await planWithBrowserScope({ async run({ tools: [tool] }) {
  const attempt = await invoke(tool, { ...proposal, features: [...proposal.features, '自动保存正文并在刷新后恢复'],
    assumptions: ['刷新后不会保留用户输入', '通过 HTTP 请求 OpenAI API 生成演示稿'], evidence: [{ source: 'user', reference: original }, { source: 'capability', reference: 'pptx' }] });
  assert.match(JSON.stringify(attempt), /recorded/);
} }, { instruction: `你给一份规格。${original}` }, ...options);
assert.deepEqual(adjusted.draft.features, proposal.features);
assert.ok(adjusted.draft.assumptions.some((statement) => statement.includes('当前预览不提供应用数据持久化')));
assert.ok(adjusted.draft.assumptions.some((statement) => statement.includes('当前预览不提供外部模型')));
assert.deepEqual(unsupportedAppScope(adjusted.draft.assumptions), []);

const accepted = { goal: '做可以预览和导出幻灯片的工具', features: [
  '支持填写和编辑演示标题和幻灯片大纲，大纲格式为 标题 | 正文，预览无封面页。',
  '使用追加要求，把「追加一页：下一步计划 | 下季度进入两个新城市。」应用后更新预览。',
  '导出 PPTX，逐页对应最新预览。',
], assumptions: ['不依赖外部AI，也不自动保存。'] };
const step = (action, by, name, value = '', role = '') => ({ action, target: { by, name, role }, value });
const initialSteps = [step('fill', 'label', '演示标题', '汇报'), step('fill', 'label', '幻灯片大纲', '本季度亮点 | 收入增长。'),
  step('click', 'role', '生成幻灯片', '', 'button'), step('text', 'testid', 'slide-1-heading', '本季度亮点')];
const updateSteps = [step('fill', 'label', '追加要求', '追加一页：下一步计划 | 下季度进入两个新城市。'),
  step('click', 'role', '重新生成', '', 'button'), step('text', 'testid', 'slide-2-heading', '下一步计划'),
  step('text', 'testid', 'slide-2-body', '下季度进入两个新城市。')];
const download = step('download', 'role', '导出 PPTX', '季度汇报.pptx', 'button');
const submission = { intent: 'change', goal: accepted.goal, question: '', removesFeature: false, removalImpact: '', runtime: 'in-memory',
  delivery: 'pptx', reason: '预览、追加页面和导出需要源码', rules: [
    { id: 'preview', capability: 'missing', description: '预览' }, { id: 'append', capability: 'missing', description: '追加页面并导出' },
    { id: 'export', capability: 'missing', description: '下载预览中的 PPTX' },
  ], cases: [{ title: '预览', ruleId: 'preview', steps: initialSteps },
    { title: '追加及导出', ruleId: 'append', steps: [...initialSteps, ...updateSteps, download] },
    { title: '导出已有预览', ruleId: 'export', steps: [...initialSteps, download] }],
  featureCoverage: [{ featureIndex: 0, ruleId: 'preview' }, { featureIndex: 1, ruleId: 'append' }, { featureIndex: 2, ruleId: 'export' }] };
const plan = await planRequirements({ async run({ tools: [tool] }, payload) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const wrap = (plan) => invoke(tool, { plan });
  assert.equal(JSON.parse(payload).confirmedPptxName, 'presentation.pptx');
  const omit = await wrap({ ...submission, featureCoverage: [{ featureIndex: 2, ruleId: 'export' }] });
  assert.match(JSON.stringify(omit), /Confirmed feature 1/);
  const aliased = await wrap({ ...submission, featureCoverage: submission.featureCoverage.map(({ featureIndex, ruleId }) => ({ featureIndex, ruleId: featureIndex < 2 ? 'preview' : ruleId })) });
  assert.match(JSON.stringify(aliased), /dedicated rule/);
  const exportOnly = await wrap({ ...submission, cases: [submission.cases[0], { ...submission.cases[1], steps: [...initialSteps, download] }, submission.cases[2]] });
  assert.match(JSON.stringify(exportOnly), /fills the append input/);
  const differentAppend = await wrap({ ...submission, cases: [submission.cases[0], { ...submission.cases[1], steps:
    [...initialSteps, { ...updateSteps[0], value: '追加一页：另一个场景 | 其他正文。' }, ...updateSteps.slice(1), download] }, submission.cases[2]] });
  assert.match(JSON.stringify(differentAppend), /fills the append input/);
  const notAButton = await wrap({ ...submission, cases: [submission.cases[0],
    { ...submission.cases[1], steps: [...initialSteps, ...updateSteps, step('download', 'text', '导出 PPTX', '汇报.pptx')] }, submission.cases[2]] });
  assert.match(JSON.stringify(notAButton), /real export control/);
  await wrap({ ...submission, cases: [...submission.cases.slice(0, -1), { ...submission.cases.at(-1),
    steps: [...submission.cases.at(-1).steps, step('visible', 'text', download.value)] }] });
} }, { instruction: accepted.features.join('\n'), confirmedDraft: accepted }, ...options);
assert.equal(plan.route, 'source');
assert.equal(plan.cases[1].steps.at(-1).value, 'presentation.pptx');
assert.equal(plan.cases[1].steps.at(-1).deck.slides[1].description, '下季度进入两个新城市。');
assert.equal(plan.cases[2].steps.at(-1).action, 'download');
assert.deepEqual(plan.featureCoverage, submission.featureCoverage);

const acceptanceAttempt = [];
const planningSignal = new AbortController().signal;
const recoveredPlan = await planRequirements({ async run(agent, payload, runOptions) {
  const [tool] = agent.tools;
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const request = JSON.parse(payload);
  assert.deepEqual(request.confirmedDraft, accepted);
  assert.equal(runOptions.signal, planningSignal);
  acceptanceAttempt.push(request);
  if (acceptanceAttempt.length === 1) {
    const incomplete = { ...submission, featureCoverage: [{ featureIndex: 2, ruleId: 'export' }] };
    const first = await invoke(tool, { plan: incomplete });
    assert.match(first.message, /Confirmed feature 1/u);
    assert.equal((await agent.toolUseBehavior()).isFinalOutput, false);
    assert.deepEqual(await invoke(tool, { plan: incomplete }), first);
    assert.equal((await agent.toolUseBehavior()).isFinalOutput, true);
    return;
  }
  assert.match(request.priorPlanRejections[0], /Confirmed feature 1/u);
  assert.equal(request.priorPlanRejections.length, 1);
  assert.equal((await invoke(tool, { plan: submission })).status, 'recorded');
} }, { instruction: accepted.features.join('\n'), confirmedDraft: accepted }, planningSignal, true, {}, async () => {});
assert.equal(acceptanceAttempt.length, 2);
assert.equal(recoveredPlan.route, 'source');
assert.deepEqual(recoveredPlan.featureCoverage, submission.featureCoverage);

const explicitAppend = structuredClone(accepted);
explicitAppend.features[1] = '有独立且可编辑的「追加要求」输入和「重新生成」按钮。用户追加「追加一页：下一步计划 | 下季度进入两个新城市。」后，保留旧页并新增这一页，保持原文句号。';
const bound = await planRequirements({ async run({ tools: [tool] }, payload) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  assert.deepEqual(JSON.parse(payload).confirmedAppend, [{ featureIndex: 1, inputLabel: '追加要求', applyLabel: '重新生成',
    command: '追加一页：下一步计划 | 下季度进入两个新城市。', heading: '下一步计划', body: '下季度进入两个新城市。',
    headingTestId: 'appgen-append-slide-heading', bodyTestId: 'appgen-append-slide-body' }]);
  await invoke(tool, { plan: { ...submission, cases: [submission.cases[0],
    { ...submission.cases[1], steps: [...initialSteps, download] }, submission.cases[2]] } });
} }, { instruction: explicitAppend.features.join('\n'), confirmedDraft: explicitAppend }, ...options);
const appendCase = bound.cases.find(({ ruleId }) => ruleId === 'append');
assert.equal(appendCase.steps.at(-9).value, '追加一页：下一步计划 | 下季度进入两个新城市。');
assert.equal(appendCase.steps.at(-6).target.name, '重新生成');
assert.equal(appendCase.steps.at(-2).target.name, 'appgen-append-slide-body');
assert.deepEqual(appendCase.steps.at(-1).deck.slides, [
  { heading: '本季度亮点', description: '收入增长。' }, { heading: '下一步计划', description: '下季度进入两个新城市。' },
]);

const pageFieldsDraft = { ...explicitAppend, features: ['编辑每页标题和正文并同步预览', explicitAppend.features[1], explicitAppend.features[2]] };
const pageFieldSteps = [step('fill', 'label', '本页标题', '现有页面'), step('fill', 'label', '本页正文', '保留原来的正文。'),
  step('text', 'testid', 'slide-preview-body', '保留原来的正文。')];
const fieldDeck = { ...download, deck: { slides: [{ heading: '现有页面', description: '保留原来的正文。' },
  { heading: '下一步计划', description: '下季度进入两个新城市。' }] } };
const pageFieldPlan = { ...submission, cases: [
  { ...submission.cases[0], steps: pageFieldSteps },
  { ...submission.cases[1], steps: [...pageFieldSteps, fieldDeck] },
  { ...submission.cases[2], steps: [...pageFieldSteps, { ...download, deck: { slides: fieldDeck.deck.slides.slice(0, 1) } }] },
] };
const fieldAppend = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const result = await invoke(tool, { plan: pageFieldPlan });
  assert.equal(result.status, 'recorded', JSON.stringify(result));
} }, { instruction: pageFieldsDraft.features.join('\n'), confirmedDraft: pageFieldsDraft }, ...options);
const fieldAppendSteps = fieldAppend.cases.find(({ ruleId }) => ruleId === 'append').steps;
assert.deepEqual(fieldAppendSteps.slice(0, 3), pageFieldSteps);
assert.equal(fieldAppendSteps.at(-2).value, '下季度进入两个新城市。');
assert.deepEqual(fieldAppendSteps.at(-1).deck.slides, fieldDeck.deck.slides);

const bypass = [...initialSteps,
  { ...updateSteps[0], target: { ...updateSteps[0].target, name: '旁路指令' } },
  { ...updateSteps[1], target: { ...updateSteps[1].target, name: '清空备用表单' } },
  { ...updateSteps[2], target: { ...updateSteps[2].target, name: 'unrelated-heading' } },
  { ...updateSteps[3], target: { ...updateSteps[3].target, name: 'unrelated-body' } },
  download];
const reproPlan = (steps) => ({ ...submission, cases: [submission.cases[0], { ...submission.cases[1], steps }, submission.cases[2]] });
const repairedScope = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  await invoke(tool, { plan: reproPlan(bypass) });
} }, { instruction: explicitAppend.features.join('\n'), confirmedDraft: explicitAppend }, ...options);
const repairedSteps = repairedScope.cases.find(({ ruleId }) => ruleId === 'append').steps;
assert.deepEqual(repairedSteps.slice(-9, -1).map(({ target }) => target.name),
  ['追加要求', 'appgen-append-slide-heading', 'appgen-append-slide-body', '重新生成',
    'appgen-append-slide-heading', 'appgen-append-slide-heading', 'appgen-append-slide-body', 'appgen-append-slide-body']);

const textOnly = [...initialSteps, ...updateSteps.slice(0, 2),
  { ...updateSteps[2], target: { ...updateSteps[2].target, name: 'appgen-append-slide-heading' } },
  { ...updateSteps[3], target: { ...updateSteps[3].target, name: 'appgen-append-slide-body' } }, download];
const visibleScope = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  await invoke(tool, { plan: reproPlan(textOnly) });
} }, { instruction: explicitAppend.features.join('\n'), confirmedDraft: explicitAppend }, ...options);
const visibleAppendSteps = visibleScope.cases.find(({ ruleId }) => ruleId === 'append').steps.slice(-5, -1);
assert.deepEqual(visibleAppendSteps.map(({ action, target }) => [action, target.name]), [
  ['visible', 'appgen-append-slide-heading'], ['text', 'appgen-append-slide-heading'],
  ['visible', 'appgen-append-slide-body'], ['text', 'appgen-append-slide-body'],
]);
const absent = visibleScope.cases.find(({ ruleId }) => ruleId === 'append').steps.slice(-8, -6);
assert.deepEqual(absent.map(({ action, target }) => [action, target.name]), [
  ['hidden', 'appgen-append-slide-heading'], ['hidden', 'appgen-append-slide-body'],
]);

const labeledOutline = structuredClone(explicitAppend);
labeledOutline.features[0] = '支持填写和编辑演示标题、每页标题及正文。表单字段标注「演示标题」「幻灯片大纲」。大纲每行格式为 标题 | 正文，点击「生成幻灯片」可预览，预览无封面页。';
const frozenOutline = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  await invoke(tool, { plan: { ...submission, cases: [{ ...submission.cases[0], steps: [...initialSteps.slice(0, -1),
    step('visible', 'text', '本季度亮点')] }, ...submission.cases.slice(1)] } });
} }, { instruction: labeledOutline.features.join('\n'), confirmedDraft: labeledOutline }, ...options);
assert.deepEqual(frozenOutline.cases[0].steps.map(({ action, value, target }) => [action, target.name, value]), [
  ['fill', '演示标题', '汇报'], ['fill', '幻灯片大纲', '本季度亮点 | 收入增长。'], ['click', '生成幻灯片', ''],
  ['visible', 'appgen-outline-slide-heading', ''], ['text', 'appgen-outline-slide-heading', '本季度亮点'],
  ['visible', 'appgen-outline-slide-body', ''], ['text', 'appgen-outline-slide-body', '收入增长。'],
]);

const openCover = structuredClone(explicitAppend);
openCover.features[0] = openCover.features[0].replace('，预览无封面页', '');
const coverSlide = { heading: '汇报', description: '团队周会' };
const baselineSlide = { heading: '本季度亮点', description: '收入增长。' };
const appendedSlide = { heading: '下一步计划', description: '下季度进入两个新城市。' };
const frozenUpdatedExport = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const exportOnly = [...initialSteps.slice(0, -1),
    step('fill', 'role', '追加要求', updateSteps[0].value, 'textbox'), updateSteps[1],
    { ...download, deck: { slides: [baselineSlide] } }];
  const candidate = reproPlan([...initialSteps, ...updateSteps, download]);
  candidate.cases[2] = { ...candidate.cases[2], steps: exportOnly };
  await invoke(tool, { plan: candidate });
} }, { instruction: labeledOutline.features.join('\n'), confirmedDraft: labeledOutline }, ...options);
assert.deepEqual(frozenUpdatedExport.cases.find(({ ruleId }) => ruleId === 'export').steps.at(-1).deck, { slides: [baselineSlide, appendedSlide] });

const validDeck = { slides: [coverSlide, baselineSlide, appendedSlide] };
const confirmedCover = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const request = (slides) => ({ plan: reproPlan([...bypass.slice(0, -1), { ...download, ...(slides ? { deck: { slides } } : {}) }]) });
  const missingContents = await invoke(tool, request());
  assert.match(JSON.stringify(missingContents), /ordered PPTX slide content/);
  const stale = await invoke(tool, request([coverSlide, baselineSlide]));
  assert.match(JSON.stringify(stale), /appended outline/);
  await invoke(tool, request(validDeck.slides));
} }, { instruction: openCover.features.join('\n'), confirmedDraft: openCover }, ...options);
assert.deepEqual(confirmedCover.cases.find(({ ruleId }) => ruleId === 'append').steps.at(-1).deck, validDeck);

// The six features accepted unedited in the first A143 independent walkthrough.
const coldDraft = { goal: '做一个本机浏览器运行的轻量 PPT 编辑工具：可修改演示文稿标题、逐页编辑幻灯片正文、在预览中即时查看更新内容，并导出一份能正常打开且文件名固定的 PPTX。', features: [
  '顶部提供「演示文稿标题」输入框，标题可随时修改，只影响文稿内展示的标题（例如导出文件首页的标题文本），不改变下载文件名；下载文件名固定为 presentation.pptx。',
  '左侧为幻灯片列表，显示每页序号与正文首行摘录，点击切换当前选中页；默认预置 3 页示例内容，便于首次进入即可预览。',
  '右侧编辑区针对当前选中页提供「本页正文」多行文本框，输入即时生效；正文按行拆分为要点，空行忽略，单页为空时预览显示占位提示「本页暂无内容」。',
  '居中为预览区，按 16:9 比例实时渲染当前页：标题、要点文字、页码；预览随标题或正文输入同步刷新。',
  '提供可用的确定性编辑命令：在指定页之后执行「追加一页」（正文默认一句占位提示并自动选中新页）与「删除本页」（至少保留 1 页）；每次列表变化后预览显示最新页数与当前页。',
  '底部「导出 PPTX」按钮用应用内置库在浏览器本地生成 16:9 版式文件：首页标题取自文稿标题，各页正文按行成条，标题页含副标题「由本地 PPT 工具生成」；点击后完成下载 presentation.pptx，不使用任何网络或 AI 服务。',
], assumptions: ['同版本源码与验收结果由工作台在生成并通过浏览器验收后一并交付，应用内不提供该入口。'] };
const coldRules = ['edit-title', 'select-page', 'edit-body', 'live-preview', 'add-remove-page', 'export'];
const titleEdit = step('fill', 'label', '演示文稿标题', '团队速报');
const bodyEdit = step('fill', 'label', '本页正文', '收入稳定');
const titleEcho = step('text', 'testid', 'deck-title', '团队速报');
const bodyEcho = step('text', 'testid', 'slide-bullets', '收入稳定');
const coldSteps = [
  [titleEdit, titleEcho],
  [step('visible', 'text', '第 3 页'), step('click', 'role', '第 2 页', '', 'button'), step('text', 'testid', 'slide-page-number', '2 / 3')],
  [bodyEdit, bodyEcho, { ...bodyEdit, value: '' }, { ...bodyEcho, value: '本页暂无内容' }],
  [titleEdit, titleEcho, bodyEdit, bodyEcho, step('text', 'testid', 'slide-page-number', '1 / 3')],
  [step('click', 'role', '追加一页', '', 'button'), step('text', 'testid', 'slide-page-number', '2 / 4'),
    step('click', 'role', '删除本页', '', 'button'), step('text', 'testid', 'slide-page-number', '1 / 3')],
  [titleEdit, bodyEdit, step('click', 'role', '导出 PPTX', '', 'button'), { ...download, deck: { slides: [{ heading: '团队速报', description: '由本地 PPT 工具生成' },
    { heading: '第 1 页', description: '收入稳定' }, { heading: '第 2 页', description: '下周计划' }, { heading: '第 3 页', description: '讨论问题' }] } }],
];
const coldPlan = { ...submission, goal: coldDraft.goal,
  featureCoverage: coldRules.map((ruleId, featureIndex) => ({ featureIndex, ruleId })),
  rules: coldRules.map((id, index) => ({ id, capability: 'missing', description: coldDraft.features[index] })),
  cases: coldRules.map((ruleId, index) => ({ title: ruleId, ruleId, steps: coldSteps[index] })),
};
const exactCold = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const replace = (index, steps) => invoke(tool, { plan: { ...coldPlan, cases: coldPlan.cases.map((test, position) =>
    position === index ? { ...test, steps } : test) } });
  assert.match((await replace(0, coldSteps[5])).message, /feature 1 needs its own observable behavior/iu);
  assert.match((await replace(3, [bodyEdit, step('click', 'role', '生成', '', 'button'), bodyEcho])).message, /feature 4 needs a changed input/iu);
  assert.match((await replace(3, [bodyEdit, { ...bodyEcho, value: 'foo' }])).message, /feature 4 needs a changed input/iu);
  assert.match((await replace(3, [bodyEdit, step('visible', 'text', bodyEdit.value)])).message, /feature 4 needs a changed input/iu);
  assert.match((await replace(4, [step('visible', 'text', '追加一页'), step('visible', 'text', '删除本页')])).message, /feature 5 needs its own observable behavior/iu);
  assert.match((await replace(5, [bodyEdit, bodyEcho])).message, /feature 6 needs an actual PPTX download/iu);
  const duplicate = { ...coldPlan, cases: coldPlan.cases.map((check, index) => index === 0 ?
    { ...check, steps: [titleEdit, step('visible', 'testid', 'deck-title'), titleEcho] } : index === 3 ?
      { ...check, steps: [titleEdit, titleEcho] } : check) };
  assert.match((await invoke(tool, { plan: duplicate })).message, /distinct executable steps/iu);
  const reply = await invoke(tool, { plan: coldPlan });
  assert.equal(reply.status, 'recorded', JSON.stringify(reply));
} }, { instruction: coldDraft.features.join('\n'), confirmedDraft: coldDraft }, ...options);
assert.equal(exactCold.cases.length, 6);
assert.deepEqual(exactCold.cases.map(({ ruleId }) => ruleId), coldRules);
assert.deepEqual(exactCold.cases[3].steps.filter(({ previewTextChange }) => previewTextChange).map(({ action, value, previewTextChange }) =>
  [action, value, previewTextChange]), [['hidden', '团队速报', 'before-input'], ['text', '团队速报', 'after-input'],
  ['hidden', '收入稳定', 'before-input'], ['text', '收入稳定', 'after-input']]);
assert.deepEqual(exactCold.cases.at(-1).steps.map(({ action }) => action), ['fill', 'fill', 'download']);
assert.equal(exactCold.cases.at(-1).steps.at(-1).deck.slides[0].heading, '团队速报');

const exportHeading = '本季度目标';
const literalParagraphs = ['提升客户留存', '扩展海外市场'];
const withBody = (paragraphs, representation) => ({ ...coldPlan, cases: [...coldPlan.cases.slice(0, -1), { ...coldPlan.cases.at(-1), steps: [
  step('fill', 'label', '文档标题', '年度战略规划 Q1'), step('fill', 'label', '该页标题', exportHeading),
  step('fill', 'label', '该页正文', paragraphs.join('\n')), step('text', 'testid', 'preview-slide-heading', exportHeading),
  { ...download, deck: { title: '年度战略规划 Q1', slides: [{ heading: exportHeading, ...representation }] } },
] }] });
const exactBodyPlan = async (paragraphs, representation) => planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const response = await invoke(tool, { plan: withBody(paragraphs, representation) });
  assert.equal(response.status, 'recorded', JSON.stringify(response));
} }, { instruction: coldDraft.features.join('\n'), confirmedDraft: coldDraft }, ...options);
const legacyJoin = await exactBodyPlan(literalParagraphs, { description: literalParagraphs.join('；') });
assert.deepEqual(legacyJoin.cases.at(-1).steps.at(-1).deck, { title: '年度战略规划 Q1', slides: [{ heading: exportHeading, paragraphs: literalParagraphs }] });
const punctuated = ['扩展海外市场；稳步推进。', '提升客户留存！'];
const exactPunctuation = await exactBodyPlan(punctuated, { paragraphs: punctuated });
assert.deepEqual(exactPunctuation.cases.at(-1).steps.at(-1).deck.slides[0].paragraphs, punctuated);
const wrongLinePlan = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const response = await invoke(tool, { plan: withBody(punctuated, { paragraphs: [punctuated[1], punctuated[0]] }) });
  assert.match(response.message, /exact body lines in order/u);
  await invoke(tool, { plan: withBody(punctuated, { paragraphs: punctuated }) });
} }, { instruction: coldDraft.features.join('\n'), confirmedDraft: coldDraft }, ...options);
assert.deepEqual(wrongLinePlan.cases.at(-1).steps.at(-1).deck.slides[0].paragraphs, punctuated);

const preserveLinesDraft = { ...coldDraft, features: coldDraft.features.map((feature, index) => index === 2
  ? '正文按行拆分，每行一个要点，不要用分号连接，保留原标点。' : feature) };
const pageA = ['本季度新增客户。', '继续优化服务！'];
const pageB = ['按计划开展试点。', '下周回顾试点！'];
const editPage = (heading, lines) => [step('fill', 'label', '该页标题', heading), step('fill', 'label', '本页正文', lines.join('\n'))];
const pageDeck = (heading, lines) => ({ heading, description: lines.join('；') });
const frozenTwoPages = async (draft, twoPages) => planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const slides = twoPages ? [pageDeck('甲', pageA), pageDeck('乙', pageB)] : [pageDeck('甲', pageA)];
  const exportCase = [...editPage('甲', pageA), ...(twoPages ? [step('click', 'role', '第 2 页', '', 'button'), ...editPage('乙', pageB)] : []),
    { ...download, deck: { slides } }];
  const response = await invoke(tool, { plan: { ...coldPlan, cases: [...coldPlan.cases.slice(0, -1), { ...coldPlan.cases.at(-1), steps: exportCase }] } });
  assert.equal(response.status, 'recorded', JSON.stringify(response));
} }, { instruction: draft.features.join('\n'), confirmedDraft: draft }, ...options);
const explicitNoJoin = await frozenTwoPages(preserveLinesDraft, false);
assert.deepEqual(explicitNoJoin.cases.at(-1).steps.at(-1).deck.slides, [{ heading: '甲', paragraphs: pageA }]);
const twoEditedPages = await frozenTwoPages(coldDraft, true);
assert.deepEqual(twoEditedPages.cases.at(-1).steps.at(-1).deck.slides, [{ heading: '甲', paragraphs: pageA }, { heading: '乙', paragraphs: pageB }]);
const joinDraft = { ...coldDraft, features: coldDraft.features.map((feature, index) => index === 2
  ? '正文按行拆分供输入，导出时使用全角分号连接要点为一个段落。' : feature) };
const explicitlyJoined = await frozenTwoPages(joinDraft, false);
assert.deepEqual(explicitlyJoined.cases.at(-1).steps.at(-1).deck.slides, [pageDeck('甲', pageA)]);

const numberedPagesDraft = { ...coldDraft, features: coldDraft.features.map((feature, index) => index === 1
  ? '默认打开第 1 页，可以点击页码切换当前选中页。' : index === 5
    ? '导出 PPTX，并按当前第 1 页、第 2 页的顺序输出。' : feature) };
const selectPage = (page) => step('click', 'role', `第 ${page} 页`, '', 'button');
const updatedPageA = ['新增客户经过复核。', '优化服务已经完成！'];
const finalNumbered = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const submit = (edits, slides) => invoke(tool, { plan: { ...coldPlan, cases: [...coldPlan.cases.slice(0, -1), {
    ...coldPlan.cases.at(-1), steps: [...edits, { ...download, deck: { slides } }],
  }] } });
  const reversed = await submit([selectPage(1), ...editPage('甲', pageA), selectPage(2), ...editPage('乙', pageB)],
    [pageDeck('乙', pageB), pageDeck('甲', pageA)]);
  assert.match(reversed.message, /relative slide order/u);
  const revisited = await submit([...editPage('甲', pageA), selectPage(2), ...editPage('乙', pageB), selectPage(1), ...editPage('甲', updatedPageA)],
    [pageDeck('封面', ['额外但未编辑的封面']), pageDeck('甲', updatedPageA), pageDeck('乙', pageB)]);
  assert.equal(revisited.status, 'recorded', JSON.stringify(revisited));
} }, { instruction: numberedPagesDraft.features.join('\n'), confirmedDraft: numberedPagesDraft }, ...options);
assert.deepEqual(finalNumbered.cases.at(-1).steps.at(-1).deck.slides,
  [pageDeck('封面', ['额外但未编辑的封面']), { heading: '甲', paragraphs: updatedPageA }, { heading: '乙', paragraphs: pageB }]);

const workbenchRequest = '我想做一个 PPT 工具。编辑每页并下载 PPTX。还需要拿到同版本的源码与验收结果。';
const platformFeature = '交付信息区：只读展示本版本对应的源码入口与验收用例通过情况，与构建版本一一对应。';
const proposedDelivery = await proposeSpecDraft({ async run({ tools: [tool], instructions }) {
  assert.match(instructions, /Optional quality enhancements/i);
  await invoke(tool, { ...proposal, features: [...proposal.features, platformFeature],
    evidence: [{ source: 'user', reference: '我想做一个 PPT 工具' }, { source: 'capability', reference: 'preview' }] });
} }, { originalInstruction: workbenchRequest, answers: [] });
assert.ok(!proposedDelivery.features.includes(platformFeature));
assert.ok(proposedDelivery.assumptions.some((line) => /工作台.*源码.*验收/u.test(line)));
const rosterRequest = '做一个志愿者报名工具，可下载 CSV 名单。交付同版本源码与验收结果。';
const rosterExport = '支持导出报名名单为 CSV';
const mixedDeliverables = await proposeSpecDraft({ async run({ tools: [tool] }) {
  await invoke(tool, { goal: '周末志愿者报名', features: [`${rosterExport}，并交付同版本源码与验收结果`], assumptions: [],
    evidence: [{ source: 'user', reference: '志愿者报名工具' }, { source: 'capability', reference: 'preview' }] });
} }, { originalInstruction: rosterRequest, answers: [] });
assert.deepEqual(mixedDeliverables.features, [rosterExport]);
assert.ok(mixedDeliverables.assumptions.some((line) => /工作台.*源码.*验收/u.test(line)));
const authorToolRequest = '我想做一个软件验收工具。工具内展示每个构建版本的源码入口与验收结果。';
const authorTool = await proposeSpecDraft({ async run({ tools: [tool] }) {
  await invoke(tool, { goal: '软件验收工具', features: [platformFeature], assumptions: [], evidence: [{ source: 'user', reference: '软件验收工具' },
    { source: 'capability', reference: 'browser' }] });
} }, { originalInstruction: authorToolRequest, answers: [] });
assert.deepEqual(authorTool.features, [platformFeature]);

const reorderControl = '支持删除当前页（至少保留一页）与上/下移页面顺序。';
const noReorderRequest = '我要做一个 PPT 工具。编辑标题和每页正文，追加一页后看到更新预览，并导出 PPTX。';
const firstRelease = await proposeSpecDraft({ async run({ tools: [tool] }) {
  const data = { ...proposal, evidence: [{ source: 'user', reference: '我要做一个 PPT 工具' }, { source: 'capability', reference: 'preview' }] };
  const overreach = await invoke(tool, { ...data, features: [...data.features, reorderControl,
    '内置示例初稿：首次加载提供 3 页示例内容，便于立即验证编辑、追加与导出流程。'] });
  assert.equal(overreach.status, 'recorded');
} }, { originalInstruction: noReorderRequest, answers: [] });
assert.deepEqual(firstRelease.features, proposal.features);
assert.ok(firstRelease.evidence.some(({ source, statement }) => source === 'judgment' && statement.includes('可选增强') && statement.includes('上/下移')));
assert.ok(firstRelease.evidence.some(({ source, statement }) => source === 'judgment' && statement.includes('3 页示例')));
const reorderDraft = (sentence) => proposeSpecDraft({ async run({ tools: [tool] }) {
  await invoke(tool, { ...proposal, features: [...proposal.features, reorderControl], evidence: [
    { source: 'user', reference: '我要做一个 PPT 工具' }, { source: 'capability', reference: 'preview' }] });
} }, { originalInstruction: `${noReorderRequest}${sentence}`, answers: [] });
assert.ok((await reorderDraft('我也需要调整幻灯片顺序。')).features.includes(reorderControl));
assert.ok((await reorderDraft('必须能把当前幻灯片往前挪或往后挪一页。')).features.includes(reorderControl));
assert.ok(!(await reorderDraft('请不要上移或下移按钮。')).features.includes(reorderControl));
const signupScope = await proposeSpecDraft({ async run({ tools: [tool] }) {
  await invoke(tool, { goal: '周末志愿者报名', features: ['按班次录入姓名。', '重复校验：同一班次内已存在的姓名（忽略首尾空格与大小写差异）拒绝报名并提示；不同班次同名允许。',
    '满员时拒绝第三人的报名。', '取消报名：每条记录带「取消报名」按钮，点击后移除该记录、立即释放名额并更新剩余名额显示；并提供清空名单的整场重置入口。'],
    assumptions: ['重置名单后恢复初始空表。'], evidence: [{ source: 'user', reference: '志愿者报名工具' }, { source: 'capability', reference: 'preview' }] });
} }, { originalInstruction: rosterRequest, answers: [] });
assert.deepEqual(signupScope.features, ['按班次录入姓名。', '满员时拒绝第三人的报名。',
  '取消报名：每条记录带「取消报名」按钮，点击后移除该记录、立即释放名额并更新剩余名额显示']);
assert.ok(!signupScope.assumptions.some((assumption) => assumption.includes('重置名单')));

const coldScope = { ...coldDraft, features: [coldDraft.features[0],
  '实时预览区：按当前页序渲染标题页与每页正文，支持翻页查看；可删除单页但保留至少一页。',
  '初始内容：首次打开时预置一份含标题页与 2~3 页正文章节的示例文稿，可直接改写成自己的内容。',
  coldDraft.features.at(-1), platformFeature] };
const coldScopeRules = ['edit-title', 'preview-pages', 'initial-deck', 'export'];
const coldScopeSteps = [coldSteps[0],
  [selectPage(2), step('text', 'testid', 'preview-slide-body', '第二页示例正文')],
  [step('text', 'testid', 'initial-slide-count', '3 页'), step('text', 'role', '示例文档标题', '示例文档标题', 'heading')],
  coldSteps.at(-1)];
const coldScopePlan = { ...submission, goal: coldScope.goal, featureCoverage: coldScopeRules.map((ruleId, featureIndex) => ({ featureIndex, ruleId })),
  rules: coldScopeRules.map((id) => ({ id, capability: 'missing', description: id })),
  cases: coldScopeRules.map((ruleId, index) => ({ title: ruleId, ruleId, steps: coldScopeSteps[index] })) };
const exactScope = await planRequirements({ async run({ tools: [tool] }, payload) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  assert.deepEqual(JSON.parse(payload).confirmedDraft.features, coldScope.features.slice(0, 4));
  const invisibleNavigation = { ...coldScopePlan, cases: coldScopePlan.cases.map((item, index) => index === 1 ?
    { ...item, steps: [step('click', 'role', '下一页', '', 'button'), step('text', 'testid', 'feedback', '已切换')] } : item) };
  assert.match((await invoke(tool, { plan: invisibleNavigation })).message, /visible slide content after navigation/u);
  const weakSeed = { ...coldScopePlan, cases: coldScopePlan.cases.map((item, index) => index === 2 ?
    { ...item, steps: [step('text', 'testid', 'ready', '工作台已就绪'), step('visible', 'testid', 'ready')] } : item) };
  assert.match((await invoke(tool, { plan: weakSeed })).message, /initial visible state/u);
  const reply = await invoke(tool, { plan: coldScopePlan });
  assert.equal(reply.status, 'recorded', JSON.stringify(reply));
} }, { instruction: `${workbenchRequest}\n${coldScope.features.join('\n')}`, originalInstruction: workbenchRequest, confirmedDraft: coldScope }, ...options);
assert.equal(exactScope.cases.length, 4);
assert.deepEqual(exactScope.cases[1].steps.map(({ action, previewTextChange }) => [action, previewTextChange]),
  [['hidden', 'before-navigation'], ['click', undefined], ['text', 'after-navigation']]);
assert.deepEqual(exactScope.cases[2].steps.filter(({ previewTextChange }) => previewTextChange).map(({ value }) => value), ['3 页', '示例文档标题']);
assert.ok(!exactScope.cases[2].steps.some(({ action }) => ['click', 'download', 'fill'].includes(action)));

const fixedInitialScope = { ...coldScope, features: coldScope.features.map((feature, index) => index === 2
  ? '初始内容：首次打开时显示三页示例文稿和各页正文。' : feature) };
const fixedInitial = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const wrongCount = { ...coldScopePlan, cases: coldScopePlan.cases.map((item, index) => index === 2
    ? { ...item, steps: [step('text', 'testid', 'initial-slide-count', '1 页'), ...item.steps.slice(1)] } : item) };
  assert.equal((await invoke(tool, { plan: wrongCount })).status, 'invalid_plan');
  const correctCount = { ...coldScopePlan, cases: coldScopePlan.cases.map((item, index) => index === 2
    ? { ...item, steps: [step('text', 'testid', 'initial-slide-count', '第 1 / 共 3 页'), ...item.steps.slice(1)] } : item) };
  assert.equal((await invoke(tool, { plan: correctCount })).status, 'recorded');
} }, { instruction: `${workbenchRequest}\n${fixedInitialScope.features.join('\n')}`, originalInstruction: workbenchRequest, confirmedDraft: fixedInitialScope }, ...options);
assert.equal(fixedInitial.cases[2].steps[0].value, '第 1 / 共 3 页');


const personDraft = { goal: '登记和查找联系人', features: ['可以添加一位联系人', '可以按名字搜索联系人'], assumptions: [] };
const addSteps = [step('fill', 'label', '姓名', '小明'), step('click', 'role', '添加联系人', '', 'button'),
  step('text', 'testid', 'contact-list', '小明')];
const listPlan = { ...submission, goal: personDraft.goal, delivery: null, reason: '需要联系人列表的真实交互',
  rules: [{ id: 'add', capability: 'missing', description: '添加' }, { id: 'search', capability: 'missing', description: '搜索' }],
  featureCoverage: [{ featureIndex: 0, ruleId: 'add' }, { featureIndex: 1, ruleId: 'search' }],
  cases: [{ title: '添加', ruleId: 'add', steps: addSteps }, { title: '搜索', ruleId: 'search', steps: structuredClone(addSteps) }] };
const uniqueFeatures = await planRequirements({ async run({ tools: [tool] }) {
  if (tool.name === 'submit_request_scope') return invoke(tool, { ...scope, delegateDraft: false, question: '' });
  const copied = await invoke(tool, { plan: listPlan });
  assert.match(JSON.stringify(copied), /distinct executable steps/);
  const renamed = listPlan.cases.map((item, index) => ({ ...item, steps: item.steps.map((entry) => ({ ...entry,
    value: entry.action === 'text' ? `已添加：${index ? '小红' : '小明'}` : entry.action === 'fill' && index ? '小红' : entry.value,
  })) }));
  const copiedWithNewName = await invoke(tool, { plan: { ...listPlan, cases: renamed } });
  assert.match(JSON.stringify(copiedWithNewName), /distinct executable steps/);
  const embedded = listPlan.cases.map((item, index) => ({ ...item, steps: [
    step('fill', index ? 'role' : 'label', '姓名', index ? '小王' : '小李', index ? 'textbox' : ''),
    addSteps[1], step('text', 'testid', 'contact-list', index ? '欢迎小王报名' : '欢迎小李报名'),
  ] }));
  const copiedWithAlias = await invoke(tool, { plan: { ...listPlan, cases: embedded } });
  assert.match(JSON.stringify(copiedWithAlias), /distinct executable steps/);
  await invoke(tool, { plan: { ...listPlan, cases: [listPlan.cases[0], { ...listPlan.cases[1], steps: [...addSteps,
    step('fill', 'label', '名字筛选', '陌生'), step('text', 'testid', 'contact-list', '暂无结果')] }] } });
} }, { instruction: personDraft.features.join('\n'), confirmedDraft: personDraft }, ...options);
assert.equal(uniqueFeatures.cases[1].steps.at(-2).target.name, '名字筛选');
assert.deepEqual(unsupportedAppScope(['从互联网下载实时汇率并换算']).map(({ name }) => name), ['外部服务']);
assert.deepEqual(unsupportedAppScope(['不从互联网下载实时汇率，改为用户输入汇率并换算']), []);

process.env.DEEPSEEK_API_KEY ??= 'unused-no-model-calls';
for (const [category, summary] of [
  ['verification_limit', '请改用固定英文文件名 presentation.pptx。文稿标题仍可使用中文。'],
  ['unsupported', '可先使用本机输入的数据。'],
]) {
  const events = [];
  const code = category === 'unsupported' ? 'runtime_unsupported' : 'verification_limit';
  const evidence = category === 'unsupported' ? { missingCapabilities: [{ capability: 'external_service', detail: '汇率服务', quote: null, limitation: '预览缺少外部连接' }] } : {};
  const result = await generateApplication({ instruction: '保持中文标题并导出', acceptedPlan: { status: category, reason: summary, ...evidence },
    reserve: () => assert.fail('Plan adjustment feedback must not use the model'),
    onEvent: (event, payload) => events.push([event, payload]) });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, code);
  assert.deepEqual(result.missingCapabilities, evidence.missingCapabilities);
  assert.match(result.reason, /本机输入|文稿标题仍可使用中文/u);
  assert.deepEqual(events, [['requirements.adjustment_required', { category, code, summary, ...evidence }]]);
}
console.log('PASS contextual and grounded draft, unsupported scope and alternatives, confirmed feature and PPTX correction gates');

import { Agent, MaxTurnsExceededError, Runner, tool } from '@openai/agents';
import { z } from 'zod';
import { changeApprovalQuestion, clockFormats, clockRegions, digest, entrypoint, freezePlan, freezeRulePlan, matchesPreviewInput, maxAcceptanceCases, plannedPptxExport, planInput, pptxPreviewLandmark, pptxPreviewTestIds, rulePlanSchema, specConversionQuestion, verificationJobInput } from './contracts.mjs';
import { isolatedJob, resolveJobToolchain } from './isolation.mjs';
import { createWorkspace } from './workspace.mjs';
import { appSpecPlanningInput, decideAppSpecRoute, requireObservableCountChanges } from './appspec/routing.mjs';
import { generateSpecApplication } from './appspec/generate.mjs';
import { asksForSpecDraft, mentionedPptxFileNames, normalizeWorkbenchDeliverables, proposeSpecDraft, unsupportedAppScope } from './spec-draft.mjs';
import { officialDocsInstructions, officialDocsTool } from './official-docs.mjs';
import { defaultPptxFileName, pptxFileName } from './preview-policy.mjs';
import { assessRuntimeRequirements, missingRuntimeCapability, runtimeAssessmentVersion, runtimeRequirementsSchema, runtimeScopeInstructions } from './runtime-requirements.mjs';
import { ModelCallCapacityError, RunFailure } from './run-failure.mjs';
import { coversPlatformGameplay, delegatesProductChoice, isStandardPlatformDraft, isUnspecifiedPlatformGameRequest, platformGameCase, platformGameDelivery, platformGameImplementation, platformVerificationLimits, readPlatformCoinReward, standardPlatformRoute, wantsPlatformGame } from './product-behavior.mjs';
import { compilePlatformGame } from './platform-source.mjs';
import { rangeRoute, targetRangeProposal } from './target-range.mjs';
import { compileTargetRange } from './target-range-source.mjs';
import { localEnvironmentModel } from '../config.mjs';
import { isIncompleteModelResponse, modelProviderFor } from '../model-provider.mjs';

const model = 'deepseek-flash';
const operation = z.object({
  action: z.enum(['create', 'update', 'edit', 'delete']), path: z.string(), content: z.string(),
});
const planningInput = planInput.extend({ intent: z.enum(['change', 'inspect', 'archive', 'restore']),
  removesFeature: z.boolean(), removalImpact: z.string().trim().max(180) });
const arithmeticReview = z.strictObject({ requestedArithmetic: z.enum(['required', 'not_requested']),
  planArithmetic: z.enum(['matches', 'mismatch', 'not_applicable']),
  reason: z.string().trim().min(1).max(500) });
const requestScopeSchema = z.strictObject({ required: z.boolean(), requirement: z.string().trim().min(1).max(500),
  runtimeRequirements: runtimeRequirementsSchema,
  removesFeature: z.boolean(), question: z.string().trim().max(500),
  suggestion: z.string().trim().max(220).default(''), clarificationKind: z.enum(['', 'open_ended', 'essential_choice']).default(''), delegateDraft: z.boolean().default(false),
  applicationIdea: z.strictObject({ input: z.string().trim().min(1).max(60), workflow: z.string().trim().min(1).max(70),
    deliverable: z.string().trim().min(1).max(60) }).nullable().default(null),
  removalTargetAnswer: z.string().trim().max(140).default(''),
  clockOutputQuote: z.string().trim().max(260).default(''), clockTrigger: z.string().trim().max(120).default(''),
  clockTriggerQuote: z.string().trim().max(160).default(''),
  pptxTitleSources: z.array(z.strictObject({ name: z.string().trim().min(1).max(140), quote: z.string().trim().min(1).max(260) })).max(6).default([]),
  removalNavigation: z.array(z.strictObject({ name: z.string().trim().min(1).max(140), quote: z.string().trim().min(1).max(260) })).max(6).default([]),
  countRestoreTargets: z.array(z.strictObject({ name: z.string().trim().max(100), quote: z.string().trim().min(1).max(260) })).max(128),
  countIsolation: z.strictObject({ names: z.array(z.string().trim().max(100)).max(128), quote: z.string().trim().max(260), selectedQuote: z.string().trim().max(260),
    simultaneous: z.boolean().default(false) }) });
const numericActions = new Set(['linear-number', 'formula-number', 'increment-number', 'count-boolean']);
const describesUndo = (text) => /\b(?:uncheck|untick|deselect|unselect|undo)\w*\b|取消\s*(?:勾选|选中|选择)|反选|撤销\s*(?:选择|勾选)|(?:再次|再)点击|清除已(?:勾选|选中)/u.test(text) ||
  /\b(?:clear\w*|unmark\w*)\b.{0,35}\b(?:checked|ticked|selected|checkbox(?:es)?|box(?:es)?|selection|check\s*marks?|ticks?)\b/u.test(text) ||
  /\b(?:remov\w*|eras\w*|tak\w* away)\b.{0,35}\b(?:check\s*marks?|ticks?|selection)\b/u.test(text) ||
  /\b(?:click|tick|toggl|check|switch|turn)\w*\b.{0,65}\b(?:again|off|a second time)\b|\bno longer (?:checked|ticked|selected)\b/u.test(text);
const hasChoiceWording = (question) => {
  const withoutAffirmationOptions = question.replace(/\b(?:yes|confirm|approve|proceed)\s+or\s+(?:no|cancel|reject|decline)\b|\bor\s+(?:cancel|decline|leave it unchanged)(?=[?.!\s]*$)|确认\s*(?:或|还是)\s*取消/giu, '');
  return /\b(?:which|what|or|choose|pick)\b|[\/／]|哪(?:个|一|项|些|种)|还是|二选一/iu.test(withoutAffirmationOptions);
};
const looksLikeConsent = (question) => {
  const joined = /^(\s*how should (?:the )?(?:removal|deletion)\b[^?？/／]*\bproceed)\s*[/／]\s*((?:please\s+)?(?:confirm|approve)\b.*)$/iu.exec(question);
  const content = joined && !hasChoiceWording(joined[1]) ? joined[2] : question;
  return !hasChoiceWording(content) && /\b(?:confirm|proceed|approve|go ahead)\b|请确认|是否.{0,12}(?:确认|继续)/i.test(content);
};
const describesNoQuestion = (question) => !/[?？]/u.test(question) && /\b(?:no (?:business |further |additional )?(?:question|clarification) (?:is |should be )?(?:needed|required|necessary)|(?:question|clarification) is not (?:needed|required|necessary))\b|无需(?:业务)?澄清|不需要(?:再)?澄清/iu.test(question);
const normalizeRequestText = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const quoteClosers = { '"': '"', "'": "'", '“': '”', '‘': '’', '「': '」' };
function quotedEnd(text, start) {
  const closing = quoteClosers[text[start]];
  if (!closing) return -1;
  let end = text.indexOf(closing, start + 1);
  while (closing === "'" && end >= 0 && /[\p{L}\p{N}]/u.test(text[end - 1] ?? '') && /[\p{L}\p{N}]/u.test(text[end + 1] ?? '')) {
    end = text.indexOf(closing, end + 1);
  }
  return end;
}
function requestClauses(text) {
  const quotes = [];
  for (let start = 0; start < text.length; start += 1) {
    if (start && !/[\s(]/u.test(text[start - 1])) continue;
    const end = quotedEnd(text, start);
    if (end <= start) continue;
    quotes.push([start, end + 1]);
    start = end;
  }
  const clauses = [];
  let from = 0;
  for (const boundary of text.matchAll(/(?<=[!?。！？；;])\s*|(?<=\.)\s+/gu)) {
    if (quotes.some(([start, end]) => boundary.index >= start && boundary.index < end)) continue;
    clauses.push(text.slice(from, boundary.index));
    from = boundary.index + boundary[0].length;
  }
  clauses.push(text.slice(from));
  return clauses.map((clause) => clause.trim()).filter(Boolean);
}
const removalChoicePrefix = '请先选定要移除的功能或控件。';
const removalNavigationPrefix = '请提供该控件的打开路径。';
const appSpecControlRoles = { 'number-input': 'spinbutton', button: 'button', checkbox: 'checkbox' };
const clockTriggerQuestionPrefix = '请确认触发时间显示的控件名称。';
const clockTriggerClausePrefix = '对应需求 ';
const clockFormatQuestionPrefix = '请确认当前时间或日期应使用哪一种显示格式。';
const clockPlacementLimit = '当前无法完整验收某个区域始终不显示时间。可先验证时间显示在指定位置。原需求和已有版本会保留。';
const pptxMetadataLimit = '当前无法完整验收多个输入字段如何分别提供 PPTX 标题。可先使用一种模板，保留作为文件标题的输入和大纲，再次提交。原需求和已有版本会保留。';
const actualClock = /\b(?:current (?:local )?(?:date|time|timestamp)|local date and time|clock-generated|actual clock)\b|当前(?:本地)?(?:日期|时间)|实时(?:时间|时钟)/u;
const observesClick = /\b(?:(?:when|after)\s+(?:(?:i|you|a user)\s+)?click(?:s|ing)?|clicking)\s+(?:on\s+)?(?:the\s+)?/u;

function selectedRemovalLabel(namedRemoval, controls, allowAlias) {
  const exact = controls.filter(({ name }) => normalizeRequestText(name) === namedRemoval);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  if (!allowAlias || !/^(?:the|a|an)\s+|\s+(?:button|control)$/u.test(namedRemoval)) return null;
  const words = (value) => normalizeRequestText(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const significant = words(namedRemoval).filter((word) => !['the', 'a', 'an', 'reset', 'button', 'control', 'please', 'remove'].includes(word));
  if (!significant.length) return null;
  const matches = controls.filter(({ name }) => significant.every((word) => words(name).includes(word)));
  return matches.length === 1 ? matches[0] : null;
}

function sharedCountEffect(text, source, name, during) {
  const recipient = RegExp.escape(normalizeRequestText(name));
  const origin = RegExp.escape(normalizeRequestText(source));
  const affected = `(?:the\\s+)?(?:${recipient}(?:['’]s)?\\s+(?:remaining\\s+)?(?:count|total)|(?:count|total)\\s+(?:for|of)\\s+${recipient})\\s+(may|can|should|must)\\s+(?:also\\s+)?(?:change|update|follow)\\b`;
  const verb = during === 'checking' ? 'check(?:ing)?|tick(?:ing)?|select(?:ing)?' : 'uncheck(?:ing)?|untick(?:ing)?|deselect(?:ing)?|clear(?:ing)?';
  const participle = during === 'checking' ? 'checked|ticked|selected' : 'unchecked|unticked|deselected|cleared';
  const trigger = `(?:when|whenever|as)\\s+(?:(?:i|you|users?)\\s+)?(?:(?:${verb})\\s+(?:an? item in\\s+)?${origin}(?=$|[\\s,.?!])|${origin}(?:\\s+(?:item|list|checkbox))?\\s+(?:is|gets)\\s+(?:${participle})\\b)`;
  const terminal = '[.!?。！？]?\\s*$';
  const english = new RegExp(`^\\s*${affected}\\s+(?:only\\s+)?${trigger}${terminal}`, 'u').exec(text) ??
    new RegExp(`^\\s*${trigger}\\s*[,]\\s*${affected}${terminal}`, 'u').exec(text);
  if (english) return ['must', 'should'].includes(english[1]) ? 'required' : 'allowed';
  const chineseAction = during === 'checking' ? '(?<!取消)勾选' : '取消\\s*勾选';
  const chinese = new RegExp(`^\\s*${chineseAction}\\s*${origin}(?:中的项目|的项目)?时[,，\\s]*${recipient}(?:的)?(?:剩余)?(?:计数|数量)\\s*(可(?:以)?|应(?:该)?|必须|会)(?:跟随|变化|改变|更新)${terminal}`, 'u').exec(text);
  return chinese ? (chinese[1].startsWith('可') ? 'allowed' : 'required') : null;
}

function requestHistory({ instruction, originalInstruction }) {
  if (originalInstruction && instruction !== originalInstruction && instruction.startsWith('{"original":')) {
    const { original, clarificationAnswers } = JSON.parse(instruction);
    if (typeof original === 'string' && Array.isArray(clarificationAnswers)) {
      return { userText: normalizeRequestText([original, ...clarificationAnswers.map(({ answer }) => answer)].join('\n')), clarificationAnswers };
    }
  }
  return { userText: normalizeRequestText(instruction), clarificationAnswers: [] };
}

function readQuotedLabel(text) {
  let end = quotedEnd(text, 0);
  if (text[0] === "'" && text[end - 1] === 's' && /\s/u.test(text[end + 1] ?? '')) {
    // A plural possessive can have a space after its apostrophe. A quote at
    // the start of another label cannot close this one.
    const next = quotedEnd(text, end);
    if (next > end && /[\p{L}\p{N}]/u.test(text[next - 1] ?? '') &&
        !/[\p{L}\p{N}]/u.test(text[next + 1] ?? '')) end = next;
  }
  return end > 1 ? { name: text.slice(1, end), tail: text.slice(end + 1), length: end + 1 } : null;
}

function answeredClockClause(question) {
  if (!question?.startsWith(clockTriggerQuestionPrefix) && !question?.startsWith(clockFormatQuestionPrefix)) return undefined;
  return question.split('\n').find((line) => line.startsWith(clockTriggerClausePrefix))?.slice(clockTriggerClausePrefix.length);
}

function requestedClockClauses(text, scope, answers) {
  const clauses = requestClauses(text);
  const quote = normalizeRequestText(scope.clockOutputQuote);
  const scoped = quote && actualClock.test(quote) && clauses.find((line) => line.includes(quote));
  const explicit = clauses.filter((line) =>
    actualClock.test(line) && observesClick.test(line) &&
    /\b(?:show|display|record|update|capture)s?\b/u.test(line) &&
    !/\b(?:do not|don't|never)\s+(?:show|display|record|update|capture)\b/u.test(line));
  const linked = answers.map(({ question }) => answeredClockClause(question)).filter((clause) => clauses.includes(clause));
  return { scoped, clauses: [...new Set([scoped, ...explicit, ...linked].filter(Boolean))] };
}

const appendInstruction = /(?:追加|添加|新增)\s*一页\s*[:：][^|\r\n]+\||(?:追加|附加|新增)\s*(?:要求|指令)|根据(?:新)?(?:要求|指令).{0,12}重新生成|\b(?:append(?:ed)?|additional)\s+instructions?/iu;
const pptxExportFeature = /(?:^|[，。；：]|并|和)\s*(?:(?:提供|支持|允许|可以?|一键|直接|顶部|底部|右上角)\s*){0,4}[「“]?(?:导出|下载)\s*(?:为\s*)?pptx\b|\b(?:export|download)\s+(?:an?\s+|as\s+)?(?:\.pptx|pptx|powerpoint)\b/iu;
const livePreviewFeature = /实时(?:渲染|预览)|预览.{0,20}(?:实时|即时|同步)(?:刷新|更新|变化|显示)|\blive preview\b|\bpreview.{0,30}(?:in real time|as (?:you|they) type)/iu;
const editingChangesPreview = /输入|填写|编辑|(?:标题|正文|内容|文字).{0,6}(?:改动|修改|变化)|\b(?:edit|input|type|typing)\b/iu;
const navigatesSlides = /翻页|切换|删除(?:一|单|当前)?页|选择.{0,6}(?:页|幻灯片)|\b(?:switch|navigate|pagination|delete (?:a |the )?slide)\b/iu;
const initialStateFeature = /^(?:初始(?:内容|状态|数据|展示|页面)|默认(?:内容|初始|状态|示例)|首次打开|预置(?:示例|默认)|initial (?:content|state)|default (?:content|state)|on first (?:open|load))/iu;
const isAppendInput = (step) => step.action === 'fill' && /追加|指令|append|instruction|adjustment/iu.test(step.target.name);
const appendixSlide = /^\s*(?:追加|添加|新增)\s*一页\s*[:：]\s*([^|]+?)\s*\|\s*([^\r\n]+?)\s*$/u;

function confirmedAppendScenarios(draft) {
  return (draft?.features ?? []).flatMap((feature, featureIndex) => {
    const command = /[「“]((?:追加|添加|新增)\s*一页\s*[:：][^」”]+)[」”]/u.exec(feature)?.[1].trim();
    const inputLabel = /[「“]([^」”]+)[」”]\s*(?:输入|字段|文本框)/u.exec(feature)?.[1];
    const applyLabel = /[「“]([^」”]+)[」”]\s*按钮/u.exec(feature)?.[1];
    const content = command && appendixSlide.exec(command);
    return content && inputLabel && applyLabel ? [{ featureIndex, command, inputLabel, applyLabel, heading: content[1], body: content[2],
      headingTestId: pptxPreviewTestIds.appendHeading, bodyTestId: pptxPreviewTestIds.appendBody }] : [];
  });
}

function confirmedOutlineScenarios(draft) {
  return (draft?.features ?? []).flatMap((feature, featureIndex) => {
    if (!/标题\s*\|\s*正文/u.test(feature)) return [];
    const labels = /(?:表单)?字段\s*(?:标注|标为|标签为)\s*[「“]([^」”]+)[」”]\s*(?:、|和|及|与)?\s*[「“]([^」”]+)[」”]/u.exec(feature);
    const button = /(?:点击|按下)\s*[「“]([^」”]+)[」”]\s*(?:按钮)?\s*(?:可|来|后)?\s*(?:预览|生成)/u.exec(feature)?.[1];
    return labels && button ? [{ featureIndex, titleLabel: labels[1], outlineLabel: labels[2], button,
      headingTestId: pptxPreviewTestIds.outlineHeading, bodyTestId: pptxPreviewTestIds.outlineBody }] : [];
  });
}

function previewTextSteps(name, value) {
  const target = { by: 'testid', role: '', name };
  return [{ action: 'visible', target, value: '' }, { action: 'text', target, value }];
}

function bindConfirmedOutlineScenarios(plan, scenarios) {
  if (plan.delivery !== 'pptx') return;
  for (const scenario of scenarios) {
    const { featureIndex, titleLabel, outlineLabel, button, headingTestId, bodyTestId } = scenario;
    const mapped = plan.featureCoverage.filter((entry) => entry.featureIndex === featureIndex).map(({ ruleId }) => ruleId);
    const preview = plan.cases.find(({ ruleId }) => mapped.includes(ruleId));
    if (!preview) continue;
    const sample = [preview, ...plan.cases].map(({ steps }) => {
      const input = (name) => steps.find(({ action, target }) => action === 'fill' && target.name === name)?.value;
      return { title: input(titleLabel), outline: input(outlineLabel) };
    }).find(({ title, outline }) => title?.trim() && outline?.trim().split(/\r?\n/u).every((line) => /^.+?\s*\|\s*.+$/u.test(line.trim())));
    if (!sample) throw new Error(`Confirmed feature ${featureIndex + 1} needs real sample fills for “${titleLabel}” and “${outlineLabel}” in a planned case.`);
    const [heading, body] = sample.outline.trim().split(/\r?\n/u)[0].split(/\|(.*)/su).map((part) => part.trim());
    preview.steps = [
      { action: 'fill', target: { by: 'label', role: '', name: titleLabel }, value: sample.title },
      { action: 'fill', target: { by: 'label', role: '', name: outlineLabel }, value: sample.outline },
      { action: 'click', target: { by: 'role', role: 'button', name: button }, value: '' },
      ...previewTextSteps(headingTestId, heading), ...previewTextSteps(bodyTestId, body),
    ];
  }
}

function observedAppend(steps, requestedCommand, scenario) {
  for (let index = 0; index < steps.length; index += 1) {
    const input = steps[index];
    const matchesInput = scenario ? input.action === 'fill' && input.target.by === 'label' && input.target.name === scenario.inputLabel : isAppendInput(input);
    if (!matchesInput) continue;
    if (requestedCommand && input.value.trim() !== requestedCommand) continue;
    const click = steps.findIndex(({ action }, position) => position > index && action === 'click');
    if (click < 0) continue;
    const button = steps[click].target;
    if (scenario && (button.by !== 'role' || button.role !== 'button' || button.name !== scenario.applyLabel)) continue;
    const end = steps.findIndex(({ action }, position) => position > click && ['fill', 'click', 'select', 'press', 'download'].includes(action));
    const observed = steps.slice(click + 1, end < 0 ? steps.length : end);
    const assertions = observed.filter(({ action, value, target }) => action === 'text' && value.trim() && target.by !== 'text');
    const literal = appendixSlide.exec(input.value);
    if (scenario) {
      const beforeApply = steps.slice(index + 1, click);
      const lastChange = beforeApply.findLastIndex(({ action }) => ['fill', 'select', 'press', 'download'].includes(action));
      const has = (name, expected) => {
        const readsTarget = ({ target }) => target.by === 'testid' && target.name === name;
        const visible = observed.findIndex((step) => step.action === 'visible' && readsTarget(step));
        return beforeApply.slice(lastChange + 1).some((step) => step.action === 'hidden' && readsTarget(step)) && visible >= 0 &&
          observed.slice(visible + 1).some((step) => step.action === 'text' && readsTarget(step) && step.value === expected);
      };
      if (has(scenario.headingTestId, scenario.heading) && has(scenario.bodyTestId, scenario.body)) return { literal, click };
    } else if (literal ? assertions.some(({ target, value }) => value.trim() === literal[1] &&
      assertions.some((body) => body.value.trim() === literal[2] && JSON.stringify(body.target) !== JSON.stringify(target))) : assertions.length) {
      return { literal, click, values: assertions.map(({ value }) => value.trim()) };
    }
  }
}

function bindConfirmedAppendScenarios(plan, scenarios, fileName) {
  if (plan.delivery !== 'pptx' || !scenarios.length) return;
  const exportStep = plan.cases.flatMap(({ steps }) => steps).find(({ action, target }) =>
    action === 'download' && target.by === 'role' && target.role === 'button');
  if (!exportStep) return;
  for (const scenario of scenarios) {
    const { featureIndex, command, inputLabel, applyLabel, heading, body, headingTestId, bodyTestId } = scenario;
    const ruleIds = new Set(plan.featureCoverage.filter((entry) => entry.featureIndex === featureIndex).map(({ ruleId }) => ruleId));
    const tests = plan.cases.filter(({ ruleId }) => ruleIds.has(ruleId));
    if (!tests.length || tests.some(({ steps }) => {
      const download = steps.findIndex(({ action }) => action === 'download');
      return download > 0 && observedAppend(steps.slice(0, download), command, scenario);
    })) continue;
    // Keep real planned baseline interactions. The approved draft supplies only the append operation and its new output.
    const baseline = [...tests, ...plan.cases.filter(({ ruleId }) => !ruleIds.has(ruleId))].map(({ steps }) => {
      const stop = steps.findIndex((step) => isAppendInput(step) || step.action === 'download');
      return stop < 0 ? steps : steps.slice(0, stop);
    }).find((steps) => {
      const outline = steps.findIndex(({ action, value }) => action === 'fill' && value.split(/\r?\n/u).every((line) => /^.+?\s*\|\s*.+$/u.test(line.trim())));
      if (outline >= 0) return steps.slice(outline + 1).some(({ action }) => action === 'click');
      return steps.some(({ action, target, value }, index) => action === 'fill' &&
        (slideHeadingFieldName.test(target.name) || bodyFieldName.test(target.name)) && steps.slice(index + 1).some((step) => {
          const preview = slidePreviewText(step);
          return preview && !preview.pageCount && matchesPreviewInput(value, preview.witness.value);
        }));
    });
    if (!baseline) continue;
    const modelDeck = tests[0].steps.find(({ action, deck }) => action === 'download' && deck)?.deck;
    const headingTarget = { by: 'testid', role: '', name: headingTestId };
    const bodyTarget = { by: 'testid', role: '', name: bodyTestId };
    tests[0].steps = [...baseline,
      { action: 'fill', target: { by: 'label', role: '', name: inputLabel }, value: command },
      { action: 'hidden', target: headingTarget, value: '' },
      { action: 'hidden', target: bodyTarget, value: '' },
      { action: 'click', target: { by: 'role', role: 'button', name: applyLabel }, value: '' },
      ...previewTextSteps(headingTestId, heading), ...previewTextSteps(bodyTestId, body),
      { action: 'download', target: exportStep.target, value: fileName, ...(modelDeck ? { deck: modelDeck } : {}) },
    ];
  }
}

function behaviorSequence(steps) {
  const sampleIds = new Map();
  const echoes = (text) => {
    if (sampleIds.has(text)) return { sample: sampleIds.get(text) };
    const samples = [...sampleIds.keys()].filter((item) => item.length > 1).sort((left, right) => right.length - left.length);
    if (!samples.length) return text;
    const occurrences = new RegExp(samples.map((item) => {
      const literal = RegExp.escape(item);
      return /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(item) ? literal
        : `(?<![\\p{L}\\p{N}_.])${literal}(?![\\p{L}\\p{N}_.])`;
    }).join('|'), 'gu');
    const segments = [];
    let end = 0;
    for (const match of text.matchAll(occurrences)) {
      segments.push(text.slice(end, match.index), { sample: sampleIds.get(match[0]) });
      end = match.index + match[0].length;
    }
    return segments.length ? [...segments, text.slice(end)] : text;
  };
  const behavior = steps.filter(({ action, target, previewTextChange }, index) => {
    if (previewTextChange?.startsWith('before-')) return false;
    const next = steps[index + 1];
    return !(action === 'visible' && next?.action === 'text' && JSON.stringify(target) === JSON.stringify(next.target));
  });
  return JSON.stringify(behavior.map(({ previewTextChange, ...step }) => {
    const { action, value, target } = step;
    if (action === 'fill') {
      if (value.trim() && !sampleIds.has(value)) sampleIds.set(value, sampleIds.size);
      const textbox = target.by === 'label' || (target.by === 'role' && target.role === 'textbox');
      return { ...step, value: sampleIds.has(value) ? { sample: sampleIds.get(value) } : value,
        target: textbox ? { by: 'label', role: '', name: target.name } : target };
    }
    if (!['text', 'value', 'visible', 'hidden'].includes(action)) return step;
    return { ...step, value: action === 'text' || action === 'value' ? echoes(value) : value,
      target: target.by === 'text' ? { ...target, name: echoes(target.name) } : target };
  }));
}

const changesPage = ({ action }) => ['fill', 'click', 'select', 'press'].includes(action);
const checksPage = ({ action }) => ['visible', 'text', 'value', 'checked', 'hidden', 'clock'].includes(action);

function bindLivePreviewObservation(check) {
  const before = new Map();
  const after = new Map();
  let edit;
  for (const [index, step] of check.steps.entries()) {
    const { action, target, value } = step;
    if (changesPage(step) || action === 'download') edit = action === 'fill' ? index : undefined;
    if (edit === undefined || !['text', 'visible'].includes(action)) continue;
    const expected = action === 'text' ? value.trim() : target.name;
    const namedHeading = target.by === 'role' && target.role === 'heading' && target.name === expected;
    if (!(namedHeading || (action === 'text' && target.by === 'testid')) || !matchesPreviewInput(check.steps[edit].value, expected)) continue;
    const next = check.steps[index + 1];
    if (action === 'visible' && next?.action === 'text' && next.value.trim() === expected &&
      JSON.stringify(next.target) === JSON.stringify(target)) continue;
    before.set(edit, { action: 'hidden', target, value: expected, previewTextChange: 'before-input' });
    after.set(index, { action: 'text', target, value: expected, previewTextChange: 'after-input' });
    edit = undefined;
  }
  if (!before.size) return false;
  check.steps = check.steps.flatMap((step, index) => {
    if (before.has(index)) return [before.get(index), step];
    if (after.has(index)) return [after.get(index)];
    const next = after.get(index + 1);
    if (step.action === 'visible' && next && JSON.stringify(step.target) === JSON.stringify(next.target)) return [];
    return [step];
  });
  return true;
}

function bindVisibleInitialState(check) {
  const firstInteraction = check.steps.findIndex((step) => changesPage(step) || step.action === 'download');
  const index = check.steps.findIndex(({ action, target, value }, position) => {
    if (firstInteraction >= 0 && position >= firstInteraction) return false;
    const text = (target.by === 'testid' || (target.by === 'role' && target.role === 'heading')) &&
      ((action === 'text' && value.trim()) || (action === 'visible' && target.by === 'role'));
    const controlState = ['value', 'checked'].includes(action) && (target.by === 'label' || target.by === 'role');
    return Boolean(text || controlState);
  });
  if (index < 0) return false;
  const { target, action } = check.steps[index];
  const previous = check.steps[index - 1];
  if (action !== 'visible' && !(previous?.action === 'visible' && JSON.stringify(previous.target) === JSON.stringify(target))) {
    check.steps.splice(index, 0, { action: 'visible', target, value: '' });
  }
  return true;
}

function declaredFormControls(feature) {
  const prefix = /^[^。；：]{0,12}表单\s*(?:包含|包括|提供|[:：])\s*/u.exec(feature);
  if (!prefix) return [];
  const body = feature.slice(prefix[0].length).replace(/[。.]$/u, '').trimEnd();
  const declaration = /[「“]([^」”]+)[」”]\s*(文本框|输入框|下拉框|按钮)(?:[（(]([^；，。;,.）)]+)[）)])?/gu;
  const parts = [...body.matchAll(declaration)];
  if (parts.length === 0 || parts[0].index !== 0) return [];
  const role = { 文本框: 'textbox', 输入框: 'textbox', 下拉框: 'combobox', 按钮: 'button' };
  const controls = [];
  for (const [position, part] of parts.entries()) {
    const [text, name, control, choices] = part;
    const end = part.index + text.length;
    const next = parts[position + 1];
    if (next ? !/^\s*[，、]?\s*(?:和|以及|及)?\s*$/u.test(body.slice(end, next.index)) : end !== body.length) return [];
    const options = choices?.split(/[\/／、]/u).map((choice) => choice.trim()) ?? [];
    if (choices && (control !== '下拉框' || options.length < 2 || options.some((choice) => !choice))) return [];
    controls.push({ target: { by: 'role', role: role[control], name }, options });
  }
  return controls;
}

function bindDeclaredForm(check, controls) {
  const firstInteraction = check.steps.findIndex((step) => changesPage(step) || step.action === 'download');
  const beforeInteraction = check.steps.slice(0, firstInteraction < 0 ? check.steps.length : firstInteraction);
  const indices = controls.map(({ target: { name, role } }) => beforeInteraction.findIndex(({ action, target }) =>
    action === 'visible' && target.name === name && ((target.by === 'role' && target.role === role) ||
      (target.by === 'label' && role !== 'button'))));
  if (indices.includes(-1)) return false;
  for (const [position, index] of indices.entries()) check.steps[index].target = controls[position].target;
  return true;
}

function bindNamedDropdowns(plan, features) {
  const names = new Set(features.flatMap((feature) => [...feature.matchAll(/[「“]([^」”]+)[」”]\s*下拉框/gu)]
    .filter(([, name]) => !features.some((statement) => statement.includes(name) && /多选|选择多个/u.test(statement)))
    .map(([, name]) => name)));
  for (const { steps } of plan.cases) {
    for (const step of steps) {
      const { action, target } = step;
      if (names.has(target.name) && ((action === 'select' && target.by === 'label') ||
          (['select', 'visible'].includes(action) && target.by === 'role' && target.role === 'listbox'))) {
        step.target = { ...target, by: 'role', role: 'combobox' };
      }
    }
  }
}

function requireRecordActionTarget(plan, scope) {
  const repeated = /(?:每(?:一)?(?:条|个)(?:报名)?(?:记录|名单项|列表项)|(?:列表)?每(?:一)?行)[^「“。；，,\n]{0,24}?(?:[「“]([^」”]+)[」”]|((?:取消|撤销)报名|删除|移除))(?=\s*(?:按钮|并|以|[。；，,]|$))/gu;
  const names = new Set(scope.flatMap((statement) => [...statement.matchAll(repeated)].map(([, quoted, unquoted]) => quoted ?? unquoted)));
  const activates = ({ action, value }) => action === 'click' || (action === 'press' && /^(?:Enter|Space| )$/u.test(value));
  for (const { steps } of plan.cases) {
    const ambiguous = steps.find((step) => activates(step) && names.has(step.target.name));
    if (ambiguous) throw new Error(`The ${ambiguous.target.name} action appears on each record. Target the specific record in the case with a unique accessible name or data-testid, then verify the result for that record.`);
  }
  for (const name of names) {
    if (!/取消|删除|移除|撤销/u.test(name)) continue;
    const witnessed = plan.cases.some(({ ruleId, title, steps }) => {
      const rule = plan.rules.find(({ id }) => id === ruleId);
      const dedicated = `${title} ${rule?.description ?? ''}`.includes(name);
      return steps.some((step, position) => {
        if (!activates(step) || (!dedicated && !step.target.name.includes(name))) return false;
        const prior = steps.slice(0, position);
        const following = steps.slice(position + 1);
        const nextAction = following.findIndex(changesPage);
        const result = nextAction < 0 ? following : following.slice(0, nextAction);
        const samples = new Set(prior.filter(({ action }) => action === 'fill' || action === 'select').map(({ value }) => value.trim()).filter(Boolean));
        const priorRecords = prior.filter(({ action, target }) => action === 'visible' &&
          ((target.by === 'text' && samples.has(target.name)) ||
            (target.by === 'role' && ['listitem', 'row'].includes(target.role)) ||
            (target.by === 'testid' && /row|record|entry|记录/iu.test(target.name))))
          .map(({ target }) => JSON.stringify(target));
        const observed = (action, target) => result.some((check) => check.action === action && JSON.stringify(check.target) === target);
        return priorRecords.some((removed) => observed('hidden', removed) &&
          priorRecords.some((retained) => retained !== removed && observed('visible', retained)));
      });
    });
    if (!witnessed) throw new Error(`The ${name} case must identify two visible records before the action, activate the intended record's control, and confirm that record is hidden while the other stays visible. Use exact entered record text or stable row IDs.`);
  }
}

function slidePreviewText(step) {
  const { action, target, value } = step;
  const heading = target.by === 'role' && target.role === 'heading';
  const stable = target.by === 'testid' && /slide|preview|page|页|幻灯片|预览|标题|正文/iu.test(target.name);
  if (!(heading || stable) || (action !== 'text' && !(action === 'visible' && heading))) return null;
  const expected = action === 'text' ? value.trim() : target.name;
  if (!expected || (heading && target.name !== expected)) return null;
  const pageCount = /(?:slide|page).{0,16}(?:count|number|indicator|total)|页(?:码|数)|第\s*\d|\d+(?:\s*\/\s*\d+)?\s*(?:页|slides?)/iu.test(`${target.name} ${expected}`);
  return { witness: { action: 'text', target, value: expected }, pageCount };
}

const pageCountWords = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const initialPageCount = /(?:预置|显示|展示|包含|共|\b(?:shows?|displays?|contains?|starts? with))\s*(\d{1,2}|[一二两三四五六七八九十]|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:页|slides?\b|pages?\b)/iu;
const renderedPageTotal = /(?:^|共(?:计)?|总(?:共|计)|\btotal(?: of)?\s*|[/／])\s*(\d{1,2}|[一二两三四五六七八九十]|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:页|slides?\b|pages?\b)\s*$/iu;
const pageCountNumber = (token) => token === undefined ? undefined : pageCountWords[token.toLowerCase()] ?? Number(token);

function bindPptxInitialState(check, feature) {
  const beforeOperation = check.steps.findIndex((step) => changesPage(step) || step.action === 'download');
  const candidates = check.steps.slice(0, beforeOperation < 0 ? check.steps.length : beforeOperation)
    .map((step, index) => ({ ...slidePreviewText(step), index })).filter(({ witness }) => witness);
  const expectsPageCount = /(?:[二三四五六七八九十两\d][^。；，;\n]{0,6}页)|\b(?:two|three|four|\d+)[ -]+(?:pages|slides)\b/iu.test(feature);
  if (!candidates.some(({ pageCount }) => !pageCount) || (expectsPageCount &&
      !candidates.some(({ pageCount, witness }) => pageCount && (/\d/u.test(witness.value) || renderedPageTotal.test(witness.value))))) return false;
  const approvedTotal = pageCountNumber(initialPageCount.exec(feature.split(/[。；;\n]/u)[0])?.[1]);
  if (approvedTotal !== undefined) {
    const totals = candidates.filter(({ pageCount }) => pageCount)
      .map(({ witness }) => pageCountNumber(renderedPageTotal.exec(witness.value)?.[1])).filter((total) => total !== undefined);
    if (!totals.length || totals.some((total) => total !== approvedTotal)) {
      throw new Error(`The confirmed initial preview has ${approvedTotal} slides. Assert that total before the first interaction.`);
    }
  }
  for (const { index, witness } of candidates) check.steps[index] = { ...witness, previewTextChange: 'initial-state' };
  return true;
}

function bindPptxNavigation(check) {
  for (const [index, step] of check.steps.entries()) {
    if (!['click', 'select', 'press'].includes(step.action) || !/页|幻灯片|slide|page/iu.test(step.target.name)) continue;
    const after = check.steps.slice(index + 1);
    const nextAction = after.findIndex((item) => changesPage(item) || item.action === 'download');
    const results = nextAction < 0 ? after : after.slice(0, nextAction);
    const witnessIndex = results.findIndex((item) => {
      const output = slidePreviewText(item);
      return output && !output.pageCount;
    });
    if (witnessIndex < 0) continue;
    const { witness } = slidePreviewText(results[witnessIndex]);
    check.steps[index + 1 + witnessIndex] = { ...witness, previewTextChange: 'after-navigation' };
    check.steps.splice(index, 0, { ...witness, action: 'hidden', previewTextChange: 'before-navigation' });
    return true;
  }
  return false;
}

function requireConfirmedFeatureCoverage(plan, confirmedDraft, appendScenarios) {
  const initialStateRules = new Set();
  const owners = new Map();
  for (const { featureIndex, ruleId } of plan.featureCoverage) {
    const owner = owners.get(ruleId);
    if (owner !== undefined && owner !== featureIndex) throw new Error('Each confirmed feature needs a dedicated rule with its own observed behavior. Do not share a rule across features.');
    owners.set(ruleId, featureIndex);
  }
  const allObservedSequences = new Map();
  const featureSequences = [];
  for (const [index, feature] of confirmedDraft.features.entries()) {
    const rules = plan.featureCoverage.filter(({ featureIndex }) => featureIndex === index).map(({ ruleId }) => ruleId);
    const checks = plan.cases.filter(({ ruleId }) => rules.includes(ruleId));
    if (!checks.length) throw new Error(`Confirmed feature ${index + 1} needs a featureCoverage entry linked to an executable rule and case.`);
    const formControls = declaredFormControls(feature);
    const gameCovered = coversPlatformGameplay(feature) && checks.some(({ steps }) => steps.some(({ action }) => action === platformGameDelivery.action));
    if (appendInstruction.test(feature) && plan.delivery === 'pptx') {
      const literal = /[「“]((?:追加|添加|新增)\s*一页\s*[:：][^」”]+)[」”]/u.exec(feature)?.[1].trim();
      const scenario = appendScenarios.find(({ featureIndex }) => featureIndex === index);
      const verifiedExportAfterAppend = checks.some(({ steps }) => {
        const download = steps.findIndex(({ action }) => action === 'download');
        return download >= 0 && observedAppend(steps.slice(0, download), literal, scenario);
      });
      if (!verifiedExportAfterAppend) throw new Error(`Confirmed feature ${index + 1} needs a case that fills the append input, applies it, checks changed visible preview text, then downloads that updated deck.`);
    } else if (pptxExportFeature.test(feature)) {
      if (plan.delivery !== 'pptx' || !checks.some(({ steps }) => steps.some(({ action }) => action === 'download'))) {
        throw new Error(`Confirmed feature ${index + 1} needs an actual PPTX download check.`);
      }
    } else if (initialStateFeature.test(feature)) {
      for (const check of checks) {
        if (plan.delivery === 'pptx' ? bindPptxInitialState(check, feature) : bindVisibleInitialState(check)) initialStateRules.add(check.ruleId);
      }
      if (!checks.some(({ ruleId }) => initialStateRules.has(ruleId))) {
        throw new Error(`Confirmed feature ${index + 1} needs a concrete assertion of the initial visible state, such as the preset count, displayed content or control value before any interaction.`);
      }
    } else if (plan.delivery === 'pptx' && livePreviewFeature.test(feature) && editingChangesPreview.test(feature)) {
      if (!checks.map(bindLivePreviewObservation).some(Boolean)) {
        throw new Error(`Confirmed feature ${index + 1} needs a changed input followed by its exact rendered slide text or a literal line under a stable test ID or heading. A live preview does not need a Generate click.`);
      }
    } else if (plan.delivery === 'pptx' && livePreviewFeature.test(feature) && navigatesSlides.test(feature)) {
      if (!checks.map(bindPptxNavigation).some(Boolean)) {
        throw new Error(`Confirmed feature ${index + 1} needs a real navigation action followed by visible slide content after navigation.`);
      }
    } else if (formControls.length > 0) {
      for (const check of checks) {
        if (bindDeclaredForm(check, formControls)) initialStateRules.add(check.ruleId);
      }
      if (!checks.some(({ ruleId }) => initialStateRules.has(ruleId))) {
        throw new Error(`Confirmed feature ${index + 1} needs a visible check for each declared form control before interacting: ${formControls.map(({ target }) => target.name).join(', ')}.`);
      }
      for (const { target: control, options } of formControls) {
        const missing = options.filter((option) => !plan.cases.some(({ steps }) => steps.some(({ action, target, value }) =>
          action === 'select' && target.name === control.name && value === option && (target.by === 'label' || target.role === control.role))));
        if (missing.length) throw new Error(`Confirmed feature ${index + 1} needs executable selection of declared ${control.name} options: ${missing.join(', ')}.`);
      }
    } else if (!gameCovered && !checks.some(({ steps }) => steps.some((step, position) => changesPage(step) && steps.slice(position + 1).some(checksPage)))) {
      throw new Error(`Confirmed feature ${index + 1} needs its own observable behavior; an export-only check does not verify it.`);
    }
    const sequences = new Set(checks.map(({ steps }) => behaviorSequence(steps)));
    for (const sequence of sequences) allObservedSequences.set(sequence, (allObservedSequences.get(sequence) ?? 0) + 1);
    featureSequences.push(sequences);
  }
  const copied = featureSequences.findIndex((sequences) => [...sequences].every((sequence) => allObservedSequences.get(sequence) > 1));
  if (copied >= 0) throw new Error(`Confirmed feature ${copied + 1} needs distinct executable steps. Every test duplicates another confirmed feature's behavior.`);
  if (plan.featureCoverage.some(({ featureIndex }) => featureIndex >= confirmedDraft.features.length)) {
    throw new Error('A featureCoverage entry references a feature outside the confirmed draft.');
  }
  return initialStateRules;
}

function approvedPptxActions(steps, appendScenarios, outlineScenarios) {
  const pending = new Map();
  const slides = [];
  let generatedAt;
  for (const [index, { action, target, value }] of steps.entries()) {
    if (action === 'fill' && (target.by === 'label' || (target.by === 'role' && target.role === 'textbox')) &&
        appendScenarios.some(({ inputLabel }) => inputLabel === target.name)) {
      pending.set(target.name, appendixSlide.exec(value));
    }
    if (action !== 'click' || target.by !== 'role' || target.role !== 'button') continue;
    if (outlineScenarios.some(({ button }) => button === target.name)) {
      slides.length = 0;
      pending.clear();
      generatedAt = index;
    }
    const append = appendScenarios.find(({ applyLabel, inputLabel }) => applyLabel === target.name && pending.has(inputLabel));
    if (!append) continue;
    const content = pending.get(append.inputLabel);
    pending.delete(append.inputLabel);
    if (content) slides.push({ heading: content[1], description: content[2] });
  }
  return { slides, generatedAt };
}

function useSinglePptxExportAction(plan, requiresVisibleFilename) {
  if (plan.delivery !== 'pptx') return;
  for (const check of plan.cases) {
    check.steps = check.steps.filter(({ action, target }, index, steps) => {
      const following = steps[index + 1];
      if (!requiresVisibleFilename && action === 'visible' && target.by === 'text' &&
          steps.slice(0, index).some((step) => step.action === 'download' && step.value === target.name)) return false;
      return !(action === 'click' && target.by === 'role' && target.role === 'button' && following?.action === 'download' &&
        following.target.by === 'role' && following.target.role === 'button' && following.target.name === target.name);
    });
    if (check.steps.length === 1 && check.steps[0].action === 'download') {
      check.steps.unshift({ action: 'visible', target: check.steps[0].target, value: '' });
    }
  }
}

const plainBodyLines = /(?:正文|要点).{0,18}(?:按行|逐行|分行|换行|每行)|(?:每行|一行).{0,14}(?:一个要点|一条要点)|\b(?:body|bullets?).{0,32}(?:line breaks|split into lines|each line|separate lines)|\bone bullet per line\b/iu;
const bodyFieldName = /正文|要点|\b(?:body|bullets?)\b/iu;
const slideHeadingFieldName = /(?:该页|本页|每页|当前页|幻灯片|页面).{0,4}标题|\b(?:slide|page)\s+(?:title|heading)\b/iu;
const paragraphJoin = /(?:逗号|分号).{0,14}(?:连接|拼接|合并)|(?:连接|拼接|合并).{0,14}(?:逗号|分号)|\bjoin.{0,16}(?:semicolon|comma)/iu;
const numberedSlide = /第\s*(\d+)\s*页|\b(?:slide|page)[- _]?(\d+)\b/iu;
const moveBetweenSlides = /上一页|下一页|(?:添加|新增|追加|新建)(?:一|新)?(?:页|幻灯片)|\b(?:next|previous|add|insert|new)\s+(?:slide|page)\b/iu;
const startsOnFirstSlide = /(?:默认|初始|首次|一开始)\s*(?:就|会|先)?\s*(?:自动)?\s*(?:选中|打开|显示|预览|位于)?\s*(?:第\s*1\s*页|第一页)|\b(?:default|initially|starts?)\b.{0,18}\bfirst (?:slide|page)\b/iu;
const exportFollowsPageOrder = /(?:按|依照).{0,32}(?:页序|顺序)|\b(?:preserve|follow|in)\b.{0,20}\b(?:slide|page) order\b/iu;

function explicitParagraphJoin(statements) {
  return statements.flatMap((statement) => statement.split(/[，,。；;!?！？\n]/u)).some((clause) => {
    const join = paragraphJoin.exec(clause);
    if (!join) return false;
    return !/(?:不(?:要|得|应|必|用|可|能|支持|允许|再|使用)?|禁止|避免|无需|\b(?:no|not|never|without))[^，,。；;]{0,16}$/iu.test(clause.slice(0, join.index));
  });
}

function editedSlides(steps, initialPage) {
  const edits = new Map();
  let page = initialPage ?? Symbol('initial-slide');
  for (const { action, target, value } of steps) {
    if (action === 'click' || action === 'select') {
      const number = numberedSlide.exec(action === 'select' ? value : target.name);
      if (number) page = Number(number[1] ?? number[2]);
      else if (moveBetweenSlides.test(target.name)) page = Symbol('changed-slide');
      else if (/删除(?:本|当前)?页|\b(?:delete|remove)\s+(?:the\s+)?(?:current\s+)?(?:slide|page)\b/iu.test(target.name)) {
        edits.delete(page);
        page = Symbol('after-deletion');
      }
    }
    if (action !== 'fill') continue;
    const headingField = slideHeadingFieldName.test(target.name);
    if (!headingField && !bodyFieldName.test(target.name)) continue;
    const edit = edits.get(page) ?? {};
    if (headingField) edit.heading = value.trim();
    else edit.paragraphs = value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    edits.set(page, edit);
  }
  return [...edits.entries()];
}

function matchesSlideParagraphs(slide, paragraphs) {
  return slide.paragraphs ? JSON.stringify(slide.paragraphs) === JSON.stringify(paragraphs)
    : ['\n', '；', '； ', ';', '; '].some((separator) => slide.description === paragraphs.join(separator));
}

function bindPptxBodyParagraphs(plan, confirmedDraft) {
  if (plan.delivery !== 'pptx' || !confirmedDraft) return;
  const statements = [confirmedDraft.goal, ...confirmedDraft.features, ...confirmedDraft.assumptions];
  if (!statements.some((statement) => plainBodyLines.test(statement)) || explicitParagraphJoin(statements)) return;
  const initialPage = statements.some((statement) => startsOnFirstSlide.test(statement)) ? 1 : undefined;
  const preserveOrder = statements.some((statement) => /导出|下载|pptx|\b(?:export|download)\b/iu.test(statement) && exportFollowsPageOrder.test(statement));
  for (const { steps } of plan.cases) {
    for (const [index, step] of steps.entries()) {
      if (step.action !== 'download') continue;
      const matched = new Set();
      const numberedPositions = [];
      for (const [page, { heading, paragraphs }] of editedSlides(steps.slice(0, index), initialPage)) {
        if (!(paragraphs?.length >= 2)) continue;
        const matches = step.deck?.slides.filter((slide) => !matched.has(slide) && (!heading || slide.heading === heading) &&
          matchesSlideParagraphs(slide, paragraphs)) ?? [];
        if (matches.length !== 1) {
          throw new Error(`The PPTX check must identify the edited slide${heading ? ` “${heading}”` : ''} and its exact body lines in order under deck.slides[].paragraphs. Keep all other slides and punctuation.`);
        }
        const [slide] = matches;
        delete slide.description;
        slide.paragraphs = paragraphs;
        matched.add(slide);
        if (typeof page === 'number') numberedPositions.push({ page, index: step.deck.slides.indexOf(slide) });
      }
      numberedPositions.sort((left, right) => left.page - right.page);
      if (preserveOrder && numberedPositions.some(({ index }, position) => position && index <= numberedPositions[position - 1].index)) {
        throw new Error('The exported deck must retain the confirmed relative slide order of the edited numbered pages. Any cover is separate.');
      }
    }
  }
}

function bindPptxOutlineChecks(plan, requestText, previousPlan, scopedTitleSources, confirmedDraft, appendScenarios, outlineScenarios) {
  if (plan.delivery !== 'pptx') return;
  const titleSources = new Set();
  for (const source of scopedTitleSources) {
    const name = normalizeRequestText(source.name);
    const quote = normalizeRequestText(source.quote);
    if (quote.includes(name) && requestText.includes(quote)) titleSources.add(name);
  }
  if (titleSources.size > 1) return pptxMetadataLimit;
  const priorOutlineCheck = previousPlan?.cases?.some(({ steps }) => steps.some(({ action, deck }) => action === 'download' && deck));
  const explicitNoCover = /\b(?:no (?:cover|title) slide|without (?:a )?(?:cover|title) slide)\b|不要(?:封面|标题页)|不(?:加|生成)封面|无封面/u.test(requestText);
  const outlineSyntax = /(?:heading|title|标题)\s*\|\s*(?:description|body|描述|正文)/u.test(requestText);
  const addsCover = /\b(?:add|include|insert)\s+(?:a |an |one )?(?:cover|title) slide\b|(?:添加|加上)封面/u.test(requestText);
  const bindOutline = (explicitNoCover && outlineSyntax) || (!confirmedDraft && priorOutlineCheck && !addsCover);
  for (const { steps } of plan.cases) {
    for (const [index, step] of steps.entries()) {
      if (step.action !== 'download') continue;
      const beforeDownload = steps.slice(0, index);
      const approved = approvedPptxActions(beforeDownload, appendScenarios, outlineScenarios);
      const observed = confirmedDraft && !appendScenarios.length ? observedAppend(beforeDownload) : undefined;
      const appended = approved.slides;
      if (observed?.literal) appended.push({ heading: observed.literal[1], description: observed.literal[2] });
      if (!bindOutline && !appended.length && !observed) continue;
      const inputSteps = beforeDownload.slice(0, approved.generatedAt ?? beforeDownload.length).filter((action) => action.action === 'fill' && (!confirmedDraft ||
        !(isAppendInput(action) || appendScenarios.some(({ inputLabel }) => action.target.name === inputLabel))));
      const inputs = new Map(inputSteps.map((input) => [JSON.stringify(input.target), input]));
      const outline = [...inputs.values()].findLast(({ value }) => {
        const lines = value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
        return lines.length && lines.every((line) => /^.+?\s*\|\s*.+$/u.test(line));
      });
      if (!outline && bindOutline) throw new Error('Fill the Heading | Description outline in the same case before each PowerPoint download.');
      if (!outline) {
        if (!step.deck) throw new Error('The download after applying an instruction must specify ordered PPTX slide content.');
        if (appended.length) {
          const original = step.deck.slides.slice(0, -appended.length);
          const actualAppend = step.deck.slides.slice(-appended.length);
          const edits = editedSlides(beforeDownload.filter((action) => action.action !== 'fill' || inputSteps.includes(action)))
            .map(([, edit]) => edit).filter(({ heading, paragraphs }) => heading || paragraphs?.length);
          const retained = edits.length > 0 && edits.every(({ heading, paragraphs }) => {
            const index = original.findIndex((slide) => (!heading || slide.heading === heading) &&
              (!paragraphs?.length || matchesSlideParagraphs(slide, paragraphs)));
            if (index < 0) return false;
            original.splice(index, 1);
            return true;
          });
          if (!retained || actualAppend.length !== appended.length || actualAppend.some(({ heading, description, paragraphs }, position) =>
            heading !== appended[position].heading || (paragraphs ? paragraphs.length !== 1 || paragraphs[0] !== appended[position].description
              : description !== appended[position].description))) {
            throw new Error('The downloaded deck must retain a page edited in the case and end with the exact appended content in order.');
          }
        } else if (!observed.values.every((value) => step.deck.slides.some(({ heading, description, paragraphs }) =>
          value === heading || value === description || paragraphs?.includes(value)))) {
          throw new Error('The checked updated preview text must also occur in the planned downloadable PowerPoint content.');
        }
        continue;
      }
      const slides = outline.value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => {
        const split = line.indexOf('|');
        return { heading: line.slice(0, split).trim(), description: line.slice(split + 1).trim() };
      });
      slides.push(...appended);
      if ((!bindOutline && appended.length) || (observed && !observed.literal)) {
        if (!step.deck) throw new Error('The download after applying an instruction must specify ordered PPTX slide content, including any proposed cover.');
        if (appended.length) {
          const leading = step.deck.slides.length - slides.length;
          const expected = step.deck.slides.slice(leading);
          if (leading < 0 || leading > 1 || (addsCover && leading !== 1) || (explicitNoCover && leading !== 0) || expected.some(({ heading, description, paragraphs }, position) =>
            heading !== slides[position].heading || (paragraphs ? paragraphs.length !== 1 || paragraphs[0] !== slides[position].description : description !== slides[position].description))) {
            throw new Error('The downloaded slides must preserve and match the appended outline in order, after any proposed cover.');
          }
        } else if (!observed.values.every((value) => step.deck.slides.some(({ heading, description, paragraphs }) =>
          value === heading || value === description || paragraphs?.includes(value)))) {
          throw new Error('The checked updated preview text must also occur in the planned downloadable PowerPoint content.');
        }
        continue;
      }
      const checksTitle = /\bmetadata\b|元数据/u.test(requestText) ||
        previousPlan?.cases?.some(({ steps }) => steps.some(({ deck }) => deck?.title));
      const otherFields = [...inputs.values()].filter((input) => input !== outline && input.value.trim());
      if (checksTitle && otherFields.length > 1) return pptxMetadataLimit;
      const title = otherFields[0]?.value.trim();
      if (checksTitle && !title) throw new Error('Fill the title field before downloading the PPTX so the file metadata can be checked.');
      step.deck = { slides, ...(title && checksTitle ? { title } : {}) };
    }
  }
}

function readClockRequirement(clause, scope, answers, selectedTrigger) {
  const triggerReply = answers.findLast(({ question }) => question?.startsWith(clockTriggerQuestionPrefix));
  const requested = normalizeRequestText(scope?.clockTrigger ?? '');
  const click = observesClick.exec(clause);
  const roleWords = 'button|checkbox|switch|link|radio';
  const clickTarget = click ? clause.slice(click.index + click[0].length).trim() : '';
  const namedRole = new RegExp(`^(${roleWords})\\s+(?:named|labeled|called)\\s+`, 'u').exec(clickTarget);
  const label = readQuotedLabel(clickTarget.slice(namedRole?.[0].length ?? 0));
  const unquoted = clickTarget.split(/[.!?，,。]/u)[0];
  const clockWords = actualClock.exec(unquoted);
  const resultVerb = clockWords && [...unquoted.slice(0, clockWords.index).matchAll(/\s+(?:(?:in order to|so as to|to|should|must|will)\s+)?(?:show|display|record|update|capture)s?\b/gu)].at(-1);
  const triggerText = unquoted.slice(0, resultVerb?.index).trim();
  const named = new RegExp(`^(?<role>${roleWords})\\s+(?:named|labeled|called)\\s+(?<name>.+)$`, 'u').exec(triggerText);
  const typed = new RegExp(`^(?<name>.+?)\\s+(?<role>${roleWords})$`, 'u').exec(triggerText);
  const action = label ? { name: label.name, role: namedRole?.[1] ?? new RegExp(`^\\s+(${roleWords})\\b`, 'u').exec(label.tail)?.[1] }
    : (named ?? typed)?.groups;
  const parsedName = action?.name.trim() ?? '';
  const isLabelPrefix = (name) => name && parsedName.startsWith(name) &&
    /^\s+\S/u.test(parsedName.slice(name.length));
  const disputed = !label && named && isLabelPrefix(requested);
  const triggerAnswer = triggerReply?.answer.trim() ?? '';
  const closing = quoteClosers[triggerAnswer[0]];
  const replyName = closing && triggerAnswer.at(-1) === closing ? triggerAnswer.slice(1, -1).trim() : triggerAnswer;
  if (triggerReply && (!replyName || replyName.length > 120 || /[\r\n]/u.test(replyName))) {
    return { question: `${clockTriggerQuestionPrefix}\n${clockTriggerClausePrefix}${clause}\n请仅回复控件上显示的名称，最长 120 字。` };
  }
  const confirmedTrigger = normalizeRequestText(replyName).trim();
  const resolvedTrigger = confirmedTrigger || selectedTrigger;
  if (disputed && !resolvedTrigger) return { disputedTrigger: { clause, full: parsedName, scope: requested } };
  const requiredClockTrigger = resolvedTrigger || parsedName ||
    (requested && clause.includes(requested) ? requested : triggerText) || undefined;
  const formats = new Map(clockFormats.map((format) => [normalizeRequestText(format), format]));
  const recognized = new RegExp([...formats.keys()].sort((left, right) => right.length - left.length).map(RegExp.escape).join('|'), 'gu');
  const references = (source) => [...source.matchAll(recognized)].map((match) => {
    const [format] = match;
    const at = match.index;
    const prefix = source.slice(0, at);
    const suffix = source.slice(at + format.length);
    const rejected = /\b(?:instead of|rather than|not|no|except|other than|excluding|(?:anything|everything|all)\s+but|in place of|omit|(?:do not|don't|never)\s+(?:use|choose|show|display))\s+(?:(?:the|any)\s+)?["'「“]?\s*$|(?:而非|不要|不用|代替|除了)\s*[「“]?\s*$/u.test(prefix) ||
      /^["'」”]?\s+(?:is|was)\s+not\b|^[」”]?\s*(?:不需要|不用|不要)/u.test(suffix);
    return { format: formats.get(format), rejected };
  });
  const triggerAt = click && click.index + click[0].length;
  const actionLength = label ? (namedRole?.[0].length ?? 0) + label.length : triggerText.length;
  const outputClause = click ? `${clause.slice(0, triggerAt)} ${clause.slice(triggerAt + actionLength)}` : clause;
  const clockPlacements = [...outputClause.matchAll(/\b(?:(?:in|inside|within|and|both)\s+)(?:the\s+)?(?:(?:page|app|application|site|document|global)\s+)*(header|footer)\b/gu)]
    .map((match) => ({ region: match[1], absent: /\b(?:not|never|except|excluding|rather than|instead of)\s*$/u.test(outputClause.slice(0, match.index)) }))
    .filter(({ region }) => clockRegions.includes(region));
  const candidates = [...new Set(references(outputClause).filter(({ rejected }) => !rejected).map(({ format }) => format))];
  const clockAnswer = answers.findLast(({ question }) => question?.startsWith(clockFormatQuestionPrefix))?.answer ?? '';
  const reply = normalizeRequestText(clockAnswer).trim();
  const ending = '(?:\\s+format)?(?:\\s*[,，]?\\s+please)?[.。!！]*$';
  const formatLiteral = (format) => `(?:the\\s+)?["'「“]?${RegExp.escape(normalizeRequestText(format))}["'」”]?`;
  const direct = candidates.find((format) => {
    const choice = `^(?:(?:(?:please|i)\\s+)?(?:use|choose|select|prefer|want|go with)\\s+|(?:请)?(?:使用|选择|用|我选)\\s*)?${formatLiteral(format)}`;
    if (new RegExp(`${choice}${ending}`, 'u').test(reply)) return true;
    return candidates.some((other) => other !== format && new RegExp(
      `${choice}(?:\\s+format)?\\s+(?:instead of|rather than)\\s+${formatLiteral(other)}${ending}`, 'u').test(reply));
  });
  const excludedFormat = candidates.find((format) => new RegExp(
    `^(?:please\\s+)?(?:(?:use\\s+)?(?:anything|everything|all)\\s+but\\s+|(?:either\\s+)?(?:except|excluding|other than)\\s+|(?:do not|don't|never)\\s+use\\s+|not\\s+|(?:请)?(?:不用|不要|除了)\\s*)${formatLiteral(format)}${ending}`,
    'u').test(reply));
  const confirmed = direct ? [direct] : excludedFormat ? candidates.filter((format) => format !== excludedFormat) : [];
  if (candidates.length > 1 && confirmed.length !== 1) {
    return { question: `${clockFormatQuestionPrefix}\n${clockTriggerClausePrefix}${clause}\n可以直接回复完整格式，例如 HH:mm:ss。` };
  }
  const requiredClockFormat = candidates.length > 1 ? confirmed[0] : candidates[0];
  const triggerName = RegExp.escape(requiredClockTrigger ?? '');
  const clockTriggerGroup = Boolean(requiredClockTrigger &&
    new RegExp(`\\b(?:checking|ticking|selecting)\\s+${triggerName}\\b`, 'u').test(clause));
  const actionQuote = normalizeRequestText(scope?.clockTriggerQuote ?? '');
  const triggerEvidence = actionQuote && clause.includes(actionQuote) ? actionQuote : '';
  const requiredClockRole = action?.role ?? (requiredClockTrigger && (
    new RegExp(`(?:^|[^\\p{L}\\p{N}])${triggerName}["'」”]?\\s+(${roleWords})\\b`, 'u').exec(triggerEvidence)?.[1] ??
    new RegExp(`\\b(${roleWords})\\s+(?:named\\s+|labeled\\s+)?["'「“]?${triggerName}(?=$|[^\\p{L}\\p{N}])`, 'u').exec(triggerEvidence)?.[1]));
  return { requiredClockFormat, requiredClockTrigger, requiredClockRole, clockTriggerGroup, clockPlacements };
}

function readSharedCountRelations(text, peers, isolatedPeers) {
  if (!peers) return { effects: [], unresolved: false, qualifiers: [] };
  const quotes = peers.allowedSharedCounts.filter(({ quote }) => text.includes(normalizeRequestText(quote)));
  const labels = [...new Set([...isolatedPeers, ...quotes.flatMap(({ source, name }) => [source, name])])];
  const clauses = requestClauses(text);
  const effects = [];
  const directClauses = new Set();
  const qualifiers = quotes.flatMap(({ source, name, during, quote, conditionQuote }) => {
    if (!conditionQuote) return [];
    const evidence = normalizeRequestText(quote);
    const qualifier = normalizeRequestText(conditionQuote);
    const operations = during === 'both' ? ['checking', 'clearing'] : [during];
    if (evidence.includes(qualifier) || !operations.some((operation) => sharedCountEffect(evidence, source, name, operation))) return [];
    return clauses.filter((clause) => clause.includes(qualifier)).map((clause) => ({ source, recipient: name, during, effect: quote, clause }));
  });
  let unresolved = false;
  for (const clause of clauses) {
    const mentioned = labels.filter((label) => clause.includes(normalizeRequestText(label)));
    if (mentioned.length < 2) continue;
    const clauseEffects = [];
    for (const source of mentioned) for (const name of mentioned) {
      if (source === name) continue;
      for (const during of ['checking', 'clearing']) {
        const effect = sharedCountEffect(clause, source, name, during);
        if (effect) clauseEffects.push({ source, name, during, effect });
      }
    }
    effects.push(...clauseEffects);
    if (clauseEffects.length) {
      directClauses.add(clause);
      continue;
    }
    const count = '(?:remaining\\s+)?(?:counts?|counter|total)';
    const relationEnd = '(?:\\.(?!\\d)|[!?。！？；;]|$|\\b(?:when|whenever|only if|if|unless)\\b)';
    const amount = '(?:to|by)\\s+[+-]?\\d+(?:\\.\\d+)?(?:\\s+items?)?';
    const endsCountObject = `(?=\\s*(?:${relationEnd}|${amount}\\s*${relationEnd}))`;
    const predicate = `(?:(?:may|can|should|must|will)\\s+(?:also\\s+)?(?:change|update|follow)|(?:also\\s+)?(?:changes|updates|follows))\\b${endsCountObject}`;
    const countPredicate = mentioned.some((name) => {
      const label = RegExp.escape(normalizeRequestText(name));
      return new RegExp(`(?:^|[,，]\\s*)(?:the\\s+)?(?:${label}(?:['’]s)?\\s+${count}|${count}\\s+(?:for|of)\\s+${label})\\s+${predicate}|(?:^|[,，]\\s*)${label}(?:的)?(?:计数|数量)\\s*(?:可以|会|必须|才)\\s*(?:改变|变化|跟随|联动|更新)(?=\\s*(?:[。！？；]|$|(?:为|到)\\s*\\d+\\s*(?:[。！？；]|$)))`, 'u').test(clause);
    });
    const selectionEffect = mentioned.some((source) => mentioned.some((name) => {
      if (source === name) return false;
      const origin = RegExp.escape(normalizeRequestText(source));
      const recipient = RegExp.escape(normalizeRequestText(name));
      const affectedCount = `(?:${count}\\s+(?:for|of)\\s+${recipient}|${recipient}(?:['’]s)?\\s+${count})${endsCountObject}`;
      const wholeList = `${recipient}(?=\\s*${relationEnd})`;
      return new RegExp(`(?:^|[,，]\\s*)(?:uncheck|check|untick|tick|deselect|select|toggl)ing\\s+(?:an? item in\\s+)?${origin}\\s+(?:also\\s+)?(?:changes|affects|updates)\\s+(?:the\\s+)?(?:${affectedCount}|${wholeList})|(?:^|[,，]\\s*)(?:勾选|取消勾选)\\s*${origin}(?:中的项目|的项目)?\\s*(?:时)?\\s*(?:也|才|会)?(?:影响|改变)\\s*${recipient}(?:的?(?:剩余)?(?:计数|数量))?(?=\\s*(?:(?:(?:为|到|增加|减少)\\s*\\d+(?:\\.\\d+)?)?\\s*(?:[。！？]|$)))`, 'u').test(clause);
    }));
    const conditional = /\b(?:if|unless|depending|provided|linked mode|in .{1,35} mode)\b|仅在|除非|模式下/u.test(clause);
    const preservesState = /\b(?:unchanged|unaffected|not (?:change|affect|update|follow))\b|不变|不影响/u.test(clause);
    if ((countPredicate || selectionEffect) && (conditional || !preservesState)) unresolved = true;
  }
  const conditionalClauses = clauses.filter((clause) => !directClauses.has(clause) &&
    /\b(?:only\s+(?:if|when|in)|unless|depends?\s+on|provided\s+that|exception)\b|仅在|仅当|只有|取决于|例外/u.test(clause));
  for (const effect of directClauses) {
    for (const clause of conditionalClauses) {
      if (!qualifiers.some((item) => normalizeRequestText(item.effect) === effect && item.clause === clause)) {
        qualifiers.push({ effect, clause });
      }
    }
  }
  return { effects, unresolved, qualifiers };
}

const checkboxEvidence = /\b(?:checkbox(?:es)?|checklists?|check marks?|checkmarks?|uncheck\w*|untick\w*|unchecked|(?:is|are) checked|checked (?:items?|boxes)|checking (?:an?|any|each|the))\b|复选框|勾选|打勾/iu;

function countRestoreRequest(text, scope, groupedCapacity) {
  const undoTargets = scope.countRestoreTargets.filter(({ quote }) => {
    const evidence = normalizeRequestText(quote);
    return text.includes(evidence) && describesUndo(evidence);
  });
  const restore = [...new Set(undoTargets.map(({ name }) => name))];
  if (restore.length === 1 && restore[0] && text.includes(`data-testid="${normalizeRequestText(restore[0])}"`)) restore[0] = '';
  const { names, quote, selectedQuote, simultaneous } = scope.countIsolation;
  const isolationQuote = normalizeRequestText(quote);
  const relatedSelection = normalizeRequestText(selectedQuote);
  const describesCheckboxes = checkboxEvidence.test(isolationQuote) ||
    (relatedSelection && text.includes(relatedSelection) && checkboxEvidence.test(relatedSelection)) ||
    (!groupedCapacity && checkboxEvidence.test(text));
  const confirmsIsolation = Boolean(isolationQuote && text.includes(isolationQuote) && describesCheckboxes);
  const isolation = confirmsIsolation ? [...new Set(names)] : [];
  const selectionQuote = normalizeRequestText(selectedQuote);
  const unchecked = /\b(?:unchecked|unticked|unselected|(?:not|no longer)\s+(?:checked|ticked|selected))\b|未(?:勾选|选中)/gu;
  const withoutUnchecked = selectionQuote.replace(unchecked, '');
  const requiresUnchecked = withoutUnchecked !== selectionQuote;
  const requiresChecked = /\b(?:checked|ticked|selected|(?:existing|current)\s+selections?)\b|已(?:经)?(?:勾选|选中)|预先(?:勾选|选中)/u.test(withoutUnchecked);
  const mentionsState = requiresChecked || requiresUnchecked ||
    /\b(?:checkbox(?:es)?|check state|selections?)\b|复选框|勾选|选择状态|选中/u.test(selectionQuote);
  let peerSelection = null;
  if (mentionsState && text.includes(selectionQuote)) {
    const mixedState = simultaneous || /\b(?:at the same time|simultaneous\w*|mixed state|both states together)\b|同时|混合状态/u.test(selectionQuote);
    peerSelection = requiresChecked && requiresUnchecked ? (mixedState ? 'mixed' : 'both')
      : requiresChecked ? 'checked' : requiresUnchecked ? 'unchecked' : 'unchanged';
  }
  return { restore, undoTargets, isolation, confirmsIsolation, peerSelection };
}

function namedGroupCapacity(original) {
  if (!/下拉框|下拉选择|\b(?:dropdown|drop-down|select menu)\b/iu.test(original) ||
      !/每\s*(?:个\s*)?(?:班次?|场次?|时段|组|房间).{0,12}(?:最多|上限|限(?:制)?)\s*\d+|\b(?:per|each)\s+(?:shift|slot|session|group|room)\b.{0,18}(?:limit|maximum|up to|\d)/iu.test(original)) return null;
  const choices = /(?:选项\s*(?:是|为)|\b(?:options?|choices?)\s*(?:are|:))\s*([^，。；.;!！?？\n]+)/iu.exec(original)?.[1] ?? '';
  const groups = [...new Set(Array.from(choices.matchAll(/[「“"']([^」”"']+)[」”"']/gu), ([, item]) => item.trim()))];
  const actionName = /(?:点击|按下|\bclick)\s*[「“"']([^」”"']+)[」”"']/iu.exec(original)?.[1];
  return groups.length >= 2 ? { groups, actionName } : null;
}

function requireGroupCapacityProof(plan, { groups, actionName }) {
  const groupNames = groups.map(normalizeRequestText);
  const chosen = (step) => step.action === 'select' && groupNames.includes(normalizeRequestText(step.value));
  const chosenNames = new Set(plan.cases.flatMap(({ steps }) => steps.filter(chosen).map(({ value }) => normalizeRequestText(value))));
  const count = (steps, group) => steps.map(({ action, target, value }) => {
    const text = action === 'text' ? value : action === 'visible' && target.by === 'text' ? target.name : '';
    if (!(normalizeRequestText(text).includes(group) || normalizeRequestText(target.name).includes(group))) return undefined;
    const number = /\d+/u.exec(text)?.[0];
    return number === undefined ? undefined : Number(number);
  }).filter((number) => number !== undefined);
  const isolated = plan.cases.some(({ steps }) => {
    let active;
    return steps.some((step, index) => {
      if (chosen(step)) active = normalizeRequestText(step.value);
      if (!active || step.action !== 'click' || (actionName && step.target.name !== actionName)) return false;
      const after = steps.slice(index + 1);
      const nextAction = after.findIndex((item) => changesPage(item) || item.action === 'download');
      const beforeChecks = steps.slice(0, index);
      const afterChecks = nextAction < 0 ? after : after.slice(0, nextAction);
      const before = count(beforeChecks, active).at(-1);
      const remaining = count(afterChecks, active)[0];
      return typeof before === 'number' && remaining === before - 1 && groupNames.filter((group) => group !== active).every((group) => {
        const peer = count(beforeChecks, group).at(-1);
        return typeof peer === 'number' && count(afterChecks, group)[0] === peer;
      });
    });
  });
  if (chosenNames.size !== groupNames.length || !isolated) {
    throw new Error('Use the real dropdown options and booking control. In the same case, check the selected group uses one place while each other named group retains its capacity; assert the named remaining-place text before and after.');
  }
}

async function runScopeReader(runner, reader, input, readResult, signal) {
  const requests = [input, { ...input, retryInstruction: 'Submit the structured scope with the configured tool immediately. Use empty strings and arrays for absent evidence.' }];
  for (const request of requests) {
    try {
      await runner.run(reader, JSON.stringify(request), { maxTurns: 3, signal });
    } catch (error) {
      if (signal?.aborted || !(error instanceof MaxTurnsExceededError || isIncompleteModelResponse(error))) throw error;
    }
    if (readResult()) return;
  }
}

async function reviewImplicitRemoval(runner, instruction, signal) {
  let intent;
  const record = tool({
    name: 'record_implicit_removal', description: 'Classify whether the user wants an existing feature to disappear.',
    parameters: z.strictObject({ intent: z.enum(['remove', 'change', 'unclear']) }),
    execute: async (result) => { intent = result.intent; return { status: 'recorded' }; },
  });
  const reviewer = new Agent({
    name: 'Independent removal intent reviewer', model, tools: [record],
    modelSettings: { maxTokens: 900, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => intent ? { isFinalOutput: true, finalOutput: 'Removal intent recorded' } : { isFinalOutput: false },
    instructions: 'Classify only from the original user request and their written answers. Use remove only if an existing user-visible feature or control must disappear, be hidden, or stop being available. Use change when a retained feature changes a parameter, count, text, or rule. Keeping the named controls and changing a score increment from one to two is a change. Use unclear when the original request does not decide whether a feature should disappear.',
  });
  await runScopeReader(runner, reviewer, { instruction }, () => intent, signal);
  if (!intent) throw new RunFailure('requirements_analysis_failed', '模型暂未完成移除影响核对。原需求会保留，可以重新运行。');
  return intent;
}

async function reviewUnquotedClockTrigger(runner, instruction, disputedTrigger, signal) {
  let choice;
  const record = tool({
    name: 'resolve_unquoted_clock_trigger', description: 'Identify which literal span is the user-visible clock trigger label.',
    parameters: z.strictObject({ choice: z.enum(['full', 'scope', 'unclear']) }),
    execute: async (value) => { choice = value.choice; return { status: 'recorded' }; },
  });
  const reviewer = new Agent({
    name: 'Unquoted control label reviewer', model, tools: [record],
    modelSettings: { maxTokens: 900, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => choice ? { isFinalOutput: true, finalOutput: 'Label reviewed' } : { isFinalOutput: false },
    instructions: 'Judge only from the original user request. The two supplied candidates are literal spans. Choose scope if the extra words in full describe a different control, position, or context outside the visible label. Choose full if the extra words belong to the label itself. Prefer the user’s language and punctuation over a candidate hint. Choose unclear if the text does not decide between them.',
  });
  await runScopeReader(runner, reviewer, { instruction, ...disputedTrigger }, () => choice, signal);
  return choice === 'full' || choice === 'scope' ? disputedTrigger[choice] : null;
}

async function reviewCountQualifiers(runner, instruction, qualifiers, signal) {
  let assessment;
  const record = tool({
    name: 'record_count_qualifier',
    description: 'Independently determine whether a quoted clause conditions a confirmed numerical change.',
    parameters: z.strictObject({ assessment: z.enum(['numeric_condition', 'separate_requirement', 'unclear']) }),
    execute: async (result) => { assessment = result.assessment; return { status: 'recorded' }; },
  });
  const reviewer = new Agent({
    name: 'Independent count condition reviewer', model, tools: [record],
    modelSettings: { maxTokens: 1400, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => assessment ? { isFinalOutput: true, finalOutput: 'Condition scope recorded' } : { isFinalOutput: false },
    instructions: 'Read the original request independently. Each candidate already identifies a literal requested numerical effect and quotes another clause. Return numeric_condition if any other clause limits when that numerical effect may occur, including when a setting or display mode controls it. Return separate_requirement only if all quoted clauses address unrelated behavior such as styling, a timestamp, or navigation. Return unclear if the original request does not clearly connect or separate a clause. Evaluate the relationship between the sentences, not individual words. Do not assume that a clause mentioning a display mode applies to presentation alone.',
  });
  await runScopeReader(runner, reviewer, { instruction, qualifiers }, () => assessment, signal);
  if (!assessment) throw new RunFailure('requirements_analysis_failed', '模型暂未完成清单联动条件核对。原需求会保留，可以重新运行。');
  return assessment;
}

async function readIndependentCountPeers(runner, instruction, signal) {
  let scope;
  const record = tool({
    name: 'record_independent_count_peers', description: 'Identify every list whose own count must remain independent.',
    parameters: z.strictObject({ names: z.array(z.string().trim().min(1).max(100)).min(2).max(128),
      allowedSharedCounts: z.array(z.strictObject({ source: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(100),
        during: z.enum(['checking', 'clearing', 'both']), quote: z.string().trim().min(1).max(260), conditionQuote: z.string().trim().max(260).default('') })).max(128),
      undoAllQuote: z.string().trim().max(260), undoSubsetQuote: z.string().trim().max(260) }),
    execute: async (result) => { scope = { ...result, names: [...new Set(result.names)] }; return { status: 'recorded' }; },
  });
  const reviewer = new Agent({
    name: 'Independent list scope reviewer', model, tools: [record],
    modelSettings: { maxTokens: 1800, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => scope ? { isFinalOutput: true, finalOutput: 'List scope recorded' } : { isFinalOutput: false },
    instructions: 'Read the original user request and user answers independently of any plan. Record every list whose own count or selection must remain unchanged when a peer is operated. Preserve exact spelling and symbols. Exclude derived totals. For allowedSharedCounts record the source list operated, the recipient whose numerical count can change, and whether the permission applies when checking, clearing, or both. Updating a timestamp or its display does not change that numerical count. Quote the whole literal causal sentence including any condition. If a separate phrase conditions that same numeric effect, copy it into conditionQuote. Never infer permission for a different list, direction, or operation. Copy an exact quote in undoAllQuote when undo applies to all lists. Use undoSubsetQuote only when undo is explicitly limited to a named subset. Use empty strings when unstated.',
  });
  await runScopeReader(runner, reviewer, { instruction }, () => scope, signal);
  if (!scope) throw new RunFailure('requirements_analysis_failed', '模型暂未完成清单独立性核对。原需求会保留，可以重新运行。');
  if (new Set(scope.names).size < 2) throw new RunFailure('requirements_analysis_failed', 'The independent review did not identify the full set of list counts. Keep all peer list names in the acceptance plan.');
  return scope;
}

export { isIncompleteModelResponse, ModelCallCapacityError };

function createRunner(reserve, modelProfile) {
  return new Runner({
    tracingDisabled: true,
    modelProvider: modelProviderFor(modelProfile, localEnvironmentModel && !process.env.APP_GENERATION_INVITES_FILE
      ? process.env.DEEPSEEK_API_KEY : undefined),
    async callModelInputFilter({ modelData }) {
      if (reserve && !await reserve('model')) throw new ModelCallCapacityError();
      return modelData;
    },
  });
}

function runtimeUserStatements(input) {
  const { clarificationAnswers } = requestHistory(input);
  return [input.originalInstruction ?? input.instruction,
    ...(input.userAnswers ?? clarificationAnswers.map(({ answer }) => answer)),
    ...(input.confirmedDraft ? [input.confirmedDraft.goal, ...input.confirmedDraft.features, ...input.confirmedDraft.assumptions] : []),
  ];
}

async function reviewRuntimeRequirements(runner, assessment, userStatements, signal) {
  if (!assessment.status && !assessment.question) return assessment;
  let result;
  const submit = tool({
    name: 'submit_runtime_review',
    description: 'Record only dependencies of actual application behavior.',
    parameters: z.strictObject({ runtimeRequirements: runtimeRequirementsSchema }),
    execute: async ({ runtimeRequirements }) => {
      const checked = assessRuntimeRequirements(runtimeRequirements, userStatements);
      if (!checked) return { status: 'rejected', reason: 'Quote an exact phrase from userStatements.' };
      result = checked;
      return { status: 'recorded' };
    },
  });
  const reviewer = new Agent({
    name: 'Application runtime dependency reviewer', model, tools: [submit],
    modelSettings: { maxTokens: 1800, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => result ? { isFinalOutput: true, finalOutput: 'Runtime reviewed' } : { isFinalOutput: false },
    instructions: [
      'Independently read userStatements in order. Identify what a person actually causes the delivered app to do at runtime.',
      'Showing teaching material, text, or sample code is a browser capability. It does not execute the programs described in that content.',
      'Offline operation of ordinary browser controls and computation needs no external runtime. An explicitly excluded behavior is neither required nor uncertain. If all operations fit the preview, submit an empty list.',
      'If a required action needs a real remote service, platform process, installed interpreter, persistence, account or other capability, cite the phrase that requests that action. Do not scope down a required action.',
      runtimeScopeInstructions,
    ].join(' '),
  });
  try {
    await runScopeReader(runner, reviewer, { userStatements }, () => result, signal);
  } catch (error) {
    if (signal?.aborted || error instanceof RunFailure) throw error;
    throw new RunFailure('requirements_analysis_failed', '运行条件复核未完成，需求已保留，可以重新运行。');
  }
  if (!result) throw new RunFailure('requirements_analysis_failed', '运行条件复核未完成，需求已保留，可以重新运行。');
  return result;
}

export async function readRequestScope(runner, input, signal) {
  let scope;
  const userStatements = runtimeUserStatements(input);
  const submit = tool({
    name: 'submit_request_scope',
    description: 'Identify application runtime dependencies, required calculations, feature removal and unresolved clarification.',
    parameters: requestScopeSchema,
    execute: async (result) => {
      const runtimeAssessment = assessRuntimeRequirements(result.runtimeRequirements, userStatements);
      if (!runtimeAssessment) return { status: 'rejected', reason: 'Each runtime dependency must have an exact quote from userStatements.' };
      scope = { ...result, runtimeAssessment };
      return { status: 'recorded' };
    },
  });
  const reader = new Agent({
    name: 'Independent change scope reader', model, tools: [submit],
    modelSettings: { maxTokens: 2200, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => scope ? { isFinalOutput: true, finalOutput: 'Request scope recorded' } : { isFinalOutput: false },
    instructions: [
      runtimeScopeInstructions,
      'Read the original user instruction and its clarification independently. Mark required when the request calls for a calculation, conversion, increment or displayed aggregate count. Record fixed display precision, literal examples and formula operations. Titles and static labels do not add arithmetic.',
      'If the user positively asks to show or record the current clock, copy the full literal behavior clause into clockOutputQuote. Copy the exact named trigger into clockTrigger, and the literal phrase describing the trigger action, name and control type into clockTriggerQuote. Leave these fields empty for clock exclusions, labels, sample dates and user-entered dates.',
      'Mark removesFeature when changing a selected existing version would remove, disable or hide an existing control or function, including indirect wording such as “I want the Help button removed” or “hide the report tab”. Renaming or changing the arithmetic of a control that remains present, adding a delete-entry control to an app, and archiving a project are different operations.',
      'Use removalTargetAnswer only after the user actually chooses the removal target in a clarification. Copy the chosen control phrase verbatim from the user reply, never from the assistant question; ordinary assent, refusal, uncertainty or a reply choosing a different setting do not name a target.',
      'Keep the already selected removalTargetAnswer when a later answer supplies only navigation. In removalNavigation list the visible navigation controls the user explicitly says to open first, in order, with each step backed by a verbatim quote from a user answer. Never add actions not requested by the user.',
      'When the user explicitly requires asking about a choice before proceeding, state that question unless the user already answered it. An ambiguous feature to be removed can also need a business question. Never treat clear instructions to confirm an already identified change as a business question. The host handles that consent separately.',
      'For a bare product category, ask one focused scope question and set clarificationKind to open_ended. In the same response provide applicationIdea with concrete input, workflow, and deliverable for a viable first version of this particular app. Present a product idea the user can adopt or edit. Do not turn applicationIdea into an assistant question or instructions to ask for a plan. Keep choices that were not stated as recommendations, not confirmed requirements.',
      'The preview supports in-session application data. Do not suggest that records can be saved locally or recovered after reload. The workbench retains the generated project and its versions.',
      'If an essential fact must be chosen by the user before any useful proposal exists, set clarificationKind to essential_choice. Optionally put a single editable first-person answer example using a choice explicitly named in your question in suggestion. You must not confirm the user’s choice. Leave both optional fields empty when there is no clarification.',
      'Set delegateDraft true when the latest user message asks you to decide the specification or propose a product plan. A request to build as specified or an explicit selection of requirements is not delegation. If confirmedDraft is provided, it already records reviewed scope and must be treated as the user’s requirements. Ask again only for a genuinely unresolved decision not settled there.',
      'For countRestoreTargets, each item is {name, quote}. Identify every counter the user explicitly requires to update or restore on deselection. For quote copy a short contiguous user phrase verbatim containing uncheck, deselect, undo a selection or equivalent. Never quote an assistant question or paraphrase. Use the shortest exact distinguishing user name for each count. Use an empty name only for an unnamed count. If two named lists must both restore, both can cite the same collective quoted phrase. Return [] for ordinary counters, numeric scores, basic checkboxes, and separate reset buttons.',
      'For countIsolation, return only affected checkbox or checklist lists grounded in actual checking operations. Quote the independence requirement and any exact wording about peer checkbox state. Set simultaneous only for requested simultaneous checked and unchecked items. Capacity counters using a dropdown and a booking or cancellation action are arithmetic, not checkbox isolation.',
      'For pptxTitleSources, return the exact names of distinct user inputs explicitly assigned as the PowerPoint file title metadata for different templates or modes. Copy a short verbatim phrase assigning each metadata source. When one phrase assigns multiple fields, use it for each distinct field. Reusing the same field in separate template instances is one source. Do not include outline, slide headings, or file name unless the user explicitly assigns them to file title metadata.',
    ].join(' '),
  });
  await runScopeReader(runner, reader, { instruction: input.instruction, userStatements, confirmedDraft: input.confirmedDraft,
    existingVersion: Boolean(input.project?.selectedVersionId) }, () => scope, signal);
  if (!scope) throw new RunFailure('requirements_analysis_failed', '模型暂未完成需求核对。原需求会保留，可以重新运行。');
  return { ...scope, runtimeAssessment: await reviewRuntimeRequirements(runner, scope.runtimeAssessment, userStatements, signal) };
}

function clarificationSuggestion(scope, explicitChoice) {
  const asksHow = (value) => /[?？]|你希望|你想(?:要|做|用)|你需要|如何(?:提问|描述)|怎么(?:问|提问)|帮我(?:拟|写|起草)|请(?:你)?(?:给我|帮我|提供|说明|描述|回答|选择)|\b(?:could you|would you|what do you|how should i ask|please (?:tell me|describe|give me))\b/iu.test(value);
  if (explicitChoice || scope.clarificationKind === 'essential_choice') {
    const example = scope.suggestion.replace(/^示例答复[：:]\s*/u, '');
    const choice = /^(?:我(?:选择|希望|需要|想要|确认)|I (?:choose|want|need|prefer)\b)\s*([^。.!！]+)[。.!！]?$/iu.exec(example)?.[1];
    return choice && !asksHow(example) && normalizeRequestText(scope.question).includes(normalizeRequestText(choice.trim())) ? `示例答复，可修改：${example}` : '';
  }
  const idea = scope.applicationIdea;
  if (idea && Object.values(idea).every((part) => !asksHow(part) && !asksForSpecDraft(part)) && !unsupportedAppScope(Object.values(idea)).length) {
    return `先做一版：输入 ${idea.input}；处理 ${idea.workflow}；交付 ${idea.deliverable}。`;
  }
  // Older scope receipts can only be surfaced if they already contain an adoptable proposal.
  if (!asksHow(scope.suggestion) && !asksForSpecDraft(scope.suggestion) && /输入|录入|填写|上传|\binput\b/iu.test(scope.suggestion) &&
    /交付|导出|预览|结果|输出|\b(?:output|export)\b/iu.test(scope.suggestion) && !unsupportedAppScope([scope.suggestion]).length) return scope.suggestion;
  return '';
}

function hasSourceArithmetic(cases) {
  return cases.some(({ steps }) => {
    const visibleNumbers = new Map();
    let operations = 0;
    return steps.some(({ action, target, value }) => {
      if (['click', 'fill', 'press', 'select'].includes(action)) operations += 1;
      if (operations && ['text', 'value'].includes(action) && /\d/u.test(normalizeRequestText(value))) return true;
      if (action !== 'visible' || target.by !== 'text') return false;
      const text = normalizeRequestText(target.name);
      if (!/\d/u.test(text)) return false;
      const pattern = text.replace(/\d+(?:\.\d+)?/gu, '#');
      const prior = visibleNumbers.get(pattern);
      visibleNumbers.set(pattern, { operations, text });
      return prior && operations > prior.operations && text !== prior.text;
    });
  });
}

export async function reviewArithmetic(runner, input, plan, signal, scope) {
  scope ??= await readRequestScope(runner, input, signal);
  const typedArithmetic = plan.rules.some(({ capability }) => numericActions.has(capability));
  if (!scope.required && !typedArithmetic) return scope.requirement;
  const gameplay = plan.cases.flatMap(({ steps }) => steps).find(({ action }) => action === platformGameDelivery.action);
  const sourceArithmetic = plan.route === 'source' && (gameplay || hasSourceArithmetic(plan.cases));
  let verdict;
  const submit = tool({
    name: 'submit_arithmetic_review',
    description: 'Classify the user’s arithmetic requirement, then separately assess the frozen plan’s numerical examples and formatting.',
    parameters: arithmeticReview,
    execute: async (review) => {
      verdict = review;
      return { status: 'recorded' };
    },
  });
  const reviewer = new Agent({
    name: 'Independent arithmetic requirement reviewer', model,
    modelSettings: { maxTokens: 2600, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    tools: [submit],
    toolUseBehavior: () => verdict ? { isFinalOutput: true, finalOutput: 'Arithmetic reviewed' } : { isFinalOutput: false },
    instructions: [
      'Use the original user instruction and its clarification as the source of required arithmetic. Independently compute the expected outputs before comparing the proposed plan.',
      'Review only stated numeric behavior. A title, label or illustrative example does not add a formula. A composite formula such as square then add one is the complete expression.',
      'requestedArithmetic describes the user request only. Use required for actual calculations or changing counts, even when the plan already tests them correctly. Use not_requested when numbers are only literal text.',
      'planArithmetic describes the evidence only. Use matches when all requested numerical behavior and formatting are correctly tested, mismatch if any relevant behavior is missing or incorrect, and not_applicable only when no arithmetic was requested. A visible check with an exact text locator asserts the literal text in target.name; its value is empty by design.',
      'A clock timestamp and calendar formatting are outside this arithmetic review. Check only the numerical count or calculation alongside them.',
      'A supplied platformGameScore is a trusted executable host witness of exact score transitions during the gameplay case. It verifies real contact before the exact required pickup score, and a zero baseline and restart. Do not request an extra score button or repeat the same arithmetic in another case. Review any separate explicitly requested quantities normally.',
      'For independently changing counters read the original instruction for all named groups. Check the affected group and unaffected peers around the same actual operation. For booking, check the exact capacity, rejection when full, release on cancellation and unaffected groups through the real controls. Require checked-state assertions only when the user asks to preserve actual checked items.',
      'Reject contradictory or incorrect samples, missing requested numeric behavior and omitted explicitly requested formatting such as exact decimal places. Check exact examples supplied in the request.',
      'Use the supplied tool. For a rejection give specific corrected numeric samples and their required displayed text. For an approval give a short grounded reason.',
    ].join(' '),
  });
  try {
    await runner.run(reviewer, JSON.stringify({ instruction: input.instruction, previousPlan: input.previousPlan, independentlyReadRequirement: scope,
      ...(gameplay ? { platformGameScore: { initial: 0, onContact: Number(gameplay.value || 1), afterRestart: 0 } } : {}),
      rules: plan.rules, cases: plan.cases }), { maxTurns: 3, signal });
  } catch (error) {
    if (signal?.aborted || error instanceof RunFailure) throw error;
    throw new RunFailure('acceptance_review_failed', 'The independent arithmetic reviewer could not finish.');
  }
  if (!verdict) throw new RunFailure('acceptance_review_failed', 'The independent arithmetic reviewer returned no verdict.');
  if (verdict.planArithmetic === 'mismatch') throw Object.assign(new Error(verdict.reason), { code: 'arithmetic_mismatch' });
  const required = verdict.requestedArithmetic === 'required';
  if (verdict.planArithmetic !== (required ? 'matches' : 'not_applicable')) {
    throw Object.assign(new Error('Record a consistent arithmetic assessment for the request and the test plan.'), { code: 'arithmetic_mismatch' });
  }
  if (required && !typedArithmetic && !sourceArithmetic) {
    throw Object.assign(new Error('Add a numeric result assertion after a real action or verify the change between exact visible numeric readings.'), { code: 'arithmetic_mismatch' });
  }
  return verdict.reason;
}

export async function planRequirements(runner, input, signal, enableSpecs, routeOptions, onEvent, referenceTool) {
  let frozen;
  let planningFailure;
  const rejections = new Set();
  let previousRejection;
  let repeatedRejection = false;
  const { userText: requestText, clarificationAnswers } = requestHistory(input);
  if (input.confirmedDraft) {
    const confirmedDraft = normalizeWorkbenchDeliverables(input.confirmedDraft, [input.originalInstruction ?? input.instruction]);
    if (!confirmedDraft.features.length) {
      return { status: 'verification_limit', reason: '源码及验收结果由工作台随版本提供。请补充希望应用实现的业务功能。' };
    }
    input = { ...input, confirmedDraft };
  }
  const lastReply = clarificationAnswers.at(-1)?.answer ?? input.originalInstruction ?? input.instruction;
  const canPropose = !input.confirmedDraft;
  const previousGame = input.previousPlan?.cases?.some(({ steps }) => steps?.some(({ action }) => action === platformGameDelivery.action));
  const originalProduct = input.originalInstruction ?? input.instruction;
  const userProductFacts = [originalProduct, ...clarificationAnswers.map(({ answer }) => answer)
    .filter((answer) => !answer.startsWith('已确认的规格目标：'))];
  if (!input.previousPlan && !input.project?.selectedVersionId && !input.mustConfirm && !input.confirmedDraft && !input.priorDraft) {
    const range = targetRangeProposal(originalProduct, clarificationAnswers.map(({ answer }) => answer));
    if (range) return range;
  }
  const approvedProductFacts = input.confirmedDraft ? [input.confirmedDraft.goal, ...input.confirmedDraft.features, ...input.confirmedDraft.assumptions] : [];
  const productFacts = [previousGame ? 'platformer' : '', ...userProductFacts, ...approvedProductFacts];
  const platformGame = wantsPlatformGame(productFacts);
  const requestedAward = platformGame ? readPlatformCoinReward(userProductFacts, null) : null;
  const approvedAward = platformGame ? readPlatformCoinReward(approvedProductFacts, null) : null;
  const pointAward = approvedAward ?? requestedAward ?? 1;
  if (platformGame && (platformVerificationLimits(productFacts).length || [requestedAward, approvedAward].some((points) =>
    points !== null && (!Number.isInteger(points) || points < 1 || points > 10_000)))) {
    return { status: 'verification_limit', reason: '当前可核验的横版玩法包括键盘移动、跳跃、碰撞、终点和拾取金币，单枚积分支持 1–10000 的整数。当前请求中的变体超出了这套玩法检查的覆盖范围。' };
  }
  if (requestedAward !== null && approvedAward !== null && requestedAward !== approvedAward) {
    return { status: 'verification_limit', reason: `原始需求要求每枚金币计 ${requestedAward} 分，确认稿为 ${approvedAward} 分。请统一后再生成。` };
  }
  const gameplayStep = platformGameCase(pointAward);
  const useStructuredPlan = enableSpecs || !canPropose || platformGame;
  const confirmedStatements = input.confirmedDraft && [input.confirmedDraft.goal, ...input.confirmedDraft.features, ...input.confirmedDraft.assumptions];
  const confirmedPptxNames = confirmedStatements && mentionedPptxFileNames(confirmedStatements);
  const confirmedPptxName = confirmedPptxNames?.[0] ?? input.previousExport?.fileName ?? defaultPptxFileName;
  const confirmedAppend = confirmedAppendScenarios(input.confirmedDraft);
  const confirmedOutline = confirmedOutlineScenarios(input.confirmedDraft);
  const requestScope = await readRequestScope(runner, input, signal);
  if (requestScope.runtimeAssessment.status || requestScope.runtimeAssessment.question) return requestScope.runtimeAssessment;
  if (confirmedStatements) {
    const limits = unsupportedAppScope(confirmedStatements);
    if (limits.length) return { status: 'unsupported', reason: limits.map(({ name, alternative }) => `${name}。${alternative}`).join(' '),
      missingCapabilities: limits.map(({ capability, name, quote, disclosure }) => missingRuntimeCapability(capability, name, quote, disclosure)) };
    if (confirmedPptxNames.length > 1 || !pptxFileName.test(confirmedPptxName)) {
      return { status: 'verification_limit', reason: `PPTX 导出使用一个固定的 ASCII 文件名，可用 ${defaultPptxFileName}。文稿标题仍可使用中文。` };
    }
  }
  const [gameplayFeature] = input.confirmedDraft?.features ?? [];
  if (platformGame && !input.previousPlan &&
      !input.project?.selectedVersionId && !input.mustConfirm && isUnspecifiedPlatformGameRequest(userProductFacts) &&
      isStandardPlatformDraft(input.confirmedDraft, pointAward)) {
    const ruleId = 'playable-level';
    return freezeRulePlan({
      schema: rulePlanSchema, goal: input.confirmedDraft.goal, route: 'source',
      routeReason: standardPlatformRoute,
      featureCoverage: [{ featureIndex: 0, ruleId }],
      rules: [{ id: ruleId, capability: 'missing', description: gameplayFeature }],
      cases: [{ id: 'case-1', ruleId, title: '真实移动、拾取、碰撞、重开并通关', steps: [gameplayStep] }],
    });
  }
  const draftReply = async () => ({ question: '我整理了一份规格草案。请审阅后按此方案生成，或告诉我需要调整的地方。',
    draft: await proposeSpecDraft(runner, { ...input, answers: clarificationAnswers }, signal, onEvent, referenceTool) });
  const requestsDirectBuild = /(?:直接(?:生成|开发|实现)|\b(?:build|generate) (?:it )?directly\b)/iu.test(lastReply);
  if (canPropose && (input.priorDraft || asksForSpecDraft(lastReply) ||
      (clarificationAnswers.length && delegatesProductChoice(lastReply)) ||
      (platformGame && !input.project?.selectedVersionId && !requestsDirectBuild))) return draftReply();
  if (canPropose && requestScope.delegateDraft && /建议|推荐|你来|你定|你决定|\b(?:suggest|recommend|propose|you choose|up to you)\b/iu.test(lastReply)) return draftReply();
  const implicitRemoval = input.project?.selectedVersionId && requestScope.removesFeature && !input.mustConfirm
    ? await reviewImplicitRemoval(runner, input.instruction, signal) : null;
  if (implicitRemoval === 'unclear') return { question: '这次是调整现有功能，还是要移除某个功能？如果要移除，请说明具体名称。' };
  const requestRemovesFeature = requestScope.removesFeature && implicitRemoval !== 'change';
  const needsRemovalApproval = Boolean(input.mustConfirm || (input.project?.selectedVersionId && requestRemovesFeature));
  const requestedChoice = /\b(?:ask me to (?:choose|pick)|ask me which|confirm.{0,45}\bwhich|ask me to select between)\b|先.{0,12}(?:选哪|选择|确认哪个)/u.test(requestText);
  const namedRemoval = normalizeRequestText(requestScope.removalTargetAnswer).trim();
  const scopeQuestion = describesNoQuestion(requestScope.question) || (implicitRemoval === 'change' && looksLikeConsent(requestScope.question))
    ? '' : requestScope.question;
  const clocks = requestedClockClauses(normalizeRequestText(input.originalInstruction ?? input.instruction), requestScope, clarificationAnswers);
  const clockRequirements = [];
  for (const clause of clocks.clauses) {
    const answers = clarificationAnswers.filter(({ question }) => {
      const linked = answeredClockClause(question);
      return linked === clause || (!linked && clocks.clauses.length === 1);
    });
    const scope = clocks.scoped === clause ? requestScope : null;
    let requirement = readClockRequirement(clause, scope, answers);
    if (requirement.disputedTrigger) {
      const { disputedTrigger } = requirement;
      const selection = await reviewUnquotedClockTrigger(runner, input.instruction, disputedTrigger, signal);
      if (!selection) return { question: `${clockTriggerQuestionPrefix}\n${clockTriggerClausePrefix}${clause}\n请回复控件上显示的文字，最长 120 字。例如「${disputedTrigger.scope}」。` };
      requirement = readClockRequirement(clause, scope, answers, selection);
    }
    if (requirement.question) return { question: requirement.question };
    const { clockPlacements, ...clock } = requirement;
    const explicitOnly = /\b(?:only|exclusively)\s+(?:in|inside|within)\s+(?:the\s+)?(?:(?:page|site|app)\s+)?(?:header|footer)\b|\b(?:header|footer)\s+only\b|仅在(?:页眉|页脚)显示/u.test(clause);
    if (clockPlacements.some(({ absent }) => absent) || explicitOnly) {
      return { status: 'verification_limit', reason: clockPlacementLimit };
    }
    for (const { region } of clockPlacements) clockRequirements.push({ ...clock, requiredClockRegion: region });
    if (!clockPlacements.length) clockRequirements.push(clock);
  }
  const chosenRemoval = Boolean(namedRemoval && clarificationAnswers.some(({ question, answer }) =>
    typeof question === 'string' && typeof answer === 'string' && !question.startsWith(removalNavigationPrefix) &&
    (question.startsWith(removalChoicePrefix) || hasChoiceWording(question)) &&
    !/^(?:yes|no|confirm|cancel|确认|取消|同意|不同意)[?.!。！\s]*$|\b(?:have not decided|haven['’]t decided|not sure|haven['’]t chosen|decide later|don['’]t know)\b|还没决定|还没选|不确定|稍后再选/iu.test(answer.trim()) &&
    normalizeRequestText(answer).includes(namedRemoval)));
  if (needsRemovalApproval && requestedChoice && !chosenRemoval) {
    const question = scopeQuestion && !looksLikeConsent(scopeQuestion) ? scopeQuestion : '请回复该控件在当前版本中显示的名称。';
    return { question: `${removalChoicePrefix}${question}` };
  }
  if (scopeQuestion && (!needsRemovalApproval || !looksLikeConsent(scopeQuestion))) {
    const suggestion = clarificationSuggestion(requestScope, requestedChoice || needsRemovalApproval);
    return { question: scopeQuestion, ...(suggestion ? { suggestion } : {}) };
  }
  let removalControl = chosenRemoval ? selectedRemovalLabel(namedRemoval, input.knownRemovalControls ?? [], input.completeRemovalInventory) : null;
  let removalNavigation = [];
  if (needsRemovalApproval && chosenRemoval && !input.completeRemovalInventory && input.inspectRemovalControl) {
    const navigation = requestScope.removalNavigation.filter(({ name, quote }) => clarificationAnswers.some(({ answer }) =>
      typeof answer === 'string' && normalizeRequestText(answer).includes(normalizeRequestText(quote)) &&
      normalizeRequestText(quote).includes(normalizeRequestText(name)))).map(({ name }) => name);
    const result = await input.inspectRemovalControl(requestScope.removalTargetAnswer, navigation);
    removalControl = result.matches === 1 ? result.control : null;
    removalNavigation = result.navigation ?? [];
    if (result.matches === 1 && (!removalControl?.role || !removalControl?.name ||
        removalNavigation.length !== navigation.length || removalNavigation.some(({ role, name }) => !role || !name))) {
      throw new RunFailure('baseline_inspection_failed', '无法确认所选控件的打开路径，请重试当前版本。');
    }
    if (result.matches === 0) {
      const failedStep = result.at ? `打开路径中的「${result.at}」未找到，或存在重名控件。` : '';
      return { question: `${removalNavigationPrefix}${failedStep}在所选版本中没有看到「${requestScope.removalTargetAnswer}」。如果它在菜单或面板内，请按顺序告诉我先点击哪些控件，例如「打开设置」。` };
    }
  }
  if (needsRemovalApproval && chosenRemoval && !removalControl) {
    return { question: `${removalChoicePrefix}请回复当前预览中显示的完整控件名称，以便准确区分。` };
  }
  const groupedCapacity = namedGroupCapacity(input.originalInstruction ?? input.instruction);
  const counts = countRestoreRequest(requestText, requestScope, groupedCapacity);
  const peers = counts.confirmsIsolation ? await readIndependentCountPeers(runner, input.instruction, signal) : null;
  const isolatedPeers = peers ? [...new Set([...counts.isolation, ...peers.names])] : [];
  if (new Set([...counts.restore, ...isolatedPeers]).size > maxAcceptanceCases) {
    return { status: 'verification_limit', reason: `当前一次生成最多能完整验收 ${maxAcceptanceCases} 张独立清单的联动。可在本项目重新提交较少的清单，并保留已有版本。` };
  }
  const verbatim = (quote) => Boolean(quote && requestText.includes(normalizeRequestText(quote)));
  const { effects: sharedCountEffects, unresolved, qualifiers } = readSharedCountRelations(requestText, peers, isolatedPeers);
  const qualifierScope = !unresolved && qualifiers.length ? await reviewCountQualifiers(runner, input.instruction, qualifiers, signal) : null;
  if (qualifierScope === 'unclear') {
    return { question: '这个条件只控制显示，还是也决定另一张清单的计数何时变化？请说明适用的清单和条件。' };
  }
  if (unresolved || qualifierScope === 'numeric_condition') {
    return { status: 'verification_limit', reason: '当前无法完整验收带模式或其他条件的跨清单计数变化。可以重新描述为固定联动，或分别生成各模式的版本。已有版本会保留。' };
  }
  const undoSubset = peers?.undoSubsetQuote;
  const limitsUndo = Boolean(verbatim(undoSubset) && counts.undoTargets.some(({ quote }) =>
    normalizeRequestText(undoSubset).includes(normalizeRequestText(quote))));
  const collectiveUndo = Boolean(peers && ((verbatim(peers.undoAllQuote) && describesUndo(normalizeRequestText(peers.undoAllQuote))) ||
    (counts.restore.length && !limitsUndo)));
  const isolationPhrase = normalizeRequestText(requestScope.countIsolation.quote);
  const isolationFirstOperation = /\b(?:check|checking|tick|ticking|select|selecting)\b|(?<!取消)勾选/u.test(isolationPhrase)
    ? 'checking' : /\b(?:uncheck|unchecking|clear|clearing|undo|deselect)\b|取消|撤销/u.test(isolationPhrase) ? 'clearing' : undefined;
  const acceptanceSchema = useStructuredPlan ? appSpecPlanningInput : planningInput;
  const { $schema, ...planSchema } = z.toJSONSchema(acceptanceSchema);
  const { $schema: runtimeJsonSchema, ...runtimeSchema } = z.toJSONSchema(runtimeRequirementsSchema);
  const userStatements = runtimeUserStatements(input);
  const submit = tool({
    name: 'submit_acceptance_plan',
    description: 'Freeze acceptance cases from the user intent, or request clarification before writing.',
    strict: false,
    parameters: { type: 'object', properties: { plan: planSchema, runtimeRequirements: runtimeSchema },
      required: ['plan', 'runtimeRequirements'], additionalProperties: false },
    execute: async (submission) => {
      if (frozen) return { status: 'already_recorded' };
      try {
        const plan = acceptanceSchema.parse(submission.plan);
        const runtimeRequirements = runtimeRequirementsSchema.parse(submission.runtimeRequirements);
        let runtimeAssessment = assessRuntimeRequirements(runtimeRequirements, userStatements);
        if (!runtimeAssessment) throw new Error('Each runtime dependency must have an exact quote from userStatements. Remove dependencies introduced by this plan that the user did not request.');
        runtimeAssessment = await reviewRuntimeRequirements(runner, runtimeAssessment, userStatements, signal);
        if (runtimeAssessment.status || runtimeAssessment.question) {
          frozen = runtimeAssessment;
          return { status: 'recorded' };
        }
        if (useStructuredPlan && plan.intent === 'change' && !plan.question.trim() && plan.runtime !== 'in-memory') {
          throw new Error('A non-browser runtime must be backed by runtimeRequirements with a user quote. Recheck the dependency and resubmit.');
        }
        const requiresVisibleFilename = [requestText, ...(confirmedStatements ?? [])].some((statement) =>
          /(?:显示|展示|呈现|标注).{0,12}文件名|文件名.{0,12}(?:可见|显示|展示)|\b(?:show|display|render).{0,20}(?:file name|filename)\b/iu.test(statement));
        useSinglePptxExportAction(plan, requiresVisibleFilename);
        if (typeof plan.question === 'string' && describesNoQuestion(plan.question)) {
          throw new Error('That sentence is a planning note, not a question for the user. Submit the complete plan with question set to an empty string.');
        }
        if (plan.cases.some(({ steps }) => steps.some(({ clockAbsent }) => clockAbsent))) {
          throw new Error('Do not add a clock exclusion to the acceptance plan. Verify the visible clock at the location in the original request.');
        }
        if (plan.cases.some(({ steps }) => steps.some(({ previewTextChange }) => previewTextChange))) {
          throw new Error('The host derives preview witnesses from actual actions and concrete expected text. Omit previewTextChange.');
        }
        if (input.confirmedDraft && !plan.question.trim() && plan.intent !== 'change') {
          throw new Error('A confirmed application draft requires an executable generation plan, not inspection or a project lifecycle action.');
        }
        const gameplayChecks = plan.cases.flatMap(({ ruleId, steps }) => steps.filter(({ action }) => action === platformGameDelivery.action).map((step) => ({ ruleId, step })));
        if (!platformGame && gameplayChecks.length) throw new Error('Use the platform gameplay verification only for a requested platform game.');
        if (platformGame && plan.intent === 'change' && plan.runtime === 'in-memory' && !plan.question.trim()) {
          if (gameplayChecks.length !== 1 || plan.delivery || !plan.rules.some(({ id, capability }) => id === gameplayChecks[0].ruleId && capability === 'missing')) {
            throw new Error('For the requested playable platform game, include exactly one platformer-play case on a missing rule. Test the actual gameplay instead of buttons that change the score or outcome.');
          }
          if (Number(gameplayChecks[0].step.value || 1) !== pointAward) throw new Error(`The approved gameplay awards exactly ${pointAward} points per coin. Use the supplied platformer-play step value.`);
        }
        let initialStateRules;
        if (input.confirmedDraft && !plan.question.trim() && plan.intent === 'change' && plan.runtime === 'in-memory') {
          bindConfirmedOutlineScenarios(plan, confirmedOutline);
          bindConfirmedAppendScenarios(plan, confirmedAppend, confirmedPptxName);
          bindNamedDropdowns(plan, input.confirmedDraft.features);
          requireRecordActionTarget(plan, [requestText, ...input.confirmedDraft.features]);
          initialStateRules = requireConfirmedFeatureCoverage(plan, input.confirmedDraft, confirmedAppend);
          if (plan.delivery === 'pptx') {
            for (const check of plan.cases) {
              for (const step of check.steps) {
                if (step.action === 'download') step.value = confirmedPptxName;
              }
            }
          }
        }
        const limit = bindPptxOutlineChecks(plan, requestText, input.previousPlan, requestScope.pptxTitleSources, input.confirmedDraft, confirmedAppend, confirmedOutline);
        if (limit) {
          frozen = { status: 'verification_limit', reason: limit };
          return { status: 'recorded' };
        }
        bindPptxBodyParagraphs(plan, input.confirmedDraft);
        const decision = useStructuredPlan ? decideAppSpecRoute(plan, { ...routeOptions, clockRequirements, initialStateRules })
          : !plan.question.trim() && plan.intent !== 'change' ? { intent: plan.intent } : freezePlan(plan);
        if (input.previousExport && decision.route && decision.delivery !== 'pptx' && !input.allowExportRemoval) {
          throw new Error('Preserve the previous PPTX export and its download checks unless the user explicitly removes it');
        }
        const asksForConsent = decision.question && needsRemovalApproval && looksLikeConsent(decision.question);
        if (asksForConsent) throw new Error('The feature is already identified. Submit the change and its executable plan. The host will ask for consent and bind it to exactly that plan.');
        if (decision.goal && input.project?.selectedVersionId && requestRemovesFeature && !plan.removesFeature) {
          throw new Error('The original request removes an existing feature. Set removesFeature and describe the effect on behavior, access and existing data in removalImpact.');
        }
        if (decision.goal && plan.removesFeature && !requestRemovesFeature && !input.mustConfirm) {
          throw new Error('The independent request reading did not find a removed feature. A retained control with a changed number or formula is a modification. Explain anything that actually disappears, or set removesFeature to false for a modification.');
        }
        if (decision.goal && plan.removesFeature && !plan.removalImpact.trim()) {
          throw new Error('State the removal impact, including which behavior or access changes and what happens to the data.');
        }
        if (decision.goal && needsRemovalApproval && chosenRemoval && plan.removesFeature) {
          const matched = decision.cases.some(({ steps }) => steps.some(({ action, target }, index) => {
            if (action !== 'hidden' || target.by !== 'role' || target.role !== removalControl.role || target.name !== removalControl.name) return false;
            const prior = steps.slice(0, index).filter(({ action }) => ['click', 'fill', 'press', 'select', 'download'].includes(action));
            return prior.length === removalNavigation.length && prior.every(({ action, target }, index) => action === 'click' && target.by === 'role' &&
              target.role === removalNavigation[index].role && target.name === removalNavigation[index].name);
          }));
          if (!matched) {
            throw new Error('Verify that the selected control is absent after replaying its confirmed navigation in the same case. Do not substitute another control or test a closed panel.');
          }
        }
        if (decision.goal) {
          const textLocator = decision.cases.flatMap(({ steps }) => steps).find(({ action, target, value }) =>
            action === 'text' && target.by === 'text' &&
            target.name.trim().replace(/\s+/gu, ' ') !== value.trim().replace(/\s+/gu, ' '));
          if (textLocator) {
            throw new Error(`The exact text locator "${textLocator.target.name}" cannot assert unrelated text. For data-testid use by testid. For an accessible control use its role or label.`);
          }
        }
        if (decision.goal && (counts.restore.length || isolatedPeers.length)) {
          requireObservableCountChanges(decision, counts.restore,
            { isolation: isolatedPeers, peerSelection: counts.peerSelection,
              collective: Boolean(peers), collectiveUndo, sharedCountEffects, isolationFirstOperation });
        }
        if (decision.goal && groupedCapacity) requireGroupCapacityProof(decision, groupedCapacity);
        if (decision.route) {
          const reason = await reviewArithmetic(runner, input, decision, signal, groupedCapacity ? { ...requestScope, required: true } : requestScope);
          await onEvent('requirements.arithmetic_reviewed', { reason, requirementsDigest: decision.digest });
        }
        const removalApproval = plan.removesFeature && decision.goal
          ? { plannedRemoval: removalControl
            ? `修改后的预览将移除「${removalControl.name}」控件，无法继续通过它操作。`
            : '本次请求要移除的功能在修改后的预览中将不可用。' }
          : {};
        frozen = { ...decision, ...removalApproval };
      } catch (error) {
        if (error instanceof RunFailure || signal?.aborted) {
          planningFailure = error;
          return { status: 'planning_unavailable' };
        }
        const message = error instanceof z.ZodError
          ? error.issues.slice(0, 4).map(({ path, message }) => `${path.join('.')}: ${message}`).join(', ') : error.message;
        const reason = message.slice(0, 350);
        rejections.delete(reason);
        rejections.add(reason);
        repeatedRejection = previousRejection === reason;
        previousRejection = reason;
        await onEvent('requirements.rejected', { reason });
        return { status: 'invalid_plan', message };
      }
      return { status: 'recorded' };
    },
  });
  const reviewer = new Agent({
    name: 'Independent acceptance planner', model,
    modelSettings: { maxTokens: 12_000, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => frozen || planningFailure
      ? { isFinalOutput: true, finalOutput: 'Acceptance plan recorded' }
      : repeatedRejection && input.confirmedDraft ? { isFinalOutput: true, finalOutput: 'Acceptance plan requires a fresh attempt' } : { isFinalOutput: false },
    instructions: [
      ...(referenceTool ? [officialDocsInstructions] : []),
      'Classify the user intent and independently plan acceptance. Only use the supplied tool to submit.',
      runtimeScopeInstructions,
      'For each required user behavior, independently recheck what it needs at runtime. Report an unavailable dependency in runtimeRequirements even if the plan would otherwise omit or simulate that behavior. Only add dependencies supported by the current application runtime to a proposed implementation.',
      'Put the complete acceptance plan object in the plan parameter. Submit only the steps needed to replay each case on a clean page.',
      'Choose inspect for information about the selected project, archive or restore for explicit project lifecycle requests, or change for generation and feature changes including feature removal. For non-change intents use empty cases.',
      'Never classify a request to remove a feature as an instruction to archive the whole project. Clarify when the target is uncertain.',
      'The confirmedDraft, when present, is the reviewed scope. Use its goal, features and assumptions as user requirements, giving the user-confirmed edits priority over the proposal. For each zero-based confirmedDraft.features index, create a distinct rule whose own executable case checks that feature and link it with {featureIndex, ruleId} in featureCoverage. Never reuse a rule across separate confirmed features. Do not repeat a question already settled in the confirmed draft.',
      ...(platformGame ? [
        `The product requires real playable platform mechanics. Use one rule with capability "missing", delivery null, and one case that includes this host-owned browser step: ${JSON.stringify(gameplayStep)}. The host replays real key input and measures movement, jumping, pickup (exactly ${pointAward} points per coin), collision, restart (zero score) and reaching the goal. Link that case to the feature that describes the whole playable level. Do not substitute observable-looking score or failure buttons. Preserve other explicitly approved features in distinct cases.`,
      ] : []),
      `When the confirmed draft has ${maxAcceptanceCases} feature entries, use exactly ${maxAcceptanceCases} rules and ${maxAcceptanceCases} cases. Include related assertions inside each feature's one case instead of making extra rules or cases for individual clauses. Source and acceptance receipts are workbench deliverables, not generated application actions.`,
      'A confirmed draft feature that explicitly requires an initial state may use its own read-only case with concrete initial values. Otherwise put initial assertions before the action in the same case that checks the resulting behavior. A standalone read-only rule is not an interactive capability.',
      'A confirmed feature that declares only the form structure can use a read-only case: assert the exact accessible name and role of each declared input, dropdown and button with visible steps before any interactions. Cover each explicitly named dropdown option with a select step in one of the executable cases. Verify submission and validation using action-and-result cases when required.',
      'Cover consequential user behaviors, including a correct output on an example with known expected result.',
      'When restarting must reset several observable counters, exercise a real action that makes each counter nonzero before restart. Assert each named counter before and after restart, including hit counts when requested.',
      ...(groupedCapacity ? [`Use the named dropdown choices ${groupedCapacity.groups.join(', ')} and the actual booking button. Under one relevant business rule, observe all the named capacity outputs before a booking and after, checking that only the selected group loses one place. Include a real selection for each choice. In the other feature cases test rejection at the capacity limit, release on cancellation, and the approved records. Do not use checkbox rules for this workflow.`] : []),
      'Use exactly role, label, text or testid for target.by. Use testid for stable data-testid locators; CSS selectors and canvas are not locator kinds. Use an exact text locator only for the same visible text.',
      'At least one case needs a real interaction. End every case with an assertion.',
      'Invent stable accessible labels if the user left the UI unspecified. Use exact English role tokens such as button and heading in role locators.',
      'Use text for rendered labels, outputs and data-testid elements. Use value only for an editable input, textarea or select located by label or editable role.',
      'A visible assertion proves at least one matching element exists. To act on one record or verify each row, use a unique test ID or accessible name for that record. For a native select, use exact visible labels for nonempty choices. An empty select value requires a selectable empty option. When the placeholder cannot be selected again, start on a clean page to test the unselected state.',
      'When a remove or cancel control belongs to each record, show two distinct records first. In one case, assert both visible, activate the named or test-ID control for one record, and assert that same record is hidden and the other is still visible. Use exact entered record text, row roles or stable row test IDs for both assertions. Label the case with the operation from the confirmed scope.',
      'When checking that an editable field has a requested accessible label, use a visible assertion targeting that label. Never use text on an input targeted by fill or select.',
      'Use the checked step with value checked or unchecked to verify the actual checkbox state, not its HTML value or an inferred count.',
      'Use visible with an exact text locator to check that the named text appears. A text assertion must carry the expected rendered string, especially when its locator already names nonempty text.',
      'If the user or clarification gives displayed results with units, punctuation, decimal places or other formatting, keep the complete literal in each relevant text assertion. Do not replace a displayed result by a bare number.',
      'Use an empty role for other locator kinds, empty value for actions that do not use one, and empty question unless a core rule is ambiguous.',
      'Ask one short clarification if business semantics cannot be inferred or data must survive reload, which the current app runtime does not support.',
      'When the user asks you to clarify before building or modifying the app, submit that question. A request to ask before generation is part of the change intent, not a project inspection.',
      'For a follow-up preserve unaffected prior behavior.',
      'Set removesFeature to true when changing an existing application removes or hides a control or behavior. State the user-visible effect on behavior, access and existing data in removalImpact. Set it to false and leave removalImpact empty for unrelated work, archive and restore. The host handles consent. Once the target is clear, provide the executable plan and use question only to obtain a missing business fact.',
      'When removalControl is supplied, replay each confirmed removalNavigation role and exact name in order in the same case, then assert hidden using removalControl.role and removalControl.name with target.by set to role. Do not perform another interaction before that assertion. The host reports which data and versions survive.',
      'Never write commentary in question. Set question to an empty string once all needed business facts are known. The host asks for change consent.',
      ...(useStructuredPlan ? [
        'Supply one stable descriptive rule ID per required behavior, and reference those same IDs in the cases. Treat explicit requirements as authoritative.',
        'Use capability linear-number for applying a factor and offset to an entered value, increment-number for adding or subtracting a fixed amount from the current score or number, reset-state for reset, and count-boolean for counting selected or unselected flags. Every known capability needs an interaction and a text or value assertion with a known expected output.',
        'For a checklist count starting with two unchecked items, keep the initial count check, click the first item, check the count of one, click the same item to clear it when required, and check the count of two again. Keep that sequence in the count rule and use the same result locator. Include literal checkbox names in the interaction; ordinary checkbox labels are already supported.',
        'Use one count rule for a counter and its related transitions. In one case assert its initial value, click the checkbox, assert the new count, and if deselection is required, click it again and assert the restored count. Do not use a standalone initial-state rule. Check field labels as part of their corresponding interaction.',
        'When multiple named counters must restore on undo, name each in its case. Use a different exact test ID for each checkbox and each result, namespaced by the respective list, and test both transitions for each counter.',
        'If counts must change independently, in each count case assert other counts at the start, after checking that item and after unchecking it. At each of the three points verify they stayed unchanged.',
        'When the user requires preserving already-selected items elsewhere, put all those peers in a single case. Start with the specified selected items or select them first. Use direct checked assertions for the same peer checkboxes before and after each active click, and verify that their counts stay unchanged. No deselection check is needed unless requested.',
        'If the user asks to keep other checkboxes unchanged without asking for preselected items, use checked assertions proving the same state at each observation. An initially unchecked peer may remain unchecked.',
        'If the user specifically requests both checked and unchecked peer states be preserved, verify both starting states for each active list. You can use separate cases, or group distinct observations around successive operations.',
        'If the user requests a mixed peer list, put a checked item and a different unchecked item of that peer list in the same case before the same active operation. Give both their own list-prefixed test IDs. Assert both states and the peer count before and after the active operation. Uniform cases run separately cannot verify a simultaneous mixture.',
        'Use formula-number for an explicitly requested nonlinear calculation of one number, if its expression fits numbers, input, add, subtract, multiply, divide, min, max, absolute and sqrt. Squaring a value is nonlinear. Consider only requested behavior; a title or label does not introduce a calculation.',
        'For linear-number and each formula-number rule, invent one stable data-testid for the result when the user did not specify it. Fill the same input, click the same button and check the result for three distinct inputs using that test ID and consistent units. Keep formatting with the formula it applies to. A formula case must check changing output, including the required display precision.',
        'For an increment, each case opens on a clean page. Assert the starting output in every increment case, replay the requested number of clicks and assert the new output. For an extra plus-one click, use 0 → click → 1 → click → 2 in the same case. Calculate the same increment after a reset.',
        'Use a separate case for a reset with its own reset-state rule. End that case by asserting the reset value. In the increment rule, demonstrate the fixed delta using only the increment button.',
        'Use missing if a required behavior cannot be expressed as one of those capabilities. Explain the gap in reason. A plain UI control is not a separate rule unless the user specified its behavior.',
        'For every entry in clockRequirements, include that distinct interaction under a missing rule for the clock-based date, time or timestamp display. Never classify it under count-boolean, even when the same click changes a count.',
        'For current-clock output use the named trigger and same output twice in a single case, clicking and applying action clock each time. Select a named button by its role and exact accessible name. Restore the preconditions between observations if needed, for example uncheck a checkbox before checking it again. Use the exact requested format. The browser changes its controlled clock before each observed click. A visibility-only assertion does not verify a clock.',
        'When a clock requirement names a header or footer, put that region on the clock locator and use a separate output in that actual HTML region. Include evidence for each requested location.',
        'A custom keyboard shortcut is a missing capability. Freeze a press step using the requested shortcut key on a focusable control and verify the actual resulting change.',
        'A requested feature removal alone is not a catalog gap. In a preserved behavior case, use a hidden assertion for the removed control and keep the actual retained behavior covered. Version and project record retention are provided by the host and are not app capabilities. Preserve the chosen version as historical evidence. A request to keep existing data on an in-memory app does not introduce persistence unless it explicitly asks to retain data across reloads or sessions.',
        'Set delivery to pptx when the user asks for a downloadable PPTX. Map the explicit export feature to a download step with role button, the exact export button label and the exact filename. The download step itself clicks that button and completes the host confirmation. Do not click it again in a separate step. When the draft already has a feature for export, do not add another rule or case for delivery or file naming. A title edit that mentions a fixed download name still tests title editing. Use delivery null for other applications.',
        'The download step checks the filename in the browser download and parses the downloaded deck. Require an additional in-app filename label only when the user explicitly requested one.',
        'For a confirmed draft, every PPTX download must use the fixed safe filename supplied in confirmedPptxName and the same accessible button. A Chinese document title is separate from the file name. Do not ask the user to choose a filename when the host has supplied a default.',
        'If previousExport exists, keep its presentation download unless the user explicitly removes it. Preserve the previous file name and export button unless the request replaces them. An unrelated edit still needs an actual download check.',
        'For presentation creation, combine the user-provided realistic sample into a small number of executable cases. Repeat the input and generation actions before each check that needs the generated slide state, because each case opens a clean page.',
        'For preview that updates as the user edits, fill the editable field and assert its exact literal rendered content by a stable preview test ID or named heading. For navigation-only preview, operate the actual page control and check a specific rendered slide heading or body from the newly selected page. For an initial presentation case, check a concrete initial slide heading or body and the numerical page count if specified, before any edit or click. No status messages or static instructions. Place these witnesses inside the actual slide preview and use test ID names that identify the slide content. Use an append input and regenerate button only if approved.',
        'A live preview case may start with just fill(label, a new title or a single exact body line), then text(testid, that same exact value) on the preview. Give the output a preview-specific test ID. Do not insert a click between those two steps or add previewTextChange yourself.',
        'Verify specific preview slide content after generation with a stable data-testid text assertion or a named heading role. Do not use a bare text locator on text that may also appear in the form, and do not treat a deck title as an extra slide when covers are excluded.',
        'For a presentation tool that accepts an appended editing instruction, use a case that starts from the initial slide input and preview, fills the distinct append instruction control, clicks regenerate, checks the exact changed slide heading and body using separate stable non-text locators such as data-testid, and downloads that updated deck in the same case. Link the append feature to this rule in featureCoverage. Preserve punctuation and use an example from the confirmed feature when supplied.',
        'For each confirmedAppend scenario you are given exact inputLabel, applyLabel, command, heading, body, and separate test IDs. Copy these values verbatim into the case for the indicated featureIndex, with an explicit visible check before reading the text of each test ID. Start from a real baseline page: fill either an outline and generate, or edit a page heading/body and assert its rendered preview text. Include a separate export case; the host can bind the approved append sequence to those real input and download controls.',
        'For each confirmedOutline scenario, fill titleLabel and outlineLabel with actual realistic title and pipe-delimited slide samples. The host binds the approved generate button and checks the first content heading and body with the supplied preview test IDs.',
        'For the download in an append case, provide deck.slides with the actual ordered heading and description for all initial and appended slides. If a cover is within the proposed layout, specify its expected heading and description as the first slide. Do not omit the initial or appended pages or substitute the baseline deck for the updated deck.',
        'For ordinary body text split into bullet lines or paragraphs, list the exact edited slide body lines separately in deck.slides[].paragraphs and omit description on that slide. Preserve all approved punctuation, title, slide order and untouched slides. Only use a single description for a single paragraph; do not add punctuation or combine multiline input.',
        'Test export from a completed presentation. Include any in-app review or approval that the user explicitly requires. Otherwise, only the workbench needs to confirm the download. Do not click a disabled control merely to test its disabled state.',
        'Use runtime in-memory for supported behavior. When the user explicitly requires persistence, accounts, or outbound service calls, use persistent, account, or external and explain the requirement. If these needs are ambiguous, ask first.',
      ] : []),
    ].join(' '),
    tools: referenceTool ? [submit, referenceTool] : [submit],
  });
  const planningRequest = { ...input, userStatements, ...(input.confirmedDraft ? { confirmedPptxName, confirmedOutline, confirmedAppend } : {}),
    independentScope: { removesFeature: requestRemovesFeature, isolatedPeers, removalControl, removalNavigation, clockRequirements } };
  for (const freshAttempt of [false, true]) {
    previousRejection = undefined;
    repeatedRejection = false;
    const request = freshAttempt ? { ...planningRequest, priorPlanRejections: [...rejections].slice(-3),
      retryInstruction: 'Start a fresh acceptance plan for the same scope. Address the supplied validation diagnostics. Use the acceptance tool immediately and submit a complete decision. Host confirmation follows a complete removal plan.' } : planningRequest;
    try {
      await runner.run(reviewer, JSON.stringify(request), { maxTurns: useStructuredPlan && !freshAttempt ? 6 : 4, signal });
    } catch (error) {
      if (!(error instanceof MaxTurnsExceededError)) throw error;
    }
    if (planningFailure) throw planningFailure;
    if (frozen) return frozen;
    if (rejections.size && !input.confirmedDraft) break;
  }
  if (rejections.size) throw new RunFailure('acceptance_plan_invalid', 'Acceptance planning did not produce a valid test plan.');
  throw new RunFailure('acceptance_plan_missing', 'The acceptance planner produced no executable plan');
}

async function inspectApplication(runner, instruction, workspace, projectFacts, signal) {
  const read = tool({
    name: 'inspect_source', description: 'List or read files in the chosen saved application version.',
    parameters: z.object({ paths: z.array(z.string()).max(24) }),
    execute: async ({ paths }) => workspace.read(paths),
  });
  const inspector = new Agent({
    name: 'Project inspector', model, tools: [read], modelSettings: { maxTokens: 2000, parallelToolCalls: false },
    instructions: 'Answer in the user language using the supplied project facts and read-only source tool. Cite source paths where applicable. Separate observed results from unknowns. Do not invent version or evidence details.',
  });
  const request = JSON.stringify({ instruction, project: projectFacts });
  let response;
  try {
    response = await runner.run(inspector, request, { maxTurns: 4, signal });
  } catch (error) {
    if (signal?.aborted || !isIncompleteModelResponse(error)) throw error;
    response = await runner.run(inspector, request, { maxTurns: 4, signal });
  }
  const summary = String(response.finalOutput ?? '').trim().slice(0, 2500);
  return summary ? { status: 'inspected', summary } : { status: 'failed', code: 'inspection_failed', reason: '查询没有得到可用结果，可以重新查询此版本。' };
}

export async function generateApplication({ instruction, baseFiles = {}, previousPlan, projectFacts, acceptedPlan, baseRepresentation, specCheckpoint, readOnly, conversionAnswer,
  explicitChangeConfirmation, previousExport, allowExportRemoval, enableSpecs, checkpointSpec, reserve, onCheckpoint, findToolReceipt, readBaseArtifact, onPlan,
  originalInstruction = instruction, approvedPlan, userAnswers,
  onEvent = async () => {}, signal, confirmedDraft, priorDraft, sourceBuild, sourceDraftRestored, sourceBuildLimit = 3, sourceVerification, retryEvidence, onSourceBuild, modelProfile }) {
  let runner;
  const getRunner = () => runner ??= createRunner(reserve, modelProfile);
  const referenceTool = officialDocsTool(signal);
  const workspace = createWorkspace(baseFiles, onCheckpoint);
  if (readOnly) return inspectApplication(getRunner(), instruction, workspace, projectFacts, signal);
  if (conversionAnswer !== undefined && conversionAnswer !== '确认转换') return { status: 'failed', code: 'conversion_not_approved', reason: '本次未确认源码转换，原规格版本保留。' };
  if (explicitChangeConfirmation === 'rejected') return { status: 'failed', code: 'change_not_approved', reason: '本次修改未确认，已有版本保留。' };
  if (!acceptedPlan) await onEvent('run.progress', { phase: 'requirements', state: 'started' });
  const routeOptions = {
    needsShortcut: /\bkeydown\b|\bkeyboard shortcut\b|键盘快捷键/i.test(originalInstruction),
    preserveRepresentationOnRemoval: Boolean(baseRepresentation && /^(?:please\s+)?(?:only remove\b|remove [^.!?\n]{1,90} and only (?:this|that) (?:feature|button|control)\b)|^(?:请)?仅(?:移除|删除)/i.test(originalInstruction.trim())),
    resetControls: baseRepresentation?.spec?.view.filter(({ kind, action }) => kind === 'button' &&
      baseRepresentation.spec.actions.some(({ id, kind }) => id === action && kind === 'reset-state')).map(({ label }) => label),
  };
  const scopeInput = { instruction, originalInstruction, confirmedDraft, userAnswers, project: projectFacts };
  const { plannedRemoval, runtimeAssessmentVersion: approvedRuntimeVersion, ...proposal } = acceptedPlan ?? approvedPlan ?? await planRequirements(getRunner(), {
    ...scopeInput, previousPlan, previousExport, allowExportRemoval,
    priorDraft,
    confirmationReceived: explicitChangeConfirmation === 'confirmed', mustConfirm: explicitChangeConfirmation === 'required',
    knownRemovalControls: baseRepresentation?.spec.view.filter(({ kind }) => appSpecControlRoles[kind]).map(({ kind, label }) =>
      ({ name: label, role: appSpecControlRoles[kind] })) ??
      previousPlan?.cases.flatMap(({ steps }) => steps.filter(({ action, target }) => ['click', 'fill', 'select', 'visible'].includes(action) &&
        target.by === 'role').map(({ target }) => ({ name: target.name, role: target.role }))),
    completeRemovalInventory: Boolean(baseRepresentation),
    inspectRemovalControl: readBaseArtifact && (async (name, navigation) => {
      const base = readBaseArtifact();
      const toolchain = await resolveJobToolchain(undefined, { signal });
      const result = await isolatedJob('verify', { ...base, inspectControl: { name, navigation } }, { signal, toolchain });
      if (result.status === 'control_unreachable' && result.artifactDigest === base.artifactDigest) return { matches: 0, at: result.at };
      if (result.status !== 'control_inspected' || result.artifactDigest !== base.artifactDigest) {
        throw new RunFailure('baseline_inspection_failed', '无法核对所选版本中的控件，请打开该版本后重试。');
      }
      return result;
    }),
  }, signal, enableSpecs, routeOptions, onEvent, referenceTool);
  let plan = proposal;
  // An old pending approval has not been accepted yet. Recheck its scope once before authoring.
  if (!acceptedPlan && approvedPlan?.goal && approvedRuntimeVersion !== runtimeAssessmentVersion) {
    const { runtimeAssessment } = await readRequestScope(getRunner(), scopeInput, signal);
    if (runtimeAssessment.status) plan = runtimeAssessment;
    if (runtimeAssessment.question) plan = { status: 'verification_limit',
      reason: `旧审批的方案还需明确运行条件。${runtimeAssessment.question}请补充到保留的需求中后重新提交。` };
  }
  if (plan.question) return { status: 'needs_clarification', question: plan.question, suggestion: plan.suggestion, draft: plan.draft };
  if (plan.status === 'verification_limit' || plan.status === 'unsupported') {
    const code = plan.status === 'verification_limit' ? 'verification_limit' : 'runtime_unsupported';
    const evidence = plan.missingCapabilities ? { missingCapabilities: plan.missingCapabilities } : {};
    await onEvent('requirements.adjustment_required', { category: plan.status, code, summary: plan.reason, ...evidence });
    return { status: 'failed', code, ...evidence,
      reason: plan.status === 'verification_limit' ? plan.reason : `应用运行环境暂不支持该需求。${plan.reason}` };
  }
  if (plan.intent === 'inspect') return inspectApplication(getRunner(), instruction, workspace, projectFacts, signal);
  if (plan.intent === 'archive' || plan.intent === 'restore') return { status: 'lifecycle', command: plan.intent };
  if (projectFacts?.archived) return { status: 'failed', code: 'project_archived', reason: 'Restore the archived project before changing it' };
  if (!acceptedPlan && !approvedPlan && (explicitChangeConfirmation === 'required' || (plannedRemoval && projectFacts?.selectedVersionId))) {
    const approvalScope = plannedRemoval ? `你的修改请求为「${originalInstruction}」。` : plan.goal;
    return { status: 'needs_clarification', question: changeApprovalQuestion(approvalScope, plannedRemoval),
      approvalPlan: { ...plan, runtimeAssessmentVersion } };
  }
  if (baseRepresentation && plan.route === 'source' && !plan.transition) {
    if (conversionAnswer === undefined) {
      await onEvent('generation.conversion_requested', { reason: plan.routeReason, rules: plan.rules.map(({ id, capability }) => ({ id, capability })) });
      return { status: 'needs_clarification', question: specConversionQuestion, approvalPlan: { ...plan, runtimeAssessmentVersion } };
    }
    const { digest: priorDigest, ...input } = plan;
    plan = freezeRulePlan({ ...input, transition: 'appspec-to-source' });
  }
  const toolchain = await onPlan?.(plan);
  if (!acceptedPlan) {
    await onEvent('requirements.accepted', { goal: plan.goal, cases: plan.cases.map(({ id, title }) => ({ id, title })) });
    if (plan.route) await onEvent('generation.routed', { route: plan.route, ...(plan.delivery ? { delivery: plan.delivery } : {}), reason: plan.routeReason,
      rules: plan.rules.map(({ id, capability }) => ({ id, capability })) });
    await onEvent('run.progress', { phase: 'requirements', state: 'completed' });
  }
  if (plan.route === 'appspec' || plan.route === 'extension') {
    await onEvent('run.progress', { phase: 'generation', state: 'started' });
    return generateSpecApplication({ runner: getRunner(), model, instruction, plan, toolchain, baseFiles, baseRepresentation,
      specCheckpoint, checkpointSpec, reserve, onEvent, signal });
  }

  let buildCount = 0;
  let failedBuildRevision = retryEvidence?.buildFailure?.sourceDigest;
  let candidate = sourceBuild?.sourceDigest === workspace.current().revision ? sourceBuild : undefined;
  let verification = candidate && sourceVerification?.artifactDigest === candidate.artifactDigest &&
    sourceVerification.requirementsDigest === plan.digest ? sourceVerification : undefined;
  async function buildWorkspace() {
    signal?.throwIfAborted();
    const { files, revision } = workspace.current();
    if (candidate?.sourceDigest === revision) return { status: 'built', artifactDigest: candidate.artifactDigest };
    if (buildCount >= sourceBuildLimit || (reserve && !await reserve('build'))) return { status: 'build_budget_exceeded' };
    buildCount += 1;
    await onEvent('run.progress', { phase: 'build', state: 'started' });
    const result = await isolatedJob('build', { files, pptxExport: plannedPptxExport(plan) }, { signal, toolchain });
    if (result.status === 'built' && result.sourceDigest !== revision) throw new Error('Build source digest mismatch');
    candidate = result.status === 'built' ? result : undefined;
    failedBuildRevision = candidate ? undefined : revision;
    verification = undefined;
    if (candidate) await onSourceBuild?.(candidate);
    const summary = candidate ? { status: result.status, artifactDigest: candidate.artifactDigest } : { ...result, sourceDigest: revision };
    await onEvent(candidate ? 'build.completed' : 'build.failed', summary);
    await onEvent('run.progress', { phase: 'build', state: candidate ? 'completed' : 'repairing' });
    return summary;
  }

  async function verifyWorkspace() {
    signal?.throwIfAborted();
    if (!candidate || candidate.sourceDigest !== workspace.current().revision) return { status: 'build_first' };
    if (!verification) {
      await onEvent('run.progress', { phase: 'verification', state: 'started' });
      verification = await isolatedJob('verify', verificationJobInput(candidate, plan), { signal, toolchain });
      await onEvent('verification.completed', verification);
      await onEvent('run.progress', { phase: 'verification', state: verification.status === 'verified' ? 'completed' : 'repairing' });
    }
    return verification;
  }
  const read = tool({
    name: 'read_workspace', description: 'Read the revision, list files, and optionally load file contents.',
    parameters: z.object({ paths: z.array(z.string()).max(24) }),
    execute: async ({ paths }) => workspace.read(paths),
  });
  const patch = tool({
    name: 'patch_workspace', description: 'Atomically stage source files. Set readyToVerify to true when all imported files are present and this revision should be built and tested. Pass full contents for create and update, a headerless V4A patch for edit, or empty content for delete.',
    parameters: z.object({ expectedRevision: z.string(), readyToVerify: z.boolean(), operations: z.array(operation).min(1).max(8) }),
    execute: async (input, context, details) => {
      signal?.throwIfAborted();
      const { expectedRevision, readyToVerify, operations } = input;
      const callId = details?.toolCall?.callId;
      const inputDigest = digest(input);
      const replay = callId && await findToolReceipt?.(callId, inputDigest);
      if (replay) return replay;
      const result = await workspace.patch(expectedRevision, operations, { callId, inputDigest });
      if (result.status !== 'applied') {
        await onEvent('workspace.rejected', { status: result.status, path: result.path });
        return result.status === 'invalid_diff' ? { ...result, repair: 'Read the current file and use an update with the entire corrected file. Do not repeat this rejected diff.' } : result;
      }
      await onEvent('workspace.changed', { revision: result.revision, paths: result.paths });
      if (!readyToVerify || !result.paths.includes(entrypoint)) return result;
      const compiled = await buildWorkspace();
      return { ...result, validation: compiled.status === 'built' ? await verifyWorkspace() : compiled };
    },
  });
  const build = tool({
    name: 'build_candidate', description: 'Compile the current workspace with fixed dependencies and return build diagnostics.',
    parameters: z.object({}),
    execute: buildWorkspace,
  });
  const verify = tool({
    name: 'verify_candidate', description: 'Execute the frozen behavioral checks against the current build. Use the evidence to repair failures.',
    parameters: z.object({}),
    execute: verifyWorkspace,
  });
  const hasVerifiedCandidate = () => candidate?.sourceDigest === workspace.current().revision && verification?.status === 'verified' &&
    verification.artifactDigest === candidate.artifactDigest && verification.requirementsDigest === plan.digest &&
    verification.results.length === plan.cases.length && plan.cases.every(({ id }) => verification.results.some((item) => item.id === id && item.passed)) &&
    digest(candidate.artifact) === candidate.artifactDigest;
  const segmentChecked = () => buildCount >= sourceBuildLimit && candidate?.sourceDigest === workspace.current().revision &&
    verification?.status === 'check_failed';
  if (!candidate && sourceDraftRestored && !retryEvidence?.buildFailure) await buildWorkspace();
  if (candidate && !verification) await verifyWorkspace();
  if (plan.routeReason === rangeRoute && !previousPlan && !projectFacts?.selectedVersionId) {
    const { clarificationAnswers } = requestHistory({ instruction, originalInstruction });
    const range = targetRangeProposal(originalInstruction, clarificationAnswers.map(({ answer }) => answer));
    if (range?.digest === plan.digest) {
      const files = compileTargetRange();
      if (!Object.keys(workspace.current().files).length) {
        await onEvent('run.progress', { phase: 'generation', state: 'started' });
        const operations = Object.entries(files).map(([path, content]) => ({ action: 'create', path, content }));
        const seeded = await workspace.patch(workspace.current().revision, operations);
        if (seeded.status !== 'applied') throw new Error('The target range source could not be staged');
        await onEvent('workspace.changed', { revision: seeded.revision, paths: seeded.paths });
      }
      if (workspace.current().revision === digest(files) && (candidate || (await buildWorkspace()).status === 'built')) await verifyWorkspace();
      if (hasVerifiedCandidate()) return { status: 'ready', plan, summary: plan.goal, files: workspace.current().files, build: candidate, verification, toolchain };
      return { status: 'source_unverified', code: verification?.status === 'check_failed' ? 'verification_failed' : 'build_failed',
        reason: 'The target range did not pass its frozen checks' };
    }
  }
  if (plan.route === 'source' && plan.routeReason === standardPlatformRoute && !previousPlan &&
      confirmedDraft && isUnspecifiedPlatformGameRequest([originalInstruction])) {
    const gameplay = plan.cases.flatMap(({ steps }) => steps).find(({ action }) => action === platformGameDelivery.action);
    const points = Number(gameplay?.value || 1);
    if (gameplay && isStandardPlatformDraft(confirmedDraft, points)) {
      const files = compilePlatformGame(plan.goal, points);
      if (!Object.keys(baseFiles).length) {
        const operations = Object.entries(files).map(([path, content]) => ({ action: 'create', path, content }));
        await onEvent('run.progress', { phase: 'generation', state: 'started' });
        const seeded = await workspace.patch(workspace.current().revision, operations);
        if (seeded.status !== 'applied') throw new Error('The standard gameplay source could not be staged');
        await onEvent('workspace.changed', { revision: seeded.revision, paths: seeded.paths });
      }
      if (workspace.current().revision === digest(files) && (candidate || (await buildWorkspace()).status === 'built')) await verifyWorkspace();
    }
  }
  const appScope = normalizeWorkbenchDeliverables(confirmedDraft, [originalInstruction]);
  const generator = new Agent({
    name: 'Application generator', model,
    modelSettings: { maxTokens: 8500, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => hasVerifiedCandidate() || segmentChecked()
      ? { isFinalOutput: true, finalOutput: plan.goal }
      : { isFinalOutput: false },
    instructions: [
      officialDocsInstructions,
      'Fulfill the user goal in a sandboxed React web application. Use your tools to inspect, edit, build, test and repair it.',
      'Use src/main.tsx as the entry and createRoot on the existing #root. The host supplies HTML and build config. Only write files under src/ with a simple .ts, .tsx or .css suffix. Do not create .d.ts, package files or HTML. Use only React, ReactDOM, relative TS/TSX/CSS imports and the explicitly approved PPTX package when requested.',
      'The iframe disallows form submission: never use submit buttons or form onSubmit to trigger app logic. Use type=button with onClick, and handle Enter on the input if appropriate.',
      'Write all visual styling in CSS. Use the browser for local interaction only. Keep unchanged project behavior unless the request replaces it.',
      'Batch all related source edits into one patch call when possible. Time and model-call budgets include verification and repair.',
      'You may be continuing the same task from a saved checkpoint. Read existing source before editing. Use supplied retryEvidence to change the actual failed behavior and avoid repeating a rejected diff or an unchanged build. When a diff was invalid, use the current full-file update instead.',
      'On repair after partial verification, preserve all checks that passed and make a targeted fix for the remaining ones. The host keeps the frozen plan and may start a new segment from the checked revision.',
      'The independent checks are immutable. Implement their interactions and expected business behavior along with all user requirements.',
      'Use the case locators and option labels exactly. For selects prefer a separate label with htmlFor matching the select ID. For an empty select step, keep an enabled option with value="" and a useful user-facing label. If two controls share a visible name, use the frozen unique test IDs or accessible names for actions on individual records.',
      'When cases refer to numbered record IDs, assign the suffix once at creation using an increasing sequence starting at zero. Use that same suffix in every control and row ID for the record. Never derive identity from array position, sorting, deletion, or filtering.',
      'Keep exact amount assertions visible as their own text. If amounts also have signs, currency or units, put those decorations outside the text element used for the numeric amount; keep the correct business meaning visible to users.',
      'If appScope is provided, implement its required application features. Workbench delivery of same-version source and acceptance belongs to the workbench, unless the user explicitly required those receipts as part of the generated application itself.',
      'Set readyToVerify to true only after all source files and their imports are in the same or a previous patch. If staging multiple patches, use false until the last one. A ready patch builds and runs the frozen checks. Repair the actual diagnostics. Use a single atomic patch when the complete change fits.',
      'Only finish after the current revision passes verification or a real inability to proceed.',
      ...(plan.cases.some(({ steps }) => steps?.some(({ action }) => action === platformGameDelivery.action)) ? [platformGameImplementation] : []),
      ...(plan.delivery === 'pptx' ? [
        'For a new small presentation tool, prefer one self-contained src/main.tsx and an optional src/styles.css. Avoid splitting the preview, parser and renderer into separate modules unless the requirement needs it.',
        'Use the bundled pptxgenjs package with import pptxgen from "pptxgenjs". Build slides from the same title, headings and bullets shown in the preview.',
        'If the frozen download expects ordered paragraphs, export each exact preview body line as a separate PowerPoint paragraph in that order. Do not join lines with invented punctuation. A single description expects a matching PowerPoint paragraph.',
        'When the user requests applying appended instructions inside the preview, implement local deterministic supported edits and show examples beside the control. Produce the same updated content in preview and export. Preserve user text and punctuation verbatim where expected. Give separate repeated UI text stable unique preview targets and keep actions clear of sticky overlays.',
        `Mark the one real slide preview with a named section, e.g. <section data-testid="${pptxPreviewLandmark}" aria-label="幻灯片预览">. Put frozen slide heading and body test IDs on their actual rendered content inside that section, never on form values, live announcements or status messages. Outline slide test IDs select the first matching heading and body there. The appended slide IDs must be absent until the append command is applied, then identify only the newly added slide heading and body.`,
        'In the Export button click handler call const file = await deck.write({ outputType: "arraybuffer" }); then (window as Window & { workbenchDownloadPptx: (name: string, bytes: ArrayBuffer) => void }).workbenchDownloadPptx(fileName, file as ArrayBuffer). The parent displays the download for user confirmation. Use the exact button and .pptx file name in the frozen check and no external services.',
      ] : []),
    ].join(' '),
    tools: [read, patch, build, verify, referenceTool],
  });
  let response;
  if (!hasVerifiedCandidate() && !segmentChecked()) {
    await onEvent('run.progress', { phase: 'generation', state: 'started' });
    try {
      response = await getRunner().run(generator, JSON.stringify({ instruction, plan, retryEvidence, appScope,
        ...(verification?.status === 'check_failed' ? { currentVerification: verification.results } : {}) }), { maxTurns: 10, signal });
    } catch (error) {
      if (!(error instanceof MaxTurnsExceededError || isIncompleteModelResponse(error)) || (!hasVerifiedCandidate() && !segmentChecked())) throw error;
    }
  }
  if (!hasVerifiedCandidate()) {
    return { status: 'source_unverified', code: failedBuildRevision === workspace.current().revision ? 'build_failed'
      : verification?.status === 'check_failed' ? 'verification_failed' : 'source_unverified', reason: 'No current candidate passed all frozen checks' };
  }
  return { status: 'ready', plan, summary: response?.finalOutput ?? plan.goal, files: workspace.current().files, build: candidate, verification, toolchain };
}

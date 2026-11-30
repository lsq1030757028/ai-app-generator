import { Agent, MaxTurnsExceededError, ModelBehaviorError, tool } from '@openai/agents';
import { z } from 'zod';
import { maxAcceptanceCases } from './contracts.mjs';
import { defaultPptxFileName, pptxFileName, supportedAppRuntime } from './preview-policy.mjs';
import { officialDocsInstructions } from './official-docs.mjs';
import { coversPlatformGameplay, describePlatformGameplay, describeStandardPlatformGoal, isUnspecifiedPlatformGameRequest, mentionsPlatformShortcut, readPlatformCoinReward, standardPlatformAssumption, wantsPlatformGame } from './product-behavior.mjs';

const line = (max) => z.string().trim().min(1).max(max);
const draftContent = {
  goal: line(250),
  features: z.array(line(200)).min(1).max(maxAcceptanceCases),
  assumptions: z.array(line(160)).max(5),
};
export const specDraftInput = z.strictObject({ ...draftContent, evidence: z.array(z.strictObject({
  statement: line(280), source: z.enum(['user', 'capability', 'judgment']),
})).min(1).max(8) });
const confirmedDraftInput = z.strictObject({ kind: z.literal('confirm-spec-draft'), ...draftContent });

const capabilities = {
  browser: '应用在本机浏览器中操作，可使用页面内存和交互组件。',
  pptx: `生成应用使用内置库制作 PPTX 文件；导出由工作台确认。文件名固定，默认 ${defaultPptxFileName}，文稿标题可编辑。`,
  isolation: '生成应用无法调用外部模型或外部服务，预览中的应用数据在刷新后重置。',
  preview: '构建并通过浏览器验收后交付可操作应用、源码及验收结果。',
};
const presentationTerms = /\b(?:pptx?|powerpoint|slide deck|presentation (?:slides?|editor|maker|tool|builder))\b|幻灯片|演示文稿|演示稿/iu;
const formalCommandSyntax = /(?<![a-z0-9/])\/[a-z][a-z0-9_-]*\s*[:：]/iu;
const typedCommandMode = /(?:确定性|自然语言|(?:排版|编辑|文字|文本))\s*(?:命令|指令)|(?:输入|填写|追加|附加|粘贴)\s*(?:(?:一条|一行|一段)\s*)?(?:[^。；，\n]{0,8})?(?:命令|指令)|(?:在应用内|应用内).{0,8}追加.{0,8}要求|\b(?:typed|text|slash|formatting|editing)\s+commands?\b/iu;
const optionalEnhancements = [
  /上\s*[/／]\s*下移|上移|下移|前移|后移(?!除)|往[前后]挪|拖拽(?:重排|排序)|调整[^。；，\n]{0,16}(?:顺序|页序)|\b(?:reorder(?:ing)?|rearrange)\b|\bmove\b[^.,;\n]{0,25}\b(?:up|down)\b/iu,
  /重置(?:按钮|入口|全部|数据|名单|应用)|(?:整场|全量|全部)重置|清空(?:全部|名单|所有记录)|恢复(?:到|为)?(?:初始(?:示例|数据)|默认示例)|\breset\b[^.,;\n]{0,15}\b(?:all|demo|initial|sample|application)\b/iu,
  /自动(?:缩小|调整)(?:文字|字体|字号)|(?:自动缩字|按页缩小字号)|\b(?:auto[- ]fit|automatically shrink)\b/iu,
  /(?:拒绝|禁止|避免|不允许)[^。；，\n]{0,12}(?:同名|重名|重复报名)|(?:同名|重名|重复报名|已存在的姓名)[^。；，\n]{0,24}(?:拒绝|拦截|允许)|\b(?:prevent|reject) duplicate (?:names|registrations|signups)\b/iu,
  /(?:内置|预置|默认|初始|首次加载|首次打开)[^。；，\n]{0,22}(?:示例|样例|演示数据)|\b(?:preloaded|built-in|initial)\s+(?:demo|sample|example)\b/iu,
];
const scopeNegation = /(?:不(?:是|做|要|用|含|支持|提供|使用|加入|采用|需要)?|无(?:需|须)?|避免|取消|\b(?:without|not|no))\s*(?:(?:再|任何|导出|下载)\s*)?$/iu;
const presentationExport = /(?:导出|下载|保存为)\s*(?:为\s*)?\.?(?:pptx?|幻灯片)|\.?(?:pptx?|幻灯片)\s*(?:文件\s*)?(?:导出|下载)|\b(?:export|download|save)\s+(?:as\s+)?(?:an?\s+)?\.?(?:pptx?|powerpoint)\b|\bpptx\s+(?:export|download)\b/iu;
const cancelsPresentationGoal = /(?:不要|不再做|放弃|不做|取消)\s*(?:pptx?|幻灯片|演示文稿|演示稿)\s*(?:工具)?(?=$|[。；，、！？.,;!?])|\b(?:drop|no longer want)\s+(?:the\s+)?(?:pptx?|powerpoint|presentation editor)\b/iu;
const cancelsExport = /(?:取消|移除|不(?:要|再|需要)?|无需)\s*(?:导出|下载)|\b(?:no|remove|without|disable|do not|don't)\s+(?:export|download)\b/iu;
const appendsInstructions = /(?:追加|补充)\s*(?:一条|一段)?\s*(?:修改|编辑)?(?:要求|指令)/u;
const explicitAppendEffect = /(?:追加|添加|新增|删除|移除)\s*(?:一页|页面|幻灯片)|加粗|改色|换色|字号|字体|排序|改写|替换|调整顺序|(?:修改|改变|更新)\s*(?:标题|正文|样式|颜色|排版)/u;
const addsSlideExample = /[「“](?:追加|添加|新增)\s*一页\s*[:：][^|」”]+\|[^」”]+[」”]/u;

function mentionsScope(statement, pattern) {
  return [...statement.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))]
    .some((match) => !scopeNegation.test(statement.slice(0, match.index).trimEnd()));
}

function businessQuote(statement) {
  return statement.split(/[。？！；，、\n.!?;,]/u).some((part) => {
    const text = part.trim();
    if (!/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(text)) return false;
    const genericChinese = /^(?:(?:请|麻烦|先|能否|可以|你|我|想|要|帮|给|做|写|拟|推荐|起草|出|一个|一份|一版|可用的|初版|规格|方案|还|没想好|具体功能|然后|等|确认|让我|审阅|后|再|生成|一下|看看|看下)\s*)+$/u;
    const genericEnglish = /^(?:(?:please|can|could|you|me|help|give|make|start|first|some|a|an|one|draft|spec|specification|plan|proposal|for|review)\s*)+$/iu;
    return !genericChinese.test(text) && !genericEnglish.test(text);
  });
}

function exactBusinessExcerpt(facts) {
  return facts.flatMap((fact) => fact.split(/[。？！；，、\n.!?;,]/u))
    .map((clause) => clause.trim().slice(0, 280).trimEnd()).find(businessQuote);
}
const proposalInput = z.strictObject({
  ...draftContent,
  evidence: z.array(z.strictObject({
    source: z.enum(['user', 'capability', 'judgment']),
    reference: line(280),
  })).min(1).max(8),
});

const pythonExecutionExclusions = [
  /(?:不|无需|禁止|移除|删除|取消|关闭|禁用|归档|恢复项目|教(?:学|初学者|用户)|教程|示范|讲解|如何|仅展示|只显示).{0,18}(?:执行|运行|Python)/iu,
  /\b(?:without|no|do not|don't|remove|disable|archive|tutorial|teach|how to)\b.{0,45}\b(?:run|execute|python)\b/iu,
];
const pythonExecutionRequests = [
  /^(?:(?:我)?(?:想要|想做|希望有|需要|请做|做|搭建|开发|生成)\s*(?:一个|个|一款)\s*)?(?:页面|应用|工具|IDE)?\s*(?:能够|能|可以|可|支持|必须)\s*在\s*(?:网页|浏览器|服务端|服务器|后台|云端)(?:页面)?\s*(?:中|内|里|上)?\s*(?:(?:真实地?|实际(?:地)?|直接|即时)\s*)?(?:运行|执行)\s*(?:用户(?:输入的)?\s*|任意\s*|自定义\s*)?(?:Python|(?:代码|脚本|程序).{0,10}Python)/iu,
  /^(?:点击\s*(?:运行|执行)\s*后\s*)?(?:在|由)\s*(?:网页|浏览器|服务端|服务器|后台|云端)(?:页面)?\s*(?:中|内|里|上)?\s*Python\s*(?:运行时|解释器|执行器).{0,8}(?:执行|运行)/iu,
  /^(?:点击|按下|点)\s*[「“"']?(?:运行|执行)[」”"']?.{0,15}(?:执行|运行)\s*Python/iu,
  /^(?:(?:build|make|create)\s+(?:an?\s+)?(?:(?:web|online|browser-based)\s+)?(?:IDE|notebook|code runner)\s+(?:that\s+)?(?:can\s+)?|(?:the )?(?:app|IDE)\s+(?:must|can|should)\s+|)\b(?:run|execute)\s+(?:(?:arbitrary|user-supplied)\s+)?Python(?:\s+(?:code|scripts?))?\s+(?:in (?:the |a )?(?:browser|web page)|on (?:the |a )?server)\b/iu,
];

function requiresPythonExecution(clause) {
  return !pythonExecutionExclusions.some((pattern) => pattern.test(clause)) &&
    pythonExecutionRequests.some((pattern) => pattern.test(clause.trim()));
}

const runtimeConstraints = [
  { id: 'python_execution', name: 'Python 执行环境', matchesClause: requiresPythonExecution,
    alternative: '可以先做 Python 脚本编辑器。执行脚本需要平台接入真实的 Python 运行环境。',
    disclosure: '当前预览不提供 Python 运行环境。' },
  { name: '外部服务', pattern: /(?:调用|接入|连接|依赖|使用|请求)\s*(?:(?:外部|第三方|云端|远程|在线)\s*(?:的\s*)?(?:AI|模型|接口|API|服务)|大模型|AI模型|OpenAI|DeepSeek|ChatGPT|GPT|LLM)|(?:外部|云端|在线)\s*(?:AI|模型).{0,16}(?:生成|创作|写|处理)|(?:HTTP(?:S)?|网络)\s*(?:请求|调用|访问|获取)|(?:从|通过)\s*(?:互联网|网络|网上|外网)\s*(?:下载|读取|获取|请求|拉取|访问|查询|抓取)|\b(?:call|use|access|connect to|invoke|request)\s+(?:an?\s+)?(?:external|third-party|cloud|remote|hosted)\s+(?:AI|model|API|service)|\b(?:call|invoke|request|access|use)\s+(?:the\s+)?(?:OpenAI|DeepSeek|ChatGPT|GPT|LLM)\s*(?:API|service|model)?|\b(?:send|make)\s+(?:an?\s+)?(?:https?|network)\s+requests?\b|\b(?:fetch|download|retrieve|pull)\b.{0,36}\bfrom (?:the )?(?:internet|web|external services?)\b/iu, alternative: '可使用预览内的固定本地规则处理内容。', disclosure: '当前预览不提供外部模型或服务调用。' },
  { name: '应用数据持久化', pattern: /自动保存|自动存入|刷新(?:页面)?后.{0,8}(?:恢复|保留)|跨(?:刷新|会话).{0,10}(?:持久|保存|恢复)|(?:服务器|云端|后台).{0,12}(?:保存|存储|持久化|数据库|记录|写入|同步)|(?:保存|存储|同步|写入).{0,12}(?:服务器|云端|数据库)|\blocalStorage\b|\bsessionStorage\b|\bIndexedDB\b|auto[- ]?save|persist.{0,24}(?:refresh|reload|sessions)/iu, alternative: '可在当前预览内编辑，并通过支持的导出操作保存成果。', disclosure: '当前预览不提供应用数据持久化。' },
  { name: '账号或多人协作', pattern: /会员账号|用户账号|注册(?:用户|账号|帐号|会员)|用户注册|账号(?:登录|系统)|用户登录|登录账号|多人协作|在线协作|\b(?:create|register|require)\s+(?:user\s+)?accounts?\b|\b(?:sign[- ]?in|authentication|real[- ]?time collaboration|multi[- ]user collaboration)\b/iu, alternative: '可在本机完成单人流程。', disclosure: '当前预览不提供多人协作。当前预览不提供账号登录。' },
  { name: '动态 PPTX 文件名', pattern: /文件名.{0,8}(?:取自?|来自|按|根据|随|使用|采用|等于|由).{0,14}(?:标题|输入|动态)|\bfile\s*name.{0,16}(?:matches|from|based on|depend).{0,18}(?:title|input)\b/iu, alternative: `文稿内容和标题可编辑，导出使用固定文件名 ${defaultPptxFileName}。`, disclosure: '当前预览不提供根据文稿标题变化的文件名。' },
];

export function unsupportedAppScope(statements, presentation = statements.some((statement) => mentionsScope(statement, presentationTerms))) {
  const clauseBreaks = /[，,。；;！!？?\r\n]|但(?:是)?|不过|\bbut\b/iu;
  const negated = /(?:不(?:需要|支持|提供|使用|允许|依赖|进行|默认|通过|用|会)?|无(?:需|须)?|禁止|避免|无需|不做|不应|without|no|not|never|don't)\s*(?:再\s*)?(?:任何\s*)?$/iu;
  const clauses = statements.flatMap((statement) => statement.split(clauseBreaks));
  return runtimeConstraints.filter(({ name, pattern, matchesClause }) => {
    if (name === '动态 PPTX 文件名' && !presentation) return false;
    if (matchesClause) return clauses.some(matchesClause);
    const matches = new RegExp(pattern.source, `${pattern.flags}g`);
    return clauses.some((clause) => Array.from(clause.matchAll(matches)).some((match) => {
      if (negated.test(clause.slice(0, match.index))) return false;
      if (name !== '应用数据持久化') return true;
      const continuation = clause.slice(match.index, match.index + match[0].length + 16);
      const explicitlyDisabled = /不(?:会|能|允许|做|提供|再|支持|应|需要|会自动)?(?:自动)?\s*(?:恢复|保留|保存|存储|记录|写入|同步)/u.test(continuation);
      const resetToExample = /(?:刷新|重载).{0,14}(?:恢复|回到)\s*(?:为\s*)?(?:初始|默认|空白|预置|内置|示例)/u.test(continuation);
      return !explicitlyDisabled && !resetToExample;
    }));
  });
}

export function mentionedPptxFileNames(statements) {
  const candidates = statements.flatMap((statement) => {
    const quoted = [];
    const text = statement.replace(/["'“「『`]([^"'”」』`\r\n]+\.pptx)["'”」』`]/giu, (_, fileName) => { quoted.push(fileName); return ' '; });
    const ascii = [...text.matchAll(/(?<![a-z0-9_.-])([a-z0-9_-][a-z0-9_.-]{0,89}\.pptx)(?![a-z0-9_.-])/giu)].map(([, name]) => name);
    const marked = [...text.matchAll(/文件名\s*(?:固定为|命名为|指定为|是|为|[:：])\s*([\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,89}\.pptx)(?![\p{L}\p{N}_.-])/giu)].map(([, name]) => name);
    return [...quoted, ...(marked.length ? marked : ascii)];
  });
  return [...new Set(candidates)];
}

export function readDraftConfirmation(answer) {
  let data;
  try { data = JSON.parse(answer); } catch {
    return /"kind"\s*:\s*"confirm-spec-draft"/u.test(answer) ? { status: 'invalid' } : null;
  }
  if (data?.kind !== 'confirm-spec-draft') return null;
  const result = confirmedDraftInput.safeParse(data);
  return result.success ? { status: 'confirmed', draft: result.data } : { status: 'invalid' };
}

export function asksForSpecDraft(text) {
  if (/我(?:先)?(?:审阅|审核|确认)(?:通过)?后(?:再)?(?:生成|开发|实现|构建)|等我(?:审阅|审核|确认).{0,8}再(?:生成|开发|实现|构建)|\bwait for my approval before (?:generation|generating|building)\b/iu.test(text)) return true;
  return /(?:你|由\s*AI|AI\s*来|麻烦|请).{0,20}(?:给|拟|写|推荐|出|起草).{0,12}(?:规格|方案)|(?:给|拟|写|推荐|出|起草)(?:我|一份|一版).{0,12}(?:规格|方案)|\b(?:propose|suggest|draft|recommend)\b.{0,45}\b(?:spec(?:ification)?|plan|approach)\b/iu.test(text);
}

const workbenchDelivery = '工作台交付同一版本的可操作应用、源码及浏览器验收结果。';
const explicitInAppReceipt = /(?:应用内|工具内|软件内).{0,16}(?:展示|提供|查看|下载).{0,22}(?:源码|验收)|\bin[- ]app\b.{0,30}\b(?:source code|acceptance results)\b/iu;
const describesDeliveryReceipt = (line) => /源码|源代码|\bsource code\b/iu.test(line) &&
  /验收(?:结果|报告|记录|用例|通过)|\bacceptance (?:results|report|checks)\b/iu.test(line) && /版本|构建|\bversion\b/iu.test(line);
const deliverySeparator = /[；;]|[，,、]\s*(?=(?:(?:并且?|同时|以及)\s*|and\s+)?(?:(?:[由在]?工作台\s*)?(?:交付|提供|拿到|取得|同(?:一)?版本)|(?:deliver|provide|receive|get|same version)\b))/iu;

export function normalizeWorkbenchDeliverables(draft, userFacts) {
  if (!draft || userFacts.some((fact) => explicitInAppReceipt.test(fact)) || !userFacts.some((fact) =>
    fact.split(/[。；\n]/u).some((line) => describesDeliveryReceipt(line) && /拿到|获取|取得|交付|工作台|\b(?:receive|deliver|provide|get)\b/iu.test(line)))) return draft;
  const assumptions = [];
  const features = draft.features.flatMap((feature) => {
    const parts = feature.split(deliverySeparator);
    const application = parts.filter((part) => !describesDeliveryReceipt(part) || explicitInAppReceipt.test(part));
    if (application.length === parts.length) return [feature];
    const behavior = application.filter((part) => {
      if (!/^(?:业务|应用)?数据仅保存在|^仅(?:在)?页面内存/u.test(part.trim())) return true;
      assumptions.push(part.trim());
      return false;
    });
    return behavior.length ? [behavior.join('；').trim()] : [];
  });
  return { ...draft, features, assumptions: [...new Set([workbenchDelivery, ...assumptions, ...draft.assumptions])].slice(0, 5) };
}

function separateOptionalEnhancements(proposal, scopeFacts, originalGoal) {
  const clauses = /[。；;，,\n]|但(?:是)?|不过|\bbut\b/iu;
  const declined = /(?:不要|不用|无需|不需要|别加|不必|取消|移除|\b(?:without|do not|don't|no|never))\s*$/iu;
  const userClauses = scopeFacts.flatMap((fact) => fact.split(clauses));
  const unrequested = optionalEnhancements.filter((pattern) => {
    let selected = false;
    for (const clause of userClauses) {
      const mention = pattern.exec(clause);
      if (mention) selected = !declined.test(clause.slice(0, mention.index));
    }
    return !selected;
  });
  const deferred = new Set();
  const core = (lines) => lines.flatMap((line) => {
    const parts = line.split(/[；;，,]/u);
    const selected = parts.filter((part) => {
      if (!unrequested.some((pattern) => mentionsScope(part, pattern))) return true;
      deferred.add(part.trim().replace(/[。；;，,]+$/u, ''));
      return false;
    });
    if (selected.length === parts.length) return [line];
    const remaining = selected.filter((part) => !/^\s*(?:便于|方便|用于(?:验证|演示)|用来演示|to demonstrate\b)/iu.test(part)).join('，').trim();
    return remaining ? [remaining] : [];
  });
  const goal = core([proposal.goal])[0] || originalGoal.split(clauses)[0].trim().slice(0, 250) || proposal.goal;
  const features = core(proposal.features);
  const assumptions = core(proposal.assumptions);
  return { ...proposal, goal, features, assumptions, deferred };
}

function makePptxAppendOutcomeConcrete(features, assumptions, userFacts) {
  const userAppend = userFacts.flatMap((fact) => fact.split(/[。？！；，\n]/u)).filter((part) => mentionsScope(part, appendsInstructions));
  if (!userAppend.length || userAppend.some((part) => explicitAppendEffect.test(part) || addsSlideExample.test(part))) return false;
  const index = features.findIndex((feature) => appendsInstructions.test(feature));
  if (index >= 0 && addsSlideExample.test(features[index])) return false;
  if (index < 0 && features.length >= maxAcceptanceCases) return null;
  const recommendation = '在「追加要求」输入框填写「追加一页：后续计划 | 明确下一步行动。」并点击「重新生成」按钮。保留原有页，在预览和导出 PPTX 中新增该页。';
  features.splice(index < 0 ? features.length : index, index < 0 ? 0 : 1, recommendation);
  for (let i = assumptions.length - 1; i >= 0; i -= 1) {
    if (appendsInstructions.test(assumptions[i]) && /仅|只|作为.{0,10}(?:说明|记录|提示)/u.test(assumptions[i])) assumptions.splice(i, 1);
  }
  return true;
}

export async function proposeSpecDraft(runner, { instruction, originalInstruction, answers, project, previousPlan, previousExport, priorDraft }, signal, onEvent, referenceTool) {
  const originalGoal = originalInstruction ?? instruction;
  const userFacts = [originalGoal, ...answers.map(({ answer }) => answer)];
  const platformGame = wantsPlatformGame(userFacts);
  const platformPoints = platformGame ? readPlatformCoinReward(userFacts) : 1;
  const useStandardPlatformDraft = platformGame && isUnspecifiedPlatformGameRequest(userFacts) && !project?.selectedVersionId && !priorDraft;
  const baseline = project?.selectedVersionId ? [project.title, previousPlan?.goal].filter(Boolean) : [];
  const scopeFacts = [...userFacts, ...baseline];
  let presentation = Boolean(previousExport || previousPlan?.delivery === 'pptx') || baseline.some((fact) => mentionsScope(fact, presentationTerms));
  let exportExcluded = false;
  let goalEvidence = originalGoal;
  for (const fact of userFacts) {
    if (cancelsPresentationGoal.test(fact) && !mentionsScope(fact, presentationTerms)) {
      presentation = false;
      if (/(?:改做|改成|换成|instead (?:make|build|create))/iu.test(fact)) goalEvidence = fact;
    } else if (mentionsScope(fact, presentationTerms)) presentation = true;
    if (presentation && cancelsExport.test(fact)) exportExcluded = true;
    else if (mentionsScope(fact, presentationExport)) exportExcluded = false;
  }
  const commandMode = scopeFacts.some((fact) => mentionsScope(fact, typedCommandMode) || mentionsScope(fact, formalCommandSyntax));
  const formalSyntax = scopeFacts.some((fact) => mentionsScope(fact, formalCommandSyntax));
  const pptxAvailable = presentation && !exportExcluded;
  const capabilityCatalog = Object.fromEntries(Object.entries(capabilities).filter(([key]) => key !== 'pptx' || pptxAvailable));
  const originalHasBusinessScope = businessQuote(goalEvidence);
  function limitsFor(statements) {
    const limits = unsupportedAppScope(statements, presentation);
    if (presentation && mentionedPptxFileNames(statements).some((name) => !pptxFileName.test(name))) {
      limits.push({ name: '所选 PPTX 文件名', disclosure: '当前预览使用固定的 ASCII 导出文件名。',
        alternative: `可保留文稿标题并按固定文件名 ${defaultPptxFileName} 导出。` });
    }
    return limits;
  }
  const unsupported = limitsFor(userFacts);
  let draft;
  const reject = async (code, reason) => {
    await onEvent?.('specification.rejected', { code, reason });
    return { status: 'invalid', reason };
  };
  const submit = tool({
    name: 'submit_spec_draft',
    description: 'Propose the editable product specification and its source evidence.',
    parameters: proposalInput,
    execute: async (proposal) => {
      if (draft) return { status: 'recorded' };
      const focused = separateOptionalEnhancements(proposal, scopeFacts, goalEvidence);
      const required = [focused.goal, ...focused.features, ...focused.assumptions];
      if (!presentation && [...required, ...proposal.evidence.filter(({ source }) => source === 'judgment').map(({ reference }) => reference)]
          .some((statement) => mentionsScope(statement, presentationTerms))) {
        return reject('unrelated_capability', 'The presentation capability is outside this application. Propose input, actions and outcomes for the actual user goal.');
      }
      if (exportExcluded && required.some((statement) => mentionsScope(statement, presentationExport))) {
        return reject('excluded_export', 'Presentation editing is in scope, but export was explicitly excluded. Keep the edited draft without a download workflow.');
      }
      if (required.some((statement) => (!formalSyntax && mentionsScope(statement, formalCommandSyntax)) ||
          (!commandMode && mentionsScope(statement, typedCommandMode)))) {
        return reject('unrequested_interaction_format', 'Keep required interactions usable without an unrequested command or custom input syntax. If genuinely useful, describe it as an optional design judgment for future adoption.');
      }
      const changed = new Map();
      const supportedOnly = (statement) => {
        const limits = limitsFor([statement]);
        for (const limit of limits) changed.set(limit.name, limit);
        return !limits.length;
      };
      const normalized = normalizeWorkbenchDeliverables(focused, userFacts);
      const features = normalized.features.filter(supportedOnly).filter((feature) => !platformGame || !mentionsPlatformShortcut(feature));
      const platformScopeDelegated = useStandardPlatformDraft;
      const gameplay = platformGame && features.find((feature) => coversPlatformGameplay(feature) &&
        readPlatformCoinReward([feature]) === platformPoints);
      const recommendedGameplay = describePlatformGameplay(platformPoints);
      const platformRecommendation = platformGame && !gameplay;
      if (platformScopeDelegated) {
        for (const feature of features) {
          if (feature !== gameplay && feature !== recommendedGameplay) focused.deferred.add(feature);
        }
        features.splice(0, features.length, recommendedGameplay);
        normalized.goal = describeStandardPlatformGoal(normalized.goal);
      } else if (platformRecommendation) {
        if (features.length >= maxAcceptanceCases) {
          return reject('missing_platform_gameplay', 'Describe the entire first playable platform level in one feature while keeping the stated constraints.');
        }
        features.unshift(recommendedGameplay);
      }
      if (!supportedOnly(normalized.goal) || !features.length) {
        return reject('unsupported_draft', `Use the ${supportedAppRuntime} capability catalog. Replace the unsupported goal or features with viable local alternatives: ${[...changed.values()].map(({ name, alternative }) => `${name} ${alternative}`).join(' ')}`);
      }
      const proposedAssumptions = normalized.assumptions.filter(supportedOnly);
      if (platformScopeDelegated) {
        for (const assumption of proposedAssumptions) {
          if (assumption !== standardPlatformAssumption) focused.deferred.add(assumption);
        }
        proposedAssumptions.splice(0, proposedAssumptions.length, standardPlatformAssumption);
      }
      const appendRecommendation = pptxAvailable ? makePptxAppendOutcomeConcrete(features, proposedAssumptions, userFacts) : false;
      if (appendRecommendation === null) return reject('missing_append_outcome', 'Keep the requested append-and-regenerate feature in the draft and give a concrete input and a visible change to exported content.');
      const evidence = [];
      for (const { source, reference } of proposal.evidence) {
        if (source === 'user' && (!businessQuote(reference) || !userFacts.some((fact) => fact.includes(reference)))) continue;
        if (source === 'capability' && !Object.hasOwn(capabilityCatalog, reference)) continue;
        if (source === 'judgment' && !supportedOnly(reference)) continue;
        evidence.push({ source, statement: source === 'capability' ? capabilityCatalog[reference] : reference });
      }
      const requiredEvidence = [];
      const goalQuote = ({ source, statement }) => source === 'user' && (!originalHasBusinessScope || goalEvidence.includes(statement));
      if (!evidence.some(goalQuote)) {
        const statement = exactBusinessExcerpt(originalHasBusinessScope ? [goalEvidence] : userFacts);
        if (!statement) return reject('missing_original_goal_evidence', 'The user has not supplied a business goal for the specification.');
        requiredEvidence.push({ source: 'user', statement });
      }
      if (!evidence.some(({ source }) => source === 'capability' || source === 'judgment')) {
        requiredEvidence.push({ source: 'capability', statement: capabilityCatalog.browser });
      }
      if (appendRecommendation) requiredEvidence.push({ source: 'judgment', statement: '追加要求的初版建议采用可在本地验证的新增页面操作。示例、按钮名称和适用范围可在生成前修改。' });
      if (platformRecommendation || platformScopeDelegated) requiredEvidence.push({ source: 'judgment', statement: '建议用原创角色和一关完整跑跳场景做初版。角色实际移动、接触得分、碰撞失败和到达终点都可以直接试用。' });
      if (requiredEvidence.length) {
        const retained = evidence.splice(0, 8 - requiredEvidence.length);
        if (!retained.some(goalQuote) && evidence.some(goalQuote)) retained[retained.length - 1] = evidence.find(goalQuote);
        evidence.splice(0, evidence.length, ...requiredEvidence, ...retained);
      }
      for (const statement of focused.deferred) {
        if (evidence.length >= 8 || (!presentation && mentionsScope(statement, presentationTerms)) || !supportedOnly(statement)) continue;
        const label = /\p{Script=Han}/u.test(statement) ? '可选增强 · ' : 'Optional enhancement · ';
        evidence.push({ source: 'judgment', statement: label + statement });
      }
      const limits = new Map(unsupported.map((limit) => [limit.name, limit]));
      for (const [name, limit] of changed) limits.set(name, limit);
      const disclosed = [...limits.values()].map(({ disclosure, alternative }) => `${disclosure}${alternative}`);
      const assumptions = [...disclosed, ...proposedAssumptions.slice(0, Math.max(0, 5 - disclosed.length))];
      if (changed.size) await onEvent?.('specification.constrained', { capabilities: [...changed.keys()] });
      draft = specDraftInput.parse({ goal: normalized.goal, features, assumptions, evidence });
      return { status: 'recorded' };
    },
  });
  const agent = new Agent({
    name: 'Editable application specification proposer', model: 'deepseek-flash', tools: referenceTool ? [submit, referenceTool] : [submit],
    modelSettings: { maxTokens: 2200, parallelToolCalls: false, reasoning: { effort: 'none' }, toolChoice: 'required' },
    toolUseBehavior: () => draft ? { isFinalOutput: true, finalOutput: 'Draft recorded' } : { isFinalOutput: false },
    instructions: [
      ...(referenceTool ? [officialDocsInstructions] : []),
      'Propose a small useful editable application specification in the user’s language. The user delegated choices to you. Make concrete product choices, not a restatement or a question. Expose uncertain defaults as assumptions and domain tradeoffs as judgments.',
      'Keep required MVP features to the user’s request and steps indispensable to the core task. Optional quality enhancements, demonstration data, convenience tools and advanced automatic processing belong in a labeled design judgment until adopted. Same-version source and acceptance receipts are delivered by the workbench; put that delivery in assumptions or capability evidence unless the actual app is explicitly meant to handle those receipts.',
      'Anchor the solution to originalGoal and the most recent user clarifications. Preserve explicit requirements. Draw on the selected project baseline when provided. Carry forward prior drafts only to the extent they serve the clarified user scope.',
      'For user evidence, copy a meaningful exact originalGoal excerpt naming the task. If goalEvidence gives an explicit replacement, quote the new task from it. Quote later replies as additional evidence. If originalGoal only delegates without naming a task, quote the first meaningful later user goal. Do not use an adopted suggestion or generic drafting request in place of an original business goal. For capability evidence, use a capabilityCatalog key. Explain recommendations as judgment, without attributing them to the user or system.',
      'Choose domain-appropriate inputs, operations and deliverables that solve the actual goal. Capability availability does not justify adding an unrelated workflow or output. Prefer normal editable controls. If a new command language, rule syntax or mandatory input format was not requested or is not necessary for the goal, keep it outside required features and assumptions. Address it only as an optional design judgment for later adoption if it is useful.',
      'For every primary workflow, state what the user acts on, what changes in the actual application, and what observable outcome marks success. Choose a lean coherent first version when the user delegates.',
      ...(platformGame ? [
        `The request is for an original platform game. Choose an original short name written inside 《》 in the goal. Put the complete playable level in one feature: held direction keys move the player, Space jumps, player contact alone collects a coin for ${platformPoints} points or causes collision failure, restart restores the scene and resets score to zero, and the player wins by reaching the goal. Do not propose controls that directly set those results. Other ideas can be recommendations.`,
      ] : []),
      'App data exists only in memory and resets on reload. Do not propose browser or server storage, autosave, restoration after refresh, accounts, collaboration, or calls to external models or services. Workbench drafts and published versions are separate from application business data.',
      ...(pptxAvailable ? [`When presentation export is part of the user’s workflow, the generated app creates PPTX bytes with the bundled library. The workbench confirms the download. Use a fixed ASCII file name, defaulting to ${defaultPptxFileName} when unspecified; the document title is independent of the download name.`] : []),
      'If unsupportedUserRequests is present, preserve their intent where possible and propose a grounded local alternative. The host explicitly states the limitation in the assumptions for review before generation.',
      'Separate project context from user quotes. Record the draft using the tool; the host will ask the user to review it without starting implementation.',
    ].join(' '),
  });
  try {
    await runner.run(agent, JSON.stringify({ originalGoal, ...(goalEvidence !== originalGoal ? { goalEvidence } : {}), userFacts, project, priorDraft, capabilityCatalog,
      unsupportedUserRequests: unsupported.map(({ name, alternative }) => ({ name, alternative })) }), { maxTurns: 3, signal });
  } catch (error) {
    signal?.throwIfAborted();
    const recoverable = error instanceof MaxTurnsExceededError || error instanceof ModelBehaviorError ||
      /Max turns|response.incomplete|Model call budget exhausted/i.test(error.message) || error.status === 429 || error.status >= 500;
    if (!useStandardPlatformDraft || !recoverable || unsupported.length) throw error;
  }
  signal?.throwIfAborted();
  if (!draft && useStandardPlatformDraft && !unsupported.length) {
    const statement = exactBusinessExcerpt(userFacts);
    if (statement) {
      await onEvent?.('specification.default_applied', { recipe: 'standard-platform-level' });
      draft = specDraftInput.parse({
        goal: describeStandardPlatformGoal(''), features: [describePlatformGameplay(platformPoints)], assumptions: [standardPlatformAssumption],
        evidence: [{ source: 'user', statement }, { source: 'capability', statement: capabilityCatalog.browser },
          { source: 'judgment', statement: '按你的简短需求，先建议一个可通关的原创关卡。可在生成前编辑名称、玩法和默认项。' }],
      });
    }
  }
  if (!draft) throw new Error('规格草案还未准备好。已保留你的要求。');
  return draft;
}

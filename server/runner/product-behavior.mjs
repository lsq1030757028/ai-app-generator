import { platformGameTestIds } from './contracts.mjs';

const platformGame = /横版[^。；，,\n]{0,16}(?:跳跃|跑跳|闯关|游戏)|平台\s*(?:跳跃|跑跳|闯关)|马[里力]奥.{0,8}(?:小游戏|风格|式)|\b(?:side[- ]scrolling platform game|platformer|mario[- ]style)\b/iu;
const replacedPlatform = /(?:只要|只做|改做|改成).{0,15}(?:按钮演示|按钮玩具|状态演示|点按演示)|(?:不(?:要|做)|取消)\s*(?:横版|平台跳跃)|\b(?:no|without) platforming\b/iu;
const unsupportedMechanics = /(?:不(?:要|支持|使用|需要)|去掉|移除|取消)\s*(?:键盘|方向键|碰撞|金币|通关|终点|跳跃)(?!\s*(?:按钮|提示|图标))|仅(?:用|支持)(?:触屏|鼠标|手柄)|(?:两|二|[2-9])\s*(?:个)?关(?:卡)?|多关卡|第二关|\b(?:(?:no|without) (?:keyboard|collision|coins|a goal|jumping)|(?:two|three|multiple) (?:levels|stages))\b/iu;
const chineseCoinReward = /金币([^。；，,.\d+\-−\n]{0,14})([+\-−]?(?:\d+(?:\.\d+)?|\.\d+))\s*分/u;
const englishCoinReward = /\b(?:coins?|pickups?)([^.;,\d+\-−\n]{0,24})([+\-−]?(?:\d+(?:\.\d+)?|\.\d+))\s*points?/iu;
const shortcut = /(?:点击|按下|点按).{0,12}[「“]?(?:收集金币|碰障碍|触发游戏结束|直接通关)|\b(?:click|press).{0,24}(?:collect coin|hit obstacle|force win)\b/iu;
const coreMechanics = [
  /移动|\bmove(?:ment)?\b/iu,
  /跳跃|跳越|\bjump\w*\b/iu,
  /(?:接触|碰到|拾取|吃到).{0,12}(?:金币|道具)|\b(?:touch|reach|collide with).{0,20}(?:coin|token)\b/iu,
  /(?:接触|碰到|撞上|碰撞).{0,12}(?:障碍|危险)|\b(?:touch|hit|collide with).{0,20}(?:hazard|obstacle)\b/iu,
  /失败|结束|\b(?:lose|lost|failure)\b/iu,
  /重开|重新开始|\brestart\b/iu,
  /终点|通关|\b(?:finish|goal)\b/iu,
];

export const platformGameplayFeature = '可玩横版关卡：方向键连续移动、空格跳跃。每次接触金币增加 1 分，接触危险后失败；重开时积分归零并恢复开局，可跳过危险到达终点。';
export const describePlatformGameplay = (points) => platformGameplayFeature.replace('增加 1 分', `增加 ${points} 分`);
export const standardPlatformRoute = 'The confirmed playable level uses continuous input and scene-based outcomes.';
export const standardPlatformAssumption = '一关，方向键与空格操作，游戏进度随预览重新打开而重置。';
const titlePattern = /[《「“]([\p{L}\p{N}][\p{L}\p{N} ·-]{0,17})[》」”]/u;

export function platformGameTitle(goal) {
  const title = titlePattern.exec(goal)?.[1]?.trim();
  return title && !/马[里力]奥|mario|nintendo/iu.test(title) ? title : '风铃峡谷';
}

export const describeStandardPlatformGoal = (goal) => `制作原创单关横版小游戏《${platformGameTitle(goal)}》`;

export function isStandardPlatformDraft(draft, points) {
  return draft?.goal === describeStandardPlatformGoal(draft?.goal ?? '') &&
    draft.features.length === 1 && draft.features[0] === describePlatformGameplay(points) &&
    draft.assumptions.length === 1 && draft.assumptions[0] === standardPlatformAssumption;
}

export function wantsPlatformGame(facts) {
  let wanted = false;
  for (const fact of facts) {
    if (typeof fact !== 'string') continue;
    if (replacedPlatform.test(fact) || (/(?:改做|改成|换成|\binstead (?:build|make)\b)/iu.test(fact) && !platformGame.test(fact))) wanted = false;
    else if (platformGame.test(fact)) wanted = true;
  }
  return wanted;
}

export function delegatesProductChoice(text = '') {
  return /^(?:好[，,\s]*)?(?:按|照)(?:照)?你(?:说的|的(?:建议|方案))(?:来|做|吧)?[\s。！!.]*$|^(?:你来定|你决定|你看着办|你发挥)[\s。！!.]*$|^\s*(?:go with your (?:suggestion|plan)|up to you)[\s.!]*$/iu.test(text.trim());
}

export function isUnspecifiedPlatformGameRequest([request, ...replies]) {
  const chinese = /^(?:(?:我想要?|我要|请你|请)\s*)?(?:帮我\s*)?(?:(?:做|制作|生成|开发|实现|写)\s*)?(?:(?:一个|一款)\s*)?(?:原创(?:的)?\s*)?(?:马[里力]奥(?:风格|式)?(?:的)?(?:小)?游戏|横版(?:平台|闯关|跳跃|跑跳)?(?:的)?(?:小)?游戏|平台(?:跳跃|闯关)(?:的)?(?:小)?游戏)[。！？.!?\s]*$/iu;
  const english = /^(?:(?:please|i want(?: you to)?)\s+)?(?:(?:make|build|generate|create)\s+)?(?:(?:an?|one)\s+)?(?:original\s+)?(?:side[- ]scrolling platform game|platformer|mario[- ]style game)[.!?\s]*$/iu;
  const explicitlyDelegated = /^(?:请)?(?:先)?(?:你|由 AI)?(?:给|拟|推荐|出)(?:一份|一版)(?:可用的?)?(?:规格|方案|初版)[。！？.!?\s]*$/iu;
  return typeof request === 'string' && (chinese.test(request.trim()) || english.test(request.trim())) &&
    replies.every((answer) => delegatesProductChoice(answer) || explicitlyDelegated.test(answer.trim()));
}

export function coversPlatformGameplay(feature) {
  return !shortcut.test(feature) && coreMechanics.every((mechanic) => mechanic.test(feature));
}

export function platformVerificationLimits(facts) {
  return facts.filter((fact) => typeof fact === 'string' && unsupportedMechanics.test(fact));
}

export function readPlatformCoinReward(facts, fallback = 1) {
  for (const fact of [...facts].reverse()) {
    if (typeof fact !== 'string') continue;
    const text = fact.normalize('NFKC');
    const match = chineseCoinReward.exec(text) ?? englishCoinReward.exec(text);
    if (match) {
      const reward = Number(match[2].replace('−', '-'));
      return /扣|减|负|\b(?:deduct|subtract|remove|lose)\b/iu.test(match[1]) ? -Math.abs(reward) : reward;
    }
  }
  return fallback;
}

export function mentionsPlatformShortcut(feature) {
  return shortcut.test(feature);
}

export const platformGameDelivery = Object.freeze({
  action: 'platformer-play',
  target: { by: 'testid', role: '', name: platformGameTestIds.stage },
  value: '',
});

export const platformGameCase = (points) => ({ ...platformGameDelivery, value: points === 1 ? '' : String(points) });

export const platformGameImplementation = `Create original characters/art and one playable level. Use a focusable DOM scene with data-state playing/lost/won. It starts playing. Use these data-testid values for real elements: ${JSON.stringify(platformGameTestIds)}. Keep the scene and its contents visible, count score with one numeric value, show the outcome, and provide a restart button. From left to right place the grounded player, one walk-through coin, one low jumpable hazard, then the goal. Implement continuous ArrowLeft/ArrowRight while held, release stops horizontal control, Space jumps and lands, coin collects only on contact, hazard ends play only on contact, reaching goal wins, and restart restores the state. Tests observe the real geometry. Keep the player visible on terminal states.`;

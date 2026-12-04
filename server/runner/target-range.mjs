import { freezeRulePlan, rulePlanSchema } from './contracts.mjs';

export const rangeRoute = 'Built-in target range with executable checks for the supported play mode.';
export const rangeAnswer = '封闭靶场，鼠标瞄准和点击开火，WASD 移动，显示命中率和得分';
const originalAnswer = '先做一版：输入 鼠标移动转动视角、点击开火，键盘WASD移动；处理 在封闭靶场/走廊场景中出现目标，玩家瞄准射击，统计命中率与得分；交付 可玩的第一人称射击小游戏，含准星、枪口反馈、目标与计分面板。';
const normalized = (text) => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const acceptedAnswers = new Set([rangeAnswer, originalAnswer].map(normalized));

export function targetRangeProposal(original, answers) {
  if (!/^(?:请)?(?:帮我)?(?:做|制作|生成)一个第一人称射击(?:的)?小游戏[。！!]?$/u.test(original.trim())) return;
  if (answers.length === 0) return {
    question: '是否先做封闭靶场版？支持鼠标瞄准和点击、WASD 移动、命中率及得分。其他玩法可以直接描述。',
    suggestion: rangeAnswer,
  };
  if (answers.length !== 1 || !acceptedAnswers.has(normalized(answers[0]))) return;

  const check = (action, name, value = '') => ({ action, target: { by: 'testid', role: '', name: 'range-' + name }, value });
  const hit = () => check('click', 'stage');
  const aimedShot = { ...hit(), position: { x: 0.34, y: 0.445 } };
  const stats = (shots, hits, accuracy, score) => [
    check('text', 'shots', shots), check('text', 'hits', hits), check('text', 'accuracy', accuracy), check('text', 'score', score),
  ];
  const checks = [
    ['range-scoring', '场景、准星、命中反馈、得分和命中率', [
      check('visible', 'stage'), check('visible', 'reticle'), check('hidden', 'flash'), ...stats('0', '0', '0%', '0'),
      hit(), check('visible', 'flash'), check('text', 'feedback', '命中'), ...stats('1', '1', '100%', '100'),
      hit(), check('text', 'feedback', '未命中'), ...stats('2', '1', '50%', '100'),
      aimedShot, check('text', 'feedback', '命中'), ...stats('3', '2', '67%', '200'),
    ]],
    ['range-movement', 'WASD 四个方向会改变实际位置', [
      check('text', 'position', '0, 2'),
      check('press', 'stage', 'w'), check('text', 'position', '0, 3'),
      check('press', 'stage', 'a'), check('text', 'position', '-1, 3'),
      check('press', 'stage', 'd'), check('text', 'position', '0, 3'),
      check('press', 'stage', 's'), check('text', 'position', '0, 2'),
    ]],
    ['range-restart', '重新开始后射击数、命中数、命中率与得分归零', [
      hit(), ...stats('1', '1', '100%', '100'), check('click', 'restart'), ...stats('0', '0', '0%', '0'),
    ]],
  ];
  return freezeRulePlan({
    schema: rulePlanSchema, goal: '可玩的第一人称封闭靶场，含鼠标瞄准、点击开火、WASD、准星、开火反馈和计分面板。',
    route: 'source', routeReason: rangeRoute,
    rules: checks.map(([id, description]) => ({ id, description, capability: 'missing' })),
    cases: checks.map(([id, title, steps], index) => ({ id: 'case-' + (index + 1), ruleId: id, title, steps })),
  });
}

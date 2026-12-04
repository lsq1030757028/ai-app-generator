import assert from 'node:assert/strict';
import { planRequirements } from '../server/runner/generate.mjs';
import { rangeRoute, targetRangeProposal } from '../server/runner/target-range.mjs';
import { compileTargetRange } from '../server/runner/target-range-source.mjs';
import { isolatedJob, resolveJobToolchain } from '../server/runner/isolation.mjs';
import { verificationJobInput } from '../server/runner/contracts.mjs';

const original = '帮我做一个第一人称射击的小游戏';
const answer = '先做一版：输入 鼠标移动转动视角、点击开火，键盘WASD移动；处理 在封闭靶场/走廊场景中出现目标，玩家瞄准射击，统计命中率与得分；交付 可玩的第一人称射击小游戏，含准星、枪口反馈、目标与计分面板。';
const history = [{ question: '你想要哪种玩法的第一人称射击小游戏？', answer }];
const noModel = { run() { assert.fail('The supported range plan must not need a model-written checklist'); } };
const plan = await planRequirements(noModel, {
  instruction: JSON.stringify({ original, clarificationAnswers: history }), originalInstruction: original,
}, undefined, true, {}, () => {});
assert.equal(plan.routeReason, rangeRoute);
assert.equal(plan.route, 'source');
assert.deepEqual(plan.cases.map(({ ruleId }) => ruleId), ['range-scoring', 'range-movement', 'range-restart']);
assert.match(targetRangeProposal(original, []).question, /封闭靶场/u);
assert.equal(targetRangeProposal(original, ['敌人波次生存射击']), undefined);
assert.equal(targetRangeProposal(original + '，要联机多人', [answer]), undefined);
assert.equal(targetRangeProposal(original, [answer + ' 改为鼠标右键开火']), undefined);
const toolchain = await resolveJobToolchain();
const build = await isolatedJob('build', { files: compileTargetRange() }, { toolchain });
assert.equal(build.status, 'built', JSON.stringify(build.diagnostics));
const report = await isolatedJob('verify', verificationJobInput(build, plan), { toolchain });
assert.equal(report.status, 'verified', JSON.stringify(report.results));
assert.equal(report.results.filter(({ passed }) => passed).length, plan.cases.length);
for (const [before, after] of [
  [' onPointerMove={aim}', ''], ['hidden={!flash}', 'hidden={true}'],
]) {
  const mutated = compileTargetRange();
  assert.ok(mutated['src/main.tsx'].includes(before));
  mutated['src/main.tsx'] = mutated['src/main.tsx'].replace(before, after);
  const candidate = await isolatedJob('build', { files: mutated }, { toolchain });
  assert.equal(candidate.status, 'built');
  const rejected = await isolatedJob('verify', verificationJobInput(candidate, plan), { toolchain });
  assert.equal(rejected.status, 'check_failed');
  assert.equal(rejected.results.find(({ id }) => id === 'case-1')?.passed, false);
}
console.log('PASS fixed range plan, isolated build, three executable cases and both broken gameplay controls rejected');

import assert from 'node:assert/strict';
import { freezePlan, freezeRulePlan, platformGameTestIds as ids, rulePlanSchema, verificationJobInput } from '../server/runner/contracts.mjs';
import { isolatedJob, resolveJobToolchain } from '../server/runner/isolation.mjs';

const [image, legacyImage] = process.argv.slice(2);
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/u, 'Pass the immutable verification image ID');
const toolchain = await resolveJobToolchain(null, { configuredImage: image });
const sceneTarget = { by: 'testid', role: '', name: ids.stage };
const composite = { action: 'platformer-play', target: sceneTarget, value: '' };
const rule = { schema: rulePlanSchema, route: 'source', goal: 'Navigate a playable original obstacle course',
  rules: [{ id: 'play', description: 'Move, pick up, lose, retry, jump and finish', capability: 'missing' }],
  cases: [{ id: 'play-level', ruleId: 'play', title: 'Play and finish the course', steps: [composite] }] };
const plan = freezeRulePlan(rule);
const ruleWithCoinValue = (value) => ({ ...rule, cases: [{ ...rule.cases[0], steps: [{ ...composite, value }] }] });
const fivePointPlan = freezeRulePlan(ruleWithCoinValue('5'));
assert.notEqual(fivePointPlan.digest, plan.digest);
assert.equal(freezeRulePlan(ruleWithCoinValue('10000')).cases[0].steps[0].value, '10000');
for (const invalid of ['0', '01', '10001', '+1', '1.5', '５', '5 ']) {
  assert.throws(() => freezeRulePlan(ruleWithCoinValue(invalid)), /expects a coin value/u);
}
assert.throws(() => freezeRulePlan({ ...rule, route: 'appspec' }), /source-only capability gap/u);
assert.throws(() => freezeRulePlan({ ...rule, rules: [{ ...rule.rules[0], capability: 'play' }] }), /source-only capability gap/u);
assert.throws(() => freezeRulePlan({ ...rule, cases: [{ ...rule.cases[0], steps: [composite, composite] }] }), /source-only capability gap/u);
assert.throws(() => freezePlan({ question: '', goal: 'Generic game', cases: [{ title: 'Game', steps: [
  { action: 'visible', target: sceneTarget, value: '' }, composite,
] }] }), /require a rule plan/u);

async function generate(mode, pin, frozen) {
  const files = { 'src/main.tsx': `
const stage = document.createElement('section');
stage.dataset.testid = '${ids.stage}';
stage.tabIndex = 0;
stage.style.cssText = 'position:relative;width:600px;height:200px;background:#e0e7ff;color:#172554;overflow:hidden';
stage.innerHTML = '<span data-testid="${ids.score}"></span> · <span data-testid="${ids.status}"></span>' +
  '<button type="button" data-testid="${ids.restart}">Restart</button>' +
  '<span data-testid="${ids.player}"></span>' +
  '<span data-testid="${ids.coin}"></span>' +
  '<span data-testid="${ids.hazard}"></span>' +
  '<span data-testid="${ids.goal}"></span>';
if (['covered-entities', 'pointerless-cover'].includes('${mode}')) {
  const cover = document.createElement('div');
  cover.style.cssText = 'position:absolute;inset:100px 0 0;background:#e0e7ff;z-index:2';
  if ('${mode}' === 'pointerless-cover') cover.style.pointerEvents = 'none';
  stage.append(cover);
}
document.getElementById('root').append(stage);
const maybeArcadeButton = () => {
  const button = document.createElement('button');
  button.textContent = 'Increase score';
  button.addEventListener('click', () => { score++; draw(); });
  stage.append(button);
};
if ('${mode}' === 'buttons') maybeArcadeButton();
const find = (key: string) => stage.querySelector<HTMLElement>('[data-testid="' + key + '"]')!;
for (const [key, color] of [
  ['${ids.player}', '#4f46e5'], ['${ids.coin}', '#d97706'], ['${ids.hazard}', '#be123c'], ['${ids.goal}', '#15803d'],
]) {
  find(key).style.backgroundColor = '${mode}' === 'transparent-entities' ? 'transparent' : color;
  if ('${mode}' === 'five-point') find(key).style.setProperty('pointer-events', 'none', 'important');
}
find('${ids.player}').style.borderRadius = '6px';
find('${ids.coin}').style.borderRadius = '50%';
const ground = 144;
const coin = { x: 116, y: 150, width: 16, height: 16 };
const hazard = { x: 236, y: 151, width: 20, height: 21 };
const goal = { x: 466, y: 114, width: 24, height: 58 };
const player = { x: 24, y: ground, width: 22, height: 28 };
const held = new Set<string>();
let velocity = 0;
let score = 0;
let phase = 'playing';
let collected = false;
function setRect(node: HTMLElement, box: typeof player) {
  node.style.position = 'absolute';
  node.style.transform = 'translate(' + box.x + 'px,' + box.y + 'px)';
  node.style.width = box.width + 'px';
  node.style.height = box.height + 'px';
  node.style.left = node.style.top = '0';
}
function draw() {
  if ('${mode}' === 'five-point' && ['${ids.player}', '${ids.coin}', '${ids.hazard}', '${ids.goal}'].some((key) => {
    const style = find(key).style;
    return style.getPropertyValue('pointer-events') !== 'none' || style.getPropertyPriority('pointer-events') !== 'important';
  })) throw new Error('Paint observation changed a sprite’s pointer behavior');
  stage.dataset.state = phase;
  find('${ids.score}').textContent = 'Score: ' + score;
  find('${ids.status}').textContent = phase === 'playing' ? 'Explore' : phase === 'lost' ? 'Try again' : 'Arrived';
  find('${ids.coin}').hidden = collected;
  setRect(find('${ids.player}'), player);
  setRect(find('${ids.coin}'), coin);
  setRect(find('${ids.hazard}'), hazard);
  setRect(find('${ids.goal}'), goal);
}
function overlaps(a: typeof player, b: typeof player) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
stage.addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Space'].includes(event.code)) return;
  event.preventDefault();
  if ('${mode}' === 'buttons') return;
  held.add(event.code);
  if ('${mode}' === 'keyboard-shortcut' && event.code === 'ArrowRight') {
    score++;
    collected = true;
    draw();
  }
  if (event.code === 'Space' && player.y === ground) velocity = -9.5;
});
stage.addEventListener('keyup', (event) => held.delete(event.code));
find('${ids.restart}').addEventListener('click', () => {
  Object.assign(player, { x: 24, y: ground });
  score = velocity = 0;
  collected = false;
  phase = 'playing';
  held.clear();
  draw();
});
function animationFrame() {
  if (phase === 'playing') {
    if (held.has('ArrowRight')) player.x += 3.5;
    if (held.has('ArrowLeft')) player.x = Math.max(2, player.x - 3.5);
    if (velocity || player.y !== ground) {
      player.y = Math.min(ground, player.y + velocity);
      velocity = player.y === ground ? 0 : velocity + 0.45;
    }
    if (!collected && overlaps(player, coin)) {
      collected = true;
      score += '${mode}' === 'five-point' ? 5 : 1;
    }
    if (overlaps(player, hazard)) phase = 'lost';
    if (overlaps(player, goal) || ('${mode}' === 'remote-goal' && player.x > 312)) phase = 'won';
    draw();
  }
  requestAnimationFrame(animationFrame);
}
draw();
requestAnimationFrame(animationFrame);
` };
  const build = await isolatedJob('build', { files }, { toolchain: pin });
  assert.equal(build.status, 'built');
  return isolatedJob('verify', verificationJobInput(build, frozen), { toolchain: pin });
}

const authentic = await generate('authentic', toolchain, plan);
assert.equal(authentic.status, 'verified', JSON.stringify(authentic.results));
assert.equal(authentic.results[0].checks[0].play.reachedGoal, true);
assert.equal(authentic.results[0].checks[0].play.lostScore, 1);
console.log(JSON.stringify({ mode: 'authentic', evidence: authentic.results[0].checks[0].play }));

const fivePoint = await generate('five-point', toolchain, fivePointPlan);
assert.equal(fivePoint.status, 'verified', JSON.stringify(fivePoint.results));
assert.equal(fivePoint.results[0].checks[0].play.lostScore, 5);
assert.equal(fivePoint.results[0].checks[0].play.wonScore, 5);
console.log(JSON.stringify({ mode: 'five-point', evidence: fivePoint.results[0].checks[0].play }));

const wrongPoints = await generate('authentic', toolchain, fivePointPlan);
assert.equal(wrongPoints.status, 'check_failed', JSON.stringify(wrongPoints.results));
assert.match(wrongPoints.results[0].error, /must add exactly 5 points, observed 1/u);
console.log(JSON.stringify({ mode: 'wrong-points', rejected: wrongPoints.results[0].error }));

for (const [mode, error] of [
  ['buttons', /holding ArrowRight did not move/u],
  ['keyboard-shortcut', /cannot score, end play, or collect/u],
  ['remote-goal', /winning needs a jump across the hazard and visible goal contact/u],
  ['transparent-entities', /appgen-game-player needs visible painted content/u],
  ['covered-entities', /appgen-game-player needs visible painted content/u],
  ['pointerless-cover', /appgen-game-player needs visible painted content/u],
]) {
  const result = await generate(mode, toolchain, plan);
  assert.equal(result.status, 'check_failed', JSON.stringify(result.results));
  assert.match(result.results[0].error, error);
  console.log(JSON.stringify({ mode, rejected: result.results[0].error }));
}

if (legacyImage) {
  const pinned = await resolveJobToolchain(null, { configuredImage: legacyImage });
  const legacy = freezePlan({ question: '', goal: 'Restart the game', cases: [{ title: 'Use the existing legacy verification contract', steps: [
    { action: 'click', target: { by: 'role', role: 'button', name: 'Restart' }, value: '' },
    { action: 'text', target: { by: 'testid', role: '', name: ids.score }, value: 'Score: 0' },
  ] }] });
  // The legacy verifier uses the normal small iframe. The score and restart button are at its top.
  const old = await generate('authentic', pinned, legacy);
  const compatible = await generate('authentic', toolchain, legacy);
  assert.equal(old.status, 'verified', JSON.stringify(old.results));
  assert.deepEqual(compatible.results, old.results);
  console.log(JSON.stringify({ mode: 'legacy', result: old.status, compatible: compatible.status }));
}

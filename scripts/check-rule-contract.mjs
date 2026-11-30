import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, freezePlan, freezeRulePlan } from '../server/runner/contracts.mjs';
import { isolatedJob } from '../server/runner/isolation.mjs';
import { openRepository } from '../server/storage/repository.mjs';

const button = { by: 'role', role: 'button', name: 'Add point' };
const output = { by: 'testid', role: '', name: 'score' };
const steps = [{ action: 'click', target: button, value: '' }, { action: 'text', target: output, value: '1' }];
const input = {
  schema: 'rule-plan/v1',
  goal: 'One increment changes the visible score',
  rules: [{ id: 'score.increment', description: 'Add point increases the score by one' }],
  cases: [{ id: 'score-increments', ruleId: 'score.increment', title: 'Increment changes the score', steps }],
};
const plan = freezeRulePlan(input);
const secondRule = {
  ...input,
  rules: [{ id: 'score.other', description: input.rules[0].description }],
  cases: [{ ...input.cases[0], ruleId: 'score.other' }],
};
const otherPlan = freezeRulePlan(secondRule);
assert.notEqual(plan.digest, otherPlan.digest);
assert.throws(() => freezeRulePlan({ ...input, rules: [...input.rules, secondRule.rules[0]] }), /without a case/);
assert.throws(() => freezeRulePlan({ ...input, cases: secondRule.cases }), /unknown rule/);
assert.throws(() => freezeRulePlan({ ...input, cases: [input.cases[0], input.cases[0]] }), /Duplicate case/);
const legacy = freezePlan({ question: '', goal: input.goal, cases: [{ title: input.cases[0].title, steps }] });
assert.equal(legacy.digest, digest({ goal: legacy.goal, cases: legacy.cases }), 'Keep legacy digest and stored plans readable');

const image = process.argv[2];
assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/);
const files = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function App() {
  const [score, setScore] = useState(0);
  return <><button type="button" onClick={() => setScore(score + 1)}>Add point</button><output data-testid="score">{score}</output></>;
}
createRoot(document.getElementById('root')!).render(<App />);
` };
const build = await isolatedJob('build', { files }, { image });
assert.equal(build.status, 'built');
const verify = (frozen) => isolatedJob('verify', { artifact: build.artifact, artifactDigest: build.artifactDigest, plan: frozen }, { image });
await assert.rejects(verify({ ...otherPlan, digest: plan.digest }), /requirements digest mismatch/i);
const verification = await verify(plan);
assert.equal(verification.status, 'verified');
assert.equal(verification.requirementsDigest, plan.digest);
assert.equal(verification.results[0].ruleId, 'score.increment');

const clockFiles = { 'src/main.tsx': `import { createRoot } from 'react-dom/client';
import { useState } from 'react';
function App() {
  const [value, setValue] = useState('Not updated');
  const [hidden, setHidden] = useState(false);
  const current = () => new Date().toTimeString().slice(0, 8);
  const [startup] = useState(current);
  return <><button onClick={() => setValue(current())}>Current time</button>
    <button onClick={() => setValue('Done')}>Constant label</button>
    <button onClick={() => setValue('2000-01-01 00:00:00')}>Stale time</button>
    <button onClick={() => setValue(startup)}>Startup time</button>
    <button onClick={() => setValue((value) => value === 'Not updated' ? current() : value)}>First click time</button>
    <button onClick={() => { setValue(current()); setHidden(true); }}>Hidden time</button>
    <output data-testid="timestamp" hidden={hidden}>{value}</output></>;
}
createRoot(document.getElementById('root')!).render(<App />);` };
const clockBuild = await isolatedJob('build', { files: clockFiles }, { image });
assert.equal(clockBuild.status, 'built');
async function verifyClock(trigger, value) {
  const clockPlan = freezeRulePlan({ schema: 'rule-plan/v1', route: 'source', goal: 'Show the current local time',
    rules: [{ id: 'clock', description: 'Read the current time', capability: 'missing' }],
    cases: [{ id: 'clock-case', ruleId: 'clock', title: 'Verify the time of the action', steps: [
      { action: 'click', target: { by: 'role', role: 'button', name: trigger }, value: '' },
      { action: 'clock', target: { by: 'testid', role: '', name: 'timestamp' }, value },
      { action: 'click', target: { by: 'role', role: 'button', name: trigger }, value: '' },
      { action: 'clock', target: { by: 'testid', role: '', name: 'timestamp' }, value },
    ] }] });
  return isolatedJob('verify', { artifact: clockBuild.artifact, artifactDigest: clockBuild.artifactDigest, plan: clockPlan }, { image });
}
const currentClock = await verifyClock('Current time', 'HH:mm:ss');
const constantClock = await verifyClock('Constant label', 'HH:mm:ss');
const staleClock = await verifyClock('Stale time', 'YYYY-MM-DD HH:mm:ss');
const startupClock = await verifyClock('Startup time', 'HH:mm:ss');
const firstClock = await verifyClock('First click time', 'HH:mm:ss');
const hiddenClock = await verifyClock('Hidden time', 'HH:mm:ss');
assert.equal(currentClock.status, 'verified');
assert.equal(constantClock.status, 'check_failed');
assert.equal(staleClock.status, 'check_failed');
assert.equal(startupClock.status, 'check_failed');
assert.equal(firstClock.status, 'check_failed');
assert.equal(firstClock.results[0].checks.length, 2);
assert.equal(hiddenClock.status, 'check_failed');

const path = mkdtempSync(join(tmpdir(), 'app-generation-frozen-rule-contract-'));
let clock = Date.now();
const first = openRepository(path, () => clock);
const owner = first.createSession();
const project = first.createProject(owner, 'Frozen requirement rules');
const queued = first.enqueue(owner, project.id,
  { requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: 'Make a counter' });
const claimed = first.claim(1000);
assert.equal(claimed.id, queued.id);
first.savePlan(queued.id, claimed.lease_epoch, plan);
first.savePlan(queued.id, claimed.lease_epoch, plan);
assert.throws(() => first.savePlan(queued.id, claimed.lease_epoch, otherPlan), { statusCode: 409 });
first.checkpoint(queued.id, claimed.lease_epoch,
  { files, revision: build.sourceDigest, previousRevision: digest({}), callId: 'contract-fixture', inputDigest: digest('contract-fixture') });
first.close();

clock += 1200;
const second = openRepository(path, () => clock);
try {
  const resumed = second.claim(10_000);
  assert.equal(resumed.id, queued.id);
  assert.deepEqual(second.baseline(resumed).plan, plan);
  const candidate = { files, build, plan, verification, summary: 'A playable counter' };
  const wrongReceipt = { ...verification, results: verification.results.map((result) => ({ ...result, ruleId: 'score.other' })) };
  assert.throws(() => second.commit(queued.id, resumed.lease_epoch, { ...candidate, verification: wrongReceipt }), { statusCode: 409 });
  assert.equal(second.project(owner, project.id).head_version_id, null);
  const committed = second.commit(queued.id, resumed.lease_epoch, candidate);
  assert.equal(committed.plan_digest, plan.digest);
  assert.equal(second.project(owner, project.id).head_version_id, committed.id);
  console.log(JSON.stringify({ status: 'passed', image, planDigest: plan.digest, differentRuleDigest: otherPlan.digest,
    verifiedRule: verification.results[0].ruleId, retainedAcrossReopen: true, mismatchedReceiptRejected: true, reusedLegacyDigest: true,
    clock: { live: currentClock.results[0], constant: constantClock.results[0], stale: staleClock.results[0],
      startup: startupClock.results[0], firstClick: firstClock.results[0], hidden: hiddenClock.results[0] } }, null, 2));
} finally { second.close(); }

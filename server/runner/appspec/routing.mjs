import { z } from 'zod';
import { clockWitnesses, freezeRulePlan, maxAcceptanceCases, planInput, ruleCaseSteps, rulePlanSchema } from '../contracts.mjs';
import { supportedAppRuntime } from '../preview-policy.mjs';
import { catalog } from './compiler.mjs';
import { formulaCapability } from './number-formula.mjs';

const ruleId = z.string().regex(/^[a-z][a-z0-9.-]{0,95}$/);
const capabilities = [...catalog.actions, formulaCapability, 'missing'];
export const appSpecPlanningInput = planInput.extend({
  intent: z.enum(['change', 'inspect', 'archive', 'restore']),
  removesFeature: z.boolean(),
  removalImpact: z.string().trim().max(180),
  runtime: z.enum([supportedAppRuntime, 'persistent', 'account', 'external']),
  delivery: z.literal('pptx').nullable(),
  reason: z.string().trim().max(500),
  featureCoverage: z.array(z.strictObject({ featureIndex: z.number().int().min(0).max(maxAcceptanceCases - 1), ruleId })).max(30).default([]),
  rules: z.array(z.strictObject({ id: ruleId, description: z.string().trim().min(1).max(500), capability: z.enum(capabilities) })).max(maxAcceptanceCases),
  cases: z.array(planInput.shape.cases.element.extend({ ruleId, steps: ruleCaseSteps })).max(maxAcceptanceCases),
});

function numericGroups(cases, ruleIds) {
  const groups = new Map();
  for (const { steps, ruleId } of cases) {
    if (!ruleIds.has(ruleId)) continue;
    let field;
    let button;
    for (const { action, target, value } of steps) {
      if (action === 'fill') {
        field = { target, number: value.trim() ? Number(value) : NaN };
        button = null;
      }
      if (action === 'click') button = target;
      if (button && field && Number.isFinite(field.number) && ['text', 'value'].includes(action)) {
        const [output, ...others] = value.matchAll(/[+-]?\d+(?:\.(\d+))?/g);
        if (!output) continue;
        const format = value.replace(/[+-]?\d+(?:\.\d+)?/g, '#').replace(/\s+/g, ' ').trim().replace(/#\s+/g, '#');
        // An exact text locator for the assertion's own expected text changes with each result.
        const outputLocator = action === 'text' && target.by === 'text' && target.name.trim() === value.trim()
          ? { ...target, name: format } : target;
        const key = JSON.stringify([field.target, button, outputLocator, action, format]);
        if (!groups.has(key)) groups.set(key, new Map());
        const group = groups.get(key);
        if (!group.has(field.number)) group.set(field.number, { value, number: others.length ? NaN : Number(output[0]),
          rounding: 0.5 * 10 ** -(output[1]?.length ?? 0) });
      }
    }
  }
  return groups;
}

function numericExamples(cases, ruleIds) {
  return [...numericGroups(cases, ruleIds).values()].filter((group) => group.size >= 3);
}

function isAffine(examples) {
  const samples = [...examples].sort(([left], [right]) => left - right);
  if (samples.some(([, sample]) => !Number.isFinite(sample.number))) return true;
  const [firstX, first] = samples[0];
  const [lastX, last] = samples.at(-1);
  return samples.slice(1, -1).every(([x, sample]) => {
    const ratio = (x - firstX) / (lastX - firstX);
    const expected = (1 - ratio) * first.number + ratio * last.number;
    const tolerance = sample.rounding + (1 - ratio) * first.rounding + ratio * last.rounding
      + Number.EPSILON * Math.max(1, Math.abs(expected), Math.abs(sample.number)) * 8;
    return Math.abs(sample.number - expected) <= tolerance;
  });
}

function isCoveredLinearSample(item, knownGroups) {
  const actions = item.steps.filter(({ action }) => action !== 'visible');
  const [fill, button, result] = actions;
  if (actions.length !== 3 || fill.action !== 'fill' || button.action !== 'click' || !['text', 'value'].includes(result.action)) return false;
  const input = fill.target;
  const inputLabel = input.by === 'label' || (input.by === 'role' && ['textbox', 'spinbutton'].includes(input.role));
  const firstInput = item.steps.indexOf(fill);
  if (item.steps.some(({ action, target }, index) => {
    if (action !== 'visible') return false;
    const sameLabel = inputLabel && target.name === input.name && (target.by === 'text' || JSON.stringify(target) === JSON.stringify(input));
    const sameButton = JSON.stringify(target) === JSON.stringify(button.target);
    return !sameLabel && (!sameButton || index >= firstInput);
  })) return false;
  const group = [...numericGroups([item], new Set([item.ruleId]))][0];
  if (!group) return false;
  const [key, samples] = group;
  const known = knownGroups.get(key);
  if (!known || known.size < 3 || !isAffine(known)) return false;
  const [inputNumber, sample] = [...samples][0];
  if (!Number.isFinite(sample.number)) return false;
  if (known.has(inputNumber)) return known.get(inputNumber).value === sample.value;
  return [...known.values()].every(({ number, rounding }) => Number.isFinite(number) && rounding === sample.rounding) &&
    isAffine(new Map([...known, [inputNumber, sample]]));
}

function validateIncrements(cases, incrementRules) {
  const effects = new Map();
  const initialScores = new Map();
  for (const { ruleId, title, steps } of cases) {
    const lastObserved = new Map();
    const clicks = [];
    const incrementCase = incrementRules.has(ruleId);
    let prepared = false;
    let observedIncrement = false;
    for (const { action, target, value } of steps) {
      if (action === 'click') clicks.push(JSON.stringify(target));
      if (['click', 'fill', 'press', 'select'].includes(action)) prepared = true;
      if (!['text', 'value'].includes(action)) continue;
      const tokens = [...value.matchAll(/[+-]?\d+(?:\.\d+)?/g)];
      if (tokens.length !== 1) continue;
      const output = JSON.stringify(target);
      const current = Number(tokens[0][0]);
      if (!prepared && incrementCase) {
        if (initialScores.has(output) && initialScores.get(output) !== current) {
          throw new Error(`Increment case "${title}" starts on a clean page. Assert the same starting score before any interaction.`);
        }
        initialScores.set(output, current);
      }
      const previous = lastObserved.get(output);
      const intervening = previous ? clicks.slice(previous.clickIndex) : [];
      if (intervening.length && intervening.every((target) => target === intervening[0])) {
        if (incrementCase && intervening.length > 1) {
          throw new Error(`Increment case "${title}" must verify the score after each click.`);
        }
        const key = JSON.stringify([output, intervening[0]]);
        if (!effects.has(key)) effects.set(key, { required: false, deltas: [] });
        const effect = effects.get(key);
        effect.required ||= incrementCase;
        const delta = (current - previous.value) / intervening.length;
        effect.deltas.push(delta);
        observedIncrement ||= delta !== 0;
      }
      lastObserved.set(output, { value: current, clickIndex: clicks.length });
    }
    if (incrementCase && !observedIncrement) {
      throw new Error(`Increment case "${title}" starts on a clean page. Read the score, replay its clicks, and verify the resulting increment in the same case.`);
    }
  }
  if ([...effects.values()].some(({ required, deltas }) => required && deltas.some((delta) =>
    Math.abs(delta - deltas[0]) > Number.EPSILON * Math.max(1, Math.abs(delta), Math.abs(deltas[0])) * 16))) {
    throw new Error('Expected increments for the same button and output disagree. Check the same increment before and after reset.');
  }
}

function observedSteps(steps) {
  return steps.filter(({ action, target }, index) => {
    const next = steps[index + 1];
    return action !== 'visible' || !next || !['click', 'fill', 'select', 'press'].includes(next.action) ||
      JSON.stringify(next.target) !== JSON.stringify(target);
  }).map((step) => JSON.stringify(step));
}

function checksKnownInputReadback(steps, knownEdits) {
  const editIndex = steps.findIndex(({ action }) => action === 'fill' || action === 'select');
  if (editIndex < 0 || !knownEdits.has(JSON.stringify(steps[editIndex]))) return false;
  const edit = steps[editIndex];
  const selector = JSON.stringify(edit.target);
  return steps.every(({ action, target, value }, index) => JSON.stringify(target) === selector &&
    (index === editIndex || (index < editIndex && action === 'visible') ||
      (index > editIndex && action === 'value' && value === edit.value)));
}

function countChangeEvidence(steps) {
  const actions = new Set(['click', 'press', 'fill', 'select']);
  const interactions = steps.map(({ action }, index) => actions.has(action) ? index : -1).filter((index) => index >= 0);
  const observation = ({ action }) => action === 'text' || action === 'checked';
  const restoreEvidence = [];
  for (let index = 0; index < interactions.length; index += 1) {
    const [checkAt, uncheckAt] = interactions.slice(index, index + 2);
    const check = steps[checkAt];
    if (check.action !== 'click') continue;
    const control = JSON.stringify(check.target);
    const uncheck = steps[uncheckAt];
    const sameControl = uncheck?.action === 'click' && JSON.stringify(uncheck.target) === control;
    const from = index === 0 ? 0 : interactions[index - 1] + 1;
    const initial = steps.slice(from, checkAt).filter(observation);
    const changed = steps.slice(checkAt + 1, uncheckAt).filter(observation);
    const restored = sameControl ? steps.slice(uncheckAt + 1, interactions[index + 2]).filter(observation) : [];
    for (const first of initial.filter(({ action }) => action === 'text')) {
      const output = JSON.stringify(first.target);
      const observed = changed.find(({ action, target, value }) => action === 'text' && JSON.stringify(target) === output && value.trim() !== first.value.trim());
      if (!observed) continue;
      const returns = restored.some(({ action, target, value }) => action === 'text' && JSON.stringify(target) === output && value.trim() === first.value.trim());
      restoreEvidence.push({ output, control, outputTarget: first.target, controlTarget: check.target,
        phases: returns ? [initial, changed, restored] : [initial, changed] });
    }
  }
  return restoreEvidence;
}

export function requireObservableCountChanges({ rules = [], cases }, restore,
  { isolation = [], peerSelection = null, collective = false, collectiveUndo = false, sharedCountEffects = [], isolationFirstOperation } = {}) {
  const countRules = new Map(rules.filter(({ capability }) => capability === 'count-boolean').map(({ id, description }) => [id, description]));
  const normalize = (value) => value.normalize('NFC').trim().replace(/\s+/g, ' ');
  const mentions = (value, counter) => {
    const name = normalize(value).toLowerCase();
    const expected = counter.toLowerCase();
    return name === expected || name.startsWith(`${expected}-`) || name.startsWith(`${expected}_`) ||
      ` ${name} `.includes(` ${expected} `) || (/\p{Script=Han}/u.test(expected) && name.includes(expected));
  };
  const evidence = cases.filter(({ ruleId }) => !countRules.size || countRules.has(ruleId)).flatMap((test) =>
    countChangeEvidence(test.steps).map((observation) => ({ ...observation, test, description: countRules.get(test.ruleId) ?? '' })));
  const requiredRestore = new Set(restore.map(normalize));
  const independent = new Set(isolation.map(normalize));
  if (isolation.length && (independent.size < 2 || independent.size !== isolation.length)) {
    throw new Error('An isolation request needs two or more separately identified list counts. Preserve exact distinguishing names, including symbols.');
  }
  const counters = [...new Set([...requiredRestore, ...independent])].sort((left, right) => right.length - left.length);
  const usedOutputs = new Set();
  const usedControls = new Set();
  const matched = [];
  for (const counter of counters) {
    const matching = evidence.find(({ output, control, outputTarget, controlTarget, test, description, phases }) => {
      if (usedOutputs.has(output) || usedControls.has(control)) return false;
      if (requiredRestore.has(counter) && phases.length !== 3) return false;
      if (counters.length > 1) {
        return outputTarget.by === 'testid' && controlTarget.by === 'testid' &&
          (!counter || [outputTarget.name, controlTarget.name].every((name) => mentions(name, counter)));
      }
      return !counter || [outputTarget.name, controlTarget.name, test.title, description].some((name) => mentions(name, counter));
    });
    if (!matching) {
      const operation = requiredRestore.has(counter) ? 'undoing a selection' : 'isolating count changes';
      throw new Error(`The request requires ${operation}${counter ? ` for ${counter}` : ''}. Each required list needs its own checkbox and counter test IDs named for that list. Assert the count before and after clicking, and if undo is required, after clicking that same checkbox again.`);
    }
    usedOutputs.add(matching.output);
    usedControls.add(matching.control);
    matched.push({ counter, ...matching });
  }
  const isolated = matched.filter(({ counter }) => independent.has(counter));
  if (collective) {
    const localControls = new Set(evidence.filter((entry) => isolated.some((peer) => peer.output === entry.output &&
      (peer.control === entry.control || mentions(entry.controlTarget.name, peer.counter)))).map(({ control }) => control));
    for (const entry of evidence) {
      if (localControls.has(entry.control) || isolated.some(({ output }) => output === entry.output)) continue;
      if (entry.controlTarget.by !== 'testid' || entry.outputTarget.by !== 'testid') {
        throw new Error('Give every independently operated list its own checkbox and count test IDs before verifying mutual isolation.');
      }
      isolated.push({ ...entry, counter: entry.outputTarget.name });
      localControls.add(entry.control);
    }
  }
  const peerStates = peerSelection === 'both' ? ['checked', 'unchecked'] : [peerSelection];
  for (const active of isolated) {
    const others = isolated.filter((other) => other !== active);
    const complete = peerStates.every((requiredState) => evidence.some((entry) => {
      if (entry.output !== active.output || entry.control !== active.control || ((collectiveUndo || requiredRestore.has(active.counter)) && entry.phases.length !== 3)) return false;
      if (entry.phases.length !== 3 && evidence.some((paired) => paired.test === entry.test && paired.output === entry.output &&
        paired.control === entry.control && paired.phases.length === 3)) return false;
      const ownStates = entry.phases.map((phase) => phase.find(({ action, target }) =>
        action === 'checked' && JSON.stringify(target) === active.control)?.value);
      const operationAt = (index) => {
        const [from, to] = ownStates.slice(index, index + 2);
        if (from === 'unchecked' && to === 'checked') return 'checking';
        if (from === 'checked' && to === 'unchecked') return 'clearing';
        return null;
      };
      if (sharedCountEffects.length && operationAt(0) !== (isolationFirstOperation ?? 'checking')) return false;
      return others.every((other) => {
        const values = entry.phases.map((phase) => phase.find(({ action, target }) => action === 'text' && JSON.stringify(target) === other.output)?.value.trim());
        const effects = sharedCountEffects.filter(({ source, name }) =>
          [active.controlTarget.name, active.outputTarget.name].every((value) => mentions(value, source)) &&
          [other.controlTarget.name, other.outputTarget.name].every((value) => mentions(value, name)));
        const operations = values.slice(1).map((_, index) => operationAt(index));
        if (effects.some(({ during, effect }) => effect === 'required' && !operations.includes(during))) return false;
        const observed = values.slice(1).every((value, index) => {
          const applied = effects.filter(({ during }) => during === operations[index]);
          if (applied.some(({ effect }) => effect === 'required')) return value !== undefined && values[index] !== undefined && value !== values[index];
          if (applied.length) return true;
          return value !== undefined && value === values[index];
        });
        if (!observed) return false;
        if (!requiredState) return true;
        if (requiredState === 'mixed') {
          const states = entry.phases.map((phase) => new Map(phase.filter(({ action, target }) =>
            action === 'checked' && target.by === 'testid' && mentions(target.name, other.counter))
            .map(({ target, value }) => [target.name, value])));
          const initial = [...states[0]];
          const initialValues = new Set(states[0].values());
          return initialValues.has('checked') && initialValues.has('unchecked') &&
            states.every((phase) => initial.every(([name, value]) => phase.get(name) === value));
        }
        const states = entry.phases.map((phase) => phase.find(({ action, target }) =>
          action === 'checked' && JSON.stringify(target) === other.control)?.value);
        return states[0] !== undefined && (requiredState === 'unchanged' || states[0] === requiredState) &&
          states.every((state) => state === states[0]);
      });
    }));
    const selectionCheck = {
      mixed: ', and assert two distinct items of each peer list stay checked and unchecked during the same active operation',
      both: ', and verify both checked and unchecked peer checkbox states before and after an active operation',
      unchanged: ', and assert each peer checkbox stays in its original checked or unchecked state',
      checked: ', and assert each peer checkbox remains checked before and after every operation',
      unchecked: ', and assert each peer checkbox remains unchecked before and after every operation',
    }[peerSelection] ?? '';
    if (!complete) throw new Error(`While operating ${active.counter}, assert each other list count stays unchanged in the same case, except for explicitly allowed or required effects${selectionCheck}.`);
  }
}

export function decideAppSpecRoute(proposal, { needsShortcut = false, needsClockDisplay = false, requiredClockFormat, requiredClockTrigger, requiredClockRole, clockTriggerGroup = false, clockRequirements = [],
  preserveRepresentationOnRemoval = false, resetControls = [], initialStateRules = new Set() } = {}) {
  const { intent, question, goal, runtime, delivery, reason, rules, cases, featureCoverage } = appSpecPlanningInput.parse(proposal);
  if (question.trim()) return { question: question.trim() };
  if (intent !== 'change') return { intent };
  if (runtime !== supportedAppRuntime) {
    if (!reason) throw new Error('Explain the runtime requirement');
    return { status: 'unsupported', reason };
  }
  if (cases.some(({ steps }) => steps.some(({ action, target }) => action === 'value' && target.by !== 'label' &&
      (target.by !== 'role' || !['textbox', 'spinbutton', 'combobox'].includes(target.role))))) {
    throw new Error('Use text assertions for displayed results. Use value only on an input identified by its label or input role.');
  }
  const steps = cases.flatMap(({ steps }) => steps);
  if (steps.some(({ action, target, value }) => action === 'text' && target.by === 'text' && !value.trim())) {
    throw new Error('An exact text locator cannot assert empty text. Use visible to check that named text appears, or provide its expected text.');
  }
  const editable = new Set(steps.filter(({ action }) => action === 'fill' || action === 'select').map(({ target }) => JSON.stringify(target)));
  if (steps.some(({ action, target }) => action === 'text' && editable.has(JSON.stringify(target)))) {
    throw new Error('Do not assert DOM text on an editable field. Use visible on the label locator or value to inspect its contents.');
  }
  const missing = rules.filter(({ capability }) => capability === 'missing');
  const resetTargets = new Set(resetControls);
  const isReset = ({ by, role, name }) => by === 'role' && role === 'button' && resetTargets.has(name);
  const removedResetAsCapability = preserveRepresentationOnRemoval && rules.some(({ id, capability }) => {
    if (capability !== 'reset-state') return false;
    const steps = cases.filter(({ ruleId }) => ruleId === id).flatMap(({ steps }) => steps);
    const removed = new Set(steps.filter(({ action, target }) => action === 'hidden' && isReset(target)).map(({ target }) => target.name));
    return removed.size > 0 && !steps.some(({ action, target }) => action === 'click' && isReset(target) && !removed.has(target.name));
  });
  if (preserveRepresentationOnRemoval && (missing.length || delivery || removedResetAsCapability)) {
    throw new Error('Removal-only from an existing AppSpec does not introduce a new capability. Verify the absence alongside a preserved behavior and keep the specification representation.');
  }
  const known = new Set(rules.filter(({ capability }) => capability !== 'missing').map(({ id }) => id));
  const knownCases = cases.filter(({ ruleId }) => known.has(ruleId));
  const knownChecks = knownCases.map(({ steps }) => observedSteps(steps));
  const knownEdits = new Set(knownCases.flatMap(({ steps }) => steps.filter(({ action }) => action === 'fill' || action === 'select')
    .map((step) => JSON.stringify(step))));
  const linearRules = new Set(rules.filter(({ capability }) => capability === 'linear-number').map(({ id }) => id));
  const knownLinear = numericGroups(cases, linearRules);
  for (const { id } of missing) {
    const gaps = cases.filter(({ ruleId }) => ruleId === id);
    if (!initialStateRules.has(id) && !gaps.some(({ steps }) =>
      (steps.some(({ action }) => action === 'download' || action === 'platformer-play') || (
        steps.some(({ action }) => ['click', 'fill', 'select', 'press'].includes(action)) &&
        steps.some(({ action }) => ['text', 'value', 'visible', 'clock'].includes(action))
      )))) {
      throw new Error(`Catalog gap ${id} needs an executable check of observable retained or added behavior. A removal assertion alone is not a catalog gap.`);
    }
    if (gaps.every((item) => {
      const observed = observedSteps(item.steps);
      return checksKnownInputReadback(item.steps, knownEdits) ||
        knownChecks.some((check) => check.some((_, start) => observed.every((item, index) => item === check[start + index]))) ||
        isCoveredLinearSample(item, knownLinear);
    })) {
      throw new Error(`Catalog gap ${id} is already covered by a catalog action. Keep label visibility with that action and remove the redundant missing rule.`);
    }
  }
  if (needsShortcut && !cases.some(({ ruleId, steps }) => missing.some(({ id }) => id === ruleId) &&
      steps.some(({ action, value }) => action === 'press' && !['Enter', 'Space', 'Tab'].includes(value)))) {
    throw new Error('The required custom keyboard shortcut is outside the specification catalog. Add a missing rule and a press step using the actual shortcut.');
  }
  const clockCase = cases.some(({ steps }) => steps.some(({ action }) => action === 'clock'));
  const expectedClocks = clockRequirements.length ? clockRequirements : needsClockDisplay || clockCase
    ? [{ requiredClockFormat, requiredClockTrigger, requiredClockRole, clockTriggerGroup }] : [];
  const clockTriggerMatches = (requirement, { by, name, role }) => {
    const { requiredClockTrigger: trigger, requiredClockRole: triggerRole, clockTriggerGroup: group } = requirement;
    if (!trigger) return true;
    const target = name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    return (by === 'role' && target === trigger && (!triggerRole || role === triggerRole)) ||
      (group && !triggerRole && by === 'testid' && target.startsWith(`${trigger}-`));
  };
  const clockChecks = cases.filter(({ ruleId }) => missing.some(({ id }) => id === ruleId))
    .flatMap(({ steps }) => [...clockWitnesses(steps)].map(([at, trigger]) => ({
      format: steps[at].value, region: steps[at].target.region, target: steps[trigger].target, absent: steps[at].clockAbsent === true,
    })));
  const uncoveredClock = expectedClocks.find((requirement) => !clockChecks.some(({ format, region, target, absent }) =>
    Boolean(requirement.clockAbsent) === absent &&
    (!requirement.requiredClockFormat || requirement.requiredClockFormat === format) &&
    (!requirement.requiredClockRegion || requirement.requiredClockRegion === region) && clockTriggerMatches(requirement, target)));
  if (uncoveredClock) {
    throw new Error(`Add a separate missing rule with clock assertions in the requested format after clicking the requested trigger${uncoveredClock.requiredClockTrigger ? ` (${uncoveredClock.requiredClockTrigger})` : ''}.`);
  }
  const extendsCalculation = rules.some(({ capability }) => capability === formulaCapability);
  if (!missing.length && !delivery) {
    const increments = new Set(rules.filter(({ capability }) => capability === 'increment-number').map(({ id }) => id));
    if (increments.size) validateIncrements(cases, increments);
    const linear = new Set(rules.filter(({ capability }) => capability === 'linear-number').map(({ id }) => id));
    if (linear.size) {
      const examples = numericExamples(cases, linear);
      if (!examples.length) throw new Error('linear-number needs expected results at the same output for three distinct inputs. Reuse one input label, one Convert button and one result data-testid in the sample steps.');
      if (examples.some((group) => !isAffine(group))) throw new Error('The checked results are not affine. Use formula-number if the requested calculation fits the extension.');
    }
    for (const { id, capability } of rules) {
      if (capability !== formulaCapability) continue;
      const examples = numericExamples(cases, new Set([id]));
      if (!examples.length) throw new Error(`Formula rule ${id} needs expected results at the same output for three distinct inputs.`);
      if (!examples.some((group) => new Set([...group.values()].map(({ value }) => value)).size >= 2)) {
        throw new Error(`Formula rule ${id} must assert at least two different results for the sampled inputs.`);
      }
    }
  }
  if ((missing.length || delivery || extendsCalculation) && !reason) throw new Error('Give a reason for each catalog gap');
  for (const rule of rules) {
    if (rule.capability === 'missing') continue;
    if (!cases.some(({ ruleId, steps }) => ruleId === rule.id && steps.some(({ action }, index) => action === 'click' &&
      steps.slice(index + 1).some(({ action }) => ['text', 'value'].includes(action))))) {
      if (rule.capability === 'count-boolean') {
        throw new Error(`Count rule ${rule.id} needs its own click and expected count. Assert the initial count before clicking in the same rule, then check the count after each required transition.`);
      }
      throw new Error(`Rule ${rule.id} needs an interaction with an independent expected value`);
    }
  }
  const route = missing.length || delivery ? 'source' : extendsCalculation ? 'extension' : 'appspec';
  return freezeRulePlan({ schema: rulePlanSchema, goal, rules, route, routeReason: reason,
    ...(delivery ? { delivery } : {}), ...(featureCoverage.length ? { featureCoverage } : {}),
    cases: cases.map((item, index) => ({ id: `case-${index + 1}`, ...item })) });
}

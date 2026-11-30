import { z } from 'zod';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { digest, entrypoint, snapshot } from '../contracts.mjs';
import { formulaCapability, formulaExpression, renderNumberFormulas, validFormula } from './number-formula.mjs';

export const catalog = Object.freeze({
  version: 'core@1',
  components: Object.freeze(['number-input', 'button', 'result', 'checkbox', 'count-result']),
  actions: Object.freeze(['linear-number', 'increment-number', 'reset-state', 'count-boolean']),
});

const compilerVersion = 'appspec-react@1';
const release = Object.freeze({ compilerVersion, catalogVersion: catalog.version, catalogDigest: digest(catalog),
  compilerDigest: createHash('sha256').update(readFileSync(new URL(import.meta.url)))
    .update(readFileSync(new URL('./number-formula.mjs', import.meta.url))).digest('hex') });
const id = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const ruleId = z.string().regex(/^[a-z][a-z0-9.-]{0,95}$/);
const label = z.string().trim().min(1).max(140);
const testId = z.string().trim().min(1).max(120);
const component = z.discriminatedUnion('kind', [
  z.strictObject({ id, kind: z.literal('number-input'), label, state: id }),
  z.strictObject({ id, kind: z.literal('button'), label, action: id }),
  z.strictObject({ id, kind: z.literal('result'), state: id, testId }),
  z.strictObject({ id, kind: z.literal('checkbox'), label, state: id, testId: testId.optional() }),
  z.strictObject({ id, kind: z.literal('count-result'), action: id, testId }),
]);
const action = z.discriminatedUnion('kind', [
  z.strictObject({ id, kind: z.literal('linear-number'), input: id, output: id,
    factor: z.number(), offset: z.number(), digits: z.int().min(0).max(6),
    minimum: z.number().optional(), prefix: z.string().max(40).optional(), trimTrailingZeros: z.boolean().optional(),
    unit: z.string().max(20), invalidText: label }),
  z.strictObject({ id, kind: z.literal('increment-number'), state: id, delta: z.number(), digits: z.int().min(0).max(6) }),
  z.strictObject({ id, kind: z.literal(formulaCapability), input: id, output: id,
    expression: formulaExpression, digits: z.int().min(0).max(6), prefix: z.string().max(40).optional(),
    trimTrailingZeros: z.boolean().optional(), unit: z.string().max(20), invalidText: label }),
  z.strictObject({ id, kind: z.literal('reset-state'), states: z.array(id).min(1).max(16) }),
  z.strictObject({ id, kind: z.literal('count-boolean'), states: z.array(id).min(1).max(32), match: z.boolean(), suffix: z.string().max(40) }),
]);
const specification = z.strictObject({
  schemaVersion: z.literal(1),
  catalogVersion: z.literal(catalog.version),
  title: label,
  state: z.array(z.strictObject({ id, initial: z.union([z.string().max(500), z.boolean()]) })).min(1).max(32),
  view: z.array(component).min(1).max(32),
  actions: z.array(action).min(1).max(16),
  bindings: z.array(z.strictObject({ rule: ruleId, target: id })).min(1).max(24),
});
const requiredRules = z.array(z.strictObject({ rule: ruleId, capability: z.enum([...catalog.actions, formulaCapability]) })).min(1).max(24);

export const appSpecModelSchema = () => z.toJSONSchema(specification);

function index(entries, key, collection, diagnostics) {
  const indexed = new Map();
  for (const entry of entries) {
    if (indexed.has(entry[key])) diagnostics.push({ code: 'duplicate_id', collection, id: entry[key] });
    else indexed.set(entry[key], entry);
  }
  return indexed;
}

function validateBindings(spec, required) {
  const diagnostics = [];
  const states = index(spec.state, 'id', 'state', diagnostics);
  const actions = index(spec.actions, 'id', 'actions', diagnostics);
  const bindings = index(spec.bindings, 'rule', 'bindings', diagnostics);
  const requirements = index(required, 'rule', 'requiredRules', diagnostics);
  const reachableActions = new Set();
  index(spec.view, 'id', 'view', diagnostics);
  index(spec.view.filter((view) => view.testId), 'testId', 'testIds', diagnostics);

  function checkState(owner, state, type) {
    const definition = states.get(state);
    if (!definition) diagnostics.push({ code: 'unknown_state', owner, state });
    else if (type && typeof definition.initial !== type) diagnostics.push({ code: 'wrong_state_type', owner, state, expected: type });
  }
  for (const item of spec.view) {
    if ('state' in item) {
      checkState(item.id, item.state, item.kind === 'checkbox' ? 'boolean' : 'string');
      continue;
    }
    const bound = actions.get(item.action);
    if (!bound) diagnostics.push({ code: 'unknown_action', owner: item.id, action: item.action });
    else if ((item.kind === 'count-result') !== (bound.kind === 'count-boolean')) {
      diagnostics.push({ code: 'incompatible_view_action', owner: item.id, action: item.action });
    } else reachableActions.add(item.action);
  }
  for (const item of spec.actions) {
    if (item.kind === 'increment-number') {
      checkState(item.id, item.state, 'string');
      const initial = states.get(item.state)?.initial;
      if (typeof initial === 'string' && (!initial.trim() || !Number.isFinite(Number(initial)))) {
        diagnostics.push({ code: 'invalid_number_state', owner: item.id, state: item.state });
      }
      continue;
    }
    if (item.kind === 'linear-number' || item.kind === formulaCapability) {
      checkState(item.id, item.input, 'string');
      checkState(item.id, item.output, 'string');
      if (item.kind === formulaCapability && !validFormula(item.expression)) diagnostics.push({ code: 'invalid_number_formula', owner: item.id });
      continue;
    }
    const type = item.kind === 'count-boolean' ? 'boolean' : undefined;
    for (const state of item.states) checkState(item.id, state, type);
    if (new Set(item.states).size !== item.states.length) diagnostics.push({ code: 'duplicate_state_reference', owner: item.id });
  }
  for (const binding of spec.bindings) {
    if (!requirements.has(binding.rule)) diagnostics.push({ code: 'unexpected_rule', rule: binding.rule });
    if (!actions.has(binding.target)) diagnostics.push({ code: 'unknown_action', owner: binding.rule, action: binding.target });
  }
  const coverage = [];
  for (const requirement of required) {
    const binding = bindings.get(requirement.rule);
    if (!binding) {
      diagnostics.push({ code: 'missing_rule', rule: requirement.rule });
      continue;
    }
    if (actions.get(binding.target)?.kind !== requirement.capability) {
      diagnostics.push({ code: 'wrong_rule_capability', rule: requirement.rule, target: binding.target, expected: requirement.capability });
      continue;
    }
    if (!reachableActions.has(binding.target)) {
      diagnostics.push({ code: 'unreachable_rule_action', rule: requirement.rule, target: binding.target });
      continue;
    }
    coverage.push({ rule: requirement.rule, target: binding.target, capability: requirement.capability });
  }
  return { diagnostics, coverage };
}

function renderSource(spec, usesExtension) {
  const trim = spec.actions.some(({ trimTrailingZeros }) => trimTrailingZeros);
  return `import { useState } from 'react';
import { createRoot } from 'react-dom/client';
${usesExtension ? "import { evaluateFormula } from './number-formula';\n" : ''}

const spec = ${JSON.stringify(spec, null, 2)};
const initialState = Object.fromEntries(spec.state.map(({ id, initial }) => [id, initial]));
const actions = new Map(spec.actions.map((action) => [action.id, action]));

function App() {
  const [state, setState] = useState(initialState);

  function apply(actionId) {
    const action = actions.get(actionId);
    setState((current) => {
      if (action.kind === 'reset-state') {
        const restored = action.states.map((id) => [id, initialState[id]]);
        return { ...current, ...Object.fromEntries(restored) };
      }

${spec.actions.some(({ kind }) => kind === 'increment-number') ? `      if (action.kind === 'increment-number') {
        const increased = Number(current[action.state]) + action.delta;
        return Number.isFinite(increased) ? { ...current, [action.state]: increased.toFixed(action.digits) } : current;
      }

` : ''}      const input = current[action.input].trim();
      const numeric = Number(input);
      const result = ${usesExtension ? "action.kind === 'formula-number' ? evaluateFormula(action.id, numeric) : " : ''}numeric * action.factor + action.offset;
      const valid = input !== '' && Number.isFinite(result) && (action.minimum === undefined || numeric >= action.minimum);
${trim ? `      const padded = result.toFixed(action.digits);
      const significant = action.trimTrailingZeros && padded.includes('.') && !padded.includes('e') ? padded.replace(/0+$/, '') : padded;
      const displayed = significant.endsWith('.') ? significant.slice(0, -1) : significant;
` : ''}      return { ...current, [action.output]: valid ? ${spec.actions.some(({ prefix }) => prefix) ? "(action.prefix ?? '') + " : ''}${trim ? 'displayed' : 'result.toFixed(action.digits)'} + action.unit : action.invalidText };
    });
  }

  return <main><h1>{spec.title}</h1>{spec.view.map((item) => {
    switch (item.kind) {
      case 'number-input':
        return <p key={item.id}><label htmlFor={item.id}>{item.label}</label>{' '}
          <input id={item.id} type="number" step="any" value={state[item.state]}
            onChange={(event) => setState((current) => ({ ...current, [item.state]: event.target.value }))} /></p>;
      case 'button':
        return <button key={item.id} type="button" onClick={() => apply(item.action)}>{item.label}</button>;
      case 'result':
        return <p key={item.id}><output data-testid={item.testId}>{state[item.state]}</output></p>;
      case 'checkbox':
        return <p key={item.id}><label>
          <input type="checkbox" data-testid={item.testId} checked={state[item.state]}
            onChange={(event) => {
              const checked = event.target.checked;
              setState((current) => ({ ...current, [item.state]: checked }));
            }} />{' '}{item.label}
        </label></p>;
      case 'count-result': {
        const action = actions.get(item.action);
        const count = action.states.filter((id) => state[id] === action.match).length;
        return <p key={item.id}><output data-testid={item.testId}>{count}{action.suffix}</output></p>;
      }
    }
  })}</main>;
}

createRoot(document.getElementById('root')!).render(<App />);
`;
}

export function compileAppSpec(input, oracleRequirements) {
  const parsed = specification.safeParse(input);
  const required = requiredRules.safeParse(oracleRequirements);
  if (!parsed.success || !required.success) {
    const errors = [
      ...(!parsed.success ? parsed.error.issues.map(({ path, message }) => ({ code: 'invalid_spec', path, message })) : []),
      ...(!required.success ? required.error.issues.map(({ path, message }) => ({ code: 'invalid_required_rules', path, message })) : []),
    ];
    return { status: 'invalid', diagnostics: errors };
  }
  const spec = parsed.data;
  const validation = validateBindings(spec, required.data);
  if (validation.diagnostics.length) return { status: 'invalid', diagnostics: validation.diagnostics };

  const formulas = spec.actions.filter(({ kind }) => kind === formulaCapability);
  const usesExtension = formulas.length > 0;
  if (usesExtension !== required.data.some(({ capability }) => capability === formulaCapability)) {
    return { status: 'invalid', diagnostics: [{ code: 'undeclared_extension' }] };
  }
  const files = snapshot({ [entrypoint]: renderSource(spec, usesExtension),
    ...(usesExtension ? { 'src/number-formula.ts': renderNumberFormulas(formulas) } : {}) });
  return { status: 'compiled', catalogVersion: catalog.version, compilerVersion,
    specDigest: digest(spec), sourceDigest: digest(files), coverage: validation.coverage, files,
    representation: { spec, requiredRules: required.data, release } };
}

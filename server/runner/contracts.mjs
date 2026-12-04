import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pptxFileName } from './preview-policy.mjs';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sourcePath = /^src\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:ts|tsx|css)$/;
export const entrypoint = 'src/main.tsx';
export const pptxPreviewLandmark = 'appgen-pptx-preview';
export const pptxPreviewTestIds = Object.freeze({
  outlineHeading: 'appgen-outline-slide-heading', outlineBody: 'appgen-outline-slide-body',
  appendHeading: 'appgen-append-slide-heading', appendBody: 'appgen-append-slide-body',
});
export const platformGameTestIds = Object.freeze({
  stage: 'appgen-game', player: 'appgen-game-player', coin: 'appgen-game-coin',
  hazard: 'appgen-game-hazard', goal: 'appgen-game-goal', score: 'appgen-game-score',
  status: 'appgen-game-status', restart: 'appgen-game-restart',
});

export function snapshot(files) {
  return Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right, 'en')));
}

export const clockRegions = Object.freeze(['header', 'footer']);
const locator = z.object({
  by: z.enum(['role', 'label', 'text', 'testid']),
  role: z.string(),
  name: z.string().min(1).max(120),
  region: z.enum(clockRegions).optional(),
});
export const clockFormats = Object.freeze(['YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DD', 'HH:mm:ss', 'HH:mm']);
export const matchesPreviewInput = (input, expected) => Boolean(expected.trim()) &&
  (input.trim() === expected || input.split(/\r?\n/u).some((line) => line.trim() === expected));
const pptxSlide = z.object({
  heading: z.string().min(1).max(240),
  description: z.string().min(1).max(500).optional(),
  paragraphs: z.array(z.string().min(1).max(500)).min(1).max(48).optional(),
}).refine(({ description, paragraphs }) => Boolean(description) !== Boolean(paragraphs),
  'Choose an exact single description or ordered body paragraphs.');
const step = z.object({
  action: z.enum(['click', 'fill', 'select', 'press', 'visible', 'hidden', 'text', 'value', 'checked', 'clock', 'download', 'platformer-play']),
  target: locator,
  value: z.string().max(500),
  position: z.strictObject({
    x: z.number().min(0.01).max(0.99),
    y: z.number().min(0.01).max(0.99),
  }).optional(),
  clockAbsent: z.literal(true).optional(),
  previewTextChange: z.enum(['before-input', 'after-input', 'before-navigation', 'after-navigation', 'initial-state']).optional(),
  deck: z.object({
    title: z.string().min(1).max(240).optional(),
    slides: z.array(pptxSlide).min(1).max(24),
  }).optional(),
}).refine(({ action, value }) => action !== 'checked' || value === 'checked' || value === 'unchecked',
  { path: ['value'], message: 'A checked-state assertion expects checked or unchecked' })
  .refine(({ action, position }) => !position || action === 'click',
    { path: ['position'], message: 'Relative coordinates belong to a click' })
  .refine(({ action, target, value }) => action !== 'clock' || (target.by !== 'text' && clockFormats.includes(value)),
    { path: ['value'], message: 'A clock assertion needs a stable locator and a supported date or time format' })
  .refine(({ action, target }) => !target.region || action === 'clock',
    { path: ['target', 'region'], message: 'The region identifies the actual placement of a clock output' })
  .refine(({ action, target, clockAbsent }) => !clockAbsent || (action === 'clock' && target.region),
    { path: ['clockAbsent'], message: 'A clock exclusion requires a region to inspect' })
  .refine(({ action, target, value, previewTextChange }) => !previewTextChange ||
    (value.trim() && (target.by === 'testid' || (target.by === 'role' && target.role === 'heading' && target.name === value)) &&
      action === (previewTextChange.startsWith('before-') ? 'hidden' : 'text')),
  { path: ['previewTextChange'], message: 'A live preview witness needs an exact rendered value and a stable heading or test ID' })
  .refine(({ action, deck }) => !deck || action === 'download',
    { path: ['deck'], message: 'Slide content belongs to a download assertion' })
  .refine(({ action, target }) => action !== 'platformer-play' ||
    (target.by === 'testid' && target.role === '' && target.name === platformGameTestIds.stage),
  { path: ['target'], message: 'A platformer check targets the standard game stage' })
  .refine(({ action, value }) => action !== 'platformer-play' || value === '' || /^(?:[1-9][0-9]{0,3}|10000)$/u.test(value),
  { path: ['value'], message: 'A platformer check expects a coin value of 1 to 10000, or empty for 1' });
const caseTitle = z.string().min(1).max(200);
const caseSteps = z.array(step).min(2).max(48).refine((steps) => !steps.some(({ action }) => action === 'platformer-play'),
  'Platformer checks require a rule plan routed to source');
export const ruleCaseSteps = z.array(step).min(1).max(48).refine((steps) => steps.length > 1 || steps[0].action === 'platformer-play',
  'A single-step case requires a complete platformer check');
export const maxAcceptanceCases = 6;
const scopedId = z.string().regex(/^[a-z][a-z0-9.-]{0,95}$/);
export const rulePlanSchema = 'rule-plan/v1';
export const specConversionQuestion = '这次修改需要切换到源码生成。原规格版本和历史记录会保留。请回复「确认转换」后继续。';
export const changeConfirmationPrefix = '请确认这次修改。';
export const confirmsChange = (answer) => /^(?:确认修改|同意修改|确认|同意|yes|confirm|i confirm)[.。!！]?$/iu.test(answer.trim());
export function changeApprovalQuestion(goal, impact) {
  const disclosure = impact && impact !== goal ? ` ${impact}` : '';
  return `${changeConfirmationPrefix}${goal}${disclosure} 项目、已有版本和验收记录会保留。应用内的数据只保留在当前预览中。重新打开会重置，当前输入也不会迁移到修改后的版本。可回到历史版本使用被移除的功能。请输入「确认修改」或「取消修改」。`;
}
export const jobToolchainInput = z.strictObject({
  schema: z.literal('isolated-job/v1'),
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  seccompDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

export const planInput = z.object({
  question: z.string().max(500),
  goal: z.string().max(1000),
  cases: z.array(z.object({ title: caseTitle, steps: caseSteps })).max(maxAcceptanceCases),
});

const rulePlanInput = z.strictObject({
  schema: z.literal(rulePlanSchema),
  goal: z.string().trim().min(1).max(1000),
  route: z.enum(['appspec', 'extension', 'source']).optional(),
  delivery: z.literal('pptx').optional(),
  transition: z.literal('appspec-to-source').optional(),
  routeReason: z.string().trim().max(500).optional(),
  featureCoverage: z.array(z.strictObject({ featureIndex: z.number().int().min(0).max(maxAcceptanceCases - 1), ruleId: scopedId })).min(1).max(30).optional(),
  rules: z.array(z.strictObject({ id: scopedId, description: z.string().trim().min(1).max(500), capability: scopedId.optional() })).min(1).max(maxAcceptanceCases),
  cases: z.array(z.strictObject({ id: scopedId, ruleId: scopedId, title: caseTitle, steps: ruleCaseSteps })).min(1).max(maxAcceptanceCases),
});

export function verificationJobInput(build, plan) {
  const identity = { artifact: build.artifact, artifactDigest: build.artifactDigest };
  return plan.schema === rulePlanSchema ? { ...identity, plan } : { ...identity, cases: plan.cases, requirementsDigest: plan.digest };
}

export function plannedPptxExport(plan) {
  const step = plan.delivery === 'pptx' && plan.cases.flatMap(({ steps }) => steps).find(({ action }) => action === 'download');
  return step ? { fileName: step.value, trigger: step.target.name } : undefined;
}

export function clockWitnesses(steps) {
  const interactions = new Set(['click', 'fill', 'select', 'press', 'download', 'platformer-play']);
  const observations = new Map();
  const groups = new Map();
  let previousAction = null;
  for (const [index, step] of steps.entries()) {
    if (interactions.has(step.action)) previousAction = index;
    if (step.action !== 'clock') continue;
    const trigger = steps[previousAction];
    if (trigger?.action !== 'click') throw new Error('A clock assertion needs a preceding click on its trigger.');
    observations.set(index, previousAction);
    const key = JSON.stringify([trigger.target, step.target, step.value, step.clockAbsent === true]);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(previousAction);
  }
  if ([...groups.values()].some((indexes) => indexes.size < 2)) {
    throw new Error('Check the same clock output after two clicks on the same trigger in one case.');
  }
  return observations;
}

const pageActions = new Set(['click', 'fill', 'select', 'press', 'download', 'platformer-play']);

function checkLivePreviewWitnesses(steps) {
  let before;
  let input;
  let interacted = false;
  for (const item of steps) {
    const stage = item.previewTextChange;
    if (stage === 'initial-state' && !before && !interacted) continue;
    const navigation = before?.previewTextChange === 'before-navigation';
    if (stage?.startsWith('before-') && !before) {
      before = item;
    } else if (stage === (navigation ? 'after-navigation' : 'after-input') && before && input && before.value === item.value &&
        JSON.stringify(before.target) === JSON.stringify(item.target) && (navigation || matchesPreviewInput(input.value, item.value))) {
      before = undefined;
      input = undefined;
    } else if (before && !input && (navigation ? ['click', 'select', 'press'].includes(item.action) : item.action === 'fill')) {
      input = item;
    } else if (stage || (before && pageActions.has(item.action))) {
      throw new Error('A live preview witness must compare the same output around one matching field edit or slide action. Initial state must precede any action.');
    }
    if (pageActions.has(item.action)) interacted = true;
  }
  if (before) throw new Error('A live preview witness is missing its matching output after the field edit.');
}

function checkInteractions(cases) {
  const assertions = new Set(['visible', 'hidden', 'text', 'value', 'checked', 'clock', 'download', 'platformer-play']);
  if (cases.some(({ steps }) => !assertions.has(steps.at(-1).action)) ||
      !cases.some(({ steps }) => steps.some(({ action }) => pageActions.has(action)))) {
    throw new Error('Behavioral checks need a user interaction and a final assertion');
  }
  for (const { steps } of cases) {
    clockWitnesses(steps);
    checkLivePreviewWitnesses(steps);
  }
}

export function freezePlan(input) {
  const plan = planInput.parse(input);
  if (plan.question.trim()) return { question: plan.question.trim() };
  if (!plan.goal.trim() || !plan.cases.length) throw new Error('A goal and executable checks are required');
  checkInteractions(plan.cases);
  const cases = plan.cases.map((item, index) => ({ id: `R${index + 1}`, ...item }));
  return { goal: plan.goal, cases, digest: digest({ goal: plan.goal, cases }) };
}

export function freezeRulePlan(input) {
  const plan = rulePlanInput.parse(input);
  checkInteractions(plan.cases);
  if (plan.transition && plan.route !== 'source') throw new Error('A specification conversion must produce a source version');
  const gameChecks = plan.cases.flatMap(({ ruleId, steps }) => steps.filter(({ action }) => action === 'platformer-play').map(() => ruleId));
  if (gameChecks.length && (gameChecks.length !== 1 || plan.route !== 'source' ||
    !plan.rules.some(({ id, capability }) => id === gameChecks[0] && capability === 'missing'))) {
    throw new Error('A platformer check requires one source-only capability gap');
  }
  const downloads = plan.cases.flatMap(({ steps }) => steps.filter(({ action }) => action === 'download'));
  if (plan.delivery === 'pptx') {
    if (plan.route !== 'source') throw new Error('PPTX export requires source generation.');
    if (!downloads.length) throw new Error('Add a download assertion after operating the complete presentation.');
    if (downloads.some(({ target }) => target.by !== 'role' || target.role !== 'button')) {
      throw new Error('A PPTX download must target its real export control by role button and exact accessible name.');
    }
    if (downloads.some(({ target }) => target.name !== downloads[0].target.name)) {
      throw new Error('Use the same accessible export button name in every PPTX download check.');
    }
    if (downloads.some(({ value }) => !pptxFileName.test(value))) {
      throw new Error('A PPTX check expects a fixed ASCII .pptx file name: letters, digits, spaces, underscores, periods or hyphens.');
    }
    if (downloads.some(({ value }) => value !== downloads[0].value)) {
      throw new Error('Use the same fixed file name in every PPTX download check.');
    }
  } else if (downloads.length) throw new Error('Set delivery to PPTX when the plan includes a presentation download.');
  const rules = new Set(plan.rules.map(({ id }) => id));
  if (rules.size !== plan.rules.length) throw new Error('Duplicate rule ID');
  if (new Set(plan.cases.map(({ id }) => id)).size !== plan.cases.length) throw new Error('Duplicate case ID');
  const covered = new Set(plan.cases.map(({ ruleId }) => ruleId));
  if (plan.featureCoverage?.some(({ ruleId }) => !covered.has(ruleId))) throw new Error('A confirmed feature references a rule without a case.');
  if (plan.featureCoverage) {
    const pairs = new Set(plan.featureCoverage.map(({ featureIndex, ruleId }) => `${featureIndex}:${ruleId}`));
    if (pairs.size !== new Set(plan.featureCoverage.map(({ ruleId }) => ruleId)).size) {
      throw new Error('A rule cannot represent distinct confirmed features.');
    }
  }
  if ([...covered].some((id) => !rules.has(id))) throw new Error('Verification case references an unknown rule');
  if ([...rules].some((id) => !covered.has(id))) throw new Error('Frozen requirement rule without a case');
  return { ...plan, digest: digest(plan) };
}

export function validateRulePlan(input) {
  const { digest: expected, ...data } = input ?? {};
  const plan = freezeRulePlan(data);
  if (plan.digest !== expected) throw new Error('Verification requirements digest mismatch');
  return plan;
}

export const allowedArtifactFiles = ['index.html', 'app.js', 'app.css'];

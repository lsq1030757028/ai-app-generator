import { Agent, tool } from '@openai/agents';
import { z } from 'zod';
import { digest, snapshot, verificationJobInput } from '../contracts.mjs';
import { isolatedJob } from '../isolation.mjs';
import { appSpecModelSchema, compileAppSpec } from './compiler.mjs';

export async function generateSpecApplication({ runner, model, instruction, plan, toolchain, baseFiles, baseRepresentation,
  specCheckpoint, checkpointSpec, reserve, onEvent, signal }) {
  const requiredRules = plan.rules.map(({ id, capability }) => ({ rule: id, capability }));
  let ready;
  let lastFailure = { code: 'specification_generation_failed', reason: 'No specification passed the frozen checks' };
  let revision = digest(snapshot(baseFiles));

  async function verify(compiled) {
    if (reserve && !await reserve('build')) {
      lastFailure = { code: 'resource_limit', reason: 'Build budget exhausted before the specification passed' };
      return { status: 'build_budget_exceeded' };
    }
    await onEvent('run.progress', { phase: 'build', state: 'started' });
    const build = await isolatedJob('build', { files: compiled.files }, { signal, toolchain });
    await onEvent(build.status === 'built' ? 'build.completed' : 'build.failed',
      build.status === 'built' ? { status: build.status, artifactDigest: build.artifactDigest } : build);
    await onEvent('run.progress', { phase: 'build', state: build.status === 'built' ? 'completed' : 'repairing' });
    if (build.status !== 'built') {
      lastFailure = { code: 'build_failed', reason: 'The specification could not be built' };
      return build;
    }
    if (build.sourceDigest !== compiled.sourceDigest) throw new Error('Specification and built source differ');
    await onEvent('run.progress', { phase: 'verification', state: 'started' });
    const verification = await isolatedJob('verify', verificationJobInput(build, plan), { signal, toolchain });
    await onEvent('verification.completed', verification);
    await onEvent('run.progress', { phase: 'verification', state: verification.status === 'verified' ? 'completed' : 'repairing' });
    if (verification.status === 'verified' && verification.artifactDigest === build.artifactDigest && verification.requirementsDigest === plan.digest) {
      ready = { status: 'ready', plan, summary: plan.goal, files: compiled.files, build, verification, toolchain };
    } else {
      lastFailure = { code: 'verification_failed', reason: 'The application did not pass the frozen checks' };
    }
    return { status: verification.status, results: verification.results };
  }

  let retryEvidence;
  if (specCheckpoint) {
    const compiled = compileAppSpec(specCheckpoint.spec, requiredRules);
    if (compiled.status !== 'compiled' || compiled.sourceDigest !== revision ||
        compiled.representation.release.compilerDigest !== specCheckpoint.release.compilerDigest) {
      return { status: 'failed', code: 'checkpoint_invalid', reason: 'The pinned specification release cannot reproduce the saved checkpoint' };
    }
    retryEvidence = await verify(compiled);
    if (ready) return ready;
  }

  const submit = tool({
    name: 'submit_app_specification',
    description: 'Submit one complete AppSpec object encoded as JSON. Returns diagnostics or results from running the frozen behavior checks.',
    parameters: z.object({ specification: z.string().max(60_000) }),
    execute: async ({ specification }) => {
      signal?.throwIfAborted();
      let parsed;
      try { parsed = JSON.parse(specification); } catch { return { status: 'invalid_spec', message: 'Submit a valid JSON object' }; }
      const compiled = compileAppSpec(parsed, requiredRules);
      if (compiled.status !== 'compiled') return compiled;
      await checkpointSpec({ spec: compiled.representation.spec, requiredRules, previousRevision: revision });
      revision = compiled.sourceDigest;
      return verify(compiled);
    },
  });
  const builder = new Agent({
    name: 'AppSpec builder', model, tools: [submit], modelSettings: { maxTokens: 6500, parallelToolCalls: false,
      reasoning: { effort: 'none' }, toolChoice: 'required' },
    instructions: [
      'Generate a complete AppSpec JSON object using the supplied schema. The specification must implement user intent and all required rules.',
      'Preserve unrelated behavior of the selected base. Use exactly the declared capability names, view types and state types.',
      'Choose accessible labels required by the acceptance planner. Bind every required rule ID to a compatible action that can be exercised in the app.',
      'Use increment-number for a score or counter adjusted by a fixed delta. Its state is also the result state and must start with a numeric string such as "0".',
      'For numeric results use prefix and unit to preserve any requested text before and after the formatted number, including punctuation.',
      'For varying display precision, set digits to the maximum required precision and trimTrailingZeros to true. For example digits 1 with trimTrailingZeros displays 32 and 98.6. Leave trimTrailingZeros false if the expected display uses fixed digits such as 32.00.',
      'A formula-number expression is postfix. For example ["input", "input", "multiply"] squares the input. Each binary operation consumes two numbers, absolute and sqrt consume one, and exactly one numeric result must remain.',
      'Repairs must follow actual tool diagnostics. Do not substitute different requirements, return raw React, or stop until the tool verifies the specification.',
    ].join(' '),
    toolUseBehavior: () => ready ? { isFinalOutput: true, finalOutput: plan.goal } : { isFinalOutput: false },
  });
  await runner.run(builder, JSON.stringify({ instruction, schema: appSpecModelSchema(), rules: plan.rules, frozenAcceptance: plan.cases,
    previousSpec: specCheckpoint?.spec ?? baseRepresentation?.spec, retryEvidence }), { maxTurns: 7, signal });
  return ready ?? { status: 'failed', ...lastFailure };
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Agent, OpenAIProvider, Runner, tool } from '@openai/agents';
import { z } from 'zod';

const apiKey = process.env.DEEPSEEK_API_KEY;
if (!apiKey) throw new Error('DEEPSEEK_API_KEY is not configured');

const challenge = randomUUID();
let completed = false;
const requestChallenge = tool({
  name: 'request_challenge',
  description: 'Obtain the challenge value required by check_challenge.',
  parameters: z.object({}),
  execute: async () => ({ challenge }),
});
const checkChallenge = tool({
  name: 'check_challenge',
  description: 'Check the exact value returned by request_challenge.',
  parameters: z.object({ value: z.string() }),
  execute: async ({ value }) => {
    completed = value === challenge;
    return { verified: completed };
  },
});

const agent = new Agent({
  name: 'Tool connectivity check',
  model: 'deepseek-flash',
  instructions: 'Call request_challenge first. Then pass its challenge to check_challenge. After verification, answer briefly.',
  tools: [requestChallenge, checkChallenge],
});
const runner = new Runner({
  modelProvider: new OpenAIProvider({ apiKey, baseURL: 'https://api.deepseek.com', useResponses: true }),
  tracingDisabled: true,
});

try {
  await runner.run(agent, 'Verify the synthetic challenge.', {
    maxTurns: 5,
    signal: AbortSignal.timeout(45_000),
  });
  assert.equal(completed, true, 'The model did not pass the tool result into the next tool');
  console.log('PASS DeepSeek completed a two-step tool round trip through Agents SDK');
} catch (error) {
  console.error(`Model connectivity check failed (${error.name}${error.status ? `, HTTP ${error.status}` : ''})`);
  process.exitCode = 1;
}

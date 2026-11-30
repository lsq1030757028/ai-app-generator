import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { generateApplication } from '../server/runner/generate.mjs';

const instruction = process.argv[2] ?? 'Build a café order total calculator. It lets the user enter quantities of coffee at $3 and tea at $2, then click Calculate to see a dollar total with two decimals. It has a Reset button that clears quantities and resets the total to $0.00.';
const startedAt = Date.now();
const events = [];
const candidate = await generateApplication({
  instruction,
  signal: AbortSignal.timeout(180_000),
  onEvent: async (kind, detail) => {
    events.push({ kind, detail });
    console.log(JSON.stringify({ kind, detail }));
  },
});
await mkdir('data/first-generation', { recursive: true });
await writeFile('data/first-generation/evidence.json', JSON.stringify({
  instruction, durationMs: Date.now() - startedAt, status: candidate.status, ...candidate, events,
}, null, 2));
assert.equal(candidate.status, 'ready');
console.log(`PASS real model generated SHA-256 ${candidate.build.artifactDigest} and all ${candidate.verification.results.length} Chromium cases passed`);

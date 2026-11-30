import { setTimeout as wait } from 'node:timers/promises';
import { resolve } from 'node:path';
import { openRepository } from './storage/repository.mjs';
import { executeRun } from './worker-execution.mjs';

const lifetime = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => lifetime.abort());
const databaseDir = resolve(process.env.APP_GENERATION_DATA ?? 'data/local');
const repository = openRepository(databaseDir);
const dailyLimit = Number(process.env.APP_GENERATION_DAILY_CALLS ?? 120);
if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1) throw new Error('APP_GENERATION_DAILY_CALLS must be a positive integer');

try {
  repository.models.purgeExpired();
  let nextCredentialCleanup = Date.now() + 3_600_000;
  console.log('App generation worker ready');
  while (!lifetime.signal.aborted) {
    if (Date.now() >= nextCredentialCleanup) {
      repository.models.purgeExpired();
      nextCredentialCleanup = Date.now() + 3_600_000;
    }
    const job = repository.claim();
    if (job) await executeRun(job, { repository, dailyLimit, lifetime: lifetime.signal });
    else await wait(350, undefined, { signal: lifetime.signal }).catch(() => {});
  }
} finally {
  repository.close();
}

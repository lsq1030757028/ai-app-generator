import { readFileSync, writeFileSync } from 'node:fs';
import { hashInvite } from '../server/invite-access.mjs';

try {
  const destination = process.argv[2];
  if (!destination) throw new Error();
  const { owner, reviewer } = JSON.parse(readFileSync(0, 'utf8'));
  if (owner === reviewer) throw new Error();
  const records = await Promise.all([hashInvite(owner), hashInvite(reviewer)]);
  writeFileSync(destination, JSON.stringify({ owner: records[0], reviewer: records[1] }), { mode: 0o600, flag: 'wx' });
  console.log('Invitation checks configured.');
} catch {
  console.error('Could not configure invitations. Provide two different codes of 8–128 characters and a new output file.');
  process.exitCode = 1;
}

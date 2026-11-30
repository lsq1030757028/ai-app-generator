import { readFileSync, writeFileSync } from 'node:fs';
import { hashInvite, loadInvites } from '../server/invite-access.mjs';

try {
  const [mode, source, output] = process.argv.slice(2);
  const { owner, reviewer, recruiter } = JSON.parse(readFileSync(0, 'utf8'));
  if (mode === '--add-recruiter') {
    if (!source || !output) throw new Error();
    const existing = JSON.parse(readFileSync(source, 'utf8'));
    const role = await loadInvites(source)(recruiter);
    if (role && role !== 'recruiter') throw new Error();
    const records = { ...existing, recruiter: await hashInvite(recruiter) };
    writeFileSync(output, JSON.stringify(records), { mode: 0o600, flag: 'wx' });
  } else {
    if (!mode || owner === reviewer || recruiter === owner || recruiter === reviewer) throw new Error();
    const records = { owner: await hashInvite(owner), reviewer: await hashInvite(reviewer) };
    if (recruiter !== undefined) records.recruiter = await hashInvite(recruiter);
    writeFileSync(mode, JSON.stringify(records), { mode: 0o600, flag: 'wx' });
  }
  console.log('Invitation checks configured.');
} catch {
  console.error('Could not configure invitations. Use distinct codes of 8–128 characters and a new output file.');
  process.exitCode = 1;
}

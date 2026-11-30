import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const roles = ['owner', 'reviewer'];

export async function hashInvite(code) {
  if (typeof code !== 'string' || code.length < 8 || code.length > 128 || code.trim() !== code) {
    throw new Error('Each invite code must have 8–128 characters without surrounding whitespace');
  }
  const salt = randomBytes(16).toString('hex');
  return { salt, digest: (await derive(code, salt, 32)).toString('hex') };
}

export function loadInvites(path) {
  if (!path) return null;
  const records = JSON.parse(readFileSync(path, 'utf8'));
  const configuredRoles = records && Object.hasOwn(records, 'recruiter') ? [...roles, 'recruiter'] : roles;
  if (!configuredRoles.every((role) => /^[0-9a-f]{32}$/u.test(records?.[role]?.salt ?? '') &&
      /^[0-9a-f]{64}$/u.test(records?.[role]?.digest ?? ''))) {
    throw new Error('Invitation settings are invalid');
  }
  return async (code) => {
    const matches = await Promise.all(configuredRoles.map(async (role) => {
      const { salt, digest } = records[role];
      return timingSafeEqual(await derive(code, salt, 32), Buffer.from(digest, 'hex'));
    }));
    return configuredRoles[matches.indexOf(true)] ?? null;
  };
}

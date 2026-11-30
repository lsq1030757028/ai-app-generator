import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export function openObjects(directory) {
  mkdirSync(directory, { recursive: true });
  return {
    put(value, expectedDigest) {
      const body = JSON.stringify(value);
      const digest = sha256(body);
      if (expectedDigest && digest !== expectedDigest) throw new Error('Object digest does not match the expected value');
      const temporary = join(directory, `.pending-${randomUUID()}`);
      writeFileSync(temporary, body, { flag: 'wx', flush: true });
      renameSync(temporary, join(directory, digest));
      return digest;
    },
    get(digest) {
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid object digest');
      const body = readFileSync(join(directory, digest), 'utf8');
      if (sha256(body) !== digest) throw new Error('Stored object digest mismatch');
      return JSON.parse(body);
    },
  };
}

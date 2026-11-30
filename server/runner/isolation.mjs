import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { jobToolchainInput } from './contracts.mjs';

const execute = promisify(execFile);
const profile = fileURLToPath(new URL('../../infra/chromium-seccomp.json', import.meta.url));
const profileDigest = () => createHash('sha256').update(readFileSync(profile)).digest('hex');
const configuredJobImage = () => process.env.APP_GENERATION_JOB_IMAGE ?? 'app-generation-job:local';

export async function resolveJobToolchain(previous, { configuredImage = configuredJobImage(), signal } = {}) {
  const saved = previous ? jobToolchainInput.parse(previous) : null;
  const seccompDigest = profileDigest();
  if (saved && saved.seccompDigest !== seccompDigest) throw new Error('The pinned verification profile changed');
  const requested = saved?.imageId ?? configuredImage;
  if (!requested || requested.startsWith('-')) throw new Error('The configured build image reference is invalid');
  let imageId;
  try {
    const result = await execute('docker', ['image', 'inspect', '--format', '{{.Id}}', requested],
      { signal, timeout: 8000, windowsHide: true });
    imageId = result.stdout.trim();
  } catch {
    signal?.throwIfAborted();
    throw new Error('The selected build environment is unavailable');
  }
  if (saved && imageId !== saved.imageId) throw new Error('The pinned build environment is unavailable');
  return jobToolchainInput.parse({ schema: 'isolated-job/v1', imageId, seccompDigest });
}

export async function isolatedJob(operation, input, { signal, image = configuredJobImage(), toolchain } = {}) {
  signal?.throwIfAborted();
  const pinned = toolchain ? jobToolchainInput.parse(toolchain) : null;
  if (pinned && operation === 'verify' && pinned.seccompDigest !== profileDigest()) throw new Error('The pinned verification profile changed');
  const name = `app-generation-${randomUUID()}`;
  const args = [
    'run', '--rm', '--pull', 'never', '--name', name, '--interactive', '--network', 'none', '--read-only',
    '--cpus', '1.5', '--memory', '1024m', '--pids-limit', '256', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--shm-size', '128m',
    '--tmpfs', '/tmp:rw,nosuid,size=192m', '--env', 'HOME=/tmp', '--env', 'XDG_CONFIG_HOME=/tmp/config',
  ];
  if (operation === 'verify') args.push('--security-opt', `seccomp=${profile}`);
  args.push(pinned?.imageId ?? image, operation);

  let interrupted = false;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('docker', args, { windowsHide: true });
      const timeout = setTimeout(abort, operation === 'verify' ? 75_000 : 25_000);
      let output = '';
      let errorText = '';
      function abort() {
        interrupted = true;
        child.kill();
      }
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk;
        if (Buffer.byteLength(output) > 2_000_000) abort();
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        if (errorText.length < 2000) errorText += chunk;
      });
      child.stdin.on('error', () => {});
      child.once('error', reject);
      child.once('close', (code) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        if (interrupted) return reject(new Error(`Isolated ${operation} exceeded limits or was cancelled`));
        if (code !== 0) return reject(new Error(`Isolated ${operation} failed: ${errorText.trim().slice(0, 1800)}`));
        try { resolve(JSON.parse(output)); } catch { reject(new Error(`Invalid isolated ${operation} output`)); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  } finally {
    if (interrupted) await execute('docker', ['rm', '-f', name], { timeout: 8000, windowsHide: true }).catch(() => {});
  }
}

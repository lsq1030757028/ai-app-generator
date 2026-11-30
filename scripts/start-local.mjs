import { spawn } from 'node:child_process';
import { accessSync } from 'node:fs';

accessSync('dist/index.html');
const { DEEPSEEK_API_KEY, OPENAI_API_KEY, ...webEnvironment } = process.env;
const workerEnvironment = DEEPSEEK_API_KEY ? { ...webEnvironment, DEEPSEEK_API_KEY } : webEnvironment;

const processes = [
  spawn(process.execPath, ['server/api.mjs'], { env: { ...webEnvironment, APP_GENERATION_HAS_ENV_KEY: DEEPSEEK_API_KEY ? '1' : '0' }, stdio: 'inherit' }),
  spawn(process.execPath, ['server/preview.mjs'], { env: webEnvironment, stdio: 'inherit' }),
  spawn(process.execPath, ['server/worker.mjs'], { env: workerEnvironment, stdio: 'inherit' }),
];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of processes) if (child.exitCode === null) child.kill();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));
for (const child of processes) {
  child.once('error', (error) => { console.error(error.message); stop(1); });
  child.once('exit', (code) => stop(code ?? 1));
}

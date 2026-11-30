import { resolve } from 'node:path';

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

function endpoint(name, localHost, defaultPort) {
  const prefix = `APP_GENERATION_${name}`;
  const port = process.env[`${prefix}_PORT`];
  const input = process.env[`${prefix}_ORIGIN`] ?? `http://${localHost}:${port ?? defaultPort}`;
  const originError = () => new Error(`${prefix}_ORIGIN must be a bare HTTP or HTTPS origin`);
  let origin;
  try {
    origin = new URL(input);
  } catch {
    throw originError();
  }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.href !== `${origin.origin}/` ||
      origin.hostname.endsWith('.')) throw originError();
  const local = loopbackHosts.has(origin.hostname);
  const listenPort = port ?? ((local && origin.port) || String(defaultPort));
  if (!/^[1-9][0-9]{0,4}$/.test(listenPort) || Number(listenPort) > 65535) {
    throw new Error(`${prefix}_PORT must be an integer between 1 and 65535`);
  }
  return { origin, listenPort: Number(listenPort), local };
}

const web = endpoint('WEB', '127.0.0.1', 4178);
const preview = endpoint('PREVIEW', 'localhost', 4179);

export const dataDirectory = resolve(process.env.APP_GENERATION_DATA ?? 'data/local');
export const { origin: webOrigin, listenPort: webListenPort, local: localEnvironmentModel } = web;
export const { origin: previewOrigin, listenPort: previewListenPort } = preview;
if (webOrigin.hostname === previewOrigin.hostname) throw new Error('Preview and app hosts must have distinct cookie scopes');
if (webListenPort === previewListenPort) throw new Error('Preview and app must use distinct listen ports');
if (web.local !== preview.local || (!web.local && [webOrigin, previewOrigin].some((url) => url.protocol !== 'https:'))) {
  throw new Error('Configure two loopback origins or two public HTTPS origins');
}

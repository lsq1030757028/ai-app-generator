import { AsyncLocalStorage } from 'node:async_hooks';
import { OpenAIResponsesModel } from '@openai/agents';
import OpenAI from 'openai';
import { RunFailure } from './runner/run-failure.mjs';

export const deepSeekOrigin = 'https://api.deepseek.com';

export const credentialStatus = (status) => status === 401 || status === 403 ? 'invalid' : status === 429 || status === 402 ? 'limited' : null;

export async function checkDeepSeekKey(apiKey, fetchModels = fetch) {
  try {
    const response = await fetchModels(`${deepSeekOrigin}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { status: credentialStatus(response.status) ?? 'unreachable' };
    const result = await response.json();
    if (!Array.isArray(result.data)) return { status: 'unreachable' };
    const models = new Map();
    for (const item of result.data) {
      if (typeof item?.id !== 'string' || !/^[a-zA-Z0-9._-]{1,120}$/u.test(item.id)) continue;
      if (Array.isArray(item.output_modalities) && !item.output_modalities.includes('text')) continue;
      const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : '';
      models.set(item.id, { id: item.id, name: name || item.id });
      if (models.size >= 60) break;
    }
    return { status: 'ready', models: [...models.values()] };
  } catch {
    return { status: 'unreachable' };
  }
}

const responseTerminal = new AsyncLocalStorage();
const terminalType = Symbol('responses terminal type');

function markTerminalError(error, status) {
  if (status && error instanceof Error) {
    error[terminalType] = status;
    if (!error.responseStarted) Object.defineProperty(error, 'responseStarted', { value: true });
    if (!error.unsafeToReplay) Object.defineProperty(error, 'unsafeToReplay', { value: true });
  }
}

// The pinned SDK gives all unsuccessful terminal events the same error class
// and replay flags. Capture the protocol state before the SDK normalizes it.
export class DeepSeekResponsesModel extends OpenAIResponsesModel {
  _getUnsuccessfulResponseTerminalType(response, eventType) {
    const status = super._getUnsuccessfulResponseTerminalType(response, eventType);
    const current = responseTerminal.getStore();
    if (current) current.status = status;
    return status;
  }

  async getResponse(request) {
    const current = {};
    try {
      return await responseTerminal.run(current, () => super.getResponse(request));
    } catch (error) {
      markTerminalError(error, current.status);
      throw error;
    }
  }

  async *getStreamedResponse(request) {
    const current = {};
    const stream = super.getStreamedResponse(request);
    try {
      for (;;) {
        const item = await responseTerminal.run(current, () => stream.next());
        if (item.done) return;
        yield item.value;
      }
    } catch (error) {
      markTerminalError(error, current.status);
      throw error;
    } finally {
      await stream.return();
    }
  }
}

const defaultProvider = (apiKey) => {
  const client = new OpenAI({ apiKey, baseURL: deepSeekOrigin });
  return { getModel: (name) => new DeepSeekResponsesModel(client, name) };
};
const unavailable = () => new RunFailure('model_credentials_unavailable', '当前模型没有可用的 Key。请在模型设置中检测 Key，或为下一次运行选择可用模型。');
export const isIncompleteModelResponse = (error) =>
  (error instanceof RunFailure && error.code === 'model_incomplete') ||
  error?.[terminalType] === 'response.incomplete';

export function modelProviderFor(profile, legacyKey, makeProvider = defaultProvider) {
  const useLocalKey = !profile;
  if (!profile) {
    if (!legacyKey) throw unavailable();
    profile = { credentials: [{ id: 'local', apiKey: legacyKey }], mark() {} };
  }
  if (!profile.credentials.length) throw unavailable();
  const disabled = new Set();
  const providers = profile.credentials.map(({ id, apiKey }) => ({ id, provider: makeProvider(apiKey) }));
  function handle(id, error, delivered = false) {
    const status = credentialStatus(error?.status);
    if (status) {
      profile.mark(id, status);
      disabled.add(id);
      if (!delivered && !useLocalKey) return;
    }
    if (error?.name === 'AbortError') throw new DOMException('The model request was cancelled.', 'AbortError');
    const safe = isIncompleteModelResponse(error) ? new RunFailure('model_incomplete', '模型响应在生成过程中中断。')
      : new RunFailure('model_request_failed', '模型服务请求失败。可检测 Key 连通性后重试。');
    if (typeof error?.status === 'number') safe.status = error.status;
    if (delivered || error?.unsafeToReplay === true) Object.defineProperty(safe, 'unsafeToReplay', { value: true });
    if (delivered || error?.responseStarted === true) Object.defineProperty(safe, 'responseStarted', { value: true });
    throw safe;
  }
  return {
    getModel(requestedModel) {
      const model = profile.model ?? requestedModel;
      return {
        async getResponse(request) {
          for (const { id, provider } of providers) {
            if (disabled.has(id) || profile.available?.(id) === false) continue;
            try {
              return await (await provider.getModel(model)).getResponse(request);
            } catch (error) {
              handle(id, error);
            }
          }
          throw unavailable();
        },
        async *getStreamedResponse(request) {
          for (const { id, provider } of providers) {
            if (disabled.has(id) || profile.available?.(id) === false) continue;
            let delivered = false;
            try {
              for await (const event of (await provider.getModel(model)).getStreamedResponse(request)) {
                delivered = true;
                yield event;
              }
              return;
            } catch (error) {
              handle(id, error, delivered);
            }
          }
          throw unavailable();
        },
      };
    },
  };
}

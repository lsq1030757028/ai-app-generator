import { ModelBehaviorError, OpenAIProvider } from '@openai/agents';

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

const defaultProvider = (apiKey) => new OpenAIProvider({ apiKey, baseURL: deepSeekOrigin, useResponses: true });
const unavailable = () => new Error('当前模型没有可用的 Key。请在模型设置中检测 Key，或为下一次运行选择可用模型。');
const incompleteResponse = 'OpenAI Responses request ended with unsuccessful terminal state "response.incomplete".';
export const isIncompleteModelResponse = (error) => error instanceof ModelBehaviorError && error.message === incompleteResponse;

export function modelProviderFor(profile, legacyKey, makeProvider = defaultProvider) {
  if (!profile) {
    if (!legacyKey) throw new Error('请在模型设置中添加并检测 Key，选择可用模型后再生成。');
    return makeProvider(legacyKey);
  }
  if (!profile.credentials.length) throw unavailable();
  const disabled = new Set();
  const providers = profile.credentials.map(({ id, apiKey }) => ({ id, provider: makeProvider(apiKey) }));
  function handle(id, error, delivered = false) {
    const status = credentialStatus(error?.status);
    if (status) {
      profile.mark(id, status);
      disabled.add(id);
      if (!delivered) return;
    }
    if (error?.name === 'AbortError') throw new DOMException('The model request was cancelled.', 'AbortError');
    const safe = isIncompleteModelResponse(error) ? new ModelBehaviorError(incompleteResponse)
      : new Error('模型服务请求失败。可检测 Key 连通性后重试。');
    if (delivered || error?.unsafeToReplay === true) Object.defineProperty(safe, 'unsafeToReplay', { value: true });
    if (delivered || error?.responseStarted === true) Object.defineProperty(safe, 'responseStarted', { value: true });
    throw safe;
  }
  return {
    getModel() {
      return {
        async getResponse(request) {
          for (const { id, provider } of providers) {
            if (disabled.has(id) || profile.available?.(id) === false) continue;
            try {
              return await (await provider.getModel(profile.model)).getResponse(request);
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
              for await (const event of (await provider.getModel(profile.model)).getStreamedResponse(request)) {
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

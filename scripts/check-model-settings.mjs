import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelBehaviorError, withTrace } from '@openai/agents';
import { checkDeepSeekKey, DeepSeekResponsesModel, incompleteModelDiagnostics, isIncompleteModelResponse, modelProviderFor } from '../server/model-provider.mjs';
import { RunFailure } from '../server/runner/run-failure.mjs';
import { openRepository } from '../server/storage/repository.mjs';

const directory = mkdtempSync(join(tmpdir(), 'appgen-model-settings-'));
let now = 12345;
let repository = openRepository(directory, () => now);
const first = repository.createSession();
const second = repository.createSession();
const sampleA = 'synthetic-setting-key-A';
const sampleB = 'synthetic-setting-key-B';
const modelA = 'deepseek-flash';
const modelB = 'deepseek-v4-pro';
const models = [{ id: modelA, name: 'Flash' }, { id: modelB, name: 'Pro' }];
const a = repository.models.add(first, 'First', sampleA);
const b = repository.models.add(first, 'Backup', sampleB);
assert.equal(repository.models.view(first, false).keys[0].status, 'unchecked');
assert.equal(repository.models.hasUsableDefault(first), false);
assert.equal(repository.models.view(second, false).keys.length, 0);
assert.throws(() => repository.models.startCheck(second, a), { statusCode: 404 });
assert.throws(() => repository.models.remove(second, a), { statusCode: 404 });
assert.throws(() => repository.models.select(first, a, modelB, false), { statusCode: 409 });

const pending = repository.models.startCheck(first, a);
assert.equal(repository.models.view(first, false).keys.find(({ id }) => id === a).status, 'checking');
assert.throws(() => repository.models.startCheck(first, a), { statusCode: 409 });
now += 25000;
const restartCheck = repository.models.startCheck(first, a);
repository.models.finishCheck(first, a, pending.checkId, { status: 'invalid' });
assert.equal(repository.models.view(first, false).keys.find(({ id }) => id === a).status, 'checking');
assert.equal(restartCheck.secret, sampleA);
repository.models.finishCheck(first, a, restartCheck.checkId, { status: 'ready', models });
const checkBackup = repository.models.startCheck(first, b);
repository.models.finishCheck(first, b, checkBackup.checkId, { status: 'ready', models });
repository.models.select(first, a, modelB, false);
assert.equal(repository.models.hasUsableDefault(first), true);
const project = repository.createProject(first, 'Pool smoke');
const payload = { requestId: randomUUID(), sourceBaseVersionId: null, expectedHeadVersionId: null, instruction: 'Make a counter' };
const job = repository.enqueue(first, project.id, payload);
repository.models.select(first, a, modelA, false);
assert.equal(repository.enqueue(first, project.id, payload).id, job.id);
assert.equal(repository.models.runModel(job.id).model, modelB);
repository.close();

for (const name of ['metadata.sqlite', 'model-vault.key']) {
  assert.equal(readFileSync(join(directory, name)).includes(Buffer.from(sampleA)), false);
}
repository = openRepository(directory, () => now);
assert.equal(repository.models.view(first, false).selection.model, modelA);
const profile = repository.models.runModel(job.id);
assert.deepEqual(profile.credentials.map(({ id }) => id), [a, b]);
const calls = [];
const provider = modelProviderFor(profile, 'unused-legacy', (key) => ({
  getModel(model) {
    assert.equal(model, modelB);
    return {
      async getResponse() {
        calls.push(key === sampleA ? 'first' : 'backup');
        if (key === sampleA) throw Object.assign(new Error('provider credentials rejected'), { status: 401 });
        return { checked: true };
      },
    };
  },
}));
assert.deepEqual(await provider.getModel().getResponse({}), { checked: true });
assert.deepEqual(calls, ['first', 'backup']);
assert.equal(repository.models.view(first, false).keys.find(({ id }) => id === a).status, 'invalid');
assert.equal(repository.models.hasUsableDefault(first), true);
assert.equal(JSON.stringify(repository.models.view(first, true)).includes(sampleB), false);
const providerError = modelProviderFor(profile, null, () => ({
  getModel: () => ({
    async getResponse() { throw new Error(`upstream echoed ${sampleB}`); },
    async *getStreamedResponse() { throw new Error(`upstream frame echoed ${sampleB}`); },
  }),
})).getModel();
const safeError = (error) => error.message === '模型服务请求失败。可检测 Key 连通性后重试。' && !error.cause;
await assert.rejects(providerError.getResponse({}), safeError);
await assert.rejects(providerError.getStreamedResponse({}).next(), safeError);
const interruption = Object.assign(new RunFailure('model_incomplete', 'Fixture provider stopped while reading model output'),
{ unsafeToReplay: true, responseStarted: true, cause: new Error(sampleB) });
const interruptedProvider = modelProviderFor(profile, null, () => ({
  getModel: () => ({ async *getStreamedResponse() { throw interruption; } }),
})).getModel();
await assert.rejects(interruptedProvider.getStreamedResponse({}).next(), (error) =>
  isIncompleteModelResponse(error) && error !== interruption && error.unsafeToReplay && error.responseStarted && !error.cause);
assert.equal(isIncompleteModelResponse(new ModelBehaviorError('response.incomplete')), false);
const request = { input: 'fixture', modelSettings: {}, tracing: false };
const connectedProfile = { credentials: [{ id: 'test', apiKey: sampleB }], mark() {} };
for (const status of ['incomplete', 'failed', 'completed']) {
  const model = new DeepSeekResponsesModel({ baseURL: 'https://api.deepseek.com' }, 'fixture-model');
  model._fetchResponse = async (_request, streaming) => {
    if (streaming) return (async function* () {
      yield { type: 'response.' + status, ...(status !== 'completed' ? { response: { status } } : {}) };
    })();
    return { status };
  };
  const adapted = modelProviderFor(connectedProfile, null, () => ({ getModel: () => model })).getModel();
  const code = status === 'incomplete' ? 'model_incomplete' : 'model_request_failed';
  await assert.rejects(async () => {
    for await (const event of adapted.getStreamedResponse(request)) assert.ok(event);
  }, { code, unsafeToReplay: true, responseStarted: true });
  if (status !== 'completed') {
    await assert.rejects(withTrace('Provider terminal fixture', () => adapted.getResponse(request), { disabled: true }),
      { code, unsafeToReplay: true, responseStarted: true });
  }
}
const originalFetch = globalThis.fetch;
try {
  const wireRequest = { input: 'fixture', modelSettings: {}, tools: [], handoffs: [], outputType: 'text', tracing: false };
  for (const [stream, reason, headers, expectedRequestId] of [
    [true, 'content_filter', { 'x-request-id': 'fixture-http-1' }, 'fixture-http-1'],
    [false, 'max_output_tokens', { 'request-id': 'fixture-http-2' }, 'fixture-http-2'],
    [true, 'max_output_tokens', { 'x-ds-trace-id': 'fixture-deepseek-trace' }, undefined],
    [true, 'free form body must not be logged', {}, undefined],
    [true, 'sk-unknown-token', { 'x-request-id': 'mock-key' }, undefined],
  ]) {
    const frame = { id: 'fixture-response', status: 'incomplete', output: [], incomplete_details: { reason } };
    const expected = { terminalType: 'response.incomplete', reason: ['content_filter', 'max_output_tokens'].includes(reason) ? reason : undefined,
      requestId: expectedRequestId, responseId: 'fixture-response', model: 'deepseek-flash',
      providerTraceId: headers['x-ds-trace-id'] };
    globalThis.fetch = async () => new Response(stream
      ? 'event: response.incomplete\ndata: ' + JSON.stringify({ type: 'response.incomplete', response: frame }) + '\n\n'
      : JSON.stringify(frame),
    { headers: { ...headers, 'content-type': stream ? 'text/event-stream' : 'application/json' } });
    const provider = modelProviderFor(null, 'mock-key').getModel('deepseek-flash');
    const exercise = stream ? async () => { for await (const _ of provider.getStreamedResponse(wireRequest)) {} }
      : () => withTrace('fixture', () => provider.getResponse(wireRequest), { disabled: true });
    await assert.rejects(exercise, (error) => {
      assert.equal(error.code, 'model_incomplete');
      assert.deepEqual(incompleteModelDiagnostics(error), expected);
      return true;
    });
  }
} finally {
  globalThis.fetch = originalFetch;
}

repository.models.remove(first, a);
assert.deepEqual(repository.models.runModel(job.id).credentials.map(({ id }) => id), [b]);
repository.models.remove(first, b);
assert.equal(repository.models.hasUsableDefault(first), false);
await assert.rejects(provider.getModel().getResponse({}), /没有可用的 Key/u);
assert.throws(() => modelProviderFor(repository.models.runModel(job.id), 'unused-legacy'), /没有可用的 Key/u);
const expiryCredential = repository.models.add(second, 'Has expiry', sampleA);
const expiryCheck = repository.models.startCheck(second, expiryCredential);
repository.models.finishCheck(second, expiryCredential, expiryCheck.checkId, { status: 'ready', models });
repository.models.select(second, expiryCredential, modelA, false);
const expiryProject = repository.createProject(second, 'Expiring workspace');
const expiryRun = repository.enqueue(second, expiryProject.id, { ...payload, requestId: randomUUID() });
const expiryProfile = repository.models.runModel(expiryRun.id);
assert.equal(expiryProfile.available(expiryCredential), true);
now += 7 * 24 * 60 * 60 * 1000;
assert.equal(expiryProfile.available(expiryCredential), false);
assert.deepEqual(repository.models.runModel(expiryRun.id).credentials, []);
assert.equal(repository.models.purgeExpired(), 1);
assert.equal(repository.models.view(second, false).keys.length, 0);
assert.equal(repository.models.view(second, false).selection, null);
repository.close();

const retrieved = await checkDeepSeekKey('fixture', async (url, options) => {
  assert.equal(url, 'https://api.deepseek.com/models');
  assert.equal(options.redirect, 'error');
  return Response.json({ data: [{ id: modelA, name: 'Flash' }, { id: 'vision', output_modalities: ['image'] }] });
});
assert.deepEqual(retrieved, { status: 'ready', models: models.slice(0, 1) });
for (const [code, status] of [[401, 'invalid'], [403, 'invalid'], [429, 'limited'], [502, 'unreachable']]) {
  assert.deepEqual(await checkDeepSeekKey('fixture', async () => new Response(null, { status: code })), { status });
}
console.log('PASS model credential ownership, encrypted persistence, checks, pinned model, failover, upstream error masking and expiry');

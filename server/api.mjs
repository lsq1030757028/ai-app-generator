import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { z } from 'zod';
import { apiPrefix, dataDirectory, localEnvironmentModel, previewOrigin, singleIp, webListenPort, webOrigin } from './config.mjs';
import { checkDeepSeekKey } from './model-provider.mjs';
import { loadInvites } from './invite-access.mjs';
import { listPublicExamples } from './public-examples.mjs';
import { digest } from './runner/contracts.mjs';
import { CommandError, openRepository } from './storage/repository.mjs';

const invites = loadInvites(process.env.APP_GENERATION_INVITES_FILE);
if (!localEnvironmentModel && !invites) throw new Error('Public workbench requires an invitation settings file');
const server = Fastify({ logger: false, bodyLimit: 32_000, trustProxy: !localEnvironmentModel && '127.0.0.1' });
const repository = openRepository(dataDirectory);
const requestId = z.string().uuid();
const boundedText = (max) => z.string().max(max).trim().min(1);
const projectInput = z.object({ title: boundedText(100), requestId: requestId.optional() });
const runInput = z.object({
  requestId, sourceBaseVersionId: z.string().uuid().nullable(), expectedHeadVersionId: z.string().uuid().nullable(),
  instruction: boundedText(8000), retryOfRunId: requestId.optional(),
  mode: z.literal('inspect').optional(),
});
const answerInput = z.object({ requestId, questionId: z.string().uuid(), answer: boundedText(3000) });
const cancelInput = z.object({ requestId: requestId.optional() });
const lifecycleInput = z.object({ requestId, expectedRevision: z.number().int().nonnegative() });
const frontend = resolve('dist');
const workspaceEpoch = (session) => digest({ scope: 'workbench-recovery-v1', session });
const secure = webOrigin.protocol === 'https:' ? '; Secure' : '';
const accessCookie = singleIp ? '__Secure-appgen_ip_access' : secure ? '__Host-appgen_access' : 'appgen_access';
const cookiePath = singleIp ? `${apiPrefix}/` : '/';
const cookie = (name, value, age) => `${name}=${value}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
const tokenFrom = (request) => request.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${accessCookie}=([a-f0-9-]+)(?:;|$)`, 'u'))?.[1];
let invitationWindow = 0;
let verifyingInvitations = 0;
const invitationAttempts = new Map();
const environmentModels = !invites && localEnvironmentModel && process.env.APP_GENERATION_HAS_ENV_KEY === '1';
const modelKeyInput = z.strictObject({
  label: boundedText(64), key: z.string().min(8).max(256).regex(/^[\x21-\x7e]+$/u),
});
const modelSelection = z.strictObject({
  credentialId: requestId.nullable(), model: z.string().regex(/^[a-zA-Z0-9._-]{1,120}$/u),
});

function viewRun(run) {
  return {
    id: run.id, projectId: run.project_id, instruction: run.instruction, status: run.status,
    sourceBaseVersionId: run.source_base_version_id,
    questionId: run.status === 'waiting_for_user' ? run.question_id : null,
    question: run.status === 'waiting_for_user' ? run.question_text : null,
  };
}

function viewProject(project) {
  if (!project) return null;
  const { id, title, head_version_id, archived_at, created_at, lifecycle_revision } = project;
  return { id, title, head_version_id, archived_at, created_at, lifecycle_revision };
}

server.addHook('onRequest', async (request, reply) => {
  if (request.headers.host !== webOrigin.host) throw new CommandError(403, 'Invalid host');
  const route = request.routeOptions.url;
  if (!route?.startsWith(`${apiPrefix}/`)) return;
  if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin !== webOrigin.origin) {
    throw new CommandError(403, 'Invalid request origin');
  }
  reply.header('Cache-Control', 'no-store');
  if (route === `${apiPrefix}/access` || route === `${apiPrefix}/examples`) return;
  request.inviteToken = invites ? tokenFrom(request) : undefined;
  let session = invites ? repository.inviteSession(request.inviteToken)?.owner_id
    : request.headers.cookie?.match(/(?:^|;\s*)app_session=([a-f0-9-]+)(?:;|$)/)?.[1];
  const validSession = repository.validSession(session);
  const expectedEpoch = request.headers['x-workspace-epoch'];
  if (invites && !validSession) throw new CommandError(401, '请输入邀请码进入工作台。');
  if (expectedEpoch !== undefined && (!validSession || expectedEpoch !== workspaceEpoch(session))) {
    throw new CommandError(412, 'Workspace session changed');
  }
  if (!validSession) {
    session = repository.createSession();
    reply.header('Set-Cookie', cookie('app_session', session, 604800));
  }
  request.appSession = session;
});

const accessState = (owner) => ({ required: Boolean(invites), workspace: owner ? workspaceEpoch(owner) : null });
server.get(`${apiPrefix}/examples`, () => ({ examples: listPublicExamples(previewOrigin.origin) }));
server.get(`${apiPrefix}/access`, (request) => accessState(invites && repository.inviteSession(tokenFrom(request))?.owner_id));
server.post(`${apiPrefix}/access`, async (request, reply) => {
  if (!invites) return accessState();
  const { code } = z.strictObject({ code: boundedText(128) }).parse(request.body);
  if (Date.now() >= invitationWindow) {
    invitationWindow = Date.now() + 60_000;
    invitationAttempts.clear();
  }
  const previous = invitationAttempts.get(request.ip);
  if ((previous ?? 0) >= 8 || verifyingInvitations >= 6 || (!previous && invitationAttempts.size >= 1024)) {
    throw new CommandError(429, '尝试次数过多，请稍后再试。');
  }
  invitationAttempts.set(request.ip, (previous ?? 0) + 1);
  verifyingInvitations++;
  let role;
  try { role = await invites(code); }
  finally { verifyingInvitations--; }
  if (!role) throw new CommandError(401, '邀请码无效。');
  invitationAttempts.delete(request.ip);
  const { token, owner } = repository.openInvite(role, tokenFrom(request));
  reply.header('Set-Cookie', cookie(accessCookie, token, 604800));
  return accessState(owner);
});
server.delete(`${apiPrefix}/access`, (request, reply) => {
  repository.closeInvite(tokenFrom(request));
  reply.header('Set-Cookie', cookie(accessCookie, '', 0));
  return accessState();
});

server.get(`${apiPrefix}/session`, (request) => ({ epoch: workspaceEpoch(request.appSession) }));
const modelSettings = (owner) => ({ ...repository.models.view(owner, environmentModels),
  canCreateProject: !invites || repository.models.hasUsableDefault(owner) });
server.get(`${apiPrefix}/model-settings`, (request) => modelSettings(request.appSession));
server.post(`${apiPrefix}/model-settings/keys`, (request, reply) => {
  const { label, key } = modelKeyInput.parse(request.body);
  repository.models.add(request.appSession, label, key);
  return reply.code(201).send(modelSettings(request.appSession));
});
server.post(`${apiPrefix}/model-settings/keys/:id/check`, async (request) => {
  const id = requestId.parse(request.params.id);
  const { checkId, secret } = repository.models.startCheck(request.appSession, id);
  repository.models.finishCheck(request.appSession, id, checkId, await checkDeepSeekKey(secret));
  return modelSettings(request.appSession);
});
server.delete(`${apiPrefix}/model-settings/keys/:id`, (request) => {
  repository.models.remove(request.appSession, requestId.parse(request.params.id));
  return modelSettings(request.appSession);
});
server.put(`${apiPrefix}/model-settings/selection`, (request) => {
  const { credentialId, model } = modelSelection.parse(request.body);
  repository.models.select(request.appSession, credentialId, model, environmentModels);
  return modelSettings(request.appSession);
});
server.get(`${apiPrefix}/projects`, (request) => repository.projects(request.appSession).map(viewProject));
server.post(`${apiPrefix}/projects`, (request, reply) => {
  const body = projectInput.parse(request.body);
  return reply.code(201).send(viewProject(repository.createProject(request.appSession, body.title, body.requestId, { requireModel: Boolean(invites) })));
});
server.get(`${apiPrefix}/projects/requests/:requestId`, (request) => ({
  project: viewProject(repository.projectCreateRequest(request.appSession, requestId.parse(request.params.requestId))),
}));
server.get(`${apiPrefix}/projects/:id`, (request) => {
  const { project, ...runtime } = repository.projectSnapshot(request.appSession, request.params.id);
  return { ...viewProject(project), ...runtime };
});
server.get(`${apiPrefix}/projects/:id/versions`, (request) => repository.versions(request.appSession, request.params.id));
for (const [command, archived] of [['archive', true], ['restore', false]]) {
  server.post(`${apiPrefix}/projects/:id/${command}`, (request) => {
    const operation = lifecycleInput.parse(request.body);
    return viewProject(repository.setArchived(request.appSession, request.params.id, archived, operation));
  });
}
server.get(`${apiPrefix}/projects/:id/lifecycle-requests/:requestId`, (request) => repository.lifecycleRequest(
  request.appSession, request.params.id, requestId.parse(request.params.requestId),
));
// The 8,000 UTF-16 units allowed by runInput can occupy six JSON bytes each.
server.post(`${apiPrefix}/projects/:id/runs`, { bodyLimit: 64 * 1024 }, (request, reply) => reply.code(202).send(viewRun(repository.enqueue(
  request.appSession, request.params.id, runInput.parse(request.body),
))));
server.get(`${apiPrefix}/projects/:id/run-requests/:requestId`, (request) => {
  const run = repository.runRequest(request.appSession, request.params.id, requestId.parse(request.params.requestId));
  return run ? { run: viewRun(run), requestDigest: run.request_digest } : { run: null };
});
server.get(`${apiPrefix}/runs/:id`, (request) => {
  const { run, events, draft } = repository.runSnapshot(request.appSession, request.params.id);
  const failure = run.status === 'failed' ? events.findLast(({ kind }) => kind === 'run.failed')?.payload : undefined;
  return { ...viewRun(run), events, ...(failure ? { failure } : {}), ...(draft ? { draft } : {}) };
});
server.post(`${apiPrefix}/runs/:id/draft-preview-ticket`, (request) => {
  const artifactDigest = z.string().regex(/^[a-f0-9]{64}$/).optional().parse(request.query.artifactDigest);
  const { token, expiresAt } = repository.issueDraftTicket(request.appSession, requestId.parse(request.params.id), artifactDigest);
  return { url: new URL(`/p/${token}/index.html`, previewOrigin).href, expiresAt };
});
server.get(`${apiPrefix}/runs/:id/draft-source`, (request, reply) => {
  const id = requestId.parse(request.params.id);
  const sourceDigest = z.string().regex(/^[a-f0-9]{64}$/).optional().parse(request.query.sourceDigest);
  const files = repository.draftSource(request.appSession, id, sourceDigest);
  return reply.header('Content-Disposition', `attachment; filename="draft-${id}.json"`).send(files);
});
server.get(`${apiPrefix}/runs/:id/questions/:questionId/answer-requests/:requestId`, (request) => repository.answerRequest(
  request.appSession, request.params.id, requestId.parse(request.params.questionId), requestId.parse(request.params.requestId),
));
server.post(`${apiPrefix}/runs/:id/answer`, (request) => viewRun(repository.answer(
  request.appSession, request.params.id, answerInput.parse(request.body),
)));
server.post(`${apiPrefix}/runs/:id/cancel`, (request) => viewRun(repository.cancel(request.appSession, request.params.id, cancelInput.parse(request.body ?? {}).requestId)));
server.get(`${apiPrefix}/runs/:id/events`, (request, reply) => {
  const id = request.params.id;
  const session = request.appSession;
  repository.run(session, id);
  let after = Number(request.headers['last-event-id'] ?? request.query.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw new CommandError(400, 'Invalid event position');
  reply.hijack();
  const response = reply.raw;
  response.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();
  let interval;
  let lastWrite = Date.now();
  const send = () => {
    try {
      if (!repository.validSession(session) ||
          (invites && repository.inviteSession(request.inviteToken)?.owner_id !== session)) { response.end(); return; }
      const events = repository.events(session, id, after);
      for (const { seq, kind, payload } of events) {
        response.write(`id: ${seq}\ndata: ${JSON.stringify({ kind, payload })}\n\n`);
        after = seq;
        lastWrite = Date.now();
      }
      if (Date.now() - lastWrite >= 15_000) {
        response.write(': keep-alive\n\n');
        lastWrite = Date.now();
      }
    } catch {
      response.end();
    }
  };
  response.on('close', () => clearInterval(interval));
  send();
  if (!response.writableEnded) interval = setInterval(send, 450);
});
server.post(`${apiPrefix}/versions/:id/preview-ticket`, (request) => {
  const { token, expiresAt, readinessToken, downloadName } = repository.issueTicket(request.appSession, request.params.id);
  return { url: new URL(`/p/${token}/index.html`, previewOrigin).href, expiresAt, readinessToken, downloadName };
});
server.get(`${apiPrefix}/versions/:id/source`, (request, reply) => {
  const version = repository.version(request.appSession, request.params.id);
  return reply.header('Content-Disposition', `attachment; filename="source-${version.id}.json"`).send(repository.objects.get(version.source_digest));
});
server.get(`${apiPrefix}/versions/:id/evidence`, (request) => repository.objects.get(
  repository.version(request.appSession, request.params.id).report_digest,
));

server.get('/', async (request, reply) => {
  const html = await readFile(resolve(frontend, 'index.html'), 'utf8');
  return reply.type('text/html').send(singleIp ? html.replace('name="appgen-api-prefix" content="/api"',
    `name="appgen-api-prefix" content="${apiPrefix}"`) : html);
});
server.get('/assets/:file', async (request, reply) => {
  const filename = request.params.file;
  if (!/^[\w-]+\.(js|css)$/.test(filename)) throw new CommandError(404, 'Asset not found');
  const content = await readFile(resolve(frontend, 'assets', filename));
  return reply.type(filename.endsWith('.css') ? 'text/css' : 'text/javascript').send(content);
});
server.setErrorHandler((error, request, reply) => {
  const status = error instanceof z.ZodError ? 400 : error.statusCode ?? (error.code === 'ENOENT' ? 404 : 500);
  reply.code(status).send({ error: status === 500 ? 'Local application error' : error.message });
});
server.addHook('onClose', async () => repository.close());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void server.close(); });
await server.listen({ port: webListenPort, host: '127.0.0.1' });
console.log(`App generation API listening on ${webOrigin.origin}`);

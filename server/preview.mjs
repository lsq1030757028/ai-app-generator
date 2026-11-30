import Fastify from 'fastify';
import { dataDirectory, previewListenPort, previewOrigin, singleIp, webOrigin } from './config.mjs';
import { previewAsset, readyFile } from './runner/preview-entry.mjs';
import { mediaTypes } from './runner/preview-policy.mjs';
import { openRepository } from './storage/repository.mjs';
import { publicExampleArtifact } from './public-examples.mjs';

const repository = openRepository(dataDirectory);
const server = Fastify({ logger: false });

server.addHook('onRequest', async (request, reply) => {
  reply.header('Cache-Control', 'no-store');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  if (singleIp && (request.headers.cookie || request.headers.authorization)) return reply.code(404).send();
  if (request.method === 'HEAD') {
    if (request.headers.host !== previewOrigin.host || request.headers.origin !== webOrigin.origin) return reply.code(404).send();
    reply.header('Access-Control-Allow-Origin', webOrigin.origin);
    reply.header('Vary', 'Origin');
  }
});

server.get('/p/:ticket/:filename', async (request, reply) => {
  const { ticket, filename } = request.params;
  if (request.headers.host !== previewOrigin.host || !/^[A-Za-z0-9_-]{43}$/.test(ticket) || (filename !== readyFile && !Object.hasOwn(mediaTypes, filename))) {
    return reply.code(404).send();
  }
  if (request.method === 'HEAD' && filename !== 'index.html') return reply.code(404).send();
  const { artifact, readinessToken } = publicExampleArtifact(ticket) ?? repository.ticketArtifact(ticket, { includeReadiness: true });
  const entry = previewAsset(artifact, filename,
    { previewOrigin: previewOrigin.origin, parentOrigin: webOrigin.origin, token: readinessToken });
  if (!entry) return reply.code(404).send();
  return reply.headers(entry.headers).type(entry.type).send(entry.content);
});

server.setErrorHandler((error, request, reply) => {
  reply.code(error.statusCode ?? 500).send({ error: error.statusCode ? error.message : 'Preview unavailable' });
});
server.addHook('onClose', async () => repository.close());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void server.close(); });
await server.listen({ port: previewListenPort, host: '127.0.0.1' });
console.log(`Preview listening on ${previewOrigin.origin}`);

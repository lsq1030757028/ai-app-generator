import assert from 'node:assert/strict';
import { RunContext } from '@openai/agents';
import { officialDocsTool, readOfficialDocs } from '../server/runner/official-docs.mjs';

const python = 'https://docs.python.org/3/tutorial/introduction.html';
const fetchPage = async (url, options) => {
  assert.equal(url.href, python);
  assert.equal(options.redirect, 'error');
  return new Response('<main><h1>Python as a calculator</h1><script>hidden-script()</script>' +
    '<div hidden>hidden-text</div><p>Use numbers and expressions</p></main>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
};
assert.deepEqual(await readOfficialDocs(python, { fetchPage }), {
  status: 'retrieved', source: python, trust: 'external_reference', excerpt: 'Python as a calculator Use numbers and expressions',
});
const urlWithTestUserInfo = new URL('https://docs.python.org/');
urlWithTestUserInfo.username = 'example-user';
urlWithTestUserInfo.password = 'example-password';
for (const url of ['http://docs.python.org/3/', 'blob:https://docs.python.org/docs', 'https://docs.python.org:8443/3/', 'https://docs.python.org.invalid/3/',
  'https://127.0.0.1/', urlWithTestUserInfo.href, 'https://docs.python.org/?key=value']) {
  assert.equal((await readOfficialDocs(url, { fetchPage: () => assert.fail('Unapproved destination must not receive a request') })).status, 'unsupported_url');
}
assert.equal((await readOfficialDocs(python, { fetchPage: async () => Response.json({ unavailable: true }) })).status, 'unavailable');
const excerpt = await readOfficialDocs(python, { fetchPage: async () =>
  new Response('a'.repeat(400_000), { headers: { 'content-type': 'text/plain' } }) });
assert.equal(excerpt.excerpt.length, 6000);
const agentTool = officialDocsTool();
const context = new RunContext();
const input = JSON.stringify({ url: 'http://docs.python.org/' });
for (const status of ['unsupported_url', 'unsupported_url', 'request_limit_reached']) {
  assert.equal((await agentTool.invoke(context, input)).status, status);
}

if (process.argv.includes('--live')) {
  const result = await readOfficialDocs(python);
  assert.equal(result.status, 'retrieved');
  assert.match(result.excerpt, /Python/i);
  console.log(`Retrieved ${result.source} (${result.excerpt.length} characters)`);
}
console.log('PASS approved official-doc requests, plain text output, rejected destinations and per-execution tool limit');

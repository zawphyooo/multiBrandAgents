import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler, tools } from '../src/mcp-server.mjs';
import { createClient, summarize } from '../src/mba-client.mjs';
import { identityProof } from '../src/instance.js';
import { startServer } from '../src/server.js';
import { createSecretStore } from '../src/secrets.js';

const run = (state, extra = {}) => ({
  id: 'r1', title: 'Plan X', state,
  consensus: { stage: 'settled', currentRound: 2, maxRounds: 3, outcome: 'settled',
    plans: [{ version: 1, text: '# v1' }, { version: 2, text: '# Final plan\n\nbody' }],
    rounds: [{ round: 2, reviews: [{ label: 'Codex', verdict: 'SETTLED', blockingCount: 0 }] }], ...extra },
});

test('mcp: initialize, tools/list and unknown methods', async () => {
  const handle = createHandler({});
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.serverInfo.name, 'mba');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(t => t.name), ['plan_start', 'plan_result', 'plan_accept', 'mba_agents']);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handle({ jsonrpc: '2.0', id: 3, method: 'nope' })).error.code, -32601);
  assert.ok(tools.every(t => t.inputSchema.type === 'object'));
});

test('mcp: plan_result returns the final plan only once the run is done', async () => {
  let state = 'running';
  const handle = createHandler({ origin: 'http://127.0.0.1:4310', waitRun: async () => run(state) });
  const call = async () => (await handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'plan_result', arguments: { runId: 'r1', waitSeconds: 0 } } })).result.content[0].text;
  assert.doesNotMatch(await call(), /FINAL PLAN/);
  assert.match(await call(), /Still running/);
  state = 'completed';
  const done = await call();
  assert.match(done, /FINAL PLAN/);
  assert.match(done, /# Final plan/);
  assert.match(done, /Codex: SETTLED \(0 blocking\)/);
});

test('mcp: tool errors come back as isError results, not protocol errors', async () => {
  const handle = createHandler({ startPlan: async () => { throw new Error('MBA is not running at x'); } });
  const out = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'plan_start', arguments: { task: 't' } } });
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /not running/);
});

const identityStub = (nonce, instanceId) => url => {
  const challenge = new URL(url).searchParams.get('challenge');
  return { ok: true, status: 200, json: async () => ({ app: 'multi-brand-agents', instanceId, proof: identityProof(nonce, challenge) }) };
};

function bridgeDir({ port = 4999, nonce = 'N', instanceId = 'I' } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-client-'));
  writeFileSync(join(dataDir, 'session.json'), JSON.stringify({ session: 'S', csrf: 'C' }));
  writeFileSync(join(dataDir, 'server.json'), JSON.stringify({ origin: `http://127.0.0.1:${port}`, port, instanceId, nonce }));
  return dataDir;
}

test('client: finds the port in server.json, verifies the instance, then authenticates and fills the roster', async () => {
  const dataDir = bridgeDir({ port: 4999 });
  const calls = [];
  const identity = identityStub('N', 'I');
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/api/identity')) return identity(url);
    const body = url.endsWith('/api/providers')
      ? [{ provider: 'claude', status: 'ready' }, { provider: 'codex', status: 'missing' }, { provider: 'agy', status: 'ready' }, { provider: 'manual', status: 'ready' }]
      : { id: 'abc', title: 't' };
    return { ok: true, status: 200, json: async () => body };
  };
  const client = createClient({ dataDir, fetchImpl });
  await client.startPlan({ task: 'Plan it', folder: '/tmp/x', maxRounds: 2 });
  assert.match(calls[0].url, /^http:\/\/127\.0\.0\.1:4999\/api\/identity\?challenge=/);
  assert.equal(calls[0].init.headers, undefined, 'the identity check carries no credentials');
  const post = calls.find(c => c.init.method === 'POST');
  assert.equal(post.url, 'http://127.0.0.1:4999/api/runs');
  assert.equal(post.init.headers.cookie, 'command_center_4999=S');
  assert.equal(post.init.headers['x-csrf-token'], 'C');
  assert.equal(post.init.headers.origin, 'http://127.0.0.1:4999');
  assert.equal(client.origin, 'http://127.0.0.1:4999');
  const body = JSON.parse(post.init.body);
  assert.deepEqual(body.author, { provider: 'claude' });
  assert.deepEqual(body.reviewers, [{ provider: 'claude' }, { provider: 'agy' }]);
  assert.equal(body.clarify, false);
  assert.deepEqual(body.projects, [{ root: '/tmp/x', accessMode: 'live-readonly', files: [] }]);
  await assert.rejects(client.startPlan({ task: '  ' }), /Give a task/);
});

test('client: an explicit port overrides server.json but must still prove the instance', async () => {
  const dataDir = bridgeDir({ port: 4999 });
  const urls = [];
  const identity = identityStub('N', 'I');
  const client = createClient({ dataDir, port: 5123, fetchImpl: async url => {
    urls.push(url);
    return url.includes('/api/identity') ? identity(url) : { ok: true, status: 200, json: async () => ({ id: 'r', state: 'running' }) };
  } });
  await client.getRun('r');
  assert.ok(urls.every(url => url.startsWith('http://127.0.0.1:5123/')));
});

test('client: never sends credentials to a service that cannot answer the challenge', async () => {
  const dataDir = bridgeDir({ port: 4310 });
  for (const answer of [{ instanceId: 'I', proof: 'forged' }, { instanceId: 'other', proof: identityProof('N', 'x') }, {}]) {
    const calls = [];
    const client = createClient({ dataDir, fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => answer };
    } });
    await assert.rejects(client.getRun('x'), /not the MBA instance/);
    assert.equal(calls.length, 1);
    assert.ok(calls.every(c => !c.init?.headers?.cookie && !c.init?.headers?.['x-csrf-token']));
  }
});

test('client: clear errors when MBA is not set up or not running', async () => {
  const empty = createClient({ dataDir: mkdtempSync(join(tmpdir(), 'mba-none-')), fetchImpl: async () => ({}) });
  await assert.rejects(empty.getRun('x'), /not running/);
  const noSession = mkdtempSync(join(tmpdir(), 'mba-nosession-'));
  writeFileSync(join(noSession, 'server.json'), JSON.stringify({ port: 4999, instanceId: 'I', nonce: 'N' }));
  const unset = createClient({ dataDir: noSession, fetchImpl: identityStub('N', 'I') });
  await assert.rejects(unset.getRun('x'), /not set up/);
  const down = createClient({ dataDir: bridgeDir(), fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  await assert.rejects(down.getRun('x'), /not running/);
});

test('client: verifies before every credentialed request and never follows redirects', async () => {
  const dataDir = bridgeDir({ port: 4999 });
  const calls = [];
  const identity = identityStub('N', 'I');
  let redirect = false;
  const client = createClient({ dataDir, fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/api/identity')) return identity(url);
    if (redirect) return { ok: false, status: 302, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ id: 'r', state: 'running' }) };
  } });
  await client.getRun('r');
  await client.getRun('r');
  const kinds = calls.map(c => (c.url.includes('/api/identity') ? 'id' : 'api'));
  assert.deepEqual(kinds, ['id', 'api', 'id', 'api'], 'no cached verification');
  assert.ok(calls.every(c => c.init.redirect === 'manual'));
  redirect = true;
  await assert.rejects(client.getRun('r'), /redirect/);
});

test('client: credentials go only over the verified connection; a closed connection is never reopened', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-bound-'));
  writeFileSync(join(dataDir, 'session.json'), JSON.stringify({ session: 'S', csrf: 'C' }));
  const { createServer } = await import('node:http');
  const connections = [];
  const credentialed = [];
  // Answers the identity challenge correctly, then drops the connection, as if MBA stopped and something else
  // took the port before the credentialed request.
  const server = createServer((req, res) => {
    if (req.headers.cookie || req.headers['x-csrf-token']) credentialed.push(req.url);
    const challenge = new URL(req.url, 'http://x').searchParams.get('challenge');
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify({ instanceId: 'I', proof: identityProof('N', challenge ?? '') }));
  });
  server.on('connection', socket => connections.push(socket));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const port = server.address().port;
  writeFileSync(join(dataDir, 'server.json'), JSON.stringify({ origin: `http://127.0.0.1:${port}`, port, instanceId: 'I', nonce: 'N' }));
  const client = createClient({ dataDir });
  await assert.rejects(client.getRun('x'), /not running/);
  assert.deepEqual(credentialed, [], 'no credentials on a second connection');
  assert.equal(connections.length, 1, 'the bridge opened exactly one connection');
});

test('client against a real server: discovers its port 0 listener; server.json is 0600 and removed on shutdown', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-bridge-real-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }) });
  let closed = false;
  t.after(async () => { if (!closed) await app.shutdown(); await rm(dataDir, { recursive: true, force: true }); });
  const record = JSON.parse(readFileSync(join(dataDir, 'server.json'), 'utf8'));
  assert.equal(record.origin, app.origin);
  if (process.platform !== 'win32') assert.equal(statSync(join(dataDir, 'server.json')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'session.json'), 'utf8')).launchTicket, undefined, 'the launch ticket is never stored');
  const client = createClient({ dataDir });
  const list = await client.api('GET', '/api/providers');
  assert.ok(list.some(row => row.provider === 'manual'));
  assert.equal(client.origin, app.origin);
  // The identity endpoint is public but only proves knowledge of the nonce; it never hands out a credential.
  const identity = await (await fetch(app.origin + '/api/identity?challenge=' + 'a'.repeat(32))).json();
  assert.deepEqual(Object.keys(identity).sort(), ['app', 'instanceId', 'proof']);
  assert.equal((await fetch(app.origin + '/api/identity?challenge=x')).status, 400);
  await app.shutdown();
  closed = true;
  assert.equal(existsSync(join(dataDir, 'server.json')), false);
});

test('summary: unsettled runs still hand back the latest plan', () => {
  const s = summarize(run('unsettled', { outcome: 'max-rounds-reached' }), 'http://o');
  assert.equal(s.done, true);
  assert.match(s.plan, /Final plan/);
  assert.match(s.text, /plan_accept/);
});

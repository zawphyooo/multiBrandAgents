import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler, tools } from '../src/mcp-server.mjs';
import { createClient, summarize } from '../src/mba-client.mjs';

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

test('client: authenticates from session.json and fills the roster from ready CLIs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-client-'));
  writeFileSync(join(dataDir, 'session.json'), JSON.stringify({ launchTicket: 'l', session: 'S', csrf: 'C' }));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const body = url.endsWith('/api/providers')
      ? [{ provider: 'claude', status: 'ready' }, { provider: 'codex', status: 'missing' }, { provider: 'agy', status: 'ready' }, { provider: 'manual', status: 'ready' }]
      : { id: 'abc', title: 't' };
    return { ok: true, status: 200, json: async () => body };
  };
  const client = createClient({ dataDir, port: 4999, fetchImpl });
  await client.startPlan({ task: 'Plan it', folder: '/tmp/x', maxRounds: 2 });
  const post = calls.find(c => c.init.method === 'POST');
  assert.equal(post.url, 'http://127.0.0.1:4999/api/runs');
  assert.equal(post.init.headers.cookie, 'command_center=S');
  assert.equal(post.init.headers['x-csrf-token'], 'C');
  assert.equal(post.init.headers.origin, 'http://127.0.0.1:4999');
  const body = JSON.parse(post.init.body);
  assert.deepEqual(body.author, { provider: 'claude' });
  assert.deepEqual(body.reviewers, [{ provider: 'claude' }, { provider: 'agy' }]);
  assert.equal(body.clarify, false);
  assert.deepEqual(body.projects, [{ root: '/tmp/x', accessMode: 'live-readonly', files: [] }]);
  await assert.rejects(client.startPlan({ task: '  ' }), /Give a task/);
});

test('client: clear errors when MBA is not set up or not running', async () => {
  const empty = createClient({ dataDir: mkdtempSync(join(tmpdir(), 'mba-none-')), fetchImpl: async () => ({}) });
  await assert.rejects(empty.getRun('x'), /not set up/);
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-down-'));
  writeFileSync(join(dataDir, 'session.json'), JSON.stringify({ session: 'S', csrf: 'C' }));
  const down = createClient({ dataDir, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  await assert.rejects(down.getRun('x'), /not running/);
});

test('summary: unsettled runs still hand back the latest plan', () => {
  const s = summarize(run('unsettled', { outcome: 'max-rounds-reached' }), 'http://o');
  assert.equal(s.done, true);
  assert.match(s.plan, /Final plan/);
  assert.match(s.text, /plan_accept/);
});

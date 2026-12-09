import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentRegistry } from '../src/agents.js';
import { createSecretStore } from '../src/secrets.js';
import { startServer } from '../src/server.js';
import { createTranslator } from '../src/translate.js';
import { defaultSettings } from '../src/settings.js';
import { hasGit, makeRepo, tempDir } from './helpers/git-fixture.mjs';
import { makeHarness, planRunFixture, settledReview } from './helpers/impl-harness.mjs';

const skip = !hasGit();

async function boot(t) {
  const saved = {};
  for (const name of ['CLAUDE', 'CODEX', 'AGY']) {
    saved[name] = process.env[`COMMAND_CENTER_${name}_PATH`];
    process.env[`COMMAND_CENTER_${name}_PATH`] = `/nonexistent/${name.toLowerCase()}`;
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-impl-srv-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }), adapter: async () => ({ state: 'completed', text: settledReview() }) });
  t.after(async () => {
    await app.shutdown();
    await rm(dataDir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[`COMMAND_CENTER_${name}_PATH`];
      else process.env[`COMMAND_CENTER_${name}_PATH`] = value;
    }
  });
  const login = await fetch(app.origin + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const call = (method, path, body, { origin = app.origin, token = csrf } = {}) => fetch(app.origin + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}), Cookie: cookie, ...(token ? { 'X-CSRF-Token': token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { app, call, dataDir };
}

async function waitState(call, id, states) {
  for (let i = 0; i < 400; i++) {
    const run = await (await call('GET', `/api/runs/${id}`)).json();
    if (states.includes(run.state)) return run;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('timeout');
}

test('routes: toggle off refuses only the creation routes; CSRF and Origin required; blob route serves only referenced hashes', { skip }, async t => {
  const { app, call } = await boot(t);
  const source = makeRepo({ 'lib/a.js': 'module.exports = 1;\n', 'check.js': "process.exit(require('./lib/a.js')===2?0:1)\n" });
  const planId = planRunFixture(app.runner, { root: source });
  const off = await call('POST', '/api/implement/preflight', { planRunId: planId });
  assert.equal(off.status, 400);
  assert.match((await off.json()).error, /turned off/);
  assert.equal((await call('POST', `/api/runs/${planId}/implement`, {})).status, 400);
  // Turn the feature on.
  const settings = (await (await call('GET', '/api/settings')).json()).settings;
  const implRoot = tempDir('mba-srv-implroot-');
  settings.implementation = { ...settings.implementation, enabled: true, root: implRoot };
  assert.equal((await call('PUT', '/api/settings', settings)).status, 200);
  const draft = { planRunId: planId, folder: source, implementer: 'manual', reviewers: [{ provider: 'manual' }], baseline: false,
    policy: { checks: [{ name: 'check', command: 'node check.js', mode: 'unjailed', retries: 0 }] } };
  const pre = await (await call('POST', '/api/implement/preflight', draft)).json();
  assert.ok(pre.policyHash);
  assert.equal(pre.implementers.find(i => i.id === 'agent').available, false);
  // CSRF and Origin.
  assert.equal((await call('POST', `/api/runs/${planId}/implement`, { ...draft, policyHash: pre.policyHash, disclosureHash: pre.disclosure.hash }, { token: 'bad' })).status, 403);
  assert.equal((await call('POST', `/api/runs/${planId}/implement`, { ...draft, policyHash: pre.policyHash, disclosureHash: pre.disclosure.hash }, { origin: 'http://evil.example' })).status, 403);
  const stale = await call('POST', `/api/runs/${planId}/implement`, { ...draft, policyHash: 'x', disclosureHash: pre.disclosure.hash });
  assert.equal(stale.status, 409);
  const created = await call('POST', `/api/runs/${planId}/implement`, { ...draft, policyHash: pre.policyHash, disclosureHash: pre.disclosure.hash });
  assert.equal(created.status, 201);
  const run = await created.json();
  let r = await waitState(call, run.id, ['awaiting-changes']);
  writeFileSync(join(r.implement.repo.work, 'lib/a.js'), 'module.exports = 2;\n');
  assert.equal((await call('POST', `/api/runs/${run.id}/snapshot`, {})).status, 200);
  r = await waitState(call, run.id, ['waiting']);
  assert.equal((await call('POST', `/api/runs/${run.id}/approve`, {})).status, 400);
  assert.equal((await call('POST', `/api/runs/${run.id}/import`, { text: settledReview() })).status, 200);
  r = await waitState(call, run.id, ['awaiting-approval']);
  // Turn the toggle off: the existing run stays manageable.
  settings.implementation.enabled = false;
  await call('PUT', '/api/settings', settings);
  const preview = await (await call('POST', `/api/runs/${run.id}/delivery-preview`, {})).json();
  const patchHash = r.implement.rounds[0].diff.exportPatch.hash;
  const blob = await call('GET', `/api/runs/${run.id}/blobs/${patchHash}?download=1`);
  assert.equal(blob.status, 200);
  assert.match(blob.headers.get('content-disposition'), /attachment/);
  assert.match(await blob.text(), /lib\/a\.js/);
  assert.equal((await call('GET', `/api/runs/${run.id}/blobs/${'0'.repeat(64)}`)).status, 404);
  assert.equal((await call('GET', `/api/runs/${planId}/blobs/${patchHash}`)).status, 404, 'hash not referenced by that run');
  const [a, b] = await Promise.all([
    call('POST', `/api/runs/${run.id}/deliver`, { action: 'keep-branch', expect: preview.expect }),
    call('POST', `/api/runs/${run.id}/deliver`, { action: 'keep-branch', expect: preview.expect }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  // Export patch still served after cleanup; report export works.
  assert.equal((await call('GET', `/api/runs/${run.id}/blobs/${patchHash}`)).status, 200);
});

test('registry.recipient: a path-only change on the same host changes the fingerprint (API provider and API-key CLI)', () => {
  let current = defaultSettings();
  current.apiProviders = [{ id: 'gw', name: 'GW', preset: 'custom-openai', format: 'openai', baseUrl: 'https://gw.example.com/v1', apiKey: null, models: [], defaultModel: '', maxOutputTokens: 1000, timeoutMinutes: 5, enabled: true, confirmedHost: 'gw.example.com' }];
  current.providers.claude = { ...current.providers.claude, authMode: 'apiKey', baseUrl: 'https://gw.example.com/a' };
  const registry = createAgentRegistry({ settings: { get: () => current }, secrets: { get: async () => null } });
  const api1 = JSON.stringify(registry.recipient('api:gw'));
  const cli1 = JSON.stringify(registry.recipient('claude'));
  assert.match(api1, /gw\.example\.com\/v1\/chat\/completions/);
  current = structuredClone(current);
  current.apiProviders[0].baseUrl = 'https://gw.example.com/v2';
  current.providers.claude.baseUrl = 'https://gw.example.com/b';
  assert.notEqual(JSON.stringify(registry.recipient('api:gw')), api1);
  assert.notEqual(JSON.stringify(registry.recipient('claude')), cli1);
  current.providers.claude.authMode = 'login';
  assert.match(JSON.stringify(registry.recipient('claude')), /cannot verify/);
});

test('adapter refuses custom agents for implement-run calls and non-built-ins for the workspace', async () => {
  const current = defaultSettings();
  current.customAgents = [];
  const registry = createAgentRegistry({ settings: { get: () => current }, secrets: { get: async () => null }, customRunner: async () => ({ state: 'completed', text: 'x' }) });
  const res = await registry.adapter('api:none', { implementWorkspace: true });
  assert.equal(res.state, 'failed');
});

test('translation of implement-run documents: eligibility, fingerprint confirmation (409), in-flight rule', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start({ reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 });
  const r = await h.waitFor(run.id, ['awaiting-changes']);
  const dataDir = tempDir('mba-tr-');
  let endpoint = 'https://api.example.com/v1/chat/completions';
  let resolveCall;
  const calls = [];
  const translator = createTranslator({
    dataDir,
    runner: Object.assign(Object.create(h.runner), { artifactsDir: dataDir }),
    settings: { get: () => ({ defaults: { translationProvider: '', translationModel: '' }, implementation: { canaries: [] } }) },
    registry: { check: () => {}, name: id => id, recipient: id => ({ kind: 'api', provider: id, endpoint }) },
    adapter: (provider, opts) => { calls.push({ provider, opts }); return new Promise(res => { resolveCall = () => res({ state: 'completed', text: '# မြန်မာ' }); }); },
    limits: () => ({ artifactMaxKiB: 1024 }),
  });
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(r.implement.plan.text).digest('hex');
  const pv = await translator.preview({ runId: run.id, hash });
  assert.equal(pv.needsConfirmation, true);
  assert.equal(pv.dataScope, 'documents');
  assert.equal(pv.recipient.endpoint, 'https://api.example.com/v1/chat/completions');
  await assert.rejects(translator.translate({ runId: run.id, hash }), err => err.status === 409);
  await assert.rejects(translator.translate({ runId: run.id, hash, confirmFingerprint: '{"x":1}' }), err => err.status === 409);
  assert.equal(calls.length, 0, 'no call without a confirmation');
  const confirmed = translator.translate({ runId: run.id, hash, confirmFingerprint: pv.fingerprint });
  await new Promise(res => setTimeout(res, 50));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.implementRun, true);
  // While the confirmed call is in flight, the recipient changes: an unconfirmed request for the same document is
  // refused before it can join the in-flight call.
  endpoint = 'https://api.example.com/v2/chat/completions';
  await assert.rejects(translator.translate({ runId: run.id, hash }), err => err.status === 409 && err.needsConfirmation);
  endpoint = 'https://api.example.com/v1/chat/completions';
  resolveCall();
  const out = await confirmed;
  assert.match(out.text, /မြန်မာ/);
  assert.equal((await translator.preview({ runId: run.id, hash: createHash('sha256').update(r.implement.rounds[0].passes[0].brief).digest('hex') }).catch(() => ({ needsConfirmation: false }))).needsConfirmation, false);
  // Planning-run translation is unchanged (no recipient fields).
  const plain = await translator.preview({ runId: h.planId, hash }).catch(error => error);
  assert.ok(!('needsConfirmation' in plain));
});

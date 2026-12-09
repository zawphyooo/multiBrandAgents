import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSecretStore } from '../src/secrets.js';
import { startServer } from '../src/server.js';

const KEY = 'sk-live-ABCDEFGHIJKLMNOP-1234';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const doc = '# Result\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: fine.\n\n## Blocking Findings\nNone.';

async function boot(t, { fetchImpl, adapter } = {}) {
  // Point the built-in CLIs at nonexistent binaries so discovery never executes a real provider CLI.
  const saved = {};
  for (const name of ['CLAUDE', 'CODEX', 'AGY']) {
    saved[name] = process.env[`COMMAND_CENTER_${name}_PATH`];
    process.env[`COMMAND_CENTER_${name}_PATH`] = `/nonexistent/${name.toLowerCase()}`;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[`COMMAND_CENTER_${name}_PATH`];
      else process.env[`COMMAND_CENTER_${name}_PATH`] = value;
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-settings-srv-'));
  // Never touch the real macOS Keychain: file-only secret store inside the temp data dir.
  const secretStore = createSecretStore({ dataDir, backend: null });
  const app = await startServer({ dataDir, port: 0, secretStore, fetchImpl, adapter });
  t.after(async () => {
    await app.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });
  const login = await fetch(app.origin + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ ticket: app.launchTicket }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const call = (method, path, body, { origin = app.origin, token = csrf, cookieHeader = cookie } = {}) =>
    fetch(app.origin + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(token ? { 'X-CSRF-Token': token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const get = async path => (await call('GET', path)).json();
  return { app, call, get, dataDir, csrf, cookie };
}

async function waitRun(get, id, states) {
  for (let i = 0; i < 200; i++) {
    const run = await get('/api/runs/' + id);
    if (states.includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail('run did not reach ' + states);
}

test('every new settings route enforces auth, Origin and CSRF', async t => {
  const { call } = await boot(t);
  const routes = [
    ['PUT', '/api/settings', {}],
    ['POST', '/api/settings/test-cli', { provider: 'claude' }],
    ['POST', '/api/settings/test-api', { apiProviderId: 'x' }],
    ['POST', '/api/settings/confirm', { kind: 'api', id: 'x', host: 'h' }],
    ['POST', '/api/settings/secrets', { value: KEY }],
    ['DELETE', '/api/settings/secrets/key-abc', undefined],
  ];
  for (const [method, path, body] of routes) {
    assert.equal((await call(method, path, body, { token: null })).status, 403, `${method} ${path} needs CSRF`);
    assert.equal((await call(method, path, body, { token: 'wrong' })).status, 403, `${method} ${path} rejects wrong CSRF`);
    assert.equal((await call(method, path, body, { origin: 'http://evil.example' })).status, 403, `${method} ${path} rejects foreign Origin`);
    assert.equal((await call(method, path, body, { origin: null })).status, 403, `${method} ${path} needs Origin`);
    assert.equal((await call(method, path, body, { cookieHeader: null })).status, 401, `${method} ${path} needs the session cookie`);
  }
  assert.equal((await call('GET', '/api/settings', undefined, { cookieHeader: null })).status, 401);
  assert.equal((await call('GET', '/api/settings')).status, 200);
});

test('secrets: stored without leaking; GET /api/settings and errors never contain the value', async t => {
  const { call, get, dataDir } = await boot(t);
  const stored = await (await call('POST', '/api/settings/secrets', { value: KEY })).json();
  assert.deepEqual(Object.keys(stored).sort(), ['last4', 'ref']);
  assert.equal(stored.last4, KEY.slice(-4));

  const save = await call('PUT', '/api/settings', {
    providers: { claude: { authMode: 'apiKey', apiKeyRef: stored.ref } },
    apiProviders: [{ id: 'oai', name: 'OpenAI', preset: 'openai', apiKey: { ref: stored.ref } }],
  });
  assert.equal(save.status, 200);
  const raw = await (await call('GET', '/api/settings')).text();
  assert.ok(!raw.includes(KEY), 'GET /api/settings must not contain the secret');
  const settings = JSON.parse(raw);
  assert.deepEqual(settings.secrets.map(s => ({ ref: s.ref, last4: s.last4 })), [{ ref: stored.ref, last4: KEY.slice(-4) }]);
  assert.equal(settings.settings.apiProviders[0].apiKey.last4, KEY.slice(-4));
  assert.equal(settings.secretStore.fallbackInUse, true, 'file fallback is flagged for the UI warning');

  assert.ok(!(await readFile(join(dataDir, 'settings.json'), 'utf8')).includes(KEY), 'settings.json holds no secret');
  assert.equal((await stat(join(dataDir, 'settings.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dataDir, 'secrets.json'))).mode & 0o777, 0o600);

  // Oversized, malformed and control-character values are rejected without echoing them.
  const tooBig = await call('POST', '/api/settings/secrets', { value: 'k'.repeat(9000) });
  assert.equal(tooBig.status, 400);
  assert.match((await tooBig.json()).error, /8 KiB/);
  const unknownRef = await call('POST', '/api/settings/secrets', { ref: 'key-nope', value: KEY });
  assert.equal(unknownRef.status, 400);
  assert.ok(!(await unknownRef.text()).includes(KEY));
  const badJson = await call('POST', '/api/settings/secrets', undefined);
  assert.equal(badJson.status, 400);

  // Deleting a key clears references to it.
  assert.equal((await call('DELETE', `/api/settings/secrets/${stored.ref}`)).status, 200);
  const after = await get('/api/settings');
  assert.deepEqual(after.secrets, []);
  assert.equal(after.settings.apiProviders[0].apiKey, null);
  assert.equal(after.settings.providers.claude.apiKeyRef, null);
});

test('PUT /api/settings rejects unknown keys and bad values with 400', async t => {
  const { call } = await boot(t);
  for (const body of [
    { bogus: 1 },
    { providers: { claude: { timeoutMinutes: 500 } } },
    { apiProviders: [{ id: 'a', name: 'A', preset: 'custom-openai', baseUrl: 'http://example.com/v1' }] },
    { apiProviders: [{ id: 'a', name: 'A', preset: 'openai', baseUrl: 'https://u:p@api.openai.com/v1' }] },
    { customAgents: [{ id: 'c', name: 'C', executable: '/bin/echo', args: ['--m={model}'] }] },
  ]) {
    assert.equal((await call('PUT', '/api/settings', body)).status, 400, JSON.stringify(body));
  }
});

test('API provider: test-connection, host confirmation, then a consensus run over mocked fetch (key only in the header)', async t => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/models')) return json({ data: [{ id: 'model-a' }, { id: 'model-b' }] });
    return json({ model: 'model-a', choices: [{ message: { content: doc }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } });
  };
  const { call, get, dataDir } = await boot(t, { fetchImpl });
  const { ref } = await (await call('POST', '/api/settings/secrets', { value: KEY })).json();
  await call('PUT', '/api/settings', {
    apiProviders: [{ id: 'gw', name: 'My Gateway', preset: 'custom-openai', baseUrl: 'https://gw.example.com/v1', apiKey: { ref }, defaultModel: 'model-a' }],
  });

  // Testing before the host is confirmed sends nothing anywhere.
  const early = await (await call('POST', '/api/settings/test-api', { apiProviderId: 'gw' })).json();
  assert.equal(early.ok, false);
  assert.equal(early.needsConfirmation, true);
  assert.equal(early.host, 'gw.example.com');
  assert.equal(requests.length, 0, 'the key is not sent to an unconfirmed host');
  const listed = (await get('/api/providers')).find(p => p.provider === 'api:gw');
  assert.equal(listed.unverified, true, 'custom presets carry the Unverified badge');
  assert.equal(listed.confirmed, false);

  const runBody = {
    mode: 'consensus', prompt: 'Plan a thing', maxRounds: 1,
    author: { provider: 'api:gw', model: 'model-b' }, reviewers: [{ provider: 'api:gw' }],
  };
  const refused = await call('POST', '/api/runs', runBody);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /gw\.example\.com/);
  const callsBefore = requests.length;

  // Confirming a different host than the saved one is refused.
  assert.equal((await call('POST', '/api/settings/confirm', { kind: 'api', id: 'gw', host: 'other.example.com' })).status, 400);
  assert.equal((await call('POST', '/api/settings/confirm', { kind: 'api', id: 'gw', host: 'gw.example.com' })).status, 200);
  assert.equal((await get('/api/providers')).find(p => p.provider === 'api:gw').confirmed, true);
  const tested = await (await call('POST', '/api/settings/test-api', { apiProviderId: 'gw' })).json();
  assert.deepEqual(tested, { ok: true, models: ['model-a', 'model-b'] });
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual((await get('/api/settings')).settings.apiProviders[0].models, ['model-a', 'model-b']);
  assert.deepEqual((await get('/api/providers')).find(p => p.provider === 'api:gw').models.map(m => m.id), ['model-a', 'model-b']);

  const created = await call('POST', '/api/runs', runBody);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const run = await waitRun(get, id, ['completed', 'failed', 'unsettled']);
  assert.equal(run.state, 'completed', JSON.stringify(run.consensus?.initialDraft));
  assert.equal(run.consensus.outcome, 'settled');
  assert.equal(run.providerLabels['api:gw'], 'My Gateway');
  assert.match(run.consensus.report, /My Gateway/);
  const chat = requests.slice(callsBefore).filter(r => r.url.endsWith('/chat/completions'));
  assert.ok(chat.length >= 2);
  const body = JSON.parse(chat[0].init.body);
  assert.equal(body.model, 'model-b');
  assert.ok(chat.every(r => r.init.headers.Authorization === `Bearer ${KEY}`));

  // The key is nowhere in the run record, the report or the data dir except the 0600 secrets file.
  assert.ok(!JSON.stringify(run).includes(KEY));
  assert.ok(!(await readFile(join(dataDir, 'settings.json'), 'utf8')).includes(KEY));

  // Changing the host revokes the confirmation.
  await call('PUT', '/api/settings', {
    apiProviders: [{ id: 'gw', name: 'My Gateway', preset: 'custom-openai', baseUrl: 'https://elsewhere.example.com/v1', apiKey: { ref } }],
  });
  assert.equal((await call('POST', '/api/runs', runBody)).status, 400);
});

test('API provider in live-repo mode gets scratch-style prompts plus the pinned reference files', async t => {
  const prompts = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/models')) return json({ data: [] });
    prompts.push(JSON.parse(init.body).messages[0].content);
    return json({ choices: [{ message: { content: doc }, finish_reason: 'stop' }] });
  };
  const { call, get } = await boot(t, { fetchImpl });
  const project = await realpath(await mkdtemp(join(tmpdir(), 'mba-proj-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(join(project, 'NOTES.md'), '# Notes\n\nPINNED-REFERENCE-MARKER');
  const { ref } = await (await call('POST', '/api/settings/secrets', { value: KEY })).json();
  await call('PUT', '/api/settings', {
    apiProviders: [{ id: 'local', name: 'Ollama', preset: 'custom-openai', baseUrl: 'http://localhost:11434/v1', apiKey: { ref }, defaultModel: 'llama3', confirmedHost: 'ignored' }],
  });
  await call('POST', '/api/settings/confirm', { kind: 'api', id: 'local', host: 'localhost:11434' });
  const created = await call('POST', '/api/runs', {
    mode: 'consensus', prompt: 'Plan a thing', maxRounds: 1,
    project: { root: project, accessMode: 'live-readonly', files: ['NOTES.md'] },
    author: { provider: 'api:local' }, reviewers: [{ provider: 'api:local' }],
  });
  assert.equal(created.status, 201);
  const run = await waitRun(get, (await created.json()).id, ['completed', 'failed']);
  assert.equal(run.state, 'completed');
  assert.ok(prompts.length >= 2);
  for (const prompt of prompts) {
    assert.ok(!prompt.includes('READ-ONLY mode'), 'no repo-access guidance for API providers');
    assert.match(prompt, /Use only the enclosed material/);
    assert.match(prompt, /PINNED-REFERENCE-MARKER/);
  }
});

test('custom CLI agent: refused until confirmed via the server, then runs with the registry adapter', async t => {
  const fixture = join(import.meta.dirname, 'fixtures', 'echo-agent.mjs');
  const { call, get } = await boot(t);
  await call('PUT', '/api/settings', {
    customAgents: [{ id: 'echo', name: 'Echo Agent', executable: process.execPath, versionArgs: [fixture, '--version'], args: [fixture, '--model', '{model}'], input: 'stdin-text', output: 'stdout-text' }],
  });
  const settings = await get('/api/settings');
  const derived = settings.derived.customAgents.echo;
  assert.deepEqual(derived.command, [process.execPath, fixture, '--model', '{model}']);
  assert.equal(derived.confirmed, false);
  const listed = (await get('/api/providers')).find(p => p.provider === 'custom:echo');
  assert.equal(listed.unverified, true);
  assert.equal(listed.usesModel, true);

  const body = { mode: 'workflow', prompt: 'Plan', steps: [{ provider: 'custom:echo' }, { provider: 'manual' }, { provider: 'manual' }] };
  assert.equal((await call('POST', '/api/runs', body)).status, 400);
  assert.equal((await call('POST', '/api/settings/confirm', { kind: 'custom', id: 'echo', hash: 'deadbeef' })).status, 400);
  assert.equal((await call('POST', '/api/settings/confirm', { kind: 'custom', id: 'echo', hash: derived.commandHash })).status, 200);
  const created = await call('POST', '/api/runs', body);
  assert.equal(created.status, 201);
  const run = await waitRun(get, (await created.json()).id, ['waiting', 'failed', 'completed']);
  assert.equal(run.steps[0].state, 'completed', run.steps[0].message);
  assert.match(run.steps[0].artifact.text, /# Echo document/);
  assert.equal(run.providerLabels['custom:echo'], 'Echo Agent');
});

test('test-cli probes a custom agent version and rejects unknown targets', async t => {
  const fixture = join(import.meta.dirname, 'fixtures', 'echo-agent.mjs');
  const { call } = await boot(t);
  await call('PUT', '/api/settings', {
    customAgents: [{ id: 'v', name: 'V', executable: process.execPath, versionArgs: ['-e', 'console.log("agent 9.9.9")'], args: [fixture] }],
  });
  const marker = join(await mkdtemp(join(tmpdir(), 'mba-testcli-')), 'ran');
  await call('PUT', '/api/settings', {
    customAgents: [{ id: 'v', name: 'V', executable: process.execPath, versionArgs: ['-e', `require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); console.log("agent 9.9.9")`], args: [fixture] }],
  });
  // An unconfirmed command is not executed by the test button.
  const early = await (await call('POST', '/api/settings/test-cli', { customId: 'v' })).json();
  assert.equal(early.status, 'needs-confirmation');
  assert.equal(early.needsConfirmation, true);
  assert.equal(existsSync(marker), false, 'the unconfirmed binary did not run');
  const { derived } = await (await call('GET', '/api/settings')).json();
  assert.equal((await call('POST', '/api/settings/confirm', { kind: 'custom', id: 'v', hash: derived.customAgents.v.commandHash })).status, 200);
  const ok = await (await call('POST', '/api/settings/test-cli', { customId: 'v' })).json();
  assert.equal(ok.status, 'ready');
  assert.equal(existsSync(marker), true);
  assert.equal(ok.version, 'agent 9.9.9');
  assert.equal((await call('POST', '/api/settings/test-cli', { customId: 'nope' })).status, 400);
  assert.equal((await call('POST', '/api/settings/test-cli', { provider: 'gemini' })).status, 400);
  const builtin = await (await call('POST', '/api/settings/test-cli', { provider: 'agy' })).json();
  assert.equal(builtin.status, 'setup-required');
  assert.match(builtin.message, /unavailable/);
  await call('PUT', '/api/settings', { providers: { agy: { cliPath: '/nonexistent/from-settings' } } });
  assert.equal((await (await call('POST', '/api/settings/test-cli', { provider: 'agy' })).json()).status, 'setup-required');
});

test('disabled built-ins disappear from /api/providers and cannot start runs; defaults come back via settings', async t => {
  const { call, get } = await boot(t, { adapter: async () => ({ state: 'completed', text: doc }) });
  await call('PUT', '/api/settings', { providers: { codex: { enabled: false } }, defaults: { maxRounds: 2, reviewerCount: 1, clarifyDefault: false } });
  const ids = (await get('/api/providers')).map(p => p.provider);
  assert.ok(!ids.includes('codex'));
  assert.ok(ids.includes('claude') && ids.includes('manual'));
  const refused = await call('POST', '/api/runs', { mode: 'workflow', prompt: 'x', steps: [{ provider: 'codex' }, { provider: 'manual' }, { provider: 'manual' }] });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /disabled/);
  assert.deepEqual((await get('/api/settings')).settings.defaults, { maxRounds: 2, reviewerCount: 1, clarifyDefault: false, toolRestrictions: true, uiLanguage: 'en', translationProvider: '', translationModel: '' });
});

test('limits: saved through settings, exposed with bounds, invalid values rejected, applied to new runs', async t => {
  const { call, get, dataDir } = await boot(t, { adapter: async () => ({ state: 'completed', text: doc }) });
  const payload = await get('/api/settings');
  assert.equal(payload.settings.limits.maxRoundsCeiling, 6);
  assert.deepEqual(payload.limitBounds.maxModelCalls, { min: 0, max: 500, default: 0, label: 'Model call budget' });

  const bad = await call('PUT', '/api/settings', { ...payload.settings, limits: { ...payload.settings.limits, maxReviewers: 9 } });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /limits\.maxReviewers must be a whole number from 1 to 8/);

  const next = { ...payload.settings, limits: { ...payload.settings.limits, referenceFilesMax: 1, maxRoundsCeiling: 2 }, defaults: { ...payload.settings.defaults, maxRounds: 2 } };
  const saved = await call('PUT', '/api/settings', next);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).settings.limits.referenceFilesMax, 1);

  await writeFile(join(dataDir, 'a.md'), '# a');
  await writeFile(join(dataDir, 'b.md'), '# b');
  const tooMany = await call('POST', '/api/runs', {
    mode: 'consensus', prompt: 'x', author: { provider: 'manual' }, reviewers: [{ provider: 'manual' }],
    project: { root: dataDir, files: ['a.md', 'b.md'] },
  });
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error, /Select up to 1 reference files \(Settings → Limits\)/);

  const tooManyRounds = await call('POST', '/api/runs', {
    mode: 'consensus', prompt: 'x', author: { provider: 'manual' }, reviewers: [{ provider: 'manual' }], maxRounds: 3,
  });
  assert.equal(tooManyRounds.status, 400);
  assert.match((await tooManyRounds.json()).error, /between 1 and 2 \(Settings → Limits\)/);
});

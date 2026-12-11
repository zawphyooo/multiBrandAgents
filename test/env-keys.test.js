// API keys from an environment variable (owner request 2026-12-09): validation, preset defaults, missing variable,
// the value is never persisted or shown, Windows case-insensitive lookup (injected), and a request to a local fake.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentRegistry } from '../src/agents.js';
import { envKeyStatus, envNamePattern, normalizeEnvName, readEnvKey } from '../src/env-keys.js';
import { buildPrerequisites } from '../src/prerequisites.js';
import { createSecretStore } from '../src/secrets.js';
import { startServer } from '../src/server.js';
import { createSettingsStore, defaultSettings, validateSettings } from '../src/settings.js';

const secretValue = 'sk-env-only-value-0123456789abcdef';

test('variable names: pattern, defaults by preset and built-in, invalid names refused', () => {
  assert.ok(envNamePattern.test('ANTHROPIC_API_KEY') && envNamePattern.test('_k1'));
  for (const bad of ['1KEY', 'MY-KEY', 'A B', 'x'.repeat(65), 'K=V', '$HOME']) assert.throws(() => normalizeEnvName(bad), /environment variable name/, bad);
  assert.equal(normalizeEnvName('', 'OPENAI_API_KEY'), 'OPENAI_API_KEY');

  const next = defaultSettings();
  next.providers.claude = { ...next.providers.claude, authMode: 'apiKey', apiKeySource: 'env', apiKeyEnv: '' };
  next.providers.codex = { ...next.providers.codex, authMode: 'apiKey', apiKeySource: 'env', apiKeyEnv: 'MY_OPENAI' };
  next.apiProviders = [
    { id: 'anthropic-1', name: 'Anthropic', preset: 'anthropic', apiKeySource: 'env' },
    { id: 'gemini-1', name: 'Gemini', preset: 'gemini', apiKeySource: 'env', apiKeyEnv: ' ' },
    { id: 'openai-1', name: 'OpenAI', preset: 'openai' },
  ];
  const valid = validateSettings(next);
  assert.equal(valid.providers.claude.apiKeyEnv, 'ANTHROPIC_API_KEY', 'zero typing: the built-in default');
  assert.equal(valid.providers.codex.apiKeyEnv, 'MY_OPENAI');
  assert.equal(valid.apiProviders[0].apiKeyEnv, 'ANTHROPIC_API_KEY', 'zero typing: the Anthropic preset default');
  assert.equal(valid.apiProviders[1].apiKeyEnv, 'GEMINI_API_KEY');
  assert.equal(valid.apiProviders[2].apiKeySource, 'stored');
  assert.equal(valid.providers.agy.apiKeySource, 'stored');

  const bad = defaultSettings();
  bad.apiProviders = [{ id: 'a', name: 'A', preset: 'anthropic', apiKeySource: 'env', apiKeyEnv: 'BAD-NAME' }];
  assert.throws(() => validateSettings(bad), /apiKeyEnv must be an environment variable name/);
  bad.apiProviders = [{ id: 'a', name: 'A', preset: 'anthropic', apiKeySource: 'shell' }];
  assert.throws(() => validateSettings(bad), /apiKeySource must be "stored" or "env"/);
});

test('lookup is exact on POSIX and case-insensitive on Windows (injected platform)', () => {
  const env = { anthropic_api_key: 'value-lower', EMPTY_KEY: '   ' };
  assert.equal(readEnvKey('ANTHROPIC_API_KEY', { env, platform: 'darwin' }), null);
  assert.equal(readEnvKey('ANTHROPIC_API_KEY', { env, platform: 'win32' }), 'value-lower');
  assert.equal(readEnvKey('EMPTY_KEY', { env, platform: 'win32' }), null, 'blank counts as not set');
  assert.equal(readEnvKey('BAD-NAME', { env: { 'BAD-NAME': 'x' } }), null);
  assert.deepEqual(envKeyStatus('ANTHROPIC_API_KEY', { env, platform: 'win32' }), { name: 'ANTHROPIC_API_KEY', set: true });
});

async function registryWith(t, mutate, env, platform = 'darwin') {
  const dir = await mkdtemp(join(tmpdir(), 'mba-envkey-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  const next = defaultSettings();
  mutate(next);
  await store.save(next);
  const calls = [];
  const instance = createAgentRegistry({
    settings: store, env, platform,
    secrets: { get: async () => 'stored-should-not-be-used' },
    discoverImpl: async provider => ({ provider, status: 'ready', models: [] }),
    builtinRunner: async (provider, options) => { calls.push({ provider, options }); return { state: 'completed', text: '# ok' }; },
    apiRunner: async (config, options) => { calls.push({ api: config.id, apiKey: options.apiKey }); return { state: 'completed', text: '# ok' }; },
  });
  return { instance, calls, dir };
}

test('built-in CLI and API provider read the key from the environment at call time; a missing variable fails clearly', async t => {
  const env = { ANTHROPIC_API_KEY: secretValue };
  const { instance, calls } = await registryWith(t, s => {
    s.providers.claude = { ...s.providers.claude, authMode: 'apiKey', apiKeySource: 'env' };
    s.providers.codex = { ...s.providers.codex, authMode: 'apiKey', apiKeySource: 'env' };
    s.apiProviders = [{ id: 'anthropic-1', name: 'Anthropic', preset: 'anthropic', apiKeySource: 'env', confirmedHost: null }];
  }, env);
  const signal = new AbortController().signal;
  await instance.adapter('claude', { prompt: 'p', signal });
  assert.deepEqual(calls[0].options.extraEnv, { ANTHROPIC_API_KEY: secretValue });
  const codex = await instance.adapter('codex', { prompt: 'p', signal });
  assert.equal(codex.state, 'failed');
  assert.equal(codex.code, 'api-key-env-missing');
  assert.match(codex.message, /OPENAI_API_KEY .*not set for the MBA server process/);
  assert.equal(calls.length, 1, 'no CLI started without its key');
  // The value is read when the call happens, not when settings load.
  env.OPENAI_API_KEY = 'later-value-123456';
  await instance.adapter('codex', { prompt: 'p', signal });
  assert.equal(calls[1].options.extraEnv.OPENAI_API_KEY, 'later-value-123456');

  const rows = await instance.list();
  assert.equal(rows.find(r => r.provider === 'claude').status, 'ready');
  const apiRow = rows.find(r => r.provider === 'api:anthropic-1');
  assert.equal(apiRow.status, 'ready');
  assert.ok(!JSON.stringify(rows).includes(secretValue), 'provider rows never carry the value');
  delete env.ANTHROPIC_API_KEY;
  const missingRow = (await instance.list()).find(r => r.provider === 'api:anthropic-1');
  assert.equal(missingRow.status, 'setup-required');
  assert.match(missingRow.message, /ANTHROPIC_API_KEY/);
});

test('Windows: a lower-case variable satisfies the key (case-insensitive environment)', async t => {
  const { instance, calls } = await registryWith(t, s => {
    s.providers.claude = { ...s.providers.claude, authMode: 'apiKey', apiKeySource: 'env' };
  }, { Anthropic_Api_Key: secretValue }, 'win32');
  const out = await instance.adapter('claude', { prompt: 'p', signal: new AbortController().signal });
  assert.equal(out.state, 'completed');
  assert.equal(calls[0].options.extraEnv.ANTHROPIC_API_KEY, secretValue);
});

test('server: the value is never persisted or shown; Settings and prerequisites show "set" only; test-api reaches a local fake with the key', async t => {
  const seen = [];
  const fake = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers['x-api-key'] ?? req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-envkey-'));
  const store = createSettingsStore({ dataDir });
  await store.load();
  const next = defaultSettings();
  next.apiProviders = [{
    id: 'anthropic-1', name: 'Anthropic (local fake)', preset: 'custom-anthropic', format: 'anthropic',
    baseUrl: `http://127.0.0.1:${fake.address().port}`, apiKeySource: 'env',
  }];
  await store.save(next);
  const env = { ...process.env, ANTHROPIC_API_KEY: secretValue };
  const app = await startServer({ dataDir, port: 0, env, secretStore: createSecretStore({ dataDir, backend: null }) });
  t.after(async () => { await app.shutdown(); fake.close(); await rm(dataDir, { recursive: true, force: true }); });
  const login = await fetch(app.origin + '/api/login', {
    method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: app.launchTicket }),
  });
  const { csrf } = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = (method, path, body) => fetch(app.origin + path, {
    method, headers: { Cookie: cookie, Origin: app.origin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const settingsText = await (await call('GET', '/api/settings')).text();
  const settings = JSON.parse(settingsText);
  assert.equal(settings.envKeys.ANTHROPIC_API_KEY, true);
  assert.equal(settings.settings.apiProviders[0].apiKeyEnv, 'ANTHROPIC_API_KEY');
  assert.equal(settings.envDefaults.presets.anthropic, 'ANTHROPIC_API_KEY');
  const unconfirmed = await (await call('POST', '/api/settings/test-api', { apiProviderId: 'anthropic-1' })).json();
  assert.equal(unconfirmed.needsConfirmation, true);
  assert.equal(seen.length, 0, 'nothing is sent before the host is confirmed');
  const host = settings.derived.apiProviders['anthropic-1'].host;
  assert.equal((await call('POST', '/api/settings/confirm', { kind: 'api', id: 'anthropic-1', host })).status, 200);
  const tested = await (await call('POST', '/api/settings/test-api', { apiProviderId: 'anthropic-1' })).json();
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal(seen.at(-1).auth, secretValue, 'the key went only to the configured (local fake) endpoint');
  const prereqText = await (await call('GET', '/api/prerequisites')).text();
  const prereq = JSON.parse(prereqText);
  assert.equal(prereq.apiProviders[0].keySet, true);
  assert.equal(prereq.apiProviders[0].envName, 'ANTHROPIC_API_KEY');
  for (const text of [settingsText, prereqText, await (await call('GET', '/api/providers')).text()]) assert.ok(!text.includes(secretValue));
  for (const file of await readdir(dataDir, { recursive: true })) {
    const content = await readFile(join(dataDir, file)).catch(() => Buffer.alloc(0));
    assert.ok(!content.includes(secretValue), `${file} does not contain the value`);
  }
});

test('prerequisites: per provider install / sign-in / what to do, system rows and denials (injected probes, no spawn)', async () => {
  const settings = defaultSettings();
  settings.providers.codex = { ...settings.providers.codex, authMode: 'apiKey', apiKeySource: 'env', apiKeyEnv: 'OPENAI_API_KEY' };
  const probe = async provider => (provider === 'claude'
    ? { provider, path: 'C:\\Users\\u\\.local\\bin\\claude.exe', version: '2.1.310', status: 'ready' }
    : provider === 'agy' ? { provider, status: 'unverified-platform', path: 'C:\\agy.exe' } : { provider, status: 'setup-required' });
  const info = await buildPrerequisites({
    settings, platform: 'win32', env: {}, probe, nodeVersion: '24.14.1', gitPath: 'C:\\Git\\cmd\\git.exe', csc: null,
    exec: async () => ({ stdout: 'git version 2.52.0.windows.1' }),
    signIn: async provider => (provider === 'claude' ? { signedIn: false, method: 'none' } : { signedIn: 'unknown' }),
  });
  const claude = info.providers.find(p => p.provider === 'claude');
  assert.equal(claude.installed, true);
  assert.equal(claude.auth.signedIn, false);
  assert.equal(claude.capability.allowed, true);
  assert.match(claude.install.command, /install\.ps1/);
  assert.equal(claude.signInHelp.command, 'claude auth login');
  const codex = info.providers.find(p => p.provider === 'codex');
  assert.equal(codex.installed, false);
  assert.deepEqual(codex.auth, { method: 'env', envName: 'OPENAI_API_KEY', signedIn: false });
  assert.equal(codex.capability.allowed, true, 'codex passed the Windows containment gate');
  assert.match(info.providers.find(p => p.provider === 'agy').install.command, /antigravity\.google\/cli\/install\.ps1/);
  const agy = info.providers.find(p => p.provider === 'agy');
  assert.equal(agy.auth.signedIn, 'unknown', 'a gated CLI is never spawned for a sign-in check');
  assert.equal(agy.signInHelp.kind, 'cli', 'on Windows the agy CLI keeps its own sign-in');
  assert.match(agy.signInHelp.command, /agy\\bin\\agy.exe/);
  assert.deepEqual(info.system.map(s => [s.id, s.ok]), [['node', true], ['git', true], ['csc', false]]);
  assert.ok(info.denials.some(d => d.id === 'live-repo-read' && d.reason));
  const mac = await buildPrerequisites({ settings: defaultSettings(), platform: 'darwin', env: {}, probe, nodeVersion: '22.1.0', gitPath: null, exec: async () => ({ stdout: '' }), signIn: async () => ({ signedIn: true }) });
  assert.equal(mac.system.find(s => s.id === 'node').ok, false, 'Node 22 is below the minimum');
  assert.equal(mac.system.find(s => s.id === 'git').ok, false);
  assert.equal(mac.system.some(s => s.id === 'csc'), false);
  assert.deepEqual(mac.denials, []);
});

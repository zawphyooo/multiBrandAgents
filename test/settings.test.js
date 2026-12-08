import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  API_PRESETS,
  commandHash,
  createSettingsStore,
  defaultSettings,
  validateBaseUrl,
  validateSettings,
} from '../src/settings.js';

const secrets = [{ ref: 'key-abc', last4: 'wxyz', createdAt: '2026-01-01T00:00:00.000Z' }];
const custom = (extra = {}) => ({
  id: 'mine', name: 'Mine', executable: '/bin/echo', versionArgs: ['--version'], args: ['--model', '{model}'],
  input: 'stdin-text', output: 'stdout-text', ...extra,
});
const api = (extra = {}) => ({
  id: 'oai', name: 'OpenAI', preset: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: { ref: 'key-abc' }, ...extra,
});

test('defaults validate and unknown keys are rejected at every level', () => {
  const normalized = validateSettings(defaultSettings());
  assert.equal(normalized.providers.claude.timeoutMinutes, 15);
  assert.equal(normalized.providers.claude.authMode, 'login');
  assert.throws(() => validateSettings({ ...defaultSettings(), extra: 1 }), /Unknown setting "extra"/);
  assert.throws(() => validateSettings({ providers: { claude: { enabled: true, nope: 1 } } }), /Unknown setting "nope"/);
  assert.throws(() => validateSettings({ providers: { gemini: {} } }), /Unknown setting "gemini"/);
  assert.throws(() => validateSettings({ customAgents: [custom({ extra: 1 })] }), /Unknown setting "extra"/);
  assert.throws(() => validateSettings({ apiProviders: [api({ extra: 1 })] }, { secrets }), /Unknown setting "extra"/);
  assert.throws(() => validateSettings({ defaults: { maxRounds: 3, other: 1 } }), /Unknown setting "other"/);
});

test('built-in provider rules: bounds, absolute cliPath, apiKey refs, agy is login only', () => {
  const claude = patch => validateSettings({ providers: { claude: patch } }, { secrets }).providers.claude;
  assert.throws(() => claude({ timeoutMinutes: 0 }), /timeoutMinutes/);
  assert.throws(() => claude({ timeoutMinutes: 61 }), /timeoutMinutes/);
  assert.throws(() => claude({ cliPath: 'relative/claude' }), /absolute/);
  assert.throws(() => claude({ defaultEffort: 'turbo' }), /effort/);
  assert.throws(() => claude({ defaultModel: '--evil' }), /model/);
  assert.throws(() => claude({ authMode: 'apiKey', apiKeyRef: 'key-missing' }), /unknown stored secret/);
  assert.equal(claude({ authMode: 'apiKey', apiKeyRef: 'key-abc', baseUrl: 'https://gw.example.com' }).baseUrl, 'https://gw.example.com');
  assert.throws(() => validateSettings({ providers: { agy: { authMode: 'apiKey', apiKeyRef: 'key-abc' } } }, { secrets }), /login mode only/);
  assert.throws(() => claude({ baseUrl: 'http://gw.example.com' }), /https/);
});

test('global defaults are bounded', () => {
  assert.throws(() => validateSettings({ defaults: { maxRounds: 7 } }), /maxRounds/);
  assert.throws(() => validateSettings({ defaults: { reviewerCount: 5 } }), /reviewerCount/);
  assert.throws(() => validateSettings({ defaults: { clarifyDefault: 'yes' } }), /clarifyDefault/);
});

test('custom agent validation: placeholders must be whole elements, jsonl needs a safe dot path', () => {
  assert.throws(() => validateSettings({ customAgents: [custom({ args: ['--model={model}'] })] }), /whole argument/);
  assert.throws(() => validateSettings({ customAgents: [custom({ args: ['{prompt}'] })] }), /unknown placeholder/);
  assert.throws(() => validateSettings({ customAgents: [custom({ executable: 'agent' })] }), /absolute/);
  assert.throws(() => validateSettings({ customAgents: [custom({ output: 'jsonl' })] }), /dot path/);
  assert.throws(() => validateSettings({ customAgents: [custom({ output: 'jsonl', finalField: 'a.__proto__' })] }), /not allowed/);
  assert.throws(() => validateSettings({ customAgents: [custom({ finalField: 'result.response' })] }), /jsonl output/);
  assert.throws(() => validateSettings({ customAgents: [custom(), custom()] }), /Duplicate id/);
  assert.throws(() => validateSettings({ customAgents: [custom({ args: new Array(33).fill('x') })] }), /at most 32/);
  const ok = validateSettings({ customAgents: [custom({ output: 'jsonl', finalField: 'result.response' })] });
  assert.equal(ok.customAgents[0].confirmedCommandHash, null);
});

test('confirmedCommandHash / confirmedHost are server-owned: client values are ignored', () => {
  const first = validateSettings({ customAgents: [custom()], apiProviders: [api()] }, { secrets });
  const agent = first.customAgents[0];
  const stored = { ...first, customAgents: [{ ...agent, confirmedCommandHash: commandHash(agent) }],
    apiProviders: [{ ...first.apiProviders[0], confirmedHost: 'api.openai.com' }] };
  const forged = validateSettings({
    customAgents: [custom({ confirmedCommandHash: 'f'.repeat(64) })],
    apiProviders: [api({ confirmedHost: 'evil.example.com' })],
  }, { secrets, existing: stored });
  assert.equal(forged.customAgents[0].confirmedCommandHash, commandHash(agent));
  assert.equal(forged.apiProviders[0].confirmedHost, 'api.openai.com');
  // A changed command keeps the old hash, which no longer matches, so confirmation is effectively revoked.
  const changed = validateSettings({ customAgents: [custom({ args: ['--other'] })] }, { secrets, existing: stored });
  assert.notEqual(changed.customAgents[0].confirmedCommandHash, commandHash(changed.customAgents[0]));
  // Replacing an agent with a new id has no confirmation at all.
  assert.equal(validateSettings({ customAgents: [custom({ id: 'fresh' })] }, { existing: stored }).customAgents[0].confirmedCommandHash, null);
});

test('base URL validation: https only (http for loopback), no credentials, no query', () => {
  assert.equal(validateBaseUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
  assert.equal(validateBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(validateBaseUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1');
  assert.equal(validateBaseUrl('http://[::1]:8080/v1'), 'http://[::1]:8080/v1');
  assert.throws(() => validateBaseUrl('http://api.example.com/v1'), /https/);
  assert.throws(() => validateBaseUrl('http://localhost.evil.com/v1'), /https/);
  assert.throws(() => validateBaseUrl('https://user:pw@api.example.com'), /credentials/);
  assert.throws(() => validateBaseUrl('https://api.example.com/v1?key=1'), /query/);
  assert.throws(() => validateBaseUrl('ftp://api.example.com'), /https/);
  assert.throws(() => validateBaseUrl('not a url'), /valid URL/);
  assert.throws(() => validateBaseUrl(''), /required/);
});

test('API provider validation: presets, custom presets need a base URL, key refs must exist', () => {
  assert.deepEqual(Object.keys(API_PRESETS), [
    'anthropic', 'openai', 'gemini', 'openrouter', 'deepseek', 'mistral', 'xai', 'custom-openai', 'custom-anthropic',
  ]);
  const preset = validateSettings({ apiProviders: [{ id: 'a', name: 'A', preset: 'anthropic' }] }).apiProviders[0];
  assert.equal(preset.baseUrl, 'https://api.anthropic.com');
  assert.equal(preset.format, 'anthropic');
  assert.equal(preset.maxOutputTokens, 8192);
  assert.throws(() => validateSettings({ apiProviders: [{ id: 'c', name: 'C', preset: 'custom-openai' }] }), /Base URL is required/);
  assert.throws(() => validateSettings({ apiProviders: [api({ preset: 'nope' })] }, { secrets }), /preset/);
  assert.throws(() => validateSettings({ apiProviders: [api({ format: 'anthropic' })] }, { secrets }), /does not match/);
  assert.throws(() => validateSettings({ apiProviders: [api({ apiKey: { ref: 'key-missing' } })] }, { secrets }), /unknown stored secret/);
  assert.throws(() => validateSettings({ apiProviders: [api({ maxOutputTokens: 10 })] }, { secrets }), /maxOutputTokens/);
  assert.throws(() => validateSettings({ apiProviders: [api({ defaultModel: 'bad model!' })] }, { secrets }), /model/);
  assert.equal(validateSettings({ apiProviders: [api()] }, { secrets }).apiProviders[0].apiKey.last4, 'wxyz');
});

test('settings.json is written atomically with mode 0600 and round-trips', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  const next = defaultSettings();
  next.providers.codex.timeoutMinutes = 42;
  await store.save(next);
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
  const reloaded = createSettingsStore({ dataDir: dir });
  await reloaded.load();
  assert.equal(reloaded.get().providers.codex.timeoutMinutes, 42);
  // A rejected save leaves the previous file untouched.
  await assert.rejects(store.save({ providers: { codex: { timeoutMinutes: 999 } } }), /timeoutMinutes/);
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).providers.codex.timeoutMinutes, 42);
});

test('a corrupt settings.json is moved aside and defaults are used', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-settings-bad-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'settings.json'), '{"providers": {"claude": {"enabled": "maybe"}}}');
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  assert.match(store.warning(), /moved to settings\.json\.bad/);
  assert.equal(store.get().providers.claude.enabled, true);
  assert.ok((await readdir(dir)).includes('settings.json.bad'));
});

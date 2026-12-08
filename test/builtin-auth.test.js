import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentRegistry } from '../src/agents.js';
import { invocation, runProvider } from '../src/providers.js';
import { createSettingsStore, defaultSettings } from '../src/settings.js';

async function registry(t, mutate) {
  const dir = await mkdtemp(join(tmpdir(), 'mba-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  await store.mutate(draft => { draft.secrets.push({ ref: 'key-1', last4: 'abcd', createdAt: 'x' }); });
  const next = defaultSettings();
  mutate(next);
  await store.save(next);
  const calls = [];
  const instance = createAgentRegistry({
    settings: store,
    secrets: { get: async ref => (ref === 'key-1' ? 'sk-the-key' : null) },
    builtinRunner: async (provider, options) => { calls.push({ provider, options }); return { state: 'completed', text: '# ok' }; },
  });
  return { instance, calls };
}

test('apiKey auth mode passes the secret only as the vendor env var for that child; login mode passes nothing', async t => {
  const { instance, calls } = await registry(t, s => {
    s.providers.claude = { ...s.providers.claude, authMode: 'apiKey', apiKeyRef: 'key-1', baseUrl: 'https://gw.example.com', defaultModel: 'm-default', timeoutMinutes: 7, cliPath: '/opt/claude' };
    s.providers.codex = { ...s.providers.codex, authMode: 'apiKey', apiKeyRef: 'key-1' };
  });
  const signal = new AbortController().signal;
  await instance.adapter('claude', { prompt: 'p', signal, liveReadOnly: true });
  await instance.adapter('codex', { prompt: 'p', signal });
  await instance.adapter('agy', { prompt: 'p', signal });
  const [claude, codex, agy] = calls.map(call => call.options);
  assert.deepEqual(claude.extraEnv, { ANTHROPIC_API_KEY: 'sk-the-key', ANTHROPIC_BASE_URL: 'https://gw.example.com' });
  assert.deepEqual(codex.extraEnv, { OPENAI_API_KEY: 'sk-the-key' });
  assert.equal(agy.extraEnv, undefined);
  assert.equal(claude.model, 'm-default');
  assert.equal(claude.timeoutMinutes, 7);
  assert.equal(claude.cliPath, '/opt/claude');
  assert.equal(claude.liveReadOnly, true);
  assert.ok(instance.perToken('claude') && instance.perToken('codex') && !instance.perToken('agy'));
  assert.ok(!JSON.stringify(calls.map(c => ({ ...c.options, signal: undefined }))).includes('prompt":"sk-'));

  const missing = await registry(t, s => { s.providers.claude = { ...s.providers.claude, authMode: 'apiKey', apiKeyRef: null }; });
  const result = await missing.instance.adapter('claude', { prompt: 'p', signal });
  assert.equal(result.state, 'failed');
  assert.match(result.message, /No API key/);
  assert.equal(missing.calls.length, 0);
});

test('allowLiveRepo=false demotes a built-in to scratch mode', async t => {
  const { instance, calls } = await registry(t, s => { s.providers.codex = { ...s.providers.codex, allowLiveRepo: false }; });
  await instance.adapter('codex', { prompt: 'p', signal: new AbortController().signal, liveReadOnly: true });
  assert.equal(calls[0].options.liveReadOnly, false);
  assert.equal(instance.liveAllowed('codex'), false);
  assert.equal(instance.liveAllowed('claude'), true);
});

test('agy print-timeout follows the configured timeout', () => {
  const { args } = invocation('agy', 'hi', '/tmp/x', { timeoutMinutes: 9 });
  assert.equal(args[args.indexOf('--print-timeout') + 1], '9m');
  assert.equal(invocation('agy', 'hi', '/tmp/x').args[invocation('agy', 'hi', '/tmp/x').args.indexOf('--print-timeout') + 1], '15m');
});

test('runProvider: settings cliPath beats the env var, and extraEnv reaches only the child (fake CLI, no vendor binary)', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-fakecli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = join(dir, 'claude');
  await writeFile(fake, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.337"; exit 0; fi
cat > /dev/null
printf '{"type":"result","subtype":"success","is_error":false,"result":"# Env report\\\\n\\\\nkey=%s base=%s leak=%s extra text to be long enough"}\\n' "$ANTHROPIC_API_KEY" "$ANTHROPIC_BASE_URL" "$MBA_PARENT_ONLY"
`);
  await chmod(fake, 0o755);
  const previous = { path: process.env.COMMAND_CENTER_CLAUDE_PATH, parent: process.env.MBA_PARENT_ONLY };
  process.env.COMMAND_CENTER_CLAUDE_PATH = '/nonexistent/claude';
  process.env.MBA_PARENT_ONLY = 'parent-secret';
  t.after(() => {
    for (const [name, value] of [['COMMAND_CENTER_CLAUDE_PATH', previous.path], ['MBA_PARENT_ONLY', previous.parent]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const signal = new AbortController().signal;
  const viaEnvOnly = await runProvider('claude', { prompt: 'p', signal });
  assert.equal(viaEnvOnly.state, 'failed', 'env var alone points at a missing file');

  const withKey = await runProvider('claude', {
    prompt: 'p', signal, cliPath: fake, extraEnv: { ANTHROPIC_API_KEY: 'sk-child-only', ANTHROPIC_BASE_URL: 'https://gw.example.com' },
  });
  assert.equal(withKey.state, 'completed', withKey.message);
  assert.match(withKey.text, /key=sk-child-only base=https:\/\/gw\.example\.com leak=\s/);
  assert.ok(!('ANTHROPIC_API_KEY' in process.env), 'the parent environment is never modified');

  const login = await runProvider('claude', { prompt: 'p', signal, cliPath: fake });
  assert.match(login.text, /key= base= leak=\s/, 'login mode keeps the plain env allowlist');

  process.env.COMMAND_CENTER_CLAUDE_PATH = fake;
  assert.equal((await runProvider('claude', { prompt: 'p', signal })).state, 'completed', 'env var still works when cliPath is unset');
});

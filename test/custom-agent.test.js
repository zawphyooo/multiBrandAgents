import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentRegistry } from '../src/agents.js';
import { buildInput, expandArgs, pickField, runCustomAgent } from '../src/custom-agent.js';
import { commandHash, createSettingsStore, defaultSettings } from '../src/settings.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'echo-agent.mjs');
const repoRoot = dirname(dirname(fixture)).replace(/\/test$/, '');
const agent = (extra = {}) => ({
  id: 'echo', name: 'Echo', executable: process.execPath, versionArgs: [fixture, '--version'],
  args: [fixture], input: 'stdin-text', output: 'stdout-text', finalField: '', timeoutMinutes: 1, enabled: true,
  confirmedCommandHash: null, ...extra,
});
const live = () => ({ signal: new AbortController().signal });

test('expandArgs: placeholders fill whole elements; empty values drop the flag pair', () => {
  const template = ['run', '--model', '{model}', '--effort', '{effort}', '--verbose'];
  assert.deepEqual(expandArgs(template, { model: 'm1', effort: 'high' }), ['run', '--model', 'm1', '--effort', 'high', '--verbose']);
  assert.deepEqual(expandArgs(template, { model: 'm1' }), ['run', '--model', 'm1', '--verbose']);
  assert.deepEqual(expandArgs(template, {}), ['run', '--verbose']);
  assert.deepEqual(expandArgs(['{model}', 'x'], {}), ['x']);
  assert.equal(buildInput({ input: 'stdin-json' }, 'a "b"\n'), '{"prompt":"a \\"b\\"\\n"}\n');
  assert.equal(pickField({ result: { response: 'ok' } }, 'result.response'), 'ok');
  assert.equal(pickField({ result: { response: 'ok' } }, 'result.__proto__'), undefined);
  assert.equal(pickField({ result: 5 }, 'result'), undefined);
});

test('stdin-text agent runs in an empty scratch cwd with no secrets in its environment', async () => {
  process.env.MBA_TEST_SECRET = 'must-not-leak';
  try {
    const progress = [];
    const result = await runCustomAgent(agent({ args: [fixture, '--model', '{model}', '--effort', '{effort}'] }), {
      prompt: 'Plan X', model: 'm-1', ...live(), onProgress: p => progress.push(p),
    });
    assert.equal(result.state, 'completed', result.message);
    assert.match(result.text, /prompt: Plan X/);
    assert.match(result.text, /secret-visible: no/);
    assert.match(result.text, /args: \[.*"--model","m-1"\]/, 'empty {effort} drops the flag pair');
    const cwd = result.text.match(/^cwd: (.+)$/m)[1];
    assert.ok(cwd.startsWith(await realpath(tmpdir())) || cwd.startsWith(tmpdir()), 'cwd is a temp scratch dir');
    assert.ok(!cwd.startsWith(repoRoot), 'never the repo');
    assert.ok(progress.length > 0);
    assert.equal(result.telemetry.model, 'm-1');
  } finally {
    delete process.env.MBA_TEST_SECRET;
  }
});

test('live repo is never used even if the runner passes a workspace', async () => {
  const result = await runCustomAgent(agent(), { prompt: 'x', workspaceRoot: repoRoot, liveReadOnly: true, ...live() });
  assert.equal(result.state, 'completed');
  assert.ok(!result.text.match(/^cwd: (.+)$/m)[1].startsWith(repoRoot));
});

test('stdin-json input and jsonl output use the LAST object containing the final field', async () => {
  const result = await runCustomAgent(
    agent({ args: [fixture, '--json', '--jsonl'], input: 'stdin-json', output: 'jsonl', finalField: 'result.response' }),
    { prompt: 'Plan "Y"', ...live() },
  );
  assert.equal(result.state, 'completed', result.message);
  assert.match(result.text, /^# Echo document/);
  assert.match(result.text, /prompt: Plan "Y"/);
  assert.ok(!result.text.includes('intermediate draft'));
});

test('failures: non-zero exit, empty output, non-markdown is held, oversized output, missing executable', async () => {
  const failed = await runCustomAgent(agent({ args: [fixture, '--fail'] }), { prompt: 'x', ...live() });
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /code 3.*boom happened/);

  const noField = await runCustomAgent(agent({ args: [fixture, '--jsonl'], output: 'jsonl', finalField: 'nope.field' }), { prompt: 'x', ...live() });
  assert.equal(noField.state, 'failed');
  assert.match(noField.message, /empty/);

  const plain = await runCustomAgent(agent({ args: [fixture, '--plain'] }), { prompt: 'x', ...live() });
  assert.equal(plain.state, 'held');
  assert.equal((await runCustomAgent(agent({ args: [fixture, '--plain'] }), { prompt: 'x', requireMarkdownHeading: false, ...live() })).state, 'completed');

  const flood = await runCustomAgent(agent({ args: [fixture, '--flood'] }), { prompt: 'x', ...live() });
  assert.equal(flood.state, 'failed');
  assert.match(flood.message, /size limit/);

  const missing = await runCustomAgent(agent({ executable: '/nonexistent/agent' }), { prompt: 'x', ...live() });
  assert.match(missing.message, /unavailable/);
});

test('stop cancels the process group and timeouts fail', async () => {
  const controller = new AbortController();
  let pid;
  const pending = runCustomAgent(agent({ args: [fixture, '--hang'] }), {
    prompt: 'x', signal: controller.signal, onStart: info => { pid = info.pid; setTimeout(() => controller.abort(), 150); },
  });
  const result = await pending;
  assert.equal(result.state, 'cancelled');
  assert.ok(pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'child is gone');

  const timed = await runCustomAgent(agent({ args: [fixture, '--hang'], timeoutMinutes: 0.003 }), { prompt: 'x', ...live() });
  assert.equal(timed.state, 'failed');
  assert.match(timed.message, /timed out/);
});

async function registryFor(t, customAgents) {
  const dir = await mkdtemp(join(tmpdir(), 'mba-registry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  await store.save({ ...defaultSettings(), customAgents });
  return { store, calls: [], dir };
}

test('registry refuses unconfirmed custom agents until the exact command is confirmed; edits revoke it', async t => {
  const { store } = await registryFor(t, [agent()]);
  const calls = [];
  const registry = createAgentRegistry({
    settings: store, secrets: { get: async () => null },
    customRunner: async (config, options) => { calls.push(config.id); return { state: 'completed', text: '# ok\n\nbody text that is long enough to pass.' }; },
  });
  assert.throws(() => registry.check('custom:echo'), /unverified custom agent.*confirm/i);
  const refused = await registry.adapter('custom:echo', { prompt: 'x', signal: new AbortController().signal });
  assert.equal(refused.state, 'failed');
  assert.deepEqual(calls, []);

  const saved = store.get().customAgents[0];
  await store.mutate(draft => { draft.settings.customAgents[0].confirmedCommandHash = commandHash(saved); });
  registry.check('custom:echo');
  assert.equal((await registry.adapter('custom:echo', { prompt: 'x', signal: new AbortController().signal })).state, 'completed');
  assert.deepEqual(calls, ['echo']);
  assert.equal(registry.liveAllowed('custom:echo'), false);

  // Changing the args changes the hash, so the earlier confirmation no longer applies.
  await store.save({ ...store.get(), customAgents: [{ ...store.get().customAgents[0], args: [fixture, '--extra'] }] });
  assert.throws(() => registry.check('custom:echo'), /confirm/i);
  assert.throws(() => registry.check('custom:ghost'), /Unknown provider/);
  assert.throws(() => registry.check('bogus'), /Unknown provider/);
});

test('disabled providers are hidden from the listing and refused; list never spawns custom agents', async t => {
  const { store } = await registryFor(t, [agent({ id: 'off', name: 'Off', enabled: false }), agent({ id: 'on', name: 'On' })]);
  const next = store.get();
  next.providers.codex.enabled = false;
  await store.save(next);
  let discovered = [];
  const registry = createAgentRegistry({
    settings: store, secrets: { get: async () => null },
    discoverImpl: async (provider, cwd, options) => { discovered.push([provider, options.cliPath]); return { provider, status: 'ready', models: [] }; },
    customRunner: async () => { throw new Error('must not run'); },
  });
  const list = await registry.list();
  const ids = list.map(item => item.provider);
  assert.deepEqual(ids, ['claude', 'agy', 'custom:on', 'manual']);
  assert.deepEqual(discovered.map(([p]) => p), ['claude', 'agy']);
  const entry = list.find(item => item.provider === 'custom:on');
  assert.equal(entry.unverified, true);
  assert.equal(entry.confirmed, false);
  assert.throws(() => registry.check('codex'), /disabled/);
  assert.throws(() => registry.check('custom:off'), /disabled/);
});

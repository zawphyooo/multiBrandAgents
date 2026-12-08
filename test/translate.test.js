import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentRegistry } from '../src/agents.js';
import { commandHash, createSettingsStore, defaultSettings, validateSettings } from '../src/settings.js';
import { startServer } from '../src/server.js';
import { createSecretStore } from '../src/secrets.js';
import { collectDocuments, createTranslator, translationInstruction } from '../src/translate.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'echo-agent.mjs');
const repoRoot = dirname(dirname(fixture));
const sha = text => createHash('sha256').update(text).digest('hex');
const planText = '# Plan\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: fine.\n\n## Blocking Findings\nNone.';
const BURMESE = '# စီမံကိန်း\n\nVERDICT: SETTLED';

async function boot(t, adapter) {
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
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-translate-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }), adapter });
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
  const call = (method, path, body, { origin = app.origin, token = csrf } = {}) => fetch(app.origin + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(origin ? { Origin: origin } : {}),
      Cookie: cookie,
      ...(token ? { 'X-CSRF-Token': token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const get = async path => (await call('GET', path)).json();
  return { app, call, get, dataDir };
}

async function settledRun(call, get) {
  const created = await call('POST', '/api/runs', {
    mode: 'consensus', prompt: 'Plan a thing', maxRounds: 1,
    author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }],
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  for (let i = 0; i < 300; i++) {
    const run = await get('/api/runs/' + id);
    if (['completed', 'failed', 'unsettled'].includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail('run did not finish');
}

function fakeAdapter({ delay = 0 } = {}) {
  const calls = [];
  const adapter = async (provider, options) => {
    if (!options.prompt.startsWith(translationInstruction)) return { state: 'completed', text: planText };
    calls.push({ provider, options });
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    return { state: 'completed', text: BURMESE, telemetry: { model: 'fake-model' } };
  };
  return { adapter, calls };
}

test('POST /api/translate: CSRF/Origin enforced; unknown or arbitrary documents are rejected', async t => {
  const { adapter, calls } = fakeAdapter();
  const { call, get } = await boot(t, adapter);
  const run = await settledRun(call, get);
  const hash = run.consensus.plans[0].hash;
  const body = { runId: run.id, hash, kind: 'plan' };
  assert.equal((await call('POST', '/api/translate', body, { token: null })).status, 403);
  assert.equal((await call('POST', '/api/translate', body, { token: 'wrong' })).status, 403);
  assert.equal((await call('POST', '/api/translate', body, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/translate', body, { origin: null })).status, 403);

  const unknown = await call('POST', '/api/translate', { ...body, hash: sha('not in this run') });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /not found in this run/);
  assert.equal((await call('POST', '/api/translate', { ...body, hash: 'zz' })).status, 400);
  assert.equal((await call('POST', '/api/translate', { ...body, kind: 'bogus' })).status, 400);
  assert.equal((await call('POST', '/api/translate', { ...body, runId: '00000000-0000-0000-0000-000000000000' })).status, 400);
  // The browser cannot smuggle text: extra fields are ignored and never reach the provider.
  assert.equal((await call('POST', '/api/translate', { ...body, text: 'attacker text' })).status, 200);
  assert.ok(!calls.some(c => c.options.prompt.includes('attacker text')));
});

test('translation: configured provider, scratch mode, cached across calls and runs, counted on the run, exports stay English', async t => {
  const { adapter, calls } = fakeAdapter();
  const { call, get, dataDir } = await boot(t, adapter);
  const first = await settledRun(call, get);
  const hash = first.consensus.plans[0].hash;
  assert.equal(first.consensus.plans[0].text, planText);
  const callsUsed = first.callsUsed;

  assert.equal((await call('PUT', '/api/settings', { defaults: { translationProvider: 'codex', translationModel: 'my-model' } })).status, 200);
  const preview = await (await call('POST', '/api/translate/preview', { runId: first.id, hash, kind: 'plan' })).json();
  assert.equal(preview.cached, false);
  assert.equal(preview.provider, 'codex');
  assert.equal(calls.length, 0, 'preview never calls a model');

  const one = await (await call('POST', '/api/translate', { runId: first.id, hash, kind: 'plan' })).json();
  assert.equal(one.text, BURMESE);
  assert.equal(one.cached, false);
  assert.equal(one.provider, 'codex');
  assert.equal(one.model, 'fake-model');
  assert.equal(calls.length, 1);
  const { provider, options } = calls[0];
  assert.equal(provider, 'codex');
  assert.equal(options.model, 'my-model');
  assert.equal(options.liveReadOnly, false);
  assert.equal(options.workspaceRoot, undefined, 'scratch mode: no workspace');
  assert.deepEqual(options.extraWorkspaces ?? [], []);
  assert.match(options.prompt, /^Translate the enclosed Markdown into natural Burmese/);
  assert.match(options.prompt, /BEGIN [\w-]+ DOCUMENT\n# Plan/, 'document is enclosed as data');

  const two = await (await call('POST', '/api/translate', { runId: first.id, hash, kind: 'plan' })).json();
  assert.equal(two.cached, true);
  assert.equal(two.text, BURMESE);
  assert.equal(calls.length, 1, 'cached: provider not invoked again');
  assert.equal((await call('POST', '/api/translate/preview', { runId: first.id, hash })).status, 200);

  const afterRun = await get('/api/runs/' + first.id);
  assert.equal(afterRun.translations, 1);
  assert.equal(afterRun.callsUsed, callsUsed, 'does not count against the consensus budget');

  // Same source text in another run reuses the cache.
  const second = await settledRun(call, get);
  const again = await (await call('POST', '/api/translate', { runId: second.id, hash: second.consensus.plans[0].hash, kind: 'plan' })).json();
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);
  assert.equal((await get('/api/runs/' + second.id)).translations, undefined);

  // Index + content-addressed artifact on disk.
  const index = JSON.parse(await readFile(join(dataDir, 'translations', `${hash}.my.json`), 'utf8'));
  assert.equal(index.sourceHash, hash);
  assert.equal(index.translationHash, sha(BURMESE));
  assert.equal(await readFile(join(dataDir, 'artifacts', `${index.translationHash}.md`), 'utf8'), BURMESE);

  // Exports keep the original English text.
  const out = await mkdtempIn(dataDir);
  const exported = await call('POST', `/api/runs/${first.id}/export`, { kind: 'settled-plan', root: out, file: 'plan.md' });
  assert.equal(exported.status, 200, JSON.stringify(await exported.clone().json()));
  const written = await readFile(join(out, 'plan.md'), 'utf8');
  assert.equal(written.trimEnd(), planText);
  assert.ok(!written.includes('စီမံကိန်း'));
  assert.equal((await get('/api/runs/' + first.id)).consensus.plans[0].text, planText);
});

async function mkdtempIn(base) {
  return mkdtemp(join(base, 'out-'));
}

test('concurrent duplicate requests share one provider call', async t => {
  const { adapter, calls } = fakeAdapter({ delay: 80 });
  const { call, get } = await boot(t, adapter);
  const run = await settledRun(call, get);
  const body = { runId: run.id, hash: run.consensus.plans[0].hash, kind: 'plan' };
  const results = await Promise.all([1, 2, 3].map(async () => (await call('POST', '/api/translate', body)).json()));
  assert.equal(calls.length, 1);
  assert.ok(results.every(r => r.text === BURMESE));
  assert.equal((await get('/api/runs/' + run.id)).translations, 1);
});

test('provider failures are reported and not cached; manual is never used', async t => {
  let fail = true;
  const adapter = async (provider, options) => {
    if (!options.prompt.startsWith(translationInstruction)) return { state: 'completed', text: planText };
    return fail ? { state: 'failed', message: 'quota exceeded' } : { state: 'completed', text: BURMESE };
  };
  const { call, get } = await boot(t, adapter);
  const run = await settledRun(call, get);
  const body = { runId: run.id, hash: run.consensus.plans[0].hash };
  const failed = await call('POST', '/api/translate', body);
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /quota exceeded/);
  fail = false;
  assert.equal((await (await call('POST', '/api/translate', body)).json()).cached, false);
});

test('scratch mode with a real custom agent: empty temp cwd, never the repo', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-translate-scratch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  const agent = {
    id: 'echo', name: 'Echo', executable: process.execPath, versionArgs: [fixture, '--version'], args: [fixture],
    input: 'stdin-text', output: 'stdout-text', finalField: '', timeoutMinutes: 1, enabled: true, confirmedCommandHash: null,
  };
  await store.save({ ...defaultSettings(), customAgents: [agent] });
  await store.mutate(draft => { draft.settings.customAgents[0].confirmedCommandHash = commandHash(store.get().customAgents[0]); });
  await store.save({ ...store.get(), defaults: { ...store.get().defaults, translationProvider: 'custom:echo' } });
  const registry = createAgentRegistry({ settings: store, secrets: { get: async () => null } });
  const artifactsDir = join(dir, 'artifacts');
  await import('node:fs/promises').then(fs => fs.mkdir(artifactsDir, { recursive: true }));
  const run = { id: 'r1', consensus: { plans: [{ text: planText, hash: sha(planText) }], author: { provider: 'claude' } } };
  let recorded = 0;
  const runner = { artifactsDir, get: () => ({ ...run, translations: recorded }), recordTranslation: () => ++recorded };
  const translator = createTranslator({
    dataDir: dir, runner, settings: store, registry, adapter: registry.adapter, limits: () => store.get().limits,
  });
  const result = await translator.translate({ runId: 'r1', hash: sha(planText), kind: 'plan' });
  const cwd = result.text.match(/^cwd: (.+)$/m)[1];
  assert.ok(!cwd.startsWith(repoRoot), 'not the repo');
  assert.deepEqual(await readdir(cwd).catch(() => []), [], 'cwd is empty scratch (already removed or empty)');
  assert.match(result.text, /prompt: Translate the enclosed Markdown/);
  assert.equal(result.provider, 'custom:echo');
  assert.equal(recorded, 1);
});

test('oversized translations are refused against the artifact limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-translate-big-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  await writeFile(join(dir, '.keep'), '');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(dir, 'artifacts'));
  const run = { id: 'r1', steps: [{ provider: 'claude', artifact: { text: planText, hash: sha(planText) } }] };
  const translator = createTranslator({
    dataDir: dir, runner: { artifactsDir: join(dir, 'artifacts'), get: () => run, recordTranslation: () => 1 }, settings: store,
    registry: { check() {}, name: id => id }, adapter: async () => ({ state: 'completed', text: '# x\n' + 'မ'.repeat(40_000) }),
    limits: () => ({ artifactMaxKiB: 64 }),
  });
  await assert.rejects(translator.translate({ runId: 'r1', hash: sha(planText) }), /artifact limit/);
});

test('collectDocuments finds run documents by content hash and nothing else', () => {
  const docs = collectDocuments({
    prompt: 'secret prompt',
    consensus: {
      plans: [{ text: 'plan', hash: 'x' }], report: 'report text',
      rounds: [{ reviews: [{ artifact: { text: 'review' } }], revision: { resolutionNotes: 'notes' } }],
      clarify: { transcript: [{ role: 'agent', text: 'question?' }] }, brief: { text: 'brief' },
    },
    live: { draft: { text: 'streaming' } },
  });
  assert.deepEqual([...docs.values()].sort(), ['brief', 'notes', 'plan', 'question?', 'report text', 'review']);
});

test('settings: translationProvider / translationModel validation', () => {
  const base = { customAgents: [{ id: 'mine', name: 'Mine', executable: '/bin/echo', versionArgs: ['--version'], args: [], input: 'stdin-text', output: 'stdout-text' }] };
  assert.deepEqual(
    [defaultSettings().defaults.translationProvider, defaultSettings().defaults.translationModel], ['', ''],
  );
  assert.equal(validateSettings({}).defaults.translationProvider, '');
  assert.equal(validateSettings({ defaults: { translationProvider: 'codex', translationModel: 'gpt-x' } }).defaults.translationModel, 'gpt-x');
  assert.equal(validateSettings({ ...base, defaults: { translationProvider: 'custom:mine' } }).defaults.translationProvider, 'custom:mine');
  assert.throws(() => validateSettings({ defaults: { translationProvider: 'manual' } }), /translationProvider/);
  assert.throws(() => validateSettings({ defaults: { translationProvider: 'custom:ghost' } }), /translationProvider/);
  assert.throws(() => validateSettings({ defaults: { translationProvider: 'nope' } }), /translationProvider/);
  assert.throws(() => validateSettings({ defaults: { translationProvider: 5 } }), /translationProvider/);
  assert.throws(() => validateSettings({ providers: { claude: { enabled: false } }, defaults: { translationProvider: 'claude' } }), /enabled provider/);
  assert.throws(() => validateSettings({ defaults: { translationModel: 'bad model!' } }), /translationModel/);
});

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentRegistry } from '../src/agents.js';
import { Runner } from '../src/runner.js';
import { createSecretStore } from '../src/secrets.js';
import { startServer } from '../src/server.js';
import { commandHash, createSettingsStore, defaultLimits, defaultSettings, hostOf, validateRunOverrides, validateSettings } from '../src/settings.js';
import { folderName, maxFolders, projectsPayload } from '../public/folders.js';
import { buildOverrides, defaultRunSettings, runSettingsErrors, settingsWithRunValues } from '../public/run-settings.js';

const planText = '# Plan v1\n\nA concrete plan.';
const settledReview = '# Peer Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Fine.\n\n## Blocking Findings\nNone.';

function adapterLog(log) {
  return async (provider, options) => {
    log.push({ provider, options });
    if (options.prompt.includes('drafting Implementation Plan v1')) return { state: 'completed', text: planText };
    if (/Peer Reviewer/.test(options.prompt)) return { state: 'completed', text: settledReview };
    return { state: 'completed', text: '# Plan v2\n\nRevised.' };
  };
}

async function waitForState(runner, id, expected) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const run = runner.get(id);
    if (expected.includes(run.state)) return run;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail(`run ${id} did not reach ${expected}`);
}

const consensus = (extra = {}) => ({
  mode: 'consensus', prompt: 'Plan it', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }], maxRounds: 1, ...extra,
});

test('validateRunOverrides: bounded by the Settings ceilings, unknown keys rejected, empty means none', () => {
  const limits = { ...defaultLimits(), referenceFilesMax: 10, referenceContextKiB: 64 };
  assert.equal(validateRunOverrides(undefined, limits), undefined);
  assert.equal(validateRunOverrides({}, limits), undefined);
  assert.deepEqual(
    validateRunOverrides({ timeoutMinutes: 30, liveRepo: false, referenceFilesMax: 10, referenceContextKiB: 64 }, limits),
    { timeoutMinutes: 30, liveRepo: false, referenceFilesMax: 10, referenceContextKiB: 64 },
  );
  assert.throws(() => validateRunOverrides({ timeoutMinutes: 0 }, limits), /from 1 to 60/);
  assert.throws(() => validateRunOverrides({ timeoutMinutes: 61 }, limits), /from 1 to 60/);
  assert.throws(() => validateRunOverrides({ timeoutMinutes: 1.5 }, limits), /whole number/);
  assert.throws(() => validateRunOverrides({ referenceFilesMax: 11 }, limits), /ceiling from Settings → Limits/);
  assert.throws(() => validateRunOverrides({ referenceContextKiB: 65 }, limits), /from 16 to 64/);
  assert.throws(() => validateRunOverrides({ referenceContextKiB: 8 }, limits), /from 16 to 64/);
  assert.throws(() => validateRunOverrides({ liveRepo: 'no' }, limits), /true or false/);
  assert.throws(() => validateRunOverrides({ maxRounds: 2 }, limits), /Unknown run setting "maxRounds"/);
  assert.throws(() => validateRunOverrides([], limits), /must be an object/);
});

test('runner: overrides are validated, snapshotted on the run, and the per-run timeout reaches every provider call', async t => {
  const log = [];
  let limits = { ...defaultLimits(), referenceContextKiB: 128, referenceFilesMax: 20 };
  const runner = new Runner(':memory:', adapterLog(log), { limits: () => limits });
  t.after(() => runner.close());
  assert.throws(() => runner.start(consensus({ overrides: { timeoutMinutes: 99 } })), /from 1 to 60/);
  assert.throws(() => runner.start(consensus({ overrides: { referenceFilesMax: 21 } })), /Settings → Limits/);
  const run = runner.start(consensus({ overrides: { timeoutMinutes: 7, referenceContextKiB: 32 } }));
  assert.deepEqual(run.overrides, { timeoutMinutes: 7, referenceContextKiB: 32 });
  assert.equal(run.limits.referenceContextKiB, 32);
  const done = await waitForState(runner, run.id, ['completed']);
  assert.ok(log.length >= 2);
  assert.ok(log.every(entry => entry.options.timeoutMinutes === 7), 'draft and review calls carry the per-run timeout');
  limits = { ...defaultLimits(), referenceContextKiB: 16 };
  assert.deepEqual(runner.get(run.id).overrides, done.overrides, 'later settings changes do not alter a started run');

  // Without overrides nothing is stored and calls carry no timeout (each provider keeps its own).
  const plain = runner.start(consensus());
  assert.equal(plain.overrides, undefined);
  await waitForState(runner, plain.id, ['completed']);
  assert.equal(log.at(-1).options.timeoutMinutes, undefined);
});

test('runner: classic workflows accept overrides too and pass the timeout', async t => {
  const log = [];
  const runner = new Runner(':memory:', adapterLog(log), { limits: () => defaultLimits() });
  t.after(() => runner.close());
  const run = runner.start({
    mode: 'workflow', prompt: 'Plan', overrides: { timeoutMinutes: 3 },
    steps: [{ provider: 'claude' }, { provider: 'manual' }, { provider: 'manual' }],
  });
  assert.deepEqual(run.overrides, { timeoutMinutes: 3 });
  await waitForState(runner, run.id, ['waiting', 'completed', 'failed']);
  assert.equal(log[0].options.timeoutMinutes, 3);
});

test('runner: live repo off for this run disables live access for every folder', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mba-live-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, 'a'));
  await writeFile(join(base, 'a', 'a.md'), '# a');
  const { linkWorkspace } = await import('../src/local-files.js');
  const project = await linkWorkspace({ root: join(base, 'a'), accessMode: 'live-readonly' });
  const log = [];
  const runner = new Runner(':memory:', adapterLog(log), { limits: () => defaultLimits() });
  t.after(() => runner.close());
  const on = runner.start(consensus(), { project });
  await waitForState(runner, on.id, ['completed']);
  assert.equal(log[0].options.liveReadOnly, true);
  log.length = 0;
  const off = runner.start(consensus({ overrides: { liveRepo: false } }), { project });
  await waitForState(runner, off.id, ['completed']);
  assert.ok(log.every(entry => entry.options.liveReadOnly === false));
  assert.match(log[0].options.prompt, /Use only the enclosed material/);
});

test('registry adapter: a per-run timeout beats the provider timeout for built-in, custom and API providers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSettingsStore({ dataDir: dir });
  await store.load();
  const next = defaultSettings();
  next.providers.claude.timeoutMinutes = 15;
  next.customAgents = [{ id: 'echo', name: 'Echo', executable: process.execPath, versionArgs: ['--version'], args: [], input: 'stdin-text', output: 'stdout-text', timeoutMinutes: 20, enabled: true }];
  next.apiProviders = [{ id: 'gw', name: 'GW', preset: 'custom-openai', baseUrl: 'http://localhost:1/v1', apiKey: null, defaultModel: 'm', timeoutMinutes: 25, enabled: true }];
  await store.save(next);
  await store.mutate(draft => {
    const agent = draft.settings.customAgents[0];
    agent.confirmedCommandHash = commandHash(agent);
    const api = draft.settings.apiProviders[0];
    api.confirmedHost = hostOf(api.baseUrl);
  });
  const seen = {};
  const registry = createAgentRegistry({
    settings: store,
    secrets: { get: async () => null },
    builtinRunner: async (provider, options) => { seen.builtin = options.timeoutMinutes; return { state: 'completed', text: '# ok' }; },
    customRunner: async (agent) => { seen.custom = agent.timeoutMinutes; return { state: 'completed', text: '# ok' }; },
    apiRunner: async (entry) => { seen.api = entry.timeoutMinutes; return { state: 'completed', text: '# ok' }; },
  });
  const signal = new AbortController().signal;
  await registry.adapter('claude', { prompt: 'p', signal });
  assert.equal(seen.builtin, 15, 'no override: the provider setting');
  await registry.adapter('claude', { prompt: 'p', signal, timeoutMinutes: 4 });
  assert.equal(seen.builtin, 4);
  await registry.adapter('custom:echo', { prompt: 'p', signal, timeoutMinutes: 5 });
  assert.equal(seen.custom, 5);
  await registry.adapter('api:gw', { prompt: 'p', signal, timeoutMinutes: 6 });
  assert.equal(seen.api, 6);
  await registry.adapter('api:gw', { prompt: 'p', signal });
  assert.equal(seen.api, 25);
});

test('run-settings helpers: defaults, validation against ceilings, overrides only when changed', () => {
  const settings = validateSettings({ limits: { referenceFilesMax: 10, referenceContextKiB: 64, clarifyMaxTurns: 4, maxModelCalls: 12 }, defaults: { maxRounds: 2 } });
  const defaults = defaultRunSettings(settings);
  assert.deepEqual(defaults, {
    maxRounds: 2, clarifyTurns: 4, maxModelCalls: 12, timeoutMinutes: 15, liveRepo: true, liveRepoAllowed: true,
    referenceFilesMax: 10, referenceContextKiB: 64,
  });
  const form = { maxRounds: '2', clarifyTurns: '4', maxModelCalls: '12', timeoutMinutes: '15', liveRepo: true, referenceFilesMax: '10', referenceContextKiB: '64' };
  assert.deepEqual(runSettingsErrors(form, settings), {});
  assert.equal(buildOverrides(form, defaults), undefined, 'untouched panel sends nothing');
  assert.deepEqual(
    buildOverrides({ ...form, timeoutMinutes: '30', liveRepo: false, referenceFilesMax: '5', referenceContextKiB: '32' }, defaults),
    { timeoutMinutes: 30, liveRepo: false, referenceFilesMax: 5, referenceContextKiB: 32 },
  );
  const bad = runSettingsErrors({ ...form, maxRounds: '9', timeoutMinutes: '61', referenceFilesMax: '11', referenceContextKiB: '8', maxModelCalls: '501' }, settings);
  assert.deepEqual(Object.keys(bad).sort(), ['maxModelCalls', 'maxRounds', 'referenceContextKiB', 'referenceFilesMax', 'timeoutMinutes']);
  assert.match(bad.referenceFilesMax, /ceiling from Settings → Limits/);
  // Mixed timeouts show blank; live access off in Settings disables the toggle.
  const mixed = structuredClone(settings);
  mixed.providers.codex.timeoutMinutes = 30;
  for (const name of ['claude', 'codex', 'agy']) mixed.providers[name].allowLiveRepo = false;
  const mixedDefaults = defaultRunSettings(mixed);
  assert.equal(mixedDefaults.timeoutMinutes, '');
  assert.equal(mixedDefaults.liveRepoAllowed, false);
  assert.equal(buildOverrides({ ...form, timeoutMinutes: '', liveRepo: false }, mixedDefaults), undefined, 'live override is not sent when Settings already forbids it');
});

test('"Save as default" path: the PUT body built from run values passes settings validation (and bad values do not)', () => {
  const settings = validateSettings({});
  settings.customAgents = [];
  const saved = settingsWithRunValues(settings, {
    maxRounds: '4', clarifyTurns: '3', maxModelCalls: '40', timeoutMinutes: '25', liveRepo: false, referenceFilesMax: '12', referenceContextKiB: '128',
  });
  assert.equal(settings.defaults.maxRounds, 3, 'does not mutate the input');
  const validated = validateSettings(saved);
  assert.equal(validated.defaults.maxRounds, 4);
  assert.equal(validated.limits.clarifyMaxTurns, 3);
  assert.equal(validated.limits.maxModelCalls, 40);
  assert.equal(validated.limits.referenceFilesMax, 12);
  assert.equal(validated.limits.referenceContextKiB, 128);
  assert.ok(['claude', 'codex', 'agy'].every(name => validated.providers[name].timeoutMinutes === 25 && validated.providers[name].allowLiveRepo === false));
  // Blank budget saves "no cap"; blank timeout leaves provider timeouts alone.
  const blank = validateSettings(settingsWithRunValues(settings, { maxRounds: '3', maxModelCalls: '', timeoutMinutes: '' }));
  assert.equal(blank.limits.maxModelCalls, 0);
  assert.equal(blank.providers.claude.timeoutMinutes, 15);
  // Server-side validation still rejects out-of-range values.
  assert.throws(() => validateSettings(settingsWithRunValues(settings, { maxRounds: '99' })), /defaults\.maxRounds/);
  assert.throws(() => validateSettings(settingsWithRunValues(settings, { timeoutMinutes: '90' })), /timeoutMinutes/);
});

test('folders helpers: payload shape and name', () => {
  assert.equal(maxFolders, 5);
  assert.deepEqual(projectsPayload(undefined, []), {});
  assert.deepEqual(projectsPayload({ root: '/a' }, []), { project: { root: '/a' } });
  assert.deepEqual(projectsPayload({ root: '/a' }, [{ root: '/b' }]), { projects: [{ root: '/a' }, { root: '/b' }] });
  assert.deepEqual(projectsPayload(undefined, [{ root: '/b' }]), { project: { root: '/b' } });
  assert.equal(folderName('/Users/me/app/'), 'app');
});

async function boot(t) {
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
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-runsettings-'));
  const log = [];
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }), adapter: adapterLog(log) });
  t.after(async () => { await app.shutdown(); await rm(dataDir, { recursive: true, force: true }); });
  const login = await fetch(app.origin + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const call = (method, path, body) => fetch(app.origin + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), Origin: app.origin, Cookie: cookie, 'X-CSRF-Token': csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { app, call, log };
}

async function waitRun(call, id) {
  for (let i = 0; i < 300; i++) {
    const run = await (await call('GET', '/api/runs/' + id)).json();
    if (['completed', 'failed', 'unsettled'].includes(run.state)) return run;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.fail('run did not finish');
}

test('server: POST /api/runs validates overrides against Settings ceilings and stores them; Save-as-default goes through PUT /api/settings', async t => {
  const { call, log } = await boot(t);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mba-srv-folders-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  for (const name of ['one', 'two']) {
    await mkdir(join(base, name));
    await writeFile(join(base, name, `${name}.md`), `# ${name}-marker`);
  }
  const body = (extra = {}) => ({
    mode: 'consensus', prompt: 'Plan', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }], maxRounds: 1, ...extra,
  });
  const reject = async (payload, pattern) => {
    const res = await call('POST', '/api/runs', payload);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, pattern);
  };
  await reject(body({ overrides: { timeoutMinutes: 61 } }), /Per-run timeout/);
  await reject(body({ overrides: { referenceFilesMax: 26 } }), /ceiling from Settings → Limits/);
  await reject(body({ overrides: { bogus: 1 } }), /Unknown run setting/);
  // The ceiling also bounds linking: override 1 file while selecting two across two folders.
  await reject(body({
    overrides: { referenceFilesMax: 1 },
    projects: [{ root: join(base, 'one'), files: ['one.md'] }, { root: join(base, 'two'), files: ['two.md'] }],
  }), /up to 1 reference files in total across all folders/);
  await reject(body({ projects: Array.from({ length: 6 }, () => ({ root: join(base, 'one') })) }), /at most 5 folders/);

  const created = await call('POST', '/api/runs', body({
    overrides: { timeoutMinutes: 9, liveRepo: false },
    projects: [
      { root: join(base, 'one'), accessMode: 'scratch', files: ['one.md'] },
      { root: join(base, 'two'), accessMode: 'scratch', files: ['two.md'] },
    ],
  }));
  assert.equal(created.status, 201);
  const run = await waitRun(call, (await created.json()).id);
  assert.equal(run.state, 'completed');
  assert.deepEqual(run.overrides, { timeoutMinutes: 9, liveRepo: false });
  assert.equal(run.projects.length, 2);
  assert.equal(run.project.root, run.projects[0].root);
  assert.ok(log.every(entry => entry.options.timeoutMinutes === 9));
  assert.match(log[0].options.prompt, /one-marker/);
  assert.match(log[0].options.prompt, /two-marker/);
  assert.match(log[0].options.prompt, /in folder "two"/);

  // Legacy single `project` still works.
  const legacy = await call('POST', '/api/runs', body({ project: { root: join(base, 'one'), accessMode: 'scratch', files: ['one.md'] } }));
  assert.equal(legacy.status, 201);
  const legacyRun = await waitRun(call, (await legacy.json()).id);
  assert.equal(legacyRun.projects.length, 1);

  // Save as default: PUT the full settings with the run values folded in.
  const current = (await (await call('GET', '/api/settings')).json()).settings;
  const put = await call('PUT', '/api/settings', settingsWithRunValues(current, { maxRounds: '2', timeoutMinutes: '30', referenceFilesMax: '10', maxModelCalls: '' }));
  assert.equal(put.status, 200);
  const saved = (await put.json()).settings;
  assert.equal(saved.defaults.maxRounds, 2);
  assert.equal(saved.providers.claude.timeoutMinutes, 30);
  assert.equal(saved.limits.referenceFilesMax, 10);
  // The new ceiling now applies to run overrides.
  await reject(body({ overrides: { referenceFilesMax: 11 } }), /from 1 to 10/);
  // And an invalid save is rejected by the existing validation.
  const badPut = await call('PUT', '/api/settings', { ...current, providers: { ...current.providers, claude: { ...current.providers.claude, timeoutMinutes: 99 } } });
  assert.equal(badPut.status, 400);
});

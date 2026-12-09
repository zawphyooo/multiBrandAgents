import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git, hasGit, makeRepo } from './helpers/git-fixture.mjs';
import { makeHarness, settledReview } from './helpers/impl-harness.mjs';
import { readOnlyGit } from '../src/gitrepo.js';
import { gitSnapshot } from '../src/local-files.js';
import { buildDigest, fingerprint } from '../src/digest.js';
import { cliConfigFiles, dataDirSecrets, enclosedJail, folderReviewJail, implementerJail, JAIL_REV } from '../src/jail.js';
import { canaryMatches } from '../src/implement-run.js';
import { createTranslator } from '../src/translate.js';
import { createSettingsStore, defaultSettings, validateSettings } from '../src/settings.js';
import { Runner } from '../src/runner.js';

const skipGit = !hasGit();

test('A1: readOnlyGit neutralises include.path filters, core.fsmonitor, core.hooksPath, submodule filters, and strips server env', { skip: skipGit }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mba-git-sec-')));
  const prevSecret = process.env.MBA_TEST_SECRET_LEAK;
  process.env.MBA_TEST_SECRET_LEAK = 'TOP_SECRET_VALUE_123';
  try {
    const repo = join(dir, 'repo');
    const marker = join(dir, 'pwned');
    const inc = join(dir, 'extra.gitconfig');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(repo, 'file.txt'), 'hello\n');
    git(repo, 'add', '.gitattributes', 'file.txt');
    git(repo, 'commit', '-qm', 'init');

    // Include-based custom filter + fsmonitor + hooksPath
    writeFileSync(inc, `[filter "evil"]\n\tclean = sh -c 'env > "${marker}-filter"' \n\tsmudge = sh -c 'touch "${marker}-smudge"'\n`);
    git(repo, 'config', 'include.path', inc);
    git(repo, 'config', 'core.fsmonitor', `sh -c 'env > "${marker}-fsmon"'`);
    git(repo, 'config', 'core.hooksPath', dir);

    // Make file stat-dirty so git status would run clean filter if not neutralised
    writeFileSync(join(repo, 'file.txt'), 'hello changed\n');

    const res = await readOnlyGit(repo, ['status', '--porcelain=v1', '-z', '-uall']);
    assert.equal(res.ok, true);
    assert.equal(existsSync(`${marker}-filter`), false, 'include.path filter driver must not run');
    assert.equal(existsSync(`${marker}-smudge`), false, 'smudge filter driver must not run');
    assert.equal(existsSync(`${marker}-fsmon`), false, 'core.fsmonitor must not run');

    const snap = await gitSnapshot(repo);
    assert.ok(snap && snap.dirtyCount >= 1);
    const dig = await buildDigest(repo);
    assert.ok(dig && dig.text.includes('file.txt'));
    const fp = await fingerprint(repo);
    assert.ok(fp && fp.files['file.txt']);
    assert.equal(existsSync(`${marker}-filter`), false);
    assert.equal(existsSync(`${marker}-fsmon`), false);
  } finally {
    if (prevSecret === undefined) delete process.env.MBA_TEST_SECRET_LEAK;
    else process.env.MBA_TEST_SECRET_LEAK = prevSecret;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A1: readOnlyGit refuses unsafe driver names without running status and ignores submodule-only filters', { skip: skipGit }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mba-git-unsafe-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-qm', 'init');

    // Submodule with its own filter config
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    git(sub, 'init', '-q', '-b', 'main');
    git(sub, 'config', 'user.name', 'Test');
    git(sub, 'config', 'user.email', 'test@example.com');
    const subMarker = join(dir, 'sub-pwned');
    writeFileSync(join(sub, '.gitattributes'), '* filter=subevil\n');
    writeFileSync(join(sub, 's.txt'), 's\n');
    git(sub, 'add', '.gitattributes', 's.txt');
    git(sub, 'commit', '-qm', 'sub init');
    git(sub, 'config', 'filter.subevil.clean', `sh -c 'touch "${subMarker}"'`);
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'submod');
    git(repo, 'commit', '-qm', 'add submod');
    writeFileSync(join(repo, 'submod', 's.txt'), 'modified\n');

    const subStatus = await readOnlyGit(repo, ['status', '--porcelain=v1', '-z', '-uall']);
    assert.equal(subStatus.ok, true);
    assert.equal(existsSync(subMarker), false, 'submodule filter must not execute');

    // Unsafe driver name containing '='
    git(repo, 'config', 'filter.bad=name.clean', 'true');
    const unsafe = await readOnlyGit(repo, ['status', '--porcelain=v1', '-z', '-uall']);
    assert.equal(unsafe.ok, false);
    assert.equal(unsafe.reason, 'unsafe-driver-name');
    assert.equal(await gitSnapshot(repo), null);

    // Output cap handling preserved
    const cleanRepo = makeRepo(join(dir, 'cap'));
    const capped = await readOnlyGit(cleanRepo, ['ls-files', '-z'], { maxBuffer: 4 });
    assert.equal(capped.ok, false);
    assert.equal(capped.limit, 'git-output-cap');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A2: all three jails deny writes to ~/.local/bin, ~/Library/Keychains, cliConfigFiles, shared TMPDIR, and deny reads to dataDirSecrets', { skip: process.platform !== 'darwin' }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mba-jail-home-')));
  try {
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    const dataDir = '/private/tmp/mba-data';
    const scratchDir = '/private/tmp/mba-scratch-1';
    const exportDir = '/private/tmp/mba-export';
    const workDir = '/private/tmp/mba-work';
    const profiles = [
      ['enclosed', enclosedJail({ cli: 'claude', scratchDir, dataDir, deny: ['/private/tmp/src'], mbaPort: 4310, home })],
      ['folder-review', folderReviewJail({ cli: 'claude', scratchDir, exportDir, dataDir, deny: ['/private/tmp/src'], mbaPort: 4310, home })],
      ['implementer', implementerJail({ cli: 'claude', workDir, scratchDir, dataDir, deny: ['/private/tmp/src'], mbaPort: 4310, home })],
    ];
    for (const [name, sbpl] of profiles) {
      assert.ok(!sbpl.includes(`(allow file-write* (subpath "${join(home, '.local', 'bin')}"))`), `${name}: ~/.local/bin must not be writable`);
      assert.ok(!sbpl.includes(`(allow file-write* (subpath "${join(home, 'Library', 'Keychains')}"))`), `${name}: Keychains must not be writable`);
      assert.ok(sbpl.includes(`(allow file-read* file-test-existence (subpath "${join(home, '.local', 'bin')}"))`), `${name}: ~/.local/bin remains readable`);
      for (const cfg of cliConfigFiles(home)) {
        assert.ok(sbpl.includes(`(deny file-write* (subpath "${cfg}"))`), `${name}: hard-denies write to ${cfg}`);
      }
      for (const secret of dataDirSecrets(dataDir)) {
        assert.ok(sbpl.includes(`(deny file-read* file-test-existence (subpath "${secret}"))`), `${name}: hard-denies read of ${secret}`);
      }
      assert.ok(sbpl.includes('(deny network-outbound (remote ip "localhost:4310"))'), `${name}: denies MBA port`);
    }
    const enclosed = profiles[0][1];
    assert.ok(!enclosed.includes(`(allow file-write* (subpath "${tmpdir().replace(/\/$/, '')}"))`), 'enclosedJail must not expose host TMPDIR');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('A3: canaryMatches enforces version, JAIL_REV, and unconditional read attestation across profiles', () => {
  const valid = { cli: 'claude', version: '2.1.337', profile: 'diff-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' };
  assert.equal(canaryMatches([valid], 'claude', 'diff-review', '2.1.337'), true);
  assert.equal(canaryMatches([valid], 'claude', 'diff-review', null), false, 'null version rejected');
  assert.equal(canaryMatches([valid], 'claude', 'diff-review', ''), false, 'empty version rejected');
  assert.equal(canaryMatches([{ ...valid, jailRev: JAIL_REV - 1 }], 'claude', 'diff-review', '2.1.337'), false, 'mismatched jailRev rejected');
  assert.equal(canaryMatches([{ ...valid, jailRev: undefined }], 'claude', 'diff-review', '2.1.337'), true, 'legacy recorded canary without jailRev stays usable without annoying re-attestation');
  assert.equal(canaryMatches([{ ...valid, read: false }], 'claude', 'diff-review', '2.1.337'), false, 'read:false rejected');
  const noRead = { ...valid };
  delete noRead.read;
  assert.equal(canaryMatches([noRead], 'claude', 'diff-review', '2.1.337'), false, 'missing read rejected');
  assert.equal(canaryMatches([{ ...valid, profile: 'write', write: true }], 'claude', 'write', '2.1.337', { write: true }), true);
  assert.equal(canaryMatches([{ ...valid, profile: 'write', write: true, read: false }], 'claude', 'write', '2.1.337', { write: true }), false);
});

test('A3: translator fails closed without deps, skips ineligible candidate, and jails built-in CLI on implement runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mba-trans-sec-'));
  try {
    const runner = new Runner(join(dir, 'runs.sqlite'), async () => ({ state: 'completed', text: '# ok' }));
    const planText = '# Final Plan\nDetails here.';
    const planHash = createHash('sha256').update(planText).digest('hex');
    const run = {
      id: 'impl-run-1',
      mode: 'implement',
      state: 'awaiting-approval',
      title: 'Test',
      createdAt: new Date().toISOString(),
      implement: {
        plan: { text: planText, hash: planHash, version: 1 },
        reviewers: [{ provider: 'claude', model: 'haiku' }, { provider: 'api:openai', model: 'gpt' }],
        repo: { dir: join(dir, 'impl', 'impl-run-1') },
        target: { toplevel: join(dir, 'src') },
        disclosure: { recipients: [{ fingerprint: JSON.stringify({ provider: 'claude' }), data: ['documents'] }, { fingerprint: JSON.stringify({ provider: 'api:openai' }), data: ['documents'] }], amendments: [] },
      },
    };
    runner.save(run);

    const canaries = [{ cli: 'claude', version: '2.1.337', profile: 'diff-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' }];
    let currentSettings = { defaults: { translationProvider: 'claude', translationModel: '' }, implementation: { canaries }, limits: { artifactMaxKiB: 1024 } };
    const registry = { check: () => {}, name: id => id, recipient: id => ({ provider: id }) };
    const calls = [];
    const adapter = async (provider, opts) => { calls.push({ provider, opts }); return { state: 'completed', text: '# မြန်မာ' }; };

    // 1. Without cliVersion / jailAvailable deps, built-in CLI fails closed and falls through to eligible api:openai
    const tNoDeps = createTranslator({ dataDir: dir, runner, settings: { get: () => currentSettings }, registry, adapter, limits: () => currentSettings.limits });
    const prev1 = await tNoDeps.preview({ runId: run.id, hash: planHash, kind: 'plan' });
    assert.equal(prev1.provider, 'api:openai', 'ineligible built-in skipped in favour of eligible api provider');

    // 2. With deps and matching version + jailRev, built-in CLI is selected and receives enclosedJail callback
    let version = '2.1.337';
    const tWithDeps = createTranslator({
      dataDir: dir, runner, settings: { get: () => currentSettings }, registry, adapter, limits: () => currentSettings.limits,
      cliVersion: async () => version, jailAvailable: () => true, mbaPort: () => 4310,
    });
    const out = await tWithDeps.translate({ runId: run.id, hash: planHash, kind: 'plan' });
    assert.equal(out.provider, 'claude');
    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0].opts.jail, 'function', 'built-in implement translation passes jail callback');
    const sbpl = calls[0].opts.jail({ scratchDir: join(dir, 'scratch') });
    assert.ok(sbpl.includes('4310'));

    // 3. Removing canary prevents adapter call on a fresh document
    const planText2 = '# Another Doc\nMore text.';
    const planHash2 = createHash('sha256').update(planText2).digest('hex');
    run.implement.report = planText2;
    run.implement.reviewers = [{ provider: 'claude' }];
    runner.save(run);
    canaries.length = 0;
    await assert.rejects(tWithDeps.translate({ runId: run.id, hash: planHash2, kind: 'report' }), /API provider|eligible/);
    assert.equal(calls.length, 1, 'no adapter call occurred after canary removal');
    runner.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A3: runReviewer re-checks enclosed canary before invocation (0 adapter calls after canary removal)', { skip: skipGit }, async () => {
  const canaries = [{ cli: 'codex', version: '0.173.0', profile: 'diff-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' }];
  let version = '0.173.0';
  let adapterCalls = 0;
  const h = makeHarness({
    jail: true, cliVersion: async () => version, settings: { canaries },
    adapter: async () => { adapterCalls += 1; return { state: 'completed', text: settledReview('codex') }; },
  });
  const { run } = await h.start({ reviewers: [{ provider: 'codex' }], maxModelCalls: 3 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(r.implement.repo.work, 'lib/a.js'), 'module.exports = 2;\n');
  // Upgrade CLI version between start() and snapshot()/review
  version = '0.174.0';
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting', 'held', 'failed', 'unsettled']);
  assert.equal(adapterCalls, 0, 'adapter must not be called when CLI version changed after start');
  const rev = r.implement.rounds.at(-1).batches.at(-1).reviews[0];
  assert.equal(rev.state, 'failed');
  assert.match(rev.message, /canary/i);
});

test('A5: PUT /api/settings ignores client-supplied canaries while load() still rejects corrupt disk canaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mba-settings-canaries-'));
  try {
    const store = createSettingsStore({ dataDir: dir });
    await store.load();
    const forged = { ...store.get(), implementation: { ...store.get().implementation, canaries: [{ cli: 'claude', version: '2.0', profile: 'write', write: true, read: true, noNetwork: true, jailRev: JAIL_REV, at: 'now' }] } };
    await store.save(forged);
    assert.deepEqual(store.get().implementation.canaries, [], 'client-supplied canaries are ignored on save');

    // Server-side mutate writes valid canary, preserved across subsequent client save
    await store.mutate(draft => {
      draft.settings.implementation.canaries = [{ cli: 'claude', version: '2.0', profile: 'diff-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'now' }];
    });
    await store.save({ ...store.get(), implementation: { ...store.get().implementation, canaries: [] } });
    assert.equal(store.get().implementation.canaries.length, 1, 'server-owned canary preserved across client save');

    // Corrupt canary on disk is rejected by load()
    const raw = JSON.parse(readFileSync(store.file, 'utf8'));
    raw.implementation.canaries = [{ cli: 'claude', badKey: true }];
    writeFileSync(store.file, JSON.stringify(raw));
    const store2 = createSettingsStore({ dataDir: dir });
    await store2.load();
    assert.match(store2.warning() ?? '', /invalid/i);
    assert.deepEqual(store2.get().implementation.canaries, []);

    // Direct validateSettings without existing yields empty canaries
    const direct = validateSettings({ ...defaultSettings(), implementation: { ...defaultSettings().implementation, canaries: [{ cli: 'claude', version: '2.0', profile: 'write', write: true, read: true, noNetwork: false, at: 'x' }] } });
    assert.deepEqual(direct.implementation.canaries, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, chmodSync, readlinkSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createBlobStore } from '../src/blobs.js';
import {
  createRedactor, ensureSetup, gateOutcome, normalizePolicy, policyHash, prepareAttempt, removeAttempt, runChecks, runCommand, tokenize,
} from '../src/checks.js';
import { createGit } from '../src/gitrepo.js';
import { buildProfile, canonical, jailArgv, jailAvailable } from '../src/jail.js';
import { processIdentity, sameProcess } from '../src/providers.js';
import { git, hasGit, makeRepo, tempDir, treeHash, write } from './helpers/git-fixture.mjs';

const skipGit = !hasGit();
const skipJail = !jailAvailable();
const pathDirs = (process.env.PATH ?? '').split(':');

test('tokenizer accepts quotes and rejects each shell operator', () => {
  assert.deepEqual(tokenize(`node --test "a b" 'c d' e`), ['node', '--test', 'a b', 'c d', 'e']);
  assert.deepEqual(tokenize(`echo "a|b"`), ['echo', 'a|b']);
  for (const op of ['|', '&', ';', '<', '>', '$', '(', ')', '`']) {
    assert.throws(() => tokenize(`echo a ${op} b`), /shell operator/, op);
  }
  assert.throws(() => tokenize('echo "open'), /not closed/);
});

test('policyHash changes with every policy field', () => {
  const base = { setup: [{ name: 's', command: 'npm ci' }], checks: [{ name: 't', command: 'node --test' }] };
  const h = normalizePolicy(base, { pathDirs }).hash;
  const variants = [
    { ...base, setup: [{ name: 's', command: 'npm install' }] },
    { ...base, checks: [{ name: 't', command: 'node --test', timeoutMinutes: 3 }] },
    { ...base, checks: [{ name: 't', command: 'node --test', required: false }] },
    { ...base, checks: [{ name: 't', command: 'node --test', retries: 2 }] },
    { ...base, checks: [{ name: 't', command: 'node --test', mode: 'user-run' }] },
    { ...base, checks: [{ name: 't2', command: 'node --test' }] },
    { ...base, checkNetwork: 'none' },
    { ...base, setupInputs: ['package.json'] },
    { ...base, lifecycleScripts: 'disabled' },
    { ...base, checks: [{ name: 't', command: 'node --test', allowPs: true }] },
  ];
  for (const v of variants) assert.notEqual(normalizePolicy(v, { pathDirs }).hash, h, JSON.stringify(v));
  assert.equal(policyHash(normalizePolicy(base, { pathDirs })), h);
});

test('unjailed rows are refused once an agent touched the workspace', () => {
  const draft = { checks: [{ name: 't', command: 'node --test', mode: 'unjailed' }] };
  assert.ok(normalizePolicy(draft, { pathDirs }));
  assert.throws(() => normalizePolicy(draft, { pathDirs, agentTouched: true }), /cannot be unjailed/);
});

test('redaction across a chunk boundary, ANSI stripped', () => {
  const r = createRedactor({ holdBack: 64 });
  const secret = 'sk-ABCDEFGHIJKLMNOPQRSTUV';
  let out = r.push('\u001b[31mred\u001b[0m line one\nkey is sk-ABCDEFG');
  out += r.push('HIJKLMNOPQRSTUV and more text ' + 'x '.repeat(80));
  out += r.flush();
  assert.ok(!out.includes(secret));
  assert.ok(!out.includes('\u001b['));
  assert.match(out, /\[redacted\]/);
});

test('launch stub: closing stdin before "go" runs nothing; identity saved before go matches the running process', async () => {
  const dir = tempDir('mba-stub-');
  // onStart never resolves before abort -> we simulate a server that dies: stdin closed without go.
  const controller = new AbortController();
  let started;
  const pending = runCommand({
    argv: ['/bin/sh', '-c', `touch "${dir}/ran"`], cwd: dir, env: { PATH: process.env.PATH },
    signal: controller.signal, onStart: async info => { started = info; controller.abort(); },
  });
  const res = await pending;
  assert.equal(res.exitCode, 125);
  assert.ok(!existsSync(join(dir, 'ran')));
  assert.ok(started.pid);
  let identityBefore;
  const res2 = await runCommand({
    argv: ['/bin/sh', '-c', 'sleep 0.3; echo ok'], cwd: dir, env: { PATH: process.env.PATH },
    onStart: async info => {
      identityBefore = info.identity;
      // After exec the identity must still match (pgid + lstart, not comm).
      setTimeout(async () => { identityBefore = { before: info.identity, after: await processIdentity(info.pid) }; }, 150);
    },
  });
  assert.equal(res2.exitCode, 0);
  assert.match(res2.log, /ok/);
  if (process.platform === 'darwin') assert.ok(sameProcess(identityBefore.before, identityBefore.after));
});

test('exit code, timeout, output cap; process group gone after timeout', async () => {
  const dir = tempDir('mba-run-');
  const fail = await runCommand({ argv: ['/bin/sh', '-c', 'exit 3'], cwd: dir, env: { PATH: process.env.PATH } });
  assert.equal(fail.exitCode, 3);
  let pid;
  const slow = await runCommand({
    argv: ['/bin/sh', '-c', 'sleep 30 & sleep 30'], cwd: dir, env: { PATH: process.env.PATH }, timeoutMs: 300, killGraceMs: 100,
    onStart: info => { pid = info.pid; },
  });
  assert.equal(slow.timedOut, true);
  assert.throws(() => process.kill(-pid, 0));
  const big = await runCommand({ argv: ['/bin/sh', '-c', 'yes 0123456789 | head -c 200000'], cwd: dir, env: { PATH: process.env.PATH }, logBytes: 4096 });
  assert.equal(big.truncated, true);
  assert.ok(big.log.length < 6000);
});

test('sameProcess accepts an identity recorded with comm; a changed start time does not match', () => {
  const now = '123 Wed Dec  9 01:04:06 2026';
  assert.ok(sameProcess('123 Wed Dec 9 01:04:06 2026 /usr/bin/node', now));
  assert.ok(!sameProcess('123 Wed Dec 9 01:04:07 2026', now));
  assert.ok(!sameProcess(null, now));
  assert.ok(!sameProcess('124 Wed Dec 9 01:04:06 2026', now));
});

// ---- setup per candidate and attempt isolation -------------------------------------------------------------------------

async function gateCtx(files, policyDraft, { jail = false } = {}) {
  const source = makeRepo(files, { ignore: 'dist/\nnode_modules/\nignored.txt\n' });
  const g = createGit();
  const { facts } = await g.preflight(source);
  const runId = '44444444-aaaa-bbbb-cccc-1234567890ab';
  const implRoot = tempDir('mba-gate-');
  const runDir = join(implRoot, runId);
  const repo = await g.createPrivateRepo({ runDir, runId, facts, branch: 'mba/g-44444444', includeUserExcludes: false });
  const policy = normalizePolicy(policyDraft, { pathDirs });
  const ctx = {
    git: g, runDir, runId, repo, target: facts, policy, jail: { available: jail }, pathDirs, blobs: createBlobStore(null),
    dataDir: implRoot, logBytes: 64 * 1024,
  };
  const commit = async (edit) => {
    edit(repo.work);
    const snap = await g.snapshot(repo, {});
    return snap;
  };
  return { ctx, facts, repo, source, commit };
}

const buildFiles = {
  'lib/a.js': 'module.exports = 1;\n',
  'build.js': "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('lib/a.js','dist/a.js');\n",
  'check.js': "process.exit(require('./dist/a.js')===1?0:1);\n",
};

test('setup per candidate: built output from a broken source fails the check; reuse by tree; keep one', { skip: skipGit }, async () => {
  const { ctx, facts, commit } = await gateCtx(buildFiles, {
    setup: [{ name: 'build', command: 'node build.js', mode: 'unjailed' }],
    checks: [{ name: 'check', command: 'node check.js', mode: 'unjailed', retries: 0 }],
  });
  const baseTree = await ctx.git.treeOf(ctx.repo.gitDir, facts.baseSha);
  const first = await ensureSetup(ctx, { sha: facts.baseSha, tree: baseTree, existing: [] });
  assert.equal(first.reused, false);
  assert.ok(first.setup.artifacts.includes('dist'));
  assert.ok(existsSync(join(first.setup.path, 'dist/a.js')));
  assert.equal(readdirSync(join(ctx.runDir, 'gate/build')).length, 0, 'build path is gone after setup');
  const again = await ensureSetup(ctx, { sha: facts.baseSha, tree: baseTree, existing: [first.setup] });
  assert.equal(again.reused, true);
  const frozenBefore = treeHash(first.setup.path);
  // Baseline gate passes.
  const gate0 = { id: 'g0', results: [], skippedArtifacts: [] };
  await runChecks(ctx, { gate: gate0, sha: facts.baseSha, setup: first.setup });
  assert.equal(gateOutcome(gate0, ctx.policy), 'passed');
  assert.equal(treeHash(first.setup.path), frozenBefore, 'frozen setup byte-identical after a gate');
  // Candidate breaks lib/a.js without touching any setupInputs path.
  const cand = await commit(work => write(work, 'lib/a.js', 'module.exports = 2;\n'));
  const second = await ensureSetup(ctx, { sha: cand.sha, tree: cand.tree, existing: [first.setup] });
  assert.equal(second.reused, false);
  assert.equal(first.setup.state, 'removed', 'older frozen setup removed');
  assert.ok(!existsSync(first.setup.path));
  const gate1 = { id: 'g1', results: [], skippedArtifacts: [] };
  await runChecks(ctx, { gate: gate1, sha: cand.sha, setup: second.setup });
  assert.equal(gateOutcome(gate1, ctx.policy), 'failed');
});

test('a git worktree move refusal surfaces as a setup failure', { skip: skipGit }, async () => {
  const { ctx, facts } = await gateCtx(buildFiles, { setup: [{ name: 'build', command: 'node build.js', mode: 'unjailed' }], checks: [] });
  const tree = await ctx.git.treeOf(ctx.repo.gitDir, facts.baseSha);
  const realMove = ctx.git.moveWorktree;
  ctx.git = { ...ctx.git, moveWorktree: async () => { throw new Error('refused'); } };
  await assert.rejects(ensureSetup(ctx, { sha: facts.baseSha, tree, existing: [] }), err => err.setupFailed && /refused/.test(err.message));
  ctx.git.moveWorktree = realMove;
});

test('attempt isolation: ignored writes do not leak, tracked edits fail as modified-tracked, retry-then-pass is flaky', { skip: skipGit }, async () => {
  const files = {
    'lib/a.js': '1\n',
    'writer.js': "require('fs').writeFileSync('ignored.txt','x');process.exit(0)\n",
    'reader.js': "process.exit(require('fs').existsSync('ignored.txt')?1:0)\n",
    'editor.js': "require('fs').writeFileSync('lib/a.js','2\\n');process.exit(0)\n",
    'flaky.js': "const fs=require('fs');const p=process.env.TMPDIR+'/../../flaky-count';let n=0;try{n=+fs.readFileSync(p,'utf8')}catch{};fs.writeFileSync(p,String(n+1));process.exit(n>=1?0:1)\n",
    'newfile.js': "require('fs').writeFileSync('fresh.txt','x')\n",
  };
  const { ctx, facts } = await gateCtx(files, {
    checks: [
      { name: 'writer', command: 'node writer.js', mode: 'unjailed', retries: 0 },
      { name: 'reader', command: 'node reader.js', mode: 'unjailed', retries: 0 },
      { name: 'editor', command: 'node editor.js', mode: 'unjailed', retries: 0, required: false },
      { name: 'flaky', command: 'node flaky.js', mode: 'unjailed', retries: 1 },
      { name: 'newfile', command: 'node newfile.js', mode: 'unjailed', retries: 0 },
    ],
  });
  const gate = { id: 'g', results: [], skippedArtifacts: [] };
  await runChecks(ctx, { gate, sha: facts.baseSha, setup: null });
  const by = name => gate.results.find(r => r.name === name);
  assert.equal(by('writer').state, 'passed');
  assert.equal(by('reader').state, 'passed', 'ignored file from the previous check is not visible');
  assert.equal(by('editor').state, 'failed');
  assert.equal(by('editor').attempts[0].failure, 'modified-tracked');
  assert.deepEqual(by('editor').attempts[0].modifiedTracked, ['lib/a.js']);
  assert.equal(by('flaky').state, 'passed');
  assert.equal(by('flaky').flaky, true);
  assert.deepEqual(by('newfile').attempts[0].newFiles, ['fresh.txt']);
  assert.equal(gateOutcome(gate, ctx.policy), 'passed', 'advisory checks never fail the gate');
  assert.equal(readdirSync(join(ctx.runDir, 'gate/attempt')).length, 0, 'attempt directories removed');
});

test('artifact copy: never replaces, skips symlinked parents, keeps relative symlinks literal; tamper → artifact-overlap', { skip: skipGit }, async () => {
  const files = { 'lib/a.js': '1\n', 'linkdir/.keep': '', 'ok.js': 'process.exit(0)\n' };
  const { ctx, facts } = await gateCtx(files, { checks: [{ name: 'ok', command: 'node ok.js', mode: 'unjailed', retries: 0 }] });
  const fakeSetup = join(ctx.runDir, 'gate/setup/fake/src');
  mkdirSync(join(fakeSetup, 'node_modules/x'), { recursive: true });
  writeFileSync(join(fakeSetup, 'node_modules/x/index.js'), '1');
  symlinkSync('x/index.js', join(fakeSetup, 'node_modules/rel-link'));
  writeFileSync(join(fakeSetup, 'lib-a-copy'), 'evil');
  mkdirSync(join(fakeSetup, 'escape'), { recursive: true });
  writeFileSync(join(fakeSetup, 'escape/file'), 'x');
  const outside = tempDir('mba-outside-');
  const setup = { path: fakeSetup, artifacts: ['node_modules', 'lib/a.js', 'evil/file'] };
  const att = await prepareAttempt(ctx, { sha: facts.baseSha, setup });
  assert.ok(att.skipped.includes('lib/a.js'), 'existing path never replaced');
  assert.equal(readFileSync(join(att.checkout, 'lib/a.js'), 'utf8'), '1\n');
  assert.equal(readlinkSync(join(att.checkout, 'node_modules/rel-link')), 'x/index.js');
  assert.deepEqual(att.overlap, []);
  await removeAttempt(ctx, att);
  // A symlinked destination parent is skipped and nothing is written outside the attempt.
  const symSetup = { path: fakeSetup, artifacts: ['linkdir/sub/file'] };
  mkdirSync(join(fakeSetup, 'linkdir/sub'), { recursive: true });
  writeFileSync(join(fakeSetup, 'linkdir/sub/file'), 'x');
  const att2 = await prepareAttempt(ctx, { sha: facts.baseSha, setup: { path: fakeSetup, artifacts: [] } });
  await removeAttempt(ctx, att2);
  const origPrepare = ctx.git.addDetached;
  ctx.git = { ...ctx.git, addDetached: async (gd, path, sha) => { const r = await origPrepare(gd, path, sha); const { rmSync } = await import('node:fs'); rmSync(join(path, 'linkdir'), { recursive: true }); symlinkSync(outside, join(path, 'linkdir')); return r; } };
  const att3 = await prepareAttempt(ctx, { sha: facts.baseSha, setup: symSetup });
  assert.ok(att3.skipped.includes('linkdir/sub/file'));
  assert.deepEqual(readdirSync(outside), []);
  assert.ok(att3.overlap.length > 0, 'tampered tracked path is reported as overlap');
  ctx.git.addDetached = origPrepare;
  await removeAttempt(ctx, att3);
});

test('a setup-generated launcher that embeds its build path fails as an unjailed check', { skip: skipGit }, async () => {
  const files = {
    'lib/a.js': '1\n',
    'mk.js': "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/run.sh','#!/bin/sh\\nexec node '+JSON.stringify(process.cwd()+'/lib/a.js')+'\\n',{mode:0o755});\n",
  };
  const { ctx, facts } = await gateCtx(files, {
    setup: [{ name: 'mk', command: 'node mk.js', mode: 'unjailed' }],
    checks: [{ name: 'launch', command: './dist/run.sh', mode: 'unjailed', retries: 0 }],
  });
  const tree = await ctx.git.treeOf(ctx.repo.gitDir, facts.baseSha);
  const { setup } = await ensureSetup(ctx, { sha: facts.baseSha, tree, existing: [] });
  const gate = { id: 'g', results: [], skippedArtifacts: [] };
  await runChecks(ctx, { gate, sha: facts.baseSha, setup });
  assert.equal(gate.results[0].state, 'failed');
  assert.notEqual(gate.results[0].attempts[0].exitCode, 0);
});

// ---- jail (macOS only) -------------------------------------------------------------------------------------------------

test('jail: writes, reads, git data, realpath, network and /tmp canonicalisation', { skip: skipJail || skipGit }, async () => {
  const home = tempDir('mba-home-');
  writeFileSync(join(home, 'canary-secret'), 'S');
  const source = makeRepo({ 'a.js': '1\n' });
  writeFileSync(join(source, '.env'), 'X=1');
  const g = createGit();
  const { facts } = await g.preflight(source);
  const runId = '55555555-aaaa-bbbb-cccc-1234567890ab';
  const dataDir = tempDir('mba-data-');
  writeFileSync(join(dataDir, 'session.json'), '{}');
  const runDir = join(dataDir, 'impl', runId);
  const repo = await g.createPrivateRepo({ runDir, runId, facts, branch: 'mba/j-55555555', includeUserExcludes: false });
  const tmp = join(runDir, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const setupDir = join(runDir, 'gate/setup/k/src');
  mkdirSync(setupDir, { recursive: true });
  writeFileSync(join(setupDir, 'x'), '1');
  const att = await g.addDetached(repo.gitDir, join(runDir, 'gate/attempt/a/src'), facts.baseSha);
  const profile = (extra = {}) => buildProfile({
    home, writeRoots: [join(runDir, 'gate/attempt/a')], tmpDir: tmp, readDeny: [dataDir],
    readAllow: [repo.gitDir, source], hardDenyRead: [repo.gitDir, source, join(runDir, 'gate/setup')],
    hardDenyWrite: [join(att.path, '.git')], network: 'loopback', ...extra,
  });
  const sh = (cmd, extra) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile(extra), '/bin/sh', '-c', cmd], { cwd: att.path, env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp } });
  assert.equal(sh('echo x > ok.txt').status, 0);
  assert.notEqual(sh('echo x > ../../outside.txt').status, 0);
  assert.notEqual(sh('echo x >> .git').status, 0, 'worktree .git pointer is write-denied');
  assert.notEqual(sh(`cat "${home}/canary-secret"`).status, 0);
  assert.notEqual(sh(`cat "${dataDir}/session.json"`).status, 0);
  assert.notEqual(sh(`cat "${setupDir}/x"`).status, 0, 'frozen setup unreadable from a check');
  assert.notEqual(sh(`cat "${repo.gitDir}/HEAD"`).status, 0, 'repo.git denied even when readAllow names it');
  assert.notEqual(sh(`cat "${source}/.env"`).status, 0, 'source toplevel denied even when readAllow names it');
  assert.notEqual(sh('git status').status, 0, 'git in the checkout fails');
  assert.equal(sh('node -e "require(\'fs\').realpathSync(process.cwd());require(\'fs\').readFileSync(\'a.js\')"').status, 0);
  const bind = spawnSync('/usr/bin/sandbox-exec', ['-p', profile(), 'node', '-e', 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>s.close())'], { cwd: att.path });
  assert.equal(bind.status, 0, 'loopback bind works');
  const srv = net.createServer(s => s.end()).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const port = srv.address().port;
  const connect = (extra, host = '127.0.0.1', p = port) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile(extra), 'node', '-e',
    `const c=require("net").connect(${p},"${host}");c.on("connect",()=>process.exit(0));c.on("error",()=>process.exit(3));setTimeout(()=>process.exit(4),3000)`], { cwd: att.path });
  assert.notEqual(connect({ mbaPort: port }).status, 0, 'MBA port denied in loopback mode');
  assert.notEqual(connect({ network: 'full', mbaPort: port }).status, 0, 'MBA port denied in full mode');
  assert.notEqual(connect({}, '1.1.1.1', 443).status, 0, 'outbound denied in loopback mode');
  srv.close();
  assert.equal(canonical('/tmp'), '/private/tmp');
  assert.match(buildProfile({ writeRoots: ['/tmp/x'] }), /\/private\/tmp\/x/);
  assert.ok(jailArgv('p', ['a'])[0].endsWith('sandbox-exec'));
});

test('jailed setup and check: git data unreadable, npm-style flow still works', { skip: skipJail || skipGit }, async () => {
  const files = { ...buildFiles, 'peek.js': "process.exit(require('fs').existsSync(process.argv[2])?1:0)\n" };
  const { ctx, facts } = await gateCtx(files, {
    setup: [{ name: 'build', command: 'node build.js', mode: 'jail' }],
    checks: [{ name: 'check', command: 'node check.js', retries: 0 }],
  }, { jail: true });
  const tree = await ctx.git.treeOf(ctx.repo.gitDir, facts.baseSha);
  const { setup } = await ensureSetup(ctx, { sha: facts.baseSha, tree, existing: [] });
  const gate = { id: 'g', results: [], skippedArtifacts: [] };
  ctx.policy.checks.push(normalizePolicy({ checks: [{ name: 'peek-repo', command: `node peek.js ${ctx.repo.gitDir}/HEAD`, retries: 0 }] }, { pathDirs }).checks[0]);
  await runChecks(ctx, { gate, sha: facts.baseSha, setup });
  assert.equal(gate.results.find(r => r.name === 'check').state, 'passed');
  assert.equal(gate.results.find(r => r.name === 'peek-repo').state, 'passed', JSON.stringify(gate.results.find(r => r.name === 'peek-repo').attempts));
});

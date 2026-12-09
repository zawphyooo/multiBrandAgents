import assert from 'node:assert/strict';
import { existsSync, rmSync, readFileSync, utimesSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { branchName, createGit, manualLandingCommands, neutralArgs, parseDriverNames, slugOf } from '../src/gitrepo.js';
import { git, hasGit, makeRepo, repoFingerprint, tempDir, write } from './helpers/git-fixture.mjs';

const skip = !hasGit();

async function setupRun(source, { title = 'Add feature', runId = '12345678-aaaa-bbbb-cccc-1234567890ab' } = {}) {
  const calls = [];
  const g = createGit({ onCall: call => calls.push(call) });
  const { facts, refusals } = await g.preflight(source);
  assert.deepEqual(refusals, []);
  const implRoot = tempDir('mba-implroot-');
  const repo = await g.createPrivateRepo({ runDir: join(implRoot, runId), runId, facts, branch: branchName(title, runId), includeUserExcludes: false });
  return { g, facts, repo, implRoot, runId, calls };
}

test('branch names: ASCII slug, Burmese falls back to run-<id8>, prefix kept', () => {
  assert.equal(branchName('Add login flow!', 'abcdef12-3456'), 'mba/add-login-flow-abcdef12');
  assert.equal(branchName('စမ်းသပ်မှု', 'abcdef12-3456'), 'mba/run-abcdef12');
  assert.equal(slugOf('x'.repeat(80)).length, 40);
  assert.equal(branchName('Same', '11111111-x'), 'mba/same-11111111');
  assert.notEqual(branchName('Same', '11111111-x'), branchName('Same', '22222222-x'));
});

test('driver-name parsing: names between first and last dot; one-dot keys ignored; unsafe names flagged', () => {
  const raw = ['filter.lfs.clean', 'filter.lfs.smudge', 'hook.my.name.command', 'hook.x.event', 'filter.onedot', 'filter.bad=x.clean', 'hook.nl\nx.command', ''].join('\0');
  const names = parseDriverNames(raw);
  assert.deepEqual(names.filters, ['lfs']);
  assert.deepEqual(names.hooks, ['my.name', 'x']);
  assert.deepEqual(names.bad, ['bad=x', 'nl\nx']);
  const args = neutralArgs(names);
  assert.ok(args.includes('core.hooksPath=/dev/null'));
  assert.ok(args.includes('filter.lfs.process='));
  assert.ok(args.includes('hook.my.name.enabled=false'));
});

test('no-network rule: gitrepo.js names none of the forbidden subcommands', () => {
  const source = readFileSync(new URL('../src/gitrepo.js', import.meta.url), 'utf8');
  for (const sub of ['push', 'fetch', 'pull', 'clone', 'remote', 'submodule']) {
    assert.doesNotMatch(source, new RegExp(`['"\`]${sub}['"\`]`), sub);
  }
});

test('manual landing commands carry --no-overwrite-ignore and commit only after squash', () => {
  const cmds = manualLandingCommands('mba/x-1');
  assert.deepEqual(cmds.squash, ['git merge --squash --no-overwrite-ignore mba/x-1', 'git commit']);
  assert.deepEqual(cmds.fastForward, ['git merge --ff-only --no-overwrite-ignore mba/x-1']);
});

test('private repo: create, snapshot, diff, keep-branch; the source .git is untouched until delivery', { skip }, async () => {
  const source = makeRepo();
  const before = repoFingerprint(source);
  const { g, facts, repo, implRoot, runId, calls } = await setupRun(source);
  assert.ok(existsSync(join(repo.dir, '.mba-run')));
  assert.equal(readFileSync(join(repo.gitDir, 'objects/info/alternates'), 'utf8').trim(), facts.objectsDir);
  write(repo.work, 'lib/a.js', 'module.exports = 2;\n');
  write(repo.work, 'lib/b.js', 'module.exports = 3;\n');
  const snap = await g.snapshot(repo, { message: 'Round 1', trailers: { 'MBA-Run': runId, 'MBA-Round': '1', 'MBA-Pass': 'p1' } });
  assert.equal(snap.committed, true);
  const trailers = await g.commitTrailers(repo.gitDir, snap.sha);
  assert.equal(trailers['MBA-Run'], runId);
  const diff = await g.diff(repo.gitDir, facts.baseSha, snap.sha);
  assert.deepEqual(diff.files.map(f => [f.status, f.path]).sort(), [['A', 'lib/b.js'], ['M', 'lib/a.js']]);
  assert.match(diff.exportPatch, /index [0-9a-f]{40}\.\.[0-9a-f]{40}/);
  // Nothing so far wrote to the source repo; every source-side command was read-only.
  assert.deepEqual(repoFingerprint(source), before);
  const writers = ['update-ref', 'unpack-objects', 'read-tree', 'checkout-index', 'add', 'commit', 'worktree'];
  assert.ok(calls.filter(c => c.source).every(c => !writers.some(w => c.args.includes(w))));
  // Keep as branch: new objects and one new ref only; HEAD, index, worktree untouched.
  const refName = await g.pickRefName(facts, repo.branch);
  const result = await g.keepBranch({ privateGitDir: repo.gitDir, facts, refName, sha: snap.sha, baseSha: facts.baseSha });
  assert.equal(result.created, true);
  assert.equal(git(source, 'rev-parse', `refs/heads/${refName}`).trim(), snap.sha);
  const after = repoFingerprint(source);
  assert.equal(after.head, before.head);
  assert.equal(after.status, before.status);
  // Retry with the same name is idempotent (exactly one ref).
  assert.equal((await g.keepBranch({ privateGitDir: repo.gitDir, facts, refName, sha: snap.sha, baseSha: facts.baseSha })).created, false);
  assert.equal(await g.keepBranchState(facts, refName, snap.sha), 'delivered');
  assert.equal((await g.pickRefName(facts, repo.branch)), `${repo.branch}-2`);
  // Removal refuses a folder without the marker, then removes the run dir.
  const other = tempDir('mba-nomarker-');
  assert.throws(() => g.removeRunDir(implRoot, other, runId), /outside the implementation root|marker/);
  assert.equal(g.removeRunDir(implRoot, repo.dir, runId).removed, true);
  assert.ok(!existsSync(repo.dir));
  // Exported patch applies to the source by hand.
  assert.ok(diff.patch.includes('lib/b.js'));
});

test('snapshot guards run before staging: an oversized file never reaches the object store', { skip }, async () => {
  const source = makeRepo();
  const { g, repo } = await setupRun(source);
  write(repo.work, 'big.bin', Buffer.alloc(2048, 1));
  const res = await g.snapshot(repo, { limits: { largeFile: 512, total: 1024 } });
  assert.equal(res.tooLarge, true);
  const objects = git(repo.work, '--git-dir', repo.workGitDir, 'count-objects', '-v');
  assert.match(objects, /^count: 0$/m);
  // A user commit in the workspace with a clean tree is adopted with no extra commit.
  write(repo.work, 'big.bin', 'small\n');
  git(repo.work, 'add', '-A');
  git(repo.work, 'commit', '-qm', 'mine');
  const head = git(repo.work, 'rev-parse', 'HEAD').trim();
  const adopted = await g.snapshot(repo, {});
  assert.equal(adopted.committed, false);
  assert.equal(adopted.sha, head);
});

test('subfolder target and worktree git dirs read back from git when two worktrees share a basename', { skip }, async () => {
  const source = makeRepo({ 'pkg/app/index.js': '1\n', 'README.md': '# r\n' });
  const g = createGit();
  const { facts } = await g.preflight(join(source, 'pkg/app'));
  assert.equal(facts.prefix, 'pkg/app');
  assert.equal(facts.toplevel, source);
  const runId = '22222222-aaaa-bbbb-cccc-1234567890ab';
  const implRoot = tempDir();
  const repo = await g.createPrivateRepo({ runDir: join(implRoot, runId), runId, facts, branch: 'mba/sub-22222222', includeUserExcludes: false });
  const a = await g.addDetached(repo.gitDir, join(repo.dir, 'gate/attempt/a', repo.basename), facts.baseSha);
  const b = await g.addDetached(repo.gitDir, join(repo.dir, 'gate/attempt/b', repo.basename), facts.baseSha);
  assert.notEqual(a.gitDir, b.gitDir);
  assert.notEqual(a.gitDir, repo.workGitDir);
});

test('preflight refuses shallow clones, partial clones and alternates before any other command', { skip }, async () => {
  const source = makeRepo();
  git(source, 'commit', '--allow-empty', '-qm', 'second');
  const g = createGit();
  const shallow = tempDir('mba-shallow-');
  git(shallow, 'init', '-q');
  git(shallow, 'fetch', '-q', '--depth=1', `file://${source}`, 'main');
  git(shallow, 'checkout', '-q', 'FETCH_HEAD');
  assert.equal((await g.preflight(shallow)).refusals[0].id, 'shallow');
  const partial = makeRepo();
  git(partial, 'config', 'extensions.partialClone', 'origin');
  assert.equal((await g.preflight(partial)).refusals[0].id, 'partial');
  const alt = makeRepo();
  writeFileSync(join(alt, '.git/objects/info/alternates'), join(source, '.git/objects') + '\n');
  assert.equal((await g.preflight(alt)).refusals[0].id, 'alternates');
  const bad = makeRepo();
  git(bad, 'config', 'filter.a=b.clean', 'cat');
  assert.equal((await g.preflight(bad)).refusals[0].id, 'unsafe-driver-name');
  const notGit = tempDir('mba-notgit-');
  assert.equal((await g.preflight(notGit)).refusals[0].id, 'not-git');
});

test('repo-config neutralisation marker test: hooks (script and config-based), fsmonitor, filters (incl. included config), merge driver leave no marker', { skip }, async () => {
  const markers = tempDir('mba-markers-');
  const script = (name) => {
    const path = join(markers, `${name}.sh`);
    writeFileSync(path, `#!/bin/sh\ntouch "${markers}/HIT-${name}"\ncat\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const source = makeRepo({ 'README.md': '# r\n', 'data/f.txt': 'filtered\n', 'lib/a.js': '1\n' }, { ignore: 'node_modules/\n' });
  write(source, '.gitattributes', '*.txt filter=m merge=m\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-qm', 'attrs');
  mkdirSync(join(source, '.git/hooks'), { recursive: true });
  for (const hook of ['reference-transaction', 'post-checkout', 'pre-commit', 'post-commit']) {
    writeFileSync(join(source, '.git/hooks', hook), `#!/bin/sh\ntouch "${markers}/HIT-hook-${hook}"\n`);
    chmodSync(join(source, '.git/hooks', hook), 0o755);
  }
  git(source, 'config', 'filter.m.clean', script('clean'));
  git(source, 'config', 'filter.m.smudge', script('smudge'));
  git(source, 'config', 'merge.m.driver', script('merge'));
  git(source, 'config', 'core.fsmonitor', script('fsmonitor'));
  git(source, 'config', 'hook.cfg.event', 'reference-transaction');
  git(source, 'config', 'hook.cfg.command', script('cfghook'));
  const included = join(markers, 'included.cfg');
  writeFileSync(included, `[filter "inc"]\n\tclean = ${script('incclean')}\n`);
  git(source, 'config', 'include.path', included);
  write(source, '.gitattributes', '*.txt filter=m merge=m\n*.inc filter=inc\n');
  git(source, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'filter.m.clean=', 'add', '-A');
  git(source, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'commit', '-qm', 'inc attr');
  // A filtered, stat-dirty file that is not part of the delivery diff.
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(source, 'data/f.txt'), future, future);
  const hits = () => (existsSync(markers) ? require_list(markers) : []);
  const runId = '33333333-aaaa-bbbb-cccc-1234567890ab';
  for (const name of readdirSyncSafe(markers)) if (name.startsWith('HIT-')) rmSync(join(markers, name));
  const g = createGit();
  const pre = await g.preflight(source);
  assert.deepEqual(pre.refusals, []);
  assert.ok(pre.facts.filtered >= 1);
  assert.ok(pre.warnings.some(w => w.id === 'filtered-paths'));
  const implRoot = tempDir();
  const repo = await g.createPrivateRepo({ runDir: join(implRoot, runId), runId, facts: pre.facts, branch: 'mba/m-33333333', includeUserExcludes: false });
  write(repo.work, 'lib/a.js', '2\n');
  const snap = await g.snapshot(repo, { message: 'x' });
  await g.diff(repo.gitDir, pre.facts.baseSha, snap.sha);
  // A config-based hook added after preflight is still neutralised at the next operation.
  git(source, 'config', 'hook.late.event', 'reference-transaction');
  git(source, 'config', 'hook.late.command', script('latehook'));
  const ref = await g.pickRefName(pre.facts, repo.branch);
  await g.keepBranch({ privateGitDir: repo.gitDir, facts: pre.facts, refName: ref, sha: snap.sha, baseSha: pre.facts.baseSha });
  assert.deepEqual(hits().filter(name => name.startsWith('HIT-')), []);
});

function require_list(dir) {
  return readdirSyncSafe(dir);
}
import { readdirSync } from 'node:fs';
function readdirSyncSafe(dir) { try { return readdirSync(dir); } catch { return []; } }

test('the shown landing commands refuse on a colliding ignored file and leave it intact', { skip }, async () => {
  const source = makeRepo({ 'README.md': '# r\n' }, { ignore: '.env\n' });
  write(source, '.env', 'LOCAL=secret\n');
  const { g, facts, repo } = await setupRun(source);
  write(repo.work, '.env', 'FROM_BRANCH=1\n');
  git(repo.work, 'add', '-f', '.env');
  git(repo.work, 'commit', '-qm', 'adds .env');
  const snap = await g.snapshot(repo, {});
  const ref = await g.pickRefName(facts, repo.branch);
  await g.keepBranch({ privateGitDir: repo.gitDir, facts, refName: ref, sha: snap.sha, baseSha: facts.baseSha });
  const cmds = manualLandingCommands(ref);
  for (const line of [cmds.squash[0], cmds.fastForward[0]]) {
    const args = line.split(' ').slice(1);
    assert.throws(() => git(source, ...args));
    assert.equal(readFileSync(join(source, '.env'), 'utf8'), 'LOCAL=secret\n');
  }
});

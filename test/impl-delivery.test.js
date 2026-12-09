// Phases 4, 5 and 7 (plan §19): update onto latest, folder review, in-app merge with lock-first landing and recovery,
// apply as uncommitted changes. Throwaway repos only; no provider calls (fake adapters).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git, hasGit, repoFingerprint } from './helpers/git-fixture.mjs';
import { makeHarness, settledReview, workspace } from './helpers/impl-harness.mjs';
import { folderCoverage, observedReads } from '../src/implement.js';
import { runLandingProbe } from '../src/landing-probe.js';

const skip = !hasGit();
const fix = run => writeFileSync(join(workspace(run), 'lib/a.js'), 'module.exports = 2;\n');

/** A run at awaiting-approval with a Manual implementer and a manual reviewer. */
async function approved(h, { files } = {}) {
  git(h.source, 'config', 'user.name', 'Tester');
  git(h.source, 'config', 'user.email', 't@example.com');
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  fix(r);
  for (const [rel, text] of Object.entries(files ?? {})) {
    mkdirSync(join(workspace(r), rel, '..'), { recursive: true });
    writeFileSync(join(workspace(r), rel), text);
  }
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['awaiting-approval']);
  return r;
}

test('update onto latest (clean): integration round gated and reviewed, baseSha advances, the user repo is untouched', { skip }, async () => {
  const h = makeHarness();
  let r = await approved(h);
  const oldBase = r.implement.target.baseSha;
  writeFileSync(join(h.source, 'README.md'), 'upstream\n');
  git(h.source, 'add', 'README.md');
  git(h.source, 'commit', '-qm', 'upstream change');
  const upstream = git(h.source, 'rev-parse', 'HEAD').trim();
  const before = repoFingerprint(h.source);
  const preview = await h.runner.impl.deliveryPreview(r.id);
  assert.equal(preview.targetMoved.head, upstream);
  assert.equal(preview.targetMoved.commits[0].subject, 'upstream change');
  assert.equal(preview.merge.available, false);
  assert.equal(preview.merge.refusals[0].id, 'target-moved');
  await h.runner.impl.resume(r.id, { decision: 'update-onto-latest', expectHead: upstream });
  r = await h.waitFor(r.id, ['waiting']);
  const round = r.implement.rounds.at(-1);
  assert.equal(round.kind, 'integration');
  assert.equal(round.passes[0].kind, 'integrate');
  assert.equal(round.gates.at(-1).state, 'passed', 'the integration candidate is gated');
  assert.equal(round.batches[0].kind, 'integration');
  assert.match(round.batches[0].reviews[0].request, /integration round/);
  assert.ok(round.diff.incremental, 'incremental patch since the last reviewed candidate');
  assert.equal(r.implement.target.baseSha, upstream);
  assert.equal(r.implement.counters.integrationRounds, 1);
  assert.equal(r.implement.evidence, undefined, 'evidence is incomplete until the integration batch settles');
  h.runner.import(r.id, settledReview());
  r = await h.waitFor(r.id, ['awaiting-approval']);
  assert.equal(r.implement.evidence.sha, round.passes[0].sha);
  assert.deepEqual(repoFingerprint(h.source), before, 'the update never wrote to the user repository');
  // The merged candidate has both parents and only the plan's change against the new base.
  const diff = await h.runner.impl.d.git.diff(r.implement.repo.gitDir, upstream, r.implement.evidence.sha);
  assert.deepEqual(diff.files.map(f => f.path), ['lib/a.js']);
  assert.notEqual(oldBase, upstream);
  const preview2 = await h.runner.impl.deliveryPreview(r.id);
  assert.equal(preview2.targetMoved, null);
  assert.equal(preview2.merge.available, true, JSON.stringify(preview2.merge.refusals));
});

test('update onto latest (conflict, Phase 7): a resolve-conflicts pass, then gate and an integration review on the resolved candidate', { skip }, async () => {
  const h = makeHarness();
  let r = await approved(h);
  writeFileSync(join(h.source, 'lib/a.js'), 'module.exports = 5;\n');
  git(h.source, 'commit', '-qam', 'conflicting upstream');
  const upstream = git(h.source, 'rev-parse', 'HEAD').trim();
  const before = repoFingerprint(h.source);
  await h.runner.impl.resume(r.id, { decision: 'update-onto-latest' });
  r = await h.waitFor(r.id, ['awaiting-changes']);
  assert.equal(r.implement.awaiting.passKind, 'resolve-conflicts');
  assert.match(r.implement.rounds.at(-1).passes[0].brief, /lib\/a\.js/);
  assert.match(readFileSync(join(workspace(r), 'lib/a.js'), 'utf8'), /<<<<<<<|>>>>>>>/);
  fix(r);
  await h.runner.impl.snapshot(r.id);
  r = await h.waitFor(r.id, ['waiting']);
  assert.equal(r.implement.target.baseSha, upstream);
  assert.equal(r.implement.rounds.at(-1).batches[0].kind, 'integration');
  const head = r.implement.rounds.at(-1).passes[0].sha;
  assert.equal(git(r.implement.repo.work, 'rev-list', '--parents', '-n', '1', head).trim().split(' ').length, 3, 'a merge commit');
  h.runner.import(r.id, settledReview());
  r = await h.waitFor(r.id, ['awaiting-approval']);
  assert.deepEqual(repoFingerprint(h.source), before);
});

test('folder review: refused without a folder-review canary; with one, the reviewer gets a read-only export without .git and a folder jail', { skip }, async () => {
  const { JAIL_REV } = await import('../src/jail.js');
  const canaries = [{ cli: 'claude', version: '2.0', profile: 'diff-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' }];
  const seen = [];
  const h = makeHarness({
    jail: true, cliVersion: async () => '2.0', settings: { canaries },
    adapter: async (provider, opts) => {
      seen.push({ provider, opts });
      const exportDir = opts.reviewExport;
      return { state: 'completed', text: settledReview(), toolEvents: exportDir ? [{ tool: 'Read', target: join(exportDir, 'lib/a.js') }] : [] };
    },
  });
  git(h.source, 'config', 'user.name', 'Tester');
  await assert.rejects(h.start({ reviewers: [{ provider: 'claude', access: 'folder' }], maxModelCalls: 5 }), /folder-review canary/);
  const pre = await h.runner.impl.preflight(h.planId, { folder: h.source });
  assert.equal(pre.reviewerChoices[0].folder.ok, false, 'api providers have no folder mode');
  canaries.push({ cli: 'claude', version: '2.0', profile: 'folder-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' });
  const { run } = await h.start({ reviewers: [{ provider: 'claude', access: 'folder' }], maxModelCalls: 5 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['awaiting-approval']);
  const call = seen.find(s => s.opts.profile === 'folder-review');
  assert.ok(call, 'launched with the folder-review profile');
  const dir = call.opts.reviewExport;
  assert.equal(dir, join(r.implement.repo.dir, 'review', r.implement.evidence.sha.slice(0, 12)));
  assert.ok(!existsSync(join(dir, '.git')), 'no .git in the export');
  assert.equal(readFileSync(join(dir, 'lib/a.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(statSync(join(dir, 'lib/a.js')).mode & 0o222, 0, 'export files are read-only');
  assert.match(call.opts.prompt, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const profile = call.opts.jail({ scratchDir: '/private/tmp/mba-scratch-x' });
  assert.match(profile, new RegExp(`deny file-read\\* file-test-existence \\(subpath "${r.implement.repo.gitDir}"\\)`));
  assert.match(profile, new RegExp(`deny file-read\\* file-test-existence \\(subpath "${h.source}"\\)`));
  assert.match(profile, new RegExp(`deny file-write\\* \\(subpath "${dir}"\\)`), 'the export is write-denied');
  assert.match(profile, new RegExp(`allow file-read\\* file-test-existence \\(subpath "${dir}"\\)`));
  // A version change makes folder access unavailable again.
  assert.equal(h.runner.impl.folderEligibility('claude', { claude: '2.1' }).ok, false);
});

test('coverage: only observed reads inside the export count; search tools do not', () => {
  const dir = '/x/review/abc';
  const reads = observedReads([
    { tool: 'Read', target: `${dir}/src/a.js` }, { tool: 'Grep', target: `${dir}/src/b.js` }, { tool: 'Read', target: '/etc/passwd' },
    { tool: 'command_execution', target: `/bin/zsh -lc cat ${dir}/src/c.js` }, { tool: 'view_file', target: `${dir}/../escape` },
  ], dir);
  assert.deepEqual([...reads].sort(), ['src/a.js', 'src/c.js']);
  const cov = folderCoverage({ level: 'partial', omitted: ['src/a.js', 'src/b.js'], inputBytes: 1 }, reads);
  assert.deepEqual(cov.omitted, ['src/b.js']);
  assert.equal(cov.level, 'partial');
  assert.equal(folderCoverage({ level: 'partial', omitted: ['src/a.js'] }, reads).level, 'full');
});

test('in-app merge: squash and keep-history land the gated tree; dirty and staged non-overlapping changes survive', { skip }, async () => {
  for (const style of ['squash', 'keep-history']) {
    const h = makeHarness();
    let r = await approved(h);
    writeFileSync(join(h.source, 'README.md'), 'dirty local\n');
    writeFileSync(join(h.source, 'notes.txt'), 'staged\n');
    git(h.source, 'add', 'notes.txt');
    const preview = await h.runner.impl.deliveryPreview(r.id);
    assert.equal(preview.merge.available, true, JSON.stringify(preview.merge.refusals));
    r = await h.runner.impl.deliver(r.id, { action: 'merge', expect: preview.expect, style, acknowledge: preview.merge.acknowledge });
    assert.equal(r.state, 'completed');
    assert.equal(r.implement.outcome, 'merged');
    assert.equal(git(h.source, 'rev-parse', 'HEAD^{tree}').trim(), r.implement.evidence.tree, 'landed tree = gated and reviewed tree');
    assert.equal(git(h.source, 'rev-parse', 'HEAD^1').trim(), preview.expect.targetHead);
    assert.equal(git(h.source, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, style === 'squash' ? 2 : 3);
    assert.equal(readFileSync(join(h.source, 'README.md'), 'utf8'), 'dirty local\n');
    assert.equal(git(h.source, 'diff', '--cached', '--name-only').trim(), 'notes.txt');
    assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 2;\n');
    assert.equal(r.implement.landing.undo, `git reset --keep ${preview.expect.targetHead}`);
    assert.equal(git(h.source, 'log', '-1', '--format=%an').trim(), 'Tester');
  }
});

test('in-app merge: each §11.2 precondition refuses on its own', { skip }, async () => {
  const cases = {
    'dirty-overlap': src => writeFileSync(join(src, 'lib/a.js'), 'module.exports = 9;\n'),
    'untracked-overlap': src => writeFileSync(join(src, 'lib/new.js'), 'mine\n'),
    'ignored-overlap': src => { writeFileSync(join(src, '.git', 'info', 'exclude'), 'lib/new.js\n'); writeFileSync(join(src, 'lib/new.js'), 'local build\n'); },
    'target-moved': src => { git(src, 'commit', '-q', '--allow-empty', '-m', 'moved'); },
    detached: src => { git(src, 'checkout', '-q', '--detach'); },
    operation: src => writeFileSync(join(src, '.git', 'MERGE_HEAD'), git(src, 'rev-parse', 'HEAD')),
    'lock-file': src => writeFileSync(join(src, '.git', 'index.lock'), ''),
    'filtered-path': src => { writeFileSync(join(src, '.git', 'info', 'attributes'), 'lib/a.js filter=lfs\n'); },
    probe: null,
  };
  for (const [id, mutate] of Object.entries(cases)) {
    const h = makeHarness({ landingProbe: async () => ({ go: id !== 'probe' }) });
    const r = await approved(h, { files: { 'lib/new.js': 'module.exports = "n";\n' } });
    mutate?.(h.source);
    const preview = await h.runner.impl.deliveryPreview(r.id);
    assert.equal(preview.merge.available, false, id);
    assert.ok(preview.merge.refusals.some(x => x.id === id), `${id}: ${JSON.stringify(preview.merge.refusals)}`);
    if (id === 'ignored-overlap') assert.equal(readFileSync(join(h.source, 'lib/new.js'), 'utf8'), 'local build\n');
  }
});

test('in-app merge: stale expect and missing acknowledgement refuse; nothing changes', { skip }, async () => {
  const h = makeHarness();
  const r = await approved(h, { files: { 'CLAUDE.md': '# instructions\n' } });
  const before = repoFingerprint(h.source);
  const preview = await h.runner.impl.deliveryPreview(r.id);
  assert.ok(preview.merge.acknowledge.includes('sensitive-paths'));
  await assert.rejects(h.runner.impl.deliver(r.id, { action: 'merge', expect: { ...preview.expect, batchId: 'b0' }, acknowledge: preview.merge.acknowledge }), e => e.status === 409);
  await assert.rejects(h.runner.impl.deliver(r.id, { action: 'merge', expect: preview.expect, acknowledge: [] }), /Acknowledge/);
  assert.deepEqual(repoFingerprint(h.source), before);
  assert.equal(h.runner.get(r.id).state, 'awaiting-approval');
});

test('in-app merge: a crash after each step is classified at reconcile; finish and roll back both end consistent; hooks leave no marker', { skip }, async () => {
  const expected = { journal: null, objects: null, 'index-lock': null, 'ref-lock': null, worktree: 'worktree-done', ref: 'ref-done', index: 'landed' };
  for (const [step, row] of Object.entries(expected)) {
    for (const direction of row && row !== 'landed' ? ['finish', 'rollback'] : ['none']) {
      let armed = true;
      const h = makeHarness({ landingFault: at => { if (armed && at === step) { armed = false; throw Object.assign(new Error('crash'), { crash: true }); } } });
      let r = await approved(h);
      // Both hook styles planted in the source repo.
      const marker = join(h.source, 'MARKER');
      writeFileSync(join(h.source, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch ${marker}\n`);
      writeFileSync(join(h.source, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(join(h.source, '.git', 'hooks', 'reference-transaction'), 0o755);
      chmodSync(join(h.source, '.git', 'hooks', 'post-checkout'), 0o755);
      git(h.source, 'config', 'hook.mark.event', 'reference-transaction');
      git(h.source, 'config', 'hook.mark.command', `touch ${marker}`);
      const base = git(h.source, 'rev-parse', 'HEAD').trim();
      const preview = await h.runner.impl.deliveryPreview(r.id);
      await assert.rejects(h.runner.impl.deliver(r.id, { action: 'merge', expect: preview.expect, acknowledge: preview.merge.acknowledge }), /crash/);
      r = h.runner.get(r.id);
      assert.equal(r.implement.journal?.data?.action, 'merge');
      await h.runner.impl.reconcile(r);
      r = h.runner.get(r.id);
      if (!row) {
        assert.equal(r.state, 'awaiting-approval', step);
        assert.equal(git(h.source, 'rev-parse', 'HEAD').trim(), base);
        assert.ok(!existsSync(join(h.source, '.git', 'index.lock')), 'the app removed its own lock');
      } else if (row === 'landed') {
        assert.equal(r.implement.outcome, 'merged', step);
      } else {
        assert.equal(r.state, 'held', step);
        assert.equal(r.implement.hold.kind, 'delivery-interrupted');
        assert.equal(r.implement.hold.detail.row, row);
        r = await h.runner.impl.resume(r.id, { decision: direction });
        r = h.runner.get(r.id);
        if (direction === 'finish') {
          assert.equal(r.implement.outcome, 'merged', `${step} finish`);
          assert.equal(git(h.source, 'rev-parse', 'HEAD^{tree}').trim(), r.implement.evidence.tree);
        } else {
          assert.equal(r.state, 'awaiting-approval', `${step} rollback`);
          assert.equal(git(h.source, 'rev-parse', 'HEAD').trim(), base);
          assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 1;\n');
        }
      }
      assert.equal(git(h.source, 'diff', '--name-only').trim(), '', `${step}/${direction}: clean working tree`);
      assert.equal(git(h.source, 'diff', '--cached', '--name-only').trim(), '', `${step}/${direction}: clean index`);
      assert.ok(!existsSync(marker), `${step}/${direction}: no hook ran`);
    }
  }
});

test('apply as uncommitted changes (Phase 7): git apply --check refuses a conflicting tree; success leaves changes unstaged', { skip }, async () => {
  const h = makeHarness();
  let r = await approved(h);
  writeFileSync(join(h.source, 'lib/a.js'), 'module.exports = 7;\n');
  const preview = await h.runner.impl.deliveryPreview(r.id);
  await assert.rejects(h.runner.impl.deliver(r.id, { action: 'apply', expect: preview.expect }), e => e.status === 409);
  assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 7;\n');
  git(h.source, 'checkout', '--', 'lib/a.js');
  const head = git(h.source, 'rev-parse', 'HEAD').trim();
  r = await h.runner.impl.deliver(r.id, { action: 'apply', expect: preview.expect });
  assert.equal(r.implement.outcome, 'applied');
  assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(git(h.source, 'rev-parse', 'HEAD').trim(), head, 'nothing committed');
  assert.equal(git(h.source, 'diff', '--cached', '--name-only').trim(), '', 'nothing staged');
});

test('landing probe (files backend): every check passes on the installed git → in-app merge go', { skip }, async () => {
  const result = await runLandingProbe({ formats: ['files'] });
  assert.equal(result.go, true, result.results.filter(x => !x.ok).map(x => x.name).join('\n'));
});

test('storage (Phase 7): orphan folders are listed and removed only on request; folders in use are refused', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start();
  const r = await h.waitFor(run.id, ['awaiting-changes']);
  mkdirSync(join(h.implRoot, 'stale'), { recursive: true });
  writeFileSync(join(h.implRoot, 'stale', '.mba-run'), '00000000-0000-4000-8000-00000000dead\n');
  mkdirSync(join(h.implRoot, 'nomarker'), { recursive: true });
  const list = h.runner.impl.storage();
  const byName = Object.fromEntries(list.entries.map(e => [e.name, e.state]));
  assert.equal(byName[run.id], 'in-use');
  assert.equal(byName.stale, 'orphan');
  assert.equal(byName.nomarker, 'unknown');
  assert.throws(() => h.runner.impl.removeOrphan(run.id), e => e.status === 409);
  assert.throws(() => h.runner.impl.removeOrphan('nomarker'), /no run marker/);
  h.runner.impl.removeOrphan('stale');
  assert.ok(!existsSync(join(h.implRoot, 'stale')));
  assert.ok(existsSync(r.implement.repo.dir) && existsSync(join(h.implRoot, 'nomarker')));
});

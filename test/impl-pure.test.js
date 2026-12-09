import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBlobStore } from '../src/blobs.js';
import { parseReviewVerdict } from '../src/consensus.js';
import {
  buildCodeReviewPrompt, detectWarnings, estimateImplementCalls, evaluateEvidence, makeHold, parseCodeReview, splitPatch,
} from '../src/implement.js';
import { createSettingsStore, defaultSettings, implLimitSpecs, runLimitSpecs, validateSettings } from '../src/settings.js';

const good = (verdict = 'SETTLED', count = 0, body = 'None.') =>
  `# Code Review — Round 1 (R)\nVERDICT: ${verdict}\nBLOCKING_FINDINGS: ${count}\nSUMMARY: ok.\n\n## Blocking Findings\n${body}\n\n## Non-Blocking Suggestions\n- none\n`;

test('strict review validation rejects the lenient cases the planning parser accepts', () => {
  assert.equal(parseCodeReview(good()).ok, true);
  assert.equal(parseCodeReview(good('NEEDS_REVISION', 1, '- [High] a.js:1 bad')).verdict, 'NEEDS_REVISION');
  const ready = '# Review\n\nReady.\n\n## Blocking Findings\nNone.';
  assert.equal(parseReviewVerdict(ready).settled, true, 'planning parser stays lenient');
  assert.equal(parseCodeReview(ready).ok, false);
  assert.equal(parseCodeReview(good().replace('BLOCKING_FINDINGS: 0\n', '')).ok, false, 'missing count');
  assert.equal(parseCodeReview(good().replace('## Blocking Findings', '## Findings')).ok, false, 'missing section');
  assert.equal(parseCodeReview(good('SETTLED', 0, '- [High] a.js:2 broken')).ok, false, 'SETTLED with a [High] tag');
  assert.equal(parseCodeReview(good('SETTLED', 2)).ok, false, 'SETTLED with a non-zero count');
  assert.equal(parseCodeReview(good('SETTLED | NEEDS_REVISION')).ok, false, 'two tokens');
  assert.equal(parseCodeReview(good(), { omittedFiles: ['x.bin'] }).ok, false, 'unreviewed files required');
  assert.equal(parseCodeReview(good() + '\n## Unreviewed Files\n- x.bin\n', { omittedFiles: ['x.bin'] }).ok, true);
});

function implFixture() {
  return {
    policy: { rev: 1, checks: [{ name: 't', required: true }] },
    reviewers: [{ slotId: 'r1' }, { slotId: 'r2' }],
    rounds: [{
      round: 1,
      passes: [{ sha: 'c1', tree: 't1' }],
      gates: [{ id: 'g1', sha: 'c1', tree: 't1', policyRev: 1, state: 'passed' }],
      batches: [{ id: 'b1', sha: 'c1', gateId: 'g1', reviewerSet: ['r1', 'r2'], reviews: [
        { slotId: 'r1', state: 'completed', settled: true, coverage: { level: 'full' } },
        { slotId: 'r2', state: 'completed', settled: true, coverage: { level: 'partial' } },
      ] }],
    }],
  };
}

test('evidence rule: latest gate and latest batch only', () => {
  const impl = implFixture();
  const ok = evaluateEvidence(impl);
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.evidence, { sha: 'c1', tree: 't1', policyRev: 1, gateId: 'g1', batchId: 'b1' });
  // An older SETTLED batch at the same commit does not count after a newer NEEDS_REVISION batch.
  const newer = structuredClone(impl);
  newer.rounds[0].batches.push({ id: 'b2', sha: 'c1', gateId: 'g1', reviewerSet: ['r1', 'r2'], kind: 'rebuttal', reviews: [
    { slotId: 'r1', state: 'completed', settled: true }, { slotId: 'r2', state: 'completed', settled: false }] });
  assert.equal(evaluateEvidence(newer).reason, 'blocking-findings');
  // A batch tied to a superseded gate does not count.
  const regated = structuredClone(impl);
  regated.policy.rev = 2;
  regated.rounds[0].gates.push({ id: 'g2', sha: 'c1', tree: 't1', policyRev: 2, state: 'passed' });
  assert.equal(evaluateEvidence(regated).reason, 'batch-stale');
  // A stale policy revision on the gate.
  const stale = structuredClone(impl);
  stale.policy.rev = 2;
  assert.equal(evaluateEvidence(stale).reason, 'gate-stale');
  // A changed reviewer set does not count.
  const changed = structuredClone(impl);
  changed.reviewers.push({ slotId: 'r3' });
  assert.equal(evaluateEvidence(changed).reason, 'batch-stale');
  // Failing gate, no checks, stat-only coverage.
  const failing = structuredClone(impl);
  failing.rounds[0].gates[0].state = 'failed';
  assert.equal(evaluateEvidence(failing).reason, 'checks-failing');
  const none = structuredClone(impl);
  none.policy.checks = [{ name: 'adv', required: false }];
  assert.equal(evaluateEvidence(none).reason, 'no-checks');
  const statOnly = structuredClone(impl);
  statOnly.rounds[0].batches[0].reviews[0].coverage.level = 'stat-only';
  assert.equal(evaluateEvidence(statOnly).reason, 'partial-coverage');
});

test('request budgeting: section order, caps, omitted list and coverage', () => {
  const patch = ['src/a.js', 'test/a.test.js', 'package-lock.json', 'docs/x.md'].map(p => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+${'b'.repeat(p === 'docs/x.md' ? 9000 : 10)}\n`).join('');
  const files = ['src/a.js', 'test/a.test.js', 'package-lock.json', 'docs/x.md'].map(p => ({ path: p, status: 'M', added: 1, removed: 1 }));
  const out = buildCodeReviewPrompt({
    round: 1, reviewerLabel: 'R', planText: 'PLAN', diff: { files, stats: { files: 4, added: 4, removed: 4 }, patch },
    gate: { results: [{ name: 'ok', state: 'passed', mode: 'jail', attempts: [{ exitCode: 0, tail: 'fine' }] }, { name: 'bad', state: 'failed', mode: 'jail', attempts: [{ exitCode: 1, tail: 'boom' }] }] },
    budgetBytes: 7 * 1024,
  });
  const p = out.prompt;
  assert.ok(p.indexOf('Settled plan') < p.indexOf('Diff stat') && p.indexOf('Diff stat') < p.indexOf('Test gate results'));
  assert.ok(p.indexOf('### bad') < p.indexOf('### ok'), 'failing checks first');
  assert.ok(out.coverage.omitted.includes('package-lock.json'), 'lockfiles summarised');
  assert.ok(out.coverage.omitted.includes('docs/x.md'), 'over-budget docs omitted');
  assert.equal(out.coverage.level, 'partial');
  assert.ok(p.indexOf('src/a.js') < p.lastIndexOf('test/a.test.js'));
  assert.equal(splitPatch(patch).length, 4);
  const huge = buildCodeReviewPrompt({ round: 1, reviewerLabel: 'R', planText: 'x'.repeat(5000), diff: { files: [] }, budgetBytes: 8000 });
  assert.equal(huge.unsuitable, true);
});

test('warning detectors', () => {
  const files = [
    { path: 'CLAUDE.md', status: 'M' }, { path: 'package.json', status: 'M' }, { path: 'img.png', status: 'A', binary: true },
    { path: 'scripts/check.sh', status: 'M' }, { path: 'data/x.bin', status: 'M' },
  ];
  const policy = { checks: [{ argv: ['npm', 'test'], exeKind: 'bare' }, { argv: ['./scripts/check.sh'], exeKind: 'relative' }] };
  const w = detectWarnings({
    files, policy, patch: '+++ b/src/k.js\n+const key = "sk-ABCDEFGHIJKLMNOPQRSTUV";\n', notes: '', filteredPaths: ['data/x.bin'],
    snapshotWarnings: [{ id: 'symlink-escape', paths: ['l'] }, { id: 'large-file', paths: ['big'] }],
  });
  const ids = w.map(x => x.id).sort();
  assert.deepEqual(ids, ['binary-added', 'dependency-manifest-changed', 'filtered-path-changed', 'gate-definition-changed', 'large-file', 'possible-secret', 'sensitive-paths', 'symlink-escape']);
  assert.deepEqual(w.find(x => x.id === 'gate-definition-changed').paths.sort(), ['package.json', 'scripts/check.sh']);
});

test('estimate and holds', () => {
  assert.deepEqual(estimateImplementCalls({ implementer: 'claude', reviewers: [{}, {}, {}], maxRounds: 3, maxGateFixes: 2 }), { expected: 4, upper: 18 });
  assert.deepEqual(estimateImplementCalls({ implementer: 'manual', reviewers: [{ provider: 'manual' }, { provider: 'api:x' }] }), { expected: 1, upper: 3 });
  assert.ok(!makeHold('checks-failing', {}, { remove: ['fix'] }).options.includes('fix'));
});

test('settings: implementation defaults, bounds, unknown keys, omitted while default, one-time backup from both write paths', async () => {
  const d = defaultSettings();
  assert.equal(d.implementation.enabled, false);
  assert.ok(!Object.keys(runLimitSpecs).some(k => k in implLimitSpecs), 'implLimitSpecs is separate');
  assert.throws(() => validateSettings({ implementation: { nope: 1 } }), /Unknown setting "nope"/);
  assert.throws(() => validateSettings({ implementation: { limits: { implGateFixes: 9 } } }), /implGateFixes/);
  assert.throws(() => validateSettings({ implementation: { root: 'relative' } }), /absolute/);
  assert.throws(() => validateSettings({ implementation: { branchPrefix: '../x/' } }), /branchPrefix/);
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-impl-settings-'));
  const store = createSettingsStore({ dataDir });
  await store.load();
  await store.save(defaultSettings());
  assert.ok(!(await readFile(store.file, 'utf8')).includes('"implementation"'), 'omitted while default');
  await store.mutate(draft => { draft.settings.implementation.enabled = true; });
  assert.match(await readFile(store.file, 'utf8'), /"implementation"/);
  const backup = await readFile(store.file + '.pre-implementation', 'utf8');
  assert.ok(!backup.includes('"implementation"'));
  assert.equal(((await stat(store.file + '.pre-implementation')).mode & 0o777), 0o600);
  // Second write does not replace the backup; save() uses the same write path.
  const next = store.get();
  next.implementation.baseline = false;
  await store.save(next);
  assert.equal(await readFile(store.file + '.pre-implementation', 'utf8'), backup);
  const dataDir2 = await mkdtemp(join(tmpdir(), 'mba-impl-settings2-'));
  const store2 = createSettingsStore({ dataDir: dataDir2 });
  await store2.load();
  await store2.save(defaultSettings());
  const on = defaultSettings();
  on.implementation.enabled = true;
  await store2.save(on);
  assert.ok((await readFile(store2.file + '.pre-implementation', 'utf8')).length > 0);
  await writeFile(join(dataDir2, 'x'), '');
});

test('blob store: content addressed, memory mode', () => {
  const store = createBlobStore(null);
  const { hash, bytes } = store.put('hello', 'patch');
  assert.equal(bytes, 5);
  assert.equal(store.get(hash, 'patch'), 'hello');
  assert.equal(store.get(hash, 'log'), null);
  assert.equal(store.get('../etc', 'patch'), null);
});

test('leaderless process groups: owned only with same boot, later start and cwd inside the run dir', async () => {
  const { classifyLeaderless } = await import('../src/implement-run.js');
  const base = { recordedBoot: '100', boot: '100', leaderStartMs: 1000, runDir: '/r/run1' };
  assert.equal(classifyLeaderless({ ...base, members: [] }), 'gone');
  assert.equal(classifyLeaderless({ ...base, members: [{ startMs: 1001, cwd: '/r/run1/gate/attempt/a' }] }), 'owned');
  assert.equal(classifyLeaderless({ ...base, boot: '200', members: [{ startMs: 1001, cwd: '/r/run1' }] }), 'uncertain');
  assert.equal(classifyLeaderless({ ...base, members: [{ startMs: 999, cwd: '/r/run1' }] }), 'uncertain');
  assert.equal(classifyLeaderless({ ...base, members: [{ startMs: 1001, cwd: '/r/run10' }] }), 'uncertain');
});

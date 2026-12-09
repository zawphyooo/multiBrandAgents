// Pure lane layout for the git graph panel (public/git-graph-layout.js) and the panel's label helper.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { layoutGraph, relativeTime, topoSort } from '../public/git-graph-layout.js';
import { nodeLabels } from '../public/git-graph-view.js';

const c = (sha, parents = [], time = 0, extra = {}) => ({ sha, parents, time, subject: sha, ...extra });
const pos = layout => Object.fromEntries(layout.nodes.map(n => [n.sha, [n.lane, n.row]]));

test('empty: no nodes, no edges, zero lanes', () => {
  assert.deepEqual(layoutGraph([]), { nodes: [], edges: [], lanes: 0, rows: 0 });
  assert.deepEqual(layoutGraph(), { nodes: [], edges: [], lanes: 0, rows: 0 });
});

test('linear history: one lane, newest first, straight edges', () => {
  const l = layoutGraph([c('a', [], 1), c('c', ['b'], 3), c('b', ['a'], 2)]);
  assert.deepEqual(pos(l), { c: [0, 0], b: [0, 1], a: [0, 2] });
  assert.equal(l.lanes, 1);
  assert.deepEqual(l.edges.map(e => [e.from, e.to, e.points]), [['c', 'b', [[0, 0], [0, 1]]], ['b', 'a', [[0, 1], [0, 2]]]]);
});

test('branch + merge: the side branch gets lane 1, the merge edge bends right below the merge commit', () => {
  // m merges f (feature) into d (main); both fork from a.
  const l = layoutGraph([c('m', ['d', 'f'], 10), c('d', ['a'], 8), c('f', ['e'], 9), c('e', ['a'], 5), c('a', [], 1)]);
  const p = pos(l);
  assert.deepEqual(p.m, [0, 0]);
  assert.equal(p.d[0], 0);
  assert.equal(p.f[0], 1);
  assert.equal(p.e[0], 1);
  assert.deepEqual(p.a, [0, 4]);
  assert.equal(l.lanes, 2);
  const merge = l.edges.find(e => e.from === 'm' && e.to === 'f');
  assert.equal(merge.parentIndex, 1);
  const fork = l.edges.find(e => e.from === 'e' && e.to === 'a');
  assert.deepEqual(fork.points.at(-1), p.a, 'the side lane joins the parent');
  // Every row index is unique and children come before parents.
  const rows = l.nodes.map(n => n.row);
  assert.deepEqual(rows, [...rows.keys()]);
  for (const e of l.edges) assert.ok(pos(l)[e.from][1] < pos(l)[e.to][1]);
});

test('integration merge ("update onto latest"): the run branch merges upstream main; main keeps its own lane', () => {
  const commits = [
    c('u1', ['b0'], 20, { refs: ['main'] }), // upstream commit on main after the run started
    c('i1', ['p1', 'u1'], 30, { run: true }), // integration merge on the run branch
    c('p1', ['b0'], 10, { run: true }), // first snapshot pass
    c('b0', [], 1), // run base
  ];
  const l = layoutGraph(commits);
  const p = pos(l);
  assert.equal(l.nodes[0].sha, 'i1', 'newest tip first');
  assert.notEqual(p.i1[0], p.u1[0], 'upstream main stays on its own lane');
  assert.equal(l.edges.filter(e => e.from === 'i1').length, 2);
  assert.equal(p.b0[1], 3);
});

test('squash landing: the landed commit on main has one parent (the base); a synthetic pass chain hangs off the base', () => {
  const commits = [
    c('s1', ['b0'], 40, { refs: ['HEAD -> main'] }),
    c('p2', ['p1'], 30, { run: true, synthetic: true }),
    c('p1', ['b0'], 20, { run: true, synthetic: true }),
    c('b0', [], 1),
  ];
  const l = layoutGraph(commits);
  const p = pos(l);
  assert.equal(l.nodes.find(n => n.sha === 's1').parents.length, 1);
  assert.equal(p.s1[0], 0);
  assert.equal(p.p2[0], 1);
  assert.deepEqual(p.b0, [0, 3]);
  const labels = nodeLabels(l.nodes.find(n => n.sha === 's1'), { base: 'b0', nodes: { p2: { round: 2, passKind: 'fix-review', gate: 'passed', verdicts: [{ verdict: 'SETTLED' }] } }, delivery: { outcome: 'merged', sha: 's1', style: 'squash' } }, k => k);
  assert.deepEqual(labels.map(x => x.kind), ['ref', 'delivery']);
  const passLabels = nodeLabels(l.nodes.find(n => n.sha === 'p2'), { base: 'b0', nodes: { p2: { round: 2, passKind: 'fix-review', gate: 'passed', verdicts: [{ verdict: 'SETTLED' }] } } }, (k, v) => (k === 'gg.round' ? `R${v.round}` : k));
  assert.equal(passLabels[0].text, 'R2 · fix-review ✓ · SETTLED');
});

test('topoSort: duplicates dropped, unknown parents ignored, ties keep input order', () => {
  const out = topoSort([c('x', ['gone'], 5), c('y', [], 5), c('x', [], 9)]);
  assert.deepEqual(out.map(n => n.sha), ['x', 'y']);
  assert.deepEqual(relativeTime(1000, 1030), { unit: 'now', value: 0 });
  assert.deepEqual(relativeTime(1000, 1000 + 7200), { unit: 'hour', value: 2 });
  assert.equal(relativeTime(0).unit, 'unknown');
});

test('git graph modules: no innerHTML, inline styles, eval or inline handlers; served by the asset allowlist', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const file of ['git-graph-layout.js', 'git-graph-view.js']) {
    const source = await readFile(new URL(`../public/${file}`, import.meta.url), 'utf8');
    for (const pattern of [/innerHTML/, /insertAdjacentHTML/, /outerHTML/, /setAttribute\(\s*['"]style['"]/, /\.style\.[a-z]/i, /\.cssText/, /\beval\s*\(/, /new\s+Function/, /\bon[a-z]+\s*=\s*['"]/]) {
      assert.ok(!pattern.test(source), `${file} matches ${pattern}`);
    }
    assert.ok(server.includes(`'/${file}': ['${file}'`), `${file} is in the asset allowlist`);
  }
});

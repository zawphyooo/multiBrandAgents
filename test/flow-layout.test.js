import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtures } from './fixtures/flow-runs.mjs';
import {
  FLOW_NARROW_PX, GROUP_PAD, NODE_H, NODE_W, PAD, chipColumnsFor, collapsedRanges, fitLayout, layoutGraph, layoutKey, ROW_GAP,
} from '../public/flow-layout.js';
import { buildFlowGraph } from '../public/flow-model.js';

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function checkLayout(name, graph, layout) {
  const rects = [...layout.positions.entries()];
  for (const [id, rect] of rects) {
    assert.ok(rect.x >= PAD - 1e-9 && rect.y >= PAD - 1e-9, `${name}: ${id} has coordinates below PAD`);
    assert.ok(rect.x + rect.w <= layout.bounds.w && rect.y + rect.h <= layout.bounds.h, `${name}: ${id} outside bounds`);
  }
  for (const [id, rect] of layout.groupRects) {
    assert.ok(rect.x >= PAD - 1e-9 && rect.y >= PAD - 1e-9, `${name}: group ${id}`);
    assert.ok(rect.x + rect.w <= layout.bounds.w && rect.y + rect.h <= layout.bounds.h, `${name}: group ${id} outside bounds`);
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) assert.ok(!overlaps(rects[i][1], rects[j][1]), `${name}: ${rects[i][0]} overlaps ${rects[j][0]}`);
  }
  const groups = [...layout.groupRects.entries()];
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) assert.ok(!overlaps(groups[i][1], groups[j][1]), `${name}: groups ${groups[i][0]} and ${groups[j][0]} overlap`);
  }
  for (const edge of layout.edges) assert.ok(layout.edgePaths.get(edge.id)?.startsWith('M '), `${name}: path for ${edge.id}`);
}

test('layout is deterministic, non-overlapping, non-negative and bounded for every fixture (both orientations)', () => {
  for (const [name, run] of Object.entries(fixtures)) {
    const graph = buildFlowGraph(run);
    const collapsed = collapsedRanges(graph);
    const horizontal = layoutGraph(graph, { collapsed });
    checkLayout(`${name}/h`, graph, horizontal);
    assert.deepEqual([...layoutGraph(graph, { collapsed }).positions], [...horizontal.positions], `${name}: deterministic`);
    checkLayout(`${name}/v`, graph, layoutGraph(graph, { orientation: 'vertical', collapsed, chipColumns: 2, width: 400 }));
    checkLayout(`${name}/v1`, graph, layoutGraph(graph, { orientation: 'vertical', collapsed, chipColumns: 1, width: 320 }));
  }
});

test('horizontal columns are monotonic along edges and use the documented node size', () => {
  const graph = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  const layout = layoutGraph(graph, {});
  for (const edge of layout.edges) {
    assert.ok(layout.positions.get(edge.from).x < layout.positions.get(edge.to).x, `${edge.id} goes left to right`);
  }
  const task = layout.positions.get('task');
  assert.deepEqual([task.w, task.h], [NODE_W, NODE_H]);
  assert.equal(task.x, PAD);
  const parallel = ['round-1-r0', 'round-1-r1', 'round-1-r2'].map(id => layout.positions.get(id));
  assert.equal(new Set(parallel.map(rect => rect.x)).size, 1, 'reviewers share a column');
  assert.ok(parallel[0].y < parallel[1].y && parallel[1].y < parallel[2].y, 'one lane each');
});

test('vertical layout swaps the axes and fills the container width', () => {
  const graph = buildFlowGraph(fixtures['consensus-settled-r1']);
  const layout = layoutGraph(graph, { orientation: 'vertical', chipColumns: 1, width: 320 });
  for (const edge of layout.edges) assert.ok(layout.positions.get(edge.from).y < layout.positions.get(edge.to).y, `${edge.id} goes top to bottom`);
  const task = layout.positions.get('task');
  assert.equal(task.w, 320 - 2 * PAD);
  const chip = layout.positions.get('round-1-r0');
  assert.ok(chip.w <= task.w && chip.w >= 136, 'a chip stays within the container and above the minimum');
  assert.ok(layout.bounds.w <= 320 + 1e-9);
  const two = layoutGraph(graph, { orientation: 'vertical', chipColumns: 2, width: 400 });
  assert.equal(two.positions.get('round-1-r0').y, two.positions.get('round-1-r1').y, 'two chips share a row');
  assert.ok(two.positions.get('round-1-r0').x < two.positions.get('round-1-r1').x);
});

test('chipColumnsFor and the narrow breakpoint constant', async () => {
  assert.equal(chipColumnsFor(320), 1);
  assert.equal(chipColumnsFor(360), 2);
  assert.equal(chipColumnsFor(400), 2);
  assert.equal(chipColumnsFor(2000), 2);
  assert.equal(chipColumnsFor(100), 1);
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
  const flowCss = css.slice(css.indexOf('/* ---------- Flow view ---------- */'));
  assert.ok(flowCss.includes(`@media (max-width: ${FLOW_NARROW_PX}px)`), 'the CSS media query matches FLOW_NARROW_PX');
});

test('collapse: more than 3 rounds fold the middle completed rounds; first and last two stay; exemptions apply', () => {
  const graph = buildFlowGraph(fixtures['consensus-10x4-accepted']);
  assert.deepEqual([...collapsedRanges(graph)], ['group:2-8']);
  assert.deepEqual([...collapsedRanges(buildFlowGraph(fixtures['consensus-6round-unsettled']))], ['group:2-4']);
  assert.deepEqual([...collapsedRanges(buildFlowGraph(fixtures['consensus-settled-r1']))], []);
  // expanding a round splits the range
  assert.deepEqual([...collapsedRanges(graph, { expandedRounds: new Set([5]) })].sort(), ['group:2-4', 'group:6-8']);
  // the selected node's round is never folded
  assert.deepEqual([...collapsedRanges(graph, { selectedId: 'round-3-r1' })].sort(), ['group:2-2', 'group:4-8']);
  // a round with a decision or a live node is never folded
  const live = structuredClone(fixtures['consensus-10x4-accepted']);
  live.consensus.rounds[3].reviews[0].state = 'running';
  live.consensus.rounds[5].reviews[1].state = 'held';
  const exempt = buildFlowGraph(live);
  assert.ok(exempt.groups[3].hasLive);
  assert.deepEqual([...collapsedRanges(exempt)].sort(), ['group:2-3', 'group:5-5', 'group:7-8']);
});

test('collapsed layout: group node, visibleId, compact columns, edges rerouted', () => {
  const graph = buildFlowGraph(fixtures['consensus-10x4-accepted']);
  const collapsed = collapsedRanges(graph);
  const layout = layoutGraph(graph, { collapsed });
  assert.equal(layout.visibleId('round-5-r2'), 'group:2-8');
  assert.equal(layout.visibleId('round-5-revise'), 'group:2-8');
  assert.equal(layout.visibleId('round-9-r0'), 'round-9-r0');
  assert.equal(layout.visibleId('task'), 'task');
  assert.equal(layout.visibleId('nope'), null);
  assert.ok(layout.positions.has('group:2-8') && !layout.positions.has('round-5-r2'));
  const columns = new Set([...layout.cells.values()].map(cell => cell.col));
  assert.ok(columns.size <= 10, `collapsed columns (${columns.size})`);
  assert.ok(layout.edges.some(edge => edge.from === 'round-1-revise' && edge.to === 'group:2-8'));
  assert.ok(layout.edges.some(edge => edge.from === 'group:2-8' && edge.to === 'round-9-r0'));
  assert.equal(layout.edges.filter(edge => edge.to === 'group:2-8').length, 1, 'duplicate folded edges are dropped');
  assert.equal(layout.groupNodes[0].titleParams.rounds, 7);
  assert.equal(layout.groupNodes[0].titleParams.reviews, 28);
  assert.ok(!layout.groupRects.has('round-5'));
  assert.ok(layout.groupRects.has('round-9'));
});

test('layoutKey changes with orientation, collapsed set and chip columns, while topologySig stays the same', () => {
  const graph = buildFlowGraph(fixtures['consensus-10x4-accepted']);
  const keys = new Set([
    layoutKey(graph.topologySig, 'horizontal', new Set(), 1),
    layoutKey(graph.topologySig, 'vertical', new Set(), 1),
    layoutKey(graph.topologySig, 'horizontal', new Set(['group:2-8']), 1),
    layoutKey(graph.topologySig, 'vertical', new Set(), 2),
  ]);
  assert.equal(keys.size, 4);
  assert.equal(layoutKey('x', 'horizontal', new Set(['b', 'a']), 1), layoutKey('x', 'horizontal', new Set(['a', 'b']), 1));
});

test('30 rounds x 8 reviewers: fast soft check and at most 10 columns when collapsed', () => {
  const graph = buildFlowGraph(fixtures['consensus-30x8-unsettled']);
  assert.ok(graph.nodes.length > 250);
  const collapsed = collapsedRanges(graph);
  const start = performance.now();
  const layout = layoutGraph(graph, { collapsed });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, `layout took ${elapsed.toFixed(1)} ms (soft limit 50 ms; the plan targets under 3 ms)`);
  assert.ok(new Set([...layout.cells.values()].map(cell => cell.col)).size <= 10);
  const full = layoutGraph(graph, {});
  assert.ok(full.bounds.w > 15000, 'uncollapsed width is huge, which is why collapse is the default');
  assert.equal(full.bounds.h, 8 * NODE_H + 7 * 16 + 2 * PAD + 2 * 12 + 18, 'eight lanes tall');
});

test('layoutKey includes the available width', () => {
  assert.notEqual(layoutKey('x', 'horizontal', new Set(), 1, 0), layoutKey('x', 'horizontal', new Set(), 1, 1200));
  assert.equal(layoutKey('x', 'horizontal', new Set(), 1, 1200), layoutKey('x', 'horizontal', new Set(), 1, 1200.2));
});

test('wrapped layout: a graph that fits stays on one row (no availableWidth, or wide enough)', () => {
  const graph = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  const natural = layoutGraph(graph, {});
  assert.equal(natural.wrapped, false);
  assert.equal(natural.rows.length, 1);
  const wide = layoutGraph(graph, { availableWidth: natural.bounds.w + 2 * GROUP_PAD });
  assert.equal(wide.wrapped, false);
  assert.deepEqual([...wide.positions], [...natural.positions]);
  assert.deepEqual([...wide.edgePaths], [...natural.edgePaths]);
});

test('wrapped layout: rows break only between round groups, never overlap, stay within bounds and width', () => {
  for (const name of ['consensus-6round-unsettled', 'consensus-10x4-accepted', 'consensus-30x8-unsettled', 'consensus-settled-r1']) {
    const graph = buildFlowGraph(fixtures[name]);
    const collapsed = collapsedRanges(graph);
    for (const availableWidth of [700, 1000, 1500, 2200]) {
      const layout = layoutGraph(graph, { collapsed, availableWidth });
      checkLayout(`${name}/w${availableWidth}`, graph, layout);
      assert.deepEqual([...layoutGraph(graph, { collapsed, availableWidth }).edgePaths], [...layout.edgePaths], 'deterministic');
      // every column is in exactly one row, columns stay in order, and no round group is split across rows
      const colRow = new Map();
      layout.rows.forEach((row, index) => row.cols.forEach(col => colRow.set(col, index)));
      assert.equal(colRow.size, new Set([...layout.cells.values()].map(cell => cell.col)).size);
      for (const group of graph.groups) {
        const rowsOfGroup = new Set(group.nodeIds.filter(id => layout.cells.has(id)).map(id => colRow.get(layout.cells.get(id).col)));
        assert.ok(rowsOfGroup.size <= 1, `${name}/w${availableWidth}: ${group.id} split across rows`);
      }
      // rows grow top to bottom and fit the available width unless a single group alone is wider
      layout.rows.forEach((row, index) => {
        if (index) assert.ok(row.y >= layout.rows[index - 1].y + layout.rows[index - 1].h + ROW_GAP - 1e-9, 'row spacing');
        const xs = row.cols.flatMap(col => [...layout.cells].filter(([, cell]) => cell.col === col).map(([id]) => layout.positions.get(id)));
        const right = Math.max(...xs.map(rect => rect.x + rect.w));
        if (row.cols.length > 2) assert.ok(right + PAD + GROUP_PAD <= availableWidth + 1e-9, `${name}/w${availableWidth}: row ${index} wider than the canvas`);
      });
    }
  }
});

test('wrapped layout: 3 rounds x 2 reviewers at 1500 wide wraps into rows and edges join the rows', () => {
  const graph = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  const layout = layoutGraph(graph, { collapsed: collapsedRanges(graph), availableWidth: 1500 });
  assert.ok(layout.wrapped && layout.rows.length >= 2, 'wraps');
  const colRow = col => layout.rows.findIndex(row => row.cols.includes(col));
  const crossing = layout.edges.filter(edge => colRow(layout.cells.get(edge.from).col) !== colRow(layout.cells.get(edge.to).col));
  assert.ok(crossing.length >= 1, 'there is an edge from the end of a row to the start of the next');
  for (const edge of crossing) {
    const a = layout.positions.get(edge.from);
    const b = layout.positions.get(edge.to);
    const d = layout.edgePaths.get(edge.id);
    assert.ok(/^M [\d. -]+ L /.test(d) && !d.includes(' C '), 'a straight-segment connector');
    assert.ok(b.y > a.y && b.x < a.x, 'goes down and back to the left');
    const numbers = d.match(/-?\d+(\.\d+)?/g).map(Number);
    const ys = numbers.filter((_, index) => index % 2 === 1);
    const midY = ys[2];
    assert.ok(midY > a.y + a.h && midY < b.y, 'turns in the lane between the two rows');
    assert.ok(Math.min(...numbers.filter((_, index) => index % 2 === 0)) >= 0, 'stays inside the canvas');
  }
  // vertical orientation ignores availableWidth
  const vertical = layoutGraph(graph, { orientation: 'vertical', chipColumns: 1, width: 320, availableWidth: 500 });
  assert.equal(vertical.wrapped, false);
});

test('fitLayout wraps long graphs to fill a wide canvas and keeps short ones on one row', () => {
  const long = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  const viewport = { w: 1500, h: 900 };
  const fitted = fitLayout(long, { collapsed: collapsedRanges(long), viewport, padding: 8 });
  const flat = layoutGraph(long, { collapsed: collapsedRanges(long) });
  assert.ok(fitted.layout.rows.length > 1);
  assert.ok(fitted.view.k > Math.min(1.25, (viewport.w - 16) / flat.bounds.w) * 1.2, `wrapped fit zoom ${fitted.view.k} beats the single strip`);
  assert.ok(fitted.layout.bounds.w * fitted.view.k <= viewport.w && fitted.layout.bounds.h * fitted.view.k <= viewport.h);
  assert.ok(fitted.view.k <= 1.25);
  const tiny = fitLayout(buildFlowGraph(fixtures['cancelled-while-queued']), { viewport, padding: 8 });
  assert.equal(tiny.layout.rows.length, 1);
  assert.equal(tiny.view.k, 1.25);
  assert.equal(fitLayout(long, { viewport: { w: 0, h: 0 } }).view, null);
});

test('Flow fills the window: flex column CSS, full-screen body class, no inline styles', async () => {
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
  const flowCss = css.slice(css.indexOf('/* ---------- Flow view ---------- */'));
  assert.ok(!/calc\(100vh - 230px\)/.test(flowCss), 'the fixed canvas height is gone');
  for (const rule of ['.workspace.flow-active', 'body.flow-fullscreen > header', 'body.flow-fullscreen aside', '.flow-titlebar']) assert.ok(flowCss.includes(rule), rule);
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="flow-exit-fullscreen"') && !/\sstyle="/.test(html));
  const view = await readFile(new URL('../public/flow-view.js', import.meta.url), 'utf8');
  assert.ok(!/requestFullscreen/.test(view));
});

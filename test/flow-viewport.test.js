import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from './fixtures/flow-runs.mjs';
import { collapsedRanges, layoutGraph } from '../public/flow-layout.js';
import { buildFlowGraph } from '../public/flow-model.js';
import {
  FIT_MAX_ZOOM, MAX_ZOOM, MIN_ZOOM, centerOn, clampZoom, escapeTarget, fitBounds, isVisible, mapLane, neighbor, pinchZoom, unionRect, viewportAction, zoomAt,
} from '../public/flow-viewport.js';

const near = (a, b, message) => assert.ok(Math.abs(a - b) < 1e-9, `${message}: ${a} vs ${b}`);

test('clampZoom stays within 0.35 to 1.6 and tolerates garbage', () => {
  assert.equal(clampZoom(0.1), MIN_ZOOM);
  assert.equal(clampZoom(9), MAX_ZOOM);
  assert.equal(clampZoom(1), 1);
  assert.equal(clampZoom(NaN), 1);
});

test('zoomAt keeps the world point under the cursor fixed', () => {
  const view = { x: 40, y: -30, k: 1 };
  const point = { x: 300, y: 200 };
  const world = { x: (point.x - view.x) / view.k, y: (point.y - view.y) / view.k };
  const next = zoomAt(view, 1.5, point);
  near(next.k, 1.5, 'k');
  near(next.x + world.x * next.k, point.x, 'x stays');
  near(next.y + world.y * next.k, point.y, 'y stays');
  assert.equal(zoomAt(view, 99, point).k, MAX_ZOOM);
});

test('pinchZoom scales by the finger distance ratio around the moving centre', () => {
  const view = { x: 0, y: 0, k: 1 };
  const start = [{ x: 100, y: 100 }, { x: 200, y: 100 }];
  const now = [{ x: 50, y: 100 }, { x: 250, y: 100 }];
  const next = pinchZoom(view, start, now);
  near(next.k, 1.6, 'doubling the distance clamps to the maximum'); // ratio 2 -> clamp 1.6
  const half = pinchZoom(view, start, [{ x: 125, y: 100 }, { x: 175, y: 100 }]);
  near(half.k, 0.5, 'k');
  near(half.x + 150 * half.k, 150, 'the centre world point follows the centre');
});

test('fitBounds fits, zooms in only up to the cap, centres, and respects padding', () => {
  const fit = fitBounds({ w: 2000, h: 500 }, { w: 1000, h: 800 });
  near(fit.k, 0.5, 'k');
  near(fit.x, 0, 'x');
  near(fit.y, (800 - 250) / 2, 'y');
  const small = fitBounds({ w: 100, h: 100 }, { w: 1000, h: 800 });
  assert.equal(small.k, FIT_MAX_ZOOM, 'a small graph zooms in to the cap, not further');
  assert.equal(FIT_MAX_ZOOM, 1.25);
  near(small.x, (1000 - 100 * 1.25) / 2, 'centred x');
  assert.equal(fitBounds({ w: 100, h: 100 }, { w: 1000, h: 800 }, 0, 1).k, 1, 'an explicit cap of 1 never zooms in');
  assert.equal(fitBounds({ w: 1000, h: 100 }, { w: 1000, h: 800 }).k, 1, 'a graph that exactly fills the width stays at 1');
  near(fitBounds({ w: 1000, h: 500 }, { w: 1100, h: 800 }, 8).k, (1100 - 16) / 1000, 'width-limited zoom with padding');
  assert.equal(fitBounds({ w: 100000, h: 10 }, { w: 100, h: 100 }).k, MIN_ZOOM);
});

test('centerOn and isVisible', () => {
  const rect = { x: 1000, y: 200, w: 200, h: 100 };
  const view = centerOn(rect, { w: 800, h: 600 }, 1);
  near(view.x + 1100, 400, 'centre x');
  near(view.y + 250, 300, 'centre y');
  assert.ok(isVisible(rect, view, { w: 800, h: 600 }));
  assert.ok(!isVisible(rect, { x: 0, y: 0, k: 1 }, { w: 800, h: 600 }));
  assert.deepEqual(unionRect([{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 5, w: 10, h: 10 }]), { x: 0, y: 0, w: 30, h: 15 });
  assert.equal(unionRect([]), null);
});

function setup(name, options = {}) {
  const graph = buildFlowGraph(fixtures[name]);
  const layout = layoutGraph(graph, { collapsed: options.collapse ? collapsedRanges(graph) : new Set(), ...options.layout });
  return { graph, layout };
}

test('neighbor (horizontal): columns keep the nearest lane, lanes move within a column, boundaries return null', () => {
  const { graph, layout } = setup('consensus-6round-unsettled');
  const go = (id, key) => neighbor(graph, layout, id, key, 'horizontal');
  assert.equal(go('task', 'ArrowRight'), 'draft');
  assert.equal(go('draft', 'ArrowRight'), 'round-1-r0', 'a single lane maps to the first lane of the next column');
  assert.equal(go('round-1-r1', 'ArrowDown'), 'round-1-r2');
  assert.equal(go('round-1-r2', 'ArrowDown'), null);
  assert.equal(go('round-1-r0', 'ArrowUp'), null);
  assert.equal(go('round-1-r2', 'ArrowRight'), 'round-1-revise');
  assert.equal(go('round-1-revise', 'ArrowLeft'), 'round-1-r0');
  assert.equal(go('task', 'ArrowLeft'), null);
  assert.equal(go('outcome', 'ArrowRight'), null);
  assert.equal(go('round-3-r0', 'Home'), 'task');
  assert.equal(go('task', 'End'), 'outcome');
  assert.equal(go('round-3-r0', 'x'), null);
});

test('neighbor (vertical): up/down change rows, left/right change chips', () => {
  const { graph, layout } = setup('consensus-settled-r1', { layout: { orientation: 'vertical', chipColumns: 2, width: 400 } });
  const go = (id, key) => neighbor(graph, layout, id, key, 'vertical');
  assert.equal(go('task', 'ArrowDown'), 'draft');
  assert.ok(['round-1-r0', 'round-1-r1'].includes(go('draft', 'ArrowDown')));
  assert.equal(go('round-1-r0', 'ArrowRight'), 'round-1-r1');
  assert.equal(go('round-1-r1', 'ArrowLeft'), 'round-1-r0');
  assert.equal(go('round-1-r0', 'ArrowLeft'), null);
  assert.equal(go('round-1-r1', 'ArrowDown'), 'outcome');
  assert.equal(go('outcome', 'ArrowUp') !== null, true);
});

test('neighbor with collapsed groups and [ ] round navigation', () => {
  const { graph, layout } = setup('consensus-10x4-accepted', { collapse: true });
  const go = (id, key) => neighbor(graph, layout, id, key, 'horizontal');
  assert.equal(go('round-1-revise', 'ArrowRight'), 'group:2-8');
  assert.equal(go('group:2-8', 'ArrowRight') .startsWith('round-9-'), true);
  assert.equal(go('round-1-r0', ']'), 'group:2-8');
  assert.equal(go('group:2-8', ']'), 'round-9-r0');
  assert.equal(go('round-9-r2', '['), 'group:2-8');
  assert.equal(go('round-1-r3', '['), null);
  assert.equal(go('round-10-r0', ']'), null);
  assert.equal(go('group:2-8', 'ArrowUp'), null);
});

// ---- Phase 2: workflow-order keyboard navigation ------------------------------------------------------------------

/** Every id reached by pressing `key` repeatedly from `start`. */
function walk(graph, layout, start, key) {
  const seen = [start];
  for (let id = neighbor(graph, layout, start, key); id; id = neighbor(graph, layout, id, key)) {
    assert.ok(!seen.includes(id), `no loop while walking ${key}`);
    seen.push(id);
  }
  return seen;
}

test('mapLane: nearest relative lane, ties to the lower lane (1->4, 4->1, 4->3, 8->1)', () => {
  assert.equal(mapLane(0, 1, 4), 0, '1 -> 4');
  assert.deepEqual([0, 1, 2, 3].map(i => mapLane(i, 4, 1)), [0, 0, 0, 0], '4 -> 1');
  assert.deepEqual([0, 1, 2, 3].map(i => mapLane(i, 4, 3)), [0, 1, 1, 2], '4 -> 3');
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => mapLane(i, 8, 1)), Array(8).fill(0), '8 -> 1');
  assert.deepEqual([0, 1, 2].map(i => mapLane(i, 3, 2)), [0, 0, 1], '3 -> 2: the middle lane ties down');
  assert.deepEqual([0, 1].map(i => mapLane(i, 2, 3)), [0, 2], '2 -> 3');
});

test('neighbor on wrapped layouts: right/left follow workflow order across rows and are the same at every wrap width', () => {
  for (const name of ['consensus-6round-unsettled', 'consensus-10x4-accepted', 'existing-source-local', 'classic-workflow-completed']) {
    const graph = buildFlowGraph(fixtures[name]);
    const single = layoutGraph(graph, { availableWidth: 0 });
    assert.equal(single.rows.length, 1, `${name}: one row without a limit`);
    const forward = walk(graph, single, 'task', 'ArrowRight');
    for (const width of [1100, 700]) {
      const wrapped = layoutGraph(graph, { availableWidth: width });
      if (name === 'consensus-6round-unsettled') assert.ok(wrapped.rows.length >= (width === 1100 ? 2 : 3), `${name}@${width}: wraps into ${wrapped.rows.length} rows`);
      assert.deepEqual(walk(graph, wrapped, 'task', 'ArrowRight'), forward, `${name}@${width}: right-walk is independent of the wrap width`);
      const back = walk(graph, wrapped, forward.at(-1), 'ArrowLeft');
      assert.equal(back.at(-1), 'task', `${name}@${width}: left walks back to the start`);
    }
    assert.equal(forward.at(-1), 'outcome', `${name}: right reaches the outcome`);
    assert.ok(!forward.includes('ghost-next'), `${name}: the placeholder is never returned`);
  }
});

test('neighbor at the end of a wrapped row continues with the next row first column and comes back', () => {
  const graph = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  const layout = layoutGraph(graph, { availableWidth: 900 });
  assert.ok(layout.rows.length >= 3);
  const lastOfRow0 = layout.rows[0].cols.at(-1);
  const firstOfRow1 = layout.rows[1].cols[0];
  const from = layout.order.find(id => layout.cells.get(id).col === lastOfRow0);
  const to = neighbor(graph, layout, from, 'ArrowRight');
  assert.equal(layout.cells.get(to).col, firstOfRow1);
  assert.equal(layout.positions.get(to).x < layout.positions.get(from).x, true, 'the next row restarts at the left');
  assert.equal(layout.cells.get(neighbor(graph, layout, to, 'ArrowLeft')).col, lastOfRow0);
});

test('neighbor: up and down stop at the column ends and never jump rows', () => {
  const graph = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  const layout = layoutGraph(graph, { availableWidth: 900 });
  assert.equal(neighbor(graph, layout, 'round-2-r0', 'ArrowUp'), null);
  assert.equal(neighbor(graph, layout, 'round-2-r0', 'ArrowDown'), 'round-2-r1');
  assert.equal(neighbor(graph, layout, 'round-2-r2', 'ArrowDown'), null);
  assert.equal(neighbor(graph, layout, 'task', 'ArrowDown'), null);
  assert.equal(neighbor(graph, layout, 'outcome', 'ArrowUp'), null);
});

test('neighbor lane mapping on real columns: 8 reviewers -> revision, revision -> 8 reviewers', () => {
  const graph = buildFlowGraph(fixtures['consensus-30x8-unsettled']);
  const layout = layoutGraph(graph, { availableWidth: 1200 });
  assert.equal(neighbor(graph, layout, 'round-1-r7', 'ArrowRight'), 'round-1-revise');
  assert.equal(neighbor(graph, layout, 'round-1-revise', 'ArrowLeft'), 'round-1-r0');
  assert.equal(neighbor(graph, layout, 'round-1-revise', 'ArrowRight'), 'round-2-r0');
  assert.equal(neighbor(graph, layout, 'round-3-r6', 'ArrowDown'), 'round-3-r7');
  assert.equal(neighbor(graph, layout, 'round-3-r7', 'ArrowDown'), null);
});

test('neighbor: a collapsed group is one stop and an expanded range walks every reviewer', () => {
  const graph = buildFlowGraph(fixtures['consensus-10x4-accepted']);
  const folded = layoutGraph(graph, { collapsed: collapsedRanges(graph), availableWidth: 1000 });
  const path = walk(graph, folded, 'task', 'ArrowRight');
  assert.equal(path.filter(id => id.startsWith('group:')).length, 1, 'the range is a single stop');
  assert.ok(!path.some(id => /^round-[2-8]-/.test(id)));
  const open = layoutGraph(graph, { collapsed: new Set(), availableWidth: 1000 });
  const ids = [];
  for (let id = 'round-5-r0'; id; id = neighbor(graph, open, id, 'ArrowDown')) ids.push(id);
  assert.deepEqual(ids, ['round-5-r0', 'round-5-r1', 'round-5-r2', 'round-5-r3']);
  assert.equal(neighbor(graph, open, 'round-5-r3', 'ArrowRight'), 'round-5-revise');
  assert.equal(neighbor(graph, folded, 'task', 'Home'), 'task');
  assert.equal(neighbor(graph, folded, 'task', 'End'), 'outcome');
});

// ---- Phase 2: viewport event table ------------------------------------------------------------------------------

test('viewportAction: every row of the event table', () => {
  const base = { autoFit: true, follow: true, graphFits: false, focusVisible: false };
  const run = overrides => viewportAction({ ...base, ...overrides });
  // manual navigation turns both off and does nothing
  assert.deepEqual(run({ event: 'manual' }), { autoFit: false, follow: false, action: 'none' });
  assert.deepEqual(run({ event: 'manual', autoFit: false, follow: false }), { autoFit: false, follow: false, action: 'none' });
  // Fit: autoFit on, follow unchanged, refit
  assert.deepEqual(run({ event: 'fit', autoFit: false, follow: false }), { autoFit: true, follow: false, action: 'refit' });
  assert.deepEqual(run({ event: 'fit', autoFit: false, follow: true }), { autoFit: true, follow: true, action: 'refit' }, 'Fit keeps follow');
  // Follow: follow on, autoFit unchanged; refit when autoFit is on, else reveal when needed (keeps the user's zoom)
  assert.deepEqual(run({ event: 'follow', autoFit: true, follow: false }), { autoFit: true, follow: true, action: 'refit' });
  assert.deepEqual(run({ event: 'follow', autoFit: false, follow: false }), { autoFit: false, follow: true, action: 'reveal' }, 'f keeps k: reveal, not refit');
  assert.equal(run({ event: 'follow', autoFit: false, follow: false, focusVisible: true }).action, 'none');
  // relayout (topology, collapse, canvas resize)
  assert.deepEqual(run({ event: 'relayout' }), { autoFit: true, follow: true, action: 'refit' });
  assert.deepEqual(run({ event: 'relayout', autoFit: false }), { autoFit: false, follow: true, action: 'reveal' });
  assert.equal(run({ event: 'relayout', autoFit: false, follow: false }).action, 'none', 'follow off: keep the scroll position');
  assert.equal(run({ event: 'relayout', autoFit: false, focusVisible: true }).action, 'none');
  // focus change in the same layout
  assert.equal(run({ event: 'focus-change' }).action, 'reveal');
  assert.equal(run({ event: 'focus-change', follow: false }).action, 'none');
  assert.equal(run({ event: 'focus-change', focusVisible: true }).action, 'none');
  // selection, Go to it, keyboard focus: reveal the node, flags untouched (never counts as manual)
  assert.deepEqual(run({ event: 'select' }), { autoFit: true, follow: true, action: 'reveal' });
  assert.deepEqual(run({ event: 'select', follow: false, autoFit: false }), { autoFit: false, follow: false, action: 'reveal' });
  assert.equal(run({ event: 'select', focusVisible: true }).action, 'none');
  // terminal: nothing changes
  assert.deepEqual(run({ event: 'terminal', follow: false }), { autoFit: true, follow: false, action: 'none' });
});

test('viewportAction: a graph that fits never reveals, whatever the event', () => {
  for (const event of ['fit', 'follow', 'relayout', 'focus-change', 'select', 'terminal', 'manual']) {
    for (const autoFit of [true, false]) {
      for (const follow of [true, false]) {
        const result = viewportAction({ event, autoFit, follow, graphFits: true, focusVisible: false });
        assert.notEqual(result.action, 'reveal', `${event} autoFit=${autoFit} follow=${follow}`);
      }
    }
  }
});

test('escapeTarget: dialog > export > editable guard > panel > full screen, one action per input', () => {
  const none = { dialogOpen: false, exportOpen: false, targetInExport: false, panelOpen: false, fullscreen: false, targetEditable: false };
  const target = overrides => escapeTarget({ ...none, ...overrides });
  assert.equal(target({}), 'none');
  assert.equal(target({ fullscreen: true }), 'fullscreen');
  assert.equal(target({ fullscreen: true, panelOpen: true }), 'panel', 'the panel closes first, a second Esc leaves full screen');
  assert.equal(target({ panelOpen: true, targetEditable: true }), 'none', 'typing is never lost');
  assert.equal(target({ panelOpen: true, fullscreen: true, exportOpen: true, targetInExport: true, targetEditable: true }), 'export', 'the export form wins, even from its own inputs');
  assert.equal(target({ panelOpen: true, exportOpen: true, targetInExport: false }), 'panel', 'focus outside the form: the panel');
  assert.equal(target({ exportOpen: true, targetInExport: true }), 'export');
  assert.equal(target({ dialogOpen: true, exportOpen: true, targetInExport: true, panelOpen: true, fullscreen: true }), 'none', 'a native dialog handles its own Esc');
  for (let flags = 0; flags < 32; flags += 1) {
    const input = {
      dialogOpen: Boolean(flags & 1), exportOpen: Boolean(flags & 2), targetInExport: Boolean(flags & 4), panelOpen: Boolean(flags & 8), fullscreen: Boolean(flags & 16), targetEditable: false,
    };
    assert.ok(['none', 'export', 'panel', 'fullscreen'].includes(escapeTarget(input)), `exactly one answer for ${JSON.stringify(input)}`);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from './fixtures/flow-runs.mjs';
import { collapsedRanges, layoutGraph } from '../public/flow-layout.js';
import { buildFlowGraph } from '../public/flow-model.js';
import {
  FIT_MAX_ZOOM, MAX_ZOOM, MIN_ZOOM, centerOn, clampZoom, escapeTarget, fitBounds, isVisible, mapLane, neighbor, pickAnchor, pinchScrollTarget, pinchZoom, scrollForAnchor, sizerOffset, unionRect, viewportAction, zoomAt, zoomScrollTarget,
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
  const { graph, layout } = setup('consensus-settled-r1', { layout: { orientation: 'vertical', width: 560 } });
  const go = (id, key) => neighbor(graph, layout, id, key, 'vertical');
  assert.equal(go('task', 'ArrowDown'), 'draft');
  assert.ok(['round-1-r0', 'round-1-r1'].includes(go('draft', 'ArrowDown')));
  assert.equal(go('round-1-r0', 'ArrowRight'), 'round-1-r1');
  assert.equal(go('round-1-r1', 'ArrowLeft'), 'round-1-r0');
  assert.equal(go('round-1-r0', 'ArrowLeft'), null);
  assert.equal(go('round-1-r1', 'ArrowDown'), 'round-1-r2', 'the next visual row, not the next stage');
  assert.equal(go('round-1-r2', 'ArrowUp'), 'round-1-r0', 'nearest horizontal lane');
  assert.equal(go('round-1-r2', 'ArrowDown'), 'outcome');
  assert.equal(go('round-1-r2', 'ArrowRight'), null);
  assert.equal(go('outcome', 'ArrowUp'), 'round-1-r2');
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

test('viewportAction: every row of the event table, for every fit mode', () => {
  const run = (event, overrides = {}) => viewportAction({ event, fitMode: 'readable', follow: true, graphFits: false, focusVisible: false, ...overrides });
  const modes = ['readable', 'overview', 'manual'];
  // first entry: readable places; overview and manual restore the saved view
  assert.equal(run('first-entry').action, 'place');
  assert.equal(run('first-entry', { fitMode: 'overview' }).action, 'restore');
  assert.equal(run('first-entry', { fitMode: 'manual' }).action, 'restore');
  // layout change or actual resize with details closed
  assert.equal(run('relayout').action, 'rebuild');
  assert.equal(run('relayout', { fitMode: 'overview' }).action, 'refit');
  assert.equal(run('relayout', { fitMode: 'manual' }).action, 'pin', 'manual keeps scale and wrap budget');
  // drawer opens or closes: scale and mode are kept; manual keeps the wrap budget too
  for (const fitMode of modes) assert.equal(run('panel', { fitMode }).fitMode, fitMode);
  assert.equal(run('panel').action, 'rewrap');
  assert.equal(run('panel', { fitMode: 'overview' }).action, 'rewrap');
  assert.equal(run('panel', { fitMode: 'manual' }).action, 'pin');
  // SSE or size observation while the drawer is open pins scale and wrap budget
  for (const fitMode of modes) assert.deepEqual(run('open-update', { fitMode }), { fitMode, follow: true, action: 'pin' });
  // explicit Fit: overview, one refit, Follow unchanged
  for (const fitMode of modes) assert.deepEqual(run('fit', { fitMode, follow: false }), { fitMode: 'overview', follow: false, action: 'refit' });
  // user scroll, drag, zoom or round jump: manual and Follow paused
  for (const fitMode of modes) assert.deepEqual(run('manual', { fitMode }), { fitMode: 'manual', follow: false, action: 'none' });
  // follow, selection, new target: never change scale or mode; reveal only when needed
  for (const fitMode of modes) {
    assert.deepEqual(run('follow', { fitMode, follow: false }), { fitMode, follow: true, action: 'reveal' });
    assert.equal(run('follow', { fitMode, follow: false, focusVisible: true }).action, 'none');
    assert.equal(run('focus-change', { fitMode }).action, 'reveal');
    assert.equal(run('focus-change', { fitMode, follow: false }).action, 'none');
    assert.equal(run('select', { fitMode, follow: false }).action, 'reveal');
    assert.equal(run('select', { fitMode, focusVisible: true }).action, 'none');
    assert.deepEqual(run('terminal', { fitMode, follow: false }), { fitMode, follow: false, action: 'none' });
  }
});

test('viewportAction: a graph that fits never reveals, whatever the event', () => {
  for (const event of ['first-entry', 'fit', 'follow', 'relayout', 'panel', 'open-update', 'focus-change', 'select', 'terminal', 'manual']) {
    for (const fitMode of ['readable', 'overview', 'manual']) {
      for (const follow of [true, false]) {
        const result = viewportAction({ event, fitMode, follow, graphFits: true, focusVisible: false });
        assert.notEqual(result.action, 'reveal', `${event} ${fitMode} follow=${follow}`);
      }
    }
  }
});

test('zoomScrollTarget keeps the pointer anchor within 2 px, including centred to overflowing', () => {
  const canvas = { w: 800, h: 500 };
  const content = { w: 700, h: 1200 };
  const worldAt = (target, k, point, kk) => {
    const offset = sizerOffset(content, kk, canvas);
    return { x: (point.x + target.left - offset.x) / kk, y: (point.y + target.top - offset.y) / kk };
  };
  // centred horizontally at 0.9 (630 < 800), overflowing vertically: zoom to 1.25 makes it overflow in both axes
  let scroll = { left: 0, top: 120 };
  let k = 0.9;
  const point = { x: 300, y: 200 };
  const before = worldAt(scroll, k, point, k);
  const next = zoomScrollTarget({ scroll, content, k, nextK: 1.25, point, canvas });
  const after = worldAt(next, 1.25, point, next.k);
  assert.ok(Math.abs(before.x - after.x) <= 2 / 1.25 + 1e-6 && Math.abs(before.y - after.y) <= 2 / 1.25 + 1e-6, `${JSON.stringify(before)} vs ${JSON.stringify(after)}`);
  assert.equal(next.k, 1.25);
  // zoom out until centred again: the scroll clamps to 0 horizontally
  const out = zoomScrollTarget({ scroll: { left: 40, top: 300 }, content, k: 1.25, nextK: 0.5, point, canvas });
  assert.equal(out.left, 0);
  assert.ok(out.top >= 0 && out.top <= Math.max(0, content.h * 0.5 - canvas.h));
  // zoom limits clamp the scale
  assert.equal(zoomScrollTarget({ scroll, content, k, nextK: 9, point, canvas }).k, MAX_ZOOM);
  assert.equal(zoomScrollTarget({ scroll, content, k, nextK: 0.01, point, canvas }).k, MIN_ZOOM);
  // pinch: spreading the fingers zooms in about their midpoint
  const pinch = pinchScrollTarget({ scroll: { left: 0, top: 0 }, content, k: 1, start: [{ x: 300, y: 200 }, { x: 400, y: 200 }], now: [{ x: 250, y: 200 }, { x: 450, y: 200 }], canvas });
  assert.ok(pinch.k > 1.5 && pinch.k <= MAX_ZOOM);
});

test('anchors: the same node returns to the same viewport offset after a relayout, clamped to bounds', () => {
  const canvas = { w: 800, h: 500 };
  const positions = new Map([['a', { x: 24, y: 24, w: 256, h: 144 }], ['b', { x: 24, y: 600, w: 256, h: 144 }], ['c', { x: 24, y: 1100, w: 256, h: 144 }]]);
  const content = { w: 800, h: 1400 };
  const anchor = pickAnchor({ positions, order: ['a', 'b', 'c'], scroll: { left: 0, top: 520 }, k: 0.9, canvas, content });
  assert.equal(anchor.id, 'b');
  assert.ok(Math.abs(anchor.dy - (600 * 0.9 - 520)) < 1e-9);
  // the layout changes (b moves down 100) and the scale is kept: scroll follows by the same amount
  const moved = scrollForAnchor({ rect: { ...positions.get('b'), y: 700 }, anchor, content: { w: 800, h: 1500 }, k: 0.9, canvas });
  assert.ok(Math.abs(moved.top - 610) < 1e-9);
  // clamp: a target beyond the end of the content
  const clamped = scrollForAnchor({ rect: { ...positions.get('b'), y: 5000 }, anchor, content, k: 0.9, canvas });
  assert.equal(clamped.top, Math.max(0, 1400 * 0.9 - 500));
  assert.equal(pickAnchor({ positions, order: ['a'], scroll: { left: 0, top: 900 }, k: 0.9, canvas, content }), null);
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

test('neighbor (narrow): Up and Down skip ghost-only rows and Home/End/round shortcuts still work', () => {
  const { graph, layout } = setup('existing-source-local', { layout: { orientation: 'vertical', width: 508 } });
  assert.ok(graph.index.has('ghost-next'), 'the fixture has a forthcoming-stage ghost row');
  const go = (id, key) => neighbor(graph, layout, id, key, 'vertical');
  // the unfinished reviewers sit two to a row; the third drops to the next row; the ghost row is skipped on the way to the outcome
  assert.equal(go('round-1-r0', 'ArrowRight'), 'round-1-r1');
  assert.equal(go('round-1-r0', 'ArrowDown'), 'round-1-r2');
  assert.equal(go('round-1-r2', 'ArrowDown'), 'outcome', 'a ghost-only row is never a stop');
  assert.equal(go('outcome', 'ArrowUp'), 'round-1-r2');
  assert.equal(go('ghost-next', 'ArrowUp'), null, 'a ghost has no keyboard neighbours');
  assert.equal(go('round-1-r1', 'Home'), 'task');
  assert.equal(go('task', 'End'), 'outcome');
  assert.equal(go('task', ']'), 'round-1-r0');
});

test('escapeTarget: native close requests follow the same priorities as the Escape key', () => {
  const none = { dialogOpen: false, exportOpen: false, targetInExport: false, panelOpen: true, fullscreen: false, targetEditable: false };
  // sheet open, nothing else: close the sheet
  assert.equal(escapeTarget({ ...none }), 'panel');
  // a confirmation dialog on top owns the request
  assert.equal(escapeTarget({ ...none, dialogOpen: true }), 'none');
  // an open export form with focus inside cancels the export first, and an editable field outside it is left alone
  assert.equal(escapeTarget({ ...none, exportOpen: true, targetInExport: true, targetEditable: true }), 'export');
  assert.equal(escapeTarget({ ...none, exportOpen: true, targetInExport: false, targetEditable: true }), 'none');
  // after the sheet closes, a later press may leave full screen
  assert.equal(escapeTarget({ ...none, panelOpen: false, fullscreen: true }), 'fullscreen');
});

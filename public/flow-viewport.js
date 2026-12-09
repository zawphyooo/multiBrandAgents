// Pure viewport math and keyboard navigation for the Flow view. A view is { x, y, k }: screen = world * k + (x, y).
export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 1.6;
/** Fit may zoom in this far when the graph is small, so it fills the canvas. */
export const FIT_MAX_ZOOM = 1.25;

export const clampZoom = k => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number.isFinite(k) ? k : 1));

/** Zoom to `nextK` keeping the world point under `point` (screen coordinates) fixed. */
export function zoomAt(view, nextK, point) {
  const k = clampZoom(nextK);
  const worldX = (point.x - view.x) / view.k;
  const worldY = (point.y - view.y) / view.k;
  return { k, x: point.x - worldX * k, y: point.y - worldY * k };
}

/** Two-finger pinch: `start` and `now` are [p0, p1] screen points; the world point under the start centre follows the new centre. */
export function pinchZoom(view, start, now) {
  const dist = ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y) || 1;
  const mid = ([a, b]) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const k = clampZoom(view.k * (dist(now) / dist(start)));
  const from = mid(start);
  const to = mid(now);
  const worldX = (from.x - view.x) / view.k;
  const worldY = (from.y - view.y) / view.k;
  return { k, x: to.x - worldX * k, y: to.y - worldY * k };
}

/** The view that fits `bounds` ({w,h}) into a viewport ({w,h}); zooms in at most to `maxZoom` (default 1.25). */
export function fitBounds(bounds, viewport, padding = 0, maxZoom = FIT_MAX_ZOOM) {
  const k = clampZoom(Math.min(maxZoom, (viewport.w - 2 * padding) / Math.max(1, bounds.w), (viewport.h - 2 * padding) / Math.max(1, bounds.h)));
  return { k, x: (viewport.w - bounds.w * k) / 2, y: (viewport.h - bounds.h * k) / 2 };
}

/** The view that puts the centre of `rect` ({x,y,w,h}, world coordinates) at the viewport centre. */
export function centerOn(rect, viewport, k = 1) {
  return { k, x: viewport.w / 2 - (rect.x + rect.w / 2) * k, y: viewport.h / 2 - (rect.y + rect.h / 2) * k };
}

/** True when `rect` (world coordinates) is fully inside the viewport under `view`. */
export function isVisible(rect, view, viewport) {
  const left = rect.x * view.k + view.x;
  const top = rect.y * view.k + view.y;
  return left >= 0 && top >= 0 && left + rect.w * view.k <= viewport.w && top + rect.h * view.k <= viewport.h;
}

/** The bounding rect of several rects. */
export function unionRect(rects) {
  if (!rects.length) return null;
  const x = Math.min(...rects.map(r => r.x));
  const y = Math.min(...rects.map(r => r.y));
  return { x, y, w: Math.max(...rects.map(r => r.x + r.w)) - x, h: Math.max(...rects.map(r => r.y + r.h)) - y };
}

const center = (rect, axis) => (axis === 'x' ? rect.x + rect.w / 2 : rect.y + rect.h / 2);

function nearest(layout, candidates, from, axis) {
  const target = center(layout.positions.get(from), axis);
  let best = null;
  let bestDistance = Infinity;
  for (const id of candidates) {
    const distance = Math.abs(center(layout.positions.get(id), axis) - target);
    if (distance < bestDistance) {
      best = id;
      bestDistance = distance;
    }
  }
  return best;
}

/** Lane `index` of a column with `from` lanes mapped onto a column with `to` lanes: round(index / (from-1) * (to-1)), ties to the lower lane. */
export function mapLane(index, from, to) {
  if (from <= 1 || to <= 1) return 0;
  const numerator = index * (to - 1);
  const denominator = from - 1;
  return Math.min(to - 1, Math.max(0, Math.ceil((2 * numerator - denominator) / (2 * denominator))));
}

/**
 * Narrow layout: arrows follow the visual rows (nodes sharing a top edge form a row). Up/Down step to the nearest row that
 * holds a real node (a ghost-only row is skipped) and land on the nearest horizontal lane; Left/Right move inside the row.
 */
function visualNeighbor(graph, layout, id, key) {
  const real = layout.order.filter(other => graph.index.get(other)?.kind !== 'ghost' || layout.groupNodes.some(group => group.id === other));
  const rows = [];
  for (const other of real) {
    const rect = layout.positions.get(other);
    const row = rows.find(candidate => Math.abs(candidate.y - rect.y) < 1);
    if (row) row.ids.push(other);
    else rows.push({ y: rect.y, ids: [other] });
  }
  rows.sort((a, b) => a.y - b.y);
  for (const row of rows) row.ids.sort((a, b) => layout.positions.get(a).x - layout.positions.get(b).x);
  const at = rows.findIndex(row => row.ids.includes(id));
  if (at < 0) return null;
  if (key === 'ArrowLeft' || key === 'ArrowRight') return rows[at].ids[rows[at].ids.indexOf(id) + (key === 'ArrowRight' ? 1 : -1)] ?? null;
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return null;
  const next = rows[at + (key === 'ArrowDown' ? 1 : -1)];
  return next ? nearest(layout, next.ids, id, 'x') : null;
}

/**
 * Keyboard neighbour of visible node `id` for `key` (ArrowLeft/Right/Up/Down, Home, End, '[' , ']').
 * Returns a visible id, or null when there is nothing in that direction. Never returns a ghost node.
 *
 * Horizontal (desktop) follows workflow order and is independent of how the columns wrap into rows: Right/Left step to the
 * next/previous logical column that holds a real node (a ghost-only column is skipped; at the end of a wrapped row the
 * step continues with the next row's first column) and land on the nearest relative lane (mapLane); Up/Down step lanes
 * inside the column and stop at its ends. Vertical (narrow): left/right change chip in the row, up/down change row.
 */
export function neighbor(graph, layout, id, key, orientation = 'horizontal') {
  const cell = layout.cells.get(id);
  const isGhost = other => graph.index.get(other)?.kind === 'ghost';
  if (key === 'Home') return layout.order.includes('task') ? 'task' : (layout.order[0] ?? null);
  if (key === 'End') return layout.order.includes('outcome') ? 'outcome' : (layout.order.findLast(other => !isGhost(other)) ?? null);
  if (!cell || isGhost(id)) return null;
  if (key === '[' || key === ']') {
    const anchors = layout.roundAnchors;
    let current = anchors.findIndex(anchor => anchor.id === id);
    if (current < 0) {
      const group = graph.index.get(id)?.group;
      const round = group ? Number(group.slice('round-'.length)) : null;
      current = anchors.findIndex(anchor => anchor.rounds && round !== null && round >= anchor.rounds[0] && round <= anchor.rounds[1]);
    }
    if (current < 0) return key === ']' ? (anchors[0]?.id ?? null) : null;
    return anchors[current + (key === ']' ? 1 : -1)]?.id ?? null;
  }
  if (orientation === 'vertical') return visualNeighbor(graph, layout, id, key);
  const inColumn = col => layout.order.filter(other => layout.cells.get(other).col === col && !isGhost(other));
  const horizontal = true;
  const stepStage = key === (horizontal ? 'ArrowRight' : 'ArrowDown') ? 1 : key === (horizontal ? 'ArrowLeft' : 'ArrowUp') ? -1 : 0;
  const stepLane = key === (horizontal ? 'ArrowDown' : 'ArrowRight') ? 1 : key === (horizontal ? 'ArrowUp' : 'ArrowLeft') ? -1 : 0;
  if (stepStage) {
    const columns = [...new Set(layout.order.map(other => layout.cells.get(other).col))].sort((a, b) => a - b);
    for (let at = columns.indexOf(cell.col) + stepStage; at >= 0 && at < columns.length; at += stepStage) {
      const next = inColumn(columns[at]);
      if (!next.length) continue; // a ghost-only column
      const here = inColumn(cell.col);
      return next[mapLane(Math.max(0, here.indexOf(id)), here.length, next.length)];
    }
    return null;
  }
  if (stepLane) {
    const same = inColumn(cell.col);
    return same[same.indexOf(id) + stepLane] ?? null;
  }
  return null;
}

// ---- Viewport policy (pure; flow-view.js performs the returned action) ----------------------------------------------

/**
 * One row of the desktop viewport event table. `fitMode` is 'readable' (default), 'overview' (Fit) or 'manual' (the user
 * scrolled, dragged or zoomed). `event`: 'first-entry', 'relayout' (topology, collapse or an actual canvas resize with the
 * details closed), 'panel' (the drawer opened or closed), 'open-update' (SSE topology or a size observation while the drawer
 * is open), 'fit' (Fit button or 0), 'manual', 'follow', 'focus-change' (the focus target moved), 'select', 'terminal'.
 * Returns { fitMode, follow, action }. Actions: 'place' (readable placement at the start or the live target), 'restore' (saved
 * view), 'rebuild' (recompute for the mode, keep the visible anchor), 'refit' (one overview fit), 'rewrap' (fixed-scale
 * rewrap for the new canvas width, keep the anchor), 'pin' (keep scale and wrap budget, update within them, keep the anchor),
 * 'reveal' (scroll the focus target in when it is not visible), 'none'. A graph that fits never reveals.
 */
export function viewportAction({ event, fitMode = 'readable', follow = true, graphFits = false, focusVisible = false } = {}) {
  const needsReveal = !graphFits && !focusVisible;
  const keep = { fitMode, follow };
  switch (event) {
    case 'first-entry': return { ...keep, action: fitMode === 'readable' ? 'place' : 'restore' };
    case 'relayout': return { ...keep, action: fitMode === 'readable' ? 'rebuild' : fitMode === 'overview' ? 'refit' : 'pin' };
    case 'panel': return { ...keep, action: fitMode === 'manual' ? 'pin' : 'rewrap' };
    case 'open-update': return { ...keep, action: 'pin' };
    case 'fit': return { fitMode: 'overview', follow, action: 'refit' };
    case 'manual': return { fitMode: 'manual', follow: false, action: 'none' };
    case 'follow': return { ...keep, follow: true, action: needsReveal ? 'reveal' : 'none' };
    case 'focus-change': return { ...keep, action: follow && needsReveal ? 'reveal' : 'none' };
    case 'select': return { ...keep, action: needsReveal ? 'reveal' : 'none' };
    default: return { ...keep, action: 'none' }; // 'terminal' and anything unknown
  }
}

// ---- Scroll-based zoom and anchors ---------------------------------------------------------------------------------
// The desktop canvas centres a smaller graph (auto margins) and scrolls a larger one, so the view translation is
// (sizer offset - scroll), not a free x/y. These helpers keep the world point under the pointer, or a node, fixed.

/** Centring offset of the sizer for graph size `content` ({w,h} at scale k) inside `canvas` ({w,h}). */
export const sizerOffset = (content, k, canvas) => ({ x: Math.max(0, (canvas.w - content.w * k) / 2), y: Math.max(0, (canvas.h - content.h * k) / 2) });

/** The scroll position that makes `scroll` valid for the sizer at scale `k`. */
export const clampScroll = (scroll, content, k, canvas) => ({
  left: Math.min(Math.max(0, scroll.left), Math.max(0, content.w * k - canvas.w)),
  top: Math.min(Math.max(0, scroll.top), Math.max(0, content.h * k - canvas.h)),
});

/**
 * Scroll target after zooming from `k` to `nextK` about `point` (canvas-relative CSS px) so the world point under the pointer
 * stays put, including the transition between a centred and an overflowing graph. Returns { k, left, top }.
 */
export function zoomScrollTarget({ scroll, content, k, nextK, point, canvas }) {
  const offset = sizerOffset(content, k, canvas);
  const view = { k, x: offset.x - scroll.left, y: offset.y - scroll.top };
  const next = zoomAt(view, nextK, point);
  const nextOffset = sizerOffset(content, next.k, canvas);
  return { k: next.k, ...clampScroll({ left: nextOffset.x - next.x, top: nextOffset.y - next.y }, content, next.k, canvas) };
}

/** Two-finger pinch version of zoomScrollTarget: `start` and `now` are [p0, p1] canvas-relative points. */
export function pinchScrollTarget({ scroll, content, k, start, now, canvas }) {
  const offset = sizerOffset(content, k, canvas);
  const next = pinchZoom({ k, x: offset.x - scroll.left, y: offset.y - scroll.top }, start, now);
  const nextOffset = sizerOffset(content, next.k, canvas);
  return { k: next.k, ...clampScroll({ left: nextOffset.x - next.x, top: nextOffset.y - next.y }, content, next.k, canvas) };
}

/** The first node (in layout order) whose box intersects the canvas viewport: { id, dx, dy } = its offset from the viewport's top-left. */
export function pickAnchor({ positions, order, scroll, k, canvas, content }) {
  const offset = sizerOffset(content, k, canvas);
  for (const id of order) {
    const rect = positions.get(id);
    if (!rect) continue;
    const left = rect.x * k + offset.x - scroll.left;
    const top = rect.y * k + offset.y - scroll.top;
    if (left + rect.w * k > 0 && top + rect.h * k > 0 && left < canvas.w && top < canvas.h) return { id, dx: left, dy: top };
  }
  return null;
}

/** Scroll that puts the anchor node back at the same viewport offset under the new layout, scale and canvas size. */
export function scrollForAnchor({ rect, anchor, content, k, canvas }) {
  const offset = sizerOffset(content, k, canvas);
  return clampScroll({ left: rect.x * k + offset.x - anchor.dx, top: rect.y * k + offset.y - anchor.dy }, content, k, canvas);
}

/**
 * Which surface one Escape press acts on: 'none' | 'export' | 'panel' | 'fullscreen'.
 * Order: native dialog > export form (focus inside it) > editable field (does nothing) > details panel > full screen.
 */
export function escapeTarget({ dialogOpen = false, exportOpen = false, targetInExport = false, panelOpen = false, fullscreen = false, targetEditable = false } = {}) {
  if (dialogOpen) return 'none';
  if (exportOpen && targetInExport) return 'export';
  if (targetEditable) return 'none';
  if (panelOpen) return 'panel';
  if (fullscreen) return 'fullscreen';
  return 'none';
}

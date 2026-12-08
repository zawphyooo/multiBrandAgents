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
  const inColumn = col => layout.order.filter(other => layout.cells.get(other).col === col && !isGhost(other));
  const horizontal = orientation !== 'vertical';
  const stepStage = key === (horizontal ? 'ArrowRight' : 'ArrowDown') ? 1 : key === (horizontal ? 'ArrowLeft' : 'ArrowUp') ? -1 : 0;
  const stepLane = key === (horizontal ? 'ArrowDown' : 'ArrowRight') ? 1 : key === (horizontal ? 'ArrowUp' : 'ArrowLeft') ? -1 : 0;
  if (stepStage) {
    if (!horizontal) {
      const next = inColumn(cell.col + stepStage);
      return next.length ? nearest(layout, next, id, 'x') : null;
    }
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
 * One row of the viewport event table. `event`: 'manual' (user scroll, drag, zoom, round chip), 'fit' (Fit button or 0),
 * 'follow' (Follow button or f), 'relayout' (topology, collapse or canvas size changed), 'focus-change' (the focus target
 * moved), 'select' (selection, Go to it, keyboard focus), 'terminal' (the run ended).
 * Returns { autoFit, follow, action }, action 'refit' | 'reveal' | 'none'. A graph that fits never reveals (no scrolling).
 * After a 'refit' the caller asks again with event 'focus-change' to decide whether a reveal is still needed.
 */
export function viewportAction({ event, autoFit, follow, graphFits = false, focusVisible = false } = {}) {
  const needsReveal = !graphFits && !focusVisible;
  switch (event) {
    case 'manual': return { autoFit: false, follow: false, action: 'none' };
    case 'fit': return { autoFit: true, follow, action: 'refit' };
    case 'follow': return { autoFit, follow: true, action: autoFit ? 'refit' : (needsReveal ? 'reveal' : 'none') };
    case 'relayout': return { autoFit, follow, action: autoFit ? 'refit' : (follow && needsReveal ? 'reveal' : 'none') };
    case 'focus-change': return { autoFit, follow, action: follow && needsReveal ? 'reveal' : 'none' };
    case 'select': return { autoFit, follow, action: needsReveal ? 'reveal' : 'none' };
    default: return { autoFit, follow, action: 'none' }; // 'terminal' and anything unknown
  }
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

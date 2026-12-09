// Pure, deterministic layout for the Flow view: a staged fan-out/fan-in DAG laid out in columns (or rows).
// No DOM access and no measuring; every size is a constant that styles.css mirrors as a custom property.
import { tk } from './i18n.js';
import { FIT_MAX_ZOOM, fitBounds } from './flow-viewport.js';

// Card geometry at graph scale k = 1 (styles.css mirrors it through custom properties set by flow-view.js).
export const NODE_W = 256;
export const NODE_H = 144; // English: 12 padding + slots 44/20/20/20 + 3 gaps of 4 + 2 border
export const NODE_H_MY = 168; // Burmese: slots 56/24/24/24
export const GAP_X = 48;
export const GAP_Y = 16;
export const GAP_V = 48; // narrow layout: space between stages
export const GROUP_PAD = 12;
export const GROUP_LABEL_H = 18;
export const PAD = 24;
/** Vertical space between wrapped rows: room for group rectangles (pad + label) and up to eight connector lanes between them. */
export const ROW_GAP = 120;
/** How far a wrap connector runs outside the nodes it joins. */
export const WRAP_MARGIN = 24;
/** Distance between parallel wrap connectors (at most eight lanes are reserved). */
export const LANE_GAP = 6;
export const MAX_LANES = 8;
// Narrow (vertical) layout: outer inset, routing gutter beside grouped cards, column gap and the two-column minimum.
export const NARROW_OUTER = 12;
export const NARROW_GUTTER = 16;
export const NARROW_COL_GAP = 12;
export const NARROW_MIN_CARD = 208;
export const NARROW_ROW_GAP = 12;
/** Viewport width at or below which the vertical layout is used; styles.css has a matching media query. */
export const FLOW_NARROW_PX = 760;

/** Heights of one card for the interface language (Burmese needs taller line boxes). */
export const nodeHeightFor = language => (language === 'my' ? NODE_H_MY : NODE_H);

/** Measured graph width at which two reviewer columns fit: 2 x 208 + 12 + 2 x (12 outer + 12 group inset + 16 gutter) = 508. */
export const NARROW_TWO_COLUMN_MIN = 2 * NARROW_MIN_CARD + NARROW_COL_GAP + 2 * (NARROW_OUTER + GROUP_PAD + NARROW_GUTTER);

/** Reviewer columns in the narrow layout for a measured graph width: 2 from 508 px, otherwise 1. */
export const narrowColumnsFor = width => (width >= NARROW_TWO_COLUMN_MIN ? 2 : 1);

export function layoutKey(topologySig, orientation, collapsed, chipColumns, availableWidth = 0, nodeH = NODE_H) {
  return `${topologySig}|${orientation}|${[...collapsed].sort().join(',')}|${chipColumns}|${Math.round(availableWidth)}|${nodeH}`;
}

/**
 * Which round ranges fold into one group node. With more than 3 rounds, completed rounds other than the first and
 * the last two fold, unless they hold a running node, a decision, the selected node, or the user expanded them.
 * Returns a Set of group ids such as `group:2-7`.
 */
export function collapsedRanges(graph, { expandedRounds = new Set(), selectedId = null } = {}) {
  const groups = [...(graph.groups ?? [])].sort((a, b) => a.round - b.round);
  const collapsed = new Set();
  if (groups.length <= 3) return collapsed;
  const selectedGroup = selectedId ? graph.index.get(selectedId)?.group : null;
  const candidates = groups.slice(1, -2).map(group => {
    const foldable = group.done && !group.hasLive && !group.hasDecision && group.id !== selectedGroup && !expandedRounds.has(group.round);
    return { group, foldable };
  });
  let run = [];
  const flush = () => {
    if (run.length) collapsed.add(`group:${run[0].round}-${run.at(-1).round}`);
    run = [];
  };
  for (const { group, foldable } of candidates) {
    if (foldable) run.push(group);
    else flush();
  }
  flush();
  return collapsed;
}

function rangeOf(id) {
  const match = /^group:(\d+)-(\d+)$/.exec(id);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** Orthogonal route for the narrow layout: straight between single cards; through the side gutters into and out of reviewer rows. */
function narrowEdge(a, b, fromReview, toReview, { gutterL, gutterR, mid, columns }) {
  const x1 = a.x + a.w / 2;
  const y1 = a.y + a.h;
  const x2 = b.x + b.w / 2;
  const y2 = b.y;
  if (!fromReview && !toReview) return x1 === x2 ? `M ${x1} ${y1} L ${x2} ${y2}` : `M ${x1} ${y1} L ${x1} ${(y1 + y2) / 2} L ${x2} ${(y1 + y2) / 2} L ${x2} ${y2}`;
  const gap = NARROW_ROW_GAP / 2;
  if (toReview) {
    // Fan out: down to the gap above the group, across to this reviewer's gutter, down to the gap above its row, in.
    const gutter = columns === 1 || x2 < mid ? gutterL : gutterR;
    const ya = y1 + (y2 - y1) / 2 - 12;
    const yr = y2 - gap;
    return `M ${x1} ${y1} L ${x1} ${ya} L ${gutter} ${ya} L ${gutter} ${yr} L ${x2} ${yr} L ${x2} ${y2}`;
  }
  // Join: out of the reviewer's bottom into the gap below its row, across to the gutter, down to the gap above the target.
  const gutter = columns === 1 || x1 < mid ? gutterL : gutterR;
  const yb = y1 + gap;
  const yj = y2 - 12;
  return `M ${x1} ${y1} L ${x1} ${yb} L ${gutter} ${yb} L ${gutter} ${yj} L ${x2} ${yj} L ${x2} ${y2}`;
}

/**
 * layoutGraph(graph, { orientation: 'horizontal' | 'vertical', collapsed: Set<groupId>, width, availableWidth, nodeH })
 * -> { positions: Map<id,{x,y,w,h}>, edgePaths: Map<edgeId,string>, edges, groupRects, bounds, visibleId, order, cells, roundAnchors, groupNodes }
 * Horizontal only: when `availableWidth` (px, > 0) is smaller than the single-row width, the columns wrap into rows (snake
 * layout): breaks fall only between columns and never inside a round group; rows stack top to bottom, each starting at
 * the left, and the edge from one row to the next runs right, down, back left, down. `rows` lists [{ cols, y, h }].
 * `order` is the DOM order of visible ids (stage, then lane). `cells` maps id -> { col, lane } (col = stage index).
 */
export function layoutGraph(graph, { orientation = 'horizontal', collapsed = new Set(), width = 0, availableWidth = 0, nodeH = NODE_H } = {}) {
  const vertical = orientation === 'vertical';
  const chipColumns = narrowColumnsFor(width);
  const ranges = [...collapsed].map(id => ({ id, range: rangeOf(id) })).filter(entry => entry.range);
  const hiddenTo = new Map(); // hidden node id -> group node id
  const groupNodes = []; // synthetic round-group nodes
  const roundGroups = new Map((graph.groups ?? []).map(group => [group.round, group]));
  for (const { id, range: [from, to] } of ranges) {
    const members = [];
    let firstColumn = Infinity;
    let reviews = 0;
    for (let round = from; round <= to; round += 1) {
      const group = roundGroups.get(round);
      if (!group) continue;
      for (const nodeId of group.nodeIds) {
        const node = graph.index.get(nodeId);
        hiddenTo.set(nodeId, id);
        members.push(nodeId);
        firstColumn = Math.min(firstColumn, node.column);
        if (node.kind === 'review') reviews += 1;
      }
    }
    if (!members.length) continue;
    groupNodes.push({
      id, kind: 'round-group', column: firstColumn, lane: 0, group: null, state: 'completed', tone: 'muted',
      titleKey: tk('flow.node.roundGroup'), titleParams: { from, to, rounds: to - from + 1, reviews },
      itemKey: null, needsDecision: false, hidden: members, range: [from, to],
    });
  }
  const groupIds = new Set(groupNodes.map(group => group.id));
  const visibleId = id => hiddenTo.get(id) ?? (graph.index.has(id) || groupIds.has(id) ? id : null);

  // Visible entities with their (possibly shared) logical column and lane.
  const entities = [];
  for (const node of graph.nodes) if (!hiddenTo.has(node.id)) entities.push({ id: node.id, node, column: node.column, lane: node.lane });
  for (const group of groupNodes) entities.push({ id: group.id, node: group, column: group.column, lane: 0 });
  // Hidden columns merge into the group's column: compress distinct columns in order.
  const keptColumns = new Set(entities.map(entity => entity.column));
  const columnList = [...keptColumns].sort((a, b) => a - b);
  const columnRank = new Map(columnList.map((column, index) => [column, index]));
  for (const entity of entities) entity.col = columnRank.get(entity.column);

  const byCol = new Map();
  for (const entity of entities) {
    if (!byCol.has(entity.col)) byCol.set(entity.col, []);
    byCol.get(entity.col).push(entity);
  }
  for (const list of byCol.values()) list.sort((a, b) => a.lane - b.lane || a.id.localeCompare(b.id));

  const positions = new Map();
  const cells = new Map();
  const order = [];
  const colCount = columnList.length;

  const rowOfCol = new Map(); // col -> row index
  let maxUnitCols = 1;
  const rows = [];
  if (!vertical) {
    const pitch = NODE_W + GAP_X;
    // Wrap units: consecutive columns of one round group stay together; every other column is its own unit.
    const units = [];
    for (let col = 0; col < colCount; col += 1) {
      const group = (byCol.get(col) ?? []).find(entity => entity.node.group)?.node.group ?? null;
      const last = units.at(-1);
      if (group && last?.group === group) last.cols.push(col);
      else units.push({ group, cols: [col] });
    }
    const colHeight = list => list.length * nodeH + (list.length - 1) * GAP_Y;
    let limit = availableWidth > 0 ? availableWidth - 2 * PAD - 2 * GROUP_PAD : Infinity;
    // Wrapping needs room outside the nodes for up to eight parallel connector lanes (both sides).
    if (colCount * pitch - GAP_X > limit) {
      const widest = Math.max(1, ...[...byCol.values()].map(list => list.length));
      limit -= 2 * (Math.min(MAX_LANES, widest) - 1) * LANE_GAP;
    }
    maxUnitCols = Math.max(1, ...units.map(unit => unit.cols.length));
    let current = null;
    for (const unit of units) {
      if (current && (current.cols.length + unit.cols.length) * pitch - GAP_X > limit) {
        rows.push(current);
        current = null;
      }
      if (!current) current = { cols: [] };
      current.cols.push(...unit.cols);
    }
    if (current) rows.push(current);
    let rowY = 0;
    rows.forEach((row, rowIndex) => {
      let tallest = 0;
      for (const col of row.cols) tallest = Math.max(tallest, colHeight(byCol.get(col) ?? []));
      row.y = rowY;
      row.h = tallest;
      row.cols.forEach((col, index) => {
        rowOfCol.set(col, rowIndex);
        const list = byCol.get(col) ?? [];
        const top = rowY + (tallest - colHeight(list)) / 2;
        list.forEach((entity, lane) => {
          positions.set(entity.id, { x: index * pitch, y: top + lane * (nodeH + GAP_Y), w: NODE_W, h: nodeH });
          cells.set(entity.id, { col, lane });
          order.push(entity.id);
        });
      });
      rowY += tallest + ROW_GAP;
    });
  } else {
    // Narrow layout: cards use the measured width. Ungrouped cards take the outer-inset width; reviewers sit inside their
    // round group, one or two columns wide, with a routing gutter between the group and the page edge.
    const full = Math.max(NARROW_MIN_CARD, width - 2 * NARROW_OUTER);
    const innerLeft = NARROW_OUTER + NARROW_GUTTER + GROUP_PAD;
    const inner = Math.max(NARROW_MIN_CARD, width - 2 * innerLeft);
    const chipW = (inner - (chipColumns - 1) * NARROW_COL_GAP) / chipColumns;
    let y = 0;
    let lastGroup = null;
    for (let col = 0; col < colCount; col += 1) {
      const list = byCol.get(col) ?? [];
      // Room for a round group's label and padding where a group starts or ends, so connectors never run through them.
      const group = list.find(entity => entity.node.group)?.node.group ?? null;
      if (col > 0 && group !== lastGroup) y += GROUP_PAD + GROUP_LABEL_H;
      lastGroup = group;
      const chips = list.filter(entity => entity.node.kind === 'review');
      const singles = list.filter(entity => entity.node.kind !== 'review');
      let rowHeight = 0;
      // Several non-review nodes of one column (an implement round's Implement and Test) stack vertically.
      singles.forEach((entity, index) => {
        const inGroup = Boolean(entity.node.group);
        positions.set(entity.id, { x: inGroup ? innerLeft : NARROW_OUTER, y: y + index * (nodeH + NARROW_ROW_GAP), w: inGroup ? inner : full, h: nodeH });
        rowHeight = Math.max(rowHeight, (index + 1) * nodeH + index * NARROW_ROW_GAP);
      });
      chips.forEach((entity, index) => {
        const cx = index % chipColumns;
        const cy = Math.floor(index / chipColumns);
        positions.set(entity.id, { x: innerLeft + cx * (chipW + NARROW_COL_GAP), y: y + cy * (nodeH + NARROW_ROW_GAP), w: chipW, h: nodeH });
      });
      if (chips.length) {
        const chipRows = Math.ceil(chips.length / chipColumns);
        rowHeight = Math.max(rowHeight, chipRows * nodeH + (chipRows - 1) * NARROW_ROW_GAP);
      }
      list.forEach((entity, lane) => {
        cells.set(entity.id, { col, lane });
        order.push(entity.id);
      });
      y += rowHeight + GAP_V;
    }
  }

  // Round group rectangles (only for rounds that are visible).
  const groupRects = new Map();
  for (const group of graph.groups ?? []) {
    const rects = group.nodeIds.filter(id => positions.has(id)).map(id => positions.get(id));
    if (!rects.length) continue;
    const x0 = Math.min(...rects.map(r => r.x));
    const y0 = Math.min(...rects.map(r => r.y));
    const x1 = Math.max(...rects.map(r => r.x + r.w));
    const y1 = Math.max(...rects.map(r => r.y + r.h));
    groupRects.set(group.id, {
      x: x0 - GROUP_PAD, y: y0 - GROUP_PAD - GROUP_LABEL_H, w: x1 - x0 + 2 * GROUP_PAD, h: y1 - y0 + 2 * GROUP_PAD + GROUP_LABEL_H,
    });
  }

  // Visible edges (collapsed ranges fold into their group node; duplicates dropped).
  const entries = [];
  const seen = new Set();
  for (const edge of graph.edges) {
    const from = hiddenTo.get(edge.from) ?? edge.from;
    const to = hiddenTo.get(edge.to) ?? edge.to;
    if (from === to) continue;
    const id = from === edge.from && to === edge.to ? edge.id : `${from}->${to}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!positions.has(from) || !positions.has(to)) continue;
    entries.push({ id, from, to, state: edge.state, rowA: vertical ? 0 : rowOfCol.get(cells.get(from).col), rowB: vertical ? 0 : rowOfCol.get(cells.get(to).col) });
  }
  // Wrap connectors between the same two rows get parallel lanes: the upper source runs outermost on the right and lowest,
  // the upper target innermost on the left, so no two connectors cross. At most eight lanes are reserved.
  const lanes = new Map(); // edge id -> { index, count, targetIndex }
  let laneCount = 1;
  if (!vertical) {
    const byBoundary = new Map();
    for (const entry of entries) if (entry.rowA !== entry.rowB) byBoundary.set(entry.rowA, [...(byBoundary.get(entry.rowA) ?? []), entry]);
    for (const list of byBoundary.values()) {
      const bySource = [...list].sort((p, q) => positions.get(p.from).y - positions.get(q.from).y || positions.get(p.to).y - positions.get(q.to).y || p.id.localeCompare(q.id));
      const byTarget = [...list].sort((p, q) => positions.get(p.to).y - positions.get(q.to).y || positions.get(p.from).y - positions.get(q.from).y || p.id.localeCompare(q.id));
      bySource.forEach((entry, index) => lanes.set(entry.id, { index, count: list.length, target: byTarget.indexOf(entry) }));
      laneCount = Math.max(laneCount, Math.min(MAX_LANES, list.length));
    }
  }
  const laneExtra = (laneCount - 1) * LANE_GAP;

  // Shift so that the minimum x (horizontal) and y are PAD, leaving room outside the nodes for the wrap lanes.
  let minX = Infinity;
  let minY = Infinity;
  for (const rect of [...positions.values(), ...groupRects.values()]) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; }
  const dx = vertical ? 0 : PAD - minX + laneExtra;
  const dy = PAD - minY;
  let maxX = 0;
  let maxY = 0;
  for (const rect of [...positions.values(), ...groupRects.values()]) {
    rect.x += dx;
    rect.y += dy;
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
  }
  const bounds = { x: 0, y: 0, w: vertical ? Math.max(width, maxX + NARROW_OUTER) : maxX + PAD + laneExtra, h: maxY + PAD };

  const edges = [];
  const edgePaths = new Map();
  const gutterL = NARROW_OUTER + NARROW_GUTTER / 2 - 2;
  const gutterR = bounds.w - gutterL;
  for (const { id, from, to, state, rowA, rowB } of entries) {
    const a = positions.get(from);
    const b = positions.get(to);
    edges.push({ id, from, to, state });
    if (!vertical) {
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      if (cells.get(from).col === cells.get(to).col) {
        // Same column (Implement → Test): a vertical edge from the bottom of one card to the top of the next.
        const cx = a.x + a.w / 2;
        const [top, bottom] = a.y < b.y ? [a, b] : [b, a];
        edgePaths.set(id, `M ${cx} ${top.y + top.h} L ${cx} ${bottom.y}`);
      } else if (rowA !== rowB) {
        // Wrap connector: out to the right, down into the lane below the row, back left past the start, down, in.
        const lane = lanes.get(id);
        const upper = Math.min(MAX_LANES - 1, lane.count - 1 - lane.index); // outermost lane for the upper source
        const xr = x1 + WRAP_MARGIN + upper * LANE_GAP;
        const xl = x2 - WRAP_MARGIN - Math.min(MAX_LANES - 1, lane.target) * LANE_GAP;
        const ym = rows[rowA].y + rows[rowA].h + dy + ROW_GAP / 2 + (upper - (Math.min(MAX_LANES, lane.count) - 1) / 2) * LANE_GAP;
        edgePaths.set(id, `M ${x1} ${y1} L ${xr} ${y1} L ${xr} ${ym} L ${xl} ${ym} L ${xl} ${y2} L ${x2} ${y2}`);
      } else {
        const d = (x2 - x1) / 2;
        edgePaths.set(id, `M ${x1} ${y1} C ${x1 + d} ${y1}, ${x2 - d} ${y2}, ${x2} ${y2}`);
      }
    } else {
      edgePaths.set(id, narrowEdge(a, b, graph.index.get(from)?.kind === 'review', graph.index.get(to)?.kind === 'review', { gutterL, gutterR, mid: bounds.w / 2, columns: chipColumns }));
    }
  }

  // Round anchors for [ and ]: first visible node of each round, or the folded group node.
  const roundAnchors = [];
  const doneRanges = new Set();
  for (const group of [...(graph.groups ?? [])].sort((a, b) => a.round - b.round)) {
    const hidden = hiddenTo.get(group.nodeIds[0]);
    if (hidden) {
      if (!doneRanges.has(hidden)) {
        doneRanges.add(hidden);
        roundAnchors.push({ id: hidden, rounds: rangeOf(hidden) });
      }
    } else {
      roundAnchors.push({ id: group.nodeIds[0], rounds: [group.round, group.round] });
    }
  }

  const unitWidth = vertical ? bounds.w : maxUnitCols * (NODE_W + GAP_X) - GAP_X + 2 * GROUP_PAD + 2 * PAD;
  return { orientation, nodeH, unitWidth, laneCount, rows: rows.map(row => ({ cols: [...row.cols], y: row.y + dy, h: row.h })), wrapped: rows.length > 1, availableWidth, positions, edgePaths, edges, groupRects, bounds, visibleId, order, cells, roundAnchors, groupNodes, collapsed: new Set(collapsed) };
}

/**
 * Picks the wrap width that lets the graph fill `viewport` ({w,h}) at the largest zoom (capped by `maxZoom`).
 * Tries a ladder of target zoom levels, widest layout first, and keeps the first one that is at least 8% better (so a graph that already fits stays on one row).
 * Returns { layout, availableWidth, view } where view = fitBounds(layout.bounds, viewport).
 */
export function fitLayout(graph, { collapsed = new Set(), viewport, padding = 8, maxZoom = FIT_MAX_ZOOM, nodeH = NODE_H } = {}) {
  if (!viewport || viewport.w <= 0 || viewport.h <= 0) {
    return { layout: layoutGraph(graph, { collapsed, nodeH }), availableWidth: 0, view: null };
  }
  let best = null;
  for (const zoom of [0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 1, 1.1, maxZoom]) {
    const availableWidth = Math.floor((viewport.w - 2 * padding) / zoom);
    const layout = layoutGraph(graph, { collapsed, availableWidth, nodeH });
    const view = fitBounds(layout.bounds, viewport, padding, maxZoom);
    if (!best || view.k > best.view.k * 1.08) best = { layout, availableWidth, view };
  }
  return best;
}

/** Readable scale for multi-row graphs; a graph that fits one row may grow to FIT_MAX_ZOOM. */
export const READABLE_ZOOM = 0.9;

/**
 * The readable (default) desktop layout: the wrap budget is the canvas width less the fit padding, divided by 0.90, so
 * round units wrap onto rows that fit at k = 0.90. A one-row graph may grow with the canvas up to `maxZoom`; overflow in
 * height scrolls, and a unit wider than the budget may overflow horizontally.
 * Returns { layout, availableWidth, k }. `k` is the scale to render at.
 */
export function readableLayout(graph, { collapsed = new Set(), viewport, padding = 8, maxZoom = FIT_MAX_ZOOM, nodeH = NODE_H } = {}) {
  const availableWidth = Math.max(1, Math.floor((viewport.w - 2 * padding) / READABLE_ZOOM));
  const layout = layoutGraph(graph, { collapsed, availableWidth, nodeH });
  const k = layout.wrapped ? READABLE_ZOOM : Math.min(maxZoom, Math.max(READABLE_ZOOM, (viewport.w - 2 * padding) / Math.max(1, layout.bounds.w)));
  return { layout, availableWidth, k };
}

/** The same layout re-wrapped for a new canvas width at a fixed scale (the drawer opened or closed). */
export function rewrapAtScale(graph, { collapsed = new Set(), viewportWidth, k, padding = 8, nodeH = NODE_H } = {}) {
  const availableWidth = Math.max(1, Math.floor((viewportWidth - 2 * padding) / k));
  return { layout: layoutGraph(graph, { collapsed, availableWidth, nodeH }), availableWidth, k };
}

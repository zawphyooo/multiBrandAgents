// Pure, deterministic layout for the Flow view: a staged fan-out/fan-in DAG laid out in columns (or rows).
// No DOM access and no measuring; every size is a constant that styles.css mirrors as a custom property.
import { tk } from './i18n.js';
import { FIT_MAX_ZOOM, fitBounds } from './flow-viewport.js';

export const NODE_W = 232;
export const NODE_H = 104;
export const GAP_X = 64;
export const GAP_Y = 16;
export const GAP_V = 48; // vertical layout: space between rows (short connectors)
export const GROUP_PAD = 12;
export const GROUP_LABEL_H = 18;
export const PAD = 24;
export const MIN_CHIP = 136;
export const CHIP_H = 88;
export const CHIP_GAP = 8;
/** Vertical space between wrapped rows: room for group rectangles (pad + label) and a connector lane between them. */
export const ROW_GAP = 96;
/** How far a wrap connector runs outside the nodes it joins. */
export const WRAP_MARGIN = 24;
/** Viewport width at or below which the vertical layout is used; styles.css has a matching media query. */
export const FLOW_NARROW_PX = 760;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Number of chip columns in the vertical layout for a container of `width` px (1 at 320, 2 from about 380). */
export function chipColumnsFor(width) {
  return clamp(Math.floor((width - 2 * GROUP_PAD - 2 * PAD + CHIP_GAP) / (MIN_CHIP + CHIP_GAP)), 1, 2);
}

export function layoutKey(topologySig, orientation, collapsed, chipColumns, availableWidth = 0) {
  return `${topologySig}|${orientation}|${[...collapsed].sort().join(',')}|${chipColumns}|${Math.round(availableWidth)}`;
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

/**
 * layoutGraph(graph, { orientation: 'horizontal' | 'vertical', collapsed: Set<groupId>, chipColumns, width })
 * -> { positions: Map<id,{x,y,w,h}>, edgePaths: Map<edgeId,string>, edges, groupRects, bounds, visibleId, order, cells, roundAnchors, groupNodes }
 * Horizontal only: when `availableWidth` (px, > 0) is smaller than the single-row width, the columns wrap into rows (snake
 * layout): breaks fall only between columns and never inside a round group; rows stack top to bottom, each starting at
 * the left, and the edge from one row to the next runs right, down, back left, down. `rows` lists [{ cols, y, h }].
 * `order` is the DOM order of visible ids (stage, then lane). `cells` maps id -> { col, lane } (col = stage index).
 */
export function layoutGraph(graph, { orientation = 'horizontal', collapsed = new Set(), chipColumns = 1, width = 0, availableWidth = 0 } = {}) {
  const vertical = orientation === 'vertical';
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
  const contentWidth = Math.max(NODE_W, width - 2 * PAD);

  const rowOfCol = new Map(); // col -> row index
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
    const limit = availableWidth > 0 ? availableWidth - 2 * PAD - 2 * GROUP_PAD : Infinity;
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
      for (const col of row.cols) {
        const list = byCol.get(col) ?? [];
        tallest = Math.max(tallest, list.length * NODE_H + (list.length - 1) * GAP_Y);
      }
      row.y = rowY;
      row.h = tallest;
      row.cols.forEach((col, index) => {
        rowOfCol.set(col, rowIndex);
        const list = byCol.get(col) ?? [];
        const height = list.length * NODE_H + (list.length - 1) * GAP_Y;
        const top = rowY + (tallest - height) / 2;
        list.forEach((entity, lane) => {
          positions.set(entity.id, { x: index * pitch, y: top + lane * (NODE_H + GAP_Y), w: NODE_W, h: NODE_H });
          cells.set(entity.id, { col, lane });
          order.push(entity.id);
        });
      });
      rowY += tallest + ROW_GAP;
    });
  } else {
    const chipW = (contentWidth - 2 * GROUP_PAD - (chipColumns - 1) * CHIP_GAP) / chipColumns;
    let y = 0;
    for (let col = 0; col < colCount; col += 1) {
      const list = byCol.get(col) ?? [];
      const chips = list.filter(entity => entity.node.kind === 'review');
      const singles = list.filter(entity => entity.node.kind !== 'review');
      let rowHeight = 0;
      singles.forEach(entity => {
        const inGroup = Boolean(entity.node.group);
        const w = inGroup ? contentWidth - 2 * GROUP_PAD : contentWidth;
        positions.set(entity.id, { x: inGroup ? GROUP_PAD : 0, y, w, h: NODE_H });
        rowHeight = Math.max(rowHeight, NODE_H);
      });
      chips.forEach((entity, index) => {
        const cx = index % chipColumns;
        const cy = Math.floor(index / chipColumns);
        positions.set(entity.id, { x: GROUP_PAD + cx * (chipW + CHIP_GAP), y: y + cy * (CHIP_H + CHIP_GAP), w: chipW, h: CHIP_H });
      });
      if (chips.length) rowHeight = Math.max(rowHeight, Math.ceil(chips.length / chipColumns) * CHIP_H + (Math.ceil(chips.length / chipColumns) - 1) * CHIP_GAP);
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

  // Shift so that the minimum x and y (including group rectangles) are PAD.
  let minX = Infinity;
  let minY = Infinity;
  for (const rect of [...positions.values(), ...groupRects.values()]) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; }
  const dx = PAD - minX;
  const dy = PAD - minY;
  let maxX = 0;
  let maxY = 0;
  for (const rect of [...positions.values(), ...groupRects.values()]) {
    rect.x += dx;
    rect.y += dy;
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
  }
  const bounds = { x: 0, y: 0, w: Math.max(maxX + PAD, vertical ? width : 0), h: maxY + PAD };

  // Edges between visible entities (collapsed ranges fold into their group node; duplicates dropped).
  const edges = [];
  const seen = new Set();
  const edgePaths = new Map();
  for (const edge of graph.edges) {
    const from = hiddenTo.get(edge.from) ?? edge.from;
    const to = hiddenTo.get(edge.to) ?? edge.to;
    if (from === to) continue;
    const id = from === edge.from && to === edge.to ? edge.id : `${from}->${to}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const a = positions.get(from);
    const b = positions.get(to);
    if (!a || !b) continue;
    edges.push({ id, from, to, state: edge.state });
    if (!vertical) {
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const rowA = rowOfCol.get(cells.get(from).col);
      const rowB = rowOfCol.get(cells.get(to).col);
      if (rowA !== rowB) {
        // Wrap connector: out to the right, down into the lane below the row, back left past the start, down, in.
        const xr = x1 + WRAP_MARGIN;
        const xl = x2 - WRAP_MARGIN;
        const ym = rows[rowA].y + rows[rowA].h + dy + ROW_GAP / 2;
        edgePaths.set(id, `M ${x1} ${y1} L ${xr} ${y1} L ${xr} ${ym} L ${xl} ${ym} L ${xl} ${y2} L ${x2} ${y2}`);
      } else {
        const d = (x2 - x1) / 2;
        edgePaths.set(id, `M ${x1} ${y1} C ${x1 + d} ${y1}, ${x2 - d} ${y2}, ${x2} ${y2}`);
      }
    } else {
      const x1 = a.x + a.w / 2;
      const y1 = a.y + a.h;
      const x2 = b.x + b.w / 2;
      const y2 = b.y;
      const d = (y2 - y1) / 2;
      edgePaths.set(id, `M ${x1} ${y1} C ${x1} ${y1 + d}, ${x2} ${y2 - d}, ${x2} ${y2}`);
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

  return { orientation, rows: rows.map(row => ({ cols: [...row.cols], y: row.y + dy, h: row.h })), wrapped: rows.length > 1, availableWidth, positions, edgePaths, edges, groupRects, bounds, visibleId, order, cells, roundAnchors, groupNodes, collapsed: new Set(collapsed) };
}

/**
 * Picks the wrap width that lets the graph fill `viewport` ({w,h}) at the largest zoom (capped by `maxZoom`).
 * Tries a ladder of target zoom levels, widest layout first, and keeps the first one that is at least 8% better (so a graph that already fits stays on one row).
 * Returns { layout, availableWidth, view } where view = fitBounds(layout.bounds, viewport).
 */
export function fitLayout(graph, { collapsed = new Set(), viewport, padding = 8, maxZoom = FIT_MAX_ZOOM } = {}) {
  if (!viewport || viewport.w <= 0 || viewport.h <= 0) {
    return { layout: layoutGraph(graph, { collapsed }), availableWidth: 0, view: null };
  }
  let best = null;
  for (const zoom of [0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 1, 1.1, maxZoom]) {
    const availableWidth = Math.floor((viewport.w - 2 * padding) / zoom);
    const layout = layoutGraph(graph, { collapsed, availableWidth });
    const view = fitBounds(layout.bounds, viewport, padding, maxZoom);
    if (!best || view.k > best.view.k * 1.08) best = { layout, availableWidth, view };
  }
  return best;
}

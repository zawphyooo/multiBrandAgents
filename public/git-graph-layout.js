// Pure layout for the git graph panel: commits → rows (topological, children above parents) and lanes, plus edge
// polylines in (lane, row) units. No DOM. Commits: { sha, parents: [sha], time (unix seconds), ... }.

/** Children before parents; among ready commits the newest first, then input order. Duplicates are dropped. */
export function topoSort(commits = []) {
  const by = new Map();
  commits.forEach((c, i) => { if (c && typeof c.sha === 'string' && !by.has(c.sha)) by.set(c.sha, { c, i }); });
  const pending = new Map([...by.keys()].map(sha => [sha, 0]));
  for (const { c } of by.values()) for (const p of new Set(c.parents ?? [])) if (pending.has(p)) pending.set(p, pending.get(p) + 1);
  const ready = [...by.values()].filter(({ c }) => pending.get(c.sha) === 0);
  const better = (a, b) => (b.c.time ?? 0) - (a.c.time ?? 0) || a.i - b.i;
  const out = [];
  while (ready.length) {
    ready.sort(better);
    const { c } = ready.shift();
    out.push(c);
    for (const p of new Set(c.parents ?? [])) {
      if (!pending.has(p)) continue;
      const left = pending.get(p) - 1;
      pending.set(p, left);
      if (left === 0) ready.push(by.get(p));
    }
  }
  // Defensive: a cycle cannot happen in git, but never lose a commit.
  if (out.length < by.size) for (const { c } of [...by.values()].sort(better)) if (!out.includes(c)) out.push(c);
  return out;
}

/**
 * layoutGraph(commits) → { nodes: [{ ...commit, row, lane }], edges: [{ from, to, parentIndex, points: [[lane, row], ...] }],
 * lanes, rows }. A commit takes the lowest lane that expects it (or the first free lane); its first parent continues in
 * its lane unless another lane already expects it; further parents get free lanes. An edge whose child lane carries it
 * bends just above the parent; otherwise it bends right below the child. Parents outside the list draw no edge.
 */
export function layoutGraph(commits = []) {
  const ordered = topoSort(commits);
  const rowOf = new Map(ordered.map((c, row) => [c.sha, row]));
  const lanes = [];
  const nodes = [];
  const carry = new Set();
  let width = 0;
  const freeLane = () => {
    const i = lanes.indexOf(null);
    if (i !== -1) return i;
    lanes.push(null);
    return lanes.length - 1;
  };
  ordered.forEach((c, row) => {
    let lane = lanes.indexOf(c.sha);
    if (lane === -1) lane = freeLane();
    for (let k = 0; k < lanes.length; k++) if (lanes[k] === c.sha) lanes[k] = null;
    const parents = [...new Set(c.parents ?? [])].filter(p => rowOf.has(p));
    parents.forEach((p, j) => {
      if (lanes.includes(p)) return;
      const target = j === 0 ? lane : freeLane();
      lanes[target] = p;
      if (target === lane) carry.add(`${c.sha}>${p}`);
    });
    nodes.push({ ...c, row, lane });
    width = Math.max(width, lanes.length, lane + 1);
    while (lanes.length && lanes.at(-1) === null) lanes.pop();
  });
  const nodeOf = new Map(nodes.map(n => [n.sha, n]));
  const edges = [];
  for (const n of nodes) {
    [...new Set(n.parents ?? [])].forEach((p, parentIndex) => {
      const parent = nodeOf.get(p);
      if (!parent) return;
      const a = [n.lane, n.row];
      const b = [parent.lane, parent.row];
      let points;
      if (n.lane === parent.lane || parent.row - n.row <= 1) points = [a, b];
      else if (carry.has(`${n.sha}>${p}`)) points = [a, [n.lane, parent.row - 1], b];
      else points = [a, [parent.lane, n.row + 1], b];
      edges.push({ from: n.sha, to: p, parentIndex, points });
    });
  }
  return { nodes, edges, lanes: width, rows: nodes.length };
}

/** "3 min ago" style parts: { unit, value } for i18n (unit: now|min|hour|day|month|year). */
export function relativeTime(seconds, nowSeconds = Math.floor(Date.now() / 1000)) {
  const d = Math.max(0, nowSeconds - (seconds || 0));
  if (!seconds) return { unit: 'unknown', value: 0 };
  if (d < 60) return { unit: 'now', value: 0 };
  if (d < 3600) return { unit: 'min', value: Math.floor(d / 60) };
  if (d < 86400) return { unit: 'hour', value: Math.floor(d / 3600) };
  if (d < 86400 * 30) return { unit: 'day', value: Math.floor(d / 86400) };
  if (d < 86400 * 365) return { unit: 'month', value: Math.floor(d / (86400 * 30)) };
  return { unit: 'year', value: Math.floor(d / (86400 * 365)) };
}

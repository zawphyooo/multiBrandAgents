// Git graph side panel: a read-only lane diagram of a folder's recent history, plus an implement run's private
// branch, snapshot passes, integration merges and delivery. Built with DOM/SVG APIs only (no inline styles: colours
// and sizes come from CSS classes and SVG geometry attributes). Data: GET /api/runs/:id/git-graph?folder=<index> or
// POST /api/git-graph { folder } (the new-run form).
import { layoutGraph, relativeTime } from './git-graph-layout.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
export const GG = { row: 36, lane: 14, pad: 10, text: 560, lanesShown: 12 };
const OPEN_KEY = 'command-center.git-graph-open';

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

function svg(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = String(text);
  return node;
}

const short = sha => (/^[0-9a-f]{12,}$/.test(sha) ? sha.slice(0, 8) : '');
const clip = (text, n) => (String(text ?? '').length > n ? `${String(text).slice(0, n - 1)}…` : String(text ?? ''));

/** Text labels for a node: refs, base, pass annotation, delivery. Pure; `t` translates. */
export function nodeLabels(node, annotations, t) {
  const out = [];
  for (const ref of node.refs ?? []) out.push({ text: ref.replace(/^HEAD -> /, 'HEAD → '), kind: 'ref' });
  if (!annotations) return out;
  if (annotations.base === node.sha) out.push({ text: t('gg.base'), kind: 'base' });
  const a = annotations.nodes?.[node.sha];
  if (a) {
    const gate = a.gate === 'passed' ? '✓' : a.gate && a.gate !== 'running' ? '✗' : '';
    const verdicts = (a.verdicts ?? []).map(v => v.verdict).filter(Boolean).join(', ');
    out.push({ text: `${t('gg.round', { round: a.round })} · ${a.passKind}${gate ? ` ${gate}` : ''}${verdicts ? ` · ${verdicts}` : ''}`, kind: a.gate === 'passed' ? 'pass-ok' : a.gate === 'failed' ? 'pass-bad' : 'pass' });
  }
  const d = annotations.delivery;
  if (d && d.sha === node.sha) {
    if (d.outcome === 'merged') out.push({ text: t(d.style === 'keep-history' ? 'gg.landedMerge' : 'gg.landedSquash'), kind: 'delivery' });
    if (d.outcome === 'kept') out.push({ text: t('gg.kept', { branch: d.refName }), kind: 'delivery' });
    if (d.outcome === 'applied') out.push({ text: t('gg.applied'), kind: 'delivery' });
  }
  return out;
}

export function timeText(t, seconds) {
  const r = relativeTime(seconds);
  return t(`gg.time.${r.unit}`, { n: r.value });
}

/** Builds the responsive split graph (narrow SVG lanes + fixed-height HTML commit rows). `onPick(node)` on click / Enter. */
export function buildGraphSvg(data, { t, onPick, selected } = {}) {
  const layout = layoutGraph(data.commits ?? []);
  const lanes = Math.min(Math.max(layout.lanes, 1), GG.lanesShown);
  const graphW = GG.pad * 2 + lanes * GG.lane;
  const height = Math.max(1, layout.rows) * GG.row;
  const split = el('div', null, 'gg-split');
  const graphSvg = svg('svg', { class: 'gg-svg', width: graphW, height, viewBox: `0 0 ${graphW} ${height}`, 'aria-hidden': 'true' });
  const x = lane => GG.pad + Math.min(lane, GG.lanesShown - 1) * GG.lane + GG.lane / 2;
  const y = row => row * GG.row + GG.row / 2;
  const edges = svg('g', { class: 'gg-edges' });
  for (const e of layout.edges) {
    const pts = e.points.map(([l, r]) => [x(l), y(r)]);
    let d = `M${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length; i++) {
      const [px, py] = pts[i - 1];
      const [qx, qy] = pts[i];
      d += px === qx ? ` L${qx} ${qy}` : ` C${px} ${(py + qy) / 2} ${qx} ${(py + qy) / 2} ${qx} ${qy}`;
    }
    const childLane = e.points[0][0];
    const laneClass = `gg-lane-${(e.parentIndex === 0 ? childLane : e.points.at(-1)[0]) % 8}`;
    const synthetic = (data.commits ?? []).some(c => c.synthetic && (c.sha === e.from || c.sha === e.to));
    edges.append(svg('path', { d, class: `gg-edge ${laneClass}${synthetic ? ' gg-dashed' : ''}` }));
  }
  graphSvg.append(edges);

  const rowsWrap = el('div', null, 'gg-rows');
  rowsWrap.setAttribute('role', 'list');
  for (const n of layout.nodes) {
    const merge = (n.parents ?? []).length > 1;
    const dotGroup = svg('g', { class: `${n.synthetic ? 'gg-synthetic' : ''}` });
    dotGroup.append(svg('circle', { cx: x(n.lane), cy: y(n.row), r: merge ? 4 : 5, class: `gg-dot gg-lane-${n.lane % 8}${merge ? ' gg-merge' : ''}` }));
    graphSvg.append(dotGroup);

    const labels = nodeLabels(n, data.annotations, t);
    const row = el('button', null, `gg-node gg-row${n.run ? ' gg-run' : ''}${n.synthetic ? ' gg-synthetic' : ''}${selected === n.sha ? ' gg-selected' : ''}`);
    row.type = 'button';
    row.setAttribute('role', 'listitem');
    row.dataset.sha = n.sha;
    row.title = [short(n.sha), n.subject, n.author, timeText(t, n.time)].filter(Boolean).join(' · ');

    const line1 = el('span', null, 'gg-row-line1');
    if (short(n.sha)) line1.append(el('span', short(n.sha), 'gg-sha'));
    line1.append(el('span', clip(n.subject, 72), 'gg-subject'));
    row.append(line1);
    if (labels.length) {
      const line2 = el('span', null, 'gg-row-line2');
      for (const l of labels) line2.append(el('span', clip(l.text, 48), `gg-label gg-label-${l.kind}`));
      row.append(line2);
    }
    const pick = () => onPick?.(n, labels);
    row.addEventListener('click', pick);
    rowsWrap.append(row);
  }
  split.append(graphSvg, rowsWrap);
  return { node: split, layout };
}

/**
 * createGitGraphPanel(host, { api, t, inline }) → { showRun(run), showFolders(roots), hide() }. Remembers open/closed in
 * localStorage; on narrow widths it starts as a toggle. Reloads data only when the run's graph signature changes.
 */
export function createGitGraphPanel(host, { api, t, inline = false, storage = globalThis.localStorage, narrow = () => globalThis.matchMedia?.('(max-width: 900px)').matches } = {}) {
  const state = { mode: null, key: null, sig: null, data: null, index: 0, selected: null, roots: [], request: 0 };
  let open;
  try { open = storage?.getItem(OPEN_KEY) !== '0'; } catch { open = true; }
  let narrowOpen = false;
  let autoCollapsed = false;
  const isOpen = () => (inline ? true : autoCollapsed ? false : narrow() ? narrowOpen : open);

  function setOpen(value) {
    autoCollapsed = false;
    if (narrow()) narrowOpen = value;
    else {
      open = value;
      try { storage?.setItem(OPEN_KEY, value ? '1' : '0'); } catch {}
    }
    paint();
  }

  function setAutoCollapsed(flag) {
    const next = Boolean(flag);
    if (autoCollapsed === next) return;
    autoCollapsed = next;
    paint();
  }

  const mq = typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia('(max-width: 900px)') : null;
  if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', () => paint());

  function hide() {
    state.mode = null;
    state.sig = null;
    host.hidden = true;
    host.replaceChildren();
  }

  function paint() {
    const data = state.data;
    if (!data || !data.folder?.git) { host.hidden = true; host.replaceChildren(); return; }
    host.hidden = false;
    host.classList.toggle('gg-collapsed', !isOpen());
    const head = el('div', null, 'gg-head');
    if (!inline) {
      const toggle = el('button', isOpen() ? t('gg.hide') : t('gg.show'), 'small-btn gg-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(isOpen()));
      toggle.dataset.action = 'git-graph-toggle';
      toggle.onclick = () => setOpen(!isOpen());
      head.append(toggle);
    }
    if (!isOpen()) { host.replaceChildren(head); return; }
    head.append(el('strong', t('gg.title'), 'gg-title'));
    const folders = data.folders;
    if (folders && folders.length > 1) {
      const select = el('select', null, 'gg-folder');
      select.setAttribute('aria-label', t('gg.folder'));
      folders.forEach((f, i) => {
        const o = el('option', `${f.root.split('/').filter(Boolean).at(-1) ?? f.root}${f.git ? '' : ` (${t('gg.notGit')})`}`);
        o.value = String(i);
        o.disabled = !f.git;
        o.title = f.root;
        select.append(o);
      });
      select.value = String(state.index);
      select.onchange = () => { state.index = Number(select.value); state.picked = true; state.selected = null; void reload(); };
      head.append(select);
    }
    const body = el('div', null, 'gg-body');
    const details = el('div', null, 'gg-details');
    details.setAttribute('aria-live', 'polite');
    if (!(data.commits ?? []).length) body.append(el('p', t('gg.empty'), 'help'));
    else {
      const { node } = buildGraphSvg(data, {
        t, selected: state.selected,
        onPick: (n, labels) => { state.selected = n.sha; renderDetails(details, n, labels); for (const g of node.querySelectorAll('.gg-node')) g.classList.toggle('gg-selected', g.dataset.sha === n.sha); },
      });
      body.append(node);
    }
    const parts = [head, el('p', data.folder.toplevel ?? data.folder.root, 'help gg-path'), body, details];
    if (data.truncated) parts.splice(2, 0, el('p', t('gg.truncated', { n: data.limit ?? 200 }), 'help'));
    host.replaceChildren(...parts);
    const sel = (data.commits ?? []).find(c => c.sha === state.selected);
    if (sel) renderDetails(details, sel, nodeLabels(sel, data.annotations, t));
  }

  function renderDetails(box, n, labels) {
    const dl = el('dl', null, 'impl-facts gg-facts');
    const fact = (k, v) => { if (v) dl.append(el('dt', t(k)), el('dd', v)); };
    fact('gg.sha', /^[0-9a-f]+$/.test(n.sha) ? n.sha : t('gg.noCommit'));
    fact('gg.subject', n.subject);
    fact('gg.author', n.author);
    fact('gg.when', n.time ? `${timeText(t, n.time)} · ${new Date(n.time * 1000).toLocaleString()}` : '');
    fact('gg.labels', labels.map(l => l.text).join(' · '));
    if (n.synthetic) fact('gg.note', t('gg.syntheticNote'));
    box.replaceChildren(dl);
  }

  async function reload() {
    const request = ++state.request;
    try {
      let data;
      if (state.mode === 'run') data = await api(`/runs/${state.key}/git-graph${state.picked ? `?folder=${state.index}` : ''}`);
      else if (state.mode === 'folders') {
        // At most a handful of folders (the form allows five): probe each so the selector can skip non-git ones.
        const results = await Promise.all(state.roots.map(root => api('/git-graph', { folder: root }).catch(() => ({ folder: { root, git: false }, commits: [] }))));
        const folders = results.map((r, i) => ({ root: state.roots[i], git: Boolean(r.folder?.git) }));
        if (!folders[state.index]?.git) state.index = Math.max(0, folders.findIndex(f => f.git));
        data = { ...results[state.index], folders };
      } else return;
      if (request !== state.request) return;
      if (data.index !== undefined) state.index = data.index;
      state.data = data;
      paint();
    } catch {
      if (request === state.request) { state.data = null; paint(); }
    }
  }

  /** Signature of what the run graph depends on: refetch only when it changes. */
  function runSig(run) {
    const impl = run.implement;
    const passes = (impl?.rounds ?? []).flatMap(r => (r.passes ?? []).map(p => `${p.sha ?? ''}:${p.state}`)).join(',');
    const gates = (impl?.rounds ?? []).flatMap(r => (r.gates ?? []).map(g => g.state)).join(',');
    return [run.id, state.index, run.state, passes, gates, impl?.approval?.at ?? '', impl?.repo?.state ?? '', impl?.target?.baseSha ?? '', run.projects?.length ?? 0].join('|');
  }

  function showRun(run) {
    if (state.mode !== 'run' || state.key !== run.id) {
      state.mode = 'run';
      state.key = run.id;
      state.index = 0;
      state.picked = false;
      state.selected = null;
      state.data = null;
      state.sig = null;
      paint();
    }
    const sig = runSig(run);
    if (sig === state.sig) return;
    state.sig = sig;
    void reload();
  }

  function showFolders(roots) {
    const list = [...new Set((roots ?? []).filter(r => typeof r === 'string' && r.startsWith('/')))];
    if (!list.length) { state.roots = []; state.data = null; hide(); return; }
    const key = list.join('\n');
    if (state.mode === 'folders' && state.key === key) return;
    state.mode = 'folders';
    state.key = key;
    state.roots = list;
    state.index = 0;
    state.selected = null;
    void reload();
  }

  return { showRun, showFolders, hide, repaint: paint, setAutoCollapsed, state };
}

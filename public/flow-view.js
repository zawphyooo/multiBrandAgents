// Flow view (DOM): HTML nodes in a "world" div, one SVG layer underneath for edges and round rectangles, and a
// details panel (drawer). Graph and layout come from the pure flow-model.js / flow-layout.js modules; the keyboard,
// follow and escape decisions come from the pure helpers in flow-viewport.js.
// CSP: positions and sizes are set through the CSSOM (style.setProperty) only; text only through textContent.
import { buildFlowGraph, cardSig, decisionSummary, detailsSig, diffAnnouncements, modelDisplay } from './flow-model.js';
import { collapsedRanges, fitLayout, layoutGraph, layoutKey } from './flow-layout.js';
import { neighbor, unionRect, viewportAction } from './flow-viewport.js';
import { getLanguage, i18nAttr, i18nText, t } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PANEL_ID = 'flow-panel';
const MAX_REMEMBERED_RUNS = 50;
const FIT_PADDING = 8;
const RESIZE_DEBOUNCE_MS = 120;
const SECTIONS = ['header', 'body', 'actions'];
const TERMINAL_STATES = new Set(['completed', 'unsettled', 'failed', 'cancelled', 'budget-reached']);
const INTENT_MS = 400; // a scroll this soon after a wheel / touch / pointer / scroll key is the user's
const ANNOUNCE_GAP_MS = 1500;
const REVEAL_MARGIN = 16;
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', '[', ']']);
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
const icons = {
  completed: '✓', running: '●', waiting: '⏸', held: '⏸', failed: '✕', cancelled: '!', interrupted: '!', pending: '○', queued: '○', skipped: '○',
};
const edgeClasses = new Set(['done', 'active', 'pending', 'blocked']);

const px = value => `${Math.round(value * 100) / 100}px`;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const now = () => (globalThis.performance?.now?.() ?? Date.now());

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  return node;
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  return node;
}

function setBox(node, rect) {
  node.style.setProperty('left', px(rect.x));
  node.style.setProperty('top', px(rect.y));
  node.style.setProperty('width', px(rect.w));
  node.style.setProperty('height', px(rect.h));
}

const reducedMotion = () => Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/** Minimal scroll offset along one axis that puts [start, end] inside the window; a box larger than the window aligns its start. */
function nearestAxis(start, end, scroll, size) {
  if (start >= scroll && end <= scroll + size) return scroll;
  if (end - start + 2 * REVEAL_MARGIN > size) return start - REVEAL_MARGIN;
  return start < scroll ? start - REVEAL_MARGIN : end + REVEAL_MARGIN - size;
}

/**
 * createFlowView({ root, renderDetails, providerName, modelCatalog, formatDuration, stateLabel, onPanelChange,
 *                  onFullscreenToggle, onRetryRun, getContext })
 *  - renderDetails({ id, node, graph, section }, run, host): fills one panel section with the existing builders.
 *  - onPanelChange({ open, host }): lets the page move the export form into / out of the panel.
 *  - onFullscreenToggle(): the page owns the full-screen state (a body class); the view only shows the button.
 *  - modelCatalog(providerId): the provider's model list ([{id,label}]) used to show friendly model names.
 *  - onRetryRun(): run-level Retry from the status row (may return a promise). getContext(): { totalRoundsCeiling }.
 */
export function createFlowView({
  root, renderDetails, providerName = id => id, modelCatalog = () => [], formatDuration = ms => `${ms}ms`, stateLabel = state => state,
  onPanelChange = () => {}, onFullscreenToggle = () => {}, onRetryRun = () => {}, getContext = () => ({}),
}) {
  const remembered = new Map(); // runId -> { view, open, expanded:Set<number>, k, placed, autoFit, follow, wrapWidth, fitKey, roving* }
  let run = null;
  let graph = null;
  let layout = null;
  let lastLayoutKey = '';
  let lastFocusSig = '';
  let state = null;
  let currentRunId = null;
  let lastSummaryKey = '';
  let lastSummary = null;
  // Scroll bookkeeping: programmatic scrolls are recorded so they never count as the user's.
  let expectedScroll = { left: 0, top: 0 };
  let programmaticTarget = null;
  let programmaticUntil = 0;
  let programmaticStartedAt = 0;
  let lastIntentAt = -Infinity;
  let resizeGuardUntil = 0;
  let syncFrame = 0;

  // ---- skeleton ----
  const toolbar = h('div', 'flow-toolbar');
  const fitButton = h('button', 'small-btn');
  fitButton.type = 'button';
  i18nText(fitButton, 'flow.toolbar.fit');
  const followButton = h('button', 'small-btn flow-follow-btn');
  followButton.type = 'button';
  followButton.setAttribute('aria-pressed', 'true');
  i18nAttr(followButton, 'title', 'flow.toolbar.followHint');
  const followLabel = h('span');
  i18nText(followLabel, 'flow.toolbar.follow');
  const followDot = h('span', 'flow-follow-dot');
  followDot.hidden = true;
  followDot.setAttribute('role', 'img');
  i18nAttr(followDot, 'aria-label', 'flow.toolbar.followOffScreen');
  followButton.append(followLabel, followDot);
  const overviewButton = h('button', 'small-btn');
  overviewButton.type = 'button';
  i18nText(overviewButton, 'flow.toolbar.overview');
  const fullscreenButton = h('button', 'small-btn flow-fullscreen-btn');
  fullscreenButton.type = 'button';
  fullscreenButton.setAttribute('aria-pressed', 'false');
  let fullscreenOn = false;
  const syncFullscreenButton = () => {
    fullscreenButton.setAttribute('aria-pressed', String(fullscreenOn));
    i18nText(fullscreenButton, fullscreenOn ? 'flow.toolbar.exitFullscreen' : 'flow.toolbar.fullscreen');
  };
  syncFullscreenButton();
  toolbar.append(fitButton, followButton, overviewButton, fullscreenButton);

  // Needs-you status row: inside #flow-root so it stays visible in full screen.
  const statusRow = h('div', 'flow-status');
  statusRow.setAttribute('role', 'status');
  statusRow.hidden = true;
  const statusText = h('span', 'flow-status-text');
  const statusButtons = h('span', 'buttons flow-status-buttons');
  const goButton = h('button', 'primary small-btn');
  goButton.type = 'button';
  i18nText(goButton, 'decide.go');
  const retryButton = h('button', 'small-btn');
  retryButton.type = 'button';
  i18nText(retryButton, 'actions.resume');
  const outcomeButton = h('button', 'small-btn');
  outcomeButton.type = 'button';
  i18nText(outcomeButton, 'flow.pill.openOutcome');
  statusButtons.append(goButton, retryButton, outcomeButton);
  statusRow.append(statusText, statusButtons);

  const announcer = h('div', 'flow-announcer');
  announcer.setAttribute('aria-live', 'polite');
  announcer.setAttribute('aria-atomic', 'true');

  const main = h('div', 'flow-main');
  const canvas = h('div', 'flow-canvas');
  canvas.setAttribute('role', 'region');
  i18nAttr(canvas, 'aria-label', 'flow.canvas.label');
  canvas.tabIndex = -1;
  const sizer = h('div', 'flow-sizer');
  const world = h('div', 'flow-world');
  const edgeLayer = svg('svg', { class: 'flow-edges', 'aria-hidden': 'true' });
  const groupLayer = svg('g');
  const pathLayer = svg('g');
  edgeLayer.append(groupLayer, pathLayer);
  world.append(edgeLayer);
  sizer.append(world);
  canvas.append(sizer);

  const panel = h('aside', 'flow-panel');
  panel.id = PANEL_ID;
  panel.hidden = true;
  panel.setAttribute('role', 'region');
  i18nAttr(panel, 'aria-label', 'flow.panel.label');
  const panelHead = h('div', 'flow-panel-head');
  const heading = h('h2', 'flow-panel-title');
  heading.tabIndex = -1;
  const closeButton = h('button', 'small-btn');
  closeButton.type = 'button';
  i18nText(closeButton, 'flow.panel.close');
  panelHead.append(heading, closeButton);
  const sectionHosts = Object.fromEntries(SECTIONS.map(name => {
    const host = h('div', `flow-section flow-section-${name}`);
    host.dataset.section = name;
    return [name, host];
  }));
  const extraHost = h('div', 'flow-panel-extra');
  panel.append(panelHead, ...SECTIONS.map(name => sectionHosts[name]), extraHost);
  main.append(canvas, panel);
  root.append(toolbar, statusRow, announcer, main);

  const nodeEls = new Map();
  const edgeEls = new Map();
  const groupEls = new Map();

  // ---- helpers ----
  const stateFor = id => {
    let entry = remembered.get(id);
    if (!entry) {
      entry = {
        view: null, open: false, expanded: new Set(), k: 1, placed: false, autoFit: true, follow: true, wrapWidth: 0, fitKey: '',
        roving: null, rovingColumn: null, rovingLane: 0,
      };
    }
    remembered.delete(id);
    remembered.set(id, entry);
    while (remembered.size > MAX_REMEMBERED_RUNS) remembered.delete(remembered.keys().next().value);
    return entry;
  };

  const nodeTitle = node => t(node.titleKey, node.titleParams ?? undefined);
  const viewTitle = viewId => {
    const node = graph?.index.get(viewId);
    if (node) return nodeTitle(node);
    if (viewId === 'overview') return t('flow.panel.overview');
    if (viewId?.startsWith('doc:plan:')) return t('flow.doc.plan', { version: viewId.slice('doc:plan:'.length) });
    if (viewId === 'doc:brief') return t('flow.doc.brief');
    if (viewId === 'doc:report') return t('flow.doc.report');
    if (viewId === 'doc:diff') return t('flow.doc.diff');
    return t('flow.panel.label');
  };

  /** The model line of a node: { provider, model, text, info }. `text` is the full "Provider · Model" string. */
  function modelLine(node) {
    if (!node.provider) return null;
    const provider = providerName(node.provider) ?? node.provider;
    if (node.provider === 'manual') return { provider, model: '', text: provider, info: null };
    const info = modelDisplay({
      chosen: node.model, served: node.telemetry?.model, live: run?.live?.[node.id]?.model, models: modelCatalog(node.provider),
    });
    const model = info.label || t('flow.model.cliDefault');
    return { provider, model, text: `${provider} · ${model}`, info };
  }

  function nodeLabel(node, title, line) {
    const stateText = node.badge ? t(node.badge.key, node.badge.params ?? undefined) : stateLabel(node.state);
    return `${title}${line ? `, ${line.text}` : ''}, ${stateText}${node.needsDecision ? `, ${t('flow.aria.needsYou')}` : ''}`;
  }

  function fillNode(el, node) {
    const title = nodeTitle(node);
    el.className = `flow-node tone-${node.tone} kind-${node.kind}${node.needsDecision ? ' needs-decision' : ''}${state?.open && node.id === state.view ? ' selected' : ''}`;
    el.replaceChildren();
    if (node.kind === 'round-group') {
      el.setAttribute('aria-label', title);
      el.setAttribute('aria-expanded', 'false');
      el.append(h('span', 'flow-row flow-row-title', title));
      el.append(h('span', 'flow-row flow-row-sub', t('flow.group.expand')));
      return;
    }
    const iconRow = h('span', 'flow-row flow-row-title');
    iconRow.append(h('span', 'flow-icon', icons[node.state] ?? '○'), h('span', 'flow-title', title));
    const line = modelLine(node);
    const sub = h('span', 'flow-row flow-row-sub');
    if (line) {
      sub.title = line.text;
      sub.append(document.createTextNode(line.provider));
      if (line.model) {
        const model = h('span', 'flow-model', line.model);
        // A node that was not told a model shows the one the provider reports while it streams (patched by the page).
        if (node.state === 'running' && line.info && line.info.source !== 'chosen') {
          model.dataset.streamModel = node.id;
          model.dataset.provider = node.provider;
        }
        sub.append(document.createTextNode(' · '), model);
      }
    }
    const meta = h('span', 'flow-row flow-row-meta');
    if (node.state === 'running') {
      const timer = h('span', 'flow-timer');
      if (node.startedAt) timer.dataset.elapsedSince = node.startedAt;
      const activity = h('span', 'flow-activity', run?.live?.[node.id]?.activity || t('live.starting'));
      activity.dataset.streamActivity = node.id;
      meta.append(timer, activity);
    } else {
      if (node.badge) meta.append(h('span', 'flow-badge', t(node.badge.key, node.badge.params ?? undefined)));
      if (typeof node.telemetry?.durationMs === 'number') meta.append(h('span', 'flow-duration', formatDuration(node.telemetry.durationMs)));
    }
    el.append(iconRow, sub, meta);
    el.setAttribute('aria-label', nodeLabel(node, title, line));
  }

  function makeNodeEl(node) {
    const el = node.kind === 'ghost' ? h('div') : h('button');
    if (node.kind !== 'ghost') el.type = 'button';
    el.dataset.nodeId = node.id;
    if (node.kind !== 'ghost') {
      el.setAttribute('aria-pressed', 'false');
      el.setAttribute('aria-controls', PANEL_ID);
    } else {
      el.setAttribute('role', 'img');
    }
    return el;
  }

  // ---- rendering ----
  function visibleNodes() {
    const list = [];
    for (const id of layout.order) {
      const node = graph.index.get(id) ?? layout.groupNodes.find(group => group.id === id);
      if (node) list.push(node);
    }
    return list;
  }

  function renderTopology() {
    const nodes = visibleNodes();
    const keep = new Set(nodes.map(node => node.id));
    for (const [id, el] of nodeEls) if (!keep.has(id)) { el.remove(); nodeEls.delete(id); }
    for (const node of nodes) {
      let el = nodeEls.get(node.id);
      if (!el) {
        el = makeNodeEl(node);
        nodeEls.set(node.id, el);
      }
      el.dataset.sig = '';
    }
    // DOM order: stage, then lane. Re-appending a node moves it, which drops keyboard focus, so put focus back.
    const focused = document.activeElement && world.contains(document.activeElement) ? document.activeElement : null;
    for (const node of nodes) world.append(nodeEls.get(node.id));
    if (focused && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    for (const node of nodes) setBox(nodeEls.get(node.id), layout.positions.get(node.id));

    const keepEdges = new Set(layout.edges.map(edge => edge.id));
    for (const [id, el] of edgeEls) if (!keepEdges.has(id)) { el.remove(); edgeEls.delete(id); }
    for (const edge of layout.edges) {
      let el = edgeEls.get(edge.id);
      if (!el) {
        el = svg('path');
        edgeEls.set(edge.id, el);
        pathLayer.append(el);
      }
      el.setAttribute('d', layout.edgePaths.get(edge.id));
    }

    const keepGroups = new Set(layout.groupRects.keys());
    for (const [id, el] of groupEls) if (!keepGroups.has(id)) { el.rect.remove(); el.label.remove(); groupEls.delete(id); }
    for (const [id, rect] of layout.groupRects) {
      let el = groupEls.get(id);
      if (!el) {
        el = { rect: svg('rect', { rx: 12, ry: 12 }), label: svg('text') };
        groupEls.set(id, el);
        groupLayer.append(el.rect, el.label);
      }
      el.rect.setAttribute('x', rect.x);
      el.rect.setAttribute('y', rect.y);
      el.rect.setAttribute('width', rect.w);
      el.rect.setAttribute('height', rect.h);
      el.label.setAttribute('x', rect.x + 12);
      el.label.setAttribute('y', rect.y + 15);
    }
    edgeLayer.setAttribute('width', layout.bounds.w);
    edgeLayer.setAttribute('height', layout.bounds.h);
    world.style.setProperty('width', px(layout.bounds.w));
    world.style.setProperty('height', px(layout.bounds.h));
    applyZoom();
  }

  function patchNodes() {
    const lang = getLanguage();
    for (const node of visibleNodes()) {
      const el = nodeEls.get(node.id);
      const line = node.kind === 'round-group' ? null : modelLine(node);
      const sig = `${node.kind === 'round-group' ? `group|${JSON.stringify(node.titleParams)}` : cardSig(node, lang)}|${state.open && node.id === state.view ? 's' : ''}|${line?.text ?? ''}`;
      if (el.dataset.sig !== sig) {
        el.dataset.sig = sig;
        fillNode(el, node);
        if (node.kind !== 'ghost' && node.kind !== 'round-group') el.setAttribute('aria-pressed', String(node.id === state.view && state.open));
      }
      if (graph.focus.nodeIds.includes(node.id) && node.kind !== 'round-group') el.setAttribute('aria-current', 'step');
      else el.removeAttribute('aria-current');
    }
    for (const edge of layout.edges) {
      const el = edgeEls.get(edge.id);
      const next = edgeClasses.has(edge.state) ? edge.state : 'pending';
      el.setAttribute('class', `flow-edge edge-${next}`);
    }
    for (const group of graph.groups) {
      const el = groupEls.get(group.id);
      if (!el) continue;
      el.rect.setAttribute('class', `flow-group-rect${group.hasLive ? ' live' : ''}${group.hasDecision ? ' decision' : ''}`);
      el.label.setAttribute('class', 'flow-group-label');
      el.label.textContent = t(group.labelKey, group.params);
    }
  }

  function applyZoom() {
    const k = state?.k ?? 1;
    world.style.setProperty('transform', `scale(${k})`);
    sizer.style.setProperty('width', px(layout.bounds.w * k));
    sizer.style.setProperty('height', px(layout.bounds.h * k));
  }

  // ---- status row (Needs you) ----
  function pillText(summary) {
    const title = id => (id && graph.index.get(id) ? nodeTitle(graph.index.get(id)) : '');
    const { params } = summary;
    switch (summary.kind) {
      case 'approval': return t(summary.labelKey, { node: title(params.nodeId) });
      case 'paused': {
        const text = t(summary.labelKey, { node: title(params.nodeId), state: stateLabel(params.state) });
        return params.more > 0 ? `${text} ${t('flow.pill.pausedMore', { more: params.more })}` : text;
      }
      case 'run-failed':
      case 'state-only': return params.message || t('decide.runPaused', { state: stateLabel(params.state) });
      default: return t(summary.labelKey);
    }
  }

  function renderStatus() {
    const summary = decisionSummary(graph, run, layout?.visibleId);
    lastSummary = summary;
    const key = `${run.id}|${summary.kind}|${summary.nodeId}|${JSON.stringify(summary.params)}|${getLanguage()}`;
    if (key === lastSummaryKey) return;
    lastSummaryKey = key;
    statusRow.hidden = summary.kind === 'none';
    if (summary.kind === 'none') {
      statusText.textContent = '';
      return;
    }
    statusText.textContent = pillText(summary);
    statusRow.dataset.kind = summary.kind;
    goButton.hidden = !['approval', 'paused', 'clarify-user'].includes(summary.kind) || !summary.nodeId;
    retryButton.hidden = summary.kind !== 'run-failed';
    outcomeButton.hidden = !['run-failed', 'state-only', 'unsettled', 'budget'].includes(summary.kind);
  }

  // ---- geometry, reveal and follow ----
  function geometry() {
    const k = state.k;
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    return { k, cw, ch, offX: Math.max(0, (cw - layout.bounds.w * k) / 2), offY: Math.max(0, (ch - layout.bounds.h * k) / 2) };
  }

  function graphFits() {
    const { k, cw, ch } = geometry();
    return layout.bounds.w * k <= cw + 1 && layout.bounds.h * k <= ch + 1;
  }

  /** The box of `ids` in scroll coordinates (node rect times k plus the sizer's centring offset), or null. */
  function scrollBox(ids) {
    const rects = ids.map(id => layout.positions.get(layout.visibleId(id) ?? id)).filter(Boolean);
    const box = unionRect(rects);
    if (!box) return null;
    const { k, offX, offY } = geometry();
    return { left: box.x * k + offX, top: box.y * k + offY, right: (box.x + box.w) * k + offX, bottom: (box.y + box.h) * k + offY };
  }

  function idsVisible(ids) {
    const box = scrollBox(ids);
    if (!box) return true;
    const { cw, ch } = geometry();
    return box.left >= canvas.scrollLeft - 1 && box.top >= canvas.scrollTop - 1 && box.right <= canvas.scrollLeft + cw + 1 && box.bottom <= canvas.scrollTop + ch + 1;
  }

  /** The only way the view scrolls the canvas itself: it records the target so the scroll listener can tell it from the user's. */
  function programmaticScroll(left, top, smooth = false) {
    const target = {
      left: clamp(left, 0, Math.max(0, canvas.scrollWidth - canvas.clientWidth)),
      top: clamp(top, 0, Math.max(0, canvas.scrollHeight - canvas.clientHeight)),
    };
    const behavior = smooth && !reducedMotion() ? 'smooth' : 'auto';
    programmaticTarget = target;
    programmaticStartedAt = now();
    programmaticUntil = programmaticStartedAt + (behavior === 'smooth' ? 600 : 50);
    expectedScroll = target;
    canvas.scrollTo({ left: target.left, top: target.top, behavior });
  }

  /** Minimal scroll that brings `ids` into view; a no-op when they are already visible. */
  function reveal(ids, { smooth = true } = {}) {
    const box = scrollBox(ids);
    if (!box || idsVisible(ids)) return;
    const { cw, ch } = geometry();
    programmaticScroll(nearestAxis(box.left, box.right, canvas.scrollLeft, cw), nearestAxis(box.top, box.bottom, canvas.scrollTop, ch), smooth);
  }

  function centerIds(ids) {
    const box = scrollBox(ids);
    if (!box) return;
    const { cw, ch } = geometry();
    programmaticScroll((box.left + box.right) / 2 - cw / 2, (box.top + box.bottom) / 2 - ch / 2, false);
  }

  /** Runs one row of the viewport event table (viewportAction) and performs the result. */
  function applyViewport(event, { ids = null, smooth = true } = {}) {
    if (!layout || !graph || !state) return;
    const target = ids ?? graph.focus.nodeIds;
    const decide = name => viewportAction({ event: name, autoFit: state.autoFit, follow: state.follow, graphFits: graphFits(), focusVisible: idsVisible(target) });
    let result = decide(event);
    state.autoFit = result.autoFit;
    state.follow = result.follow;
    if (result.action === 'refit') {
      if (event === 'fit') rerender({ forceFit: true }); // the other events already ran the (unforced) fit in refreshLayout()
      result = decide('focus-change'); // after a refit: is a reveal still needed?
    }
    if (result.action === 'reveal') reveal(target, { smooth });
    syncFollowButton();
  }

  function syncFollowButton() {
    if (!state) return;
    followButton.setAttribute('aria-pressed', String(state.follow));
    const live = graph && layout && ['decision', 'running'].includes(graph.focus.kind);
    followDot.hidden = !(live && !state.follow && !graphFits() && !idsVisible(graph.focus.nodeIds));
  }

  function scheduleSync() {
    if (syncFrame) return;
    syncFrame = requestAnimationFrame(() => {
      syncFrame = 0;
      syncFollowButton();
    });
  }

  function markManual() {
    if (!state) return;
    const result = viewportAction({ event: 'manual', autoFit: state.autoFit, follow: state.follow });
    state.autoFit = result.autoFit;
    state.follow = result.follow;
    syncFollowButton();
  }

  // ---- roving tabindex ----
  const isFocusable = id => Boolean(id) && nodeEls.has(id) && graph?.index.get(id)?.kind !== 'ghost';
  const columnOf = id => graph?.index.get(id)?.column ?? layout?.groupNodes.find(group => group.id === id)?.column ?? null;

  function firstFocusId() {
    for (const id of graph.focus.nodeIds) {
      const visible = layout.visibleId(id) ?? id;
      if (isFocusable(visible)) return visible;
    }
    return null;
  }

  function syncRoving() {
    if (!layout || !graph) return;
    let id = state.roving;
    if (id && !isFocusable(id)) {
      const folded = layout.visibleId(id);
      if (isFocusable(folded)) id = folded;
      else {
        // The node vanished (fold, rewrap, rerun): the nearest node of the same logical column, else the fallbacks below.
        let best = null;
        let bestDistance = Infinity;
        for (const node of visibleNodes()) {
          if (!isFocusable(node.id) || columnOf(node.id) !== state.rovingColumn) continue;
          const distance = Math.abs((node.lane ?? 0) - state.rovingLane);
          if (distance < bestDistance) { best = node.id; bestDistance = distance; }
        }
        id = best;
      }
    }
    if (!isFocusable(id)) {
      const selected = state.open && state.view ? (layout.visibleId(state.view) ?? state.view) : null;
      id = isFocusable(selected) ? selected : (firstFocusId() ?? 'task');
    }
    if (!isFocusable(id)) id = [...nodeEls.keys()].find(isFocusable) ?? null;
    for (const [nodeId, el] of nodeEls) el.tabIndex = nodeId === id ? 0 : -1;
  }

  function noteFocus(id) {
    if (!isFocusable(id)) return;
    state.roving = id;
    state.rovingColumn = columnOf(id);
    state.rovingLane = graph.index.get(id)?.lane ?? 0;
    for (const [nodeId, el] of nodeEls) el.tabIndex = nodeId === id ? 0 : -1;
  }

  function focusNode(id) {
    const el = nodeEls.get(id);
    if (!el) return;
    el.focus({ preventScroll: true });
    noteFocus(id);
    applyViewport('select', { ids: [id], smooth: false });
  }

  // ---- announcer ----
  const announceQueue = [];
  let lastAnnounceAt = -Infinity;
  let announceTimer = null;

  function flushAnnounce() {
    if (!announceQueue.length) return;
    const wait = lastAnnounceAt + ANNOUNCE_GAP_MS - now();
    if (wait > 0) {
      if (!announceTimer) announceTimer = setTimeout(() => { announceTimer = null; flushAnnounce(); }, wait);
      return;
    }
    lastAnnounceAt = now();
    announcer.textContent = '';
    announcer.textContent = announceQueue.splice(0).join('. ');
  }

  function announce(events) {
    if (!events.length) return;
    const title = id => (graph.index.get(id) ? nodeTitle(graph.index.get(id)) : '');
    const done = events.filter(event => event.kind === 'completed');
    const lines = [];
    for (const event of events) {
      if (event.kind === 'needsYou') lines.push(t('flow.announce.needsYou', { node: title(event.nodeId) }));
      else if (event.kind === 'failed') lines.push(t('flow.announce.failed', { node: title(event.nodeId) }));
      else if (event.kind === 'round') lines.push(t('flow.announce.round', event.params));
      else if (event.kind === 'runFailed') lines.push(t('flow.announce.runFailed'));
      else if (event.kind === 'outcome') lines.push(t('flow.announce.outcome', { outcome: title(event.nodeId) }));
    }
    if (done.length > 2) lines.push(t('flow.announce.completedMany', { count: done.length }));
    else for (const event of done) lines.push(t('flow.announce.completed', { node: title(event.nodeId) }));
    announceQueue.push(...lines);
    flushAnnounce();
  }

  // ---- panel ----
  function captureFocus(host) {
    const active = document.activeElement;
    if (!active || !host.contains(active) || !active.dataset?.inputKey) return null;
    return { key: active.dataset.inputKey, value: active.value, start: active.selectionStart, end: active.selectionEnd };
  }

  function restoreFocus(host, saved) {
    if (!saved) return;
    const target = [...host.querySelectorAll('[data-input-key]')].find(candidate => candidate.dataset.inputKey === saved.key);
    if (!target) return;
    if (target.value !== saved.value) target.value = saved.value;
    target.focus({ preventScroll: true });
    try {
      target.setSelectionRange(saved.start, saved.end);
    } catch { /* inputs without a selection range */ }
  }

  function renderPanel({ force = false } = {}) {
    const open = state.open && state.view !== null;
    panel.hidden = !open;
    root.classList.toggle('flow-panel-open', open);
    if (!open) {
      for (const name of SECTIONS) {
        sectionHosts[name].replaceChildren();
        sectionHosts[name].dataset.sig = '';
      }
      return;
    }
    heading.textContent = viewTitle(state.view);
    const sigs = detailsSig(graph, run, state.view, getLanguage(), getContext());
    const node = graph.index.get(state.view) ?? null;
    const viewKey = `${run.id}|${state.view}`;
    for (const name of SECTIONS) {
      const host = sectionHosts[name];
      const sig = `${viewKey}|${sigs[name]}`;
      if (!force && host.dataset.sig === sig) continue;
      const saved = captureFocus(host);
      host.replaceChildren();
      host.dataset.sig = sig;
      try {
        renderDetails({ id: state.view, node, graph, section: name }, run, host);
      } catch (error) {
        host.replaceChildren(h('p', 'help translate-error', String(error?.message ?? error)));
      }
      host.querySelectorAll('textarea, input').forEach((input, index) => {
        if (input.type !== 'checkbox' && input.type !== 'file' && !input.dataset.inputKey) input.dataset.inputKey = `${viewKey}:${name}:${index}`;
      });
      restoreFocus(host, saved);
    }
  }

  function notifyPanel() {
    onPanelChange({ open: state.open && state.view !== null, host: extraHost });
  }

  function resolveVisible(id) {
    return layout?.visibleId(id) ?? id;
  }

  function expandFor(id) {
    const node = graph.index.get(id);
    if (!node || !layout?.visibleId) return;
    if (layout.visibleId(id) === id) return;
    const match = /^round-(\d+)-/.exec(id);
    if (match) state.expanded.add(Number(match[1]));
  }

  // Re-fits the graph (wrap width + zoom) while the user has not moved the view; returns true when it changed anything.
  function autoFit({ force = false } = {}) {
    if (!state.autoFit && !force) return false;
    const collapsed = collapsedRanges(graph, { expandedRounds: state.expanded, selectedId: state.view });
    const viewport = { w: canvas.clientWidth, h: canvas.clientHeight };
    const fitKey = `${graph.topologySig}|${[...collapsed].sort().join(',')}|${viewport.w}x${viewport.h}`;
    if (!force && fitKey === state.fitKey) return false;
    if (viewport.w <= 0 || viewport.h <= 0) return false; // hidden: the resize observer fits once it has a size
    const fitted = fitLayout(graph, { collapsed, viewport, padding: FIT_PADDING });
    state.fitKey = fitKey;
    state.wrapWidth = fitted.availableWidth;
    state.k = fitted.view.k;
    state.autoFit = true;
    return true;
  }

  /** Fits and lays out; returns true when the layout, wrap width or zoom changed. */
  function refreshLayout({ forceFit = false } = {}) {
    const fitted = autoFit({ force: forceFit });
    const collapsed = collapsedRanges(graph, { expandedRounds: state.expanded, selectedId: state.view });
    const key = layoutKey(graph.topologySig, 'horizontal', collapsed, 1, state.wrapWidth);
    let relaid = false;
    if (key !== lastLayoutKey || !layout) {
      layout = layoutGraph(graph, { orientation: 'horizontal', collapsed, chipColumns: 1, availableWidth: state.wrapWidth });
      lastLayoutKey = key;
      renderTopology();
      relaid = true;
    } else if (fitted) {
      applyZoom();
    }
    if (fitted) programmaticScroll(0, 0, false);
    return relaid || fitted;
  }

  function rerender({ force = false, forceFit = false } = {}) {
    if (!run || !graph) return false;
    const changed = refreshLayout({ forceFit });
    patchNodes();
    renderStatus();
    syncRoving();
    renderPanel({ force });
    return changed;
  }

  // ---- selection ----
  function select(viewId, { focusHeading = true, scroll = false } = {}) {
    if (!graph) return;
    state.view = viewId;
    state.open = true;
    if (graph.index.has(viewId)) expandFor(viewId);
    rerender();
    notifyPanel();
    if (scroll && graph.index.has(viewId)) applyViewport('select', { ids: [resolveVisible(viewId)] });
    if (focusHeading) heading.focus({ preventScroll: true });
  }

  function closePanel({ restoreFocusToNode = true } = {}) {
    if (!state?.open) return;
    const previous = state.view;
    state.open = false;
    rerender();
    notifyPanel();
    if (restoreFocusToNode && previous) nodeEls.get(resolveVisible(previous))?.focus({ preventScroll: true });
  }

  function goToNode(id) {
    if (!graph || !run || !graph.index.has(id)) return false;
    expandFor(id);
    state.view = id;
    state.open = true;
    rerender();
    notifyPanel();
    applyViewport('select', { ids: [resolveVisible(id)] });
    heading.focus({ preventScroll: true });
    return true;
  }

  // The world handler can re-render the nodes while the click is still bubbling, which detaches the clicked
  // inner span from its node button. Remember which events a node already handled so the canvas handler below
  // does not mistake them for clicks on empty canvas.
  const handledClicks = new WeakSet();
  world.addEventListener('click', event => {
    const el = event.target.closest?.('[data-node-id]');
    if (!el || !graph) return;
    handledClicks.add(event);
    const id = el.dataset.nodeId;
    const group = layout.groupNodes.find(candidate => candidate.id === id);
    if (group) {
      for (let round = group.range[0]; round <= group.range[1]; round += 1) state.expanded.add(round);
      rerender();
      applyViewport('relayout');
      return;
    }
    if (!graph.index.has(id) || graph.index.get(id).kind === 'ghost') return;
    noteFocus(id);
    if (state.open && state.view === id) closePanel({ restoreFocusToNode: false });
    else select(id);
  });
  canvas.addEventListener('click', event => {
    if (!graph || handledClicks.has(event) || event.target.closest?.('[data-node-id]')) return;
    select('overview', { focusHeading: false });
  });
  world.addEventListener('focusin', event => {
    const el = event.target.closest?.('[data-node-id]');
    if (el && state && graph) noteFocus(el.dataset.nodeId);
  });
  closeButton.addEventListener('click', () => closePanel());
  overviewButton.addEventListener('click', () => select('overview'));
  fitButton.addEventListener('click', () => applyViewport('fit'));
  followButton.addEventListener('click', () => applyViewport('follow'));
  fullscreenButton.addEventListener('click', () => onFullscreenToggle());
  goButton.addEventListener('click', () => {
    if (lastSummary?.nodeId) goToNode(lastSummary.nodeId);
  });
  outcomeButton.addEventListener('click', () => goToNode('outcome'));
  retryButton.addEventListener('click', async () => {
    retryButton.disabled = true;
    try {
      await onRetryRun();
    } finally {
      retryButton.disabled = false;
    }
  });

  // ---- manual navigation: intent-based detection ----
  const markIntent = () => { lastIntentAt = now(); };
  canvas.addEventListener('wheel', markIntent, { passive: true });
  canvas.addEventListener('touchstart', markIntent, { passive: true });
  canvas.addEventListener('pointerdown', event => { if (event.target === canvas) markIntent(); }, { passive: true });
  canvas.addEventListener('scroll', () => {
    if (!state) return;
    const at = now();
    const nearTarget = programmaticTarget
      && Math.abs(canvas.scrollLeft - programmaticTarget.left) <= 2 && Math.abs(canvas.scrollTop - programmaticTarget.top) <= 2;
    if (lastIntentAt > programmaticStartedAt && at - lastIntentAt < INTENT_MS) markManual(); // the user took over, even mid-animation
    else if (at < programmaticUntil || nearTarget) { /* our own scroll */ }
    else if (at - lastIntentAt < INTENT_MS) markManual();
    else if (state.autoFit && at > resizeGuardUntil
      && (Math.abs(canvas.scrollLeft - expectedScroll.left) > 2 || Math.abs(canvas.scrollTop - expectedScroll.top) > 2)) {
      state.autoFit = false; // fallback for scrolls with no recorded intent
    }
    scheduleSync();
  }, { passive: true });

  let resizeTimer = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    new globalThis.ResizeObserver(() => {
      resizeGuardUntil = now() + RESIZE_DEBOUNCE_MS + 500;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!graph || !layout) return;
        rerender();
        applyViewport('relayout');
      }, RESIZE_DEBOUNCE_MS);
    }).observe(canvas);
  }

  // ---- keyboard (§7.2). Esc is handled by the page's single coordinator (escapeTarget). ----
  canvas.addEventListener('keydown', event => {
    if (!graph || !layout || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
    if (target === canvas && SCROLL_KEYS.has(event.key)) { markIntent(); return; } // the canvas itself scrolls natively
    const nodeEl = target?.closest?.('[data-node-id]');
    const key = event.key;
    if (key === 'f' || key === 'F') {
      event.preventDefault();
      applyViewport('follow');
      const first = firstFocusId();
      if (first) focusNode(first);
      return;
    }
    if (key === '0') {
      event.preventDefault();
      applyViewport('fit');
      return;
    }
    if (!nodeEl || !NAV_KEYS.has(key)) return;
    event.preventDefault();
    const next = neighbor(graph, layout, nodeEl.dataset.nodeId, key, 'horizontal');
    if (next) focusNode(next);
  });

  // ---- public API ----
  return {
    /** Rebuilds nothing unless the topology changed: patches changed nodes and changed panel sections only. */
    update(nextRun) {
      const previousGraph = graph && currentRunId === nextRun.id ? graph : null;
      run = nextRun;
      if (currentRunId !== run.id) {
        currentRunId = run.id;
        lastLayoutKey = '';
        lastFocusSig = '';
        lastSummaryKey = '';
        layout = null;
        for (const el of nodeEls.values()) el.remove();
        nodeEls.clear();
        edgeEls.clear();
        groupEls.clear();
        pathLayer.replaceChildren();
        groupLayer.replaceChildren();
        for (const name of SECTIONS) {
          sectionHosts[name].replaceChildren();
          sectionHosts[name].dataset.sig = '';
        }
        announceQueue.length = 0;
      }
      state = stateFor(run.id);
      graph = buildFlowGraph(run);
      // A selected node that vanished falls back to its group's first node, then to the run overview.
      if (state.view && !graph.index.has(state.view) && !/^(overview|doc:)/.test(state.view)) {
        const round = /^round-(\d+)-/.exec(state.view)?.[1];
        const group = round ? graph.groups.find(candidate => candidate.round === Number(round)) : null;
        state.view = group?.nodeIds[0] ?? 'overview';
      }
      if (state.view) expandFor(state.view);
      if (!state.placed) state.follow = !TERMINAL_STATES.has(run.state);
      const changed = rerender();
      const focusChanged = graph.focus.sig !== lastFocusSig;
      lastFocusSig = graph.focus.sig;
      if (!state.placed) {
        state.placed = true;
        // Fit already ran with the first layout; a graph that still overflows (many rounds) opens at the current step.
        requestAnimationFrame(() => {
          if (!layout || !state) return;
          if (!graphFits()) centerIds(graph.focus.nodeIds);
          syncFollowButton();
        });
      } else if (changed) applyViewport('relayout');
      else if (focusChanged) applyViewport('focus-change');
      else syncFollowButton();
      announce(diffAnnouncements(previousGraph, graph));
      notifyPanel();
    },
    select,
    closePanel,
    isPanelOpen: () => Boolean(state?.open),
    openOverview: () => select('overview'),
    openDoc: viewId => select(viewId),
    goToNode,
    /** Selects and opens the node the status row points at (the first thing waiting for the user). */
    goToDecision() {
      if (!graph || !run) return false;
      const summary = decisionSummary(graph, run, layout?.visibleId);
      return summary.nodeId ? goToNode(summary.nodeId) : false;
    },
    exportHost: extraHost,
    /** Moves keyboard focus back to the node that was open (used when the export form closes). */
    focusSelectedNode() {
      const id = state?.view ? resolveVisible(state.view) : null;
      if (id && nodeEls.has(id)) nodeEls.get(id).focus({ preventScroll: true });
    },
    /** Shows the full-screen state (the page toggles the body class) on the toolbar button. */
    setFullscreen(on) {
      fullscreenOn = Boolean(on);
      syncFullscreenButton();
    },
    selectedView: () => state?.view ?? null,
    isFollowing: () => Boolean(state?.follow),
    /** Drops all DOM for the current run (leaving Flow mode): no stale stream targets remain. */
    release() {
      currentRunId = null;
      graph = null;
      layout = null;
      lastLayoutKey = '';
      lastSummaryKey = '';
      for (const el of nodeEls.values()) el.remove();
      nodeEls.clear();
      edgeEls.clear();
      groupEls.clear();
      pathLayer.replaceChildren();
      groupLayer.replaceChildren();
      for (const name of SECTIONS) {
        sectionHosts[name].replaceChildren();
        sectionHosts[name].dataset.sig = '';
      }
      statusRow.hidden = true;
      announceQueue.length = 0;
      panel.hidden = true;
      onPanelChange({ open: false, host: extraHost });
    },
  };
}

// Flow view (DOM): HTML cards in a "world" div, one SVG layer underneath for edges and round rectangles, and a details
// host that is a docked or overlay drawer on desktop and a native <dialog> sheet on narrow screens. Graph, layout and the
// viewport policy come from the pure flow-model.js / flow-layout.js / flow-viewport.js modules.
// CSP: positions and sizes are set through the CSSOM (style.setProperty) only; text only through textContent.
import { buildFlowGraph, cardSig, decisionSummary, detailsSig, diffAnnouncements, modelDisplay } from './flow-model.js';
import { collapsedRanges, fitLayout, layoutGraph, nodeHeightFor, readableLayout, rewrapAtScale, NODE_W } from './flow-layout.js';
import {
  MAX_ZOOM, MIN_ZOOM, neighbor, pickAnchor, pinchScrollTarget, scrollForAnchor, unionRect, viewportAction, zoomScrollTarget,
} from './flow-viewport.js';
import { metaParts, tooltipText, warnMarker } from './flow-telemetry.js';
import { getLanguage, i18nAttr, i18nText, t, tn } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PANEL_ID = 'flow-panel';
const MAX_REMEMBERED_RUNS = 50;
const FIT_PADDING = 8;
const RESIZE_DEBOUNCE_MS = 120;
const SECTIONS = ['header', 'summary', 'actions', 'body', 'telemetry'];
const TERMINAL_STATES = new Set(['completed', 'unsettled', 'failed', 'cancelled', 'budget-reached', 'awaiting-changes', 'awaiting-approval']);
const INTENT_MS = 400; // a scroll this soon after a wheel / touch / pointer / scroll key is the user's
const ANNOUNCE_GAP_MS = 1500;
const REVEAL_MARGIN = 16;
const DRAG_THRESHOLD = 6;
const DRAWER_MIN = 320;
const DRAWER_MAX = 520;
const DRAWER_GAP = 12;
const FAR_ZOOM = 0.6;
const ZOOM_STEP = 1.15;
const RANGE_CHIP_SIZE = 5;
const MAX_ROUND_CHIPS = 12;
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', '[', ']']);
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
const icons = {
  completed: '✓', running: '●', waiting: '⏸', held: '⏸', failed: '✕', cancelled: '!', interrupted: '!', pending: '○', queued: '○', skipped: '–',
};
const edgeClasses = new Set(['done', 'active', 'pending', 'blocked']);

const px = value => `${Math.round(value * 100) / 100}px`;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const now = () => (globalThis.performance?.now?.() ?? Date.now());
const upFirst = text => (text ? text[0].toUpperCase() + text.slice(1) : text);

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
 *                  onFullscreenToggle, onRetryRun, getContext, onCompactChange, onEscape })
 *  - renderDetails({ id, node, graph, section }, run, host): fills one panel section with the existing builders.
 *  - onPanelChange({ open, host }): lets the page move the export form into / out of the panel.
 *  - onFullscreenToggle(): the page owns the full-screen state (a body class); the view only shows the button.
 *  - onCompactChange(on): the view asks the page to collapse the navigation rail so the drawer can dock.
 *  - onEscape(event): the page's single Escape coordinator; used for native dialog cancel requests. Returns true when handled.
 *  - modelCatalog(providerId): the provider's model list ([{id,label}]) used to show friendly model names.
 *  - onRetryRun(): run-level Retry from the status row (may return a promise). getContext(): { totalRoundsCeiling }.
 */
export function createFlowView({
  root, renderDetails, providerName = id => id, modelCatalog = () => [], formatDuration = ms => `${ms}ms`, stateLabel = state => state,
  onPanelChange = () => {}, onFullscreenToggle = () => {}, onRetryRun = () => {}, getContext = () => ({}), onCompactChange = () => {}, onEscape = () => false,
}) {
  // Per run (LRU of 50): selection, expanded rounds, roving focus, Follow, and independent desktop and narrow positions.
  const remembered = new Map();
  let run = null;
  let graph = null;
  let layout = null;
  let lastLayoutKey = '';
  let lastFocusSig = '';
  let lastTopologyKey = '';
  let state = null;
  let currentRunId = null;
  let lastSummaryKey = '';
  let lastSummary = null;
  let narrow = false;
  let generation = 0; // bumped by run switches, release and breakpoint changes; stale callbacks compare against it
  let compactOwned = false;
  let obscured = 0; // width of an overlay drawer that covers the canvas
  let activeMore = 0;
  let sheetOpen = false;
  let sheetOpener = null;
  let transferring = false;
  let handledSize = { w: 0, h: 0 };
  let lastSelectionSig = '';
  // Scroll bookkeeping: programmatic scrolls are recorded so they never count as the user's.
  let programmaticTarget = null;
  let programmaticUntil = 0;
  let programmaticStartedAt = 0;
  let lastIntentAt = -Infinity;
  let syncFrame = 0;

  // ---- skeleton ----
  const toolbar = h('div', 'flow-toolbar');
  const button = (label, className = 'small-btn') => {
    const node = h('button', className);
    node.type = 'button';
    if (label) i18nText(node, label);
    return node;
  };
  const fitButton = button('flow.toolbar.fit');
  i18nAttr(fitButton, 'title', 'flow.toolbar.fitHint');
  const zoomOutButton = button(null, 'small-btn flow-zoom-btn');
  zoomOutButton.textContent = '−';
  i18nAttr(zoomOutButton, 'aria-label', 'flow.zoom.out');
  const zoomLabel = h('span', 'flow-zoom-level');
  zoomLabel.setAttribute('role', 'status');
  const zoomInButton = button(null, 'small-btn flow-zoom-btn');
  zoomInButton.textContent = '+';
  i18nAttr(zoomInButton, 'aria-label', 'flow.zoom.in');
  const zoomGroup = h('span', 'flow-zoom');
  zoomGroup.setAttribute('role', 'group');
  i18nAttr(zoomGroup, 'aria-label', 'flow.zoom.label');
  zoomGroup.append(zoomOutButton, zoomLabel, zoomInButton, fitButton);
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
  const followMore = h('span', 'flow-follow-more');
  followMore.hidden = true;
  followButton.append(followLabel, followDot, followMore);
  const overviewButton = button('flow.toolbar.overview');
  const finalPlanButton = button('flow.toolbar.finalPlan', 'small-btn primary');
  finalPlanButton.hidden = true;
  const shortcutsDetails = h('details', 'flow-help');
  const shortcutsSummary = h('summary', 'small-btn flow-help-btn', '?');
  i18nAttr(shortcutsSummary, 'title', 'flow.toolbar.shortcuts');
  i18nAttr(shortcutsSummary, 'aria-label', 'flow.toolbar.shortcuts');
  const shortcutsBody = h('p', 'flow-help-body');
  i18nText(shortcutsBody, 'flow.shortcuts.help');
  shortcutsDetails.append(shortcutsSummary, shortcutsBody);
  const fullscreenButton = h('button', 'small-btn flow-fullscreen-btn');
  fullscreenButton.type = 'button';
  fullscreenButton.setAttribute('aria-pressed', 'false');
  let fullscreenOn = false;
  const syncFullscreenButton = () => {
    fullscreenButton.setAttribute('aria-pressed', String(fullscreenOn));
    i18nText(fullscreenButton, fullscreenOn ? 'flow.toolbar.exitFullscreen' : 'flow.toolbar.fullscreen');
  };
  syncFullscreenButton();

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

  // Round navigation: chips for the anchors, only when the graph overflows the canvas.
  const roundNav = h('div', 'flow-rounds');
  roundNav.hidden = true;
  roundNav.setAttribute('role', 'group');
  i18nAttr(roundNav, 'aria-label', 'flow.rounds.label');
  const roundChips = h('span', 'flow-round-chips');
  const foldButton = button('flow.rounds.fold');
  foldButton.hidden = true;
  roundNav.append(roundChips, foldButton);
  toolbar.append(zoomGroup, followButton, overviewButton, finalPlanButton, roundNav, shortcutsDetails, fullscreenButton);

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

  const panel = h('section', 'flow-panel');
  panel.id = PANEL_ID;
  panel.hidden = true;
  panel.setAttribute('role', 'region');
  i18nAttr(panel, 'aria-label', 'flow.panel.label');
  const panelHead = h('div', 'flow-panel-head');
  const heading = h('h2', 'flow-panel-title');
  heading.id = 'flow-panel-title';
  heading.tabIndex = -1;
  const panelActions = h('span', 'flow-panel-actions');
  let drawerWide = false;
  const wideButton = h('button', 'small-btn flow-wide-btn');
  wideButton.type = 'button';
  wideButton.setAttribute('aria-pressed', 'false');
  i18nText(wideButton, 'flow.panel.wide');
  const closeButton = h('button', 'small-btn flow-close-btn');
  closeButton.type = 'button';
  i18nText(closeButton, 'flow.panel.close');
  panelActions.append(wideButton, closeButton);
  panelHead.append(heading, panelActions);
  // Feedback that travels with the panel: Needs-you summary, progress/success (polite) and blocking errors (alert).
  const panelDecision = h('div', 'flow-panel-decision');
  panelDecision.setAttribute('role', 'status');
  panelDecision.hidden = true;
  const panelDecisionText = h('span', 'flow-status-text');
  const panelGo = h('button', 'primary small-btn');
  panelGo.type = 'button';
  i18nText(panelGo, 'decide.go');
  panelDecision.append(panelDecisionText, panelGo);
  const panelStatus = h('p', 'help flow-panel-status');
  panelStatus.setAttribute('role', 'status');
  panelStatus.hidden = true;
  const panelAlert = h('p', 'flow-panel-alert');
  panelAlert.setAttribute('role', 'alert');
  panelAlert.hidden = true;
  const panelAnnouncer = h('div', 'flow-announcer');
  panelAnnouncer.setAttribute('aria-live', 'polite');
  panelAnnouncer.setAttribute('aria-atomic', 'true');
  const sectionHosts = Object.fromEntries(SECTIONS.map(name => {
    const host = h('div', `flow-section flow-section-${name}`);
    host.dataset.section = name;
    return [name, host];
  }));
  const extraHost = h('div', 'flow-panel-extra');
  panel.append(panelHead, panelDecision, panelStatus, panelAlert, panelAnnouncer, ...SECTIONS.map(name => sectionHosts[name]), extraHost);
  const sheet = h('dialog', 'flow-sheet');
  sheet.setAttribute('aria-labelledby', heading.id);
  main.append(canvas, panel);
  root.append(toolbar, statusRow, announcer, main, sheet);

  const nodeEls = new Map();
  const edgeEls = new Map();
  const groupEls = new Map();

  // ---- helpers ----
  const stateFor = id => {
    let entry = remembered.get(id);
    if (!entry) {
      entry = {
        view: null, open: false, expanded: new Set(), k: 0.9, placed: false, fitMode: 'readable', follow: true, wrapWidth: 0,
        scrollLeft: 0, scrollTop: 0, narrowAnchor: null, roving: null, rovingColumn: null, rovingLane: 0,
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
    if (viewId === 'doc:code-diff') return t('flow.doc.codeDiff');
    return t('flow.panel.label');
  };
  const metaText = list => (list ?? []).map(item => (item.plural ? tn(item.key, item.params?.count ?? 0, item.params) : t(item.key, item.params ?? undefined))).join(' · ');
  const nodeHeight = () => nodeHeightFor(getLanguage());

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

  function badgeText(node, short = false) {
    if (!node.badge) return '';
    return t(short && node.badge.shortKey ? node.badge.shortKey : node.badge.key, node.badge.params ?? undefined);
  }

  function nodeLabel(node, title, line) {
    const stateText = node.badge && (node.kind === 'review' || node.state === 'completed' || !node.badge.verdict) ? badgeText(node) : stateLabel(node.state);
    const meta = [metaText(node.meta?.a), metaText(node.meta?.b)].filter(Boolean).join(', ');
    return `${title}${line ? `, ${line.text}` : ''}, ${stateLabel(node.state)}${node.badge && stateText !== stateLabel(node.state) ? `, ${stateText}` : ''}${meta ? `, ${meta}` : ''}${node.needsDecision ? `, ${t('flow.aria.needsYou')}` : ''}`;
  }

  function slot(className, ...children) {
    const el = h('span', `flow-slot ${className}`);
    el.append(...children);
    return el;
  }

  function fillNode(el, node) {
    const title = nodeTitle(node);
    const settled = node.kind === 'outcome' && (node.variant === 'settled' || node.variant === 'accepted');
    el.className = `flow-node st-${node.state} kind-${node.kind}${settled ? ' is-settled' : ''}${node.needsDecision ? ' needs-decision' : ''}${state?.open && node.id === state.view ? ' selected' : ''}`;
    el.replaceChildren();
    if (node.kind === 'round-group') {
      el.setAttribute('aria-label', title);
      el.setAttribute('aria-expanded', 'false');
      el.append(
        slot('flow-slot-title', h('span', 'flow-icon', '▸'), h('span', 'flow-title', title)),
        slot('flow-slot-sub', document.createTextNode(t('flow.group.expand'))),
      );
      return;
    }
    const icon = h('span', 'flow-icon', icons[node.state] ?? '○');
    icon.setAttribute('aria-hidden', 'true');
    const titleSlot = slot('flow-slot-title', icon, h('span', 'flow-title', title));
    const line = modelLine(node);
    const sub = slot('flow-slot-sub');
    const streamKey = node.streamKey ?? node.id;
    if (line) {
      sub.title = line.text;
      sub.append(document.createTextNode(line.provider));
      if (line.model) {
        const model = h('span', 'flow-model', line.model);
        // A node that was not told a model shows the one the provider reports while it streams (patched by the page).
        if (node.state === 'running' && line.info && line.info.source !== 'chosen') {
          model.dataset.streamModel = streamKey;
          model.dataset.provider = node.provider;
        }
        sub.append(document.createTextNode(' · '), model);
      }
    } else if (node.meta?.a?.length) sub.append(document.createTextNode(metaText(node.meta.a)));
    const meta = slot('flow-slot-meta');
    const tel = node.telemetry;
    if (node.state === 'running') {
      const timer = h('span', 'flow-timer');
      if (node.startedAt) timer.dataset.elapsedSince = node.startedAt;
      const activity = h('span', 'flow-activity', run?.live?.[streamKey]?.activity || t('live.starting'));
      activity.dataset.streamActivity = streamKey;
      meta.append(timer, activity);
    } else if (tel && (typeof tel.durationMs === 'number' || tel.tokens || tel.input !== null)) {
      const span = h('span', 'flow-duration', metaParts(tel, formatDuration).join(' · '));
      const tip = tooltipText(tel, formatDuration);
      if (tip) span.title = tip;
      meta.append(span);
    } else if (node.meta?.b?.length) meta.append(h('span', 'flow-duration', metaText(node.meta.b)));
    // One small warning marker lives inside the meta slot (also while running); card size and slots never change.
    const marker = warnMarker(tel);
    if (marker) meta.append(marker);
    // Badge slot: execution state, verdict and the explicit "Needs you" indicator, each intact on one line.
    const badges = slot('flow-slot-badge');
    const verdictOnly = node.kind === 'review' && node.state === 'completed' && node.badge?.verdict;
    if (!verdictOnly) badges.append(h('span', `flow-state-label state-${node.state}`, upFirst(stateLabel(node.state))));
    if (node.badge && !(node.state !== 'completed' && !node.badge.verdict && node.badge.key.startsWith('state.')) && !(node.state === 'skipped' && node.badge.key.endsWith('skipped'))) {
      const text = badgeText(node, true);
      if (text && !(node.badge.key.startsWith('state.') || text.toLowerCase() === stateLabel(node.state).toLowerCase())) {
        badges.append(h('span', `flow-verdict${node.badge.verdict ? ` verdict-${node.badge.verdict}` : ''}`, text));
      }
    }
    if (node.needsDecision) badges.append(h('span', 'flow-needs', t('flow.card.needsYou')));
    el.append(titleSlot, sub, meta, badges);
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
    root.style.setProperty('--flow-node-w', px(NODE_W));
    root.style.setProperty('--flow-node-h', px(layout.nodeH));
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
    const k = narrow ? 1 : (state?.k ?? 1);
    world.style.setProperty('transform', k === 1 ? 'none' : `scale(${k})`);
    sizer.style.setProperty('width', px(layout.bounds.w * k));
    sizer.style.setProperty('height', px(layout.bounds.h * k));
    root.classList.toggle('flow--far', !narrow && k < FAR_ZOOM);
    root.dataset.k = String(Math.round(k * 1000) / 1000);
    zoomLabel.textContent = `${Math.round(k * 100)}%`;
    zoomLabel.setAttribute('aria-label', t('flow.zoom.percent', { percent: Math.round(k * 100) }));
    zoomOutButton.disabled = k <= MIN_ZOOM + 1e-6;
    zoomInButton.disabled = k >= MAX_ZOOM - 1e-6;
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
      syncPanelDecision();
      return;
    }
    statusText.textContent = pillText(summary);
    statusRow.dataset.kind = summary.kind;
    goButton.hidden = !['approval', 'paused', 'clarify-user'].includes(summary.kind) || !summary.nodeId;
    retryButton.hidden = summary.kind !== 'run-failed';
    outcomeButton.hidden = !['run-failed', 'state-only', 'unsettled', 'budget'].includes(summary.kind);
    syncPanelDecision();
  }

  /** The same decision summary inside the panel, so a modal sheet shows and announces it too. */
  function syncPanelDecision() {
    const summary = lastSummary;
    const show = Boolean(summary) && summary.kind !== 'none' && ['approval', 'paused', 'clarify-user'].includes(summary.kind)
      && Boolean(summary.nodeId) && summary.nodeId !== state?.view;
    panelDecision.hidden = !show;
    panelDecisionText.textContent = show ? pillText(summary) : '';
  }

  // ---- geometry, reveal and follow (desktop canvas) ----
  function geometry() {
    const k = narrow ? 1 : state.k;
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    return {
      k, cw, ch, vw: Math.max(1, cw - obscured), offX: Math.max(0, (cw - layout.bounds.w * k) / 2), offY: Math.max(0, (ch - layout.bounds.h * k) / 2),
    };
  }

  const canvasBox = () => ({ w: canvas.clientWidth, h: canvas.clientHeight });
  const content = () => layout.bounds;

  function graphFits() {
    if (narrow) return false;
    const { k, vw, ch } = geometry();
    return layout.bounds.w * k <= vw + 1 && layout.bounds.h * k <= ch + 1;
  }

  /** The box of `ids` in scroll coordinates (node rect times k plus the sizer's centring offset), or null. */
  function scrollBox(ids) {
    const rects = ids.map(id => layout.positions.get(layout.visibleId(id) ?? id)).filter(Boolean);
    const box = unionRect(rects);
    if (!box) return null;
    const { k, offX, offY } = geometry();
    return { left: box.x * k + offX, top: box.y * k + offY, right: (box.x + box.w) * k + offX, bottom: (box.y + box.h) * k + offY };
  }

  function narrowTopInset() {
    return toolbar.getBoundingClientRect().height + 8;
  }

  function idsVisible(ids) {
    if (narrow) {
      const el = nodeEls.get(layout.visibleId(ids[0]) ?? ids[0]);
      if (!el) return true;
      const rect = el.getBoundingClientRect();
      const viewHeight = globalThis.visualViewport?.height ?? window.innerHeight;
      return rect.top >= narrowTopInset() - 1 && rect.bottom <= viewHeight + 1;
    }
    const box = scrollBox(ids);
    if (!box) return true;
    const { vw, ch } = geometry();
    return box.left >= canvas.scrollLeft - 1 && box.top >= canvas.scrollTop - 1 && box.right <= canvas.scrollLeft + vw + 1 && box.bottom <= canvas.scrollTop + ch + 1;
  }

  /** The only way the view scrolls the canvas itself: it records the target so the scroll listener can tell it from the user's. */
  function programmaticScroll(left, top, smooth = false) {
    if (narrow) return;
    const target = {
      left: clamp(left, 0, Math.max(0, canvas.scrollWidth - canvas.clientWidth)),
      top: clamp(top, 0, Math.max(0, canvas.scrollHeight - canvas.clientHeight)),
    };
    const behavior = smooth && !reducedMotion() ? 'smooth' : 'auto';
    programmaticTarget = target;
    programmaticStartedAt = now();
    programmaticUntil = programmaticStartedAt + (behavior === 'smooth' ? 600 : 80);
    canvas.scrollTo({ left: target.left, top: target.top, behavior });
    if (behavior === 'auto') rememberScroll();
  }

  function rememberScroll() {
    if (!state || narrow) return;
    state.scrollLeft = canvas.scrollLeft;
    state.scrollTop = canvas.scrollTop;
  }

  function programmaticWindowScroll(delta, smooth) {
    programmaticStartedAt = now();
    programmaticUntil = programmaticStartedAt + (smooth && !reducedMotion() ? 700 : 120);
    window.scrollBy({ top: delta, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
  }

  /** Minimal scroll that brings `ids` into view; a no-op when they are already visible. Several parallel targets that do not fit reveal the first. */
  function reveal(ids, { smooth = true } = {}) {
    if (!ids.length || idsVisible(ids)) return;
    if (narrow) {
      const el = nodeEls.get(layout.visibleId(ids[0]) ?? ids[0]);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      programmaticWindowScroll(rect.top - narrowTopInset() - REVEAL_MARGIN, smooth);
      return;
    }
    let box = scrollBox(ids);
    if (!box) return;
    const { vw, ch } = geometry();
    if (ids.length > 1 && (box.right - box.left > vw || box.bottom - box.top > ch)) box = scrollBox([ids[0]]) ?? box;
    programmaticScroll(nearestAxis(box.left, box.right, canvas.scrollLeft, vw), nearestAxis(box.top, box.bottom, canvas.scrollTop, ch), smooth);
  }

  function centerIds(ids) {
    if (narrow) return;
    const box = scrollBox(ids);
    if (!box) return;
    const { vw, ch } = geometry();
    programmaticScroll((box.left + box.right) / 2 - vw / 2, (box.top + box.bottom) / 2 - ch / 2, false);
  }

  /** Reveal a whole round when it fits the visible canvas, else its first card. */
  function revealRound(anchorId) {
    const node = graph.index.get(anchorId);
    const groupId = node?.group;
    const rect = groupId ? layout.groupRects.get(groupId) : layout.positions.get(anchorId);
    if (!rect || narrow) {
      const el = nodeEls.get(anchorId);
      if (el && narrow) programmaticWindowScroll(el.getBoundingClientRect().top - narrowTopInset() - REVEAL_MARGIN, true);
      return;
    }
    const { k, offX, offY, vw, ch } = geometry();
    const fits = rect.w * k + 2 * REVEAL_MARGIN <= vw && rect.h * k + 2 * REVEAL_MARGIN <= ch;
    const target = fits ? rect : layout.positions.get(anchorId);
    const left = target.x * k + offX;
    const top = target.y * k + offY;
    programmaticScroll(left - REVEAL_MARGIN, top - REVEAL_MARGIN, true);
  }

  function activeIds() {
    return graph.focus.nodeIds.map(id => layout.visibleId(id) ?? id).filter(id => nodeEls.has(id));
  }

  /** Runs one row of the viewport event table (viewportAction) and performs the 'reveal' result. */
  function applyViewport(event, { ids = null, smooth = true } = {}) {
    if (!layout || !graph || !state) return;
    const target = ids ?? graph.focus.nodeIds;
    const decide = name => viewportAction({ event: name, fitMode: state.fitMode, follow: state.follow, graphFits: graphFits(), focusVisible: idsVisible(target) });
    const result = decide(event);
    state.fitMode = result.fitMode;
    state.follow = result.follow;
    if (result.action === 'refit') relayout('fit');
    else if (result.action === 'reveal') reveal(target, { smooth });
    activeMore = ids ? 0 : Math.max(0, activeIds().length - 1);
    syncFollowButton();
  }

  function syncFollowButton() {
    if (!state) return;
    followButton.setAttribute('aria-pressed', String(state.follow));
    const live = graph && layout && ['decision', 'running'].includes(graph.focus.kind);
    followDot.hidden = !(live && !state.follow && !graphFits() && !idsVisible(graph.focus.nodeIds));
    const more = live && !graphFits() ? activeMore : 0;
    followMore.hidden = more <= 0;
    followMore.textContent = more > 0 ? t('flow.active.more', { count: more }) : '';
    syncRoundNav();
  }

  function scheduleSync() {
    if (syncFrame) return;
    const gen = generation;
    syncFrame = requestAnimationFrame(() => {
      syncFrame = 0;
      if (gen === generation) syncFollowButton();
    });
  }

  function markManual() {
    if (!state) return;
    const result = viewportAction({ event: 'manual', fitMode: state.fitMode, follow: state.follow });
    state.fitMode = result.fitMode;
    state.follow = result.follow;
    syncFollowButton();
  }

  // ---- round navigation ----
  function syncRoundNav() {
    if (!layout || !graph || narrow) {
      roundNav.hidden = true;
      return;
    }
    const anchors = layout.roundAnchors;
    const { k, vw, ch } = geometry();
    const overflows = layout.bounds.w * k > vw + 1 || layout.bounds.h * k > ch + 1;
    roundNav.hidden = !(overflows && anchors.length > 0);
    foldButton.hidden = roundNav.hidden || state.expanded.size === 0;
    if (roundNav.hidden) return;
    const rounds = anchors.reduce((sum, anchor) => sum + (anchor.rounds ? anchor.rounds[1] - anchor.rounds[0] + 1 : 1), 0);
    const key = `${getLanguage()}|${rounds > MAX_ROUND_CHIPS ? 'range' : 'single'}|${anchors.map(anchor => `${anchor.id}:${anchor.rounds?.join('-')}`).join(',')}`;
    if (roundChips.dataset.key === key) return;
    roundChips.dataset.key = key;
    roundChips.replaceChildren();
    const make = (label, handler, title) => {
      const chip = h('button', 'small-btn flow-round-chip', label);
      chip.type = 'button';
      if (title) chip.title = title;
      chip.addEventListener('click', handler);
      roundChips.append(chip);
    };
    if (rounds <= MAX_ROUND_CHIPS) {
      for (const anchor of anchors) {
        const [from, to] = anchor.rounds ?? [0, 0];
        make(from === to ? t('flow.rounds.chip', { round: from }) : t('flow.rounds.range', { from, to }), () => jumpToRound(anchor.id));
      }
      return;
    }
    // More than 12 rounds: chronological range chips; choosing one expands its rounds and reveals the first.
    const all = [];
    for (const anchor of anchors) {
      const [from, to] = anchor.rounds ?? [0, 0];
      for (let round = from; round <= to; round += 1) all.push(round);
    }
    for (let at = 0; at < all.length; at += RANGE_CHIP_SIZE) {
      const part = all.slice(at, at + RANGE_CHIP_SIZE);
      make(t('flow.rounds.range', { from: part[0], to: part.at(-1) }), () => jumpToRange(part));
    }
  }

  function jumpToRound(anchorId) {
    markManual();
    const target = layout.groupNodes.find(group => group.id === anchorId);
    if (target) {
      for (let round = target.range[0]; round <= target.range[1]; round += 1) state.expanded.add(round);
      relayout('relayout');
      const first = graph.groups.find(group => group.round === target.range[0])?.nodeIds[0];
      if (first) revealRound(first);
      return;
    }
    revealRound(anchorId);
    focusNode(layout.visibleId(anchorId) ?? anchorId, { reveal: false });
  }

  function jumpToRange(rounds) {
    markManual();
    for (const round of rounds) state.expanded.add(round);
    relayout('relayout');
    const first = graph.groups.find(group => group.round === rounds[0])?.nodeIds[0];
    if (first) {
      revealRound(first);
      focusNode(first, { reveal: false });
    }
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

  function focusNode(id, { reveal: doReveal = true } = {}) {
    const el = nodeEls.get(id);
    if (!el) return;
    el.focus({ preventScroll: true });
    noteFocus(id);
    if (doReveal) applyViewport('select', { ids: [id], smooth: false });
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
    // While the modal sheet is open the page behind it is inert, so announcements go to the live region inside it.
    const target = sheetOpen ? panelAnnouncer : announcer;
    const msg = announceQueue.splice(0).join('. ');
    target.textContent = '';
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { target.textContent = msg; });
    else target.textContent = msg;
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
    root.classList.toggle('flow-panel-open', open && !narrow);
    if (!open) {
      for (const name of SECTIONS) {
        sectionHosts[name].replaceChildren();
        sectionHosts[name].dataset.sig = '';
      }
      return;
    }
    heading.textContent = viewTitle(state.view);
    syncPanelDecision();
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
    const selectionSig = `${run.id}|${state.view}`;
    if (selectionSig !== lastSelectionSig) {
      lastSelectionSig = selectionSig;
      panelStatus.hidden = true;
      panelAlert.hidden = true;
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

  // ---- layout pipeline ----
  const collapsedNow = () => collapsedRanges(graph, { expandedRounds: state.expanded, selectedId: state.view });
  const topologyKeyNow = () => `${graph.topologySig}|${[...collapsedNow()].sort().join(',')}|${nodeHeight()}`;

  /** The visible anchor (a node and its offset from the viewport) captured before any geometry change. */
  function captureAnchor() {
    if (!layout) return null;
    if (narrow) {
      const top = narrowTopInset();
      for (const id of layout.order) {
        const el = nodeEls.get(id);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom > top) return { id, dy: rect.top };
      }
      return null;
    }
    return pickAnchor({ positions: layout.positions, order: layout.order, scroll: { left: canvas.scrollLeft, top: canvas.scrollTop }, k: state.k, canvas: canvasBox(), content: content() });
  }

  function restoreAnchor(anchor, fallbackScroll) {
    if (!layout) return;
    if (narrow) {
      if (!anchor) return;
      const id = layout.visibleId(anchor.id) ?? anchor.id;
      const el = nodeEls.get(id);
      if (!el) return;
      const delta = el.getBoundingClientRect().top - anchor.dy;
      if (Math.abs(delta) > 1) programmaticWindowScroll(delta, false);
      return;
    }
    const rect = anchor ? (layout.positions.get(anchor.id) ?? layout.positions.get(layout.visibleId(anchor.id) ?? '')) : null;
    if (rect) {
      const target = scrollForAnchor({ rect, anchor, content: content(), k: state.k, canvas: canvasBox() });
      programmaticScroll(target.left, target.top, false);
    } else if (fallbackScroll) programmaticScroll(fallbackScroll.left, fallbackScroll.top, false);
  }

  /** Computes the layout for `action` ('rebuild' | 'refit' | 'rewrap' | 'pin'), updating the remembered scale and wrap budget. Returns false when hidden. */
  function computeLayout(action) {
    const collapsed = collapsedNow();
    const nodeH = nodeHeight();
    if (narrow) {
      const width = canvas.clientWidth || Math.max(0, window.innerWidth - 32);
      layout = layoutGraph(graph, { orientation: 'vertical', collapsed, width, nodeH });
      state.wrapWidth = width;
      return true;
    }
    const viewport = canvasBox();
    if (viewport.w <= 0 || viewport.h <= 0) return false; // hidden: the resize observer lays out once it has a size
    if (action === 'refit') {
      const fitted = fitLayout(graph, { collapsed, viewport, padding: FIT_PADDING, nodeH });
      layout = fitted.layout;
      state.k = fitted.view.k;
      state.wrapWidth = fitted.availableWidth;
    } else if (action === 'rewrap') {
      const next = rewrapAtScale(graph, { collapsed, viewportWidth: viewport.w, k: state.k, padding: FIT_PADDING, nodeH });
      layout = next.layout;
      state.wrapWidth = next.availableWidth;
    } else if (action === 'pin' && state.wrapWidth > 0) {
      layout = layoutGraph(graph, { collapsed, availableWidth: state.wrapWidth, nodeH });
    } else {
      const next = readableLayout(graph, { collapsed, viewport, padding: FIT_PADDING, nodeH });
      layout = next.layout;
      state.k = next.k;
      state.wrapWidth = next.availableWidth;
    }
    return true;
  }

  /**
   * One transition: capture the visible anchor, compute the layout for the event's action, render, restore the anchor.
   * `event` is a viewportAction event ('first-entry', 'relayout', 'panel', 'open-update', 'fit').
   */
  function relayout(event) {
    if (!graph || !state) return false;
    const policy = viewportAction({ event, fitMode: state.fitMode, follow: state.follow });
    state.fitMode = policy.fitMode;
    let action = policy.action;
    if (action === 'place') action = 'rebuild';
    if (action === 'restore') action = 'pin';
    if (action === 'reveal' || action === 'none') action = 'pin';
    const anchor = event === 'first-entry' ? null : captureAnchor();
    const previousKey = lastLayoutKey;
    if (!computeLayout(action)) return false;
    const key = `${graph.topologySig}|${[...layout.collapsed].sort().join(',')}|${narrow ? 'n' : 'd'}|${Math.round(state.wrapWidth)}|${layout.nodeH}|${state.k}`;
    lastLayoutKey = key;
    lastTopologyKey = topologyKeyNow();
    renderTopology();
    patchNodes();
    syncRoving();
    handledSize = canvasBox();
    if (event === 'first-entry') placeFirst();
    else restoreAnchor(anchor, { left: state.scrollLeft, top: state.scrollTop });
    syncFollowButton();
    return key !== previousKey;
  }

  function placeFirst() {
    if (narrow) return;
    if (state.fitMode === 'readable') {
      // A completed run starts at the beginning; a live run reveals the active or decision target.
      programmaticScroll(0, 0, false);
      const live = !TERMINAL_STATES.has(run.state);
      if (live && !graphFits()) centerIds(graph.focus.nodeIds);
    } else programmaticScroll(state.scrollLeft, state.scrollTop, false);
  }

  // ---- drawer placement (desktop) ----
  /** Sizes the docked drawer, collapses the navigation rail when the split fails, and falls back to an overlay. */
  function placeDrawer() {
    root.classList.remove('flow-drawer-overlay');
    obscured = 0;
    const need = () => Math.ceil((layout?.unitWidth ?? 2 * NODE_W) * state.k) + 2 * FIT_PADDING;
    const room = () => main.clientWidth - DRAWER_GAP - need();
    if (room() < DRAWER_MIN && !compactOwned) {
      compactOwned = true;
      onCompactChange(true);
    }
    const width = main.clientWidth;
    const maxW = drawerWide ? Math.max(DRAWER_MAX, Math.min(680, Math.round(0.54 * width))) : DRAWER_MAX;
    const targetRatio = drawerWide ? 0.48 : 0.34;
    let drawer = clamp(Math.round(targetRatio * width), DRAWER_MIN, maxW);
    if (!drawerWide && width - DRAWER_GAP - drawer < need()) drawer = Math.max(DRAWER_MIN, width - DRAWER_GAP - need());
    if (room() < DRAWER_MIN || (drawerWide && width - DRAWER_GAP - drawer < need())) {
      // Overlay: the canvas keeps its width and the drawer covers its right edge; selection reveal uses the free part.
      drawer = clamp(Math.round((drawerWide ? 0.56 : 0.45) * width), DRAWER_MIN, maxW);
      root.classList.add('flow-drawer-overlay');
      obscured = drawer + DRAWER_GAP;
    }
    root.classList.toggle('flow-drawer-wide', drawerWide);
    root.style.setProperty('--flow-drawer-w', px(drawer));
    root.dataset.drawer = root.classList.contains('flow-drawer-overlay') ? 'overlay' : 'docked';
  }

  function releaseDrawer() {
    obscured = 0;
    root.classList.remove('flow-drawer-overlay');
    delete root.dataset.drawer;
    if (compactOwned) {
      compactOwned = false;
      onCompactChange(false);
    }
  }

  // ---- panel hosts: drawer (desktop) and sheet (narrow) ----
  function withFocusPreserved(fn) {
    const active = document.activeElement;
    const inside = active && panel.contains(active) ? active : null;
    const selection = inside && typeof inside.selectionStart === 'number' ? [inside.selectionStart, inside.selectionEnd] : null;
    fn();
    if (inside?.isConnected && document.activeElement !== inside) {
      inside.focus({ preventScroll: true });
      if (selection) {
        try { inside.setSelectionRange(...selection); } catch { /* not a text control */ }
      }
    }
  }

  function showSheet() {
    sheet.append(panel);
    panel.hidden = false;
    sheet.style.setProperty('--flow-sheet-vh', px(globalThis.visualViewport?.height ?? window.innerHeight));
    if (typeof sheet.showModal === 'function') {
      if (!sheet.open) sheet.showModal();
    } else {
      sheet.setAttribute('open', '');
      sheet.classList.add('flow-sheet-inline');
    }
    sheetOpen = true;
  }

  /** Idempotent: browser-forced dismissal, the Close button and Escape all end here. */
  function finalizeSheetClose() {
    if (!sheetOpen) return;
    sheetOpen = false;
    sheet.classList.remove('flow-sheet-inline');
    sheet.removeAttribute('open');
    main.append(panel);
    if (transferring) return; // a breakpoint change moves the panel; the selection and focus stay where they are
    const previous = state?.view;
    const opener = sheetOpener;
    sheetOpener = null;
    if (state?.open) {
      state.open = false;
      if (layout && graph) {
        patchNodes();
        renderPanel();
        notifyPanel();
      }
    }
    const fallback = previous && nodeEls.get(resolveVisible(previous));
    const target = opener?.isConnected ? opener : fallback;
    target?.focus?.({ preventScroll: true });
  }

  sheet.addEventListener('close', finalizeSheetClose);
  sheet.addEventListener('cancel', event => {
    // A platform close request (Escape, Android Back): the page's Escape coordinator decides which surface it closes.
    event.preventDefault();
    onEscape(event, { fromCancel: true });
  });
  // Keep the sheet within the visible viewport when the software keyboard opens.
  globalThis.visualViewport?.addEventListener('resize', () => {
    if (sheetOpen) sheet.style.setProperty('--flow-sheet-vh', px(globalThis.visualViewport.height));
  });

  // ---- selection ----
  function openPanelHost({ focusHeading = true } = {}) {
    if (narrow) {
      if (!sheetOpen) sheetOpener = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
      showSheet();
      if (focusHeading) heading.focus({ preventScroll: true });
      return;
    }
    if (!panel.isConnected || panel.parentElement !== main) main.append(panel);
    panel.hidden = false;
    root.classList.add('flow-panel-open');
    placeDrawer();
  }

  function select(viewId, { focusHeading = true, scroll = false } = {}) {
    if (!graph) return;
    const wasOpen = state.open;
    state.view = viewId;
    state.open = true;
    if (graph.index.has(viewId)) expandFor(viewId);
    if (!wasOpen) {
      openPanelHost({ focusHeading: false });
      renderPanel({ force: false });
      if (!narrow) relayout('panel');
    } else relayout('open-update');
    patchNodes();
    renderStatus();
    syncRoving();
    renderPanel();
    notifyPanel();
    if (scroll && graph.index.has(viewId) && !narrow) applyViewport('select', { ids: [resolveVisible(viewId)] });
    else if (!wasOpen && !narrow && graph.index.has(viewId)) applyViewport('select', { ids: [resolveVisible(viewId)], smooth: false });
    if (focusHeading) heading.focus({ preventScroll: true });
  }

  function closePanel({ restoreFocusToNode = true } = {}) {
    if (!state?.open) return;
    const previous = state.view;
    if (narrow) {
      if (sheetOpen) {
        sheetOpener = restoreFocusToNode ? sheetOpener : null;
        if (sheet.open) sheet.close();
        finalizeSheetClose();
      } else state.open = false;
      return;
    }
    state.open = false;
    panel.hidden = true;
    root.classList.remove('flow-panel-open');
    releaseDrawer();
    relayout('panel');
    patchNodes();
    syncRoving();
    renderPanel();
    notifyPanel();
    if (restoreFocusToNode && previous) nodeEls.get(resolveVisible(previous))?.focus({ preventScroll: true });
  }

  function goToNode(id) {
    if (!graph || !run || !graph.index.has(id)) return false;
    expandFor(id);
    const wasOpen = state.open;
    state.view = id;
    state.open = true;
    if (!wasOpen) {
      openPanelHost({ focusHeading: false });
      if (!narrow) relayout('panel');
    } else relayout('open-update');
    patchNodes();
    renderStatus();
    syncRoving();
    renderPanel();
    notifyPanel();
    if (!narrow) applyViewport('select', { ids: [resolveVisible(id)] });
    heading.focus({ preventScroll: true });
    return true;
  }

  // The world handler can re-render the nodes while the click is still bubbling, which detaches the clicked
  // inner span from its node button. Remember which events a node already handled so the canvas handler below
  // does not mistake them for clicks on empty canvas.
  const handledClicks = new WeakSet();
  let suppressClickUntil = 0;
  world.addEventListener('click', event => {
    const el = event.target.closest?.('[data-node-id]');
    if (!el || !graph) return;
    handledClicks.add(event);
    if (now() < suppressClickUntil) return;
    const id = el.dataset.nodeId;
    const group = layout.groupNodes.find(candidate => candidate.id === id);
    if (group) {
      for (let round = group.range[0]; round <= group.range[1]; round += 1) state.expanded.add(round);
      relayout('relayout');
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
    if (now() < suppressClickUntil) return;
    if (state?.open) closePanel({ restoreFocusToNode: false });
  });
  world.addEventListener('focusin', event => {
    const el = event.target.closest?.('[data-node-id]');
    if (el && state && graph) noteFocus(el.dataset.nodeId);
  });
  closeButton.addEventListener('click', () => closePanel());
  wideButton.addEventListener('click', () => {
    drawerWide = !drawerWide;
    wideButton.setAttribute('aria-pressed', String(drawerWide));
    i18nText(wideButton, drawerWide ? 'flow.panel.narrow' : 'flow.panel.wide');
    if (state?.open && !narrow) {
      placeDrawer();
      relayout('panel');
    }
  });
  overviewButton.addEventListener('click', () => select('overview'));
  finalPlanButton.addEventListener('click', () => {
    if (graph?.index?.has('outcome')) goToNode('outcome');
    else select('overview');
  });
  fitButton.addEventListener('click', () => fitAll());
  followButton.addEventListener('click', () => applyViewport('follow'));
  fullscreenButton.addEventListener('click', () => onFullscreenToggle());
  goButton.addEventListener('click', () => {
    if (lastSummary?.nodeId) goToNode(lastSummary.nodeId);
  });
  panelGo.addEventListener('click', () => {
    if (lastSummary?.nodeId) goToNode(lastSummary.nodeId);
  });
  outcomeButton.addEventListener('click', () => goToNode('outcome'));
  foldButton.addEventListener('click', () => {
    state.expanded.clear();
    relayout('relayout');
    syncFollowButton();
  });
  retryButton.addEventListener('click', async () => {
    retryButton.disabled = true;
    try {
      await onRetryRun();
    } finally {
      retryButton.disabled = false;
    }
  });

  // ---- zoom (desktop) ----
  function fitAll() {
    if (narrow) return;
    applyViewport('fit'); // Overview: one fit for the current usable canvas, then the whole graph from its start
    programmaticScroll(0, 0, false);
    syncFollowButton();
  }

  /** Scale to `nextK` about a canvas-relative point (default: the centre of the visible canvas), keeping that point fixed. */
  function zoomTo(nextK, point = null) {
    if (narrow || !layout) return;
    const box = canvasBox();
    const at = point ?? { x: (box.w - obscured) / 2, y: box.h / 2 };
    const target = zoomScrollTarget({ scroll: { left: canvas.scrollLeft, top: canvas.scrollTop }, content: content(), k: state.k, nextK, point: at, canvas: box });
    markManual();
    if (target.k === state.k) return;
    state.k = target.k;
    applyZoom();
    programmaticScroll(target.left, target.top, false);
    syncFollowButton();
  }

  zoomInButton.addEventListener('click', () => zoomTo(state.k * ZOOM_STEP));
  zoomOutButton.addEventListener('click', () => zoomTo(state.k / ZOOM_STEP));

  // Ctrl/Cmd + wheel (and trackpad pinch that arrives as a ctrl-wheel) zooms the desktop canvas; plain wheel scrolls natively.
  let gestureActive = false;
  let gestureBase = 1;
  const canvasPoint = event => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  canvas.addEventListener('wheel', event => {
    if (narrow || !graph) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (gestureActive) return; // one source per gesture
    zoomTo(state.k * Math.exp(-event.deltaY * 0.01), canvasPoint(event));
  }, { passive: false });
  for (const name of ['gesturestart', 'gesturechange', 'gestureend']) {
    canvas.addEventListener(name, event => {
      if (narrow || !graph) return;
      event.preventDefault();
      if (name === 'gesturestart') {
        gestureActive = true;
        gestureBase = state.k;
      } else if (name === 'gesturechange') zoomTo(gestureBase * event.scale, canvasPoint(event));
      else gestureActive = false;
    });
  }

  // ---- drag to pan and two-pointer pinch on the desktop background ----
  const pointers = new Map();
  let drag = null;
  let pinch = null;
  let dragFrame = 0;
  const onBackground = event => !narrow && !event.target.closest?.('[data-node-id], button, a, input, textarea, select') && event.target !== null;
  function clearGestures() {
    pointers.clear();
    drag = null;
    pinch = null;
    canvas.classList.remove('is-dragging');
  }
  canvas.addEventListener('pointerdown', event => {
    if (event.target === canvas) markIntent();
    if (!onBackground(event) || event.pointerType === 'mouse' && event.button !== 0) return;
    // Native scrollbars live on the canvas itself: leave presses on them alone.
    if (event.target === canvas && (event.offsetX >= canvas.clientWidth || event.offsetY >= canvas.clientHeight)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 1) drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, left: canvas.scrollLeft, top: canvas.scrollTop, moved: false };
    else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { start: [{ ...a }, { ...b }], k: state.k, left: canvas.scrollLeft, top: canvas.scrollTop };
      drag = null;
    }
  });
  canvas.addEventListener('pointermove', event => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch && pointers.size >= 2) {
      const rect = canvas.getBoundingClientRect();
      const [a, b] = [...pointers.values()].slice(0, 2);
      const toLocal = p => ({ x: p.x - rect.left, y: p.y - rect.top });
      pinch.now = [toLocal(a), toLocal(b)];
      if (!dragFrame) {
        const gen = generation;
        dragFrame = requestAnimationFrame(() => {
          dragFrame = 0;
          if (!pinch?.now || gen !== generation) return;
          const target = pinchScrollTarget({
            scroll: { left: pinch.left, top: pinch.top }, content: content(), k: pinch.k, start: pinch.start.map(toLocal), now: pinch.now, canvas: canvasBox(),
          });
          markManual();
          state.k = target.k;
          applyZoom();
          programmaticScroll(target.left, target.top, false);
        });
      }
      return;
    }
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      drag.moved = true;
      try { canvas.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
      canvas.classList.add('is-dragging');
      markManual();
    }
    drag.dx = dx;
    drag.dy = dy;
    if (!dragFrame) {
      const gen = generation;
      dragFrame = requestAnimationFrame(() => {
        dragFrame = 0;
        if (!drag?.moved || gen !== generation) return;
        programmaticScroll(drag.left - drag.dx, drag.top - drag.dy, false);
      });
    }
  });
  const endPointer = event => {
    const wasDrag = drag?.moved || Boolean(pinch);
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    if (drag?.id === event.pointerId) drag = null;
    if (!pointers.size) canvas.classList.remove('is-dragging');
    if (wasDrag) suppressClickUntil = now() + 250; // the click that ends a drag is not a selection
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', event => { endPointer(event); clearGestures(); });
  canvas.addEventListener('lostpointercapture', () => { if (!pointers.size) clearGestures(); });

  // ---- manual navigation: intent-based detection ----
  function markIntent() { lastIntentAt = now(); }
  canvas.addEventListener('wheel', markIntent, { passive: true });
  canvas.addEventListener('touchstart', markIntent, { passive: true });
  canvas.addEventListener('scroll', () => {
    if (!state || narrow) return;
    const at = now();
    rememberScroll();
    const nearTarget = programmaticTarget
      && Math.abs(canvas.scrollLeft - programmaticTarget.left) <= 2 && Math.abs(canvas.scrollTop - programmaticTarget.top) <= 2;
    if (lastIntentAt > programmaticStartedAt && at - lastIntentAt < INTENT_MS) markManual(); // the user took over, even mid-animation
    else if (at < programmaticUntil || nearTarget) { /* our own scroll */ }
    else if (at - lastIntentAt < INTENT_MS) markManual();
    scheduleSync();
  }, { passive: true });
  // Narrow: the document scrolls. Only scrolls that follow a touch, wheel or scroll key count as the user's.
  window.addEventListener('wheel', () => { if (narrow) markIntent(); }, { passive: true });
  window.addEventListener('touchstart', () => { if (narrow) markIntent(); }, { passive: true });
  window.addEventListener('keydown', event => { if (narrow && SCROLL_KEYS.has(event.key)) markIntent(); });
  window.addEventListener('scroll', () => {
    if (!narrow || !state || !graph || root.hidden) return;
    const at = now();
    if (at < programmaticUntil) return;
    if (at - lastIntentAt < INTENT_MS) markManual();
    const anchor = captureAnchor();
    if (anchor) state.narrowAnchor = anchor;
    scheduleSync();
  }, { passive: true });

  let resizeTimer = null;
  let observedGeneration = 0;
  if (typeof globalThis.ResizeObserver === 'function') {
    new globalThis.ResizeObserver(() => {
      const gen = generation;
      observedGeneration += 1;
      const mine = observedGeneration;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        // A newer observation, a run switch or a breakpoint change supersedes this callback.
        if (mine !== observedGeneration || gen !== generation || !graph || root.hidden) return;
        if (!layout) { // the first layout found a zero-size canvas: lay out now that it has a size
          if (relayout('first-entry')) syncFollowButton();
          return;
        }
        const size = canvasBox();
        if (Math.abs(size.w - handledSize.w) < 1 && Math.abs(size.h - handledSize.h) < 1) return; // the transition already handled it
        // Closed drawer: recompute for the mode; open drawer: pin scale and wrap budget and keep the anchor.
        relayout(state.open && !narrow ? 'open-update' : 'relayout');
        applyViewport('focus-change');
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
      applyViewport('follow'); // reveals the live target on request; keyboard focus and the open panel stay where they are
      return;
    }
    if (key === '0') {
      event.preventDefault();
      fitAll();
      return;
    }
    if (key === '+' || key === '=') {
      event.preventDefault();
      zoomTo(state.k * ZOOM_STEP);
      return;
    }
    if (key === '-' || key === '_') {
      event.preventDefault();
      zoomTo(state.k / ZOOM_STEP);
      return;
    }
    if (!nodeEl || !NAV_KEYS.has(key)) return;
    event.preventDefault();
    const next = neighbor(graph, layout, nodeEl.dataset.nodeId, key, narrow ? 'vertical' : 'horizontal');
    if (next) focusNode(next);
  });

  // ---- public API ----
  const api = {
    /** Rebuilds nothing unless the topology changed: patches changed nodes and changed panel sections only. */
    update(nextRun) {
      const previousGraph = graph && currentRunId === nextRun.id ? graph : null;
      run = nextRun;
      let firstEntry = false;
      if (currentRunId !== run.id) {
        generation += 1;
        currentRunId = run.id;
        lastLayoutKey = '';
        lastFocusSig = '';
        lastSummaryKey = '';
        lastSelectionSig = '';
        lastTopologyKey = '';
        layout = null;
        firstEntry = true;
        clearGestures();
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
      const topologyKey = topologyKeyNow();
      let changed = false;
      if (firstEntry || !layout) {
        if (state.open && !narrow) openPanelHost({ focusHeading: false });
        else if (state.open && narrow && !sheetOpen) { /* a remembered selection reopens only on request */ state.open = false; }
        changed = relayout('first-entry');
      } else if (topologyKey !== lastTopologyKey || layout.nodeH !== nodeHeight()) {
        changed = relayout(state.open && !narrow ? 'open-update' : 'relayout');
      } else {
        patchNodes();
        syncRoving();
      }
      lastTopologyKey = topologyKey;
      renderStatus();
      const hasFinalPlan = Boolean(
        (run.mode === 'consensus' && run.consensus?.settledPlan) ||
        (run.mode === 'implement' && ['awaiting-approval', 'completed'].includes(run.state)),
      );
      finalPlanButton.hidden = !hasFinalPlan;
      renderPanel();
      const focusChanged = graph.focus.sig !== lastFocusSig;
      lastFocusSig = graph.focus.sig;
      if (!state.placed && layout) {
        state.placed = true;
        const gen = generation;
        // A graph that still overflows opens at the current step once the canvas has measured.
        requestAnimationFrame(() => {
          if (gen !== generation || !layout || !state) return;
          if (!graphFits() && !TERMINAL_STATES.has(run.state)) centerIds(graph.focus.nodeIds);
          syncFollowButton();
        });
      } else if (changed || focusChanged) applyViewport('focus-change');
      else syncFollowButton();
      announce(diffAnnouncements(previousGraph, graph));
      notifyPanel();
    },
    select,
    closePanel,
    isPanelOpen: () => Boolean(state?.open),
    isSheetOpen: () => sheetOpen,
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
    /** The page's single narrow/wide decision. A selection survives the change: the panel moves between drawer and sheet. */
    setNarrow(on) {
      const next = Boolean(on);
      if (next === narrow) return;
      generation += 1;
      clearGestures();
      const wasOpen = Boolean(state?.open);
      transferring = true;
      withFocusPreserved(() => {
        if (sheetOpen) {
          if (sheet.open) sheet.close();
          finalizeSheetClose();
        } else if (wasOpen) {
          panel.hidden = true;
          releaseDrawer();
        }
        narrow = next;
        root.classList.toggle('flow-narrow', narrow);
        lastLayoutKey = '';
        lastTopologyKey = '';
        layout = null;
        if (graph && state) {
          relayout('first-entry');
          if (wasOpen) {
            openPanelHost({ focusHeading: false });
            if (!narrow) relayout('panel');
            renderPanel({ force: false });
          }
          if (narrow && state.narrowAnchor) restoreAnchor(state.narrowAnchor);
          renderStatus();
          notifyPanel();
        }
      });
      transferring = false;
    },
    /** Feedback for an action started inside the panel: shown (and announced) inside the panel, even when it is a sheet. */
    panelFeedback(message, kind = 'status') {
      const text = String(message ?? '');
      panelAlert.hidden = kind !== 'error' || !text;
      panelAlert.textContent = kind === 'error' ? text : '';
      panelStatus.hidden = kind === 'error' || !text;
      panelStatus.textContent = kind === 'error' ? '' : text;
      return Boolean(state?.open);
    },
    selectedView: () => state?.view ?? null,
    isFollowing: () => Boolean(state?.follow),
    /** Test and screenshot hook: the numbers the layout policy decided. */
    metrics: () => ({
      k: narrow ? 1 : state?.k, fitMode: state?.fitMode, wrapWidth: state?.wrapWidth, narrow, drawer: root.dataset.drawer ?? null,
      scroll: { left: canvas.scrollLeft, top: canvas.scrollTop }, bounds: layout?.bounds ?? null, rows: layout?.rows.length ?? 0,
    }),
    /** Drops all DOM for the current run (leaving Flow mode): no stale stream targets remain. */
    release() {
      generation += 1;
      currentRunId = null;
      graph = null;
      layout = null;
      lastLayoutKey = '';
      lastSummaryKey = '';
      clearGestures();
      transferring = true;
      if (sheetOpen) {
        if (sheet.open) sheet.close();
        finalizeSheetClose();
      }
      transferring = false;
      releaseDrawer();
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
      roundNav.hidden = true;
      announceQueue.length = 0;
      panel.hidden = true;
      root.classList.remove('flow-panel-open', 'flow--far');
      onPanelChange({ open: false, host: extraHost });
    },
  };
  return api;
}

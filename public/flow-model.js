// Pure graph model for the Flow view: derives nodes, edges, groups, focus and signatures from a run's JSON.
// No DOM access, no globals. Strings are never translated here: nodes carry i18n keys (titleKey / badge.key).
import { tk } from './i18n.js';
import { collectUnresolved } from './unresolved.js';

export const DECISION_STATES = ['waiting', 'held', 'failed', 'interrupted', 'cancelled'];
const KNOWN_STATES = new Set(['pending', 'queued', 'running', 'waiting', 'held', 'failed', 'cancelled', 'interrupted', 'completed', 'skipped']);
const ENDED_RUN_STATES = new Set(['completed', 'unsettled', 'failed', 'cancelled']);
const stateBadgeKeys = {
  pending: tk('state.pending'),
  queued: tk('state.queued'),
  running: tk('state.running'),
  waiting: tk('state.waiting'),
  held: tk('state.held'),
  failed: tk('state.failed'),
  cancelled: tk('state.cancelled'),
  interrupted: tk('state.interrupted'),
  completed: tk('state.completed'),
  skipped: tk('flow.state.skipped'),
};
const outcomeTitleKeys = {
  pending: tk('flow.outcome.pending'),
  settled: tk('flow.outcome.settled'),
  unsettled: tk('flow.outcome.unsettled'),
  budget: tk('flow.outcome.budget'),
  accepted: tk('flow.outcome.accepted'),
  'run-failed': tk('flow.outcome.runFailed'),
};
const roleTitleKeys = { Plan: tk('role.plan'), Review: tk('role.review'), Revise: tk('role.revise') };

/** One of pending, queued, running, waiting, held, failed, cancelled, interrupted, completed, skipped. */
export function normalizeState(item) {
  const state = item?.state;
  if (typeof state === 'string' && KNOWN_STATES.has(state)) return state;
  if (state === 'settled' || state === 'needs-revision') return 'completed';
  return 'pending';
}

export function toneFor(state, { settled } = {}) {
  if (state === 'running') return 'live';
  if (state === 'completed') return settled === false ? 'amber' : 'ok';
  if (state === 'waiting' || state === 'held') return 'amber';
  if (state === 'failed' || state === 'cancelled' || state === 'interrupted') return 'warn';
  return 'muted';
}

/**
 * Item keys (clarify, draft, round-N-revise, round-N-<slotId>) that wait for a decision, for the ACTIVE stage only.
 * Pure port of findPausedConsensusItems in app.js. Accepted or settled runs return [].
 */
export function pausedKeys(run) {
  const c = run?.consensus;
  if (!c) return [];
  if (c.stage === 'clarifying' && c.clarify && c.clarify.awaiting === 'agent' && DECISION_STATES.includes(c.clarify.state)) return ['clarify'];
  if (c.stage === 'drafting' && c.initialDraft && DECISION_STATES.includes(c.initialDraft.state)) return ['draft'];
  const roundObj = c.rounds?.find(r => r.round === c.currentRound);
  if (c.stage === 'revising' && roundObj?.revision && DECISION_STATES.includes(roundObj.revision.state)) return [`round-${roundObj.round}-revise`];
  if (c.stage === 'reviewing' && roundObj) {
    return (roundObj.reviews ?? [])
      .map((review, index) => ({ review, index }))
      .filter(({ review }) => DECISION_STATES.includes(review.state))
      .map(({ review, index }) => `round-${roundObj.round}-${review.slotId ?? `r${index}`}`);
  }
  return [];
}

export function needsRunRetry(run) {
  return run?.mode === 'consensus' && ['failed', 'cancelled', 'interrupted'].includes(run.state) && pausedKeys(run).length === 0;
}

/**
 * The only translation point from an item key to a node id. Returns `key` when that node exists (the model emits every
 * node), or the folded group node that hides it when a layout's `visibleId` is passed. Unknown keys give null.
 */
export function nodeIdForKey(graph, key, visibleId) {
  if (typeof key !== 'string' || !graph?.index?.has(key)) return null;
  return typeof visibleId === 'function' ? (visibleId(key) ?? key) : key;
}

function compactTelemetry(telemetry) {
  if (!telemetry) return null;
  const usage = telemetry.usage;
  return {
    model: typeof telemetry.model === 'string' && telemetry.model ? telemetry.model : null,
    durationMs: typeof telemetry.durationMs === 'number' ? telemetry.durationMs : null,
    tokens: usage ? { in: usage.inputTokens ?? 0, out: usage.outputTokens ?? 0 } : null,
    cost: typeof usage?.estimatedCostUsd === 'number' ? usage.estimatedCostUsd : null,
  };
}

function makeNode(fields) {
  return {
    id: '', kind: 'task', column: 0, lane: 0, group: null,
    titleKey: '', titleParams: null,
    provider: null, model: null, effort: null,
    state: 'pending', tone: 'muted', variant: null, badge: null,
    needsDecision: false, itemKey: null,
    startedAt: null, telemetry: null,
    ref: { path: [] }, planVersion: null,
    ...fields,
  };
}

function itemFields(item, extra = {}) {
  return {
    provider: item?.provider ?? null,
    model: item?.model ?? null,
    effort: item?.effort ?? null,
    startedAt: item?.startedAt ?? null,
    telemetry: compactTelemetry(item?.telemetry),
    ...extra,
  };
}

function stateBadge(state) {
  return { key: stateBadgeKeys[state] ?? stateBadgeKeys.pending, params: null };
}

function addEdge(edges, from, to) {
  const id = `${from}->${to}`;
  if (from === to || edges.some(edge => edge.id === id)) return;
  edges.push({ id, from, to, state: 'pending' });
}

function connect(edges, fromIds, toIds) {
  for (const from of fromIds) for (const to of toIds) addEdge(edges, from, to);
}

function buildConsensus(run) {
  const c = run.consensus;
  const nodes = [];
  const edges = [];
  const groups = [];
  const rounds = c.rounds ?? [];
  const plans = c.plans ?? [];
  const accepted = c.outcome === 'accepted-by-user';
  const hasDraft = Boolean(c.initialDraft);
  const stateOf = item => {
    const state = normalizeState(item);
    return accepted && state === 'pending' ? 'skipped' : state;
  };
  let column = 0;

  nodes.push(makeNode({
    id: 'task', kind: 'task', column: column++,
    titleKey: hasDraft ? tk('flow.node.task') : tk('flow.node.taskReview'),
    state: 'completed', tone: 'ok',
    badge: run.toolRestrictions === false ? { key: tk('flow.badge.unrestricted'), params: null } : null,
  }));
  let prev = ['task'];

  if (c.clarify) {
    const clarify = c.clarify;
    const state = stateOf(clarify);
    const skipped = clarify.skipped === true;
    nodes.push(makeNode({
      id: 'clarify', kind: 'clarify', column: column++,
      titleKey: tk('flow.node.clarify'),
      ...itemFields(clarify),
      state, tone: toneFor(state), itemKey: 'clarify', ref: { path: ['consensus', 'clarify'] },
      badge: skipped
        ? { key: tk('flow.badge.skipped'), params: null }
        : { key: tk('flow.badge.turn'), params: { turn: clarify.agentTurns ?? 0, max: clarify.maxTurns ?? 0 } },
    }));
    connect(edges, prev, ['clarify']);
    prev = ['clarify'];
  }

  if (c.brief) {
    nodes.push(makeNode({
      id: 'brief', kind: 'brief', column: column++,
      titleKey: tk('flow.node.brief'), state: 'completed', tone: 'ok',
      ref: { path: ['consensus', 'brief'] },
    }));
    connect(edges, prev, ['brief']);
    prev = ['brief'];
  }

  if (hasDraft) {
    const draft = c.initialDraft;
    const state = stateOf(draft);
    nodes.push(makeNode({
      id: 'draft', kind: 'plan', column: column++,
      titleKey: tk('flow.node.plan'), titleParams: { version: 1 },
      ...itemFields(draft),
      state, tone: toneFor(state), badge: state === 'completed' ? null : stateBadge(state),
      itemKey: 'draft', ref: { path: ['consensus', 'initialDraft'] }, planVersion: 1,
    }));
    connect(edges, prev, ['draft']);
    prev = ['draft'];
  } else if (plans[0]) {
    nodes.push(makeNode({
      id: 'input', kind: 'source', column: column++,
      titleKey: tk('flow.node.input'), titleParams: { source: plans[0].source ?? 'user' },
      state: 'completed', tone: 'ok', ref: { path: ['consensus', 'plans', 0] }, planVersion: plans[0].version ?? 1,
    }));
    connect(edges, prev, ['input']);
    prev = ['input'];
  }

  rounds.forEach((round, ri) => {
    const groupId = `round-${round.round}`;
    const reviews = round.reviews ?? [];
    const reviewIds = [];
    reviews.forEach((review, index) => {
      const id = `round-${round.round}-${review.slotId ?? `r${index}`}`;
      const state = stateOf(review);
      const done = state === 'completed';
      nodes.push(makeNode({
        id, kind: 'review', column, lane: index, group: groupId,
        titleKey: tk('flow.node.review'), titleParams: { label: review.label ?? review.provider ?? '' },
        ...itemFields(review),
        state, tone: toneFor(state, { settled: done ? review.settled === true : undefined }),
        badge: done
          ? (review.settled === true
              ? { key: tk('flow.badge.settled'), params: null }
              : { key: tk('flow.badge.needsRevision'), params: { count: review.blockingCount ?? '?' } })
          : stateBadge(state),
        itemKey: id, ref: { path: ['consensus', 'rounds', ri, 'reviews', index] }, planVersion: round.planVersion ?? null,
      }));
      reviewIds.push(id);
    });
    if (reviews.length) column += 1;
    const groupNodeIds = [...reviewIds];
    let cursor = reviewIds.length ? reviewIds : prev;
    if (reviewIds.length) connect(edges, prev, reviewIds);
    if (round.revision) {
      const id = `round-${round.round}-revise`;
      const state = stateOf(round.revision);
      nodes.push(makeNode({
        id, kind: 'revision', column: column++, group: groupId,
        titleKey: tk('flow.node.revision'), titleParams: { version: round.revision.targetVersion ?? (round.planVersion ?? 0) + 1 },
        ...itemFields(round.revision),
        state, tone: toneFor(state), badge: state === 'completed' ? null : stateBadge(state),
        itemKey: id, ref: { path: ['consensus', 'rounds', ri, 'revision'] }, planVersion: round.revision.targetVersion ?? null,
      }));
      connect(edges, cursor, [id]);
      cursor = [id];
      groupNodeIds.push(id);
    }
    groups.push({
      id: groupId, round: round.round, labelKey: tk('flow.group.round'), params: { round: round.round, version: round.planVersion ?? '' },
      nodeIds: groupNodeIds, state: round.state ?? 'pending', hasLive: false, hasDecision: false,
    });
    prev = cursor;
  });

  const ended = ENDED_RUN_STATES.has(run.state);
  const last = rounds.at(-1);
  let ghost = null;
  if (!ended) {
    if (!last) {
      if (c.stage !== 'settled' && c.stage !== 'unsettled') ghost = { titleKey: tk('flow.ghost.round'), titleParams: { round: 1, max: c.maxRounds ?? '' } };
    } else if (last.revision) {
      if (last.round < (c.maxRounds ?? 0)) ghost = { titleKey: tk('flow.ghost.round'), titleParams: { round: last.round + 1, max: c.maxRounds ?? '' } };
    } else if (last.round < (c.maxRounds ?? 0) && c.stage === 'reviewing') {
      ghost = { titleKey: tk('flow.ghost.revision'), titleParams: { version: (last.planVersion ?? 0) + 1 } };
    }
  }
  if (ghost) {
    nodes.push(makeNode({ id: 'ghost-next', kind: 'ghost', column: column++, ...ghost, state: 'pending', tone: 'muted' }));
  }

  const retry = needsRunRetry(run);
  let variant = 'pending';
  if (retry) variant = 'run-failed';
  else if (run.state === 'completed') variant = accepted ? 'accepted' : 'settled';
  else if (run.state === 'unsettled') variant = 'unsettled';
  else if (run.state === 'budget-reached') variant = 'budget';
  const outcomeState = variant === 'pending' ? 'pending' : variant === 'run-failed' ? 'failed' : 'completed';
  nodes.push(makeNode({
    id: 'outcome', kind: 'outcome', column: column++,
    titleKey: outcomeTitleKeys[variant], variant, state: outcomeState,
    tone: variant === 'settled' || variant === 'accepted' ? 'ok' : variant === 'unsettled' || variant === 'budget' ? 'amber' : variant === 'run-failed' ? 'warn' : 'muted',
    ref: { path: [] },
  }));

  // Frontier rule (§4.3.1).
  const target = ghost ? 'ghost-next' : 'outcome';
  connect(edges, prev, [target]);
  if (ghost) addEdge(edges, 'ghost-next', 'outcome');
  const blocked = c.budgetPause && run.state === 'budget-reached';
  if (blocked) for (const edge of edges) if (edge.to === target && prev.includes(edge.from)) edge.blocked = true;
  return { nodes, edges, groups };
}

function buildClassic(run) {
  const nodes = [];
  const edges = [];
  const steps = run.steps ?? [];
  let column = 0;
  nodes.push(makeNode({
    id: 'task', kind: 'task', column: column++, titleKey: tk('flow.node.task'), state: 'completed', tone: 'ok',
    badge: run.toolRestrictions === false ? { key: tk('flow.badge.unrestricted'), params: null } : null,
  }));
  let prev = 'task';
  if (run.source) {
    nodes.push(makeNode({
      id: 'source', kind: 'source', column: column++,
      titleKey: tk('flow.node.source'), titleParams: { name: run.source.name ?? run.source.file ?? '' },
      state: 'completed', tone: 'ok', ref: { path: ['source'] },
    }));
    addEdge(edges, prev, 'source');
    prev = 'source';
  }
  steps.forEach((step, index) => {
    const id = `step-${index}`;
    const state = normalizeState(step);
    nodes.push(makeNode({
      id, kind: 'step', column: column++,
      titleKey: roleTitleKeys[step.role] ?? tk('flow.node.step'), titleParams: { n: index + 1, role: step.role ?? '' },
      ...itemFields(step),
      state, tone: toneFor(state), badge: state === 'completed' ? null : stateBadge(state),
      itemKey: id, ref: { path: ['steps', index] },
    }));
    addEdge(edges, prev, id);
    prev = id;
  });
  const completed = run.state === 'completed';
  const failed = ['failed', 'cancelled'].includes(run.state);
  nodes.push(makeNode({
    id: 'outcome', kind: 'outcome', column: column++,
    titleKey: completed ? tk('flow.outcome.completed') : failed ? outcomeTitleKeys['run-failed'] : outcomeTitleKeys.pending,
    variant: completed ? 'settled' : failed ? 'run-failed' : 'pending',
    state: completed ? 'completed' : failed ? 'failed' : 'pending',
    tone: completed ? 'ok' : failed ? 'warn' : 'muted',
  }));
  addEdge(edges, prev, 'outcome');
  return { nodes, edges, groups: [] };
}

function edgeState(edge, byId) {
  if (edge.blocked) return 'blocked';
  const to = byId.get(edge.to);
  const from = byId.get(edge.from);
  if (!to || !from) return 'pending';
  if (to.state === 'running') return 'active';
  if (to.kind === 'ghost' || to.state === 'pending' || to.state === 'queued') return 'pending';
  if (to.kind === 'outcome' && to.variant === 'run-failed') return 'blocked';
  return 'done';
}

/** How many things wait for the user (paused items plus pending tool approvals); the List notice and the Flow pill agree. */
export function decisionCount(run) {
  let items = 0;
  if (run?.mode === 'consensus' && run.consensus) items = pausedKeys(run).length;
  else {
    const step = run?.steps?.[run?.index];
    if (step && DECISION_STATES.includes(run?.state)) items = 1;
  }
  return items + (run?.pendingApprovals?.length ?? 0);
}

const ENDED_FAILURE_STATES = ['failed', 'cancelled', 'interrupted'];

/**
 * What the Flow status row ("Needs you") shows. First match wins: approval, run-failed, paused, clarify-user,
 * state-only, unsettled, budget; otherwise kind 'none'. `params` are raw (node ids and state names); the view translates.
 * `nodeId` resolves through nodeIdForKey (and `visibleId` when the layout folds rounds), or is null.
 */
export function decisionSummary(graph, run, visibleId) {
  const count = decisionCount(run);
  const consensus = run?.mode === 'consensus' && run?.consensus;
  const make = (kind, nodeId, labelKey, params = {}) => ({ kind, nodeId: nodeId ?? null, labelKey, params, count });
  const approval = run?.pendingApprovals?.[0];
  if (approval) {
    const nodeId = nodeIdForKey(graph, approval.itemKey, visibleId);
    return make('approval', nodeId, tk('flow.pill.approval'), { nodeId, tool: approval.tool ?? '' });
  }
  if (needsRunRetry(run)) {
    return make('run-failed', 'outcome', tk('decide.runPaused'), { state: run.state, message: run.consensus?.errorMessage ?? '' });
  }
  const paused = consensus ? pausedKeys(run) : [];
  if (consensus && paused.length) {
    const nodeId = nodeIdForKey(graph, paused[0], visibleId);
    const item = itemOf(run, graph.index.get(paused[0]));
    return make('paused', nodeId, tk('flow.pill.paused'), { nodeId, state: item?.state ?? '', more: paused.length - 1 });
  }
  if (!consensus) {
    const step = run?.steps?.[run?.index];
    if (step && DECISION_STATES.includes(run?.state)) {
      const nodeId = nodeIdForKey(graph, `step-${run.index}`, visibleId);
      return make('paused', nodeId, tk('flow.pill.paused'), { nodeId, state: step.state ?? run.state, more: 0 });
    }
  }
  const c = run?.consensus;
  if (consensus && c.stage === 'clarifying' && run.state === 'waiting' && c.clarify?.awaiting === 'user') {
    return make('clarify-user', nodeIdForKey(graph, 'clarify', visibleId), tk('flow.pill.clarifyUser'));
  }
  if (ENDED_FAILURE_STATES.includes(run?.state)) {
    return make('state-only', 'outcome', tk('decide.runPaused'), { state: run.state, message: run?.consensus?.errorMessage ?? '' });
  }
  const variant = graph.index.get('outcome')?.variant;
  if (variant === 'unsettled') return make('unsettled', 'outcome', tk('flow.pill.unsettled'));
  if (variant === 'budget') return make('budget', 'outcome', tk('flow.pill.budget'));
  return make('none', null, '');
}

// ---- Model labels ----------------------------------------------------------------------------------

/**
 * Friendly name for a model id from a provider's catalog (`[{ id, label }]`, as in capabilities): exact id, then a
 * case-insensitive match, then the longest catalog id that the id extends (a served id such as "<id>-20261001").
 * Falls back to the raw id; empty ids give ''.
 */
export function friendlyModel(id, models) {
  const raw = typeof id === 'string' ? id.trim() : '';
  if (!raw) return '';
  const list = Array.isArray(models) ? models.filter(entry => entry && typeof entry.id === 'string') : [];
  const lower = raw.toLowerCase();
  const exact = list.find(entry => entry.id === raw) ?? list.find(entry => entry.id.toLowerCase() === lower);
  let hit = exact;
  if (!hit) {
    for (const entry of list) {
      const entryId = entry.id.toLowerCase();
      if (entryId.length >= 3 && lower.startsWith(`${entryId}-`) && (!hit || entryId.length > hit.id.length)) hit = entry;
    }
  }
  return hit?.label || hit?.id || raw;
}

/**
 * The model a node shows: the chosen model, else the model the provider reported serving (telemetry, then the live
 * stream), else the provider's CLI default. `label` is '' only for the default case (the view prints "CLI default").
 * Returns { id, label, source: 'chosen' | 'served' | 'default' }.
 */
export function modelDisplay({ chosen, served, live, models } = {}) {
  const pick = [['chosen', chosen], ['served', served], ['served', live]].find(([, value]) => typeof value === 'string' && value.trim());
  if (!pick) return { id: '', label: '', source: 'default' };
  return { id: pick[1].trim(), label: friendlyModel(pick[1], models), source: pick[0] };
}

// ---- Announcements ---------------------------------------------------------------------------------

const ANNOUNCE_KINDS = new Set(['plan', 'review', 'revision', 'clarify', 'step']);

/**
 * Transitions worth telling a screen-reader user, from two graphs of the same run: { kind, nodeId, params }.
 * kinds: completed, needsYou, failed, round, outcome, runFailed. Stream text is never involved. `prev` null gives [].
 */
export function diffAnnouncements(prev, next) {
  if (!prev || !next || prev.runId !== next.runId) return [];
  const out = [];
  const before = new Map(prev.nodes.map(node => [node.id, node]));
  for (const node of next.nodes) {
    const old = before.get(node.id);
    if (node.kind === 'outcome') {
      if (old && old.variant !== node.variant && node.variant !== 'pending') {
        out.push({ kind: node.variant === 'run-failed' ? 'runFailed' : 'outcome', nodeId: node.id, params: { variant: node.variant } });
      }
      continue;
    }
    if (!ANNOUNCE_KINDS.has(node.kind)) continue;
    if (node.needsDecision && !old?.needsDecision) out.push({ kind: 'needsYou', nodeId: node.id, params: {} });
    else if (node.state === 'failed' && old?.state !== 'failed') out.push({ kind: 'failed', nodeId: node.id, params: {} });
    else if (node.state === 'completed' && old && old.state !== 'completed') out.push({ kind: 'completed', nodeId: node.id, params: {} });
  }
  const knownRounds = new Set(prev.groups.map(group => group.round));
  for (const group of next.groups) if (!knownRounds.has(group.round)) out.push({ kind: 'round', nodeId: group.nodeIds[0] ?? null, params: { round: group.round } });
  return out;
}

/** Ordered node ids that wait for the user: pending approvals, then a failed run, then paused items. */
export function decisionNodeIds(graph, run, visibleId) {
  const ids = [];
  const add = id => { if (id && !ids.includes(id)) ids.push(id); };
  const unresolved = [];
  const resolve = key => {
    const id = nodeIdForKey(graph, key, visibleId);
    if (!id) unresolved.push(key);
    return id;
  };
  for (const approval of run?.pendingApprovals ?? []) add(resolve(approval.itemKey));
  if (graph.index.get('outcome')?.variant === 'run-failed' && run?.mode === 'consensus') add('outcome');
  if (run?.mode === 'consensus') {
    for (const key of pausedKeys(run)) add(resolve(key));
    const c = run.consensus;
    if (c?.stage === 'clarifying' && c.clarify?.awaiting === 'user') add(resolve('clarify'));
  } else {
    const step = run?.steps?.[run.index];
    if (step && DECISION_STATES.includes(run.state)) add(resolve(`step-${run.index}`));
  }
  graph.unresolved = unresolved;
  return ids;
}

export function focusTarget(graph, run) {
  const sigOf = (kind, ids) => `${kind}:${[...ids].sort().join(',')}`;
  const decisions = decisionNodeIds(graph, run);
  if (decisions.length) return { kind: 'decision', nodeIds: decisions, sig: sigOf('decision', decisions) };
  const running = graph.nodes.filter(node => node.state === 'running').map(node => node.id);
  if (running.length) return { kind: 'running', nodeIds: running, sig: sigOf('running', running) };
  if (run?.state === 'queued' && graph.index.has('ghost-next')) return { kind: 'ghost', nodeIds: ['ghost-next'], sig: sigOf('ghost', ['ghost-next']) };
  return { kind: 'outcome', nodeIds: ['outcome'], sig: sigOf('outcome', ['outcome']) };
}

export function buildFlowGraph(run) {
  const source = run ?? {};
  const built = source.mode === 'consensus' && source.consensus ? buildConsensus(source) : buildClassic(source);
  const graph = {
    runId: source.id ?? null,
    mode: source.mode ?? 'workflow',
    nodes: built.nodes,
    edges: built.edges,
    groups: built.groups,
    index: new Map(built.nodes.map(node => [node.id, node])),
    unresolved: [],
    focus: null,
    topologySig: '',
  };
  const decisions = decisionNodeIds(graph, source);
  for (const node of graph.nodes) node.needsDecision = decisions.includes(node.id);
  for (const group of graph.groups) {
    const members = group.nodeIds.map(id => graph.index.get(id));
    group.hasLive = members.some(node => node.state === 'running');
    group.hasDecision = members.some(node => node.needsDecision);
    group.done = members.every(node => node.state === 'completed' || node.state === 'skipped');
  }
  for (const edge of graph.edges) edge.state = edgeState(edge, graph.index);
  graph.focus = focusTarget(graph, source);
  graph.topologySig = `${graph.nodes.map(node => node.id).join(',')}|${graph.edges.map(edge => edge.id).join(',')}`;
  return graph;
}

// ---- Signatures -----------------------------------------------------------------------------------

/** Walks `node.ref.path` through the run; returns the raw item (or undefined). */
export function itemOf(run, node) {
  let value = run;
  for (const part of node?.ref?.path ?? []) {
    value = value?.[part];
    if (value === undefined) return undefined;
  }
  return value;
}

/** What the canvas node displays; stream payloads are never part of it. */
export function cardSig(node, lang) {
  return [
    node.id, node.kind, node.state, node.tone, node.variant ?? '',
    node.badge ? `${node.badge.key}${JSON.stringify(node.badge.params ?? null)}` : '',
    node.needsDecision ? 1 : 0, node.provider ?? '', node.model ?? '', node.telemetry?.model ?? '', node.telemetry?.durationMs ?? '',
    node.titleKey, JSON.stringify(node.titleParams ?? null), lang ?? '',
  ].join('|');
}

/** Cheap stable text fingerprint (length:hash), used for signatures and draft bases. */
export function hashText(text) {
  let h = 0x811c9dc5;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${s.length}:${h.toString(36)}`;
}

/** `view` is a node id, 'overview', 'doc:plan:<version>', 'doc:brief', 'doc:report' or 'doc:diff'. Never includes run.live. */
/** `ctx.totalRoundsCeiling` (optional) is the settings ceiling that enables or disables "+1 round". */
export function detailsSig(graph, run, view, lang, ctx = {}) {
  const c = run?.consensus;
  const lng = lang ?? '';
  const approvalsFor = id => (run?.pendingApprovals ?? [])
    .filter(entry => nodeIdForKey(graph, entry.itemKey) === id)
    .map(entry => `${entry.id}:${entry.tool}:${entry.target ?? ''}:${entry.class ?? ''}`).join(';');
  const join = parts => parts.join('|');
  const constant = join(['-', lng]);

  const node = graph?.index?.get(view);
  if (!node) {
    if (view === 'overview') {
      const common = join([run?.id, run?.state, run?.mode, c?.stage, c?.outcome, c?.currentRound, run?.callsUsed, run?.maxModelCalls, run?.retryOf, run?.toolRestrictions, c?.plans?.length, Boolean(c?.brief), Boolean(c?.report), lng]);
      return { header: common, body: common, actions: constant };
    }
    if (view?.startsWith('doc:plan:')) {
      const version = Number(view.slice('doc:plan:'.length));
      const plan = c?.plans?.find(p => p.version === version) ?? c?.plans?.at(-1);
      const body = join([view, plan?.version, plan?.hash, c?.plans?.length, c?.settledPlan?.version, lng]);
      return { header: body, body, actions: constant };
    }
    if (view === 'doc:brief') return { header: constant, body: join([c?.brief?.hash, lng]), actions: constant };
    if (view === 'doc:report') return { header: constant, body: join([hashText(c?.report), lng]), actions: constant };
    if (view === 'doc:diff') {
      const docs = c ? (c.plans ?? []).map(p => p.hash) : [run?.source?.hash, ...(run?.steps ?? []).map(s => s.artifact?.hash)];
      return { header: constant, body: join([docs.join(','), c?.settledPlan?.version, lng]), actions: constant };
    }
    return { header: constant, body: constant, actions: constant };
  }

  const item = itemOf(run, node);
  const state = join([run?.id, run?.state, run?.index, c?.stage, c?.currentRound]);
  if (node.kind === 'task') {
    return {
      header: join([run?.id, run?.mode, run?.toolRestrictions, lng]),
      body: join([run?.id, hashText(run?.prompt), hashText(run?.context), JSON.stringify(run?.projects ?? run?.project ?? null), JSON.stringify(run?.limits ?? null), JSON.stringify(run?.overrides ?? null), run?.maxModelCalls, run?.retryOf, c?.maxRounds, lng]),
      actions: constant,
    };
  }
  if (node.kind === 'brief') {
    return { header: join([run?.id, lng]), body: join([run?.id, c?.brief?.hash, lng]), actions: constant };
  }
  if (node.kind === 'source') {
    const text = node.id === 'input' ? item?.hash : (run?.source?.hash ?? run?.source?.snapshotText?.length);
    return { header: join([run?.id, node.id, lng]), body: join([run?.id, node.id, text, lng]), actions: constant };
  }
  if (node.kind === 'outcome') {
    const budgetLimits = join([run?.maxModelCalls, run?.callsUsed, c?.budgetPause?.needed]);
    const unresolved = c ? safeUnresolvedTotal(run) : 0;
    return {
      header: join([run?.id, run?.state, c?.stage, c?.outcome, node.variant, lng]),
      body: join([run?.id, run?.state, c?.stage, c?.outcome, c?.errorMessage, c?.plans?.length, c?.settledPlan?.hash, hashText(c?.report), unresolved, safeUnresolvedSig(run), JSON.stringify(c?.budgetPause ?? null), lng]),
      actions: join([run?.id, run?.state, c?.stage, c?.outcome, JSON.stringify(c?.budgetPause ?? null), c?.errorMessage, needsRunRetry(run), c?.plans?.length, budgetLimits, c?.maxRounds, c?.rounds?.length, ctx.totalRoundsCeiling ?? '', unresolved, lng]),
    };
  }
  if (node.kind === 'clarify') {
    const cl = item ?? {};
    return {
      header: join([run?.id, cl.state, cl.awaiting, cl.agentTurns, cl.maxTurns, cl.skipped, cl.ready, cl.message, cl.provider, cl.model, JSON.stringify(cl.telemetry ?? null), lng]),
      body: join([run?.id, cl.state, cl.awaiting, cl.transcript?.length, cl.ready, cl.limitReached, cl.skipped, c?.brief?.hash, lng]),
      actions: join([state, run?.state, cl.state, cl.awaiting, cl.lock, cl.message, cl.ready, cl.limitReached, cl.skipped, hashText(cl.briefDraft), Boolean(cl.candidate), JSON.stringify(cl.denials ?? null), JSON.stringify(cl.allowed ?? null), JSON.stringify(cl.approvals ?? null), approvalsFor(node.id), cl.transcript?.length, lng]),
    };
  }
  // Items: draft, review, revision, classic step.
  const it = item ?? {};
  const classicLock = node.kind === 'step' ? run?.steps?.[run.index]?.lock : '';
  return {
    header: join([run?.id, node.id, it.state, it.provider, it.model, it.effort, it.settled, it.blockingCount, it.message, JSON.stringify(it.telemetry ?? null), lng]),
    body: join([run?.id, node.id, it.state, it.artifact?.hash, Boolean(it.candidate), hashText(it.candidate), it.summary, hashText(it.resolutionNotes), c?.plans?.length, it.lock, lng]),
    actions: join([
      state, it.state, it.lock, it.message, it.artifact?.hash, Boolean(it.candidate),
      JSON.stringify(it.denials ?? null), JSON.stringify(it.allowed ?? null), JSON.stringify(it.approvals ?? null),
      approvalsFor(node.id), classicLock, it.owned, lng,
    ]),
  };
}

/** Sorted per-reviewer fingerprints of the unresolved points, so changed content re-renders even when the count stays. */
function safeUnresolvedSig(run) {
  try {
    return collectUnresolved(run).reviewers.map(r => `${r.slotId}:${r.items.map(item => hashText(item.text)).join('+')}`).sort().join(';');
  } catch {
    return '';
  }
}

function safeUnresolvedTotal(run) {
  try {
    return collectUnresolved(run).total;
  } catch {
    return 0;
  }
}

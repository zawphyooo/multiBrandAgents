// Pure graph model for the Flow view: derives nodes, edges, groups, focus and signatures from a run's JSON.
// No DOM access, no globals. Strings are never translated here: nodes carry i18n keys (titleKey / badge.key).
import { tk } from './i18n.js';
import { collectUnresolved } from './unresolved.js';
import { gateBadge, implementDecisionIds } from './impl-model.js';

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
  'awaiting-approval': tk('flow.outcome.awaitingApproval'),
  kept: tk('flow.outcome.kept'),
  merged: tk('flow.outcome.merged'),
  applied: tk('flow.outcome.applied'),
  discarded: tk('flow.outcome.discarded'),
};
const roleTitleKeys = { Plan: tk('role.plan'), Review: tk('role.review'), Revise: tk('role.revise') };

/** One of pending, queued, running, waiting, held, failed, cancelled, interrupted, completed, skipped. */
export function normalizeState(item) {
  const state = item?.state;
  if (typeof state === 'string' && KNOWN_STATES.has(state)) return state;
  if (state === 'settled' || state === 'needs-revision' || state === 'passed' || state === 'done' || state === 'reviewed') return 'completed';
  if (state === 'pending-user' || state === 'awaiting-changes') return 'waiting';
  if (state === 'retry') return 'queued';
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
  if (run?.mode === 'implement') return ['failed', 'cancelled', 'interrupted'].includes(run.state);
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

// ---- telemetry (client side of src/usage.js; a parity test keeps totalInput aligned with normalizeUsage) ----------

/** Single place for the soft warning thresholds. They never block anything. */
export const FLOW_WARN = {
  promptBytes: 160 * 1024,
  peakTokens: 150_000,
  planGrowth: 0.10,
};

const BUILTIN_CLI = new Set(['claude', 'codex', 'agy']);
const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * Total input (including cache reads) and the cache reads, both number|null, applying the legacy rules:
 * records without `v: 2` dropped zero cache reads (read as 0 for the built-in CLIs, unknown otherwise) and legacy agy
 * input excluded cache reads.
 */
export function totalInput(provider, telemetry) {
  const usage = telemetry?.usage && typeof telemetry.usage === 'object' ? telemetry.usage : {};
  const legacy = telemetry?.v !== 2;
  let input = num(usage.inputTokens);
  let cached = num(usage.cacheReadTokens);
  if (legacy) {
    if (cached === null && BUILTIN_CLI.has(provider) && telemetry?.usage) cached = 0;
    if (provider === 'agy' && input !== null && cached !== null) input += cached;
  }
  if (input !== null && cached !== null) cached = Math.min(cached, input);
  return { input, cached };
}

const utf8Length = text => (typeof text === 'string' ? new TextEncoder().encode(text).length : 0);

/** Ledger records of a run grouped by their stream key (the same key a Flow node uses as its id). */
export function callsByKey(run) {
  const map = new Map();
  for (const record of Array.isArray(run?.calls) ? run.calls : []) {
    if (!record || typeof record.key !== 'string') continue;
    if (!map.has(record.key)) map.set(record.key, []);
    map.get(record.key).push(record);
  }
  return map;
}

/** Latest plan size against the target, and the growth of a plan over the previous one, for the warnings. */
export function planSizes(run) {
  return (run?.consensus?.plans ?? []).map(plan => ({ version: plan.version, bytes: utf8Length(plan.text) }));
}

export function planWarnings(run) {
  const sizes = planSizes(run);
  const targetBytes = (run?.limits?.planTargetKiB ?? 48) * 1024;
  const warn = [];
  const latest = sizes.at(-1);
  if (latest && latest.bytes > targetBytes) warn.push({ code: 'planOver', bytes: latest.bytes, target: targetBytes, version: latest.version });
  for (let i = 1; i < sizes.length; i += 1) {
    const prev = sizes[i - 1].bytes;
    if (prev > 0 && (sizes[i].bytes - prev) / prev > FLOW_WARN.planGrowth) {
      warn.push({ code: 'planGrew', version: sizes[i].version, pct: Math.round(((sizes[i].bytes - prev) / prev) * 100) });
    }
  }
  return warn;
}

/**
 * What a node card and panel show about one item: the item's telemetry plus its ledger attempts.
 * Returns null when the item has no telemetry and is not running.
 */
export function compactTelemetry(item, attempts = [], { planVersion = null, planWarn = [] } = {}) {
  const telemetry = item?.telemetry;
  const running = item?.state === 'running';
  if (!telemetry && !running) return null;
  const latest = attempts.at(-1);
  const { input, cached } = totalInput(item?.provider, telemetry);
  const usage = telemetry?.usage;
  const output = num(usage?.outputTokens);
  const peak = num(telemetry?.peakContextTokens) ?? num(latest?.peakContextTokens);
  const promptBytes = num(latest?.promptBytes);
  const cost = num(usage?.estimatedCostUsd);
  const warn = [];
  if (promptBytes !== null && promptBytes > FLOW_WARN.promptBytes) warn.push({ code: 'prompt', bytes: promptBytes });
  if (peak !== null && peak > FLOW_WARN.peakTokens) warn.push({ code: 'peak', tokens: peak });
  if (planVersion !== null) {
    for (const entry of planWarn) if (entry.version === planVersion) warn.push(entry);
  }
  return {
    model: typeof telemetry?.model === 'string' && telemetry.model ? telemetry.model : null,
    durationMs: num(telemetry?.durationMs),
    tokens: usage && (input !== null || output !== null) ? { in: input ?? 0, out: output ?? 0 } : null,
    input,
    cached,
    uncached: input !== null && cached !== null ? Math.max(0, input - cached) : null,
    output,
    thinking: num(usage?.thinkingTokens),
    cacheWrite: num(telemetry?.cacheWriteTokens),
    cost,
    cachedPct: input !== null && input > 0 && cached !== null ? Math.round((cached / input) * 100) : null,
    toolCalls: num(telemetry?.toolCalls) ?? num(latest?.toolCalls),
    peak,
    promptBytes,
    attempts: attempts.length,
    warn,
  };
}

function makeNode(fields) {
  return {
    id: '', kind: 'task', column: 0, lane: 0, group: null,
    titleKey: '', titleParams: null,
    provider: null, model: null, effort: null,
    state: 'pending', tone: 'muted', variant: null, badge: null,
    needsDecision: false, itemKey: null, streamKey: null, meta: null,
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
    telemetry: null, // filled with the ledger attempts by buildFlowGraph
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

const modeMetaKeys = {
  consensus: tk('flow.meta.mode.consensus'), workflow: tk('flow.meta.mode.workflow'), review: tk('flow.meta.mode.review'), 'review-revise': tk('flow.meta.mode.reviewRevise'),
};

/** Card metadata for the task node: workflow mode and source type, then the configured folder count. Unknown legacy values are omitted. */
function taskMeta(run) {
  const mode = run.mode === 'consensus' ? 'consensus' : (run.mode ?? 'workflow');
  const existing = run.mode === 'consensus' ? !run.consensus?.initialDraft : mode !== 'workflow';
  const source = existing ? (run.source?.file ? 'linked' : 'pasted') : 'task';
  const folders = run.projects?.length ?? (run.project ? 1 : 0);
  return {
    a: [modeMetaKeys[mode] && { key: modeMetaKeys[mode] }, { key: tk(`flow.meta.source.${source}`) }].filter(Boolean),
    b: folders ? [{ key: tk('flow.meta.folders'), params: { count: folders }, plural: true }] : [],
  };
}

/** Card metadata for the outcome node: rounds (consensus) or steps, then calls used or an available artifact. */
function outcomeMeta(run, hasArtifact) {
  const c = run.consensus;
  const count = run.mode === 'consensus' ? (c?.rounds?.length ?? 0) : (run.steps?.length ?? 0);
  const a = count ? [{ key: tk(run.mode === 'consensus' ? 'flow.meta.rounds' : 'flow.meta.steps'), params: { count }, plural: true }] : [];
  const b = [];
  if (typeof run.callsUsed === 'number' && run.callsUsed > 0) b.push({ key: tk('flow.meta.calls'), params: { count: run.callsUsed }, plural: true });
  if (hasArtifact) b.push({ key: tk('flow.meta.artifact') });
  return { a, b };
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
    state: 'completed', tone: 'ok', meta: taskMeta(run),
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
              ? { key: tk('flow.badge.settled'), shortKey: tk('flow.badge.settledShort'), params: null, verdict: 'settled' }
              : { key: tk('flow.badge.needsRevision'), shortKey: tk('flow.badge.needsRevisionShort'), params: { count: review.blockingCount ?? '?' }, verdict: 'needs-revision' })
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
    ref: { path: [] }, meta: outcomeMeta(run, Boolean(c.settledPlan || plans.length)),
  }));

  // Frontier rule (§4.3.1).
  const target = ghost ? 'ghost-next' : 'outcome';
  connect(edges, prev, [target]);
  if (ghost) addEdge(edges, 'ghost-next', 'outcome');
  const blocked = c.budgetPause && run.state === 'budget-reached';
  if (blocked) for (const edge of edges) if (edge.to === target && prev.includes(edge.from)) edge.blocked = true;
  return { nodes, edges, groups };
}

const passTitleKeys = {
  implement: tk('flow.node.implement'), 'fix-checks': tk('flow.node.fixChecks'), 'fix-review': tk('flow.node.fixReview'),
  'fix-user': tk('flow.node.fixUser'), 'resolve-conflicts': tk('flow.node.resolveConflicts'), integrate: tk('flow.node.integrate'),
};

/**
 * Implement runs (plan §16.2): task → plan → workspace → [Round N: implement / test (one column) → reviewer lanes] → outcome.
 * Gate-fix passes and extra batches do not add nodes; the implement node counts fixes, the test node counts runs.
 */
function buildImplement(run) {
  const impl = run.implement;
  const nodes = [];
  const edges = [];
  const groups = [];
  let column = 0;
  nodes.push(makeNode({ id: 'task', kind: 'task', column: column++, titleKey: tk('flow.node.task'), state: 'completed', tone: 'ok', ref: { path: [] }, meta: { a: [{ key: tk('flow.meta.mode.implement') }], b: [] } }));
  nodes.push(makeNode({ id: 'plan', kind: 'plan', column: column++, titleKey: tk('flow.node.implPlan'), titleParams: { version: impl.plan?.version ?? '' }, state: 'completed', tone: 'ok', ref: { path: ['implement', 'plan'] } }));
  addEdge(edges, 'task', 'plan');
  const prepState = run.state === 'held' && ['baseline-failing'].includes(impl.hold?.kind) || (impl.hold?.kind === 'setup-failed' && impl.hold?.detail?.stage === 'base')
    ? 'held'
    : impl.prepare?.state === 'done' ? 'completed' : (impl.stage === 'preparing' && run.state === 'running') ? 'running'
      : impl.stage === 'preparing' && ['failed', 'cancelled', 'interrupted'].includes(run.state) ? run.state : impl.repo ? 'completed' : 'pending';
  nodes.push(makeNode({
    id: 'prepare', kind: 'prepare', column: column++, titleKey: tk('flow.node.prepare'), state: prepState, tone: toneFor(prepState),
    badge: impl.repo?.branch ? { key: tk('flow.badge.branch'), params: { branch: impl.repo.branch } } : stateBadge(prepState),
    ref: { path: ['implement', 'prepare'] },
  }));
  addEdge(edges, 'plan', 'prepare');
  let prev = ['prepare'];
  (impl.rounds ?? []).forEach((round, ri) => {
    const groupId = `round-${round.round}`;
    const implId = `round-${round.round}-impl`;
    const gateId = `round-${round.round}-gate`;
    const pass = round.passes?.at(-1);
    const passState = normalizeState(pass);
    const fixes = (round.passes ?? []).filter(p => p.kind === 'fix-checks').length;
    const passKind = round.passes?.[0]?.kind ?? 'implement';
    nodes.push(makeNode({
      id: implId, kind: 'implement', column, lane: 0, group: groupId,
      titleKey: passTitleKeys[passKind] ?? passTitleKeys.implement, titleParams: { round: round.round },
      ...itemFields(pass ?? {}), provider: pass?.manual ? 'manual' : pass?.provider ?? null,
      state: passState, tone: toneFor(passState),
      badge: fixes ? { key: tk('flow.badge.fixes'), params: { count: fixes, max: impl.config?.maxGateFixes ?? 0 } } : stateBadge(passState),
      itemKey: implId, streamKey: pass?.id ?? null, ref: { path: ['implement', 'rounds', ri, 'passes', Math.max(0, (round.passes?.length ?? 1) - 1)] },
    }));
    const gates = round.gates ?? [];
    const gate = gates.at(-1);
    const gateState = gate ? (gate.state === 'skipped' ? 'skipped' : normalizeState(gate)) : 'pending';
    const badge = gateBadge(gate);
    nodes.push(makeNode({
      id: gateId, kind: 'test', column, lane: 1, group: groupId,
      titleKey: tk('flow.node.test'), titleParams: { runs: gates.length },
      state: gateState, tone: toneFor(gateState, { settled: gate?.state === 'passed' ? true : undefined }),
      badge: badge ? { ...badge } : stateBadge(gateState),
      itemKey: gateId, ref: { path: ['implement', 'rounds', ri, 'gates', Math.max(0, gates.length - 1)] },
    }));
    connect(edges, prev, [implId]);
    addEdge(edges, implId, gateId);
    column += 1;
    const batch = round.batches?.at(-1);
    const reviewIds = [];
    (batch?.reviews ?? []).forEach((review, index) => {
      const id = `round-${round.round}-${review.slotId}`;
      const state = normalizeState(review);
      const done = state === 'completed';
      nodes.push(makeNode({
        id, kind: 'review', column, lane: index, group: groupId,
        titleKey: tk('flow.node.review'), titleParams: { label: review.label ?? review.provider ?? '' },
        ...itemFields(review),
        state, tone: toneFor(state, { settled: done ? review.settled === true : undefined }),
        badge: done
          ? (review.settled === true
              ? { key: tk('flow.badge.settled'), shortKey: tk('flow.badge.settledShort'), params: null, verdict: 'settled' }
              : { key: tk('flow.badge.needsRevision'), shortKey: tk('flow.badge.needsRevisionShort'), params: { count: review.blockingCount ?? '?' }, verdict: 'needs-revision' })
          : (round.batches.length > 1 ? { key: tk('flow.badge.reReview'), params: null } : stateBadge(state)),
        itemKey: id, streamKey: batch ? `${batch.id}-${review.slotId}` : null, ref: { path: ['implement', 'rounds', ri, 'batches', round.batches.length - 1, 'reviews', index] },
      }));
      reviewIds.push(id);
    });
    if (reviewIds.length) {
      connect(edges, [gateId], reviewIds);
      column += 1;
    }
    groups.push({
      id: groupId, round: round.round, labelKey: tk('flow.group.implRound'), params: { round: round.round, kind: round.kind ?? 'normal' },
      nodeIds: [implId, gateId, ...reviewIds], state: round.state ?? 'pending', hasLive: false, hasDecision: false,
    });
    prev = reviewIds.length ? reviewIds : [gateId];
  });
  let variant = 'pending';
  if (needsRunRetry(run)) variant = 'run-failed';
  else if (['kept', 'merged', 'applied'].includes(impl.outcome)) variant = impl.outcome;
  else if (impl.outcome === 'discarded') variant = 'discarded';
  else if (run.state === 'awaiting-approval') variant = 'awaiting-approval';
  else if (run.state === 'unsettled') variant = 'unsettled';
  else if (run.state === 'budget-reached') variant = 'budget';
  const outcomeState = variant === 'pending' ? 'pending' : variant === 'run-failed' ? 'failed' : variant === 'awaiting-approval' ? 'waiting' : 'completed';
  nodes.push(makeNode({
    id: 'outcome', kind: 'outcome', column: column++, titleKey: outcomeTitleKeys[variant], variant, state: outcomeState,
    tone: ['kept', 'merged', 'applied', 'awaiting-approval'].includes(variant) ? 'ok' : variant === 'unsettled' || variant === 'budget' ? 'amber' : variant === 'run-failed' ? 'warn' : 'muted',
    ref: { path: [] }, meta: { a: (impl.rounds?.length ? [{ key: tk('flow.meta.rounds'), params: { count: impl.rounds.length }, plural: true }] : []), b: run.callsUsed ? [{ key: tk('flow.meta.calls'), params: { count: run.callsUsed }, plural: true }] : [] },
  }));
  connect(edges, prev, ['outcome']);
  if (impl.budgetPause && run.state === 'budget-reached') for (const edge of edges) if (edge.to === 'outcome') edge.blocked = true;
  return { nodes, edges, groups };
}

function buildClassic(run) {
  const nodes = [];
  const edges = [];
  const steps = run.steps ?? [];
  let column = 0;
  nodes.push(makeNode({
    id: 'task', kind: 'task', column: column++, titleKey: tk('flow.node.task'), state: 'completed', tone: 'ok', meta: taskMeta(run),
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
    meta: outcomeMeta(run, steps.some(step => step.artifact?.text)),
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
  if (run?.mode === 'implement') items = implementDecisionIds(run).filter(id => id !== 'outcome' || run.state === 'awaiting-approval').length;
  else if (run?.mode === 'consensus' && run.consensus) items = pausedKeys(run).length;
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
    return make('run-failed', 'outcome', tk('decide.runPaused'), { state: run.state, message: run.consensus?.errorMessage ?? run.implement?.errorMessage ?? '' });
  }
  if (run?.mode === 'implement') {
    const ids = implementDecisionIds(run);
    if (run.state === 'unsettled') return make('unsettled', 'outcome', tk('flow.pill.unsettled'));
    if (run.state === 'budget-reached') return make('budget', 'outcome', tk('flow.pill.budget'));
    if (ids.length) {
      const nodeId = visibleId ? (visibleId(ids[0]) ?? ids[0]) : ids[0];
      return make('paused', nodeId, tk('flow.pill.paused'), { nodeId, state: run.state, more: ids.length - 1 });
    }
    return make('none', null, '');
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

const ANNOUNCE_KINDS = new Set(['plan', 'review', 'revision', 'clarify', 'step', 'implement', 'test']);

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
  if (run?.mode === 'implement') {
    for (const id of implementDecisionIds(run)) if (id !== 'outcome' || run.state === 'awaiting-approval') add(resolve(id));
  } else if (run?.mode === 'consensus') {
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
  const built = source.mode === 'implement' && source.implement ? buildImplement(source)
    : source.mode === 'consensus' && source.consensus ? buildConsensus(source) : buildClassic(source);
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
  const attempts = callsByKey(source);
  const planWarn = source.mode === 'consensus' ? planWarnings(source) : [];
  for (const node of graph.nodes) {
    if (!node.itemKey) continue;
    const owned = node.kind === 'draft' || node.kind === 'revision' || node.kind === 'plan';
    const attemptList = (node.streamKey ? attempts.get(node.streamKey) : null) ?? attempts.get(node.itemKey) ?? [];
    node.telemetry = compactTelemetry(itemOf(source, node), attemptList, { planVersion: owned ? node.planVersion : null, planWarn });
  }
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
    JSON.stringify(node.meta ?? null),
    node.needsDecision ? 1 : 0, node.provider ?? '', node.model ?? '', node.telemetry?.model ?? '', node.telemetry?.durationMs ?? '',
    node.telemetry ? [node.telemetry.input, node.telemetry.cachedPct, node.telemetry.cost, node.telemetry.toolCalls, node.telemetry.peak, node.telemetry.promptBytes, node.telemetry.warn.map(w => w.code).join('+')].join(',') : '',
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
  if (run?.mode === 'implement' && run.implement) {
    const sig = implementSig(run, view, lang);
    return { header: sig, summary: sig, body: sig, actions: sig, telemetry: sig };
  }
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
      const plans = (c?.plans ?? []).map(p => `${p.hash}:${p.text?.length ?? 0}`).join(',');
      return { header: common, summary: constant, body: common, actions: constant, telemetry: join([JSON.stringify(run?.usageSummary ?? null), plans, run?.limits?.planTargetKiB ?? '', run?.callsTruncated ?? '', lng]) };
    }
    if (view?.startsWith('doc:plan:')) {
      const version = Number(view.slice('doc:plan:'.length));
      const plan = c?.plans?.find(p => p.version === version) ?? c?.plans?.at(-1);
      const body = join([view, plan?.version, plan?.hash, c?.plans?.length, c?.settledPlan?.version, lng]);
      return { header: body, summary: constant, body, actions: constant, telemetry: constant };
    }
    if (view === 'doc:brief') return { header: constant, summary: constant, body: join([c?.brief?.hash, lng]), actions: constant, telemetry: constant };
    if (view === 'doc:report') return { header: constant, summary: constant, body: join([hashText(c?.report), lng]), actions: constant, telemetry: constant };
    if (view === 'doc:diff') {
      const docs = c ? (c.plans ?? []).map(p => p.hash) : [run?.source?.hash, ...(run?.steps ?? []).map(s => s.artifact?.hash)];
      return { header: constant, summary: constant, body: join([docs.join(','), c?.settledPlan?.version, lng]), actions: constant, telemetry: constant };
    }
    return { header: constant, summary: constant, body: constant, actions: constant, telemetry: constant };
  }

  const item = itemOf(run, node);
  const state = join([run?.id, run?.state, run?.index, c?.stage, c?.currentRound]);
  if (node.kind === 'task') {
    return {
      header: join([run?.id, run?.mode, run?.toolRestrictions, lng]),
      body: join([run?.id, hashText(run?.prompt), hashText(run?.context), JSON.stringify(run?.projects ?? run?.project ?? null), JSON.stringify(run?.limits ?? null), JSON.stringify(run?.overrides ?? null), run?.maxModelCalls, run?.retryOf, c?.maxRounds, lng]),
      summary: constant,
      actions: constant,
      telemetry: constant,
    };
  }
  if (node.kind === 'brief') {
    return { header: join([run?.id, lng]), summary: constant, body: join([run?.id, c?.brief?.hash, lng]), actions: constant, telemetry: constant };
  }
  if (node.kind === 'source') {
    const text = node.id === 'input' ? item?.hash : (run?.source?.hash ?? run?.source?.snapshotText?.length);
    return { header: join([run?.id, node.id, lng]), summary: constant, body: join([run?.id, node.id, text, lng]), actions: constant, telemetry: constant };
  }
  if (node.kind === 'outcome') {
    const budgetLimits = join([run?.maxModelCalls, run?.callsUsed, c?.budgetPause?.needed]);
    const unresolved = c ? safeUnresolvedTotal(run) : 0;
    return {
      header: join([run?.id, run?.state, c?.stage, c?.outcome, node.variant, lng]),
      summary: constant,
      telemetry: constant,
      body: join([run?.id, run?.state, c?.stage, c?.outcome, c?.errorMessage, c?.plans?.length, c?.settledPlan?.hash, hashText(c?.report), unresolved, safeUnresolvedSig(run), JSON.stringify(c?.budgetPause ?? null), ctx.outcomeExtra ?? '', lng]),
      actions: join([run?.id, run?.state, c?.stage, c?.outcome, JSON.stringify(c?.budgetPause ?? null), c?.errorMessage, needsRunRetry(run), c?.plans?.length, budgetLimits, c?.maxRounds, c?.rounds?.length, ctx.totalRoundsCeiling ?? '', unresolved, lng]),
    };
  }
  if (node.kind === 'clarify') {
    const cl = item ?? {};
    return {
      header: join([run?.id, cl.state, cl.awaiting, cl.skipped, cl.ready, cl.provider, cl.model, lng]),
      summary: join([run?.id, cl.agentTurns, cl.maxTurns, cl.message, lng]),
      telemetry: join([JSON.stringify(cl.telemetry ?? null), lng]),
      body: join([run?.id, cl.state, cl.awaiting, cl.transcript?.length, cl.ready, cl.limitReached, cl.skipped, c?.brief?.hash, lng]),
      actions: join([state, run?.state, cl.state, cl.awaiting, cl.lock, cl.message, cl.ready, cl.limitReached, cl.skipped, hashText(cl.briefDraft), Boolean(cl.candidate), JSON.stringify(cl.denials ?? null), JSON.stringify(cl.allowed ?? null), JSON.stringify(cl.approvals ?? null), approvalsFor(node.id), cl.transcript?.length, lng]),
    };
  }
  // Items: draft, review, revision, classic step.
  const it = item ?? {};
  const classicLock = node.kind === 'step' ? run?.steps?.[run.index]?.lock : '';
  return {
    header: join([run?.id, node.id, it.state, it.provider, it.model, it.effort, it.settled, it.blockingCount, lng]),
    summary: join([run?.id, node.id, it.message, hashText(it.summary), lng]),
    telemetry: join([JSON.stringify(it.telemetry ?? null), JSON.stringify(callsByKey(run).get(node.itemKey) ?? null), c?.plans?.length, run?.limits?.planTargetKiB ?? '', lng]),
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

/**
 * One signature for every panel section of an implement run: gate results, setup state, batches, holds, blob hashes,
 * journal and delivery. Stream ticks (run.live) and process heartbeats are not part of it.
 */
export function implementSig(run, view, lang) {
  const impl = run.implement ?? {};
  const rounds = (impl.rounds ?? []).map(round => ({
    r: round.round, s: round.state,
    p: (round.passes ?? []).map(p => [p.id, p.state, p.sha, p.notes?.text?.length ?? 0, (p.warnings ?? []).length, p.message ?? '']),
    g: (round.gates ?? []).map(g => [g.id, g.state, g.policyRev, g.userAttempt?.id ?? '', (g.results ?? []).map(r => [r.name, r.state, r.flaky, r.attested, (r.attempts ?? []).map(a => [a.n, a.state, a.exitCode, a.failure ?? '', a.log?.hash ?? ''])])]),
    b: (round.batches ?? []).map(b => [b.id, b.kind, b.state, (b.reviews ?? []).map(v => [v.slotId, v.state, v.verdict ?? '', v.artifact?.hash ?? '', v.message ?? '', v.coverage?.level ?? ''])]),
    d: round.diff ? [round.diff.patch?.hash, round.diff.exportPatch?.hash, round.diff.incremental?.patch?.hash ?? ''] : null,
  }));
  return JSON.stringify([
    view, lang ?? '', run.id, run.state, run.callsUsed, run.maxModelCalls, impl.stage, impl.outcome, impl.unsettledReason ?? '',
    impl.hold ?? null, impl.journal ?? null, impl.awaiting ?? null, impl.counters ?? null, impl.policy?.rev, impl.policy?.hash,
    impl.repo?.state, impl.repo?.branch, impl.prepare?.state, impl.prepare?.baseline?.state ?? '',
    (impl.setups ?? []).map(s => [s.key, s.state, (s.steps ?? []).map(st => [st.name, st.state, st.log?.hash ?? ''])]),
    impl.approval ?? null, impl.evidence ?? null, impl.budgetPause ?? null, impl.errorMessage ?? '', impl.preflightKey ?? '', rounds,
  ]);
}

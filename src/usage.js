// Usage normalisation, prompt measurement and run-level summaries. Pure module: no I/O.
// public/flow-model.js duplicates the small legacy rules (it cannot import from src/); a parity test keeps them aligned.

export const TELEMETRY_VERSION = 2;
const builtinCli = new Set(['claude', 'codex', 'agy']);

/** A provider-reported count: a finite number >= 0, otherwise undefined. */
export function count(x) {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined;
}

const orNull = x => count(x) ?? null;

/**
 * Normalises one call's telemetry. Every field is a number or null (never a fabricated 0).
 * Legacy records (no `v`) dropped zero cache reads, so an absent count is 0 for the built-in CLIs and unknown otherwise.
 */
export function normalizeUsage(provider, telemetry) {
  const u = telemetry?.usage && typeof telemetry.usage === 'object' ? telemetry.usage : {};
  const legacy = telemetry?.v !== TELEMETRY_VERSION;
  let input = orNull(u.inputTokens);
  let cacheRead = orNull(u.cacheReadTokens);
  if (legacy) {
    const cli = builtinCli.has(provider);
    if (cacheRead === null && cli && telemetry?.usage) cacheRead = 0;
    if (provider === 'agy' && input !== null && cacheRead !== null) input += cacheRead;
  }
  const cached = input !== null && cacheRead !== null ? Math.min(cacheRead, input) : null;
  const uncached = input !== null && cached !== null ? Math.max(0, input - cached) : null;
  return {
    inputTokens: input,
    cachedTokens: cached,
    uncachedTokens: uncached,
    cacheWriteTokens: orNull(telemetry?.cacheWriteTokens ?? u.cacheWriteTokens),
    outputTokens: orNull(u.outputTokens),
    thinkingTokens: orNull(u.thinkingTokens),
    costUsd: orNull(u.estimatedCostUsd),
  };
}

// ---- prompt measurement -------------------------------------------------------------------------------------------

const labelParts = [
  [/^Task request/i, 'task'],
  [/^Original task/i, 'task'],
  [/^Confirmed requirements brief/i, 'brief'],
  [/^Project notes/i, 'notes'],
  [/^Current Plan/i, 'plan'],
  [/^Prior Round \d+ review/i, 'reviews'],
  [/^Round \d+ Peer Review/i, 'reviews'],
  [/^Lead Author resolution notes/i, 'resolution'],
  [/^Clarification transcript/i, 'transcript'],
  [/^Local reference file/i, 'reference'],
  [/^Repository (?:digest|changes)/i, 'digest'],
];

export function partForLabel(label) {
  for (const [pattern, part] of labelParts) if (pattern.test(label)) return part;
  return 'other';
}

/** Splits a prompt into bytes per enclosed part. Parts always sum to `bytes`. */
export function measurePrompt(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  const parts = {};
  const add = (name, bytes) => { parts[name] = (parts[name] ?? 0) + bytes; };
  const nonce = text.match(/^BEGIN ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) /m)?.[1];
  const lines = text.split('\n');
  let current = 'instructions';
  let inside = false;
  const begin = nonce ? `BEGIN ${nonce} ` : null;
  const end = nonce ? `END ${nonce}` : null;
  lines.forEach((line, i) => {
    const bytes = Buffer.byteLength(line) + (i < lines.length - 1 ? 1 : 0);
    if (nonce && !inside && line.startsWith(begin)) {
      inside = true;
      current = partForLabel(line.slice(begin.length));
    }
    add(inside ? current : 'instructions', bytes);
    if (inside && line === end) inside = false;
  });
  return { bytes: Buffer.byteLength(text), parts };
}

// ---- legacy ledger seeding ----------------------------------------------------------------------------------------

function seededRecord(item, meta) {
  const telemetry = item.telemetry;
  return {
    key: meta.key,
    stage: meta.stage,
    round: meta.round,
    slotId: meta.slotId ?? null,
    provider: item.provider,
    model: telemetry?.model ?? item.model ?? null,
    effort: item.effort ?? telemetry?.effort ?? null,
    outcome: item.state === 'running' ? 'interrupted' : (item.state ?? 'completed'),
    disposition: item.state ?? 'completed',
    startedAt: item.startedAt ?? null,
    durationMs: orNull(telemetry?.durationMs),
    promptBytes: null,
    parts: null,
    usage: telemetry?.usage ? normalizeUsage(item.provider, telemetry) : null,
    toolCalls: null,
    peakContextTokens: null,
    outputBytes: null,
    legacy: true,
  };
}

/** Every call-bearing item of a run with its stream key, stage and round, in execution order. */
export function collectItems(run) {
  const out = [];
  const push = (item, meta) => { if (item && item.provider) out.push({ item, ...meta }); };
  if (run.mode === 'consensus' && run.consensus) {
    const c = run.consensus;
    push(c.clarify, { key: 'clarify', stage: 'clarify', round: 0 });
    push(c.initialDraft, { key: 'draft', stage: 'draft', round: 0 });
    for (const round of c.rounds ?? []) {
      for (const rev of round.reviews ?? []) push(rev, { key: `round-${round.round}-${rev.slotId}`, stage: 'review', round: round.round, slotId: rev.slotId });
      push(round.revision, { key: `round-${round.round}-revise`, stage: 'revise', round: round.round });
    }
  } else {
    (run.steps ?? []).forEach((step, index) => push(step, { key: `step-${index}`, stage: 'step', round: null }));
  }
  return out;
}

/** Builds ledger records from the telemetry stored on a run's items (runs made before the ledger existed). */
export function legacyRecords(run) {
  const out = [];
  for (const { item, ...meta } of collectItems(run)) {
    if (item.telemetry) out.push({ seq: out.length + 1, ...seededRecord(item, meta) });
  }
  return out;
}

// ---- summaries ----------------------------------------------------------------------------------------------------

const metricFields = {
  input: 'inputTokens',
  cached: 'cachedTokens',
  uncached: 'uncachedTokens',
  cacheWrite: 'cacheWriteTokens',
  output: 'outputTokens',
  thinking: 'thinkingTokens',
  cost: 'costUsd',
};

function emptyBucket(name) {
  const bucket = { name, calls: 0, callMs: 0, callMsN: 0, cachedShare: { cached: 0, input: 0, n: 0 } };
  for (const metric of Object.keys(metricFields)) bucket[metric] = { sum: 0, n: 0 };
  return bucket;
}

function addRecord(bucket, record) {
  bucket.calls += 1;
  if (typeof record.durationMs === 'number') { bucket.callMs += record.durationMs; bucket.callMsN += 1; }
  const usage = record.usage;
  if (!usage) return;
  for (const [metric, field] of Object.entries(metricFields)) {
    if (typeof usage[field] === 'number') { bucket[metric].sum += usage[field]; bucket[metric].n += 1; }
  }
  if (typeof usage.cachedTokens === 'number' && typeof usage.inputTokens === 'number') {
    bucket.cachedShare.cached += usage.cachedTokens;
    bucket.cachedShare.input += usage.inputTokens;
    bucket.cachedShare.n += 1;
  }
}

/** Run totals plus per-round, per-provider and per-stage buckets, read from the ledger or (legacy) item telemetry. */
export function summarizeUsage(run) {
  const records = Array.isArray(run?.calls) ? run.calls : legacyRecords(run ?? {});
  const total = emptyBucket('total');
  const rounds = new Map();
  const providers = new Map();
  const stages = new Map();
  const bucketFor = (map, key) => {
    if (!map.has(key)) map.set(key, emptyBucket(key));
    return map.get(key);
  };
  for (const record of records) {
    addRecord(total, record);
    addRecord(bucketFor(rounds, record.round ?? 0), record);
    addRecord(bucketFor(providers, record.provider ?? 'unknown'), record);
    addRecord(bucketFor(stages, record.stage ?? 'other'), record);
  }
  const finish = bucket => ({ ...bucket, cachedShare: { ...bucket.cachedShare, pct: bucket.cachedShare.input > 0 ? bucket.cachedShare.cached / bucket.cachedShare.input : null } });
  return {
    total: finish(total),
    byRound: [...rounds.values()].sort((a, b) => a.name - b.name).map(finish),
    byProvider: [...providers.values()].map(finish),
    byStage: [...stages.values()].map(finish),
    truncated: Boolean(run?.callsTruncated),
  };
}

/** Formats one metric with its coverage: "$13.45 from 7 of 15 calls" when incomplete. */
export function coverage(metric, calls) {
  return metric.n >= calls ? null : `${metric.n} of ${calls} calls`;
}

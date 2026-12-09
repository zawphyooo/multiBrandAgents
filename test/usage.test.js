import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runApiProvider } from '../src/api-provider.js';
import { createStreamState, createTraceSink, extractTelemetry, parseStreamEvent } from '../src/providers.js';
import { Runner } from '../src/runner.js';
import { formatEnclosed } from '../src/consensus.js';
import { legacyRecords, measurePrompt, normalizeUsage, summarizeUsage } from '../src/usage.js';

const plan = '# Plan\n\n## One\nSome real content for the plan that is long enough.';
const review = (settled, extra = '') => [
  '# Peer Review', '',
  `VERDICT: ${settled ? 'SETTLED' : 'NEEDS_REVISION'}`, `BLOCKING_FINDINGS: ${settled ? 0 : 1}`, 'SUMMARY: s', '',
  '## Blocking Findings', settled ? 'None — ready to settle.' : '- **[High] x**: fix it', extra,
].join('\n');
const revision = body => `<<<RESOLUTION_NOTES>>>\nnotes\n<<<END_RESOLUTION_NOTES>>>\n<<<REVISED_PLAN>>>\n${body}\n<<<END_REVISED_PLAN>>>`;

async function waitForState(runner, id, states, timeoutMs = 3000) {
  const wanted = Array.isArray(states) ? states : [states];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = runner.get(id);
    if (wanted.includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`expected ${wanted.join('/')}, got ${runner.get(id).state}`);
}
const v2 = (usage, extra = {}) => ({ v: 2, durationMs: 1000, usage, ...extra });
const consensus = (extra = {}) => ({ mode: 'consensus', source: plan, author: { provider: 'claude', model: 'claude-opus-5-5' }, reviewers: [{ provider: 'codex', model: 'gpt-x' }], maxRounds: 3, ...extra });

// ---- normalizeUsage -----------------------------------------------------------------------------------------------

test('normalizeUsage: missing or invalid values are null, derived fields follow, v2 keeps a real zero', () => {
  const n = normalizeUsage('claude', v2({ inputTokens: 100, cacheReadTokens: 0, outputTokens: 5, estimatedCostUsd: 0.5 }, { cacheWriteTokens: 7 }));
  assert.deepEqual(n, { inputTokens: 100, cachedTokens: 0, uncachedTokens: 100, cacheWriteTokens: 7, outputTokens: 5, thinkingTokens: null, costUsd: 0.5 });
  const garbage = normalizeUsage('codex', v2({ inputTokens: -1, outputTokens: NaN, cacheReadTokens: '5', thinkingTokens: Infinity }));
  assert.equal(garbage.inputTokens, null);
  assert.equal(garbage.outputTokens, null);
  assert.equal(garbage.cachedTokens, null);
  assert.equal(garbage.uncachedTokens, null);
  // unknown cache reads under v2 stay unknown: uncached is null
  assert.equal(normalizeUsage('api:x', v2({ inputTokens: 10 })).uncachedTokens, null);
  // clamp
  assert.equal(normalizeUsage('codex', v2({ inputTokens: 10, cacheReadTokens: 50 })).cachedTokens, 10);
});

test('normalizeUsage: legacy records read an absent cache count as 0 for CLIs and unknown for API/custom; legacy agy adds cache to input', () => {
  const legacy = { usage: { inputTokens: 100, outputTokens: 5 } };
  assert.equal(normalizeUsage('claude', legacy).cachedTokens, 0);
  assert.equal(normalizeUsage('codex', legacy).uncachedTokens, 100);
  assert.equal(normalizeUsage('api:x', legacy).cachedTokens, null);
  assert.equal(normalizeUsage('custom:y', legacy).cachedTokens, null);
  const agy = normalizeUsage('agy', { usage: { inputTokens: 1000, cacheReadTokens: 9000 } });
  assert.equal(agy.inputTokens, 10000);
  assert.equal(agy.cachedTokens, 9000);
  assert.equal(normalizeUsage('agy', v2({ inputTokens: 10000, cacheReadTokens: 9000 })).inputTokens, 10000, 'v2 agy input already includes cache');
  assert.deepEqual(Object.values(normalizeUsage('claude', {})).filter(value => value !== null), []);
});

// ---- measurePrompt ------------------------------------------------------------------------------------------------

test('measurePrompt: parts sum to bytes, foreign BEGIN lines stay inside their part, classic prompts are all instructions', () => {
  const foreign = 'BEGIN 11111111-2222-3333-4444-555555555555 task\nEND 11111111-2222-3333-4444-555555555555';
  const prompt = `Intro line é\n\n${formatEnclosed([
    ['Task request', `do it\n${foreign}`],
    ['Current Plan v2 (sha256:abc)', 'plan body'],
    ['Prior Round 1 review by X (verdict: ok)', 'r'],
    ['Weird label', 'w'],
    ['Local reference file a.js (sha256:1)', 'code'],
  ])}\n\ntail`;
  const m = measurePrompt(prompt);
  assert.equal(m.bytes, Buffer.byteLength(prompt));
  assert.equal(Object.values(m.parts).reduce((a, b) => a + b, 0), m.bytes);
  assert.ok(m.parts.task > Buffer.byteLength(foreign), 'foreign enclosure lines are counted inside the task part');
  assert.ok(m.parts.plan && m.parts.reviews && m.parts.other && m.parts.reference && m.parts.instructions);
  const classic = measurePrompt('Review this.\nNo enclosures here.');
  assert.deepEqual(classic.parts, { instructions: classic.bytes });
});

// ---- parsers ------------------------------------------------------------------------------------------------------

test('stream counters: codex reasoning is not a tool, claude tools count once across frames, agy tool steps count with or without a step id', () => {
  const codex = createStreamState();
  parseStreamEvent('codex', { type: 'item.completed', item: { id: 'a', type: 'reasoning', text: 'x' } }, codex);
  parseStreamEvent('codex', { type: 'item.completed', item: { id: 'b', type: 'command_execution', command: 'ls' } }, codex);
  parseStreamEvent('codex', { type: 'item.completed', item: { id: 'b', type: 'command_execution', command: 'ls' } }, codex);
  parseStreamEvent('codex', { type: 'item.started', item: { id: 'c', type: 'web_search' } }, codex);
  assert.equal(extractTelemetry('codex', codex, 'm', Date.now()).toolCalls, 1);

  const claude = createStreamState();
  parseStreamEvent('claude', { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 't1', name: 'Read' } } }, claude);
  parseStreamEvent('claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }], usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5 } } }, claude);
  parseStreamEvent('claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Grep', input: {} }], usage: { input_tokens: 4, cache_read_input_tokens: 40 } } }, claude);
  parseStreamEvent('claude', { type: 'assistant', parent_tool_use_id: 'x', message: { content: [], usage: { input_tokens: 9999 } } }, claude);
  const telem = extractTelemetry('claude', claude, 'm', Date.now());
  assert.equal(telem.toolCalls, 2);
  assert.equal(telem.peakContextTokens, 105, 'main-thread peak sums all input components; sub-agent frames are ignored');

  const agy = createStreamState();
  assert.equal(extractTelemetry('agy', agy, 'm', Date.now()).toolCalls, null, 'no final result yet: unknown, not 0');
  parseStreamEvent('agy', { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'view' } }, agy);
  assert.equal(extractTelemetry('agy', agy, 'm', Date.now()).toolCalls, 1, 'a tool step without an id still counts');
  parseStreamEvent('agy', { type: 'step_update', step_update: { step_type: 'tool', step_id: 7, usage: { input_tokens: 500, cache_read_tokens: 300 } } }, agy);
  const agyTelem = extractTelemetry('agy', agy, 'm', Date.now());
  assert.equal(agyTelem.toolCalls, 2);
  assert.equal(agyTelem.peakContextTokens, 800);
});

test('extractTelemetry: v2 stores real zeros, drops garbage, and works without a terminal event', () => {
  const noTerminal = extractTelemetry('claude', createStreamState(), 'req-model', Date.now() - 50);
  assert.equal(noTerminal.v, 2);
  assert.equal(noTerminal.usage, undefined);
  assert.ok(noTerminal.durationMs >= 50);
  assert.equal(noTerminal.model, 'req-model');
  assert.equal(noTerminal.toolCalls, 0);

  const state = createStreamState();
  parseStreamEvent('claude', { type: 'result', subtype: 'success', is_error: false, result: 'x', usage: { input_tokens: 10, output_tokens: 'bad', cache_read_input_tokens: 0, cache_creation_input_tokens: 3 }, total_cost_usd: -4 }, state);
  const t = extractTelemetry('claude', state, 'm', Date.now());
  assert.deepEqual(t.usage, { inputTokens: 13, cacheReadTokens: 0 });
  assert.equal(t.cacheWriteTokens, 3);

  const codex = createStreamState();
  parseStreamEvent('codex', { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 1, cached_input_tokens: 0 } }, codex);
  assert.deepEqual(extractTelemetry('codex', codex, 'm', Date.now()).usage, { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, totalTokens: 6 });

  const agy = createStreamState();
  parseStreamEvent('agy', { event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 1000, output_tokens: 10, cache_read_tokens: 9000 } } }, agy);
  const a = extractTelemetry('agy', agy, 'm', Date.now());
  assert.equal(a.usage.inputTokens, 10000);
  assert.equal(a.usage.cacheReadTokens, 9000);
});

async function apiUsage(format, usage) {
  const provider = { id: 'api:t', name: 'T', format, preset: format === 'anthropic' ? 'anthropic' : 'openai', baseUrl: format === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1', defaultModel: 'm', maxOutputTokens: 100, apiKeyRef: null, timeoutMinutes: 1 };
  const body = format === 'anthropic'
    ? { content: [{ type: 'text', text: '# Doc\n\nenough text here to be a reviewable markdown document.' }], usage }
    : { choices: [{ message: { content: '# Doc\n\nenough text here to be a reviewable markdown document.' } }], usage };
  const fetchImpl = async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const result = await runApiProvider(provider, { apiKey: 'k', prompt: 'p', signal: new AbortController().signal, onStart() {}, onProgress() {}, fetchImpl });
  return result.telemetry;
}

test('API usage: an explicit zero is stored, a missing or invalid count is omitted, input is never fabricated', async () => {
  const openai = await apiUsage('openai', { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 'x' } });
  assert.deepEqual(openai.usage, { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, totalTokens: 12 });
  const noInput = await apiUsage('openai', { completion_tokens: 2, prompt_tokens_details: { cached_tokens: -3 } });
  assert.deepEqual(noInput.usage, { outputTokens: 2 });
  assert.equal(openai.v, 2);

  const anthropic = await apiUsage('anthropic', { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 4 });
  assert.deepEqual(anthropic.usage, { inputTokens: 14, outputTokens: 2, cacheReadTokens: 0, totalTokens: 16 });
  assert.equal(anthropic.cacheWriteTokens, 4, 'cache writes live beside usage so the usage contract is unchanged');
  const missing = await apiUsage('anthropic', { output_tokens: 2, cache_read_input_tokens: 9 });
  assert.equal(missing.usage.inputTokens, undefined);
  assert.equal(missing.usage.cacheReadTokens, 9);
  const n = normalizeUsage('api:t', anthropic);
  assert.equal(n.cacheWriteTokens, 4);
  assert.equal(n.uncachedTokens, 14);
  assert.equal(normalizeUsage('api:t', openai).cachedTokens, 0);
});

test('trace sink: opt-in, exclusive 0600 file, capped, never throws', async t => {
  assert.equal(createTraceSink('claude', undefined), null);
  assert.equal(createTraceSink('claude', 'relative/dir'), null);
  assert.equal(createTraceSink('claude', '/definitely/not/here'), null);
  const dir = await mkdtemp(join(tmpdir(), 'mba-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sink = createTraceSink('codex', dir, { maxBytes: 10 });
  sink.write('0123456789abcdef');
  sink.write('more');
  sink.close();
  sink.write('after close');
  const [name] = await readdir(dir);
  assert.match(name, /-codex-\d+-\d+\.ndjson$/);
  assert.equal((await stat(join(dir, name))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(dir, name), 'utf8'), '0123456789');
});

// ---- summaries ----------------------------------------------------------------------------------------------------

test('summarizeUsage: metrics carry coverage and the cached share only uses calls that reported both', () => {
  const record = (usage, extra = {}) => ({ round: 1, stage: 'review', provider: 'codex', durationMs: 1000, usage, ...extra });
  const full = normalizeUsage('codex', v2({ inputTokens: 100, cacheReadTokens: 80, outputTokens: 5 }));
  const noCache = normalizeUsage('api:x', v2({ inputTokens: 1000, outputTokens: 5 }));
  const s = summarizeUsage({ calls: [record(full), record(noCache, { provider: 'api:x' }), record(null)] });
  assert.equal(s.total.calls, 3);
  assert.deepEqual(s.total.input, { sum: 1100, n: 2 });
  assert.deepEqual(s.total.cached, { sum: 80, n: 1 });
  assert.equal(s.total.cachedShare.n, 1);
  assert.equal(s.total.cachedShare.pct, 0.8);
  assert.equal(s.total.cost.n, 0);
  assert.equal(s.byProvider.length, 2);
  assert.equal(s.byRound.length, 1);
});

// ---- runner ledger ------------------------------------------------------------------------------------------------

test('ledger: a failed reviewer that is resumed leaves two records and totals include both', async t => {
  let reviews = 0;
  const runner = new Runner(':memory:', async (provider, { prompt }) => {
    reviews += 1;
    if (reviews === 1) return { state: 'failed', message: 'boom', telemetry: v2({ inputTokens: 1000, cacheReadTokens: 900, outputTokens: 10 }) };
    return { state: 'completed', text: review(true), telemetry: v2({ inputTokens: 2000, cacheReadTokens: 0, outputTokens: 20 }) };
  });
  t.after(() => runner.close());
  const started = runner.start(consensus());
  await waitForState(runner, started.id, 'failed');
  runner.resumeConsensus(started.id, {});
  const done = await waitForState(runner, started.id, 'completed');
  assert.equal(done.calls.length, 2);
  assert.deepEqual(done.calls.map(c => c.outcome), ['failed', 'completed']);
  assert.ok(done.calls.every(c => c.promptBytes > 0 && c.parts.plan > 0 && c.key === 'round-1-r0'));
  assert.equal(done.usageSummary.total.input.sum, 3000);
  assert.equal(done.usageSummary.total.calls, 2);
  assert.equal(done.calls[1].outputBytes, Buffer.byteLength(review(true)));
});

test('ledger: a legacy agy failure resumed with codex keeps the seeded record under agy', async t => {
  let calls = 0;
  const runner = new Runner(':memory:', async provider => {
    calls += 1;
    if (provider === 'agy') return { state: 'failed', message: 'x', telemetry: { model: 'gem', durationMs: 5000, usage: { inputTokens: 1000, outputTokens: 5, cacheReadTokens: 9000 } } };
    return { state: 'completed', text: review(true), telemetry: v2({ inputTokens: 400, cacheReadTokens: 100, outputTokens: 7 }) };
  });
  t.after(() => runner.close());
  const started = runner.start(consensus({ reviewers: [{ provider: 'agy' }] }));
  await waitForState(runner, started.id, 'failed');
  const legacy = runner.get(started.id);
  delete legacy.calls;
  runner.save(legacy);
  assert.equal(runner.get(started.id).usageSummary.total.input.sum, 10000, 'a legacy run is summarised on read');
  runner.resumeConsensus(started.id, { slotId: 'r0', provider: 'codex', model: 'gpt-x' });
  const done = await waitForState(runner, started.id, 'completed');
  assert.deepEqual(done.calls.map(c => c.provider), ['agy', 'codex']);
  assert.equal(done.calls[0].legacy, true);
  assert.equal(done.calls[0].usage.inputTokens, 10000);
  assert.equal(done.calls[1].usage.inputTokens, 400);
  assert.equal(done.usageSummary.total.input.sum, 10400);
  assert.equal(calls, 2);
});

test('ledger: a cancelled call keeps its duration with unknown usage; a throwing adapter records threw; stored JSON has no usageSummary', async t => {
  let n = 0;
  const runner = new Runner(':memory:', async () => {
    n += 1;
    if (n === 1) return { state: 'cancelled', telemetry: v2(undefined, { durationMs: 321, toolCalls: 2 }) };
    throw new Error('adapter exploded');
  });
  t.after(() => runner.close());
  const started = runner.start({ mode: 'consensus', prompt: 'Plan something.', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }], maxRounds: 2, clarify: false });
  const cancelled = await waitForState(runner, started.id, 'cancelled');
  assert.equal(cancelled.calls[0].outcome, 'cancelled');
  assert.equal(cancelled.calls[0].durationMs, 321);
  assert.equal(cancelled.calls[0].toolCalls, 2);
  assert.equal(cancelled.calls[0].usage, null);
  assert.equal(cancelled.usageSummary.total.input.n, 0);
  assert.equal(cancelled.usageSummary.total.calls, 1);
  runner.resumeConsensus(started.id, {});
  const failed = await waitForState(runner, started.id, 'failed');
  assert.deepEqual(failed.calls.map(c => c.outcome), ['cancelled', 'threw']);
  const row = runner.db.prepare('SELECT data FROM runs WHERE id=?').get(started.id);
  assert.ok(!('usageSummary' in JSON.parse(row.data)));
});

test('ledger: a revision with invalid Markdown is completed by the provider but held by the runner', async t => {
  const runner = new Runner(':memory:', async (provider, { prompt }) => {
    if (prompt.includes('consolidating Round')) return { state: 'completed', text: revision('no heading here, just prose that is long enough to look like a plan'), telemetry: v2({ inputTokens: 50 }) };
    return { state: 'completed', text: review(false) };
  });
  t.after(() => runner.close());
  const started = runner.start(consensus());
  const held = await waitForState(runner, started.id, 'held');
  const last = held.calls.at(-1);
  assert.equal(last.stage, 'revise');
  assert.equal(last.outcome, 'completed');
  assert.equal(last.disposition, 'held');
});

test('ledger: classic retry starts a fresh ledger and leaves the prior run alone', async t => {
  const runner = new Runner(':memory:', async provider => ({ state: 'completed', text: '# Doc\n\nA complete, reviewable document for the workflow.', telemetry: v2({ inputTokens: 10, outputTokens: 1 }) }));
  t.after(() => runner.close());
  const first = runner.start({ prompt: 'Plan the notes tool.', steps: ['claude', 'codex', 'agy'].map(provider => ({ provider })) });
  const original = await waitForState(runner, first.id, 'completed');
  assert.equal(original.calls.length, 3);
  const retry = runner.retry(first.id, 1, 'codex');
  const next = await waitForState(runner, retry.id, 'completed');
  assert.equal(next.calls.length, 2, 'only the re-run steps are in the new ledger');
  assert.equal(runner.get(first.id).calls.length, 3);
});

test('ledger: reconcile turns a running record into interrupted', async t => {
  const runner = new Runner(':memory:', () => new Promise(() => {}));
  t.after(() => runner.close());
  const started = runner.start(consensus());
  await new Promise(resolve => setTimeout(resolve, 30));
  const live = runner.get(started.id);
  assert.equal(live.calls[0].outcome, 'running');
  await runner.reconcile();
  const after = runner.get(started.id);
  assert.equal(after.calls[0].outcome, 'interrupted');
  assert.equal(after.usageSummary.total.calls, 1);
});

test('ledger: a pre-ledger run that resumes reports old plus new totals', async t => {
  let n = 0;
  const runner = new Runner(':memory:', async () => {
    n += 1;
    if (n === 1) return { state: 'failed', message: 'x', telemetry: { durationMs: 10, usage: { inputTokens: 100, outputTokens: 1 } } };
    return { state: 'completed', text: review(true), telemetry: v2({ inputTokens: 40, cacheReadTokens: 0, outputTokens: 2 }) };
  });
  t.after(() => runner.close());
  const started = runner.start(consensus());
  await waitForState(runner, started.id, 'failed');
  const old = runner.get(started.id);
  delete old.calls;
  runner.save(old);
  runner.resumeConsensus(started.id, {});
  const done = await waitForState(runner, started.id, 'completed');
  assert.equal(done.usageSummary.total.input.sum, 140);
  assert.equal(legacyRecords({ ...old, calls: undefined }).length, 1);
});

test('the settlement report telemetry section uses coverage and includes every call', async t => {
  const runner = new Runner(':memory:', async provider => ({ state: 'completed', text: review(true), telemetry: provider === 'codex' ? v2({ inputTokens: 5000, cacheReadTokens: 4000, outputTokens: 50 }) : { durationMs: 10 } }));
  t.after(() => runner.close());
  const started = runner.start(consensus({ reviewers: [{ provider: 'codex', model: 'm' }, { provider: 'agy', model: 'g' }] }));
  const done = await waitForState(runner, started.id, 'completed');
  const report = done.consensus.report;
  assert.match(report, /\| Provider \| Calls \| Call time \(sum\) \| Input \(total\) \| Cached \(share\)/);
  assert.match(report, /5\.0k/);
  assert.match(report, /80%/);
  assert.match(report, /\*\*By round\*\*/);
  assert.match(report, /\(1\/2\)/, 'incomplete coverage is shown');
});

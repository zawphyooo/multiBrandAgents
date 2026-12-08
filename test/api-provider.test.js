import assert from 'node:assert/strict';
import test from 'node:test';
import { apiEndpoint, listApiModels, runApiProvider, sanitizeText } from '../src/api-provider.js';

const KEY = 'sk-test-SECRET-0123456789abcdef';
const doc = '# Plan\n\nA complete, reviewable document produced by the mocked model.';
const openai = (extra = {}) => ({
  id: 'oai', name: 'OpenAI', preset: 'openai', format: 'openai', baseUrl: 'https://api.openai.com/v1',
  maxOutputTokens: 4096, timeoutMinutes: 1, defaultModel: 'gpt-x', ...extra,
});
const anthropic = (extra = {}) => ({
  id: 'ant', name: 'Anthropic', preset: 'anthropic', format: 'anthropic', baseUrl: 'https://api.anthropic.com',
  maxOutputTokens: 2048, timeoutMinutes: 1, defaultModel: 'claude-x', ...extra,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const noop = { signal: new AbortController().signal };

test('OpenAI format: request shape, usage mapping, text extraction', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return json({
      model: 'gpt-x-2025',
      choices: [{ message: { content: doc }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, completion_tokens_details: { reasoning_tokens: 10 }, prompt_tokens_details: { cached_tokens: 20 } },
    });
  };
  const result = await runApiProvider(openai(), { apiKey: KEY, prompt: 'Use only the enclosed material.', ...noop, fetchImpl });
  assert.equal(result.state, 'completed');
  assert.equal(result.text, doc);
  assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(seen.init.redirect, 'error');
  assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'Use only the enclosed material.' }]);
  assert.equal(seen.body.model, 'gpt-x');
  assert.equal(seen.body.max_completion_tokens, 4096, 'OpenAI preset uses max_completion_tokens');
  assert.deepEqual(result.telemetry.usage, { inputTokens: 100, outputTokens: 50, thinkingTokens: 10, cacheReadTokens: 20, totalTokens: 150 });
  assert.equal(result.telemetry.model, 'gpt-x-2025');
  assert.ok(!JSON.stringify(result).includes(KEY));

  // Other OpenAI-compatible vendors get plain max_tokens; per-call model overrides the default.
  await runApiProvider(openai({ preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' }), {
    apiKey: KEY, prompt: 'p', model: 'meta/llama:free', ...noop, fetchImpl,
  });
  assert.equal(seen.body.max_tokens, 4096);
  assert.equal(seen.body.model, 'meta/llama:free');
  assert.equal(seen.url, 'https://openrouter.ai/api/v1/chat/completions');
});

test('Anthropic format: headers, /v1 prefix for the bare host, content blocks and usage', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return json({
      model: 'claude-x',
      content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: '# Plan' }, { type: 'text', text: 'Second block with enough text to be a document.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 1 },
    });
  };
  const result = await runApiProvider(anthropic(), { apiKey: KEY, prompt: 'hello', ...noop, fetchImpl });
  assert.equal(result.state, 'completed');
  assert.equal(result.text, '# Plan\n\nSecond block with enough text to be a document.');
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.init.headers['x-api-key'], KEY);
  assert.equal(seen.init.headers['anthropic-version'], '2023-06-01');
  assert.equal(seen.init.headers.Authorization, undefined);
  assert.equal(seen.body.max_tokens, 2048);
  assert.deepEqual(result.telemetry.usage, { inputTokens: 15, outputTokens: 5, cacheReadTokens: 4, totalTokens: 20 });
  assert.equal(apiEndpoint('https://gw.example.com/anthropic/v1', 'anthropic', 'models'), 'https://gw.example.com/anthropic/v1/models');
});

test('401/403 are reported as auth-required and the key is never echoed', async () => {
  for (const status of [401, 403]) {
    const fetchImpl = async () => json({ error: { message: `bad key ${KEY}` } }, status);
    const result = await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl });
    assert.equal(result.state, 'failed');
    assert.match(result.message, /Authentication required/);
    assert.ok(!JSON.stringify(result).includes(KEY));
  }
  const echo = async () => new Response(`{"error":{"message":"rate limited for Bearer ${KEY} and ${KEY}"}}`, { status: 429 });
  const limited = await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: echo });
  assert.match(limited.message, /HTTP 429/);
  assert.ok(!limited.message.includes(KEY));
  assert.ok(!limited.message.includes('Bearer sk'));
  assert.equal(sanitizeText(`x ${KEY} y`, KEY), 'x [redacted] y');
  const network = await runApiProvider(openai(), {
    apiKey: KEY, prompt: 'p', ...noop,
    fetchImpl: async () => { throw Object.assign(new TypeError(`fetch failed ${KEY}`), { cause: { code: 'ECONNREFUSED' } }); },
  });
  assert.equal(network.message, 'Could not reach api.openai.com (ECONNREFUSED).');
});

test('stop aborts the in-flight request and reports cancelled', async () => {
  const controller = new AbortController();
  let started;
  const begun = new Promise(resolve => { started = resolve; });
  const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
    started();
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const pending = runApiProvider(openai(), { apiKey: KEY, prompt: 'p', signal: controller.signal, fetchImpl });
  await begun;
  controller.abort();
  assert.deepEqual(await pending, { state: 'cancelled' });
  const already = new AbortController();
  already.abort();
  assert.deepEqual(await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', signal: already.signal, fetchImpl }), { state: 'cancelled' });
});

test('timeout aborts the request and fails with a timeout message', async () => {
  const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const result = await runApiProvider(openai({ timeoutMinutes: 0.0005 }), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl });
  assert.equal(result.state, 'failed');
  assert.match(result.message, /timed out/i);
});

test('oversized responses are rejected, empty output fails, truncation and bad shape are held', async () => {
  const huge = async () => new Response('x'.repeat(5 * 1024 * 1024), { status: 200 });
  const big = await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: huge });
  assert.equal(big.state, 'failed');
  assert.match(big.message, /size limit/);

  const declared = async () => new Response('{}', { status: 200, headers: { 'content-length': String(9 * 1024 * 1024) } });
  assert.match((await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: declared })).message, /size limit/);

  const empty = async () => json({ choices: [{ message: { content: '  ' }, finish_reason: 'stop' }] });
  assert.equal((await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: empty })).state, 'failed');

  const cut = async () => json({ choices: [{ message: { content: doc }, finish_reason: 'length' }] });
  const truncated = await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: cut });
  assert.equal(truncated.state, 'held');
  assert.match(truncated.message, /max output tokens/);

  const plain = async () => json({ choices: [{ message: { content: 'no heading but long enough text to pass the length check' }, finish_reason: 'stop' }] });
  assert.equal((await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: plain })).state, 'held');
  assert.equal((await runApiProvider(openai(), { apiKey: KEY, prompt: 'p', requireMarkdownHeading: false, ...noop, fetchImpl: plain })).state, 'completed');

  const missingModel = await runApiProvider(openai({ defaultModel: '' }), { apiKey: KEY, prompt: 'p', ...noop, fetchImpl: plain });
  assert.match(missingModel.message, /Choose a model/);
});

test('listApiModels: GET /models with the right auth header, no inference, sanitized errors', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return json({ data: [{ id: 'gpt-a' }, { id: 'models/gemini-b' }, { id: 'bad id!' }, { id: 'gpt-a' }] });
  };
  const ok = await listApiModels(openai(), { apiKey: KEY, fetchImpl });
  assert.deepEqual(ok, { ok: true, models: ['gpt-a', 'models/gemini-b'] });
  assert.equal(seen[0].url, 'https://api.openai.com/v1/models');
  assert.equal(seen[0].init.method, 'GET');
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(seen[0].init.body, undefined);

  await listApiModels(anthropic(), { apiKey: KEY, fetchImpl });
  assert.equal(seen[1].url, 'https://api.anthropic.com/v1/models');
  assert.equal(seen[1].init.headers['x-api-key'], KEY);
  assert.equal(seen[1].init.headers['anthropic-version'], '2023-06-01');

  const denied = await listApiModels(openai(), { apiKey: KEY, fetchImpl: async () => json({ error: { message: KEY } }, 401) });
  assert.equal(denied.ok, false);
  assert.ok(!JSON.stringify(denied).includes(KEY));
  const broken = await listApiModels(openai(), { apiKey: KEY, fetchImpl: async () => { throw Object.assign(new Error(KEY), { cause: { code: 'ENOTFOUND' } }); } });
  assert.ok(!JSON.stringify(broken).includes(KEY));
});

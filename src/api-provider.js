import { API_PRESETS, modelPattern } from './settings.js';
import { isMarkdown, maxFrame } from './providers.js';
import { TELEMETRY_VERSION, count } from './usage.js';

const baseResponseBytes = 4 * 1024 * 1024;
const responseLimit = () => Math.max(baseResponseBytes, maxFrame * 2);
const maxModelsBytes = 2 * 1024 * 1024;
export const ANTHROPIC_VERSION = '2023-06-01';

/** Endpoint URL. Anthropic-format bases with no path (https://api.anthropic.com) get the /v1 prefix. */
export function apiEndpoint(baseUrl, format, resource) {
  const url = new URL(baseUrl);
  let path = url.pathname.replace(/\/+$/, '');
  if (format === 'anthropic' && path === '') path = '/v1';
  url.pathname = `${path}/${resource}`;
  return url.toString();
}

export function authHeaders(format, apiKey) {
  return format === 'anthropic'
    ? { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }
    : { Authorization: `Bearer ${apiKey}` };
}

/** Remove the key (and obvious bearer-style leftovers) from any text that may be shown or stored. */
export function sanitizeText(value, apiKey, max = 200) {
  let out = String(value ?? '');
  if (apiKey) out = out.split(apiKey).join('[redacted]');
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|key|xai|gsk)-[A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return out.length > max ? out.slice(0, max) + '…' : out;
}

async function readCapped(response, cap) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) throw Object.assign(new Error('too large'), { oversized: true });
  if (!response.body) {
    const body = await response.text();
    if (Buffer.byteLength(body) > cap) throw Object.assign(new Error('too large'), { oversized: true });
    return body;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error('too large'), { oversized: true });
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

function errorMessage(status, bodyText, apiKey) {
  if (status === 401 || status === 403) {
    return 'Authentication required. Check this provider\'s API key in Settings and retry.';
  }
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message ?? parsed?.message ?? (typeof parsed?.error === 'string' ? parsed.error : '');
  } catch {
    detail = '';
  }
  const clean = typeof detail === 'string' ? sanitizeText(detail, apiKey) : '';
  return `API request failed (HTTP ${status})${clean ? `: ${clean}` : ''}.`;
}

function networkMessage(error, host) {
  const code = error?.cause?.code ?? error?.code;
  return `Could not reach ${host}${code ? ` (${String(code).replace(/[^A-Z0-9_]/gi, '').slice(0, 24)})` : ''}.`;
}

const defined = obj => {
  const out = Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
  return Object.keys(out).length ? out : undefined;
};
const sumKnown = (a, b) => (a !== undefined && b !== undefined ? a + b : undefined);

function extractOpenAi(data) {
  const choice = data?.choices?.[0];
  let content = choice?.message?.content;
  if (Array.isArray(content)) {
    content = content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  const u = data?.usage;
  let usage;
  if (u && typeof u === 'object') {
    const input = count(u.prompt_tokens);
    const output = count(u.completion_tokens);
    usage = defined({
      inputTokens: input,
      outputTokens: output,
      thinkingTokens: count(u.completion_tokens_details?.reasoning_tokens),
      cacheReadTokens: count(u.prompt_tokens_details?.cached_tokens),
      totalTokens: count(u.total_tokens) ?? sumKnown(input, output),
    });
  }
  return {
    text: typeof content === 'string' ? content : undefined,
    truncated: choice?.finish_reason === 'length',
    model: typeof data?.model === 'string' ? data.model : undefined,
    usage,
  };
}

function extractAnthropic(data) {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const text = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n\n');
  const u = data?.usage;
  let usage;
  let cacheWriteTokens;
  if (u && typeof u === 'object') {
    const base = count(u.input_tokens);
    const cacheRead = count(u.cache_read_input_tokens);
    cacheWriteTokens = count(u.cache_creation_input_tokens);
    // Input is unknown when input_tokens is missing; never summed from the cache components alone.
    const inputTokens = base === undefined ? undefined : base + (cacheRead ?? 0) + (cacheWriteTokens ?? 0);
    const outputTokens = count(u.output_tokens);
    usage = defined({ inputTokens, outputTokens, cacheReadTokens: cacheRead, totalTokens: sumKnown(inputTokens, outputTokens) });
  }
  return { text, truncated: data?.stop_reason === 'max_tokens', model: typeof data?.model === 'string' ? data.model : undefined, usage, cacheWriteTokens };
}

export function buildRequest(provider, { prompt, model }) {
  if (provider.format === 'anthropic') {
    return {
      url: apiEndpoint(provider.baseUrl, 'anthropic', 'messages'),
      body: { model, max_tokens: provider.maxOutputTokens, messages: [{ role: 'user', content: prompt }] },
    };
  }
  const tokenParam = API_PRESETS[provider.preset]?.tokenParam ?? 'max_tokens';
  return {
    url: apiEndpoint(provider.baseUrl, 'openai', 'chat/completions'),
    body: { model, messages: [{ role: 'user', content: prompt }], [tokenParam]: provider.maxOutputTokens },
  };
}

/**
 * Direct HTTP provider with the same contract/return shape as runProvider().
 * `apiKey` is passed in by the caller (read from the secret store) and never stored or echoed.
 */
export async function runApiProvider(provider, {
  apiKey,
  prompt,
  model,
  requireMarkdownHeading = true,
  signal,
  onStart,
  onProgress,
  fetchImpl = globalThis.fetch,
}) {
  const startedAtMs = Date.now();
  const host = new URL(provider.baseUrl).host;
  if (signal?.aborted) return { state: 'cancelled' };
  const effectiveModel = model || provider.defaultModel;
  if (!effectiveModel || !modelPattern.test(effectiveModel)) {
    return { state: 'failed', message: 'Choose a model for this API provider (or set a default model in Settings).' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, provider.timeoutMinutes * 60_000);
  const telemetryBase = { v: TELEMETRY_VERSION, model: effectiveModel, durationMs: 0 };
  const telemetry = extra => ({ ...telemetryBase, ...extra, durationMs: Date.now() - startedAtMs });

  try {
    const { url, body } = buildRequest(provider, { prompt, model: effectiveModel });
    onStart?.({ kind: 'remote', remote: host, host });
    onProgress?.({ events: 0, activity: `Waiting for ${host}...`, liveText: '', model: effectiveModel });

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(apiKey ? authHeaders(provider.format, apiKey) : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (signal?.aborted) return { state: 'cancelled' };
      if (timedOut) return { state: 'failed', message: `Step timed out after ${provider.timeoutMinutes} minutes.` };
      return { state: 'failed', message: networkMessage(error, host) };
    }

    let raw;
    try {
      raw = await readCapped(response, responseLimit());
    } catch (error) {
      if (signal?.aborted) return { state: 'cancelled' };
      if (timedOut) return { state: 'failed', message: `Step timed out after ${provider.timeoutMinutes} minutes.` };
      return {
        state: 'failed',
        message: error.oversized ? 'API response exceeded its size limit.' : networkMessage(error, host),
      };
    }

    if (!response.ok) {
      return { state: 'failed', telemetry: telemetry(), message: errorMessage(response.status, raw, apiKey) };
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { state: 'failed', telemetry: telemetry(), message: 'API returned a response that was not valid JSON.' };
    }
    const extracted = provider.format === 'anthropic' ? extractAnthropic(data) : extractOpenAi(data);
    const info = telemetry({ model: extracted.model || effectiveModel, usage: extracted.usage, ...(extracted.cacheWriteTokens !== undefined ? { cacheWriteTokens: extracted.cacheWriteTokens } : {}) });
    const text = extracted.text;
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxFrame) {
      return { state: 'failed', telemetry: info, message: `Final artifact was empty or exceeded its ${Math.round(maxFrame / 1024)} KiB limit (Settings → Limits).` };
    }
    onProgress?.({ events: 1, activity: 'Response received', liveText: text.slice(-128 * 1024), model: info.model });
    if (extracted.truncated) {
      return {
        state: 'held',
        text: text.trim(),
        telemetry: info,
        message: `Output stopped at the max output tokens limit (${provider.maxOutputTokens}). Inspect it, raise the limit in Settings, or retry.`,
      };
    }
    const shapeOk = requireMarkdownHeading ? isMarkdown(text) : text.trim().length > 0;
    if (!shapeOk) {
      return {
        state: 'held',
        text: text.trim(),
        telemetry: info,
        message: 'Output did not match expected Markdown heading structure. Inspect before continuing.',
      };
    }
    return { state: 'completed', text: text.trim(), telemetry: info };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Settings "Test connection": GET <base>/models with auth. No inference call is made. */
export async function listApiModels(provider, { apiKey, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const host = new URL(provider.baseUrl).host;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(apiEndpoint(provider.baseUrl, provider.format, 'models'), {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'application/json', ...(apiKey ? authHeaders(provider.format, apiKey) : {}) },
        signal: controller.signal,
      });
    } catch (error) {
      return { ok: false, error: controller.signal.aborted ? `Timed out contacting ${host}.` : networkMessage(error, host) };
    }
    let raw;
    try {
      raw = await readCapped(response, maxModelsBytes);
    } catch (error) {
      return { ok: false, error: error.oversized ? 'Model list response exceeded its size limit.' : networkMessage(error, host) };
    }
    if (!response.ok) return { ok: false, status: response.status, error: errorMessage(response.status, raw, apiKey) };
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'The model list was not valid JSON.' };
    }
    const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = [];
    for (const entry of list) {
      const id = typeof entry === 'string' ? entry : entry?.id ?? entry?.name;
      if (typeof id === 'string' && modelPattern.test(id) && !ids.includes(id)) ids.push(id);
      if (ids.length >= 500) break;
    }
    return { ok: true, models: ids };
  } finally {
    clearTimeout(timer);
  }
}

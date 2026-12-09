import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { builtinEnvDefaults, keySources, normalizeEnvName, presetEnvDefaults } from './env-keys.js';
import { allToolNames, validateAllowTools } from './providers.js';

export const builtinProviders = ['claude', 'codex', 'agy'];
export const validEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:/\[\]-]{0,119}$/;
export const idPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const refPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const providerIdPattern = /^(?:custom|api):[a-z0-9][a-z0-9_-]{0,31}$/;

export const limits = {
  string: 512,
  name: 80,
  args: 32,
  customAgents: 16,
  apiProviders: 16,
  models: 500,
  maxOutputTokens: { min: 256, max: 200_000, default: 8192 },
};

// Run limits. `max` is the absolute hard ceiling in code: a settings file can never go beyond it.
export const runLimitSpecs = {
  maxRoundsCeiling: { min: 1, max: 20, default: 6, label: 'Max rounds ceiling' },
  totalRoundsCeiling: { min: 1, max: 30, default: 10, label: 'Total rounds ceiling' },
  maxReviewers: { min: 1, max: 8, default: 4, label: 'Max reviewers' },
  clarifyMaxTurns: { min: 1, max: 15, default: 5, label: 'Clarify turns' },
  maxModelCalls: { min: 0, max: 500, default: 0, label: 'Model call budget' },
  referenceFilesMax: { min: 1, max: 200, default: 25, label: 'Reference files' },
  referenceContextKiB: { min: 16, max: 4096, default: 256, label: 'Reference context (KiB)' },
  contextKiB: { min: 16, max: 4096, default: 256, label: 'Project notes (KiB)' },
  artifactMaxKiB: { min: 64, max: 8192, default: 1024, label: 'Artifact size (KiB)' },
  // Soft target only: shapes prompt wording and warnings, never blocks a run.
  planTargetKiB: { min: 8, max: 512, default: 48, label: 'Plan target (KiB)' },
};
// Implement-run limits (plan §18). A separate export: not part of runLimitSpecs, so Settings → Limits is untouched.
export const implLimitSpecs = {
  implRoundsCeiling: { min: 1, max: 10, default: 4, label: 'Implement rounds ceiling' },
  implMaxRounds: { min: 1, max: 10, default: 3, label: 'Implement rounds' },
  implGateFixes: { min: 0, max: 5, default: 2, label: 'Gate-fix passes per round' },
  implGateFixCeiling: { min: 0, max: 20, default: 6, label: 'Gate-fix passes per run' },
  implAuthorTimeoutMinutes: { min: 1, max: 180, default: 45, label: 'Implementer timeout (minutes)' },
  checkTimeoutMinutes: { min: 1, max: 120, default: 15, label: 'Check timeout (minutes)' },
  checkOutputKiB: { min: 64, max: 8192, default: 1024, label: 'Check log size (KiB)' },
  reviewInputKiB: { min: 64, max: 4096, default: 512, label: 'Review request size (KiB)' },
  promptLogKiB: { min: 4, max: 256, default: 32, label: 'Log tails in reviews (KiB)' },
  diffMaxFiles: { min: 10, max: 2000, default: 300, label: 'Diff file limit' },
};
export const implCaps = { readAllow: 20, canaries: 50 };

export function defaultImplementation() {
  return {
    enabled: false,
    root: '',
    branchPrefix: 'mba/',
    checkNetwork: 'loopback',
    baseline: true,
    readAllow: [],
    canaries: [],
    limits: Object.fromEntries(Object.entries(implLimitSpecs).map(([key, spec]) => [key, spec.default])),
  };
}

function validateImplementation(input, existing) {
  const value = plainObject(input ?? {}, 'implementation', ['enabled', 'root', 'branchPrefix', 'checkNetwork', 'baseline', 'readAllow', 'canaries', 'limits']);
  const prefix = text(value.branchPrefix ?? 'mba/', 'implementation.branchPrefix', { max: 40 });
  if (!/^[a-z0-9][a-z0-9._-]*\/$/.test(prefix) || prefix.includes('..')) fail('implementation.branchPrefix must look like "mba/".');
  const checkNetwork = value.checkNetwork ?? 'loopback';
  if (!['none', 'loopback', 'full'].includes(checkNetwork)) fail('implementation.checkNetwork must be none, loopback or full.');
  const readAllow = value.readAllow ?? [];
  if (!Array.isArray(readAllow) || readAllow.length > implCaps.readAllow) fail(`implementation.readAllow must be a list of at most ${implCaps.readAllow} paths.`);
  // Canaries are server-owned (recorded by provider-spike/implement-canary): ignore client-supplied canaries on save,
  // while still validating existing (disk) canaries on load.
  const canaries = existing !== undefined ? (existing?.canaries ?? []) : [];
  if (!Array.isArray(canaries) || canaries.length > implCaps.canaries) fail('implementation.canaries is too long.');
  const limitsIn = plainObject(value.limits ?? {}, 'implementation.limits', Object.keys(implLimitSpecs));
  const implLimits = {};
  for (const [key, spec] of Object.entries(implLimitSpecs)) {
    implLimits[key] = integer(limitsIn[key], `implementation.limits.${key}`, spec.min, spec.max, spec.default);
  }
  if (implLimits.implMaxRounds > implLimits.implRoundsCeiling) fail('implementation.limits.implMaxRounds must not exceed implRoundsCeiling.');
  if (implLimits.implGateFixes > implLimits.implGateFixCeiling) fail('implementation.limits.implGateFixes must not exceed implGateFixCeiling.');
  return {
    enabled: bool(value.enabled, 'implementation.enabled', false),
    root: absolutePath(value.root, 'implementation.root'),
    branchPrefix: prefix,
    checkNetwork,
    baseline: bool(value.baseline, 'implementation.baseline', true),
    readAllow: readAllow.map((p, i) => absolutePath(p, `implementation.readAllow[${i}]`, true)),
    canaries: canaries.map((c, i) => {
      plainObject(c, `implementation.canaries[${i}]`, ['cli', 'version', 'profile', 'write', 'read', 'noNetwork', 'at', 'jailRev']);
      const entry = {
        cli: text(c.cli, 'canary cli', { max: 40 }), version: text(c.version, 'canary version', { max: 80 }),
        profile: text(c.profile, 'canary profile', { max: 40 }), write: bool(c.write, 'canary write', false),
        read: bool(c.read, 'canary read', false), noNetwork: bool(c.noNetwork, 'canary noNetwork', false), at: text(c.at, 'canary at', { max: 40 }),
      };
      if (c.jailRev !== undefined) entry.jailRev = integer(c.jailRev, `implementation.canaries[${i}].jailRev`, 1, 10_000, 1);
      return entry;
    }),
    limits: implLimits,
  };
}

// A paused run's budget may be raised by the user up to this many calls in total.
export const runBudgetHardCap = 2000;

export function defaultLimits() {
  return Object.fromEntries(Object.entries(runLimitSpecs).map(([key, spec]) => [key, spec.default]));
}

// All vendor URLs live here. `tokenParam` is the output-limit field name for the OpenAI chat format.
export const API_PRESETS = {
  anthropic: { label: 'Anthropic', format: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  openai: { label: 'OpenAI', format: 'openai', baseUrl: 'https://api.openai.com/v1', tokenParam: 'max_completion_tokens' },
  gemini: { label: 'Google Gemini (OpenAI-compatible)', format: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  openrouter: { label: 'OpenRouter', format: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  deepseek: { label: 'DeepSeek', format: 'openai', baseUrl: 'https://api.deepseek.com/v1' },
  mistral: { label: 'Mistral', format: 'openai', baseUrl: 'https://api.mistral.ai/v1' },
  xai: { label: 'xAI', format: 'openai', baseUrl: 'https://api.x.ai/v1' },
  'custom-openai': { label: 'Custom (OpenAI-compatible)', format: 'openai', baseUrl: '', custom: true },
  'custom-anthropic': { label: 'Custom (Anthropic-compatible)', format: 'anthropic', baseUrl: '', custom: true },
};

export const presetIds = Object.keys(API_PRESETS);

export function builtinDefaults(provider) {
  return {
    enabled: true,
    cliPath: '',
    defaultModel: '',
    defaultEffort: '',
    timeoutMinutes: 15,
    allowLiveRepo: true,
    authMode: 'login',
    apiKeyRef: null,
    apiKeySource: 'stored',
    apiKeyEnv: '',
    baseUrl: '',
    allowTools: [],
    toolApproval: 'block',
  };
}

export function defaultSettings() {
  return {
    providers: Object.fromEntries(builtinProviders.map(name => [name, builtinDefaults(name)])),
    customAgents: [],
    apiProviders: [],
    defaults: { maxRounds: 3, reviewerCount: 3, clarifyDefault: true, toolRestrictions: true, uiLanguage: 'en', translationProvider: '', translationModel: '' },
    limits: defaultLimits(),
    implementation: defaultImplementation(),
  };
}

function fail(message) {
  throw new Error(message);
}

function plainObject(value, label, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`Unknown setting "${key}" in ${label}.`);
  }
  return value;
}

function text(value, label, { max = limits.string, required = false, pattern, patternMessage } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') fail(`${label} must be a string.`);
  const trimmed = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) fail(`${label} contains control characters.`);
  if (Buffer.byteLength(trimmed) > max) fail(`${label} is too long.`);
  if (required && !trimmed) fail(`${label} is required.`);
  if (trimmed && pattern && !pattern.test(trimmed)) fail(patternMessage ?? `${label} is invalid.`);
  return trimmed;
}

function bool(value, label, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(`${label} must be true or false.`);
  return value;
}

export const uiLanguages = ['en', 'my'];
function uiLanguage(value) {
  if (value === undefined || value === null) return 'en';
  if (!uiLanguages.includes(value)) fail(`defaults.uiLanguage must be one of: ${uiLanguages.join(', ')}.`);
  return value;
}

// '' means "use the run's Lead Author provider". Otherwise an existing, enabled provider; never manual.
function translationProvider(value, providers, customAgents, apiProviders) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') fail('defaults.translationProvider must be a string.');
  const invalid = () => fail('defaults.translationProvider must be empty or an enabled provider (not manual).');
  if (builtinProviders.includes(value)) return providers[value].enabled ? value : invalid();
  if (!providerIdPattern.test(value)) return invalid();
  const [kind, id] = value.split(':');
  const found = (kind === 'custom' ? customAgents : apiProviders).find(item => item.id === id);
  return found?.enabled ? value : invalid();
}

function integer(value, label, min, max, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail(`${label} must be a whole number from ${min} to ${max}.`);
  return value;
}

function absolutePath(value, label, required = false) {
  const path = text(value, label, { required });
  if (path && !isAbsolute(path)) fail(`${label} must be an absolute path.`);
  return path;
}

function stringArray(value, label, { placeholders = false } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > limits.args) fail(`${label} must be a list of at most ${limits.args} strings.`);
  return value.map((item, index) => {
    if (typeof item !== 'string') fail(`${label}[${index}] must be a string.`);
    if (/[\u0000-\u001f\u007f]/.test(item)) fail(`${label}[${index}] contains control characters.`);
    if (Buffer.byteLength(item) > limits.string) fail(`${label}[${index}] is too long.`);
    if (placeholders) {
      if (item.includes('{model}') || item.includes('{effort}')) {
        if (item !== '{model}' && item !== '{effort}') {
          fail(`${label}[${index}]: {model} and {effort} must be a whole argument, not part of a longer string.`);
        }
      } else if (/\{[A-Za-z_]+\}/.test(item)) {
        fail(`${label}[${index}]: unknown placeholder. Only {model} and {effort} are supported.`);
      }
    }
    return item;
  });
}

export function validateBaseUrl(raw, { required = true } = {}) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    if (required) fail('Base URL is required.');
    return '';
  }
  if (Buffer.byteLength(value) > 300) fail('Base URL is too long.');
  let url;
  try {
    url = new URL(value);
  } catch {
    fail('Base URL is not a valid URL.');
  }
  if (url.username || url.password) fail('Base URL must not contain credentials.');
  if (url.search || url.hash) fail('Base URL must not contain a query string or fragment.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    fail('Base URL must use https (http is allowed only for localhost, 127.0.0.1, or [::1]).');
  }
  return value.replace(/\/+$/, '') || value;
}

export function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

export function isLocalBaseUrl(baseUrl) {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** Hash of everything that decides what gets executed; a change invalidates the user's confirmation. */
export function commandHash(agent) {
  return createHash('sha256')
    .update(JSON.stringify([
      agent.executable,
      agent.versionArgs ?? [],
      agent.args ?? [],
      agent.input,
      agent.output,
      agent.finalField ?? '',
    ]))
    .digest('hex');
}

export function resolveCommand(agent) {
  return [agent.executable, ...(agent.args ?? [])];
}

const providerKeys = ['enabled', 'cliPath', 'defaultModel', 'defaultEffort', 'timeoutMinutes', 'allowLiveRepo', 'authMode', 'apiKeyRef', 'apiKeySource', 'apiKeyEnv', 'baseUrl', 'allowTools', 'toolApproval'];
const customKeys = ['id', 'name', 'executable', 'versionArgs', 'args', 'input', 'output', 'finalField', 'timeoutMinutes', 'enabled', 'confirmedCommandHash'];
const apiKeys = ['id', 'name', 'preset', 'format', 'baseUrl', 'apiKey', 'apiKeySource', 'apiKeyEnv', 'models', 'defaultModel', 'maxOutputTokens', 'timeoutMinutes', 'enabled', 'confirmedHost'];

function validateBuiltin(name, input, registry) {
  const label = `providers.${name}`;
  plainObject(input, label, providerKeys);
  const base = builtinDefaults(name);
  const model = text(input.defaultModel ?? base.defaultModel, `${label}.defaultModel`, {
    max: 120,
    pattern: modelPattern,
    patternMessage: `${label}.defaultModel is not a valid model identifier.`,
  });
  const effort = text(input.defaultEffort ?? '', `${label}.defaultEffort`, { max: 20 });
  if (effort && !validEfforts.includes(effort)) fail(`${label}.defaultEffort is not a valid effort.`);
  const authMode = input.authMode ?? 'login';
  if (!['login', 'apiKey'].includes(authMode)) fail(`${label}.authMode must be "login" or "apiKey".`);
  if (name === 'agy' && authMode !== 'login') fail('Antigravity (agy) supports login mode only.');
  const apiKeyRef = input.apiKeyRef ?? null;
  if (apiKeyRef !== null) {
    if (typeof apiKeyRef !== 'string' || !refPattern.test(apiKeyRef)) fail(`${label}.apiKeyRef is invalid.`);
    if (!registry.has(apiKeyRef)) fail(`${label}.apiKeyRef refers to an unknown stored secret.`);
  }
  const { apiKeySource, apiKeyEnv } = keySource(input, builtinEnvDefaults[name], label);
  const toolApproval = input.toolApproval ?? 'block';
  if (!['block', 'ask'].includes(toolApproval)) fail(`${label}.toolApproval must be "block" or "ask".`);
  if (toolApproval === 'ask' && name !== 'claude') fail(`${label}.toolApproval "ask" is available for Claude Code only.`);
  let allowTools = [];
  try {
    allowTools = validateAllowTools(name, input.allowTools);
  } catch (error) {
    fail(`${label}.allowTools: ${error.message}`);
  }
  return {
    enabled: bool(input.enabled, `${label}.enabled`, true),
    allowTools,
    toolApproval,
    cliPath: absolutePath(input.cliPath, `${label}.cliPath`),
    defaultModel: model,
    defaultEffort: effort,
    timeoutMinutes: integer(input.timeoutMinutes, `${label}.timeoutMinutes`, 1, 60, 15),
    allowLiveRepo: bool(input.allowLiveRepo, `${label}.allowLiveRepo`, true),
    authMode,
    apiKeyRef,
    apiKeySource,
    apiKeyEnv,
    baseUrl: validateBaseUrl(input.baseUrl ?? '', { required: false }),
  };
}

/** Key source: "stored" (secret store) or "env" (a variable of the MBA server's environment, by name only). */
function keySource(input, fallbackName, label) {
  const apiKeySource = input.apiKeySource ?? 'stored';
  if (!keySources.includes(apiKeySource)) fail(`${label}.apiKeySource must be "stored" or "env".`);
  let apiKeyEnv = '';
  const raw = typeof input.apiKeyEnv === 'string' ? input.apiKeyEnv.trim() : input.apiKeyEnv;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') fail(`${label}.apiKeyEnv must be a string.`);
  if (apiKeySource === 'env' || raw) {
    try {
      apiKeyEnv = normalizeEnvName(raw, apiKeySource === 'env' ? fallbackName : '', `${label}.apiKeyEnv`);
    } catch (error) {
      fail(error.message);
    }
  }
  return { apiKeySource, apiKeyEnv };
}

function validateCustom(input, index, existingById) {
  const label = `customAgents[${index}]`;
  plainObject(input, label, customKeys);
  const id = text(input.id, `${label}.id`, { required: true, max: 32, pattern: idPattern, patternMessage: `${label}.id must be lowercase letters, digits, "-" or "_".` });
  const inputMode = input.input ?? 'stdin-text';
  const outputMode = input.output ?? 'stdout-text';
  if (!['stdin-text', 'stdin-json'].includes(inputMode)) fail(`${label}.input must be "stdin-text" or "stdin-json".`);
  if (!['stdout-text', 'jsonl'].includes(outputMode)) fail(`${label}.output must be "stdout-text" or "jsonl".`);
  const finalField = text(input.finalField ?? '', `${label}.finalField`, { max: 120 });
  if (outputMode === 'jsonl') {
    if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(finalField)) fail(`${label}.finalField must be a dot path such as "result.response".`);
    if (finalField.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) fail(`${label}.finalField is not allowed.`);
  } else if (finalField) {
    fail(`${label}.finalField applies only to jsonl output.`);
  }
  const agent = {
    id,
    name: text(input.name, `${label}.name`, { required: true, max: limits.name }),
    executable: absolutePath(input.executable, `${label}.executable`, true),
    versionArgs: stringArray(input.versionArgs, `${label}.versionArgs`),
    args: stringArray(input.args, `${label}.args`, { placeholders: true }),
    input: inputMode,
    output: outputMode,
    finalField,
    timeoutMinutes: integer(input.timeoutMinutes, `${label}.timeoutMinutes`, 1, 60, 15),
    enabled: bool(input.enabled, `${label}.enabled`, true),
    // Never taken from the client: carried over from the stored entry (or set by /api/settings/confirm).
    confirmedCommandHash: existingById.get(id)?.confirmedCommandHash ?? null,
  };
  return agent;
}

function validateApi(input, index, existingById, registry) {
  const label = `apiProviders[${index}]`;
  plainObject(input, label, apiKeys);
  const id = text(input.id, `${label}.id`, { required: true, max: 32, pattern: idPattern, patternMessage: `${label}.id must be lowercase letters, digits, "-" or "_".` });
  const preset = input.preset;
  if (!presetIds.includes(preset)) fail(`${label}.preset is not a known vendor preset.`);
  const presetDef = API_PRESETS[preset];
  const format = input.format ?? presetDef.format;
  if (!['openai', 'anthropic'].includes(format)) fail(`${label}.format must be "openai" or "anthropic".`);
  if (!presetDef.custom && format !== presetDef.format) fail(`${label}.format does not match the ${presetDef.label} preset.`);
  const baseUrl = validateBaseUrl(input.baseUrl || presetDef.baseUrl, { required: true });
  let apiKey = null;
  if (input.apiKey !== undefined && input.apiKey !== null) {
    plainObject(input.apiKey, `${label}.apiKey`, ['ref', 'last4']);
    const ref = input.apiKey.ref;
    if (typeof ref !== 'string' || !refPattern.test(ref)) fail(`${label}.apiKey.ref is invalid.`);
    const known = registry.get(ref);
    if (!known) fail(`${label}.apiKey.ref refers to an unknown stored secret.`);
    apiKey = { ref, last4: known.last4 };
  }
  const { apiKeySource, apiKeyEnv } = keySource(input, presetEnvDefaults[preset], label);
  let models = [];
  if (input.models !== undefined) {
    if (!Array.isArray(input.models) || input.models.length > limits.models) fail(`${label}.models is too long.`);
    models = [...new Set(input.models.map(model => {
      if (typeof model !== 'string' || !modelPattern.test(model)) fail(`${label}.models contains an invalid model id.`);
      return model;
    }))];
  }
  const defaultModel = text(input.defaultModel ?? '', `${label}.defaultModel`, {
    max: 120,
    pattern: modelPattern,
    patternMessage: `${label}.defaultModel is not a valid model identifier.`,
  });
  return {
    id,
    name: text(input.name, `${label}.name`, { required: true, max: limits.name }),
    preset,
    format,
    baseUrl,
    apiKey,
    apiKeySource,
    apiKeyEnv,
    models,
    defaultModel,
    maxOutputTokens: integer(
      input.maxOutputTokens, `${label}.maxOutputTokens`,
      limits.maxOutputTokens.min, limits.maxOutputTokens.max, limits.maxOutputTokens.default,
    ),
    timeoutMinutes: integer(input.timeoutMinutes, `${label}.timeoutMinutes`, 1, 60, 15),
    enabled: bool(input.enabled, `${label}.enabled`, true),
    confirmedHost: existingById.get(id)?.confirmedHost ?? null,
  };
}

/**
 * Strict validation. `secrets` is the server-owned registry ([{ref,last4,createdAt}]);
 * `existing` supplies server-owned confirmation fields. Returns a normalized settings object.
 */
export function validateSettings(input, { secrets = [], existing = defaultSettings() } = {}) {
  plainObject(input, 'settings', ['providers', 'customAgents', 'apiProviders', 'defaults', 'limits', 'implementation']);
  const registry = new Map(secrets.map(entry => [entry.ref, entry]));
  const registryHas = { has: ref => registry.has(ref), get: ref => registry.get(ref) };
  const providersInput = input.providers ?? {};
  plainObject(providersInput, 'providers', builtinProviders);
  const providers = {};
  for (const name of builtinProviders) {
    providers[name] = validateBuiltin(name, providersInput[name] ?? {}, registryHas);
  }

  const customInput = input.customAgents ?? [];
  if (!Array.isArray(customInput) || customInput.length > limits.customAgents) fail(`customAgents must be a list of at most ${limits.customAgents} entries.`);
  const customById = new Map((existing.customAgents ?? []).map(agent => [agent.id, agent]));
  const customAgents = customInput.map((agent, index) => validateCustom(agent, index, customById));

  const apiInput = input.apiProviders ?? [];
  if (!Array.isArray(apiInput) || apiInput.length > limits.apiProviders) fail(`apiProviders must be a list of at most ${limits.apiProviders} entries.`);
  const apiById = new Map((existing.apiProviders ?? []).map(entry => [entry.id, entry]));
  const apiProviders = apiInput.map((entry, index) => validateApi(entry, index, apiById, registryHas));

  for (const list of [customAgents, apiProviders]) {
    const seen = new Set();
    for (const entry of list) {
      if (seen.has(entry.id)) fail(`Duplicate id "${entry.id}".`);
      seen.add(entry.id);
    }
  }

  const limitsInput = plainObject(input.limits ?? {}, 'limits', Object.keys(runLimitSpecs));
  const runLimits = {};
  for (const [key, spec] of Object.entries(runLimitSpecs)) {
    runLimits[key] = integer(limitsInput[key], `limits.${key}`, spec.min, spec.max, spec.default);
  }
  if (runLimits.totalRoundsCeiling < runLimits.maxRoundsCeiling) {
    fail(`limits.totalRoundsCeiling (${runLimits.totalRoundsCeiling}) must be at least limits.maxRoundsCeiling (${runLimits.maxRoundsCeiling}).`);
  }

  const defaultsInput = plainObject(input.defaults ?? {}, 'defaults', ['maxRounds', 'reviewerCount', 'clarifyDefault', 'toolRestrictions', 'uiLanguage', 'translationProvider', 'translationModel']);
  const defaults = {
    maxRounds: integer(defaultsInput.maxRounds, 'defaults.maxRounds', 1, runLimits.maxRoundsCeiling, Math.min(3, runLimits.maxRoundsCeiling)),
    reviewerCount: integer(defaultsInput.reviewerCount, 'defaults.reviewerCount', 1, runLimits.maxReviewers, Math.min(2, runLimits.maxReviewers)),
    clarifyDefault: bool(defaultsInput.clarifyDefault, 'defaults.clarifyDefault', true),
    toolRestrictions: bool(defaultsInput.toolRestrictions, 'defaults.toolRestrictions', true),
    uiLanguage: uiLanguage(defaultsInput.uiLanguage),
    translationProvider: translationProvider(defaultsInput.translationProvider, providers, customAgents, apiProviders),
    translationModel: text(defaultsInput.translationModel, 'defaults.translationModel', {
      max: 120,
      pattern: modelPattern,
      patternMessage: 'defaults.translationModel is not a valid model identifier.',
    }),
  };
  const implementation = validateImplementation(input.implementation, existing?.implementation);
  return { providers, customAgents, apiProviders, defaults, limits: runLimits, implementation };
}

export const runTimeoutBounds = { min: 1, max: 60 };

/**
 * Validates the per-run "Run settings" overrides sent with POST /api/runs against the configured
 * ceilings (Settings -> Limits). Returns a normalized object holding only the keys that were supplied,
 * or undefined when none were. Throws a user-facing error otherwise.
 */
export function validateRunOverrides(input, limits = defaultLimits()) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) fail('Run settings must be an object.');
  const allowed = ['timeoutMinutes', 'liveRepo', 'referenceFilesMax', 'referenceContextKiB', 'allowTools', 'askTools', 'toolRestrictions', 'changePackage', 'digest', 'resumeReviewers'];
  for (const key of Object.keys(input)) if (!allowed.includes(key)) fail(`Unknown run setting "${key}".`);
  const out = {};
  const whole = (key, min, max, hint) => {
    const value = input[key];
    if (value === undefined || value === null || value === '') return;
    if (!Number.isInteger(value) || value < min || value > max) fail(`${hint} must be a whole number from ${min} to ${max}.`);
    out[key] = value;
  };
  whole('timeoutMinutes', runTimeoutBounds.min, runTimeoutBounds.max, 'Per-run timeout (minutes)');
  whole('referenceFilesMax', 1, limits.referenceFilesMax, 'Reference files for this run (ceiling from Settings → Limits)');
  whole('referenceContextKiB', runLimitSpecs.referenceContextKiB.min,
    limits.referenceContextKiB, 'Reference context KiB for this run (ceiling from Settings → Limits)');
  if (input.liveRepo !== undefined && input.liveRepo !== null) {
    if (typeof input.liveRepo !== 'boolean') fail('Live repo access must be true or false.');
    out.liveRepo = input.liveRepo;
  }
  if (input.allowTools !== undefined && input.allowTools !== null) {
    if (!Array.isArray(input.allowTools) || input.allowTools.length > 16) fail('Allowed tools must be a list of tool names.');
    const names = [];
    for (const name of input.allowTools) {
      if (typeof name !== 'string' || !allToolNames.includes(name)) {
        fail(`"${String(name).slice(0, 40)}" is not a known tool. Choose from: ${allToolNames.join(', ')}.`);
      }
      if (!names.includes(name)) names.push(name);
    }
    out.allowTools = names;
  }
  if (input.askTools !== undefined && input.askTools !== null) {
    if (typeof input.askTools !== 'boolean') fail('Ask before blocked tools must be true or false.');
    out.askTools = input.askTools;
  }
  if (input.toolRestrictions !== undefined && input.toolRestrictions !== null) {
    if (typeof input.toolRestrictions !== 'boolean') fail('Tool restrictions must be true or false.');
    out.toolRestrictions = input.toolRestrictions;
  }
  // Gated experiments (both off unless a run asks for them; see plans/context-window-plan.md Phases 4 and 5).
  for (const [key, label] of [['changePackage', 'Reviewer change package'], ['digest', 'Repository digest'], ['resumeReviewers', 'Resume reviewer sessions']]) {
    if (input[key] === undefined || input[key] === null) continue;
    if (typeof input[key] !== 'boolean') fail(`${label} must be true or false.`);
    if (input[key]) out[key] = true;
  }
  return Object.keys(out).length ? out : undefined;
}

async function atomicWrite(file, content) {
  const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export { atomicWrite };

// Downgrade safety (§18): the implementation block is omitted while it equals its defaults; the first write that
// includes it makes a one-time copy settings.json.pre-implementation (mode 0600).
function serializeSettings(settings, secrets) {
  const { implementation, ...rest } = settings;
  const isDefault = JSON.stringify(implementation ?? defaultImplementation()) === JSON.stringify(defaultImplementation());
  return { content: JSON.stringify({ version: 1, ...rest, ...(isDefault ? {} : { implementation }), secrets }, null, 2) + '\n', withImpl: !isDefault };
}

async function writeSettingsFile(file, settings, secrets) {
  const { content, withImpl } = serializeSettings(settings, secrets);
  if (withImpl) {
    const backup = file + '.pre-implementation';
    try {
      const previous = await readFile(file, 'utf8');
      if (!/"implementation"\s*:/.test(previous)) await writeFile(backup, previous, { mode: 0o600, flag: 'wx' }).catch(() => {});
    } catch {}
  }
  await atomicWrite(file, content);
}

/** File-backed store. `get()` is synchronous after `load()`; writes are serialized. */
export function createSettingsStore({ dataDir }) {
  const file = join(dataDir, 'settings.json');
  let settings = defaultSettings();
  let secrets = [];
  let warning;
  let chain = Promise.resolve();

  const serialize = fn => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  return {
    file,
    async load() {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      let raw;
      try {
        raw = await readFile(file, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      try {
        const parsed = JSON.parse(raw);
        const { version, secrets: storedSecrets, ...rest } = parsed;
        const registry = [];
        for (const entry of Array.isArray(storedSecrets) ? storedSecrets : []) {
          if (entry && refPattern.test(entry.ref) && typeof entry.last4 === 'string' && entry.last4.length <= 4) {
            registry.push({ ref: entry.ref, last4: entry.last4, createdAt: String(entry.createdAt ?? '') });
          }
        }
        const validated = validateSettings(rest, { secrets: registry, existing: rest });
        // validateSettings carries confirmations from `existing`; here existing === stored.
        settings = validated;
        secrets = registry;
      } catch {
        warning = 'settings.json was invalid and has been moved to settings.json.bad; defaults are in use.';
        await rename(file, file + '.bad').catch(() => {});
        settings = defaultSettings();
        secrets = [];
      }
    },
    get: () => structuredClone(settings),
    secrets: () => structuredClone(secrets),
    warning: () => warning,
    save(input) {
      return serialize(async () => {
        const next = validateSettings(input, { secrets, existing: settings });
        await writeSettingsFile(file, next, secrets);
        settings = next;
        return structuredClone(settings);
      });
    },
    /** Server-side mutation of already-validated state (confirmations, model cache, secret registry). */
    mutate(fn) {
      return serialize(async () => {
        const draft = structuredClone({ settings, secrets });
        const result = fn(draft);
        await writeSettingsFile(file, draft.settings, draft.secrets);
        settings = draft.settings;
        secrets = draft.secrets;
        return result;
      });
    },
  };
}

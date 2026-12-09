import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { buildRequest, runApiProvider } from './api-provider.js';
import { providerNames as basicNames } from './consensus.js';
import { runCustomAgent } from './custom-agent.js';
import { discover, runProvider } from './providers.js';
import { assertCapability, checkCapability, providerCapability } from './platform.js';
import { missingEnvMessage, readEnvKey } from './env-keys.js';
import {
  API_PRESETS,
  builtinProviders,
  commandHash,
  hostOf,
  isLocalBaseUrl,
  providerIdPattern,
  resolveCommand,
} from './settings.js';

const providerNames = basicNames;

export function parseProviderId(id) {
  if (typeof id !== 'string') return null;
  if (builtinProviders.includes(id) || id === 'manual') return { kind: id === 'manual' ? 'manual' : 'builtin', key: id };
  if (providerIdPattern.test(id)) {
    const [kind, key] = id.split(':');
    return { kind, key };
  }
  return null;
}

export function isUnverifiedApi(entry) {
  return Boolean(API_PRESETS[entry.preset]?.custom);
}

/**
 * Resolves provider ids against persisted settings. Owns: validation (`check`), display names,
 * live-repo eligibility, discovery listing, and the adapter the Runner calls for each model call.
 * Secrets are read here, just before a call, and handed only to that call.
 */
export function createAgentRegistry({
  settings,
  secrets,
  fetchImpl = globalThis.fetch,
  builtinRunner = runProvider,
  customRunner = runCustomAgent,
  apiRunner = runApiProvider,
  discoverImpl = discover,
  platform = process.platform,
  env = process.env,
}) {
  const cfg = () => settings.get();

  function entry(id) {
    const parsed = parseProviderId(id);
    if (!parsed) throw new Error('Unknown provider.');
    const current = cfg();
    if (parsed.kind === 'manual') return { parsed };
    if (parsed.kind === 'builtin') return { parsed, config: current.providers[parsed.key] };
    const list = parsed.kind === 'custom' ? current.customAgents : current.apiProviders;
    const config = list.find(item => item.id === parsed.key);
    if (!config) throw new Error('Unknown provider.');
    return { parsed, config };
  }

  /** Throws a user-facing error when the provider cannot be used for a run. */
  function check(id) {
    const { parsed, config } = entry(id);
    // Platform capability gate (plan §1): same code and reason for the UI, the API and the bridge.
    assertCapability(providerCapability(id), { platform, provider: id });
    if (parsed.kind === 'manual') return;
    if (!config.enabled) throw new Error(`${name(id)} is disabled in Settings.`);
    if (parsed.kind === 'custom' && config.confirmedCommandHash !== commandHash(config)) {
      throw new Error(`${config.name} is an unverified custom agent. Review and confirm its exact command in Settings before using it.`);
    }
    if (parsed.kind === 'api' && config.confirmedHost !== hostOf(config.baseUrl)) {
      throw new Error(`Confirm in Settings that plan content may be sent to ${hostOf(config.baseUrl)} before using ${config.name}.`);
    }
  }

  function name(id) {
    try {
      const { parsed, config } = entry(id);
      if (parsed.kind === 'builtin' || parsed.kind === 'manual') return providerNames[parsed.key];
      return config.name;
    } catch {
      return providerNames[id] ?? String(id);
    }
  }

  /** Only enabled built-in CLIs with allowLiveRepo may see the live repository. */
  function liveAllowed(id) {
    try {
      if (!checkCapability('live-repo-read', { platform }).allowed) return false;
      const { parsed, config } = entry(id);
      return parsed.kind === 'builtin' && Boolean(config.allowLiveRepo);
    } catch {
      return false;
    }
  }

  function perToken(id) {
    try {
      const { parsed, config } = entry(id);
      if (parsed.kind === 'api') return true;
      return parsed.kind === 'builtin' && config.authMode === 'apiKey';
    } catch {
      return false;
    }
  }

  function vendorEnv(provider, config, apiKey) {
    if (provider === 'claude') {
      return { ANTHROPIC_API_KEY: apiKey, ...(config.baseUrl ? { ANTHROPIC_BASE_URL: config.baseUrl } : {}) };
    }
    if (provider === 'codex') {
      return { OPENAI_API_KEY: apiKey, ...(config.baseUrl ? { OPENAI_BASE_URL: config.baseUrl } : {}) };
    }
    return undefined;
  }

  // A per-run timeout (Run settings) overrides the provider's configured timeout for this call only.
  const withTimeout = (config, options) =>
    options.timeoutMinutes ? { ...config, timeoutMinutes: options.timeoutMinutes } : config;

  async function adapter(id, options = {}) {
    // Implement-run refusals that depend only on the provider kind come first (plan §5.1): never reached a launch path.
    const kind = parseProviderId(id)?.kind;
    if (options.implementRun && kind === 'custom') return { state: 'failed', message: 'Custom agents take no part in implement runs.' };
    if (options.implementWorkspace && kind && kind !== 'builtin') return { state: 'failed', message: 'Only a built-in CLI can implement.' };
    let resolved;
    try {
      check(id);
      resolved = entry(id);
    } catch (error) {
      return { state: 'failed', message: error.message, ...(error.payload?.code ? { code: error.payload.code } : {}) };
    }
    const { parsed, config } = resolved;
    // Implement-run calls (plan §5.1, §9.5): custom agents take no part; only built-in CLIs may write a workspace.
    if (options.implementRun && parsed.kind === 'custom') {
      return { state: 'failed', message: 'Custom agents take no part in implement runs.' };
    }
    if (options.implementWorkspace && parsed.kind !== 'builtin') {
      return { state: 'failed', message: 'Only a built-in CLI can implement.' };
    }
    // A built-in CLI reads only through the enclosed profile in an implement run (or writes its own workspace).
    if (options.implementRun && parsed.kind === 'builtin' && !options.implementWorkspace && !['diff-review', 'folder-review'].includes(options.profile)) {
      return { state: 'failed', message: 'Implement-run calls to a built-in CLI must use the enclosed review profile.' };
    }
    // The write profile is only for the workspace implementer, never for a reviewer or translator.
    if (options.profile === 'write' && !options.implementWorkspace) {
      return { state: 'failed', message: 'The write profile is only used by the workspace implementer.' };
    }
    if (parsed.kind === 'builtin') {
      let extraEnv;
      if (config.authMode === 'apiKey') {
        let apiKey;
        if (config.apiKeySource === 'env') {
          apiKey = readEnvKey(config.apiKeyEnv, { env, platform });
          if (!apiKey) return { state: 'failed', code: 'api-key-env-missing', message: missingEnvMessage(config.apiKeyEnv, name(id)) };
        } else {
          apiKey = config.apiKeyRef ? await secrets.get(config.apiKeyRef).catch(() => null) : null;
          if (!apiKey) return { state: 'failed', message: `No API key is stored for ${name(id)}. Add one in Settings.` };
        }
        extraEnv = vendorEnv(parsed.key, config, apiKey);
      }
      return builtinRunner(parsed.key, {
        ...options,
        model: options.model || config.defaultModel || undefined,
        effort: options.effort || config.defaultEffort || undefined,
        // The implement workspace is an app-owned copy, not the user's repo, so allowLiveRepo does not apply to it.
        liveReadOnly: Boolean(options.liveReadOnly) && (config.allowLiveRepo || options.implementWorkspace === true),
        cliPath: config.cliPath || undefined,
        timeoutMinutes: options.timeoutMinutes ?? config.timeoutMinutes,
        extraEnv,
      });
    }
    if (parsed.kind === 'custom') {
      return customRunner(withTimeout(config, options), { ...options, liveReadOnly: false });
    }
    if (parsed.kind === 'api') {
      let apiKey = null;
      if (config.apiKeySource === 'env') {
        apiKey = readEnvKey(config.apiKeyEnv, { env, platform });
        if (!apiKey && !isLocalBaseUrl(config.baseUrl)) return { state: 'failed', code: 'api-key-env-missing', message: missingEnvMessage(config.apiKeyEnv, config.name) };
      } else if (config.apiKey?.ref) {
        apiKey = await secrets.get(config.apiKey.ref).catch(() => null);
        if (!apiKey) return { state: 'failed', message: `The stored API key for ${config.name} is missing. Add it again in Settings.` };
      } else if (!isLocalBaseUrl(config.baseUrl)) {
        return { state: 'failed', message: `No API key is stored for ${config.name}. Add one in Settings.` };
      }
      return apiRunner(withTimeout(config, options), { ...options, apiKey, fetchImpl });
    }
    return { state: 'failed', message: 'Unknown provider.' };
  }

  /**
   * Disclosure fingerprint (§9.5) from the same resolved settings entry the adapter launches with: the full request
   * URL for API providers; provider, auth mode, endpoint and executable for built-in CLIs.
   */
  function recipient(id) {
    const parsed = parseProviderId(id);
    if (!parsed) return { kind: 'unknown', provider: String(id) };
    if (parsed.kind === 'manual') return { kind: 'manual', provider: 'manual' };
    let config;
    try { ({ config } = entry(id)); } catch { return { kind: parsed.kind, provider: id, missing: true }; }
    if (parsed.kind === 'api') {
      return { kind: 'api', provider: id, endpoint: buildRequest(config, { prompt: '', model: config.defaultModel || 'model' }).url };
    }
    if (parsed.kind === 'custom') return { kind: 'custom', provider: id, executable: config.executable };
    const executable = config.cliPath || process.env['COMMAND_CENTER_' + parsed.key.toUpperCase() + '_PATH'] || `${parsed.key} (from PATH)`;
    if (config.authMode === 'apiKey') {
      return { kind: 'builtin', provider: id, authMode: 'apiKey', endpoint: config.baseUrl ? config.baseUrl.replace(/\/+$/, '') : 'vendor default', executable };
    }
    return { kind: 'builtin', provider: id, authMode: 'login', executable,
      endpoint: "vendor as configured in this CLI's own login and settings; MBA cannot verify a custom endpoint there" };
  }

  async function exists(path) {
    try {
      await access(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** Payload for GET /api/providers. Never spawns custom executables or calls vendor APIs. */
  async function list() {
    const current = cfg();
    const out = [];
    for (const provider of builtinProviders) {
      const config = current.providers[provider];
      if (!config.enabled) continue;
      const { binary, path: _path, ...status } = await discoverImpl(provider, undefined, { cliPath: config.cliPath || undefined });
      const apiMode = config.authMode === 'apiKey';
      out.push({
        ...status,
        name: providerNames[provider],
        kind: 'builtin',
        perToken: apiMode,
        authMode: config.authMode,
        liveRepo: config.allowLiveRepo,
        settingsDefaultModel: config.defaultModel || undefined,
        settingsDefaultEffort: config.defaultEffort || undefined,
        ...(apiMode && config.apiKeySource !== 'env' && !config.apiKeyRef
          ? { status: 'setup-required', message: 'API key mode is selected but no key is stored. Add one in Settings.' }
          : {}),
        ...(apiMode && config.apiKeySource === 'env' && !readEnvKey(config.apiKeyEnv, { env, platform })
          ? { status: 'setup-required', message: missingEnvMessage(config.apiKeyEnv, providerNames[provider]) }
          : {}),
      });
    }
    for (const agent of current.customAgents) {
      if (!agent.enabled) continue;
      const runnable = isAbsolute(agent.executable) && await exists(agent.executable);
      const confirmed = agent.confirmedCommandHash === commandHash(agent);
      out.push({
        provider: `custom:${agent.id}`,
        name: agent.name,
        kind: 'custom',
        unverified: true,
        confirmed,
        status: runnable ? 'ready' : 'setup-required',
        message: runnable ? (confirmed ? undefined : 'Command not confirmed yet. Confirm it in Settings before use.') : 'Executable is not available.',
        command: resolveCommand(agent),
        usesModel: agent.args.includes('{model}'),
        usesEffort: agent.args.includes('{effort}'),
        liveRepo: false,
        perToken: false,
        models: [],
      });
    }
    for (const api of current.apiProviders) {
      if (!api.enabled) continue;
      const fromEnv = api.apiKeySource === 'env';
      const keyed = (fromEnv ? Boolean(readEnvKey(api.apiKeyEnv, { env, platform })) : Boolean(api.apiKey)) || isLocalBaseUrl(api.baseUrl);
      const host = hostOf(api.baseUrl);
      const confirmed = api.confirmedHost === host;
      out.push({
        provider: `api:${api.id}`,
        name: api.name,
        kind: 'api',
        unverified: isUnverifiedApi(api),
        confirmed,
        host,
        status: keyed ? 'ready' : 'setup-required',
        message: keyed ? (confirmed ? undefined : `Confirm in Settings that plan content may be sent to ${host}.`) : fromEnv ? missingEnvMessage(api.apiKeyEnv, api.name) : 'No API key stored.',
        models: api.models.map(id => ({ id, label: id, group: 'main' })),
        defaultModel: api.defaultModel || undefined,
        liveRepo: false,
        perToken: true,
      });
    }
    out.push({ provider: 'manual', name: 'Paste Markdown', kind: 'manual', status: 'ready', models: [] });
    // Custom and API rows carry the platform denial too; built-in rows already got it from discovery.
    return out.map(item => {
      if (item.kind !== 'custom' && item.kind !== 'api') return item;
      const gate = checkCapability(providerCapability(item.provider), { platform, provider: item.provider });
      return gate.allowed ? item : { ...item, status: gate.code, code: gate.code, reason: gate.reason, message: gate.reason };
    });
  }

  const builtinConfig = id => {
    try {
      const { parsed, config } = entry(id);
      return parsed.kind === 'builtin' ? config : undefined;
    } catch {
      return undefined;
    }
  };

  const hooks = {
    allowTools: id => builtinConfig(id)?.allowTools ?? [],
    toolApproval: id => builtinConfig(id)?.toolApproval ?? 'block',
    timeoutMinutes: id => builtinConfig(id)?.timeoutMinutes,
    toolRestrictions: () => cfg().defaults.toolRestrictions !== false,
    check,
    name,
    liveAllowed,
    perToken,
    defaultMaxRounds: () => cfg().defaults.maxRounds,
    limits: () => cfg().limits,
  };

  return { check, name, liveAllowed, perToken, adapter, list, hooks, entry, recipient };
}

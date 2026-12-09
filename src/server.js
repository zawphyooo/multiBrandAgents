import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportMarkdown, linkWorkspace, linkWorkspaces, listLocal, readLocal } from './local-files.js';
import { suggestPrompts } from './suggest.js';
import { createAgentRegistry } from './agents.js';
import { listApiModels } from './api-provider.js';
import { discover, loginShellDirs, probeBuiltin, probeCustom, setMaxFrame } from './providers.js';
import { tmpdir } from 'node:os';
import { runBlobRefs } from './blobs.js';
import { folderGraph, runGraph } from './git-graph.js';
import { jailAvailable } from './jail.js';
import { assertCapability, capabilityMatrix, envGet } from './platform.js';
import { Runner } from './runner.js';
import { createTranslator } from './translate.js';
import { assertValue, createSecretStore, last4Of, newRef } from './secrets.js';
import { envKeyStatuses, buildPrerequisites } from './prerequisites.js';
import { builtinEnvDefaults, missingEnvMessage, presetEnvDefaults, readEnvKey } from './env-keys.js';
import { configureLauncher } from './win-launcher.js';
import { openBrowser, wantsBrowser } from './open-browser.js';
import { challengePattern, identityProof, removeInstanceFile, sessionCookieName, writeInstanceFile } from './instance.js';
import {
  API_PRESETS,
  builtinProviders,
  commandHash,
  hostOf,
  isLocalBaseUrl,
  refPattern,
  resolveCommand,
  createSettingsStore,
  runBudgetHardCap,
  runLimitSpecs,
  implLimitSpecs,
  validateRunOverrides,
} from './settings.js';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/confirm-dialog.js': ['confirm-dialog.js', 'application/javascript; charset=utf-8'],
  '/markdown-diff.js': ['markdown-diff.js', 'application/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'application/javascript; charset=utf-8'],
  '/estimate.js': ['estimate.js', 'application/javascript; charset=utf-8'],
  '/unresolved.js': ['unresolved.js', 'application/javascript; charset=utf-8'],
  '/boot-check.js': ['boot-check.js', 'application/javascript; charset=utf-8'],
  '/flow-model.js': ['flow-model.js', 'application/javascript; charset=utf-8'],
  '/flow-layout.js': ['flow-layout.js', 'application/javascript; charset=utf-8'],
  '/flow-viewport.js': ['flow-viewport.js', 'application/javascript; charset=utf-8'],
  '/flow-view.js': ['flow-view.js', 'application/javascript; charset=utf-8'],
  '/flow-telemetry.js': ['flow-telemetry.js', 'application/javascript; charset=utf-8'],
  '/impl-model.js': ['impl-model.js', 'application/javascript; charset=utf-8'],
  '/impl-view.js': ['impl-view.js', 'application/javascript; charset=utf-8'],
  '/git-graph-layout.js': ['git-graph-layout.js', 'application/javascript; charset=utf-8'],
  '/git-graph-view.js': ['git-graph-view.js', 'application/javascript; charset=utf-8'],
  '/folders.js': ['folders.js', 'application/javascript; charset=utf-8'],
  '/run-settings.js': ['run-settings.js', 'application/javascript; charset=utf-8'],
  '/run-preview.js': ['run-preview.js', 'application/javascript; charset=utf-8'],
  '/prereq-view.js': ['prereq-view.js', 'application/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'application/javascript; charset=utf-8'],
  '/session.js': ['session.js', 'application/javascript; charset=utf-8'],
  '/brand.svg': ['brand.svg', 'image/svg+xml'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const baseRequest = 2 * 1024 * 1024;
export const LAUNCH_TICKET_TTL_MS = 10 * 60 * 1000;
const token = () => randomBytes(32).toString('base64url');

function same(a, b) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request, maxRequest = baseRequest) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new Error('JSON body required.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxRequest) throw new Error(`Request exceeds ${Math.round(maxRequest / 1024 / 1024)} MiB.`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    // Deliberately generic: V8's parse error text can quote part of the body (which may hold a secret).
    throw new Error('Request body is not valid JSON.');
  }
}

function resolveExportContent(run, input) {
  const kind = input.kind ?? 'settled-plan';
  if (kind === 'settled-plan') {
    const plan = run.consensus?.settledPlan ?? run.consensus?.plans?.at(-1);
    if (!plan?.text) throw new Error('No plan artifact is available to export.');
    return plan.text;
  }
  if (kind === 'consensus-report') {
    if (!run.consensus?.report) throw new Error('No consensus report is available to export.');
    return run.consensus.report;
  }
  if (kind === 'plan-version') {
    const plan = run.consensus?.plans?.find(p => p.version === Number(input.version));
    if (!plan?.text) throw new Error('Requested plan version was not found.');
    return plan.text;
  }
  if (kind === 'implementation-report') {
    if (run.mode !== 'implement' || !run.implement?.report) throw new Error('No implementation report is available to export.');
    return run.implement.report;
  }
  if (kind === 'step') {
    const step = run.steps?.[Number(input.index)];
    if (!step?.artifact?.text) throw new Error('Requested step artifact was not found.');
    return step.artifact.text;
  }
  throw new Error('Unknown export artifact kind.');
}

export async function startServer({
  dataDir = process.env.COMMAND_CENTER_DATA ?? join(homedir(), '.multi-brand-agents'),
  port = process.env.COMMAND_CENTER_PORT !== undefined ? Number(process.env.COMMAND_CENTER_PORT) : null,
  adapter,
  secretStore,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  env = process.env,
  launchTicketTtlMs = LAUNCH_TICKET_TTL_MS,
  now = Date.now,
} = {}) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // Windows job launcher (plan §3) is compiled into the data folder on first use.
  if (platform === 'win32') configureLauncher({ dir: join(dataDir, 'bin') });
  // Platform capability gate (plan §1): every denial is an HTTP 403 with { code, capability, reason, platform }.
  const gate = id => assertCapability(id, { platform });
  const platformInfo = () => capabilityMatrix({ platform });
  const settingsStore = createSettingsStore({ dataDir });
  await settingsStore.load();
  // Request bodies carry notes, a source plan and imported Markdown, so they scale with the configured limits.
  const readBody = request => {
    const { contextKiB, artifactMaxKiB } = settingsStore.get().limits;
    return body(request, baseRequest + (contextKiB + artifactMaxKiB * 2) * 1024);
  };
  const applyLimits = () => setMaxFrame(settingsStore.get().limits.artifactMaxKiB * 1024);
  applyLimits();
  const secretBackend = secretStore ?? createSecretStore({ dataDir, platform });
  // Windows DPAPI store: probe and migrate a plaintext secrets file once. Failure keeps secrets closed, not the UI.
  await secretBackend.init?.().catch(() => {});
  const registry = createAgentRegistry({ settings: settingsStore, secrets: secretBackend, fetchImpl, platform, env });
  const runner = new Runner(join(dataDir, 'runs.sqlite'), adapter ?? registry.adapter, registry.hooks);
  const cliVersion = async cli => (await discover(cli, tmpdir(), { cliPath: settingsStore.get().providers[cli]?.cliPath || undefined })).version ?? null;
  let listeningPort = null;
  const translator = createTranslator({
    dataDir,
    runner,
    settings: settingsStore,
    registry,
    adapter: adapter ?? registry.adapter,
    limits: () => settingsStore.get().limits,
    cliVersion,
    jailAvailable,
    mbaPort: () => listeningPort,
  });
  const implSettings = () => settingsStore.get().implementation;
  runner.configureImplement({
    implRoot: () => implSettings().root || join(dataDir, 'impl'),
    settings: implSettings,
    mbaPort: () => listeningPort,
    recipient: id => registry.recipient(id),
    cliVersion,
    pathDirs: async () => [...new Set([...(envGet(process.env, 'PATH', platform) ?? '').split(platform === 'win32' ? ';' : ':'), ...(await loginShellDirs())].filter(Boolean))],
    dataDir,
  });
  const implementEnabled = () => {
    gate('implementation');
    if (!implSettings().enabled) throw new Error('Implementation is turned off (Settings → Implementation).');
  };
  runner.claim();
  await runner.reconcile();

  // Persistent browser/bridge secrets: the session cookie value and the CSRF token. Both survive restarts so a browser
  // that is already signed in keeps working. The launch ticket is NOT stored: every start makes a fresh one that is
  // single-use (consumed by a successful sign-in) and expires after LAUNCH_TICKET_TTL_MS.
  let sessionSecrets;
  const sessionPath = join(dataDir, 'session.json');
  try {
    const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
    if (typeof saved?.session === 'string' && saved.session && typeof saved?.csrf === 'string' && saved.csrf) {
      sessionSecrets = { session: saved.session, csrf: saved.csrf };
    }
  } catch {}
  if (!sessionSecrets) sessionSecrets = { session: token(), csrf: token() };
  // Rewritten every start so an older file that still holds a launch ticket loses it.
  await writeFile(sessionPath, JSON.stringify(sessionSecrets), { mode: 0o600 }).catch(() => {});
  const { session, csrf } = sessionSecrets;
  let launchTicket = token();
  let launchTicketExpires = now() + launchTicketTtlMs;
  // Per-start identity for the CLI/MCP bridge (src/instance.js).
  const instanceId = token();
  const instanceNonce = token();
  // Short-lived, single-use tokens that let a signed-in tab open the event stream (EventSource cannot send headers).
  const streamTokens = new Map(); // token -> expiry (ms)
  const STREAM_TOKEN_TTL_MS = 60_000;

  async function settingsPayload() {
    const settings = settingsStore.get();
    return {
      settings,
      secrets: settingsStore.secrets(),
      limitBounds: runLimitSpecs,
      implLimitBounds: implLimitSpecs,
      budgetHardCap: runBudgetHardCap,
      secretStore: await secretBackend.status(),
      // Environment-variable key sources: set / not set only, never the value.
      envKeys: envKeyStatuses(settings, { env, platform }),
      envDefaults: { builtin: builtinEnvDefaults, presets: presetEnvDefaults },
      platform: platformInfo(),
      warning: settingsStore.warning(),
      presets: Object.fromEntries(
        Object.entries(API_PRESETS).map(([id, preset]) => [id, {
          label: preset.label, format: preset.format, baseUrl: preset.baseUrl, custom: Boolean(preset.custom),
        }]),
      ),
      derived: {
        customAgents: Object.fromEntries(settings.customAgents.map(agent => [agent.id, {
          command: resolveCommand(agent),
          commandHash: commandHash(agent),
          confirmed: agent.confirmedCommandHash === commandHash(agent),
        }])),
        apiProviders: Object.fromEntries(settings.apiProviders.map(entry => [entry.id, {
          host: hostOf(entry.baseUrl),
          confirmed: entry.confirmedHost === hostOf(entry.baseUrl),
        }])),
      },
    };
  }

  async function handleSettings(method, path, request, response) {
    if (method === 'GET' && path === '/api/settings') return json(response, 200, await settingsPayload());
    if (method === 'PUT' && path === '/api/settings') {
      await settingsStore.save(await readBody(request));
      applyLimits();
      return json(response, 200, await settingsPayload());
    }
    if (method === 'POST' && path === '/api/settings/test-cli') {
      const input = await readBody(request);
      const current = settingsStore.get();
      if (typeof input.provider === 'string' && builtinProviders.includes(input.provider)) {
        const result = await probeBuiltin(input.provider, { cliPath: current.providers[input.provider].cliPath || undefined });
        return json(response, 200, result);
      }
      const agent = typeof input.customId === 'string' && current.customAgents.find(item => item.id === input.customId);
      if (!agent) throw new Error('Choose a built-in provider or a saved custom agent to test.');
      // Testing runs the binary, so it needs the same confirmation as a run.
      if (agent.confirmedCommandHash !== commandHash(agent)) {
        return json(response, 200, { status: 'needs-confirmation', needsConfirmation: true, message: 'Review and confirm this exact command below before testing it. Testing runs the program.' });
      }
      return json(response, 200, await probeCustom(agent));
    }
    if (method === 'POST' && path === '/api/settings/confirm') {
      const input = await readBody(request);
      if (input.kind === 'custom') {
        await settingsStore.mutate(draft => {
          const agent = draft.settings.customAgents.find(item => item.id === input.id);
          if (!agent) throw new Error('Unknown custom agent.');
          if (input.hash !== commandHash(agent)) throw new Error('The command changed since it was shown. Review it again.');
          agent.confirmedCommandHash = input.hash;
        });
      } else if (input.kind === 'api') {
        await settingsStore.mutate(draft => {
          const entry = draft.settings.apiProviders.find(item => item.id === input.id);
          if (!entry) throw new Error('Unknown API provider.');
          if (input.host !== hostOf(entry.baseUrl)) throw new Error('The host changed since it was shown. Review it again.');
          entry.confirmedHost = input.host;
        });
      } else {
        throw new Error('Unknown confirmation kind.');
      }
      return json(response, 200, await settingsPayload());
    }
    if (method === 'POST' && path === '/api/settings/secrets') {
      const input = await readBody(request);
      if (input.ref !== undefined && (typeof input.ref !== 'string' || !refPattern.test(input.ref))) throw new Error('Invalid secret reference.');
      assertValue(input.value);
      const known = settingsStore.secrets();
      if (input.ref && !known.some(item => item.ref === input.ref)) throw new Error('Unknown secret reference.');
      const ref = input.ref ?? newRef();
      const last4 = last4Of(input.value);
      await secretBackend.set(ref, input.value);
      await settingsStore.mutate(draft => {
        const entry = draft.secrets.find(item => item.ref === ref);
        if (entry) entry.last4 = last4;
        else draft.secrets.push({ ref, last4, createdAt: new Date().toISOString() });
        for (const api of draft.settings.apiProviders) if (api.apiKey?.ref === ref) api.apiKey.last4 = last4;
        if (input.bind && typeof input.bind === 'object') {
          if (input.bind.kind === 'builtin' && builtinProviders.includes(input.bind.provider)) {
            draft.settings.providers[input.bind.provider].apiKeyRef = ref;
          } else if (input.bind.kind === 'api' && typeof input.bind.id === 'string') {
            const target = draft.settings.apiProviders.find(item => item.id === input.bind.id);
            if (target) target.apiKey = { ref, last4 };
          }
        }
      });
      return json(response, 200, { ref, last4 });
    }
    const secretRoute = path.match(/^\/api\/settings\/secrets\/([^/]+)$/);
    if (method === 'DELETE' && secretRoute) {
      const ref = decodeURIComponent(secretRoute[1]);
      if (!refPattern.test(ref)) throw new Error('Invalid secret reference.');
      await secretBackend.delete(ref);
      await settingsStore.mutate(draft => {
        draft.secrets = draft.secrets.filter(item => item.ref !== ref);
        for (const provider of Object.values(draft.settings.providers)) if (provider.apiKeyRef === ref) provider.apiKeyRef = null;
        for (const api of draft.settings.apiProviders) if (api.apiKey?.ref === ref) api.apiKey = null;
      });
      return json(response, 200, { ok: true });
    }
    if (method === 'POST' && path === '/api/settings/test-api') {
      const input = await readBody(request);
      const entry = settingsStore.get().apiProviders.find(item => item.id === input.apiProviderId);
      if (!entry) throw new Error('Unknown API provider.');
      // Testing sends the API key to the host, so it needs the same confirmation as a run.
      if (entry.confirmedHost !== hostOf(entry.baseUrl)) {
        return json(response, 200, { ok: false, needsConfirmation: true, host: hostOf(entry.baseUrl), error: `Allow sending to ${hostOf(entry.baseUrl)} below before testing. Testing sends your API key there.` });
      }
      let apiKey = null;
      if (entry.apiKeySource === 'env') {
        apiKey = readEnvKey(entry.apiKeyEnv, { env, platform });
        if (!apiKey && !isLocalBaseUrl(entry.baseUrl)) return json(response, 200, { ok: false, error: missingEnvMessage(entry.apiKeyEnv, entry.name) });
      } else if (entry.apiKey?.ref) apiKey = await secretBackend.get(entry.apiKey.ref).catch(() => null);
      if (!apiKey && !isLocalBaseUrl(entry.baseUrl)) {
        return json(response, 200, { ok: false, error: 'No API key is stored for this provider.' });
      }
      const result = await listApiModels(entry, { apiKey, fetchImpl });
      if (result.ok) {
        await settingsStore.mutate(draft => {
          const target = draft.settings.apiProviders.find(item => item.id === entry.id);
          if (target) target.models = result.models;
        });
      }
      return json(response, 200, result);
    }
    return false;
  }
  let origin;
  let host;
  let cookieName;
  const streams = new Map(); // response -> cleanup()

  const closeStream = stream => {
    const cleanup = streams.get(stream);
    if (!cleanup) return;
    streams.delete(stream);
    cleanup();
  };

  // A slow reader (e.g. a background tab) only causes buffering. The stream is dropped when the backlog is
  // really large, not on the first write() === false, which caused spurious "Reconnecting" during long runs.
  const SSE_BACKLOG_LIMIT = 8 * 1024 * 1024;
  const sseWrite = (stream, frame) => {
    if (stream.destroyed || stream.writableEnded) {
      closeStream(stream);
      return;
    }
    try {
      stream.write(frame);
      if (stream.writableLength > SSE_BACKLOG_LIMIT) {
        closeStream(stream);
        stream.destroy();
      }
    } catch {
      closeStream(stream);
      stream.destroy();
    }
  };
  const broadcast = (eventName, payload) => {
    const frame = (eventName ? `event: ${eventName}\n` : '') + 'data: ' + JSON.stringify(payload) + '\n\n';
    for (const stream of [...streams.keys()]) sseWrite(stream, frame);
  };

  // Live stream events carry only the tail of the streamed text; the full text is in GET /api/runs/:id.
  const SSE_LIVE_TAIL = 16 * 1024;
  runner.on('update', id => broadcast('', { id }));
  runner.on('stream', payload => {
    const text = payload?.stream?.liveText;
    if (typeof text === 'string' && text.length > SSE_LIVE_TAIL) {
      payload = { ...payload, stream: { ...payload.stream, liveText: '…' + text.slice(-SSE_LIVE_TAIL) } };
    }
    broadcast('stream', payload);
  });

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (request.headers.host !== host) return json(response, 403, { error: 'Unexpected host.' });
    const path = request.url?.split('?')[0];
    const method = request.method;
    try {
      if (method === 'GET' && Object.hasOwn(assets, path)) {
        const [name, type] = assets[path];
        const content = await readFile(new URL('../public/' + name, import.meta.url));
        response.writeHead(200, { 'Content-Type': type });
        return response.end(content);
      }
      // Approval MCP callback: loopback script only. Authenticated by a per-call random token (never the session
      // cookie) and refused for anything that looks like a browser (an Origin header is always sent by browsers).
      if (method === 'POST' && path === '/api/approvals/request') {
        if (request.headers.origin !== undefined || request.headers.cookie !== undefined) {
          return json(response, 403, { error: 'Unexpected origin.' });
        }
        const input = await readBody(request);
        try {
          const decision = await runner.approvals.request(input.token, { tool: input.tool, input: input.input, toolUseId: input.toolUseId });
          return json(response, 200, decision);
        } catch (error) {
          return json(response, error.status ?? 400, { error: error.message });
        }
      }
      // Unauthenticated identity check for the CLI/MCP bridge: proves this listener knows the per-start nonce from
      // <dataDir>/server.json before the bridge sends any credential. Reveals nothing secret.
      if (method === 'GET' && path === '/api/identity') {
        const challenge = new URL(request.url, origin).searchParams.get('challenge');
        if (!challenge || !challengePattern.test(challenge)) return json(response, 400, { error: 'Invalid challenge.' });
        return json(response, 200, { app: 'multi-brand-agents', instanceId, proof: identityProof(instanceNonce, challenge) });
      }
      const mutating = method !== 'GET' && method !== 'HEAD';
      if (mutating && request.headers.origin !== origin) {
        return json(response, 403, { error: 'Unexpected origin.' });
      }
      if (method === 'POST' && path === '/api/login') {
        const input = await readBody(request);
        if (!launchTicket || now() > launchTicketExpires || !same(input.ticket, launchTicket)) {
          return json(response, 401, { error: 'This sign-in link is used or expired. Restart MBA and open the new sign-in link it prints.' });
        }
        launchTicket = null; // single use
        response.setHeader('Set-Cookie', cookieName + '=' + session + '; Path=/; HttpOnly; SameSite=Strict');
        return json(response, 200, { csrf });
      }
      const cookie = request.headers.cookie
        ?.split(';')
        .map(part => part.trim())
        .find(part => part.startsWith(cookieName + '='))
        ?.slice(cookieName.length + 1);
      if (!same(cookie, session)) {
        return json(response, 401, { error: 'Open the launch URL printed by the server.' });
      }
      // The event stream is the one route EventSource opens without custom headers: it takes a single-use stream token
      // that a signed-in tab obtained through an authenticated POST.
      if (method === 'GET' && path === '/api/events') {
        const streamToken = new URL(request.url, origin).searchParams.get('token');
        const expires = typeof streamToken === 'string' ? streamTokens.get(streamToken) : undefined;
        if (expires === undefined || now() > expires) {
          if (streamToken) streamTokens.delete(streamToken);
          return json(response, 403, { error: 'Invalid stream token.' });
        }
        streamTokens.delete(streamToken);
        if (streams.size >= 16) return json(response, 429, { error: 'Too many open tabs.' });
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const heartbeat = setInterval(() => {
          sseWrite(response, ': heartbeat\n\n');
        }, 15_000);
        heartbeat.unref?.();
        const cleanup = () => clearInterval(heartbeat);
        streams.set(response, cleanup);
        response.on('close', () => closeStream(response));
        response.on('error', () => closeStream(response));
        sseWrite(response, 'retry: 1500\ndata: {}\n\n');
        return;
      }
      // Every other API request, reads included, needs the CSRF token as well as the cookie. The page keeps the token
      // in origin-bound storage, so a cookie sent to some other 127.0.0.1 port is not enough to read data or get it.
      if (!same(request.headers['x-csrf-token'], csrf)) {
        return json(response, 403, { error: 'Invalid request token.' });
      }
      if (method === 'GET' && path === '/api/session') return json(response, 200, { ok: true });
      if (method === 'POST' && path === '/api/events/token') {
        const issued = token();
        const at = now();
        for (const [key, expires] of streamTokens) if (at > expires) streamTokens.delete(key);
        if (streamTokens.size >= 64) return json(response, 429, { error: 'Too many pending stream tokens.' });
        streamTokens.set(issued, at + STREAM_TOKEN_TTL_MS);
        return json(response, 200, { token: issued });
      }
      if (method === 'GET' && path === '/api/platform') return json(response, 200, platformInfo());
      if (method === 'GET' && path === '/api/prerequisites') {
        return json(response, 200, await buildPrerequisites({ settings: settingsStore.get(), platform, env, providerRows: await registry.list() }));
      }
      if (method === 'GET' && path === '/api/providers') {
        return json(response, 200, await registry.list());
      }
      if (path?.startsWith('/api/settings')) {
        const handled = await handleSettings(method, path, request, response);
        if (handled !== false) return;
      }
      if (method === 'GET' && path === '/api/runs') return json(response, 200, runner.list());
      if (method === 'POST' && (path === '/api/translate' || path === '/api/translate/preview')) {
        const input = await readBody(request);
        const result = path === '/api/translate' ? await translator.translate(input) : await translator.preview(input);
        return json(response, 200, result);
      }
      if (method === 'POST' && path === '/api/implement/preflight') {
        implementEnabled();
        const input = await readBody(request);
        return json(response, 200, await runner.impl.preflight(input.planRunId, input));
      }
      if (method === 'POST' && path === '/api/implement/init-repo') {
        implementEnabled();
        const input = await readBody(request);
        return json(response, 200, await runner.impl.initRepo(String(input?.planRunId ?? ''), input?.folder));
      }
      if (path?.startsWith('/api/implement/')) gate('implementation');
      if (method === 'GET' && path === '/api/implement/storage') return json(response, 200, runner.impl.storage());
      if (method === 'POST' && path === '/api/implement/storage/remove') {
        const input = await readBody(request);
        return json(response, 200, runner.impl.removeOrphan(String(input?.name ?? '')));
      }
      const graphRoute = path?.match(/^\/api\/runs\/([a-f\d-]{36})\/git-graph$/);
      if (method === 'GET' && graphRoute) {
        gate('live-repo-read');
        const raw = new URL(request.url, 'http://x').searchParams.get('folder');
        const index = raw === null || raw === '' ? -1 : Number(raw);
        return json(response, 200, await runGraph(runner.impl.d.git, runner.get(graphRoute[1]), Number.isInteger(index) ? index : -1));
      }
      if (method === 'POST' && path === '/api/git-graph') {
        const input = await readBody(request);
        gate('live-repo-read');
        if (typeof input?.folder !== 'string' || !isAbsolute(input.folder)) throw new Error('Choose an absolute folder path.');
        return json(response, 200, await folderGraph(runner.impl.d.git, input.folder));
      }
      const blobRoute = path?.match(/^\/api\/runs\/([a-f\d-]{36})\/blobs\/([a-f\d]{64})$/);
      if (method === 'GET' && blobRoute) {
        const run = runner.get(blobRoute[1]);
        const kind = runBlobRefs(run).get(blobRoute[2]);
        const text = kind ? runner.impl.d.blobs.get(blobRoute[2], kind) : null;
        if (text === null) return json(response, 404, { error: 'That file is not part of this run.' });
        const download = new URL(request.url, origin).searchParams.get('download') === '1';
        response.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          ...(download ? { 'Content-Disposition': `attachment; filename="mba-${blobRoute[1].slice(0, 8)}-${blobRoute[2].slice(0, 12)}.${kind}"` } : {}),
        });
        return response.end(text);
      }
      if (method === 'POST' && path === '/api/local-files') {
        const input = await readBody(request);
        const listing = await listLocal(input.root);
        // Free, local suggestions for the task and notes boxes (no model call).
        const prompts = await suggestPrompts(listing.root, listing.files, listing.git).catch(() => undefined);
        return json(response, 200, { ...listing, ...(prompts ? { prompts } : {}) });
      }
      if (method === 'POST' && path === '/api/runs') {
        const input = await readBody(request);
        const configured = settingsStore.get().limits;
        const overrides = validateRunOverrides(input.overrides, configured);
        const linkLimits = {
          referenceFilesMax: overrides?.referenceFilesMax ?? configured.referenceFilesMax,
          referenceContextKiB: overrides?.referenceContextKiB ?? configured.referenceContextKiB,
        };
        // `projects` (array, primary first) supersedes the legacy single `project`.
        let projects = [];
        if (input.projects !== undefined) {
          if (!Array.isArray(input.projects)) throw new Error('projects must be a list of folders.');
          projects = await linkWorkspaces(input.projects, linkLimits);
        } else if (input.project) {
          projects = [await linkWorkspace(input.project, linkLimits)];
        }
        if (projects.some(item => item?.accessMode === 'live-readonly')) gate('live-repo-read');
        const project = projects[0];
        let localSource;
        if (input.localSource !== undefined) {
          const allowsLocalSource = ['review', 'review-revise', 'consensus'].includes(input.mode);
          if (!allowsLocalSource || !project || typeof input.localSource !== 'string' ||
              !/\.(md|markdown|txt)$/i.test(input.localSource)) {
            throw new Error('Choose a local Markdown source.');
          }
          localSource = await readLocal(project.root, input.localSource);
        }
        return json(response, 201, runner.start(input, { project, projects, localSource }));
      }
      if (method === 'POST' && /^\/api\/approvals\/[a-f\d-]{36}$/.test(path ?? '')) {
        const input = await readBody(request);
        runner.approvals.decide(path.split('/').pop(), input.decision);
        return json(response, 200, { ok: true });
      }
      const route = path?.match(
        /^\/api\/runs\/([a-f\d-]{36})(?:\/(stop|retry|import|approve|resume|finalize|clarify|export|delete|implement|snapshot|delivery-preview|deliver|discard))?$/,
      );
      if (route) {
        const [, id, action] = route;
        if (method === 'GET' && !action) {
          let found;
          try {
            found = runner.get(id);
          } catch (error) {
            return json(response, /was not found/.test(error.message) ? 404 : 400, { error: error.message });
          }
          return json(response, 200, found);
        }
        if (method === 'PATCH' && !action) {
          const input = await readBody(request);
          return json(response, 200, runner.rename(id, input.title));
        }
        if (method === 'POST' && action) {
          const input = await readBody(request);
          if (action === 'stop') {
            await runner.stop(id);
            return json(response, 200, runner.get(id));
          }
          if (action === 'approve') return json(response, 200, runner.approve(id, { slotId: input.slotId }));
          if (action === 'import') return json(response, 200, runner.import(id, input.text, { slotId: input.slotId }));
          if (action === 'retry') return json(response, 201, runner.retry(id, input.index, input.provider, input.model, { allowTools: input.allowTools }));
          if (action === 'implement') {
            implementEnabled();
            return json(response, 201, await runner.impl.start(id, input));
          }
          if (['snapshot', 'delivery-preview', 'deliver', 'discard'].includes(action)) gate('implementation');
          if (action === 'delivery-preview' || action === 'deliver') gate('delivery');
          if (action === 'snapshot') return json(response, 200, await runner.impl.snapshot(id, input));
          if (action === 'delivery-preview') return json(response, 200, await runner.impl.deliveryPreview(id));
          if (action === 'deliver') return json(response, 200, await runner.impl.deliver(id, input));
          if (action === 'discard') return json(response, 200, await runner.impl.discard(id, input));
          if (action === 'resume') {
            if (runner.get(id).mode === 'implement') {
              gate('implementation');
              return json(response, 200, await runner.impl.resume(id, input));
            }
            return json(response, 200, runner.resumeConsensus(id, input));
          }
          if (action === 'clarify') return json(response, 200, runner.clarify(id, input));
          if (action === 'finalize') return json(response, 200, runner.finalizeConsensus(id));
          if (action === 'delete') return json(response, 200, runner.delete(id));
          if (action === 'export') {
            const run = runner.get(id);
            const targetRoot = input.root?.trim() || run.project?.root;
            if (!targetRoot) throw new Error('Enter a target project folder path to export the Markdown file.');
            if (typeof input.file !== 'string' || !input.file.trim()) {
              throw new Error('Enter a relative .md file path (for example, settled-plan.md).');
            }
            const content = resolveExportContent(run, input);
            try {
              const saved = await exportMarkdown(targetRoot, input.file, content, {
                overwrite: Boolean(input.overwrite),
                createRoot: input.createRoot === true,
                maxBytes: settingsStore.get().limits.artifactMaxKiB * 1024,
              });
              return json(response, 200, saved);
            } catch (err) {
              if (err.code === 'EEXIST') {
                return json(response, 409, { error: err.message, exists: true });
              }
              if (err.code === 'ENOROOT') {
                return json(response, 409, { error: err.message, missingRoot: true });
              }
              throw err;
            }
          }
        }
      }
      return json(response, 404, { error: 'Route not found.' });
    } catch (error) {
      if (!response.headersSent) json(response, error.status ?? 400, { error: error.message, ...(error.payload && typeof error.payload === 'object' ? error.payload : {}), ...(error.needsConfirmation ? { needsConfirmation: true, recipient: error.recipient } : {}) });
      else response.end();
    }
  });

  const listenOn = targetPort =>
    new Promise((resolveListen, rejectListen) => {
      const onError = err => {
        server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(targetPort, '127.0.0.1');
    });

  try {
    if (port !== null) {
      await listenOn(port);
    } else {
      try {
        await listenOn(4310);
      } catch (err) {
        if (err.code === 'EADDRINUSE') await listenOn(0);
        else throw err;
      }
    }
  } catch (error) {
    runner.close();
    throw error;
  }

  host = '127.0.0.1:' + server.address().port;
  listeningPort = server.address().port;
  origin = 'http://' + host;
  cookieName = sessionCookieName(listeningPort);
  runner.approvals.baseUrl = origin;
  const firstTicket = launchTicket;
  const launchUrl = origin + '/#ticket=' + firstTicket;
  await writeInstanceFile(dataDir, { origin, port: listeningPort, instanceId, nonce: instanceNonce }).catch(() => {});

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    for (const stream of [...streams.keys()]) {
      closeStream(stream);
      if (!stream.destroyed && !stream.writableEnded) stream.end();
    }
    const active = runner.active;
    translator.close();
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeIdleConnections?.();
    if (active) {
      await runner.stop(active.id).catch(() => {});
      const deadline = Date.now() + 15_000;
      while (runner.active && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    }
    await stopped;
    await removeInstanceFile(dataDir, instanceId);
    runner.close();
  }

  return { server, runner, origin, host, launchTicket: firstTicket, launchUrl, cookieName, instanceId, shutdown };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const app = await startServer();
    console.log('Command Center is running at ' + app.origin);
    console.log('  Browser already signed in: just open or refresh ' + app.origin);
    console.log('  New browser: open this sign-in link (works once, expires in 10 minutes): ' + app.launchUrl);
    if (wantsBrowser()) {
      console.log('  Opening the sign-in link in your default browser (set MBA_NO_BROWSER=1 to skip)...');
      openBrowser(app.launchUrl);
    }
    process.on('SIGINT', () => void app.shutdown());
    process.on('SIGTERM', () => void app.shutdown());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

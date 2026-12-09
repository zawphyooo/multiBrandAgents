// Client for a running MBA server, used by the MCP server (src/mcp-server.mjs) and the CLI (scripts/mba.mjs) so other
// AI agents can ask MBA for a settled plan. It talks only to 127.0.0.1. It finds the server's port in
// <dataDir>/server.json (written by the running server; COMMAND_CENTER_PORT overrides the port) and authenticates with
// the session secrets from <dataDir>/session.json (mode 0600, same user).
//
// Every credentialed request is bound to a verified connection: the client opens one TCP connection, asks
// GET /api/identity on it for an HMAC of a fresh challenge keyed with server.json's per-start nonce (src/instance.js),
// and only after a correct answer sends the cookie and CSRF token over that same connection. No verification is cached
// across requests, so a listener that took the port in the meantime never receives credentials. Redirects are never
// followed (a 3xx answer is an error).
import { readFile } from 'node:fs/promises';
import { Agent, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { newChallenge, proofMatches, readInstanceFile, sessionCookieName } from './instance.js';

/**
 * A fetch-like function bound to ONE TCP connection to 127.0.0.1:<port>. Requests are sent one after another over the
 * same keep-alive socket; if that socket closes, later requests fail instead of opening a new connection (which could
 * reach a different listener). Never follows redirects.
 */
export function boundConnection(port) {
  let opened = false;
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  agent.createConnection = (options, callback) => {
    if (opened) {
      callback(Object.assign(new Error('The verified connection to MBA closed.'), { code: 'MBA_CONNECTION_CLOSED' }));
      return undefined;
    }
    opened = true;
    return createConnection({ host: '127.0.0.1', port });
  };
  const fetchBound = (url, init = {}) => new Promise((resolvePromise, reject) => {
    const target = new URL(url);
    const req = httpRequest({
      agent, host: '127.0.0.1', port, method: init.method ?? 'GET', path: target.pathname + target.search,
      headers: { ...(init.headers ?? {}), host: `127.0.0.1:${port}` },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(init.body);
  });
  return { fetch: fetchBound, close: () => agent.destroy() };
}

export const terminalStates = ['completed', 'unsettled', 'failed', 'cancelled', 'interrupted', 'held', 'waiting', 'budget-reached'];
const finishedStates = ['completed', 'unsettled'];
const builtins = ['claude', 'codex', 'agy'];
export const platformDenial = 'unverified-platform';

/** An Error from a failed API answer. A platform denial keeps its code and reason: "[unverified-platform] <reason>". */
export function bridgeError(data, status) {
  if (data?.code === platformDenial) {
    return Object.assign(new Error(`[${platformDenial}] ${data.reason ?? data.error}`), { code: platformDenial, reason: data.reason ?? data.error, capability: data.capability });
  }
  return new Error(data?.error ?? `MBA answered HTTP ${status}.`);
}

export function createClient({
  dataDir = process.env.COMMAND_CENTER_DATA ?? join(homedir(), '.multi-brand-agents'),
  port = process.env.COMMAND_CENTER_PORT ? Number(process.env.COMMAND_CENTER_PORT) : undefined,
  fetchImpl = null,
} = {}) {
  let secrets;
  let lastOrigin = null; // for display only; never used to skip a verification
  const notRunning = () => new Error('MBA is not running. Start it with "npm start" in the MBA folder.');
  // Default transport: one bound connection per request (identity check + credentialed request on the same socket).
  // An injected fetchImpl (tests) gets the identity check before every credentialed request instead.
  const connect = port => fetchImpl ? { fetch: (url, init = {}) => fetchImpl(url, { ...init, redirect: 'manual' }), close() {} } : boundConnection(port);
  async function auth() {
    if (secrets) return secrets;
    try {
      secrets = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8'));
    } catch {
      throw new Error(`MBA is not set up on this machine yet (no ${join(dataDir, 'session.json')}). Start it with "npm start" in the MBA folder.`);
    }
    return secrets;
  }
  /** Finds the running instance and checks, over `connection`, that it answers the challenge with server.json's nonce. */
  async function verify(connection, record, target) {
    const origin = `http://127.0.0.1:${target}`;
    const challenge = newChallenge();
    let response;
    let data;
    try {
      response = await connection.fetch(`${origin}/api/identity?challenge=${challenge}`, { method: 'GET' });
      data = await response.json();
    } catch {
      throw new Error(`MBA is not running at ${origin}. Start it with "npm start" in the MBA folder.`);
    }
    if (response?.status !== 200 || data?.instanceId !== record.instanceId || !proofMatches(record.nonce, challenge, data?.proof)) {
      throw new Error(`The service at ${origin} is not the MBA instance recorded in ${join(dataDir, 'server.json')}. No credentials were sent. Restart MBA, or set COMMAND_CENTER_PORT to the port it prints.`);
    }
    lastOrigin = origin;
    return origin;
  }
  async function locate() {
    const record = await readInstanceFile(dataDir);
    if (!record) throw notRunning();
    const target = Number.isInteger(port) && port > 0 ? port : record.port;
    const connection = connect(target);
    try {
      return { origin: await verify(connection, record, target), port: target };
    } finally {
      connection.close();
    }
  }
  async function api(method, path, body, retried = false) {
    const record = await readInstanceFile(dataDir);
    if (!record) throw notRunning();
    const target = Number.isInteger(port) && port > 0 ? port : record.port;
    const connection = connect(target);
    let origin;
    let response;
    let data;
    try {
      origin = await verify(connection, record, target);
      const { session, csrf } = await auth();
      try {
        response = await connection.fetch(origin + path, {
          method,
          headers: { cookie: `${sessionCookieName(target)}=${session}`, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new Error(`MBA is not running at ${origin}. Start it with "npm start" in the MBA folder.`);
      }
      data = await response.json().catch(() => ({}));
    } finally {
      connection.close();
    }
    if (response.status >= 300 && response.status < 400) throw new Error(`MBA answered with a redirect (HTTP ${response.status}); the bridge does not follow redirects.`);
    if (response.status === 401 && !retried) {
      // MBA restarted (new session secrets): read session.json again and retry once, verifying again.
      secrets = null;
      return api(method, path, body, true);
    }
    if (!response.ok) throw bridgeError(data, response.status);
    return data;
  }

  async function allProviders() {
    const list = await api('GET', '/api/providers');
    return Array.isArray(list) ? list : list.providers ?? [];
  }

  async function providers() {
    return (await allProviders()).filter(item => item.status === 'ready' && item.provider !== 'manual');
  }

  /** Providers the platform capability gate turned off, with the server's code and reason. */
  async function denied() {
    return (await allProviders()).filter(item => item.code === platformDenial);
  }

  /** Fills in a roster from the ready built-in CLIs when the caller names none. */
  async function roster({ author, reviewers }) {
    if (author && reviewers?.length) return { author, reviewers };
    const list = await allProviders();
    const ready = list.filter(item => item.status === 'ready' && builtins.includes(item.provider)).map(item => item.provider);
    if (!ready.length) {
      // Same code and reason as the UI and the API when the platform has agent CLIs off.
      const gated = list.find(item => builtins.includes(item.provider) && item.code === platformDenial);
      if (gated) throw Object.assign(new Error(`[${platformDenial}] ${gated.reason}`), { code: platformDenial, reason: gated.reason });
      throw new Error('No agent CLI is ready in MBA. Open MBA → Settings and test Claude, Codex or Antigravity.');
    }
    return {
      author: author ?? { provider: ready[0] },
      reviewers: reviewers?.length ? reviewers : ready.map(provider => ({ provider })),
    };
  }

  async function startPlan({ task, folder, author, reviewers, maxRounds, maxModelCalls, title, existingPlan }) {
    if (typeof task !== 'string' || !task.trim()) throw new Error('Give a task to plan.');
    const people = await roster({ author, reviewers });
    const body = {
      mode: 'consensus',
      prompt: task.trim(),
      clarify: false,
      ...people,
      ...(Number.isInteger(maxRounds) ? { maxRounds } : {}),
      ...(Number.isInteger(maxModelCalls) ? { maxModelCalls } : {}),
      ...(existingPlan ? { source: existingPlan, sourceName: 'plan.md' } : {}),
    };
    if (folder) {
      const root = isAbsolute(folder) ? folder : resolve(folder);
      body.projects = [{ root, accessMode: 'live-readonly', files: [] }];
    }
    const run = await api('POST', '/api/runs', body);
    if (title) await api('PATCH', `/api/runs/${run.id}`, { title }).catch(() => {});
    return run;
  }

  const getRun = id => api('GET', `/api/runs/${encodeURIComponent(id)}`);

  /** Waits up to `waitSeconds` for the run to stop; returns the run either way. */
  async function waitRun(id, { waitSeconds = 240, pollMs = 5000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    const deadline = Date.now() + waitSeconds * 1000;
    let run = await getRun(id);
    while (!terminalStates.includes(run.state) && Date.now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      run = await getRun(id);
    }
    return run;
  }

  return { get origin() { return lastOrigin ?? (Number.isInteger(port) ? `http://127.0.0.1:${port}` : 'MBA'); }, locate, api, providers, denied, platform: () => api('GET', '/api/platform'), startPlan, getRun, waitRun, finalize: id => api('POST', `/api/runs/${encodeURIComponent(id)}/finalize`, {}) };
}

/** A compact, model-readable status for one run. */
export function summarize(run, origin) {
  const c = run.consensus ?? {};
  const round = c.rounds?.find(r => r.round === c.currentRound);
  const verdicts = (round?.reviews ?? []).map(r => `${r.label}: ${r.verdict ?? r.state}${Number.isInteger(r.blockingCount) ? ` (${r.blockingCount} blocking)` : ''}`);
  const plan = c.plans?.at(-1);
  const done = finishedStates.includes(run.state);
  const lines = [
    `Run ${run.id} — "${run.title}"`,
    `State: ${run.state}${c.stage ? ` · stage ${c.stage}` : ''}${c.currentRound ? ` · round ${c.currentRound} of ${c.maxRounds}` : ''}${c.outcome ? ` · outcome ${c.outcome}` : ''}`,
    ...(verdicts.length ? [`Reviewers: ${verdicts.join('; ')}`] : []),
    ...(plan ? [`Latest plan: v${plan.version} (${Math.round(Buffer.byteLength(plan.text) / 1024)} KB)`] : []),
    `Open in MBA: ${origin} (Run history → "${run.title}")`,
  ];
  if (!terminalStates.includes(run.state)) lines.push('Still running: call plan_result again to keep waiting.');
  else if (run.state === 'unsettled') lines.push('Max rounds reached with open findings. The latest plan is usable; the user can add rounds or accept it in MBA (or call plan_accept).');
  else if (!done) lines.push('The run needs the user in MBA (paused, failed or waiting). Tell the user to open the link above.');
  return { text: lines.join('\n'), done, plan: plan?.text ?? '' };
}

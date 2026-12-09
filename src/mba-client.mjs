// Client for a running MBA server, used by the MCP server (src/mcp-server.mjs) and the CLI (scripts/mba.mjs) so other
// AI agents can ask MBA for a settled plan. It talks only to 127.0.0.1 and authenticates with the session secrets the
// server keeps in <dataDir>/session.json (mode 0600, same user), exactly like the signed-in browser does.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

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
  port = Number(process.env.COMMAND_CENTER_PORT || 4310),
  fetchImpl = globalThis.fetch,
} = {}) {
  const origin = `http://127.0.0.1:${port}`;
  let secrets;
  async function auth() {
    if (secrets) return secrets;
    try {
      secrets = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8'));
    } catch {
      throw new Error(`MBA is not set up on this machine yet (no ${join(dataDir, 'session.json')}). Start it with "npm start" in the MBA folder.`);
    }
    return secrets;
  }
  async function api(method, path, body, retried = false) {
    const { session, csrf } = await auth();
    let response;
    try {
      response = await fetchImpl(origin + path, {
        method,
        headers: { cookie: `command_center=${session}`, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error(`MBA is not running at ${origin}. Start it with "npm start" in the MBA folder.`);
    }
    if (response.status === 401 && !retried) {
      secrets = null;
      return api(method, path, body, true);
    }
    const data = await response.json().catch(() => ({}));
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

  return { origin, api, providers, denied, platform: () => api('GET', '/api/platform'), startPlan, getRun, waitRun, finalize: id => api('POST', `/api/runs/${encodeURIComponent(id)}/finalize`, {}) };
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

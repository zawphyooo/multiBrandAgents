// Gate runner for implement runs (plan §8): policy normalisation and hash, argv tokenizer, redaction at the capture
// boundary, the constant launch stub, setup per candidate tree (build → record → move → freeze), and one disposable
// attempt directory per check attempt. Model- or repo-produced text never reaches a shell as script text.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { baseEnv, groupSignal, processIdentity } from './providers.js';
import { buildProfile, jailArgv, jailAvailable } from './jail.js';

export const STUB = 'IFS= read -r line || exit 125; [ "$line" = go ] || exit 125; exec "$@"';
export const checkModes = ['jail', 'user-run', 'unjailed'];
export const networkModes = ['none', 'loopback', 'full'];
export const policyCaps = { setup: 4, checks: 12, argv: 32, argLength: 512, setupInputs: 32 };
export const defaultSetupInputs = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'requirements.txt', 'poetry.lock', 'Pipfile.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile.lock'];
const npmFamily = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bun']);
const LIVE_CAP = 128 * 1024;

const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Splits a command line into argv. Quotes are supported; shell operators outside quotes are refused. */
export function tokenize(line) {
  if (typeof line !== 'string' || !line.trim()) throw new Error('Enter a command.');
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(line)) throw new Error('Commands cannot contain control characters.');
  const argv = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (/[|&;<>$()`]/.test(ch)) throw new Error(`"${ch}" is a shell operator. Wrap it in a script.`);
    if (/\s/.test(ch)) {
      if (has || cur) argv.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error('A quote is not closed.');
  if (has || cur) argv.push(cur);
  if (!argv.length) throw new Error('Enter a command.');
  return argv;
}

function text(value, label, max = 200) {
  if (typeof value !== 'string') throw new Error(`${label} must be text.`);
  const trimmed = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error(`${label} contains control characters.`);
  if (!trimmed || trimmed.length > max) throw new Error(`${label} is required (up to ${max} characters).`);
  return trimmed;
}

/** argv[0]: a bare name (resolved on the login-shell PATH), an absolute path, or ./relative inside the checkout. */
export function classifyExecutable(arg0) {
  if (arg0.startsWith('./')) {
    const rel = normalize(arg0);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('A ./relative command must stay inside the checkout.');
    return { kind: 'relative', path: rel };
  }
  if (isAbsolute(arg0)) return { kind: 'absolute', path: arg0 };
  if (arg0.includes('/')) throw new Error('Use a bare command name, an absolute path, or ./relative.');
  return { kind: 'bare', path: arg0 };
}

export function resolveBare(name, dirs) {
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {}
  }
  return null;
}

function normalizeRow(row, index, kind, { pathDirs, agentTouched }) {
  if (!row || typeof row !== 'object') throw new Error(`${kind} row ${index + 1} is invalid.`);
  const name = text(row.name ?? `${kind} ${index + 1}`, `${kind} name`, 80);
  const command = text(row.command, `${kind} "${name}" command`, 4096);
  const argv = tokenize(command);
  if (argv.length > policyCaps.argv || argv.some(arg => arg.length > policyCaps.argLength)) {
    throw new Error(`${kind} "${name}": at most ${policyCaps.argv} arguments of ${policyCaps.argLength} characters.`);
  }
  const exe = classifyExecutable(argv[0]);
  let executable = exe.path;
  if (exe.kind === 'bare') {
    executable = resolveBare(exe.path, pathDirs) ?? null;
    if (!executable) throw new Error(`${kind} "${name}": "${exe.path}" was not found on the login-shell PATH.`);
  }
  const mode = row.mode ?? (kind === 'setup' ? 'jail' : 'jail');
  if (!checkModes.includes(mode)) throw new Error(`${kind} "${name}": unknown mode.`);
  if (kind === 'setup' && mode === 'user-run') throw new Error(`Setup "${name}" cannot be user-run.`);
  if (mode === 'unjailed' && agentTouched) {
    throw new Error(`"${name}" cannot be unjailed: an agent has edited this workspace. Use jail or user-run.`);
  }
  const timeoutMinutes = row.timeoutMinutes ?? 15;
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 120) throw new Error(`${kind} "${name}": timeout must be 1–120 minutes.`);
  const retries = row.retries ?? (kind === 'check' ? 1 : 0);
  if (!Number.isInteger(retries) || retries < 0 || retries > 3) throw new Error(`${kind} "${name}": retries must be 0–3.`);
  const out = { name, command, argv, executable, exeKind: exe.kind, timeoutMinutes, mode };
  if (kind === 'check') {
    out.required = row.required !== false;
    out.retries = retries;
    if (row.network !== undefined && row.network !== null) {
      if (!networkModes.includes(row.network)) throw new Error(`Check "${name}": unknown network mode.`);
      out.network = row.network;
    }
  }
  if (row.allowPs === true) out.allowPs = true;
  return out;
}

/**
 * Canonical policy from a draft (§8.1). `pathDirs` resolves bare names; `agentTouched` refuses unjailed rows.
 * Returns { setup, checks, checkNetwork, setupInputs, lifecycleScripts, hash }.
 */
export function normalizePolicy(draft = {}, { pathDirs = [], agentTouched = false } = {}) {
  if (!draft || typeof draft !== 'object') throw new Error('A test policy is required.');
  const setupIn = draft.setup ?? [];
  const checksIn = draft.checks ?? [];
  if (!Array.isArray(setupIn) || setupIn.length > policyCaps.setup) throw new Error(`At most ${policyCaps.setup} setup rows.`);
  if (!Array.isArray(checksIn) || checksIn.length > policyCaps.checks) throw new Error(`At most ${policyCaps.checks} checks.`);
  const setup = setupIn.map((row, i) => normalizeRow(row, i, 'setup', { pathDirs, agentTouched }));
  const checks = checksIn.map((row, i) => normalizeRow(row, i, 'check', { pathDirs, agentTouched }));
  const names = new Set();
  for (const row of [...setup, ...checks]) {
    if (names.has(row.name)) throw new Error(`Duplicate row name "${row.name}".`);
    names.add(row.name);
  }
  const checkNetwork = draft.checkNetwork ?? 'loopback';
  if (!networkModes.includes(checkNetwork)) throw new Error('Unknown check network mode.');
  const setupInputs = draft.setupInputs ?? defaultSetupInputs;
  if (!Array.isArray(setupInputs) || setupInputs.length > policyCaps.setupInputs ||
      setupInputs.some(p => typeof p !== 'string' || !p || p.startsWith('/') || p.split('/').includes('..') || p.length > 256)) {
    throw new Error('Setup inputs must be relative paths.');
  }
  const lifecycleScripts = draft.lifecycleScripts ?? 'full';
  if (!['full', 'disabled'].includes(lifecycleScripts)) throw new Error('Unknown lifecycle-script mode.');
  const policy = { setup, checks, checkNetwork, setupInputs: [...new Set(setupInputs)], lifecycleScripts };
  return { ...policy, hash: policyHash(policy) };
}

/** Hash of everything that affects execution (§8.1). */
export function policyHash(policy) {
  const pick = row => ({
    name: row.name, argv: row.argv, executable: row.executable, timeoutMinutes: row.timeoutMinutes, mode: row.mode,
    required: row.required, retries: row.retries, network: row.network, allowPs: row.allowPs === true,
  });
  return sha256(JSON.stringify({
    setup: (policy.setup ?? []).map(pick), checks: (policy.checks ?? []).map(pick), checkNetwork: policy.checkNetwork,
    setupInputs: policy.setupInputs ?? [], lifecycleScripts: policy.lifecycleScripts,
  }));
}

export function setupKeyOf(policy, tree) {
  return sha256(JSON.stringify({ setup: (policy.setup ?? []).map(row => ({ argv: row.argv, executable: row.executable, mode: row.mode })), lifecycleScripts: policy.lifecycleScripts, tree })).slice(0, 16);
}

/** Suggested checks from package.json scripts. Nothing runs until confirmed. */
export function suggestFromPackageJson(pkgText) {
  try {
    const pkg = JSON.parse(pkgText);
    const scripts = pkg?.scripts ?? {};
    return ['test', 'lint', 'typecheck', 'build'].filter(name => typeof scripts[name] === 'string')
      .map(name => ({ name, command: name === 'test' ? 'npm test' : `npm run ${name}`, mode: 'jail', required: name !== 'lint' }));
  } catch {
    return [];
  }
}

// ---- redaction ------------------------------------------------------------------------------------------------------

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const SECRET_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\b(?:sk|key|xai|gsk|pk|rk)-[A-Za-z0-9_-]{12,}/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/((?:api[_-]?key|secret|token|password)\s*[=:]\s*)["']?[A-Za-z0-9._~+/-]{12,}["']?/gi, '$1[redacted]'],
];

export function redactText(value) {
  let out = String(value ?? '').replace(ANSI, '').replace(/\r(?!\n)/g, '\n');
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Streaming redactor: holds back a short tail between chunks so a token split across chunks is still caught. */
export function createRedactor({ holdBack = 256, maxPending = 8192 } = {}) {
  let pending = '';
  let suppressing = false;
  return {
    push(chunk) {
      let text = String(chunk);
      let out = '';
      if (suppressing) {
        const ws = text.search(/[\s]/);
        if (ws < 0) return '';
        suppressing = false;
        text = text.slice(ws);
      }
      pending += text;
      if (pending.length <= holdBack) return out;
      // Cut at the last newline/space before the hold-back window, so no token straddles the cut.
      let cut = pending.length - holdBack;
      const ws = Math.max(pending.lastIndexOf('\n', cut), pending.lastIndexOf(' ', cut));
      if (ws > 0) {
        cut = ws + 1;
        const ready = pending.slice(0, cut);
        pending = pending.slice(cut);
        return out + redactText(ready);
      }
      if (pending.length > maxPending) {
        // Long unbroken token with no whitespace boundary: emit overflow marker and suppress until next whitespace.
        const nextWs = pending.search(/[\s]/);
        if (nextWs > 0) {
          const tail = pending.slice(nextWs);
          pending = '';
          return out + '[REDACTED-OVERFLOW]' + this.push(tail);
        }
        pending = '';
        suppressing = true;
        return out + '[REDACTED-OVERFLOW]';
      }
      return out;
    },
    flush() {
      if (suppressing) {
        suppressing = false;
        pending = '';
        return '';
      }
      const rest = redactText(pending);
      pending = '';
      return rest;
    },
  };
}

/** Bounded log: first quarter and last three quarters of `capBytes` are kept. */
export function createLogCapture(capBytes) {
  const headCap = Math.floor(capBytes / 4);
  const tailCap = capBytes - headCap;
  let head = '';
  let tail = '';
  let bytes = 0;
  let truncated = false;
  return {
    write(textChunk) {
      bytes += Buffer.byteLength(textChunk);
      if (head.length < headCap) {
        const take = textChunk.slice(0, headCap - head.length);
        head += take;
        textChunk = textChunk.slice(take.length);
      }
      if (textChunk) {
        tail += textChunk;
        if (tail.length > tailCap) { tail = tail.slice(tail.length - tailCap); truncated = true; }
      }
    },
    result() {
      const log = truncated ? `${head}\n… [output truncated] …\n${tail}` : head + tail;
      return { log, bytes, truncated, tail: log.slice(-16 * 1024) };
    },
  };
}

// ---- launch ---------------------------------------------------------------------------------------------------------

export function commandEnv({ tmp, pathDirs = [], cache, lifecycleDisabled = false, extra = {} } = {}) {
  const path = [...new Set([...(baseEnv.PATH ?? '').split(delimiter), ...pathDirs].filter(isAbsolute))].join(delimiter);
  const env = {
    PATH: path, HOME: tmp, TMPDIR: tmp, USER: baseEnv.USER, LOGNAME: baseEnv.LOGNAME, LANG: baseEnv.LANG ?? 'en_US.UTF-8',
    SHELL: '/bin/sh', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', MBA_IN_JAIL: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    npm_config_cache: cache ?? join(tmp, 'npm-cache'), npm_config_logs_dir: join(tmp, 'npm-logs'), npm_config_update_notifier: 'false',
    ...extra,
  };
  if (lifecycleDisabled) env.npm_config_ignore_scripts = 'true';
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
}

/**
 * Runs argv through the constant launch stub (§8.3): spawn → read identity → onStart(info) (the caller saves it)
 * → write "go". If the caller never writes "go" (server died), the stub exits 125 without running anything.
 * profile: SBPL text, or null for unjailed rows. Returns { exitCode, signal, timedOut, durationMs, log, bytes, truncated, tail }.
 */
export function runCommand({ argv, cwd, env, profile = null, timeoutMs = 15 * 60_000, signal, onStart, onOutput,
  logBytes = 1024 * 1024, identify = processIdentity, killGraceMs = 2000 }) {
  return new Promise((resolveRun, rejectRun) => {
    const stubArgv = ['/bin/sh', '-c', STUB, 'mba-stub', ...argv];
    const full = profile ? jailArgv(profile, stubArgv) : stubArgv;
    const started = Date.now();
    let child;
    try {
      child = spawn(full[0], full.slice(1), { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      rejectRun(error);
      return;
    }
    child.stdin?.on('error', () => {});
    const redactor = createRedactor();
    const capture = createLogCapture(logBytes);
    let live = 0;
    const emit = textChunk => {
      if (!textChunk) return;
      capture.write(textChunk);
      if (live < LIVE_CAP) {
        live += textChunk.length;
        onOutput?.(textChunk);
      }
    };
    child.stdout.on('data', chunk => emit(redactor.push(chunk)));
    child.stderr.on('data', chunk => emit(redactor.push(chunk)));
    let timedOut = false;
    let timer;
    let aborted = false;
    const stopGroup = async () => {
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGKILL']) {
        if (!groupAlive(child.pid)) return;
        try { process.kill(-child.pid, sig); } catch {}
        await new Promise(r => setTimeout(r, sig === 'SIGKILL' ? 50 : killGraceMs));
      }
    };
    const onAbort = () => { aborted = true; void stopGroup(); };
    child.on('error', error => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rejectRun(error);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      emit(redactor.flush());
      // Survivor check: anything left in the group is killed.
      if (groupAlive(child.pid)) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      resolveRun({ exitCode: code, signal: sig, timedOut, aborted, durationMs: Date.now() - started, ...capture.result() });
    });
    (async () => {
      const identity = child.pid ? await identify(child.pid) : null;
      const info = { kind: 'process', pid: child.pid, identity, boot: bootId() };
      await onStart?.(info);
      if (signal?.aborted) { aborted = true; child.stdin.end(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => { timedOut = true; void stopGroup(); }, timeoutMs);
      child.stdin.end('go\n');
    })().catch(() => { try { child.stdin.end(); } catch {} });
  });
}

function groupAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

let cachedBoot;
/** Machine boot time (seconds, rounded to 10 s) recorded with every process so a reboot never matches. */
export function bootId() {
  cachedBoot ??= String(Math.round((Date.now() / 1000 - uptime()) / 10) * 10);
  return cachedBoot;
}

// ---- setup and attempts ---------------------------------------------------------------------------------------------

/** Paths a jailed setup/check must never read: git data and the rest of the run directory. */
function gateDenies(ctx, extra = []) {
  return [ctx.repo.gitDir, ctx.target.toplevel, ...extra].filter(Boolean);
}

function attemptPaths(ctx) {
  return {
    setupRoot: join(ctx.runDir, 'gate', 'setup'),
    buildRoot: join(ctx.runDir, 'gate', 'build'),
    attemptRoot: join(ctx.runDir, 'gate', 'attempt'),
    cache: join(ctx.runDir, 'cache'),
    tmpRoot: join(ctx.runDir, 'tmp'),
  };
}

// Bound Node's package-scope lookup to the disposable checkout container. A
// manifest-less project otherwise probes protected ancestors on Node 24.
function gateCheckoutPath(dir, basename) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'package.json'), '{}\n', { flag: 'wx', mode: 0o600 });
  return basename.toLowerCase() === 'package.json' ? join(dir, 'work', basename) : join(dir, basename);
}

function freshTmp(ctx, label) {
  const dir = join(attemptPaths(ctx).tmpRoot, `${label}-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function jailFor(ctx, { writeRoots, readAllow = [], hardDenyRead = [], hardDenyWrite = [], network, allowPs, tmp }) {
  if (!ctx.jail?.available) throw new Error('The app jail is not available on this machine. Use user-run checks.');
  return buildProfile({
    writeRoots, tmpDir: tmp, readAllow: [...readAllow, ...(ctx.readAllow ?? []), ...(ctx.toolchainRoots ?? [])],
    readDeny: [ctx.dataDir].filter(Boolean), hardDenyRead, hardDenyWrite, network, mbaPort: ctx.mbaPort, allowPs,
  });
}

/** Containment check for ./relative executables, resolved against cwd and contained inside the checkout. */
function resolveRowArgv(row, checkout, cwd = checkout) {
  if (row.exeKind !== 'relative') return [row.executable ?? row.argv[0], ...row.argv.slice(1)];
  const abs = join(cwd, row.argv[0]);
  let real;
  try { real = realpathSync(abs); } catch { throw new Error(`"${row.argv[0]}" does not exist in the checkout.`); }
  const realCheckout = realpathSync(checkout);
  const rel = relative(realCheckout, real);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`"${row.argv[0]}" resolves outside the checkout.`);
  return [real, ...row.argv.slice(1)];
}

function topLevelEntries(list) {
  return [...new Set(list.map(p => p.replace(/\/$/, '')))];
}

function sizeOf(path) {
  let total = 0;
  const walk = p => {
    let st;
    try { st = lstatSync(p); } catch { return; }
    if (st.isDirectory()) for (const name of readdirSync(p)) walk(join(p, name));
    else total += st.size;
  };
  walk(path);
  return total;
}

/**
 * Setup for one tree (§8.2): reuse a recorded `ready` setup with the same key, else build at a single-use path,
 * record artifacts, move to gate/setup/<key>/<basename>, and remove older frozen setups.
 * ctx: { git, runDir, runId, repo, target, policy, jail, cache, ... }. hooks: { onStep(step), save() }.
 * Returns { setup, reused } or throws with { setupFailed: true, steps }.
 */
export async function ensureSetup(ctx, { sha, tree, existing = [], signal, onStep, lifecycle } = {}) {
  const policy = ctx.policy;
  const lifecycleScripts = lifecycle ?? policy.lifecycleScripts;
  const key = setupKeyOf({ ...policy, lifecycleScripts }, tree);
  const found = existing.find(s => s.key === key && s.state === 'ready' && existsSync(s.path));
  if (found) return { setup: found, reused: true };
  const paths = attemptPaths(ctx);
  const name = ctx.repo.basename;
  const nonceDir = join(paths.buildRoot, randomBytes(8).toString('hex'));
  const buildPath = gateCheckoutPath(nonceDir, name);
  mkdirSync(paths.cache, { recursive: true, mode: 0o700 });
  const steps = [];
  const record = { key, tree, sha, state: 'building', artifacts: [], steps, buildDir: nonceDir };
  await ctx.git.addDetached(ctx.repo.gitDir, buildPath, sha);
  const wt = await ctx.git.readWorktreeGitDir(buildPath);
  const fail = message => Object.assign(new Error(message), { setupFailed: true, record });
  try {
    for (const row of policy.setup) {
      const step = { name: row.name, state: 'running', startedAt: new Date().toISOString() };
      steps.push(step);
      await onStep?.(record);
      const tmp = freshTmp(ctx, 'setup');
      const cwd = ctx.target.prefix ? join(buildPath, ctx.target.prefix) : buildPath;
      let result;
      try {
        const profile = row.mode === 'unjailed' ? null : jailFor(ctx, {
          writeRoots: [nonceDir, paths.cache], readAllow: [paths.cache], tmp,
          hardDenyRead: gateDenies(ctx, [paths.setupRoot, join(ctx.runDir, 'work'), join(ctx.runDir, 'review')]),
          hardDenyWrite: [join(buildPath, '.git')], network: 'full', allowPs: row.allowPs,
        });
        result = await runCommand({
          argv: resolveRowArgv(row, buildPath, cwd), cwd, profile, signal, timeoutMs: row.timeoutMinutes * 60_000,
          env: commandEnv({ tmp, pathDirs: ctx.pathDirs, cache: paths.cache, lifecycleDisabled: lifecycleScripts === 'disabled' && npmFamily.has(row.argv[0]) }),
          logBytes: ctx.logBytes, identify: ctx.identify,
          onStart: async info => { step.process = info; await onStep?.(record); },
          onOutput: chunk => ctx.onOutput?.(`setup:${row.name}`, chunk),
        });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      const blob = ctx.blobs ? ctx.blobs.put(result.log, 'log') : null;
      Object.assign(step, {
        state: result.exitCode === 0 && !result.signal && !result.timedOut ? 'passed' : 'failed',
        exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, durationMs: result.durationMs,
        log: blob ? { hash: blob.hash, bytes: result.bytes, truncated: result.truncated } : undefined, tail: result.tail,
      });
      delete step.process;
      if (result.aborted) { step.state = 'cancelled'; throw Object.assign(fail('Setup was stopped.'), { cancelled: true }); }
      if (step.state !== 'passed') throw fail(`Setup "${row.name}" failed.`);
    }
    // Record artifacts: untracked and ignored top-level entries; tracked changes are a note only.
    const status = await ctx.git.treeStatus(wt, buildPath, { ignored: true });
    record.artifacts = topLevelEntries([...status.untracked, ...status.ignored]).filter(p => p !== '.git');
    record.trackedChanges = status.tracked.map(t => t.path);
    // Move and freeze.
    const dest = join(paths.setupRoot, key, name);
    if (existsSync(dest)) throw fail('The frozen setup destination already exists.');
    mkdirSync(dirname(dest), { recursive: true });
    try {
      await ctx.git.moveWorktree(ctx.repo.gitDir, buildPath, dest);
    } catch (error) {
      throw fail(`git refused to move the setup checkout: ${error.message}`);
    }
    rmSync(nonceDir, { recursive: true, force: true });
    record.path = dest;
    record.gitDir = await ctx.git.readWorktreeGitDir(dest);
    record.bytes = record.artifacts.reduce((sum, p) => sum + sizeOf(join(dest, p)), 0);
    record.state = 'ready';
    delete record.buildDir;
    // Keep one: remove older frozen setups.
    for (const old of existing) {
      if (old.key === key || !old.path) continue;
      await ctx.git.removeWorktree(ctx.repo.gitDir, old.path);
      try { ctx.git.removeInside(ctx.runDir, ctx.runId, dirname(old.path)); } catch {}
      old.state = 'removed';
    }
    return { setup: record, reused: false };
  } catch (error) {
    if (existsSync(buildPath)) await ctx.git.removeWorktree(ctx.repo.gitDir, buildPath).catch(() => {});
    rmSync(nonceDir, { recursive: true, force: true });
    if (!error.setupFailed) throw fail(error.message);
    throw error;
  }
}

/** True when a path or any parent component below `root` is a symlink. */
function crossesSymlink(root, rel) {
  let cur = root;
  for (const part of rel.split('/').slice(0, -1)) {
    cur = join(cur, part);
    try { if (lstatSync(cur).isSymbolicLink()) return true; } catch { return false; }
  }
  return false;
}

/** Steps 1–3 of §8.3: checkout, add setup artifacts (never replacing, never through a symlink), verify intact. */
export async function prepareAttempt(ctx, { sha, setup }) {
  const paths = attemptPaths(ctx);
  const id = randomBytes(6).toString('hex');
  const dir = join(paths.attemptRoot, id);
  const checkout = gateCheckoutPath(dir, ctx.repo.basename);
  await ctx.git.addDetached(ctx.repo.gitDir, checkout, sha);
  const wt = await ctx.git.readWorktreeGitDir(checkout);
  const skipped = [];
  for (const artifact of setup?.artifacts ?? []) {
    const src = join(setup.path, artifact);
    const dest = join(checkout, artifact);
    if (crossesSymlink(checkout, artifact)) { skipped.push(artifact); continue; }
    if (existsSync(dest) || (() => { try { lstatSync(dest); return true; } catch { return false; } })()) { skipped.push(artifact); continue; }
    try {
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, mode: constants.COPYFILE_FICLONE });
    } catch {
      skipped.push(artifact);
    }
  }
  const status = await ctx.git.treeStatus(wt, checkout);
  const overlap = status.tracked.map(t => t.path);
  return { id, dir, checkout, gitDir: wt, skipped, overlap };
}

export async function removeAttempt(ctx, attempt) {
  await ctx.git.removeWorktree(ctx.repo.gitDir, attempt.checkout).catch(() => {});
  try { ctx.git.removeInside(ctx.runDir, ctx.runId, attempt.dir); } catch {}
}

/** One attempt of one check: prepare, run in the jail (or the stub alone for unjailed), inspect, remove. */
export async function runAttempt(ctx, { row, sha, setup, n, signal, onStart }) {
  const paths = attemptPaths(ctx);
  const attempt = await prepareAttempt(ctx, { sha, setup });
  const rec = { n, skippedArtifacts: attempt.skipped };
  try {
    if (attempt.overlap.length) {
      return { ...rec, exitCode: null, failure: 'artifact-overlap', modifiedTracked: attempt.overlap, newFiles: [], durationMs: 0, tail: '' };
    }
    const tmp = freshTmp(ctx, 'check');
    const cwd = ctx.target.prefix ? join(attempt.checkout, ctx.target.prefix) : attempt.checkout;
    let result;
    try {
      const profile = row.mode === 'unjailed' ? null : jailFor(ctx, {
        writeRoots: [attempt.dir], readAllow: [paths.cache], tmp,
        hardDenyRead: gateDenies(ctx, [paths.setupRoot, paths.buildRoot, join(ctx.runDir, 'work'), join(ctx.runDir, 'review')]),
        hardDenyWrite: [join(attempt.checkout, '.git'), paths.cache], network: row.network ?? ctx.policy.checkNetwork, allowPs: row.allowPs,
      });
      result = await runCommand({
        argv: resolveRowArgv(row, attempt.checkout, cwd), cwd, profile, signal, timeoutMs: row.timeoutMinutes * 60_000,
        env: commandEnv({ tmp, pathDirs: ctx.pathDirs, cache: join(tmp, 'npm-cache') }), logBytes: ctx.logBytes, identify: ctx.identify,
        onStart, onOutput: chunk => ctx.onOutput?.(`check:${row.name}`, chunk),
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const status = await ctx.git.treeStatus(attempt.gitDir, attempt.checkout);
    const artifacts = new Set((setup?.artifacts ?? []).map(p => p.replace(/\/$/, '')));
    const newFiles = status.untracked.filter(p => !artifacts.has(p.replace(/\/$/, '')) && ![...artifacts].some(a => p.startsWith(a + '/')));
    const modifiedTracked = status.tracked.map(t => t.path);
    const blob = ctx.blobs ? ctx.blobs.put(result.log, 'log') : null;
    let failure;
    if (result.exitCode === 0 && !result.signal && !result.timedOut && modifiedTracked.length) failure = 'modified-tracked';
    return {
      ...rec, exitCode: result.exitCode, signal: result.signal ?? undefined, timedOut: result.timedOut, aborted: result.aborted,
      failure, durationMs: result.durationMs, modifiedTracked, newFiles,
      log: blob ? { hash: blob.hash, bytes: result.bytes, truncated: result.truncated } : undefined, tail: result.tail,
    };
  } finally {
    await removeAttempt(ctx, attempt);
  }
}

export function attemptPassed(a) {
  return a.exitCode === 0 && !a.signal && !a.timedOut && !a.failure && !(a.modifiedTracked?.length);
}

/**
 * Runs every non-user-run check of the policy on the candidate (§8.3, §8.4). User-run rows are returned as
 * `pending` for the runner to hold on. hooks.onResult(gate) is called after each attempt so the run can be saved.
 */
export async function runChecks(ctx, { gate, sha, setup, signal, onUpdate }) {
  for (const row of ctx.policy.checks) {
    let result = gate.results.find(r => r.name === row.name);
    if (!result) {
      result = { name: row.name, mode: row.mode, required: row.required, attempts: [] };
      gate.results.push(result);
    }
    if (result.state && result.state !== 'running') continue;
    if (row.mode === 'user-run') { result.state = 'pending-user'; continue; }
    result.state = 'running';
    await onUpdate?.();
    for (let n = 1; n <= 1 + row.retries; n++) {
      const attemptRec = { n, state: 'running' };
      result.attempts.push(attemptRec);
      const out = await runAttempt(ctx, {
        row, sha, setup, n, signal,
        onStart: async info => { attemptRec.process = info; await onUpdate?.(); },
      });
      Object.assign(attemptRec, out, { state: attemptPassed(out) ? 'passed' : 'failed' });
      delete attemptRec.process;
      for (const p of out.skippedArtifacts ?? []) if (!gate.skippedArtifacts.includes(p)) gate.skippedArtifacts.push(p);
      await onUpdate?.();
      if (out.aborted) { result.state = 'cancelled'; return { cancelled: true }; }
      if (attemptRec.state === 'passed') break;
    }
    const passedAttempt = result.attempts.find(a => a.state === 'passed');
    result.state = passedAttempt ? 'passed' : 'failed';
    result.flaky = Boolean(passedAttempt && passedAttempt.n > 1);
    await onUpdate?.();
  }
  return { cancelled: false };
}

/** Gate state from its results: passed when every required check has a passing attempt (§8.4). */
export function gateOutcome(gate, policy) {
  const required = policy.checks.filter(row => row.required);
  if (!policy.checks.length) return 'skipped';
  if (gate.results.some(r => r.state === 'pending-user')) return 'pending-user';
  if (gate.results.some(r => r.state === 'running')) return 'running';
  const ok = required.every(row => gate.results.find(r => r.name === row.name)?.state === 'passed');
  return ok ? 'passed' : 'failed';
}

export { jailAvailable, sha256 };

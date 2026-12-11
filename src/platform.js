// Platform capability matrix and portable process helpers for native Windows support.
// Pure module: every function takes the platform, environment and file probes it needs as injectable options, so
// the Windows paths are unit-tested on macOS. Darwin answers are fixed to today's behaviour: every capability on.
import { readFileSync, statSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import path from 'node:path';

export const DENIAL_CODE = 'unverified-platform';
export const WRAPPER_CODE = 'unsupported-wrapper';

/** Every gated feature, in display order. `unlockedBy` names the evidence that turns it on for native Windows. */
export const CAPABILITIES = [
  { id: 'ui', unlockedBy: 'the Windows startup smoke test' },
  { id: 'manual-planning', unlockedBy: 'the Windows startup smoke test' },
  { id: 'api-planning', unlockedBy: 'a native end-to-end API run and the DPAPI credential-storage tests' },
  { id: 'cli-planning', unlockedBy: 'the Windows Job Object containment check, per provider' },
  { id: 'custom-cli', unlockedBy: 'the Windows Job Object containment check, per provider' },
  { id: 'live-repo-read', unlockedBy: 'an enforced read-only boundary on Windows (later release), per provider' },
  { id: 'implementation', unlockedBy: 'verified isolation, git and worktree behaviour on Windows (later release)' },
  { id: 'checks', unlockedBy: 'a verified check-runner contract on Windows (later release)' },
  { id: 'delivery', unlockedBy: 'verified git and worktree delivery on Windows (later release)' },
];
export const capabilityIds = CAPABILITIES.map(c => c.id);

// Native Windows: on only what has Windows evidence. Turning a row on needs the evidence its `unlockedBy` names.
// api-planning: native end-to-end API run on Windows 11 (Node 24.14, 2026-12-09): env-var key, Anthropic
// claude-haiku-5-5 draft + review completed through the real server; DPAPI storage tests passed on the same machine.
const windowsAllowed = new Set(['ui', 'manual-planning', 'api-planning']);
// Built-in CLIs that passed the Job Object containment check on a real Windows machine under the Job Object launcher (version/discovery,
// launch through the job, cancel/timeout, crash during launch and run, nested job). Grow per provider only with
// that evidence. claude: Claude Code 2.1.310 on Windows 11, 2026-12-09 (fake-provider gate in
// test/win-job-launcher.test.js, plus the real claude.exe discovered, versioned and run through the job against a
// local fake endpoint). codex and agy were not installed on the test machine, so they stay off.
// codex: Codex CLI 0.175.0 (npm .cmd shim resolved to node + codex.js) on Windows 11, 2026-12-10: discovered,
// versioned, a real scratch call completed through the job, and a cancel mid-run left no Codex process behind.
// agy: Antigravity CLI 1.5.28 (%LOCALAPPDATA%\\agy\\bin\\agy.exe) on Windows 11, 2026-12-10: discovered, versioned, a real
// scratch call completed through the job (run in the owner's own session: agy's keyring sign-in is not readable over SSH),
// and a cancel mid-run left no agy process behind.
export const windowsCliProviders = Object.freeze(['claude', 'codex', 'agy']);
const windowsReasons = {
  'api-planning': 'API planning on Windows stays off until a native end-to-end API run and the DPAPI credential-storage tests pass.',
  'cli-planning': `On Windows only agent CLIs verified under the Job Object launcher are on: ${windowsCliProviders.join(', ') || 'none yet'}.`,
  'custom-cli': 'Custom agent CLIs on Windows stay off: each one needs its own Job Object containment check first.',
  'live-repo-read': 'Live repository read on Windows stays off until it has an enforced read-only boundary (planned for a later release).',
  implementation: 'Implementation on Windows stays off until isolation, git and worktree behaviour are verified (planned for a later release).',
  checks: 'Checks on Windows stay off until the check runner is verified there (planned for a later release).',
  delivery: 'Delivery on Windows stays off until git and worktree delivery are verified (planned for a later release).',
};
// UI and manual planning only start a local web server, so they stay usable on other platforms, unverified.
const baseAllowed = new Set(['ui', 'manual-planning']);

/** 'darwin' | 'win32' | 'wsl' | 'linux' | the raw platform name. */
export function detectPlatform({ platform = process.platform, env = process.env, release } = {}) {
  if (platform === 'linux') {
    const rel = release ?? safeRelease();
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(rel)) return 'wsl';
  }
  return platform;
}

function safeRelease() {
  try { return osRelease(); } catch { return ''; }
}

const platformLabel = id => ({ darwin: 'macOS', win32: 'Windows', wsl: 'WSL', linux: 'Linux' })[id] ?? id;

/**
 * One capability's answer: { id, allowed, verified, code?, reason?, providers? }. `options.provider` narrows the
 * per-provider row: cli-planning on Windows is on only for the providers in windowsCliProviders.
 */
export function checkCapability(id, options = {}) {
  if (!capabilityIds.includes(id)) throw new Error(`Unknown capability: ${id}`);
  const os = detectPlatform(options);
  if (os === 'darwin') return { id, allowed: true, verified: true };
  if (os === 'win32') {
    if (windowsAllowed.has(id)) return { id, allowed: true, verified: false };
    if (id === 'cli-planning') {
      const provider = options.provider;
      if (provider && windowsCliProviders.includes(provider)) return { id, allowed: true, verified: false, provider };
      const reason = provider
        ? `The ${provider} CLI is not yet verified on Windows under the Job Object launcher. Verified: ${windowsCliProviders.join(', ') || 'none'}.`
        : windowsReasons[id];
      return { id, allowed: false, verified: false, code: DENIAL_CODE, reason, providers: [...windowsCliProviders] };
    }
    return { id, allowed: false, verified: false, code: DENIAL_CODE, reason: windowsReasons[id] };
  }
  if (baseAllowed.has(id)) return { id, allowed: true, verified: false };
  return {
    id, allowed: false, verified: false, code: DENIAL_CODE,
    reason: `MBA is verified only on macOS (and, step by step, native Windows); ${platformLabel(os)} is not a supported platform.`,
  };
}

/** The whole matrix for Settings, GET /api/platform and the bridge. */
export function capabilityMatrix(options = {}) {
  const os = detectPlatform(options);
  return {
    platform: os,
    label: platformLabel(os),
    capabilities: CAPABILITIES.map(({ id, unlockedBy }) => ({ ...checkCapability(id, options), unlockedBy })),
  };
}

export class PlatformError extends Error {
  constructor(answer, platform) {
    super(answer.reason);
    this.code = answer.code;
    this.status = 403;
    this.payload = { code: answer.code, capability: answer.id, reason: answer.reason, platform };
  }
}

/** Throws a PlatformError (HTTP 403, code `unverified-platform`) when the capability is off on this platform. */
export function assertCapability(id, options = {}) {
  const answer = checkCapability(id, options);
  if (!answer.allowed) throw new PlatformError(answer, detectPlatform(options));
  return answer;
}

/** Capability a provider id needs for a planning call. */
export function providerCapability(id) {
  const value = String(id ?? '');
  if (value === 'manual') return 'manual-planning';
  if (value.startsWith('api:')) return 'api-planning';
  if (value.startsWith('custom:')) return 'custom-cli';
  return 'cli-planning';
}

// ---------------------------------------------------------------------------------------------------------------
// Portable environment and path helpers.

const pathApi = platform => (platform === 'win32' ? path.win32 : path.posix);

/** The real key for `name` in `env`: exact on POSIX, case-insensitive on Windows (`Path`, `PATH`, `path`). */
export function envKey(env, name, platform = process.platform) {
  if (!env) return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? name : undefined;
  if (Object.hasOwn(env, name)) return name;
  const lower = name.toLowerCase();
  return Object.keys(env).find(key => key.toLowerCase() === lower);
}

export function envGet(env, name, platform = process.platform) {
  const key = envKey(env, name, platform);
  return key === undefined ? undefined : env[key];
}

/** Absolute directories of a PATH value, split on the platform's delimiter (`;` on Windows, `:` elsewhere). */
export function splitPath(value, platform = process.platform) {
  const api = pathApi(platform);
  return String(value ?? '')
    .split(api.delimiter)
    .map(dir => (platform === 'win32' ? dir.trim().replace(/^"(.*)"$/, '$1') : dir))
    .filter(dir => dir && api.isAbsolute(dir));
}

/** PATH directories from an environment, honouring the case-insensitive Windows key. */
export function pathDirs(env = process.env, platform = process.platform) {
  return splitPath(envGet(env, 'PATH', platform), platform);
}

const defaultPathExt = ['.COM', '.EXE', '.BAT', '.CMD'];

/** Lower-cased PATHEXT extensions (Windows only; `['']` elsewhere). */
export function pathExts(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return [''];
  const raw = envGet(env, 'PATHEXT', platform);
  const list = raw ? raw.split(';').map(ext => ext.trim()).filter(ext => /^\.[A-Za-z0-9]+$/.test(ext)) : defaultPathExt;
  return [...new Set(list.map(ext => ext.toLowerCase()))];
}

const defaultIsFile = file => {
  try { return statSync(file).isFile(); } catch { return false; }
};

/**
 * Candidate file names for `name` in `dir`. On Windows a bare name is tried with every PATHEXT extension (in
 * order); a name that already carries a PATHEXT extension is tried as is first.
 */
export function executableCandidates(dir, name, { env = process.env, platform = process.platform } = {}) {
  const api = pathApi(platform);
  if (platform !== 'win32') return [api.join(dir, name)];
  const exts = pathExts(env, platform);
  const own = api.extname(name).toLowerCase();
  const names = own && exts.includes(own) ? [name] : exts.map(ext => name + ext);
  return names.map(file => api.join(dir, file));
}

/** First existing executable for `name` across `dirs` (default: PATH). PATHEXT-aware on Windows. */
export function findExecutable(name, { env = process.env, platform = process.platform, dirs, isFile = defaultIsFile } = {}) {
  const list = dirs ?? pathDirs(env, platform);
  for (const dir of list) {
    for (const candidate of executableCandidates(dir, name, { env, platform })) {
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Fixed git locations to try before PATH: Unix system paths, or the standard Git for Windows installs. */
export function gitLocations({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];
  const w = path.win32;
  const roots = [envGet(env, 'ProgramFiles', platform), envGet(env, 'ProgramW6432', platform), envGet(env, 'ProgramFiles(x86)', platform)]
    .filter(root => root && w.isAbsolute(root));
  const local = envGet(env, 'LOCALAPPDATA', platform);
  const out = [];
  for (const root of roots) out.push(w.join(root, 'Git', 'cmd', 'git.exe'), w.join(root, 'Git', 'bin', 'git.exe'));
  if (local && w.isAbsolute(local)) out.push(w.join(local, 'Programs', 'Git', 'cmd', 'git.exe'));
  return [...new Set(out)];
}

/** Git: fixed locations first, then a PATHEXT-aware PATH search (never a shell, never `which`). */
export function findGitExecutable({ env = process.env, platform = process.platform, isFile = defaultIsFile } = {}) {
  for (const candidate of gitLocations({ env, platform })) if (isFile(candidate)) return candidate;
  const found = findExecutable('git', { env, platform, isFile });
  // A git.cmd/git.bat on PATH is a wrapper, not Git for Windows' own launcher: only git.exe is accepted.
  if (found && platform === 'win32' && path.win32.extname(found).toLowerCase() !== '.exe') return null;
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Launch specs: shell:false always; `.exe` directly; a standard npm `.cmd` shim becomes `node <entrypoint>`;
// any other script wrapper is refused with a reason.

const shimLine = /"%_prog%"\s+"%dp0%\\([^"%\r\n]+)"\s+%\*/i;
const scriptExt = /\.(?:c|m)?js$/i;

/**
 * Parse a standard npm cmd-shim. Returns the absolute entrypoint, or null when the file is not a standard shim or
 * the entrypoint leaves the shim's package tree.
 */
export function parseNpmCmdShim(text, shimPath) {
  const w = path.win32;
  const source = String(text ?? '');
  if (!/SET\s+"_prog=/i.test(source) || !/%dp0%/i.test(source)) return null;
  const match = source.match(shimLine);
  if (!match) return null;
  const dir = w.dirname(shimPath);
  const entry = w.resolve(dir, match[1]);
  if (!scriptExt.test(entry)) return null;
  // npm puts global shims beside node_modules and local ones in node_modules\.bin: the target stays below the
  // shim's parent folder and inside a node_modules tree.
  const base = w.dirname(dir);
  const rel = w.relative(base, entry);
  if (!rel || rel.startsWith('..') || w.isAbsolute(rel)) return null;
  if (!/\\node_modules\\/i.test(entry)) return null;
  return entry;
}

/**
 * How to start an executable: { ok: true, command, args } (args go before the caller's own) or
 * { ok: false, code: 'unsupported-wrapper', reason }. POSIX paths are returned unchanged.
 */
export function resolveLaunch(file, { platform = process.platform, readFile = f => readFileSync(f, 'utf8'), isFile = defaultIsFile, execPath = process.execPath } = {}) {
  if (platform !== 'win32') return { ok: true, command: file, args: [] };
  const w = path.win32;
  const ext = w.extname(file).toLowerCase();
  if (ext === '.exe' || ext === '.com') return { ok: true, command: file, args: [] };
  const refuse = reason => ({ ok: false, code: WRAPPER_CODE, reason });
  if (ext === '.cmd') {
    let text;
    try { text = readFile(file); } catch { return refuse(`Could not read ${w.basename(file)} to check it is a standard npm shim.`); }
    const entry = parseNpmCmdShim(text, file);
    if (!entry) return refuse(`${w.basename(file)} is not a standard npm shim; MBA only runs .exe files and npm .cmd shims (no shell).`);
    if (!isFile(entry)) return refuse(`The npm shim ${w.basename(file)} points at a missing script.`);
    const local = w.join(w.dirname(file), 'node.exe');
    return { ok: true, command: isFile(local) ? local : execPath, args: [entry], shim: file };
  }
  if (ext === '.bat' || ext === '.ps1') {
    return refuse(`${w.basename(file)} is a ${ext.slice(1)} script; MBA only runs .exe files and npm .cmd shims, never through a shell.`);
  }
  return refuse(`${w.basename(file)} is not a Windows executable (.exe) or an npm .cmd shim.`);
}

/** Null device for the platform (`NUL` on Windows); same string as os.devNull on the running host. */
export function devNullFor(platform = process.platform) {
  return platform === 'win32' ? '\\\\.\\nul' : '/dev/null';
}

/**
 * Null device for git's own config/hook paths. Git for Windows rejects os.devNull (`\\.\nul`: "unable to access")
 * but accepts `NUL` (verified with git 2.52.0.windows.1); elsewhere it is `/dev/null`.
 */
export function gitDevNull(platform = process.platform) {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

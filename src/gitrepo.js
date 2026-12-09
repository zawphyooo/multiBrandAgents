// The only module that runs git for implement runs (plan §6). Every call is execFile with shell: false, an
// absolute git path, --no-pager, an explicit --git-dir, and an environment with global/system config disabled.
// Commands against the user's repository are a fixed list and carry the neutralised profile (§6.4), recomputed
// at the start of every source-side operation. The module never runs push, fetch, pull, clone, remote or submodule.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findGitExecutable, gitDevNull } from './platform.js';

// Git's null device: `/dev/null` on Darwin (unchanged), `NUL` for Git for Windows.
const devNull = gitDevNull();

// Keep baseEnv self-contained (same allowlist as providers.js) to avoid circular imports with local-files.js -> providers.js.
const baseEnv = Object.fromEntries(
  ['HOME', 'PATH', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'SystemRoot', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP']
    .filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]),
);

export const ZERO_OID = '0000000000000000000000000000000000000000';
export const markerFile = '.mba-run';
const MiB = 1024 * 1024;
export const snapshotLimits = { largeFile: 5 * MiB, total: 50 * MiB };

// Source-side subcommands (§6.4 rule 3). Anything else against the user's repo is refused.
// `hash-object` is only ever run without -w (compare a working-tree file with a blob id, §12.3).
const SOURCE_READ = new Set(['rev-parse', 'symbolic-ref', 'config', 'status', 'ls-files', 'check-attr', 'diff-files', 'version', 'hash-object', 'log']);
const SOURCE_DELIVERY = new Set(['unpack-objects', 'update-ref', 'read-tree', 'checkout-index', 'update-index', 'apply']);

export class GitError extends Error {
  constructor(message, { code, stderr, args } = {}) {
    super(message);
    this.code = code;
    this.stderr = stderr;
    this.args = args;
  }
}

function findGit() {
  // Windows: Git for Windows locations, then a PATHEXT-aware PATH search (git.exe only). Darwin is unchanged.
  if (process.platform === 'win32') return findGitExecutable();
  for (const candidate of ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']) {
    try {
      const real = realpathSync(candidate);
      if (existsSync(real)) return candidate;
    } catch {}
  }
  try {
    const found = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8', env: baseEnv }).trim();
    if (isAbsolute(found)) return found;
  } catch {}
  return null;
}

export const gitEnv = {
  ...baseEnv,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_LFS_SKIP_SMUDGE: '1',
  GIT_ADVICE: '0',
};

function defaultExec(gitPath) {
  return (args, { cwd, env, input, buffer = false, maxBuffer = 64 * MiB, timeout } = {}) => new Promise((resolveExec, reject) => {
    const child = execFile(gitPath, ['--no-pager', ...args], {
      cwd, env, shell: false, maxBuffer, timeout, encoding: buffer ? 'buffer' : 'utf8', windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      resolveExec({ code: error ? error.code : 0, stdout, stderr: String(stderr ?? '') });
    });
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

let cachedGitPath;
function resolvedGitPath(explicit) {
  if (explicit) return explicit;
  cachedGitPath ??= findGit();
  return cachedGitPath;
}

/**
 * Lists the effective filter drivers and config-based hooks for a repository (never --local, so include.path is
 * followed). Throws `{ refusal: 'unsafe-driver-name' }` if any driver/hook name cannot be neutralised safely.
 */
export async function effectiveDrivers({ gitDir, toplevel }, { run, gitPath } = {}) {
  const execFn = run ?? (resolvedGitPath(gitPath) ? defaultExec(resolvedGitPath(gitPath)) : null);
  if (!execFn) throw new Error('git was not found.');
  const env = { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' };
  const result = await execFn(
    ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', `--git-dir=${gitDir}`, 'config', '-z', '--name-only', '--get-regexp', '^(filter|hook)\\.'],
    { cwd: toplevel, env },
  );
  const names = parseDriverNames(result.code === 0 ? result.stdout : '');
  if (names.bad.length) {
    throw Object.assign(new Error('A filter driver or hook name in this repository contains "=" or a line break, so it cannot be neutralised safely.'), { refusal: 'unsafe-driver-name' });
  }
  return names;
}

/**
 * Neutralised read-only git command for untrusted folders (used by local-files.js and digest.js).
 * Always resolves to `{ ok, stdout, limit, reason }` and never throws or inherits server secrets.
 */
export async function readOnlyGit(root, args, { timeout = 4000, maxBuffer = MiB, gitPath } = {}) {
  const bin = resolvedGitPath(gitPath);
  if (!bin) return { ok: false, stdout: '', limit: null, reason: 'no-git' };
  const env = { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' };
  const runRaw = (argv, cwd) => new Promise(resolveRaw => {
    const child = execFile(bin, ['--no-pager', ...argv], {
      cwd, env, shell: false, timeout, maxBuffer, encoding: 'utf8', windowsHide: true,
    }, (error, stdout) => {
      if (!error) return resolveRaw({ ok: true, stdout: String(stdout ?? ''), limit: null, reason: null });
      const limit = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? 'git-output-cap'
        : error.killed || error.signal ? 'git-timeout' : null;
      resolveRaw({ ok: false, stdout: typeof stdout === 'string' ? stdout : '', limit, reason: limit ?? 'git-error' });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });

  // 1. Discover toplevel and gitDir under neutral config.
  const probe = await runRaw([...neutralArgs(), 'rev-parse', '--is-inside-work-tree', '--show-toplevel', '--absolute-git-dir'], root);
  if (!probe.ok) return { ok: false, stdout: '', limit: probe.limit, reason: probe.limit ?? 'not-a-repo' };
  const [inside, toplevel, gitDir] = probe.stdout.trim().split('\n');
  if (inside !== 'true' || !toplevel || !gitDir) return { ok: false, stdout: '', limit: null, reason: 'not-a-repo' };

  // 2. Discover effective filter/hook drivers (following include.path) before running any worktree command.
  let profile;
  try {
    profile = await effectiveDrivers({ gitDir, toplevel }, {
      run: async (argv, opts) => {
        const r = await runRaw(argv, opts.cwd);
        return { code: r.ok ? 0 : 1, stdout: r.stdout, stderr: '' };
      },
    });
  } catch (error) {
    if (error.refusal === 'unsafe-driver-name') return { ok: false, stdout: '', limit: null, reason: 'unsafe-driver-name' };
    return { ok: false, stdout: '', limit: null, reason: 'config-error' };
  }

  // 3. Execute requested read-only subcommand with full neutralised driver profile.
  const finalArgs = [...args];
  if (finalArgs[0] === 'status' && !finalArgs.some(a => a.startsWith('--ignore-submodules'))) {
    finalArgs.push('--ignore-submodules=all');
  }
  return runRaw([...neutralArgs(profile), `--git-dir=${gitDir}`, `--work-tree=${toplevel}`, ...finalArgs], root);
}

/** ASCII slug of a title for branch names: [a-z0-9-], at most 40 characters; '' for non-ASCII titles. */
export function slugOf(title) {
  const ascii = String(title ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '');
  if (/[^\u0000-\u007f]/.test(ascii.replace(/[\s\p{P}]/gu, ''))) return '';
  return ascii.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

export function branchName(title, runId, prefix = 'mba/') {
  const id8 = String(runId).replace(/-/g, '').slice(0, 8);
  const slug = slugOf(title);
  return `${prefix}${slug || 'run'}-${id8}`;
}

/** Names of filter drivers and config-based hooks from `config -z --name-only --get-regexp` output. */
export function parseDriverNames(raw) {
  const filters = new Set();
  const hooks = new Set();
  const bad = [];
  for (const key of String(raw ?? '').split('\0')) {
    if (!key) continue;
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    if (first < 0 || first === last) continue; // one dot: no name
    const section = key.slice(0, first).toLowerCase();
    const name = key.slice(first + 1, last);
    if (/[=\n\r\0]/.test(name)) { bad.push(name); continue; }
    if (section === 'filter') filters.add(name);
    else if (section === 'hook') hooks.add(name);
  }
  return { filters: [...filters], hooks: [...hooks], bad };
}

/** -c flags that neutralise every program the repo config can name (§6.4 rule 2). */
// Read-only history for the git graph panel: one record per commit, fields split by US, records by RS.
const LOG_FORMAT = '%H%x1f%P%x1f%an%x1f%at%x1f%s%x1f%D%x1e';
export const graphLimit = 200;
const logArgs = max => ['--no-color', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--no-mailmap', '--topo-order',
  `--max-count=${Math.max(1, Math.min(graphLimit, max | 0))}`, `--format=${LOG_FORMAT}`];

export function parseGraphLog(text) {
  return String(text ?? '').split('\x1e').map(rec => rec.replace(/^\n+/, '')).filter(Boolean).map(rec => {
    const [sha, parents = '', author = '', at = '0', subject = '', refs = ''] = rec.split('\x1f');
    return {
      sha, parents: parents.split(' ').filter(Boolean), author: author.slice(0, 200), time: Number(at) || 0,
      subject: subject.slice(0, 300), refs: refs.split(', ').map(r => r.trim()).filter(Boolean).slice(0, 20),
    };
  }).filter(c => /^[0-9a-f]{40,64}$/.test(c.sha));
}

/** Revisions given to `git log`: object ids, `^<id>`, or a full ref name under refs/heads/. Nothing that starts with '-'. */
function safeRev(rev) {
  return typeof rev === 'string' && (/^\^?[0-9a-f]{40,64}$/.test(rev) || /^refs\/heads\/[A-Za-z0-9._\/-]{1,200}$/.test(rev)) && !rev.includes('..');
}

export function neutralArgs({ filters = [], hooks = [] } = {}) {
  const out = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'submodule.recurse=false'];
  for (const name of filters) {
    out.push('-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`);
  }
  for (const name of hooks) out.push('-c', `hook.${name}.enabled=false`);
  return out;
}

/** The two commands shown for landing a kept branch by hand (§11.1). One function, tested strings. */
export function manualLandingCommands(branch) {
  return {
    squash: [`git merge --squash --no-overwrite-ignore ${branch}`, 'git commit'],
    fastForward: [`git merge --ff-only --no-overwrite-ignore ${branch}`],
  };
}

function splitZ(text) {
  return String(text ?? '').split('\0').filter(Boolean);
}

/** status --porcelain=v2 -z entries: [{ kind, xy, path, orig }] */
export function parseStatusV2(raw) {
  const parts = String(raw ?? '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    const kind = line[0];
    if (kind === '1') {
      const f = line.split(' ');
      out.push({ kind: 'changed', xy: f[1], path: f.slice(8).join(' ') });
    } else if (kind === '2') {
      const f = line.split(' ');
      out.push({ kind: 'renamed', xy: f[1], path: f.slice(9).join(' '), orig: parts[++i] });
    } else if (kind === 'u') {
      const f = line.split(' ');
      out.push({ kind: 'unmerged', xy: f[1], path: f.slice(10).join(' ') });
    } else if (kind === '?') {
      out.push({ kind: 'untracked', path: line.slice(2) });
    } else if (kind === '!') {
      out.push({ kind: 'ignored', path: line.slice(2) });
    }
  }
  return out;
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * createGit({ gitPath, exec, onCall }): the git layer. `exec(args, opts)` is injectable for tests; `onCall` sees
 * every command (args and cwd) so tests can assert what touched the source repository.
 */
export function createGit({ gitPath = findGit(), exec, onCall } = {}) {
  if (!gitPath) throw new Error('git was not found.');
  const run = exec ?? defaultExec(gitPath);
  const queues = new Map();

  // Per-repository promise queue (§6.2).
  function queued(key, fn) {
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(key, next.catch(() => {}));
    return next;
  }

  async function git(args, { cwd, env = gitEnv, input, buffer, allowFail = false, source = false } = {}) {
    onCall?.({ args, cwd, source });
    const result = await run(args, { cwd, env, input, buffer });
    if (result.code !== 0 && !allowFail) {
      const stderr = String(result.stderr ?? '').trim().slice(0, 600);
      throw new GitError(`git ${args.find(a => !a.startsWith('-') && !a.includes('=') && !a.includes('/')) ?? ''} failed: ${stderr || `exit ${result.code}`}`, { code: result.code, stderr, args });
    }
    return result;
  }

  const out = async (args, opts) => String((await git(args, opts)).stdout).trim();
  const out2 = out;

  // ---- the user's repository -------------------------------------------------------------------------------------

  /** One source-side command. `profile` is the neutralised driver list for this operation. */
  function src(facts, profile, sub, args, opts = {}) {
    const name = sub;
    if (!SOURCE_READ.has(name) && !SOURCE_DELIVERY.has(name)) throw new Error(`git ${name} is not allowed against the source repository.`);
    const reads = SOURCE_READ.has(name);
    const env = { ...gitEnv, ...(reads ? { GIT_OPTIONAL_LOCKS: '0' } : {}) };
    const pre = profile ? neutralArgs(profile) : ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false'];
    return git([...pre, `--git-dir=${facts.gitDir}`, `--work-tree=${facts.toplevel}`, name, ...args], { cwd: facts.toplevel, env, source: true, ...opts });
  }

  /** Lists the effective filter drivers and config-based hooks (never --local: misses include.path). */
  async function sourceProfile(facts) {
    return effectiveDrivers(facts, {
      run: (args, opts) => git(args, { ...opts, allowFail: true, source: true }),
    });
  }

  async function version() {
    const text = await out(['version']);
    const m = text.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    return { text, major: Number(m?.[1] ?? 0), minor: Number(m?.[2] ?? 0) };
  }

  /**
   * Config-only probe of a folder (§6.4 rule 1), then the neutralised read-only facts. Returns
   * { facts, refusals: [{ id, message }], warnings: [{ id, ... }] }. Nothing is written anywhere.
   */
  async function preflight(folder, { implRoot } = {}) {
    const refusals = [];
    const warnings = [];
    const refuse = (id, message) => { refusals.push({ id, message }); return { facts: null, refusals, warnings }; };
    if (typeof folder !== 'string' || !isAbsolute(folder)) return refuse('not-absolute', 'Choose an absolute folder path.');
    let root;
    try { root = realpathSync(folder); } catch { return refuse('missing', 'The folder does not exist.'); }
    const v = await version();
    if (v.major < 2 || (v.major === 2 && v.minor < 40)) return refuse('git-too-old', `git ${v.major}.${v.minor} is older than 2.40.`);
    if (process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) return refuse('alternates', 'GIT_ALTERNATE_OBJECT_DIRECTORIES is set in the server environment.');
    const probe = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', '-C', root];
    const top = await git([...probe, 'rev-parse', '--is-bare-repository', '--is-shallow-repository', '--show-toplevel',
      '--absolute-git-dir', '--git-common-dir', '--show-prefix'], { cwd: root, allowFail: true, source: true });
    if (top.code !== 0) return refuse('not-git', 'This folder is not inside a git repository.');
    const [bare, shallow, toplevel, gitDir, commonDirRaw, prefix = ''] = String(top.stdout).split('\n');
    if (bare === 'true') return refuse('bare', 'Bare repositories are not supported.');
    if (shallow === 'true') return refuse('shallow', 'Shallow clones are not supported.');
    const commonDir = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(root, commonDirRaw);
    const objectsDir = join(realpathSync(commonDir), 'objects');
    if (existsSync(join(objectsDir, 'info', 'alternates'))) return refuse('alternates', 'This repository borrows objects from another store (objects/info/alternates).');
    const cfg = async key => (await git([...probe, 'config', '--get', key], { cwd: root, allowFail: true, source: true })).stdout.trim();
    if (await cfg('extensions.partialClone') || await cfg('remote.origin.promisor') === 'true') return refuse('partial', 'Partial clones are not supported (they could fetch over the network).');
    const head = await git([...probe, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: root, allowFail: true, source: true });
    if (head.code !== 0) return refuse('no-commits', 'The repository has no commits yet.');
    const baseSha = head.stdout.trim();
    const ref = await git([...probe, 'symbolic-ref', '-q', 'HEAD'], { cwd: root, allowFail: true, source: true });
    const objectFormat = (await git([...probe, 'rev-parse', '--show-object-format'], { cwd: root, allowFail: true, source: true })).stdout.trim() || 'sha1';
    const realTop = realpathSync(toplevel);
    if (implRoot && within(realTop, (() => { try { return realpathSync(implRoot); } catch { return resolve(implRoot); } })())) {
      return refuse('root-inside-repo', 'The implementation folder (Settings → Implementation) is inside this repository.');
    }
    const facts = {
      root, toplevel: realTop, prefix: prefix.replace(/\/$/, ''), gitDir: realpathSync(gitDir), commonDir: realpathSync(commonDir),
      objectsDir, objectFormat, baseSha, baseRef: ref.code === 0 ? ref.stdout.trim() : null, gitVersion: v.text,
    };
    let profile;
    try { profile = await sourceProfile(facts); } catch (error) { return refuse(error.refusal ?? 'config', error.message); }
    // Read-only facts under the neutralised profile.
    const status = parseStatusV2((await src(facts, profile, 'status', ['--porcelain=v2', '-z', '-uall', '--ignore-submodules=all'])).stdout);
    const filtered = await filteredPaths(facts, profile);
    const filteredSet = new Set(filtered);
    const dirty = status.filter(item => !filteredSet.has(item.path));
    facts.dirty = dirty.length;
    facts.dirtyPaths = dirty.slice(0, 50).map(item => item.path);
    facts.filtered = filtered.length;
    const lsMods = (await src(facts, profile, 'ls-files', ['-z', '--', '.gitmodules'])).stdout;
    if (splitZ(lsMods).length) warnings.push({ id: 'submodules', message: 'Submodules are not initialised in the workspace.' });
    if (filtered.length) warnings.push({ id: 'filtered-paths', count: filtered.length, message: 'Paths with filter= attributes appear as stored blobs (for example LFS pointers); their state is not checked.' });
    return { facts, refusals, warnings };
  }

  async function filteredPaths(facts, profile) {
    const files = splitZ((await src(facts, profile, 'ls-files', ['-z'])).stdout);
    if (!files.length) return [];
    const attr = await src(facts, profile, 'check-attr', ['-z', '--stdin', 'filter'], { input: files.join('\0') + '\0' });
    const parts = String(attr.stdout).split('\0');
    const outList = [];
    for (let i = 0; i + 2 < parts.length; i += 3) {
      if (parts[i + 2] && !['unspecified', 'unset'].includes(parts[i + 2])) outList.push(parts[i]);
    }
    return outList;
  }

  /** Is the base commit still readable from the source object store? */
  async function hasCommit(facts, sha) {
    const r = await git(['-c', 'core.hooksPath=' + devNull, `--git-dir=${facts.gitDir}`, 'rev-parse', '--verify', '-q', `${sha}^{commit}`], { cwd: facts.toplevel, allowFail: true, source: true });
    return r.code === 0;
  }

  /** Does `path` exist in the source repo's commit `sha`? (read-only, neutralised profile) */
  async function pathAtCommit(facts, sha, path) {
    const profile = await sourceProfile(facts);
    const r = await src(facts, profile, 'rev-parse', ['--verify', '-q', `${sha}:${path}`], { allowFail: true });
    return r.code === 0;
  }

  // ---- private repository ----------------------------------------------------------------------------------------

  function userExcludes() {
    // `config --get` sees the user's global configuration (the one exception, §6.2): it only reads values.
    try {
      const value = execFileSync(gitPath, ['config', '--get', 'core.excludesFile'], { encoding: 'utf8', env: { ...baseEnv, GIT_CONFIG_NOSYSTEM: '1' }, shell: false, windowsHide: true }).trim();
      const path = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
      return path && isAbsolute(path) && existsSync(path) ? readFileSync(path, 'utf8').slice(0, 256 * 1024) : '';
    } catch {
      const fallback = join(homedir(), '.config', 'git', 'ignore');
      try { return existsSync(fallback) ? readFileSync(fallback, 'utf8').slice(0, 256 * 1024) : ''; } catch { return ''; }
    }
  }

  /** Reads the user's identity for display and later commits (global config visible; reads only). */
  function userIdentity(facts) {
    const read = key => {
      try {
        return execFileSync(gitPath, ['--git-dir', facts.gitDir, 'config', '--get', key], { encoding: 'utf8', env: { ...baseEnv, GIT_CONFIG_NOSYSTEM: '1' }, shell: false, windowsHide: true }).trim();
      } catch { return ''; }
    };
    return { name: read('user.name'), email: read('user.email') };
  }

  /**
   * §7.2: bare private repo with alternates → worktree on a new branch at the base commit. Returns the repo record.
   * runDir must not exist yet (or be empty apart from the marker).
   */
  async function createPrivateRepo({ runDir, runId, facts, branch, includeUserExcludes = true }) {
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(runDir, markerFile), runId + '\n', { mode: 0o600 });
    const gitDir = join(runDir, 'repo.git');
    await git(['init', '-q', '--bare', `--object-format=${facts.objectFormat}`, '--template=', gitDir], { cwd: runDir });
    const set = (key, value) => git([`--git-dir=${gitDir}`, 'config', key, value], { cwd: runDir });
    const excludes = join(runDir, 'excludes');
    let excludeText = includeUserExcludes ? userExcludes() : '';
    try { excludeText += '\n' + readFileSync(join(facts.commonDir, 'info', 'exclude'), 'utf8').slice(0, 256 * 1024); } catch {}
    writeFileSync(excludes, excludeText, { mode: 0o600 });
    for (const [key, value] of [['core.hooksPath', devNull], ['core.fsmonitor', 'false'], ['gc.auto', '0'],
      ['commit.gpgsign', 'false'], ['core.quotepath', 'false'], ['core.excludesFile', excludes], ['advice.detachedHead', 'false']]) {
      await set(key, value);
    }
    mkdirSync(join(gitDir, 'objects', 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), facts.objectsDir + '\n', { mode: 0o600 });
    const name = basename(facts.toplevel) || 'repo';
    const work = join(runDir, 'work', name);
    mkdirSync(dirname(work), { recursive: true });
    if ((await git(['check-ref-format', `refs/heads/${branch}`], { allowFail: true })).code !== 0) throw new Error('Invalid branch name.');
    await git([`--git-dir=${gitDir}`, 'worktree', 'add', '-q', '-b', branch, work, facts.baseSha], { cwd: runDir });
    const workGitDir = await readWorktreeGitDir(work);
    const head = await out([`--git-dir=${workGitDir}`, `--work-tree=${work}`, 'rev-parse', 'HEAD'], { cwd: work });
    if (head !== facts.baseSha) throw new Error('The workspace checkout does not match the base commit.');
    const status = await out([`--git-dir=${workGitDir}`, `--work-tree=${work}`, 'status', '--porcelain=v2', '-z', '-uall'], { cwd: work });
    if (status) throw new Error('The new workspace is not clean.');
    return { dir: runDir, gitDir, work, workGitDir, branch, basename: name, state: 'ready' };
  }

  // Worktree git dirs are read back from git right after creation, never derived from a path (git picks the name).
  async function readWorktreeGitDir(path) {
    const dir = await out(['-C', path, 'rev-parse', '--absolute-git-dir'], { cwd: path });
    return realpathSync(dir);
  }

  const wt = repo => [`--git-dir=${repo.workGitDir}`, `--work-tree=${repo.work}`];

  async function treeOf(gitDir, rev) {
    return out([`--git-dir=${gitDir}`, 'rev-parse', `${rev}^{tree}`]);
  }

  async function workspaceStatus(repo) {
    return parseStatusV2((await git([...wt(repo), 'status', '--porcelain=v2', '-z', '-uall'], { cwd: repo.work, env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' } })).stdout);
  }

  /**
   * §7.5 snapshot: guards before staging (size, binary, symlink escape), then add -A minus excluded setup artifacts
   * and commit with trailers. A clean workspace whose HEAD moved (the user committed) is adopted as-is.
   * Returns { sha, tree, committed, warnings, tooLarge }.
   */
  async function snapshot(repo, { message, authorName = 'MBA', authorEmail = 'mba@localhost', trailers = {}, exclude = [], limits = snapshotLimits } = {}) {
    return queued(repo.gitDir, async () => {
      const status = await workspaceStatus(repo);
      const warnings = [];
      let total = 0;
      const realWork = realpathSync(repo.work);
      for (const item of status) {
        if (item.kind === 'ignored') continue;
        const abs = join(repo.work, item.path);
        let st;
        try { st = lstatSync(abs); } catch { continue; }
        if (st.isSymbolicLink()) {
          let target;
          try { target = realpathSync(abs); } catch { target = null; }
          if (!target || !within(realWork, target)) warnings.push({ id: 'symlink-escape', paths: [item.path] });
          continue;
        }
        if (!st.isFile()) continue;
        total += st.size;
        if (st.size > limits.largeFile) warnings.push({ id: 'large-file', paths: [item.path], bytes: st.size });
        else if (st.size > 0) {
          const head = readFileSync(abs).subarray(0, 8000);
          if (head.includes(0)) warnings.push({ id: 'binary-added', paths: [item.path] });
        }
      }
      if (total > limits.total) return { tooLarge: true, bytes: total, warnings };
      const pathspec = ['--', '.', ...exclude.map(path => `:(exclude,literal)${path}`)];
      await git([...wt(repo), 'add', '-A', ...pathspec], { cwd: repo.work });
      const indexTree = await out([...wt(repo), 'write-tree'], { cwd: repo.work });
      const headSha = await out([...wt(repo), 'rev-parse', 'HEAD'], { cwd: repo.work });
      const headTree = await treeOf(repo.workGitDir, 'HEAD');
      // A resolved merge (resolve-conflicts pass) is committed even when its tree equals HEAD's.
      const merging = existsSync(join(repo.workGitDir, 'MERGE_HEAD'));
      if (indexTree === headTree && !merging) return { sha: headSha, tree: headTree, committed: false, warnings };
      const body = [message || 'MBA snapshot', '', ...Object.entries(trailers).map(([k, v]) => `${k}: ${v}`)].join('\n') + '\n';
      const env = {
        ...gitEnv, GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_COMMITTER_NAME: 'MBA', GIT_COMMITTER_EMAIL: 'mba@localhost',
      };
      await git(['-c', 'core.hooksPath=' + devNull, ...wt(repo), 'commit', '-q', '--no-verify', '--no-gpg-sign', '-F', '-'], { cwd: repo.work, env, input: body });
      const sha = await out([...wt(repo), 'rev-parse', 'HEAD'], { cwd: repo.work });
      return { sha, tree: await treeOf(repo.workGitDir, sha), committed: true, warnings };
    });
  }

  /** Trailers of a commit (crash recovery: adopt a snapshot commit made before the save). */
  async function commitTrailers(gitDir, sha) {
    const text = await out([`--git-dir=${gitDir}`, 'log', '-1', '--format=%(trailers:only,unfold)', sha]);
    const map = {};
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Za-z-]+):\s*(.*)$/);
      if (m) map[m[1]] = m[2];
    }
    return map;
  }

  async function branchHead(repo) {
    return out([`--git-dir=${repo.gitDir}`, 'rev-parse', `refs/heads/${repo.branch}`]);
  }

  /** §9.1 diff: files with status and counts, the text patch, and the binary export patch. */
  async function diff(gitDir, base, head) {
    const flags = ['--no-ext-diff', '--no-textconv', '-M'];
    const g = [`--git-dir=${gitDir}`];
    const nameStatus = splitZ((await git([...g, 'diff', ...flags, '--name-status', '-z', base, head])).stdout);
    const files = [];
    for (let i = 0; i < nameStatus.length;) {
      const status = nameStatus[i++];
      if (status.startsWith('R') || status.startsWith('C')) files.push({ status: status[0], from: nameStatus[i++], path: nameStatus[i++] });
      else files.push({ status: status[0], path: nameStatus[i++] });
    }
    const numstat = String((await git([...g, 'diff', ...flags, '--numstat', '-z', base, head])).stdout).split('\0');
    const counts = new Map();
    for (let i = 0; i < numstat.length; i++) {
      const rec = numstat[i];
      if (!rec) continue;
      const [added, removed, path] = rec.split('\t');
      let key = path;
      if (path === '') { i += 2; key = numstat[i]; } // rename: "a\tb\t\0from\0to"
      counts.set(key, { added: added === '-' ? 0 : Number(added), removed: removed === '-' ? 0 : Number(removed), binary: added === '-' });
    }
    const modes = String((await git([...g, 'diff', ...flags, '--raw', '-z', base, head])).stdout).split('\0');
    const modeOf = new Map();
    for (let i = 0; i < modes.length; i++) {
      const rec = modes[i];
      if (!rec.startsWith(':')) continue;
      const [oldMode, newMode] = rec.slice(1).split(' ');
      const status = rec.split(' ')[4] ?? '';
      const path = status.startsWith('R') || status.startsWith('C') ? modes[i + 2] : modes[i + 1];
      modeOf.set(path, { oldMode, newMode });
    }
    let added = 0;
    let removed = 0;
    for (const file of files) {
      Object.assign(file, counts.get(file.path) ?? { added: 0, removed: 0, binary: false }, modeOf.get(file.path) ?? {});
      added += file.added;
      removed += file.removed;
    }
    const patch = String((await git([...g, 'diff', ...flags, base, head])).stdout);
    const exportPatch = String((await git([...g, 'diff', ...flags, '--binary', '--full-index', base, head])).stdout);
    return { base, head, files, stats: { files: files.length, added, removed }, patch, exportPatch };
  }

  /** Content of one file at a commit (for check-definition warnings). Null when absent. */
  async function showFile(gitDir, rev, path) {
    const r = await git([`--git-dir=${gitDir}`, 'show', `${rev}:${path}`], { allowFail: true });
    return r.code === 0 ? String(r.stdout) : null;
  }

  async function changedPaths(gitDir, from, to) {
    return splitZ((await git([`--git-dir=${gitDir}`, 'diff', '--no-ext-diff', '--name-only', '-z', from, to])).stdout);
  }

  // ---- gate worktrees ----------------------------------------------------------------------------------------------

  async function addDetached(gitDir, path, sha) {
    mkdirSync(dirname(path), { recursive: true });
    await queued(gitDir, () => git([`--git-dir=${gitDir}`, 'worktree', 'add', '-q', '--detach', path, sha], { cwd: dirname(path) }));
    return { path, gitDir: await readWorktreeGitDir(path) };
  }

  async function moveWorktree(gitDir, from, to) {
    return queued(gitDir, () => git([`--git-dir=${gitDir}`, 'worktree', 'move', from, to], { cwd: dirname(from) }));
  }

  async function removeWorktree(gitDir, path) {
    await queued(gitDir, async () => {
      await git([`--git-dir=${gitDir}`, 'worktree', 'remove', '--force', '--force', path], { cwd: dirname(gitDir), allowFail: true });
      await git([`--git-dir=${gitDir}`, 'worktree', 'prune'], { cwd: dirname(gitDir), allowFail: true });
    });
  }

  async function prune(gitDir) {
    await queued(gitDir, () => git([`--git-dir=${gitDir}`, 'worktree', 'prune'], { cwd: dirname(gitDir), allowFail: true }));
  }

  /** Status of a gate worktree: tracked changes, untracked non-ignored files, ignored entries (top level). */
  async function treeStatus(wtGitDir, path, { ignored = false } = {}) {
    const args = [`--git-dir=${wtGitDir}`, `--work-tree=${path}`, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'];
    if (ignored) args.push('--ignored=traditional');
    const raw = String((await git(args, { cwd: path, env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' } })).stdout).split('\0');
    const tracked = [];
    const untracked = [];
    const ignoredList = [];
    for (let i = 0; i < raw.length; i++) {
      const rec = raw[i];
      if (!rec) continue;
      const xy = rec.slice(0, 2);
      const p = rec.slice(3);
      if (xy === '??') untracked.push(p);
      else if (xy === '!!') ignoredList.push(p);
      else {
        tracked.push({ xy, path: p });
        if (xy[0] === 'R' || xy[0] === 'C') i++;
      }
    }
    return { tracked, untracked, ignored: ignoredList };
  }

  // ---- delivery: keep as branch (§11.1 B) -------------------------------------------------------------------------

  async function refExists(facts, profile, refName) {
    const r = await src(facts, profile, 'rev-parse', ['--verify', '-q', `refs/heads/${refName}`], { allowFail: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** Picks a free branch name in the source repo (numeric suffix on collision). Read-only. */
  async function pickRefName(facts, wanted) {
    const profile = await sourceProfile(facts);
    let name = wanted;
    for (let n = 2; await refExists(facts, profile, name); n++) {
      name = `${wanted}-${n}`;
      if (n > 99) throw new Error('No free branch name.');
    }
    if ((await git(['check-ref-format', `refs/heads/${name}`], { allowFail: true })).code !== 0) throw new Error('Invalid branch name.');
    return name;
  }

  /** Observed state of a recorded keep-branch delivery: 'delivered' | 'absent' | 'conflict'. */
  async function keepBranchState(facts, refName, sha) {
    const profile = await sourceProfile(facts);
    const current = await refExists(facts, profile, refName);
    if (!current) return 'absent';
    return current === sha ? 'delivered' : 'conflict';
  }

  /**
   * Copies the candidate's new objects into the user's repo and creates refs/heads/<refName> there (create-only).
   * The working tree, index and HEAD are untouched. Idempotent when the ref already points at sha.
   */
  async function keepBranch({ privateGitDir, facts, refName, sha, baseSha }) {
    return queued(facts.gitDir, async () => {
      const profile = await sourceProfile(facts); // recomputed for this delivery
      if ((await git(['check-ref-format', `refs/heads/${refName}`], { allowFail: true })).code !== 0) throw new Error('Invalid branch name.');
      const existing = await refExists(facts, profile, refName);
      if (existing === sha) return { refName, sha, created: false };
      if (existing) throw Object.assign(new Error(`Branch ${refName} already exists in your repository with another commit.`), { integrity: true });
      const pack = await git([`--git-dir=${privateGitDir}`, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${sha}\n^${baseSha}\n`, buffer: true });
      await src(facts, profile, 'unpack-objects', ['-q'], { input: pack.stdout });
      await src(facts, profile, 'update-ref', ['-m', 'MBA keep as branch', `refs/heads/${refName}`, sha, ZERO_OID]);
      const check = await refExists(facts, profile, refName);
      if (check !== sha) throw new Error('The new branch could not be verified.');
      return { refName, sha, created: true };
    });
  }

  // ---- update onto latest (§11.4) ---------------------------------------------------------------------------------

  /** The current commit of the run's target branch in the source repo (read-only). Null when the ref is gone. */
  async function targetHeadOf(facts, targetRef) {
    if (!targetRef) return null;
    const profile = await sourceProfile(facts);
    const r = await src(facts, profile, 'rev-parse', ['--verify', '-q', `${targetRef}^{commit}`], { allowFail: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** Commits on the target since the run's base, read in the private repo (borrowed objects). */
  async function newUpstreamCommits(gitDir, base, head, max = 20) {
    const r = await git([`--git-dir=${gitDir}`, 'log', `--max-count=${max}`, '--format=%H%x00%s', `${base}..${head}`], { allowFail: true });
    return String(r.stdout ?? '').split('\n').filter(Boolean).map(line => { const [sha, subject] = line.split('\0'); return { sha, subject }; });
  }

  /**
   * Clean case: merge the moved target into the run's branch inside the private repo (`merge-tree --write-tree`; no
   * user-defined merge driver exists there), commit it on the branch and move the clean workspace onto it.
   * Returns { sha, tree } or { conflict: true, paths } (nothing changed).
   */
  async function integrate(repo, { target, message }) {
    return queued(repo.gitDir, async () => {
      const g = [`--git-dir=${repo.gitDir}`];
      const head = await branchHead(repo);
      const status = await workspaceStatus(repo);
      if (status.some(item => item.kind !== 'ignored')) throw new Error('The workspace has uncommitted changes.');
      const merged = await git([...g, 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', head, target], { allowFail: true });
      const parts = String(merged.stdout).split('\0').filter(Boolean);
      if (merged.code === 1) return { conflict: true, paths: parts.slice(1) };
      if (merged.code !== 0) throw new GitError(`git merge-tree failed: ${String(merged.stderr).trim().slice(0, 300)}`);
      const tree = parts[0];
      const env = { ...gitEnv, GIT_AUTHOR_NAME: 'MBA', GIT_AUTHOR_EMAIL: 'mba@localhost', GIT_COMMITTER_NAME: 'MBA', GIT_COMMITTER_EMAIL: 'mba@localhost' };
      const sha = await out([...g, 'commit-tree', tree, '-p', head, '-p', target, '-F', '-'], { env, input: (message || 'MBA: update onto latest') + '\n' });
      await git([...wt(repo), 'merge', '-q', '--ff-only', '--no-verify', sha], { cwd: repo.work });
      return { sha, tree };
    });
  }

  /** Conflict case (Phase 7): leave the conflicted merge in the workspace for a resolve-conflicts pass. */
  async function startConflictMerge(repo, { target }) {
    return queued(repo.gitDir, async () => {
      const r = await git(['-c', 'core.hooksPath=' + devNull, ...wt(repo), 'merge', '--no-commit', '--no-ff', '--no-verify', '-q', target], {
        cwd: repo.work, allowFail: true,
        env: { ...gitEnv, GIT_AUTHOR_NAME: 'MBA', GIT_AUTHOR_EMAIL: 'mba@localhost', GIT_COMMITTER_NAME: 'MBA', GIT_COMMITTER_EMAIL: 'mba@localhost' },
      });
      const unmerged = (await workspaceStatus(repo)).filter(item => item.kind === 'unmerged').map(item => item.path);
      return { code: r.code, unmerged };
    });
  }

  /** Restores paths in the workspace to `sha` (deleting those absent there); used by the hooks-changed hold. */
  async function restorePaths(repo, sha, paths) {
    return queued(repo.gitDir, async () => {
      for (const path of paths) {
        const has = (await git([`--git-dir=${repo.gitDir}`, 'rev-parse', '--verify', '-q', `${sha}:${path}`], { allowFail: true })).code === 0;
        if (has) await git([...wt(repo), 'checkout', '-q', sha, '--', `:(literal)${path}`], { cwd: repo.work });
        else {
          await git([...wt(repo), 'rm', '-q', '--cached', '--ignore-unmatch', '-r', '--', `:(literal)${path}`], { cwd: repo.work });
          const target = resolve(repo.work, path);
          if (within(repo.work, target) && target !== repo.work) rmSync(target, { recursive: true, force: true });
        }
      }
    });
  }

  /** Paths that differ between `sha` and the workspace (committed on the branch or still uncommitted). */
  async function workspaceChangesSince(repo, sha) {
    const committed = await changedPaths(repo.gitDir, sha, await branchHead(repo));
    const pending = (await workspaceStatus(repo)).filter(item => item.kind !== 'ignored').flatMap(item => [item.path, item.orig].filter(Boolean));
    return [...new Set([...committed, ...pending])];
  }

  /** Of `paths`, those whose working-tree content in the workspace differs from commit `sha` (absent counts). */
  async function differsFromCommit(repo, sha, paths) {
    const out = [];
    for (const path of paths) {
      const at = await git([`--git-dir=${repo.gitDir}`, 'rev-parse', '--verify', '-q', `${sha}:${path}`], { allowFail: true });
      const abs = join(repo.work, path);
      let st = null;
      try { st = lstatSync(abs); } catch {}
      const inCommit = at.code === 0;
      if (!inCommit || !st) { if (inCommit !== Boolean(st)) out.push(path); continue; }
      if (!st.isFile()) { out.push(path); continue; }
      const oid = await out2([`--git-dir=${repo.gitDir}`, 'hash-object', '--no-filters', '--', abs]);
      if (oid !== at.stdout.trim()) out.push(path);
    }
    return out;
  }

  // ---- immutable review export (§9.1 folder access) ----------------------------------------------------------------

  /** Plain files of a commit under `dir` (no .git), read-only. Idempotent for the same commit. */
  async function exportTree(gitDir, sha, dir) {
    if (existsSync(join(dir, '.mba-export'))) return { dir, reused: true };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const index = join(dirname(dir), `.export-index-${randomBytes(4).toString('hex')}`);
    const env = { ...gitEnv, GIT_INDEX_FILE: index };
    try {
      await git([`--git-dir=${gitDir}`, 'read-tree', sha], { env });
      await git([`--git-dir=${gitDir}`, `--work-tree=${dir}`, 'checkout-index', '-a', '-f', `--prefix=${dir}/`], { env, cwd: dir });
    } finally {
      rmSync(index, { force: true });
    }
    writeFileSync(join(dir, '.mba-export'), sha + '\n');
    setReadOnly(dir);
    return { dir, reused: false };
  }

  // ---- apply as uncommitted changes (§11.1 C, Phase 7) -------------------------------------------------------------

  /** `git apply --check` then `git apply` in the source working tree. Nothing is committed or staged. */
  async function applyPatch(facts, patchText, { checkOnly = false } = {}) {
    return queued(facts.gitDir, async () => {
      const profile = await sourceProfile(facts);
      const check = await src(facts, profile, 'apply', ['--check', '--whitespace=nowarn', '-'], { input: patchText, allowFail: true });
      if (check.code !== 0) return { ok: false, message: String(check.stderr).trim().slice(0, 1200) };
      if (checkOnly) return { ok: true, checked: true };
      await src(facts, profile, 'apply', ['--whitespace=nowarn', '-'], { input: patchText });
      return { ok: true };
    });
  }

  // ---- in-app merge: preconditions, lock-first landing, recovery (§11.2, §11.3, §12.3) -----------------------------

  const OPS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
  const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

  function opInProgress(facts) {
    return OPS.filter(name => existsSync(join(facts.gitDir, name)));
  }

  /** Lock files that would block or signal a concurrent git process (index and ref locks). */
  function lockFiles(facts, indexPath) {
    const found = [];
    const check = path => { if (existsSync(path)) found.push(path); };
    check(`${indexPath}.lock`);
    check(join(facts.gitDir, 'HEAD.lock'));
    check(join(facts.commonDir, 'packed-refs.lock'));
    check(join(facts.commonDir, 'reftable', 'tables.list.lock'));
    const walk = dir => {
      let names = [];
      try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.lock')) found.push(p);
      }
    };
    walk(join(facts.commonDir, 'refs'));
    return found;
  }

  async function indexPathOf(facts, profile) {
    const raw = (await src(facts, profile, 'rev-parse', ['--git-path', 'index'])).stdout.trim();
    return isAbsolute(raw) ? raw : resolve(facts.toplevel, raw);
  }

  /** Affected paths from `from` to `to` (private repo): [{ path, oldMode, newMode, oldOid, newOid, status }]. */
  async function landingManifest(gitDir, from, to) {
    const raw = String((await git([`--git-dir=${gitDir}`, 'diff-tree', '-r', '-z', '--no-renames', '--raw', from, to])).stdout).split('\0');
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const rec = raw[i];
      if (!rec.startsWith(':')) continue;
      const [oldMode, newMode, oldOid, newOid, status] = rec.slice(1).split(' ');
      out.push({ path: raw[++i], oldMode, newMode, oldOid, newOid, status });
    }
    return out;
  }

  /** Builds the landing commit in the private repo (step 1). Squash: one parent; keep-history: two parents. */
  async function buildResultCommit(gitDir, { tree, targetHead, head, style = 'squash', message, identity }) {
    const env = { ...gitEnv, GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
    const parents = style === 'keep-history' ? ['-p', targetHead, '-p', head] : ['-p', targetHead];
    return out([`--git-dir=${gitDir}`, 'commit-tree', tree, ...parents, '-F', '-'], { env, input: String(message || 'MBA change').slice(0, 4000) + '\n' });
  }

  /**
   * §11.2 read-only preflight for a merge into the source repo's current branch. `manifest` from landingManifest.
   * Returns { ok, refusals: [{ id, message, paths? }], targetRef, targetHead, indexPath }.
   */
  async function mergePreflight(facts, { manifest, privateGitDir, resultCommit, expectRef, expectHead }) {
    const refusals = [];
    const profile = await sourceProfile(facts);
    const sym = await src(facts, profile, 'symbolic-ref', ['-q', 'HEAD'], { allowFail: true });
    const targetRef = sym.code === 0 ? sym.stdout.trim() : null;
    const head = await src(facts, profile, 'rev-parse', ['--verify', '-q', 'HEAD^{commit}'], { allowFail: true });
    const targetHead = head.code === 0 ? head.stdout.trim() : null;
    if (!targetRef) refusals.push({ id: 'detached', message: 'The repository is not on a branch (detached HEAD).' });
    else if (targetRef !== expectRef || targetHead !== expectHead) refusals.push({ id: 'target-moved', message: 'The target branch moved or another branch is checked out.' });
    const ops = opInProgress(facts);
    if (ops.length) refusals.push({ id: 'operation', message: `An operation is in progress (${ops.join(', ')}).` });
    const indexPath = await indexPathOf(facts, profile);
    const locks = lockFiles(facts, indexPath);
    if (locks.length) refusals.push({ id: 'lock-file', message: 'A git lock file exists; another git process may be running.', paths: locks });
    const paths = manifest.map(m => m.path);
    const status = parseStatusV2((await src(facts, profile, 'status', ['--porcelain=v2', '-z', '-uall', '--ignored', '--ignore-submodules=none'])).stdout);
    const hit = kind => status.filter(s => s.kind === kind && paths.some(p => overlaps(p, s.path) || (s.orig && overlaps(p, s.orig)))).map(s => s.path);
    const dirty = [...hit('changed'), ...hit('renamed'), ...hit('unmerged')];
    if (dirty.length) refusals.push({ id: 'dirty-overlap', message: 'Uncommitted changes touch files this merge changes.', paths: dirty });
    if (hit('untracked').length) refusals.push({ id: 'untracked-overlap', message: 'Untracked files collide with files this merge adds.', paths: hit('untracked') });
    if (hit('ignored').length) refusals.push({ id: 'ignored-overlap', message: 'Ignored files collide with files this merge adds; they would be overwritten.', paths: hit('ignored') });
    // Filtered paths: attributes as of the result commit (read in the private repo, which has no drivers).
    if (paths.length) {
      const attr = await git([`--git-dir=${privateGitDir}`, 'check-attr', `--source=${resultCommit}`, '-z', '--stdin', 'filter'], { input: paths.join('\0') + '\0', allowFail: true });
      const parts = String(attr.stdout).split('\0');
      const filtered = [];
      for (let i = 0; i + 2 < parts.length; i += 3) if (parts[i + 2] && !['unspecified', 'unset'].includes(parts[i + 2])) filtered.push(parts[i]);
      const current = await filteredPaths(facts, profile);
      for (const p of paths) if (current.includes(p) && !filtered.includes(p)) filtered.push(p);
      if (filtered.length) refusals.push({ id: 'filtered-path', message: 'Changed paths carry a filter attribute (for example LFS).', paths: filtered });
    }
    if (profile.filters.length && paths.some(p => p === '.gitattributes' || p.endsWith('/.gitattributes'))) {
      refusals.push({ id: 'gitattributes', message: '.gitattributes changes while filter drivers are configured.' });
    }
    if (manifest.some(m => m.oldMode === '160000' || m.newMode === '160000' || m.path === '.gitmodules')) {
      refusals.push({ id: 'gitlink', message: 'The change touches a submodule or .gitmodules.' });
    }
    const cfg = async key => (await src(facts, profile, 'config', ['--get', key], { allowFail: true })).stdout.trim();
    if (await cfg('core.sparseCheckout') === 'true') refusals.push({ id: 'sparse', message: 'Sparse checkout is on.' });
    if (await cfg('core.splitIndex') === 'true' || readdirSafe(facts.gitDir).some(n => n.startsWith('sharedindex.'))) {
      refusals.push({ id: 'split-index', message: 'The split index is on.' });
    }
    const id = userIdentity(facts);
    if (!id.name || !id.email) refusals.push({ id: 'identity', message: 'user.name and user.email are not configured for this repository.' });
    return { ok: !refusals.length, refusals, targetRef, targetHead, indexPath, identity: id };
  }

  function readdirSafe(dir) {
    try { return readdirSync(dir); } catch { return []; }
  }

  /** git update-ref --stdin as an attached child: the transaction aborts (and its locks go) when we close stdin or die. */
  function refTransaction(facts, profile) {
    const args = ['--no-pager', ...neutralArgs(profile), `--git-dir=${facts.gitDir}`, `--work-tree=${facts.toplevel}`, 'update-ref', '--stdin'];
    onCall?.({ args: args.slice(1), cwd: facts.toplevel, source: true });
    const child = spawn(gitPath, args, { cwd: facts.toplevel, env: gitEnv, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let buf = '';
    let err = '';
    const waiters = [];
    let spawnErr = null;
    const exited = new Promise(res => {
      child.on('error', e => {
        spawnErr = e;
        res(-1);
        for (const w of waiters.splice(0)) w.reject(e);
      });
      child.on('close', code => {
        res(code);
        for (const w of waiters.splice(0)) w.reject(spawnErr ?? new Error(err.trim() || `update-ref exited ${code}`));
      });
    });
    child.stdout.on('data', d => {
      buf += d;
      for (const w of [...waiters]) if (buf.includes(w.token)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); }
    });
    child.stderr.on('data', d => { err += d; });
    child.stdin.on('error', () => {});
    const expect = token => new Promise((resolveW, reject) => {
      if (buf.includes(token)) return resolveW();
      waiters.push({ token, resolve: resolveW, reject });
    });
    return {
      child,
      async prepare(lines) {
        child.stdin.write(['start', ...lines, 'prepare'].join('\n') + '\n');
        await expect('prepare: ok');
      },
      async commit() {
        child.stdin.write('commit\n');
        await expect('commit: ok');
        child.stdin.end();
        if ((await exited) !== 0) throw new Error(err.trim() || 'update-ref failed');
      },
      async abort() { child.stdin.end(); await exited; },
      /** Emulates the server dying: stdin closes without a commit, git aborts and removes its locks. */
      async die() { child.stdin.destroy(); await exited; },
      exited,
    };
  }

  /** "old" | "new" | "other" for each manifest path in the index (ls-files -s). */
  async function indexStates(facts, profile, manifest, indexFile) {
    const env = indexFile ? { GIT_INDEX_FILE: indexFile } : {};
    const raw = (await src(facts, profile, 'ls-files', ['-s', '-z', '--', ...manifest.map(m => `:(literal)${m.path}`)], { env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0', ...env } })).stdout;
    const have = new Map();
    for (const rec of splitZ(raw)) {
      const m = rec.match(/^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s);
      if (m) have.set(m[4], { mode: m[1], oid: m[2], stage: m[3] });
    }
    return manifest.map(m => {
      const e = have.get(m.path);
      const is = (mode, oid) => (/^0+$/.test(oid) ? !e : Boolean(e && e.stage === '0' && e.mode === mode && e.oid === oid));
      return is(m.newMode, m.newOid) ? 'new' : is(m.oldMode, m.oldOid) ? 'old' : 'other';
    });
  }

  /** Working-tree state per manifest path, using git's own comparison (hash-object --path, no -w). */
  async function worktreeStates(facts, profile, manifest) {
    const states = [];
    for (const m of manifest) {
      const abs = join(facts.toplevel, m.path);
      let st = null;
      try { st = lstatSync(abs); } catch {}
      let mode = null;
      let oid = null;
      if (st?.isSymbolicLink()) {
        mode = '120000';
        oid = (await src(facts, profile, 'hash-object', ['--stdin'], { input: readlinkSync(abs) })).stdout.trim();
      } else if (st?.isFile()) {
        mode = st.mode & 0o111 ? '100755' : '100644';
        oid = (await src(facts, profile, 'hash-object', [`--path=${m.path}`, '--', abs])).stdout.trim();
      } else if (st) {
        mode = 'dir';
      }
      const is = (wantMode, wantOid) => (/^0+$/.test(wantOid) ? !st : mode === wantMode && oid === wantOid);
      states.push(is(m.newMode, m.newOid) ? 'new' : is(m.oldMode, m.oldOid) ? 'old' : 'other');
    }
    return states;
  }

  async function refValue(facts, profile, ref) {
    const r = await src(facts, profile, 'rev-parse', ['--verify', '-q', ref], { allowFail: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  function takeIndexLock(indexPath, lockNonce) {
    try {
      writeFileSync(`${indexPath}.lock`, `mba-landing ${lockNonce}\n`, { flag: 'wx', mode: 0o644 });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  }

  function ownLock(indexPath, lockNonce) {
    try { return readFileSync(`${indexPath}.lock`, 'utf8').trim() === `mba-landing ${lockNonce}`; } catch { return false; }
  }

  function dropIndexLock(indexPath, lockNonce) {
    if (ownLock(indexPath, lockNonce)) unlinkSync(`${indexPath}.lock`);
  }

  /** Writes the given manifest paths into the working tree from `commit` (via a throwaway index), deleting absent ones. */
  async function writePaths(facts, profile, commit, entries, which) {
    const present = entries.filter(m => !/^0+$/.test(which === 'new' ? m.newOid : m.oldOid));
    const absent = entries.filter(m => /^0+$/.test(which === 'new' ? m.newOid : m.oldOid));
    for (const m of absent) {
      const target = join(facts.toplevel, m.path);
      rmSync(target, { force: true });
      // Prune newly empty parent directories up to toplevel so file<->dir replacements don't fail checkout-index with EISDIR.
      let parent = dirname(target);
      while (parent !== facts.toplevel && within(facts.toplevel, parent)) {
        try { rmdirSync(parent); } catch { break; }
        parent = dirname(parent);
      }
    }
    if (!present.length) return;
    const tmpIndex = join(facts.gitDir, `index.mba-${which}-${randomBytes(4).toString('hex')}`);
    try {
      await src(facts, profile, 'read-tree', [commit], { env: { ...gitEnv, GIT_INDEX_FILE: tmpIndex } });
      await src(facts, profile, 'checkout-index', ['-f', '-z', '--stdin'], { env: { ...gitEnv, GIT_INDEX_FILE: tmpIndex }, input: present.map(m => m.path).join('\0') + '\0' });
    } finally {
      rmSync(tmpIndex, { force: true });
    }
  }

  /** Sets the manifest paths of an index file to old or new entries (update-index --index-info). */
  async function setIndexEntries(facts, profile, indexFile, entries, which) {
    if (!entries.length) return;
    const lines = entries.map(m => {
      const mode = which === 'new' ? m.newMode : m.oldMode;
      const oid = which === 'new' ? m.newOid : m.oldOid;
      return /^0+$/.test(oid) ? `0 ${oid}\t${m.path}` : `${mode} ${oid}\t${m.path}`;
    });
    await src(facts, profile, 'update-index', ['-z', '--index-info'], { env: { ...gitEnv, GIT_INDEX_FILE: indexFile }, input: lines.join('\0') + '\0' });
  }

  /**
   * §11.3 lock-first landing. `journal(data)` must persist the journal before anything is written (step 3).
   * `fault(step)` (tests, probe) may throw to emulate a crash right after a step: the ref transaction is then left to
   * git's own abort (stdin closed), and nothing is cleaned up.
   * Returns { landed: true, resultCommit } or { refused: [...] } (nothing changed).
   */
  async function land({ privateGitDir, facts, targetRef, targetHead, resultCommit, manifest, journal, fault = () => {}, recheck = () => [] }) {
    return queued(facts.gitDir, async () => {
      const profile = await sourceProfile(facts);
      const indexPath = await indexPathOf(facts, profile);
      const lockNonce = nonce();
      const data = { targetRef, targetHead, resultCommit, manifest, indexPath, nonce: lockNonce };
      await journal(data); // step 3
      await fault('journal');
      const pack = await git([`--git-dir=${privateGitDir}`, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${resultCommit}\n^${targetHead}\n`, buffer: true });
      await src(facts, profile, 'unpack-objects', ['-q'], { input: pack.stdout }); // step 4
      await fault('objects');
      if (!takeIndexLock(indexPath, lockNonce)) return { refused: [{ id: 'lock-file', message: 'Another git process is running (index.lock exists).' }] }; // step 5
      await fault('index-lock');
      const tx = refTransaction(facts, profile);
      const giveUp = async refused => { await tx.abort().catch(() => {}); dropIndexLock(indexPath, lockNonce); rmSync(`${indexPath}.mba`, { force: true }); return { refused }; };
      try {
        await tx.prepare([`update HEAD ${resultCommit} ${targetHead}`]); // step 6
      } catch (error) {
        return giveUp([{ id: 'target-moved', message: `The branch could not be locked at the expected commit: ${error.message}` }]);
      }
      try {
        await fault('ref-lock');
        // Step 7: re-check under both locks.
        const refused = [];
        const sym = await src(facts, profile, 'symbolic-ref', ['-q', 'HEAD'], { allowFail: true });
        if (sym.stdout.trim() !== targetRef) refused.push({ id: 'target-moved', message: 'Another branch is checked out.' });
        const ops = opInProgress(facts);
        if (ops.length) refused.push({ id: 'operation', message: `An operation is in progress (${ops.join(', ')}).` });
        const status = parseStatusV2((await src(facts, profile, 'status', ['--porcelain=v2', '-z', '-uall', '--ignored', '--ignore-submodules=none'], { env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' } })).stdout);
        const paths = manifest.map(m => m.path);
        const bad = status.filter(s => paths.some(p => overlaps(p, s.path) || (s.orig && overlaps(p, s.orig)))).map(s => s.path);
        if (bad.length) refused.push({ id: 'overlap', message: 'Files that this merge changes were modified or created.', paths: bad });
        const tracked = new Set(splitZ((await src(facts, profile, 'ls-files', ['-z'], { env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' } })).stdout));
        const strays = [];
        for (const m of manifest.filter(x => /^0+$/.test(x.oldOid) || x.oldMode !== x.newMode)) {
          const parts = m.path.split('/');
          for (let i = 1; i <= parts.length; i++) {
            const rel = parts.slice(0, i).join('/');
            let st = null;
            try { st = lstatSync(join(facts.toplevel, rel)); } catch { break; }
            if (i < parts.length && st.isDirectory() && !st.isSymbolicLink()) continue;
            if (!tracked.has(rel)) strays.push(rel);
            break;
          }
        }
        if (strays.length) refused.push({ id: 'ignored-overlap', message: 'Untracked or ignored files exist where this merge adds files.', paths: [...new Set(strays)] });
        refused.push(...(await recheck()));
        if (refused.length) return giveUp(refused);
        // Step 8: update the working tree through a copy of the index.
        copyFileSync(indexPath, `${indexPath}.mba`);
        const rt = await src(facts, profile, 'read-tree', ['-m', '-u', targetHead, resultCommit], { env: { ...gitEnv, GIT_INDEX_FILE: `${indexPath}.mba` }, allowFail: true });
        if (rt.code !== 0) return giveUp([{ id: 'read-tree', message: String(rt.stderr).trim().slice(0, 600) }]);
        await fault('worktree');
        await tx.commit(); // step 9
        await fault('ref');
        renameSync(`${indexPath}.mba`, indexPath); // step 10
        await fault('index');
        dropIndexLock(indexPath, lockNonce);
      } catch (error) {
        if (error.crash) { await tx.die().catch(() => {}); throw error; }
        await tx.abort().catch(() => {});
        throw error;
      }
      // Step 11: verify.
      const now = await refValue(facts, profile, 'HEAD');
      if (now !== resultCommit) throw new Error('The merge could not be verified.');
      return { landed: true, resultCommit, data };
    });
  }

  /** §12.3 classification of an interrupted landing from its journal data. */
  async function classifyLanding(facts, data) {
    const profile = await sourceProfile(facts);
    const { targetRef, targetHead, resultCommit, manifest, indexPath, nonce: lockNonce } = data;
    const facts2 = { refLocks: lockFiles(facts, indexPath).filter(p => p !== `${indexPath}.lock`) };
    const lockExists = existsSync(`${indexPath}.lock`);
    const ours = lockExists && ownLock(indexPath, lockNonce);
    const sym = await src(facts, profile, 'symbolic-ref', ['-q', 'HEAD'], { allowFail: true });
    const ref = await refValue(facts, profile, targetRef);
    const index = await indexStates(facts, profile, manifest);
    const work = await worktreeStates(facts, profile, manifest);
    const all = (list, v) => list.every(x => x === v);
    const observed = { ref, onTarget: sym.stdout.trim() === targetRef, index, work, lock: lockExists ? (ours ? 'ours' : 'foreign') : 'none', ...facts2 };
    if ((lockExists && !ours) || !observed.onTarget || facts2.refLocks.length || work.includes('other') || index.includes('other')) return { row: 'integrity', observed };
    if (ref === resultCommit && all(index, 'new') && all(work, 'new')) return { row: 'landed', observed };
    if (ref === targetHead && all(index, 'old') && all(work, 'old')) return { row: 'nothing', observed };
    if (ref === targetHead && all(index, 'old') && all(work, 'new')) return { row: 'worktree-done', observed };
    if (ref === targetHead && all(index, 'old')) return { row: 'worktree-partial', observed };
    if (ref === resultCommit && all(index, 'old') && all(work, 'new')) return { row: 'ref-done', observed };
    return { row: 'integrity', observed };
  }

  /** Removes the app's own leftovers for the two rows where nothing needs changing. */
  async function settleLanding(facts, data) {
    dropIndexLock(data.indexPath, data.nonce);
    rmSync(`${data.indexPath}.mba`, { force: true });
  }

  /**
   * Finish or roll back an interrupted landing (§12.3), under the checkout lock. Touches only manifest paths that are
   * verified as exactly old or new; refuses (integrity) otherwise.
   */
  async function recoverLanding(facts, data, direction) {
    return queued(facts.gitDir, async () => {
      const c = await classifyLanding(facts, data);
      if (c.row === 'integrity') throw Object.assign(new Error('The repository is in an unexpected state; nothing was changed.'), { integrity: true, observed: c.observed });
      const profile = await sourceProfile(facts);
      const { indexPath, manifest, targetHead, resultCommit } = data;
      if (c.observed.lock === 'none' && !takeIndexLock(indexPath, data.nonce)) throw new Error('Another git process is running (index.lock exists).');
      try {
        const want = direction === 'finish' ? 'new' : 'old';
        const workTodo = manifest.filter((m, i) => c.observed.work[i] !== want);
        await writePaths(facts, profile, want === 'new' ? resultCommit : targetHead, workTodo, want);
        const idxTodo = manifest.filter((m, i) => c.observed.index[i] !== want);
        if (idxTodo.length) {
          copyFileSync(indexPath, `${indexPath}.mba`);
          await setIndexEntries(facts, profile, `${indexPath}.mba`, idxTodo, want);
        }
        const ref = c.observed.ref;
        if (direction === 'finish' && ref === targetHead) await src(facts, profile, 'update-ref', ['-m', 'MBA merge (finished)', 'HEAD', resultCommit, targetHead]);
        if (direction === 'rollback' && ref === resultCommit) await src(facts, profile, 'update-ref', ['-m', 'MBA merge (rolled back)', 'HEAD', targetHead, resultCommit]);
        if (idxTodo.length) renameSync(`${indexPath}.mba`, indexPath);
      } finally {
        rmSync(`${indexPath}.mba`, { force: true });
        dropIndexLock(indexPath, data.nonce);
      }
      await src(facts, profile, 'update-index', ['-q', '--refresh'], { allowFail: true });
      return classifyLanding(facts, data);
    });
  }

  // ---- removal ----------------------------------------------------------------------------------------------------

  /** Removes <implRoot>/<runId>/ only if its realpath is under implRoot and its marker names this run (§7.7). */
  function removeRunDir(implRoot, runDir, runId) {
    let realRoot;
    let realDir;
    try {
      realRoot = realpathSync(implRoot);
      realDir = realpathSync(runDir);
    } catch {
      return { removed: false, missing: true };
    }
    if (!within(realRoot, realDir) || realDir === realRoot) throw new Error('Refusing to remove a folder outside the implementation root.');
    let marker = '';
    try { marker = readFileSync(join(realDir, markerFile), 'utf8').trim(); } catch {}
    if (marker !== runId) throw new Error('Refusing to remove a folder without this run\'s marker.');
    setWritable(realDir);
    rmSync(realDir, { recursive: true, force: true });
    return { removed: true };
  }

  /** Removes a directory inside a marked run directory (leftover attempt/build/setup folders). */
  function removeInside(runDir, runId, path) {
    let marker = '';
    try { marker = readFileSync(join(runDir, markerFile), 'utf8').trim(); } catch {}
    if (marker !== runId) throw new Error('Refusing to remove a folder without this run\'s marker.');
    const realRun = realpathSync(runDir);
    let real;
    try { real = realpathSync(path); } catch { return false; }
    if (!within(realRun, real) || real === realRun) throw new Error('Refusing to remove a folder outside the run directory.');
    setWritable(real);
    rmSync(real, { recursive: true, force: true });
    return true;
  }

  /**
   * "Set up git here": for a folder that preflight refused as `not-git` (git init -b main first) or `no-commits`,
   * makes one initial commit of the folder's current files (.gitignore respected). Refuses the home directory, `/`,
   * more than `maxFiles` files, or any single file over `maxFileBytes`; the limits are checked before anything is
   * written (a throwaway git dir lists the files for a folder that is not a repository yet). Hooks, fsmonitor, signing
   * and filter drivers are neutralised; global/system config stays disabled (gitEnv), so the identity is passed
   * explicitly: the user's configured one, else `MBA <mba@localhost>` for this commit only.
   * Returns { ok: true, initialized, files, commit, identity: { name, email, fallback } } or { ok: false, refusal: { id, message } }.
   */
  async function initRepo(folder, { kind, maxFiles = 5000, maxFileBytes = 50 * MiB, tmpRoot } = {}) {
    const refuse = (id, message) => ({ ok: false, refusal: { id, message } });
    if (typeof folder !== 'string' || !isAbsolute(folder)) return refuse('not-absolute', 'Choose an absolute folder path.');
    let root;
    try { root = realpathSync(folder); } catch { return refuse('missing', 'The folder does not exist.'); }
    let home = homedir();
    try { home = realpathSync(home); } catch {}
    if (root === sep || root === home) return refuse('protected-folder', 'Git is never set up in your home folder or in /. Choose a project folder.');
    if (!lstatSync(root).isDirectory()) return refuse('missing', 'The folder does not exist.');
    const hard = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
    const top = await git([...hard, '-C', root, 'rev-parse', '--show-toplevel', '--absolute-git-dir'], { cwd: root, allowFail: true, source: true });
    const isRepo = top.code === 0;
    if (kind === 'not-git' && isRepo) return refuse('already-git', 'The folder is already inside a git repository.');
    if (kind === 'no-commits') {
      if (!isRepo) return refuse('not-git', 'This folder is not inside a git repository.');
      const head = await git([...hard, '-C', root, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: root, allowFail: true, source: true });
      if (head.code === 0) return refuse('has-commits', 'The repository already has commits.');
    }
    if (kind !== 'not-git' && kind !== 'no-commits') return refuse('kind', 'Only a folder without git or without commits can be set up.');

    // List what `git add -A` would take, before writing anything.
    let listDir = null;
    let listArgs;
    let profile = { filters: [], hooks: [] };
    let facts = null;
    if (isRepo) {
      const [toplevel, gitDir] = String(top.stdout).split('\n');
      facts = { toplevel: realpathSync(toplevel), gitDir: realpathSync(gitDir) };
      try { profile = await sourceProfile(facts); } catch (error) { return refuse(error.refusal ?? 'config', error.message); }
      listArgs = [...neutralArgs(profile), `--git-dir=${facts.gitDir}`, `--work-tree=${facts.toplevel}`];
    } else {
      listDir = join(tmpRoot ?? (process.env.TMPDIR || '/tmp'), `mba-init-${nonce()}.git`);
      await git(['init', '-q', '--bare', '--template=', listDir], { cwd: root });
      listArgs = [...hard, `--git-dir=${listDir}`, `--work-tree=${root}`];
    }
    let files;
    try {
      const listed = await git([...listArgs, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], { cwd: root, source: true, env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' } });
      files = [...new Set(splitZ(listed.stdout))];
    } finally {
      if (listDir) rmSync(listDir, { recursive: true, force: true });
    }
    if (files.length > maxFiles) return refuse('too-many-files', `The folder has ${files.length} files to commit (more than ${maxFiles}). Add a .gitignore or set up git yourself.`);
    for (const rel of files) {
      let st;
      try { st = lstatSync(join(root, rel)); } catch { continue; }
      if (st.isFile() && st.size > maxFileBytes) {
        return refuse('file-too-large', `${rel} is larger than ${Math.round(maxFileBytes / MiB)} MB. Add it to .gitignore or set up git yourself.`);
      }
    }

    // Identity: the user's own (local or global config, read only), else MBA for this commit only.
    const read = key => {
      try {
        const args = facts ? ['--git-dir', facts.gitDir, 'config', '--get', key] : ['config', '--global', '--get', key];
        return execFileSync(gitPath, args, { encoding: 'utf8', env: { ...baseEnv, GIT_CONFIG_NOSYSTEM: '1' }, cwd: root, shell: false, windowsHide: true }).trim();
      } catch { return ''; }
    };
    let name = read('user.name');
    let email = read('user.email');
    const fallback = !name || !email || /[\n\0]/.test(name + email);
    if (fallback) { name = 'MBA'; email = 'mba@localhost'; }

    let initialized = false;
    if (!isRepo) {
      await git([...hard, 'init', '-q', '-b', 'main', '--template=', root], { cwd: root });
      initialized = true;
      const gitDir = realpathSync(join(root, '.git'));
      facts = { toplevel: root, gitDir };
    }
    const base = [...neutralArgs(profile), '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', `--git-dir=${facts.gitDir}`, `--work-tree=${facts.toplevel}`];
    await git([...base, 'add', '-A', '--', '.'], { cwd: root, source: true });
    await git([...base, '-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-q', '--no-verify', '--no-gpg-sign', '--allow-empty', '-m', 'Initial commit'], { cwd: root, source: true });
    const commit = (await git([...hard, `--git-dir=${facts.gitDir}`, 'rev-parse', 'HEAD'], { cwd: root, source: true })).stdout.trim();
    return { ok: true, initialized, files: files.length, commit, identity: { name, email, fallback } };
  }

  // ---- read-only history (git graph panel) ---------------------------------------------------------------------------
  // Only `rev-parse` and `log` run here, with optional locks off and lazy fetching disabled: nothing is ever written.

  const readEnv = { ...gitEnv, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };

  /** Probes a folder: { git: false } or { git: true, facts: { toplevel, gitDir } }. Config-only, never writes. */
  async function probeFolder(folder) {
    if (typeof folder !== 'string' || !isAbsolute(folder)) return { git: false, reason: 'not-absolute' };
    let root;
    try { root = realpathSync(folder); } catch { return { git: false, reason: 'missing' }; }
    try { if (!lstatSync(root).isDirectory()) return { git: false, reason: 'missing' }; } catch { return { git: false, reason: 'missing' }; }
    const r = await git(['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', '-C', root, 'rev-parse', '--is-bare-repository', '--show-toplevel', '--absolute-git-dir'],
      { cwd: root, allowFail: true, source: true, env: readEnv });
    if (r.code !== 0) return { git: false, reason: 'not-git' };
    const [bare, toplevel, gitDir] = String(r.stdout).split('\n');
    if (bare === 'true' || !toplevel || !gitDir) return { git: false, reason: 'bare' };
    return { git: true, facts: { toplevel: realpathSync(toplevel), gitDir: realpathSync(gitDir) } };
  }

  /** Existing commit ids among `shas` in a git dir (read-only). */
  async function existingCommits(gitDir, cwd, shas) {
    const out = [];
    for (const sha of shas) {
      if (!/^[0-9a-f]{40,64}$/.test(sha ?? '')) continue;
      const r = await git(['-c', 'core.hooksPath=' + devNull, `--git-dir=${gitDir}`, 'rev-parse', '--verify', '-q', `${sha}^{commit}`], { cwd, allowFail: true, source: true, env: readEnv });
      if (r.code === 0) out.push(sha);
    }
    return out;
  }

  /** The id `n` first-parent steps before `sha`, or null. */
  async function ancestorOf(gitDir, cwd, sha, n) {
    if (!/^[0-9a-f]{40,64}$/.test(sha ?? '')) return null;
    const r = await git(['-c', 'core.hooksPath=' + devNull, `--git-dir=${gitDir}`, 'rev-parse', '--verify', '-q', `${sha}~${n}^{commit}`], { cwd, allowFail: true, source: true, env: readEnv });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /**
   * History of a source folder (read-only, neutralised profile): all local branches and HEAD by default, plus `revs`.
   * Returns { commits, head, truncated }. A repository without commits gives an empty list.
   */
  async function folderLog(facts, { revs = [], all = true, max = graphLimit } = {}) {
    const profile = await sourceProfile(facts);
    const wanted = revs.filter(safeRev);
    const headRes = await src(facts, profile, 'rev-parse', ['--verify', '-q', 'HEAD^{commit}'], { allowFail: true, env: readEnv });
    const head = headRes.code === 0 ? headRes.stdout.trim() : null;
    const tips = [...(all ? ['--branches'] : []), ...(head ? [head] : []), ...wanted];
    if (!tips.some(r => !r.startsWith('^'))) return { commits: [], head, truncated: false };
    const r = await src(facts, profile, 'log', [...logArgs(max + 1), ...tips, '--'], { allowFail: true, env: readEnv });
    if (r.code !== 0) return { commits: [], head, truncated: false, error: String(r.stderr).trim().slice(0, 200) };
    const commits = parseGraphLog(r.stdout);
    return { commits: commits.slice(0, max), head, truncated: commits.length > max };
  }

  /** History of a private repo (read-only): the given tips, optionally cut below `exclude`. */
  async function privateLog(gitDir, { tips = [], exclude = null, max = graphLimit } = {}) {
    const cwd = dirname(gitDir);
    const revs = [...tips.filter(safeRev), ...(exclude && /^[0-9a-f]{40,64}$/.test(exclude) ? [`^${exclude}`] : [])];
    if (!revs.some(r => !r.startsWith('^'))) return { commits: [], truncated: false };
    const r = await git(['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false', `--git-dir=${gitDir}`, 'log', ...logArgs(max + 1), ...revs, '--'], { cwd, allowFail: true, env: readEnv });
    if (r.code !== 0) return { commits: [], truncated: false };
    const commits = parseGraphLog(r.stdout);
    return { commits: commits.slice(0, max), truncated: commits.length > max };
  }

  return {
    probeFolder, existingCommits, ancestorOf, folderLog, privateLog,
    initRepo,
    gitPath, git, version, preflight, sourceProfile, hasCommit, userIdentity, createPrivateRepo, readWorktreeGitDir,
    workspaceStatus, snapshot, commitTrailers, branchHead, treeOf, diff, showFile, changedPaths, addDetached, moveWorktree,
    removeWorktree, prune, treeStatus, pickRefName, keepBranch, keepBranchState, removeRunDir, removeInside,
    targetHeadOf, newUpstreamCommits, integrate, startConflictMerge, exportTree, applyPatch, landingManifest, buildResultCommit,
    mergePreflight, land, classifyLanding, settleLanding, recoverLanding, indexPathOf, pathAtCommit, restorePaths, workspaceChangesSince, differsFromCommit,
  };
}

/** Read-only export: files 0444, directories 0555 (symlinks untouched). */
export function setReadOnly(dir) {
  const walk = path => {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
      chmodSync(path, 0o555);
    } else chmodSync(path, 0o444);
  };
  walk(dir);
}

/** Makes directories writable again so a read-only export can be removed. */
export function setWritable(dir) {
  const walk = path => {
    let st;
    try { st = lstatSync(path); } catch { return; }
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    try { chmodSync(path, 0o700); } catch {}
    for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(dir);
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function nonce() {
  return randomBytes(8).toString('hex');
}

export { within, sep };

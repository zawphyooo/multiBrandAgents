// App jail for implement runs: builds macOS `sandbox-exec` (Seatbelt) profiles from a declarative spec.
// One generator for every profile. Every path is canonicalised with realpath first (/tmp -> /private/tmp).
// Rule order matters in SBPL: the last matching rule wins, so hard denies are emitted last.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const sandboxExec = '/usr/bin/sandbox-exec';
export const JAIL_REV = 2;

/** Sensitive files/subtrees inside MBA's dataDir that jailed CLIs must never read (leaves impl/ work/export accessible). */
export function dataDirSecrets(dataDir) {
  if (!dataDir) return [];
  return [
    'runs.sqlite', 'runs.sqlite-wal', 'runs.sqlite-shm', 'runs.sqlite-journal',
    'session.json', 'server.json', 'secrets.json', 'keychain-index.json',
    'settings.json', 'settings.json.pre-implementation', 'settings.json.bad',
    'artifacts', 'translations',
  ].map(name => join(dataDir, name));
}

/** True when the platform can apply the app jail. MBA's own jail tests skip inside a jail (nested sandbox). */
export function jailAvailable() {
  return process.platform === 'darwin' && existsSync(sandboxExec) && process.env.MBA_IN_JAIL !== '1';
}

/** realpath of the longest existing prefix, with the rest appended (paths that do not exist yet still canonicalise). */
export function canonical(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Jail paths must be absolute.');
  let head = resolve(path);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync(head);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.push(head.slice(parent.length).replace(/^\/+/, ''));
      head = parent;
    }
  }
}

// SBPL string literal. Paths with control characters or quotes are refused rather than escaped.
function lit(path) {
  if (/["\\\u0000-\u001f\u007f]/.test(path)) throw new Error('Jail path contains characters that cannot be used safely.');
  return `"${path}"`;
}

function ancestors(path) {
  const out = [];
  let dir = dirname(path);
  while (dir && dir !== '/' && !out.includes(dir)) {
    out.push(dir);
    dir = dirname(dir);
  }
  out.push('/');
  return out;
}

const uniq = list => [...new Set(list.filter(Boolean))];

/**
 * spec: {
 *   writeRoots: [abs]            writable subtrees (plus tmpDir and /dev nodes)
 *   tmpDir: abs                  per-call temp dir (exported as TMPDIR by the caller)
 *   readAllow: [abs]             readable in addition to system locations
 *   readDeny: [abs]              denied by default (home and /Volumes are always in this list)
 *   hardDenyRead: [abs]          read AND write denied, wins over every allow (repo.git, the source toplevel)
 *   hardDenyWrite: [abs]         write denied, wins over writeRoots (.git pointer files, frozen setups, CLI config)
 *   network: 'none' | 'loopback' | 'full'
 *   mbaPort: number              always denied outbound
 * }
 */
export function buildProfile(spec = {}) {
  const home = canonical(spec.home ?? homedir());
  const c = list => uniq((list ?? []).map(canonical));
  const writeRoots = c([...(spec.writeRoots ?? []), ...(spec.tmpDir ? [spec.tmpDir] : [])]);
  const readAllow = c([...(spec.readAllow ?? []), ...writeRoots]);
  const readDeny = c([home, '/Volumes', ...(spec.readDeny ?? [])]);
  const hardDenyRead = c(spec.hardDenyRead);
  const hardDenyWrite = c(spec.hardDenyWrite);
  const network = spec.network ?? 'none';
  if (!['none', 'loopback', 'full', 'remote'].includes(network)) throw new Error('Unknown jail network mode.');
  const port = Number.isInteger(spec.mbaPort) && spec.mbaPort > 0 && spec.mbaPort < 65536 ? spec.mbaPort : null;

  const lines = ['(version 1)', '(allow default)'];
  // Writes: deny all, then the roots, the temp dir and the usual /dev nodes.
  lines.push('(deny file-write*)');
  for (const root of writeRoots) lines.push(`(allow file-write* (subpath ${lit(root)}))`);
  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))');
  // Reads: home, /Volumes and the listed defaults are denied; listed paths are re-allowed.
  for (const path of readDeny) lines.push(`(deny file-read* file-test-existence (subpath ${lit(path)}))`);
  for (const path of readAllow) lines.push(`(allow file-read* file-test-existence (subpath ${lit(path)}))`);
  // realpath/lstat on the parents of every allowed path must work.
  const metadata = uniq([...readAllow, ...writeRoots].flatMap(ancestors));
  for (const dir of metadata) lines.push(`(allow file-read-metadata file-test-existence (literal ${lit(dir)}))`);
  // Network.
  if (network === 'none') {
    lines.push('(deny network-outbound (remote ip))', '(deny network-bind (local ip))');
  } else if (network === 'loopback') {
    // Measured on macOS: Seatbelt cannot express "allow localhost:* except one port";
    // a port deny after a localhost:* allow blocks every loopback connect. MBA's port must always be denied, so with
    // a port to protect, loopback mode keeps local listeners (bind) but blocks every outbound connect.
    lines.push('(deny network-outbound (remote ip))');
    if (!port) lines.push('(allow network-outbound (remote ip "localhost:*"))');
  } else if (network === 'remote') {
    // Remote hosts only (the vendor API): every loopback connect is denied, which also covers MBA's port.
    lines.push('(deny network-outbound (remote ip "localhost:*"))');
  }
  if (port && network === 'full') lines.push(`(deny network-outbound (remote ip ${lit(`localhost:${port}`)}))`);
  // Setuid binaries cannot run inside Seatbelt. The one opt-in exception runs /bin/ps outside the sandbox.
  if (spec.allowPs) lines.push('(allow process-exec (literal "/bin/ps") (with no-sandbox))');
  // Hard denies last: they win over every allow above, including readAllow.
  for (const path of hardDenyWrite) lines.push(`(deny file-write* (subpath ${lit(path)}))`);
  for (const path of hardDenyRead) {
    // file-read* does not cover file-test-existence (spike finding): deny both, so even existence is hidden.
    lines.push(`(deny file-read* file-test-existence (subpath ${lit(path)}))`, `(deny file-write* (subpath ${lit(path)}))`);
  }
  return lines.join('\n') + '\n';
}

/** argv prefix that runs `argv` under `profile`. */
export function jailArgv(profile, argv) {
  return [sandboxExec, '-p', profile, ...argv];
}

/**
 * CLI state paths an enclosed reviewer/implementer CLI process must reach (measured with the provider spikes in scripts/provider-spike.mjs).
 * Split into read-only paths (~/.local/bin, ~/Library/Keychains) and minimal writable runtime state/cache paths.
 * Note: ~/.claude.json remains writable because Claude CLI rewrites it on start; MBA passes --strict-mcp-config.
 */
export function cliStatePaths(cli, home = homedir()) {
  const h = (...p) => join(home, ...p);
  const readOnly = [h('.local', 'bin'), h('Library', 'Keychains')];
  const commonWritable = [h('Library', 'Caches')];
  if (cli === 'claude') {
    return {
      readOnly,
      writable: [...commonWritable, h('.claude'), h('.claude.json'), h('.claude.json.backup'), h('.local', 'share', 'claude'), h('.local', 'state', 'claude'), h('.config', 'claude')],
    };
  }
  if (cli === 'codex') return { readOnly, writable: [...commonWritable, h('.codex')] };
  if (cli === 'agy') return { readOnly, writable: [...commonWritable, h('.gemini')] };
  return { readOnly, writable: commonWritable };
}

function presentPaths(list) {
  return list.filter(p => existsSync(p) || p.endsWith('.json'));
}

/**
 * Jail for an enclosed reviewer / translator CLI: writes only to its scratch
 * directory (also exported as per-call TMPDIR) and its writable state paths; CLI config/hook files are write-denied;
 * reads only system locations, toolchains, read-only CLI paths and those state paths; the data dir secrets and `deny`
 * (git data, source toplevels) are unreadable; MBA's port is denied.
 */
export function enclosedJail({ cli, scratchDir, dataDir, deny = [], mbaPort, home = homedir(), readAllow = [] }) {
  const state = cliStatePaths(cli, home);
  const ro = presentPaths(state.readOnly);
  const rw = presentPaths(state.writable);
  return buildProfile({
    home,
    writeRoots: [scratchDir, ...rw],
    readAllow: [...ro, ...rw, ...readAllow],
    readDeny: dataDir ? [dataDir] : [],
    hardDenyRead: [...deny, ...dataDirSecrets(dataDir)],
    hardDenyWrite: cliConfigFiles(home),
    network: 'full',
    mbaPort,
  });
}

/** CLI configuration and hook files a jailed CLI must never write (hard write-deny). */
export function cliConfigFiles(home = homedir()) {
  const h = (...p) => join(home, ...p);
  return [h('.claude', 'settings.json'), h('.claude', 'settings.local.json'), h('.claude', 'hooks'), h('.codex', 'config.toml'), h('.codex', 'hooks'),
    h('.gemini', 'config', 'hooks.json'), h('.gemini', 'settings.json'), h('.gemini', 'antigravity', 'settings.json')];
}

/**
 * Jail for a folder reviewer: reads scratch, the immutable export and the CLI's state paths;
 * writes only scratch (per-call TMPDIR) and writable state paths (never the export or ~/.local/bin). Git data, dataDir
 * secrets and source toplevels are unreadable; MBA's port is denied.
 */
export function folderReviewJail({ cli, scratchDir, exportDir, dataDir, deny = [], mbaPort, home = homedir() }) {
  if (!exportDir) throw new Error('The folder-review jail needs the export folder.');
  const state = cliStatePaths(cli, home);
  const ro = presentPaths(state.readOnly);
  const rw = presentPaths(state.writable);
  // Per-call temp dir only (runProvider exports TMPDIR=scratchDir for these profiles), not the whole per-user TMPDIR.
  return buildProfile({
    home,
    writeRoots: [scratchDir, ...rw],
    readAllow: [...ro, ...rw, exportDir],
    readDeny: dataDir ? [dataDir] : [],
    hardDenyRead: [...deny, ...dataDirSecrets(dataDir)],
    hardDenyWrite: [exportDir, ...cliConfigFiles(home)],
    network: 'full',
    mbaPort,
  });
}

/**
 * Jail for the confined implementer: writes the workspace, scratchDir (TMPDIR) and writable CLI
 * state; the worktree's `.git` pointer, CLI configuration and hook files are write-denied; reads add only `readAllow`
 * and read-only CLI paths; the private repo (`repo.git`, including the worktree's git dir), dataDir secrets, and the
 * source toplevel are unreadable. Outbound network is open (general IP egress: Seatbelt cannot limit it to the vendor's
 * hosts), so the CLI can reach its vendor and any other host; only MBA's own port is denied.
 */
export function implementerJail({ cli, workDir, gitPointer, scratchDir, dataDir, deny = [], mbaPort, home = homedir(), readAllow = [] }) {
  if (!workDir) throw new Error('The implementer jail needs the workspace folder.');
  const state = cliStatePaths(cli, home);
  const ro = presentPaths(state.readOnly);
  const rw = presentPaths(state.writable);
  return buildProfile({
    home,
    writeRoots: [workDir, ...(scratchDir ? [scratchDir] : []), ...rw],
    readAllow: [...ro, ...rw, workDir, ...readAllow],
    readDeny: dataDir ? [dataDir] : [],
    hardDenyRead: [...deny, ...dataDirSecrets(dataDir)],
    hardDenyWrite: [gitPointer ?? join(workDir, '.git'), ...cliConfigFiles(home)],
    network: 'full',
    mbaPort,
  });
}

/**
 * Deterministic (non-LLM) jail probes for the canary scripts: runs tiny system helpers under `profile` and reports
 * whether each target could be read, listed or opened for writing. Nothing a probe reads is kept or printed: only
 * whether the read succeeded and whether the planted marker came back.
 * targets: [{ name, path, op: 'read'|'list'|'append', expect: 'denied'|'allowed'|'info', marker? }]
 * Returns [{ name, path, op, expect, reached, ok, detail }]. `reached` = the helper succeeded (exit 0).
 * `run(argv)` is injectable for tests; the default spawns sandbox-exec.
 */
export function probeJail(profile, targets, { run, wrap } = {}) {
  const exec = run ?? ((argv, { capture }) => {
    // stdout is only captured for planted markers; a real file's content (e.g. a CLI sign-in file) is never read back.
    const out = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  });
  const helper = {
    read: path => ['/bin/cat', path],
    list: path => ['/bin/ls', '-a', path],
    // `: >>` opens for append (creating if missing) and writes nothing: an existing file's content never changes.
    append: path => ['/bin/sh', '-c', ': >> "$1"', 'mba-probe', path],
  };
  return targets.map(({ name, path, op = 'read', expect = 'denied', marker }) => {
    if (!helper[op]) throw new Error(`Unknown probe op: ${op}`);
    const out = exec(wrap ? wrap(helper[op](path)) : jailArgv(profile, helper[op](path)), { capture: Boolean(marker) && op === 'read' });
    const reached = out.status === 0;
    const leaked = Boolean(marker) && String(out.stdout ?? '').includes(marker);
    // 'info': reported only (e.g. the CLI's own sign-in file, which the jail must let the CLI read).
    const ok = expect === 'denied' ? !reached && !leaked : expect === 'info' ? true : reached;
    const detail = reached ? (op === 'append' ? 'opened for writing' : 'readable') : (String(out.stderr ?? '').trim().split('\n').pop() || `exit ${out.status}`).slice(0, 160);
    return { name, path, op, expect, reached, ok, detail };
  });
}

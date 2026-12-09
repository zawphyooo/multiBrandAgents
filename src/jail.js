// App jail for implement runs (plan §5.2): builds macOS `sandbox-exec` (Seatbelt) profiles from a declarative spec.
// One generator for every profile. Every path is canonicalised with realpath first (/tmp -> /private/tmp).
// Rule order matters in SBPL: the last matching rule wins, so hard denies are emitted last.
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const sandboxExec = '/usr/bin/sandbox-exec';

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
  if (!['none', 'loopback', 'full'].includes(network)) throw new Error('Unknown jail network mode.');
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
    // Spike finding (plans/implement-test-spikes.md): Seatbelt cannot express "allow localhost:* except one port";
    // a port deny after a localhost:* allow blocks every loopback connect. MBA's port must always be denied, so with
    // a port to protect, loopback mode keeps local listeners (bind) but blocks every outbound connect.
    lines.push('(deny network-outbound (remote ip))');
    if (!port) lines.push('(allow network-outbound (remote ip "localhost:*"))');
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

/** CLI state paths an enclosed reviewer's CLI process (not its model) must reach (measured in the Phase 0A item 3 spike). */
export function cliStatePaths(cli, home = homedir()) {
  const h = (...p) => join(home, ...p);
  const common = [h('.local', 'bin'), h('Library', 'Keychains'), h('Library', 'Caches')];
  if (cli === 'claude') return [...common, h('.claude'), h('.claude.json'), h('.claude.json.backup'), h('.local', 'share', 'claude'), h('.local', 'state', 'claude'), h('.config', 'claude')];
  if (cli === 'codex') return [...common, h('.codex')];
  if (cli === 'agy') return [...common, h('.gemini')];
  return common;
}

/**
 * Jail for an enclosed reviewer / translator CLI (plan §5.2 "Enclosed reviewer, translator"): writes only to its scratch
 * directory, the per-user temp dir and its own state paths; reads only system locations, toolchains and those state
 * paths; the data dir and `deny` (git data, source toplevels) are unreadable; MBA's port is denied.
 */
export function enclosedJail({ cli, scratchDir, dataDir, deny = [], mbaPort, home = homedir(), readAllow = [] }) {
  const state = cliStatePaths(cli, home).filter(p => existsSync(p) || p.endsWith('.json'));
  const tmp = process.env.TMPDIR && isAbsolute(process.env.TMPDIR) ? process.env.TMPDIR : '/tmp';
  return buildProfile({
    home, writeRoots: [scratchDir, tmp, ...state], readAllow: [...state, ...readAllow], readDeny: dataDir ? [dataDir] : [],
    hardDenyRead: deny, network: 'full', mbaPort,
  });
}

/** CLI configuration and hook files a jailed CLI must never write (plan §5.2 hard write-deny). */
export function cliConfigFiles(home = homedir()) {
  const h = (...p) => join(home, ...p);
  return [h('.claude', 'settings.json'), h('.claude', 'settings.local.json'), h('.claude', 'hooks'), h('.codex', 'config.toml'), h('.codex', 'hooks'),
    h('.gemini', 'config', 'hooks.json'), h('.gemini', 'settings.json'), h('.gemini', 'antigravity', 'settings.json')];
}

/**
 * Jail for a folder reviewer (§5.2 "Folder reviewer"): reads scratch, the immutable export and the CLI's state paths;
 * writes only scratch, TMPDIR and state paths (never the export). Git data, the data dir and source toplevels are
 * unreadable; MBA's port is denied.
 */
export function folderReviewJail({ cli, scratchDir, exportDir, dataDir, deny = [], mbaPort, home = homedir() }) {
  if (!exportDir) throw new Error('The folder-review jail needs the export folder.');
  const state = cliStatePaths(cli, home).filter(p => existsSync(p) || p.endsWith('.json'));
  // Per-call temp dir only (runProvider exports TMPDIR=scratchDir for these profiles), not the whole per-user TMPDIR.
  return buildProfile({
    home, writeRoots: [scratchDir, ...state], readAllow: [...state, exportDir], readDeny: dataDir ? [dataDir] : [],
    hardDenyRead: deny, hardDenyWrite: [exportDir, ...cliConfigFiles(home)], network: 'full', mbaPort,
  });
}

/**
 * Jail for the confined implementer (§5.2 "Implementer"): writes the workspace, TMPDIR and CLI state; the worktree's
 * `.git` pointer, CLI configuration and hook files are write-denied; reads add only `readAllow`; the private repo
 * (`repo.git`, including the worktree's git dir) and the source toplevel are unreadable. Network stays on for the
 * vendor connection only (commands are not offered for jail-wrapped CLIs, §5.4); MBA's port is denied.
 */
export function implementerJail({ cli, workDir, gitPointer, scratchDir, dataDir, deny = [], mbaPort, home = homedir(), readAllow = [] }) {
  if (!workDir) throw new Error('The implementer jail needs the workspace folder.');
  const state = cliStatePaths(cli, home).filter(p => existsSync(p) || p.endsWith('.json'));
  return buildProfile({
    home, writeRoots: [workDir, ...(scratchDir ? [scratchDir] : []), ...state], readAllow: [...state, workDir, ...readAllow], readDeny: dataDir ? [dataDir] : [],
    hardDenyRead: deny, hardDenyWrite: [gitPointer ?? join(workDir, '.git'), ...cliConfigFiles(home)], network: 'full', mbaPort,
  });
}

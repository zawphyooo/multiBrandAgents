// Phase 5 (gated, default off): a minimal repository digest and change detection for agents with live repo access.
// `git` runs through execFile with fixed arguments, a timeout and output caps. File names are sanitised.
// Fingerprinting (dirty and untracked working-tree files) is the only code that opens files, and every read follows
// the containment rules of readLocal: lstat each component, realpath equality, O_NOFOLLOW | O_NONBLOCK, fstat, regular files only.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export const DIGEST_MAX_BYTES = 8 * 1024;
export const FINGERPRINT_FILE_CAP = 500;
export const FINGERPRINT_READ_MAX = 1024 * 1024;
const GIT_TIMEOUT_MS = 4000;
const GIT_MAX_BUFFER = 1024 * 1024;
const CHANGES_MAX_BYTES = 2 * 1024;
const NAME_MAX = 160;

/** Strips control characters and caps the length of a file name or commit subject. */
export function cleanName(value, max = NAME_MAX) {
  const text = String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function git(root, args) {
  return new Promise(resolve => {
    execFile('git', args, { cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (!error) return resolve({ ok: true, stdout });
      const limit = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'git-output-cap' : error.killed || error.signal ? 'git-timeout' : null;
      resolve({ ok: false, stdout: typeof stdout === 'string' ? stdout : '', limit });
    });
  });
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Reads one working-tree file under `root` without ever following a symlink or leaving the root.
 * Returns { kind: 'hash', hash } | { kind: 'big', size, mtimeMs } | { kind: 'missing' } | { kind: 'skip', reason }.
 */
export async function readContained(root, file, limit = FINGERPRINT_READ_MAX) {
  if (typeof file !== 'string' || !file || file.includes('\0') || file.includes('\\') || isAbsolute(file)) return { kind: 'skip', reason: 'invalid-path' };
  const parts = file.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return { kind: 'skip', reason: 'invalid-path' };
  try {
    if ((await realpath(root)) !== root) return { kind: 'skip', reason: 'root-moved' };
    let path = root;
    for (const part of parts) {
      path = join(path, part);
      const info = await lstat(path);
      if (info.isSymbolicLink()) return { kind: 'skip', reason: 'symlink' };
    }
    const resolved = await realpath(path);
    if (relative(root, resolved) !== parts.join(sep)) return { kind: 'skip', reason: 'outside-root' };
    const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile()) return { kind: 'skip', reason: 'not-a-file' };
      if (info.size > limit) return { kind: 'big', size: info.size, mtimeMs: Math.round(info.mtimeMs) };
      const bytes = Buffer.alloc(info.size);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      return { kind: 'hash', hash: sha(bytes.subarray(0, length)) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'skip', reason: 'unreadable' };
  }
}

async function insideGit(root) {
  const res = await git(root, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

async function headOf(root) {
  const res = await git(root, ['rev-parse', 'HEAD']);
  return res.ok ? res.stdout.trim() : null;
}

/** Parses `git status --porcelain=v1 -z`: [{ code, path }], handling the extra token of renames and copies. */
export function parseStatus(raw) {
  const tokens = String(raw ?? '').split('\0');
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    out.push({ code, path: token.slice(3) });
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') i += 1;
  }
  return out;
}

/** Digest text (tracked paths grouped by directory, last 10 commits, status counts), capped at 8 KB. Null outside git. */
export async function buildDigest(root) {
  if (!(await insideGit(root))) return null;
  const incomplete = [];
  const [files, log, status, head] = await Promise.all([
    git(root, ['ls-files', '-z']),
    git(root, ['log', '-10', '--pretty=format:%h %s']),
    git(root, ['status', '--porcelain=v1', '-z', '-uall']),
    headOf(root),
  ]);
  for (const res of [files, log, status]) if (res.limit) incomplete.push(res.limit);
  const byDir = new Map();
  const names = files.stdout.split('\0').filter(Boolean);
  for (const name of names) {
    const slash = name.lastIndexOf('/');
    const dir = slash === -1 ? '.' : name.slice(0, slash);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(name.slice(slash + 1));
  }
  const header = [];
  const counts = new Map();
  for (const entry of parseStatus(status.stdout)) counts.set(entry.code.trim() || entry.code, (counts.get(entry.code.trim() || entry.code) ?? 0) + 1);
  const commits = log.stdout.split('\n').filter(Boolean).map(line => cleanName(line, 120));
  const tail = [
    '',
    'Recent commits:',
    ...(commits.length ? commits : ['(none)']),
    '',
    `Working tree: ${counts.size ? [...counts].map(([code, n]) => `${code} ${n}`).join(', ') : 'clean'}`,
  ];
  header.push(`Tracked files (${names.length}), grouped by directory:`);
  const lines = [];
  let used = Buffer.byteLength([...header, ...tail].join('\n')) + 200;
  let listed = 0;
  for (const [dir, list] of [...byDir].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const line = `${cleanName(dir)}/: ${list.map(item => cleanName(item)).join(' ')}`;
    const size = Buffer.byteLength(line) + 1;
    if (used + size > DIGEST_MAX_BYTES) {
      if (!incomplete.includes('size-cap')) incomplete.push('size-cap');
      break;
    }
    lines.push(line);
    used += size;
    listed += list.length;
  }
  if (listed < names.length) lines.push(`… ${names.length - listed} more tracked files not listed.`);
  const note = incomplete.length ? [`This digest may be incomplete (${incomplete.join(', ')}).`] : [];
  let text = [...header, ...lines, ...tail, ...note].join('\n');
  if (Buffer.byteLength(text) > DIGEST_MAX_BYTES) text = `${text.slice(0, DIGEST_MAX_BYTES - 60)}\n… truncated at 8 KB.`;
  return { text, hash: sha(text), head, incomplete };
}

/** Baseline: the start commit plus a fingerprint per dirty or untracked file (at most 500). */
export async function fingerprint(root) {
  if (!(await insideGit(root))) return null;
  const head = await headOf(root);
  const status = await git(root, ['status', '--porcelain=v1', '-z', '-uall']);
  const incomplete = [];
  if (status.limit) incomplete.push(status.limit);
  let entries = parseStatus(status.stdout);
  if (entries.length > FINGERPRINT_FILE_CAP) {
    entries = entries.slice(0, FINGERPRINT_FILE_CAP);
    incomplete.push('file-cap');
  }
  const files = {};
  const notInspected = [];
  for (const entry of entries) {
    const result = await readContained(root, entry.path);
    if (result.kind === 'hash') files[entry.path] = `h:${result.hash}`;
    else if (result.kind === 'big') files[entry.path] = `s:${result.size}:${result.mtimeMs}`;
    else if (result.kind === 'missing') files[entry.path] = 'gone';
    else {
      notInspected.push(entry.path);
      if (!incomplete.includes('not-inspected')) incomplete.push('not-inspected');
    }
  }
  return { head, files, notInspected, incomplete };
}

/** Compares the baseline with the working tree now. */
export async function changesSince(root, baseline) {
  const current = await fingerprint(root);
  if (!current || !baseline) return null;
  const changed = [];
  const names = new Set([...Object.keys(baseline.files ?? {}), ...Object.keys(current.files)]);
  for (const name of names) if ((baseline.files?.[name] ?? 'none') !== (current.files[name] ?? 'none')) changed.push(name);
  let commitFiles = [];
  const incomplete = [...new Set([...(baseline.incomplete ?? []), ...current.incomplete])];
  const headMoved = Boolean(baseline.head && current.head && baseline.head !== current.head);
  if (headMoved) {
    const res = await git(root, ['diff', '--name-only', '-z', baseline.head, current.head]);
    if (res.limit && !incomplete.includes(res.limit)) incomplete.push(res.limit);
    commitFiles = res.stdout.split('\0').filter(Boolean);
  }
  const all = [...new Set([...changed, ...commitFiles])];
  return { changed: all, headMoved, notInspected: [...new Set([...(baseline.notInspected ?? []), ...current.notInspected])], incomplete };
}

/** The prompt part for later calls: files to re-read. Null when nothing changed and nothing is uncertain. */
export function changesText(changes) {
  if (!changes) return null;
  if (!changes.changed.length && !changes.incomplete.length) return null;
  const lines = [];
  if (changes.changed.length) {
    lines.push('These files changed since the repository digest was taken. Re-read them before relying on earlier knowledge:');
    let used = 0;
    let listed = 0;
    for (const name of changes.changed) {
      const line = `- ${cleanName(name)}`;
      used += Buffer.byteLength(line) + 1;
      if (used > CHANGES_MAX_BYTES) break;
      lines.push(line);
      listed += 1;
    }
    if (listed < changes.changed.length) lines.push(`… and ${changes.changed.length - listed} more.`);
  }
  if (changes.incomplete.length) {
    lines.push(`This list may be incomplete (${changes.incomplete.join(', ')}); verify other files you depend on.`);
  }
  if (changes.notInspected.length) lines.push(`Not inspected (unsafe path): ${changes.notInspected.slice(0, 10).map(name => cleanName(name)).join(', ')}`);
  return lines.join('\n');
}

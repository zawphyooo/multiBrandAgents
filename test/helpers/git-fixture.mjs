// Throwaway git repositories for implement-run tests. Always under os.tmpdir(); never inside this repo.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, lstatSync, readlinkSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const gitEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 't@example.com',
};

export function hasGit() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

export function tempDir(prefix = 'mba-impl-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function write(root, rel, content) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** A small source repo with one commit. files: { path: content }. */
export function makeRepo(files = { 'README.md': '# demo\n', 'lib/a.js': 'module.exports = 1;\n' }, { ignore = 'node_modules/\ndist/\n.env\n' } = {}) {
  const root = tempDir('mba-src-');
  git(root, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  if (ignore) write(root, '.gitignore', ignore);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'initial');
  return root;
}

/** Listing and content hash of every file under a directory (symlinks by target). */
export function treeHash(dir) {
  const entries = [];
  const walk = rel => {
    const abs = join(dir, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) entries.push(`${rel} -> ${readlinkSync(abs)}`);
    else if (st.isDirectory()) for (const name of readdirSync(abs).sort()) walk(rel ? `${rel}/${name}` : name);
    else entries.push(`${rel} ${createHash('sha256').update(readFileSync(abs)).digest('hex')}`);
  };
  walk('');
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

/** Fingerprint of a source repo: the whole .git directory, the index bytes, HEAD and status. */
export function repoFingerprint(root) {
  return {
    git: treeHash(join(root, '.git')),
    head: git(root, 'rev-parse', 'HEAD').trim(),
    status: execFileSync('git', ['status', '--porcelain'], { cwd: root, env: { ...gitEnv, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8' }),
  };
}

// Landing probe (plan §19 Phase 0B item 5, §11.2 #8): proves the lock-first landing of src/gitrepo.js on the installed
// git, in throwaway repositories under os.tmpdir() only. No provider calls, nothing outside the temp folders is touched.
// Checks, for the files and reftable ref backends:
//   - a clean landing (squash and keep-history) lands the gated tree; dirty and staged non-overlapping changes survive;
//   - a racing second git process (switch, commit, stash, branch move) fails at once and changes nothing at every step
//     after the locks; a branch moved before the locks makes the landing refuse with nothing changed;
//   - git aborts the ref transaction (and removes its locks) when the parent process dies;
//   - a kill after every step leaves a state that classifyLanding() maps to a §12.3 row, and finish and roll back both
//     end in a consistent checkout; a foreign lock file is classified as integrity.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGit } from './gitrepo.js';
import { gitDevNull } from './platform.js';

const devNull = gitDevNull();

const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Probe', GIT_AUTHOR_EMAIL: 'probe@localhost', GIT_COMMITTER_NAME: 'Probe', GIT_COMMITTER_EMAIL: 'probe@localhost',
};
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
const tryGit = (cwd, ...args) => { try { sh(cwd, ...args); return true; } catch { return false; } };

/** A source repo plus a private bare repo with alternates holding a candidate commit (like an implement run). */
export function landingFixture({ refFormat = 'files', root } = {}) {
  const base = root ?? realpathSync(mkdtempSync(join(tmpdir(), 'mba-landing-')));
  const src = join(base, 'src');
  mkdirSync(src);
  sh(src, 'init', '-q', '-b', 'main', `--ref-format=${refFormat}`);
  sh(src, 'config', 'user.name', 'Probe');
  sh(src, 'config', 'user.email', 'probe@localhost');
  const files = { 'a.txt': 'a1\n', 'keep.txt': 'keep\n', 'dir/b.txt': 'b1\n', 'gone.txt': 'gone\n' };
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(src, rel)), { recursive: true }); writeFileSync(join(src, rel), text); }
  writeFileSync(join(src, '.gitignore'), '.env\n');
  sh(src, 'add', '-A');
  sh(src, 'commit', '-qm', 'base');
  const targetHead = sh(src, 'rev-parse', 'HEAD').trim();
  // A side branch with a different tree (switching to it needs the index lock).
  sh(src, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(src, 'side.txt'), 'side\n');
  sh(src, 'add', 'side.txt');
  sh(src, 'commit', '-qm', 'side');
  sh(src, 'checkout', '-q', 'main');
  // Candidate built in a private repo with alternates, never in the source.
  const priv = join(base, 'repo.git');
  sh(base, 'init', '-q', '--bare', `--object-format=sha1`, priv);
  writeFileSync(join(priv, 'objects', 'info', 'alternates'), join(src, '.git', 'objects') + '\n');
  const work = join(base, 'work');
  sh(base, `--git-dir=${priv}`, 'worktree', 'add', '-q', '-b', 'cand', work, targetHead);
  writeFileSync(join(work, 'a.txt'), 'a2\n');
  writeFileSync(join(work, 'new.txt'), 'new\n');
  mkdirSync(join(work, 'n'), { recursive: true });
  writeFileSync(join(work, 'n', 'deep.txt'), 'deep\n');
  rmSync(join(work, 'gone.txt'));
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'candidate');
  const head = sh(work, 'rev-parse', 'HEAD').trim();
  const tree = sh(work, 'rev-parse', 'HEAD^{tree}').trim();
  return { base, src, priv, head, tree, targetHead, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

async function prepareLanding(g, fx, { style = 'squash' } = {}) {
  const { facts } = await g.preflight(fx.src);
  const resultCommit = await g.buildResultCommit(fx.priv, { tree: fx.tree, targetHead: fx.targetHead, head: fx.head, style, message: 'probe landing', identity: { name: 'Probe', email: 'probe@localhost' } });
  const manifest = await g.landingManifest(fx.priv, fx.targetHead, resultCommit);
  return { facts, resultCommit, manifest };
}

function snapshotState(src) {
  return {
    head: sh(src, 'rev-parse', 'HEAD').trim(),
    ref: sh(src, 'symbolic-ref', 'HEAD').trim(),
    index: readFileSync(join(src, '.git', 'index')).toString('base64'),
  };
}

const STEPS = ['journal', 'objects', 'index-lock', 'ref-lock', 'worktree', 'ref', 'index'];
const EXPECTED_ROW = { journal: 'nothing', objects: 'nothing', 'index-lock': 'nothing', 'ref-lock': 'nothing', worktree: 'worktree-done', ref: 'ref-done', index: 'landed' };

class Crash extends Error { constructor(step) { super(`crash after ${step}`); this.crash = true; } }

async function checkFormat(refFormat, record) {
  const g = createGit();
  // 1. Clean landing, squash and keep-history; dirty and staged non-overlapping changes survive.
  for (const style of ['squash', 'keep-history']) {
    const fx = landingFixture({ refFormat });
    try {
      writeFileSync(join(fx.src, 'keep.txt'), 'dirty\n');
      writeFileSync(join(fx.src, 'staged.txt'), 'staged\n');
      sh(fx.src, 'add', 'staged.txt');
      writeFileSync(join(fx.src, '.env'), 'SECRET=1\n');
      const p = await prepareLanding(g, fx, { style });
      const pre = await g.mergePreflight(p.facts, { manifest: p.manifest, privateGitDir: fx.priv, resultCommit: p.resultCommit, expectRef: 'refs/heads/main', expectHead: fx.targetHead });
      const res = await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest, journal: () => {} });
      const tree = sh(fx.src, 'rev-parse', 'HEAD^{tree}').trim();
      const ok = pre.ok && res.landed && tree === fx.tree && readFileSync(join(fx.src, 'keep.txt'), 'utf8') === 'dirty\n' &&
        sh(fx.src, 'diff', '--cached', '--name-only').trim() === 'staged.txt' && readFileSync(join(fx.src, '.env'), 'utf8') === 'SECRET=1\n' &&
        readFileSync(join(fx.src, 'n', 'deep.txt'), 'utf8') === 'deep\n';
      record(`${refFormat}: clean landing (${style}) lands the reviewed tree; dirty/staged/ignored non-overlapping files survive`, ok);
    } finally { fx.cleanup(); }
  }
  // 2. Ignored file colliding with an added path, created after preflight: refused under the locks, file intact.
  {
    const fx = landingFixture({ refFormat });
    try {
      const p = await prepareLanding(g, fx);
      writeFileSync(join(fx.src, '.gitignore'), '.env\nnew.txt\n');
      sh(fx.src, 'commit', '-qam', 'ignore new.txt');
      const moved = sh(fx.src, 'rev-parse', 'HEAD').trim();
      sh(fx.src, 'reset', '-q', '--soft', fx.targetHead); // branch back at targetHead, .gitignore change kept dirty
      writeFileSync(join(fx.src, 'new.txt'), 'local ignored\n');
      const res = await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest, journal: () => {} });
      record(`${refFormat}: an ignored/untracked file created after the preview is detected under the locks`, Boolean(res.refused) && readFileSync(join(fx.src, 'new.txt'), 'utf8') === 'local ignored\n' && sh(fx.src, 'rev-parse', 'HEAD').trim() === fx.targetHead && moved !== fx.targetHead);
    } finally { fx.cleanup(); }
  }
  // 3. A racing git process at every step.
  for (const step of STEPS) {
    const fx = landingFixture({ refFormat });
    try {
      writeFileSync(join(fx.src, 'keep.txt'), 'dirty\n');
      const p = await prepareLanding(g, fx);
      let raceOk = true;
      let movedBefore = false;
      const fault = async at => {
        if (at !== step) return;
        if (['journal', 'objects'].includes(at)) {
          // Before the locks: move the branch; the landing must refuse with nothing changed.
          sh(fx.src, 'commit', '-q', '--allow-empty', '-m', 'racer');
          movedBefore = sh(fx.src, 'rev-parse', 'HEAD').trim();
          return;
        }
        const before = snapshotState(fx.src);
        const attempts = [
          tryGit(fx.src, 'switch', '-q', 'side'),
          tryGit(fx.src, 'commit', '-q', '--allow-empty', '-m', 'race'),
          tryGit(fx.src, 'stash', '-q'),
          // Same-value branch update: harmless, but must fail while the ref transaction holds the lock.
          tryGit(fx.src, 'update-ref', 'refs/heads/main', before.head),
        ];
        const after = snapshotState(fx.src);
        const mustFail = ['ref-lock', 'worktree'].includes(at) ? attempts : attempts.slice(0, 3);
        raceOk = mustFail.every(x => !x) && JSON.stringify(before) === JSON.stringify(after) && readFileSync(join(fx.src, 'keep.txt'), 'utf8') === 'dirty\n';
      };
      const res = await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest, journal: () => {}, fault });
      const ok = movedBefore
        ? Boolean(res.refused) && sh(fx.src, 'rev-parse', 'HEAD').trim() === movedBefore && sh(fx.src, 'diff', '--name-only').trim() === 'keep.txt'
        : raceOk && res.landed && consistentAfter(fx, p.resultCommit);
      record(`${refFormat}: racing git process after step "${step}" ${movedBefore ? 'moves the branch → landing refuses, nothing changed' : 'fails at once, nothing changed'}`, ok);
    } finally { fx.cleanup(); }
  }
  // 3b. `git switch -c <new>` at the same commit takes no index lock. Before step 6 the re-check under the locks must
  // refuse (HEAD names another branch); after step 9 the checkout must still be consistent on the new branch name.
  for (const step of ['index-lock', 'ref', 'index']) {
    const fx = landingFixture({ refFormat });
    try {
      const p = await prepareLanding(g, fx);
      let switched = false;
      const res = await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest, journal: () => {},
        fault: at => { if (at === step) switched = tryGit(fx.src, 'switch', '-q', '-c', 'racer'); } }).catch(error => ({ error }));
      const ok = step === 'index-lock'
        ? Boolean(res.refused) && sh(fx.src, 'rev-parse', 'refs/heads/main').trim() === fx.targetHead && consistentAfter(fx, fx.targetHead)
        : sh(fx.src, 'rev-parse', 'refs/heads/main').trim() === p.resultCommit && consistentAfter(fx, p.resultCommit);
      record(`${refFormat}: \`switch -c\` (no index lock) after step "${step}" ${switched ? 'ran' : 'failed'}; ${step === 'index-lock' ? 're-check refuses, nothing changed' : 'checkout stays consistent'}`, ok);
    } finally { fx.cleanup(); }
  }
  // 4. Parent dies while holding the ref transaction: git aborts it and removes its locks.
  {
    const fx = landingFixture({ refFormat });
    try {
      const childCode = `
        import { createGit } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('./gitrepo.js', import.meta.url))).href)};
        const g = createGit();
        const fx = ${JSON.stringify({ src: fx.src, priv: fx.priv, tree: fx.tree, head: fx.head, targetHead: fx.targetHead })};
        const { facts } = await g.preflight(fx.src);
        const resultCommit = await g.buildResultCommit(fx.priv, { tree: fx.tree, targetHead: fx.targetHead, head: fx.head, message: 'x', identity: { name: 'P', email: 'p@l' } });
        const manifest = await g.landingManifest(fx.priv, fx.targetHead, resultCommit);
        await g.land({ privateGitDir: fx.priv, facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit, manifest,
          journal: d => process.stdout.write(JSON.stringify(d) + '\\n'),
          fault: async at => { if (at === 'ref-lock') { process.stdout.write('LOCKED\\n'); await new Promise(() => {}); } } });`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], { stdio: ['ignore', 'pipe', 'pipe'] });
      let outText = '';
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('child did not reach the lock')), 15000);
        child.stdout.on('data', d => { outText += d; if (outText.includes('LOCKED')) { clearTimeout(t); resolve(); } });
        child.on('exit', () => { clearTimeout(t); resolve(); });
      });
      const lockedNow = tryGit(fx.src, 'update-ref', 'refs/heads/main', fx.targetHead) === false;
      child.kill('SIGKILL');
      await new Promise(r => child.on('close', r));
      await new Promise(r => setTimeout(r, 300));
      const data = JSON.parse(outText.split('\n')[0]);
      const { facts } = await g.preflight(fx.src).catch(() => ({ facts: null }));
      const factsLike = facts ?? { gitDir: join(fx.src, '.git'), commonDir: join(fx.src, '.git'), toplevel: fx.src };
      const c = await g.classifyLanding(factsLike, data);
      await g.settleLanding(factsLike, data);
      const free = tryGit(fx.src, 'update-ref', 'refs/heads/main', fx.targetHead, fx.targetHead) && tryGit(fx.src, 'commit', '-q', '--allow-empty', '-m', 'after');
      record(`${refFormat}: parent killed during the ref transaction → git aborts it and removes its locks; the app's own lock is classified "nothing"`, lockedNow && c.row === 'nothing' && c.observed.refLocks.length === 0 && free);
    } finally { fx.cleanup(); }
  }
  // 5. A kill after every step: classification, then finish and roll back.
  for (const step of STEPS) {
    for (const direction of ['finish', 'rollback']) {
      const fx = landingFixture({ refFormat });
      try {
        writeFileSync(join(fx.src, 'keep.txt'), 'dirty\n');
        const p = await prepareLanding(g, fx);
        let data;
        await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest,
          journal: d => { data = d; }, fault: at => { if (at === step) throw new Crash(at); } }).catch(error => { if (!error.crash) throw error; });
        const c = await g.classifyLanding(p.facts, data);
        let ok = c.row === EXPECTED_ROW[step];
        if (['nothing', 'landed'].includes(c.row)) {
          await g.settleLanding(p.facts, data);
          ok = ok && consistentAfter(fx, c.row === 'landed' ? p.resultCommit : fx.targetHead);
          if (direction === 'rollback') { record(`${refFormat}: kill after "${step}" → row "${c.row}"; leftovers removed, checkout consistent`, ok); continue; }
        } else {
          const end = await g.recoverLanding(p.facts, data, direction);
          ok = ok && end.row === (direction === 'finish' ? 'landed' : 'nothing') && consistentAfter(fx, direction === 'finish' ? p.resultCommit : fx.targetHead);
        }
        if (!['nothing', 'landed'].includes(c.row) || direction === 'finish') record(`${refFormat}: kill after "${step}" → row "${c.row}"${['nothing', 'landed'].includes(c.row) ? '' : `; ${direction} ends consistent`}`, ok);
      } finally { fx.cleanup(); }
    }
  }
  // 6. Partial working-tree update (some new, some old) → worktree-partial; both directions recover.
  for (const direction of ['finish', 'rollback']) {
    const fx = landingFixture({ refFormat });
    try {
      const p = await prepareLanding(g, fx);
      let data;
      await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest,
        journal: d => { data = d; }, fault: at => { if (at === 'ref-lock') throw new Crash(at); } }).catch(error => { if (!error.crash) throw error; });
      writeFileSync(join(fx.src, 'a.txt'), 'a2\n'); // one path new, the rest old
      const c = await g.classifyLanding(p.facts, data);
      const end = await g.recoverLanding(p.facts, data, direction);
      record(`${refFormat}: partial working-tree update → "${c.row}"; ${direction} ends consistent`, c.row === 'worktree-partial' && end.row === (direction === 'finish' ? 'landed' : 'nothing') && consistentAfter(fx, direction === 'finish' ? p.resultCommit : fx.targetHead));
    } finally { fx.cleanup(); }
  }
  // 7. A foreign lock file → integrity; nothing is done.
  {
    const fx = landingFixture({ refFormat });
    try {
      const p = await prepareLanding(g, fx);
      let data;
      await g.land({ privateGitDir: fx.priv, facts: p.facts, targetRef: 'refs/heads/main', targetHead: fx.targetHead, resultCommit: p.resultCommit, manifest: p.manifest,
        journal: d => { data = d; }, fault: at => { if (at === 'worktree') throw new Crash(at); } }).catch(error => { if (!error.crash) throw error; });
      writeFileSync(`${data.indexPath}.lock`, 'someone else\n');
      const c = await g.classifyLanding(p.facts, data);
      let refused = false;
      try { await g.recoverLanding(p.facts, data, 'finish'); } catch (error) { refused = Boolean(error.integrity); }
      record(`${refFormat}: a lock file without the app's nonce → integrity, no action`, c.row === 'integrity' && refused && readFileSync(`${data.indexPath}.lock`, 'utf8') === 'someone else\n');
    } finally { fx.cleanup(); }
  }
}

function consistentAfter(fx, expectHead) {
  // The dirty keep.txt (if any) is the user's own change; everything else must match HEAD.
  const head = sh(fx.src, 'rev-parse', 'HEAD').trim();
  const cached = sh(fx.src, 'diff-index', '--cached', '--name-only', 'HEAD').trim();
  const worktree = sh(fx.src, 'diff-files', '--name-only').trim().split('\n').filter(x => x && x !== 'keep.txt');
  const untracked = sh(fx.src, 'ls-files', '--others', '--exclude-standard').trim();
  return head === expectHead && !cached && !worktree.length && !untracked;
}

/** Runs the whole probe. Returns { go, gitVersion, results: [{ name, ok }] }. */
export async function runLandingProbe({ formats = ['files', 'reftable'] } = {}) {
  const results = [];
  const record = (name, ok) => results.push({ name, ok: Boolean(ok) });
  const gitVersion = sh(tmpdir(), 'version').trim();
  for (const fmt of formats) {
    try {
      await checkFormat(fmt, record);
    } catch (error) {
      record(`${fmt}: probe error: ${error.message}`, false);
    }
  }
  return { go: results.length > 0 && results.every(r => r.ok), gitVersion, results, at: new Date().toISOString() };
}

// In-memory cache per git version: the app re-runs the probe in a throwaway repo when the git version changes (§11.2 #8).
const cache = new Map();
export async function landingProbeFor(gitVersion, run = runLandingProbe) {
  if (!cache.has(gitVersion)) cache.set(gitVersion, run({ formats: ['files'] }).catch(error => ({ go: false, error: error.message, results: [] })));
  return cache.get(gitVersion);
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DIGEST_MAX_BYTES, FINGERPRINT_FILE_CAP, buildDigest, changesSince, changesText, cleanName, fingerprint, readContained } from '../src/digest.js';
import { linkWorkspaces } from '../src/local-files.js';
import { Runner } from '../src/runner.js';
import { defaultLimits } from '../src/settings.js';

const git = (root, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' }).toString();
async function repo(t, files = { 'a.js': 'one\n', 'src/b.js': 'two\n' }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mba-digest-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  await mkdir(root);
  git(root, 'init', '-q');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name.split('/').slice(0, -1).join('/') || '.'), { recursive: true });
    await writeFile(join(root, name), text);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return { base, root };
}

test('digest: capped at 8 KB with an incomplete note, hostile names are cleaned, a non-git folder is skipped', async t => {
  const files = {};
  for (let i = 0; i < 700; i += 1) files[`pkg/dir${i % 20}/module-with-a-long-name-${i}.js`] = 'x';
  const { root, base } = await repo(t, files);
  const digest = await buildDigest(root);
  assert.ok(Buffer.byteLength(digest.text) <= DIGEST_MAX_BYTES);
  assert.ok(digest.incomplete.includes('size-cap'));
  assert.match(digest.text, /may be incomplete \(size-cap\)/);
  assert.match(digest.text, /Recent commits:\n[0-9a-f]+ init/);
  assert.equal(cleanName('a\nb\u0007c d'), 'a?b?c?d');
  assert.ok(cleanName('x'.repeat(500)).length <= 161);
  const plain = join(base, 'plain');
  await mkdir(plain);
  assert.equal(await buildDigest(plain), null);
  assert.equal(await fingerprint(plain), null);
});

test('fingerprint: two edits to an already dirty file with the same size and a restored mtime are both detected', async t => {
  const { root } = await repo(t);
  const file = join(root, 'a.js');
  await writeFile(file, 'aaa\n');
  const when = new Date('2020-01-01T00:00:00Z');
  await utimes(file, when, when);
  const baseline = await fingerprint(root);
  assert.ok(baseline.files['a.js'].startsWith('h:'));
  await writeFile(file, 'bbb\n');
  await utimes(file, when, when);
  const first = await changesSince(root, baseline);
  assert.deepEqual(first.changed, ['a.js']);
  const second = await fingerprint(root);
  await writeFile(file, 'ccc\n');
  await utimes(file, when, when);
  assert.deepEqual((await changesSince(root, second)).changed, ['a.js']);
  assert.match(changesText(first), /Re-read them/);
  assert.equal(changesText(await changesSince(root, await fingerprint(root))), null, 'nothing changed: no part');
});

test('a new commit after the baseline lists its files; reverting a dirty file shows it as changed', async t => {
  const { root } = await repo(t);
  await writeFile(join(root, 'a.js'), 'dirty\n');
  const baseline = await fingerprint(root);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'second');
  const changes = await changesSince(root, baseline);
  assert.equal(changes.headMoved, true);
  assert.ok(changes.changed.includes('a.js'));
});

test('file cap: more than 500 dirty files sets the incomplete flag', async t => {
  const { root } = await repo(t);
  for (let i = 0; i < FINGERPRINT_FILE_CAP + 5; i += 1) await writeFile(join(root, `u${i}.txt`), String(i));
  const baseline = await fingerprint(root);
  assert.equal(Object.keys(baseline.files).length, FINGERPRINT_FILE_CAP);
  assert.ok(baseline.incomplete.includes('file-cap'));
  assert.match(changesText(await changesSince(root, baseline)) ?? '', /may be incomplete \(.*file-cap/);
});

test('large files fingerprint by size and mtime, never by content', async t => {
  const { root } = await repo(t);
  await writeFile(join(root, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
  const baseline = await fingerprint(root);
  assert.match(baseline.files['big.bin'], /^s:1048577:\d+$/);
});

test('containment: a dirty file behind a symlinked parent that points outside, and a symlinked leaf, are never read', async t => {
  const { root, base } = await repo(t);
  const outside = join(base, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'top secret');
  await symlink(outside, join(root, 'link'));
  await symlink(join(outside, 'secret.txt'), join(root, 'leaf.txt'));
  await writeFile(join(root, 'ok.txt'), 'fine');
  assert.deepEqual(await readContained(root, 'link/secret.txt'), { kind: 'skip', reason: 'symlink' });
  assert.deepEqual(await readContained(root, 'leaf.txt'), { kind: 'skip', reason: 'symlink' });
  assert.equal((await readContained(root, '../outside/secret.txt')).kind, 'skip');
  assert.equal((await readContained(root, '/etc/passwd')).kind, 'skip');
  assert.equal((await readContained(root, 'ok.txt')).kind, 'hash');
  assert.equal((await readContained(root, 'nope.txt')).kind, 'missing');
  const baseline = await fingerprint(root);
  assert.ok(baseline.notInspected.includes('leaf.txt'));
  assert.ok(!Object.keys(baseline.files).includes('leaf.txt'));
  assert.ok(!JSON.stringify(baseline).includes('top secret'));
  assert.ok(baseline.incomplete.includes('not-inspected'));
  assert.match(changesText(await changesSince(root, baseline)), /Not inspected/);
});

const review = settled => `# Peer Review\n\nVERDICT: ${settled ? 'SETTLED' : 'NEEDS_REVISION'}\nBLOCKING_FINDINGS: ${settled ? 0 : 1}\nSUMMARY: s\n\n## Blocking Findings\n${settled ? 'None.' : '- **[High] x**: fix'}`;

test('runner: the digest is built once per folder, enclosed for live calls, and later calls list changed files; off by default', async t => {
  const { root } = await repo(t);
  const prompts = [];
  const runner = new Runner(':memory:', async (provider, options) => {
    prompts.push(options.prompt);
    if (/Peer Reviewer/.test(options.prompt) && /Round 1/.test(options.prompt)) await writeFile(join(root, 'a.js'), 'changed during round 1\n');
    return { state: 'completed', text: review(true) };
  }, { limits: () => defaultLimits(), liveAllowed: () => true });
  t.after(() => runner.close());
  const projects = await linkWorkspaces([{ root, accessMode: 'live-readonly', files: [] }]);
  const input = { mode: 'consensus', source: '# Plan\n\nreal plan content that is long enough.', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }], maxRounds: 2 };
  const off = runner.start(input, { project: projects[0], projects });
  for (let n = 0; n < 300 && runner.get(off.id).state !== 'completed'; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(prompts.every(p => !p.includes('Repository digest')));

  prompts.length = 0;
  const on = runner.start({ ...input, source: '# Plan\n\nanother real plan that is long enough.', overrides: { digest: true } }, { project: projects[0], projects });
  let done;
  for (let n = 0; n < 300; n++) { done = runner.get(on.id); if (done.state === 'completed') break; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.equal(done.state, 'completed');
  assert.match(prompts[0], /BEGIN [\w-]+ Repository digest \(repo\)/);
  assert.ok(Object.values(done.digest)[0].text.includes('a.js'));
  assert.ok(done.calls[0].parts.digest > 0);
});

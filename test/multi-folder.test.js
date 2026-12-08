import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { accessInstruction } from '../src/consensus.js';
import {
  folderNames,
  linkWorkspace,
  linkWorkspaces,
  listLocal,
  loadContexts,
  maxProjectFolders,
  runProjects,
} from '../src/local-files.js';
import { buildPrompt, invocation, runProvider } from '../src/providers.js';
import { Runner } from '../src/runner.js';
import { defaultLimits } from '../src/settings.js';

async function waitForState(runner, id, expected, timeoutMs = 3000) {
  const targets = Array.isArray(expected) ? expected : [expected];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = runner.get(id);
    if (targets.includes(run.state)) return run;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail(`Expected [${targets.join(', ')}], got "${runner.get(id).state}"`);
}

async function folders(t, specs) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mba-multi-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const roots = [];
  for (const [name, files] of Object.entries(specs)) {
    const root = join(base, name);
    await mkdir(root, { recursive: true });
    for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text);
    roots.push(root);
  }
  return roots;
}

const planText = '# Plan v1\n\nA concrete plan.';
const settledReview = '# Peer Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Fine.\n\n## Blocking Findings\nNone.';

function recordingAdapter(log) {
  return async (provider, options) => {
    log.push({ provider, options });
    if (options.prompt.includes('drafting Implementation Plan v1')) return { state: 'completed', text: planText };
    if (/Peer Reviewer/.test(options.prompt)) return { state: 'completed', text: settledReview };
    return { state: 'completed', text: '# Plan v2\n\nRevised.' };
  };
}

const consensus = (extra = {}) => ({
  mode: 'consensus',
  prompt: 'Compare the two code bases',
  author: { provider: 'claude' },
  reviewers: [{ provider: 'codex' }, { provider: 'agy' }],
  maxRounds: 1,
  ...extra,
});

test('listLocal and linkWorkspaces work for two folders and keep primary first', async t => {
  const [a, b] = await folders(t, { alpha: { 'README.md': '# Alpha', 'a.js': 'export const a = 1;' }, beta: { 'README.md': '# Beta' } });
  assert.deepEqual((await listLocal(a)).files, ['a.js', 'README.md']);
  assert.deepEqual((await listLocal(b)).files, ['README.md']);
  const projects = await linkWorkspaces([
    { root: a, accessMode: 'live-readonly', files: [] },
    { root: b, accessMode: 'scratch', files: ['README.md'] },
  ]);
  assert.equal(projects.length, 2);
  assert.equal(projects[0].root, a);
  assert.equal(projects[0].accessMode, 'live-readonly');
  assert.equal(projects[1].accessMode, 'scratch');
  assert.equal(projects[1].refs.length, 1);
  assert.ok(projects.every(p => 'git' in p && 'customizations' in p && 'allowWorkspaceHooks' in p));
  assert.deepEqual(runProjects({ projects }), projects);
  assert.deepEqual(runProjects({ project: projects[0] }), [projects[0]], 'old runs only have project');
  assert.deepEqual(runProjects({}), []);
});

test('folder cap and duplicate folders are rejected', async t => {
  const [a] = await folders(t, { alpha: { 'a.md': '# a' } });
  assert.equal(maxProjectFolders, 5);
  await assert.rejects(linkWorkspaces(Array.from({ length: 6 }, () => ({ root: a }))), /at most 5 folders/);
  await assert.rejects(linkWorkspaces([{ root: a }, { root: a }]), /linked twice/);
});

test('reference file and context limits are totals across all folders', async t => {
  const [a, b] = await folders(t, {
    alpha: { 'a1.md': '# a1', 'a2.md': '# a2', 'big.md': 'x'.repeat(10 * 1024) },
    beta: { 'b1.md': '# b1', 'b2.md': '# b2', 'big.md': 'y'.repeat(10 * 1024) },
  });
  await assert.rejects(
    linkWorkspaces([{ root: a, files: ['a1.md', 'a2.md'] }, { root: b, files: ['b1.md'] }], { referenceFilesMax: 2 }),
    /up to 2 reference files in total across all folders \(Settings → Limits\)/,
  );
  const ok = await linkWorkspaces([{ root: a, files: ['a1.md'] }, { root: b, files: ['b1.md'] }], { referenceFilesMax: 2 });
  assert.equal(ok.length, 2);
  await assert.rejects(
    linkWorkspaces([{ root: a, files: ['big.md'] }, { root: b, files: ['big.md'] }], { referenceContextKiB: 16 }),
    /16 KiB across all folders \(Settings → Limits\)/,
  );
  const wide = await linkWorkspaces([{ root: a, files: ['big.md'] }, { root: b, files: ['big.md'] }], { referenceContextKiB: 32 });
  assert.equal(wide.length, 2);
});

test('loadContexts labels reference files with their folder name and detects changes', async t => {
  const [a, b] = await folders(t, { alpha: { 'README.md': '# Alpha' }, beta: { 'README.md': '# Beta' } });
  const projects = await linkWorkspaces([{ root: a, files: ['README.md'] }, { root: b, files: ['README.md'] }]);
  const parts = await loadContexts(projects);
  assert.equal(parts.length, 2);
  assert.match(parts[0][0], /Local reference file README\.md in folder "alpha" \(sha256:/);
  assert.match(parts[1][0], /in folder "beta"/);
  assert.deepEqual(parts.map(p => p[1]), ['# Alpha', '# Beta']);
  // Single-folder labels are unchanged.
  const single = await loadContexts([projects[0]]);
  assert.match(single[0][0], /^Local reference file README\.md \(sha256:/);
  await writeFile(join(b, 'README.md'), '# Beta changed');
  await assert.rejects(loadContexts(projects), /"README\.md" in folder "beta" changed on disk/);
  assert.deepEqual(folderNames([{ root: '/x/app' }, { root: '/y/app' }, { root: '/z/lib' }]), ['app', 'app (2)', 'lib']);
});

test('accessInstruction lists every folder with its mode; one folder keeps the old text', () => {
  const text = accessInstruction(true, '/p/a', [
    { name: 'a', root: '/p/a', live: true },
    { name: 'b', root: '/p/b', live: false },
  ]);
  assert.match(text, /"a" \(\/p\/a\): live, read-only/);
  assert.match(text, /"b" \(\/p\/b\): reference files only/);
  assert.match(text, /absolute paths/);
  const none = accessInstruction(false, undefined, [{ name: 'a', root: '/a', live: false }, { name: 'b', root: '/b', live: false }]);
  assert.match(none, /Use only the enclosed material/);
  assert.match(accessInstruction(true, '/p/a', [{ name: 'a', root: '/p/a', live: true }]), /inside the local project repository \(\/p\/a\)/);
});

test('runner: consensus prompts name both folders and label reference files; run keeps project + projects', async t => {
  const [a, b] = await folders(t, { alpha: { 'README.md': '# Alpha-doc' }, beta: { 'README.md': '# Beta-doc' } });
  const projects = await linkWorkspaces([
    { root: a, accessMode: 'live-readonly', files: ['README.md'] },
    { root: b, accessMode: 'scratch', files: ['README.md'] },
  ]);
  const log = [];
  const runner = new Runner(':memory:', recordingAdapter(log), { limits: () => defaultLimits() });
  t.after(() => runner.close());
  const started = runner.start(consensus(), { project: projects[0], projects });
  assert.equal(started.project.root, a);
  assert.equal(started.projects.length, 2);
  const done = await waitForState(runner, started.id, 'completed');
  assert.equal(done.projects[1].root, b);
  assert.match(done.consensus.report, /Project Workspaces/);
  const draft = log[0];
  assert.match(draft.options.prompt, /Several local project folders are linked/);
  assert.ok(draft.options.prompt.includes(`"alpha" (${a}): live, read-only`));
  assert.ok(draft.options.prompt.includes(`"beta" (${b}): reference files only`));
  assert.match(draft.options.prompt, /BEGIN [\w-]+ Local reference file README\.md in folder "alpha"/);
  assert.match(draft.options.prompt, /Local reference file README\.md in folder "beta"/);
  assert.match(draft.options.prompt, /Alpha-doc/);
  assert.match(draft.options.prompt, /Beta-doc/);
  assert.equal(draft.options.workspaceRoot, a);
  assert.equal(draft.options.liveReadOnly, true);
  assert.deepEqual(draft.options.extraWorkspaces, []);
});

test('runner: mixed live/reference rule - the first live folder becomes the working directory, other live folders are extras', async t => {
  const [a, b, c] = await folders(t, { alpha: { 'a.md': '# a' }, beta: { 'b.md': '# b' }, gamma: { 'c.md': '# c' } });
  const projects = await linkWorkspaces([
    { root: a, accessMode: 'scratch', files: ['a.md'] },
    { root: b, accessMode: 'live-readonly', allowWorkspaceHooks: true },
    { root: c, accessMode: 'live-readonly' },
  ]);
  const log = [];
  const runner = new Runner(':memory:', recordingAdapter(log), { limits: () => defaultLimits() });
  t.after(() => runner.close());
  const run = runner.start(consensus(), { project: projects[0], projects });
  await waitForState(runner, run.id, 'completed');
  const call = log[0].options;
  assert.equal(call.liveReadOnly, true);
  assert.equal(call.workspaceRoot, b, 'primary is reference-only, so the first live folder is the cwd');
  assert.equal(call.allowWorkspaceHooks, true);
  assert.deepEqual(call.extraWorkspaces, [{ root: c, allowWorkspaceHooks: false }]);
  assert.equal(runner.get(run.id).project.root, a, 'run.project stays the primary folder');

  // All-reference run never gets live access.
  const refOnly = await linkWorkspaces([{ root: a, files: ['a.md'] }, { root: b, files: ['b.md'] }]);
  const log2 = [];
  const second = new Runner(':memory:', recordingAdapter(log2), { limits: () => defaultLimits() });
  t.after(() => second.close());
  const r2 = second.start(consensus(), { project: refOnly[0], projects: refOnly });
  await waitForState(second, r2.id, 'completed');
  assert.equal(log2[0].options.liveReadOnly, false);
  assert.deepEqual(log2[0].options.extraWorkspaces, []);
});

test('runner: providers without live access (hooks.liveAllowed false) get every folder as reference only', async t => {
  const [a, b] = await folders(t, { alpha: { 'a.md': '# a' }, beta: { 'b.md': '# b' } });
  const projects = await linkWorkspaces([
    { root: a, accessMode: 'live-readonly', files: ['a.md'] },
    { root: b, accessMode: 'live-readonly', files: ['b.md'] },
  ]);
  const log = [];
  const runner = new Runner(':memory:', recordingAdapter(log), { limits: () => defaultLimits(), liveAllowed: id => id !== 'codex' });
  t.after(() => runner.close());
  const run = runner.start(consensus(), { project: projects[0], projects });
  await waitForState(runner, run.id, 'completed');
  const claude = log.find(entry => entry.provider === 'claude').options;
  const codex = log.find(entry => entry.provider === 'codex').options;
  assert.equal(claude.liveReadOnly, true);
  assert.equal(claude.extraWorkspaces.length, 1);
  assert.equal(codex.liveReadOnly, false);
  assert.deepEqual(codex.extraWorkspaces, []);
  assert.match(codex.prompt, /reference files only/);
  assert.ok(!/: live, read-only/.test(codex.prompt));
});

test('runner: a run started with only legacy project still works and has no extra workspaces', async t => {
  const [a] = await folders(t, { alpha: { 'a.md': '# only-a' } });
  const project = await linkWorkspace({ root: a, accessMode: 'live-readonly', files: ['a.md'] });
  const log = [];
  const runner = new Runner(':memory:', recordingAdapter(log), { limits: () => defaultLimits() });
  t.after(() => runner.close());
  const run = runner.start(consensus(), { project });
  const done = await waitForState(runner, run.id, 'completed');
  assert.equal(done.project.root, a);
  assert.equal(done.projects.length, 1);
  assert.match(log[0].options.prompt, /inside the local project repository/);
  assert.match(log[0].options.prompt, /Local reference file a\.md \(sha256:/);
  assert.deepEqual(log[0].options.extraWorkspaces, []);
});

test('runner: old persisted runs without projects still load and run', async t => {
  const [a] = await folders(t, { alpha: { 'a.md': '# only-a' } });
  const project = await linkWorkspace({ root: a, accessMode: 'scratch', files: ['a.md'] });
  const runner = new Runner(':memory:', recordingAdapter([]), { limits: () => defaultLimits() });
  t.after(() => runner.close());
  const run = runner.start({ mode: 'workflow', prompt: 'Plan', steps: [{ provider: 'manual' }, { provider: 'manual' }, { provider: 'manual' }] }, { project });
  const loaded = runner.get(run.id);
  loaded.projects = undefined;
  delete loaded.projects;
  runner.save(loaded);
  assert.deepEqual(runProjects(runner.get(run.id)), [runner.get(run.id).project]);
});

test('workflow buildPrompt lists several folders', () => {
  const run = {
    prompt: 'p', context: '', mode: 'workflow', project: { root: '/p/a' },
    steps: [{ role: 'Plan', provider: 'claude' }],
  };
  const prompt = buildPrompt(run, 0, {
    liveReadOnly: true,
    folders: [{ name: 'a', root: '/p/a', live: true }, { name: 'b', root: '/p/b', live: false }],
  });
  assert.match(prompt, /Several local project folders/);
  assert.match(prompt, /"b" \(\/p\/b\): reference files only/);
});

test('invocation: claude and agy get --add-dir for extra live folders, codex never does', () => {
  const dirs = ['/x/one', '/x/two'];
  const claude = invocation('claude', 'hi', '/tmp/f', { liveReadOnly: true, addDirs: dirs }).args;
  assert.deepEqual(claude.filter((arg, i) => claude[i - 1] === '--add-dir'), dirs);
  assert.ok(claude.includes('--restricted'));
  assert.equal(claude[claude.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash');
  const agy = invocation('agy', 'hi', '/tmp/f', { liveReadOnly: true, addDirs: dirs }).args;
  assert.deepEqual(agy.filter((arg, i) => agy[i - 1] === '--add-dir'), dirs);
  const codex = invocation('codex', 'hi', '/tmp/f', { liveReadOnly: true, addDirs: dirs }).args;
  assert.ok(!codex.includes('--add-dir'));
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  // No live access means no extra directories, whatever was passed.
  assert.ok(!invocation('claude', 'hi', '/tmp/f', { liveReadOnly: false, addDirs: dirs }).args.includes('--add-dir'));
  assert.ok(!invocation('agy', 'hi', '/tmp/f', { liveReadOnly: false, addDirs: dirs }).args.includes('--add-dir'));
});

async function fakeCli(t, name, version) {
  const dir = await mkdtemp(join(tmpdir(), 'mba-fakecli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const argvFile = join(dir, 'argv.txt');
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi
if [ "$1" = "models" ]; then exit 0; fi
pwd > "${argvFile}"
for a in "$@"; do echo "$a" >> "${argvFile}"; done
cat > /dev/null
printf '{"type":"result","subtype":"success","is_error":false,"result":"# Report\\\\n\\\\nlong enough text to count as a markdown document ok"}\\n'
`);
  await chmod(path, 0o755);
  return { path, argvFile };
}

test('runProvider: claude runs in the primary live folder and receives extra live folders via --add-dir (fake CLI)', { skip: process.platform !== 'darwin' }, async t => {
  const [a, b] = await folders(t, { alpha: { 'a.md': '# a' }, beta: { 'b.md': '# b' } });
  const fake = await fakeCli(t, 'claude', '2.1.337');
  const result = await runProvider('claude', {
    prompt: 'p', signal: new AbortController().signal, cliPath: fake.path,
    workspaceRoot: a, liveReadOnly: true, extraWorkspaces: [{ root: b, allowWorkspaceHooks: false }],
  });
  assert.equal(result.state, 'completed', result.message);
  const lines = (await readFile(fake.argvFile, 'utf8')).trim().split('\n');
  assert.equal(await realpath(lines[0]), a);
  assert.equal(lines[lines.indexOf('--add-dir') + 1], b);
  assert.ok(lines.includes('--restricted'));
});

test('runProvider: agy hook trust gate runs per folder (fake CLI)', { skip: process.platform !== 'darwin' }, async t => {
  const [a, b] = await folders(t, { alpha: { 'a.md': '# a' }, beta: { 'b.md': '# b' } });
  await mkdir(join(b, '.agents'));
  await writeFile(join(b, '.agents', 'hooks.json'), JSON.stringify({ pre: { enabled: true } }));
  const home = await mkdtemp(join(tmpdir(), 'mba-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previousHome = process.env.HOME;
  process.env.HOME = home; // keeps discovery away from any real ~/.gemini hooks
  t.after(() => { process.env.HOME = previousHome; });
  const fake = await fakeCli(t, 'agy', '1.5.25');
  const signal = new AbortController().signal;
  const base = { prompt: 'p', signal, cliPath: fake.path, workspaceRoot: a, liveReadOnly: true };

  const blocked = await runProvider('agy', { ...base, extraWorkspaces: [{ root: b, allowWorkspaceHooks: false }] });
  assert.equal(blocked.state, 'failed');
  assert.match(blocked.message, new RegExp(`Linked folder ${b.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} contains \\.agents/hooks\\.json`));

  const trusted = await runProvider('agy', { ...base, extraWorkspaces: [{ root: b, allowWorkspaceHooks: true }] });
  assert.notEqual(trusted.message ?? '', blocked.message, 'trusting that folder lets the gate pass');
  assert.doesNotMatch(trusted.message ?? '', /hooks\.json/);
  const args = (await readFile(fake.argvFile, 'utf8')).trim().split('\n');
  assert.equal(args[args.indexOf('--add-dir') + 1], b);
});

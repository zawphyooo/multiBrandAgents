// The native Windows Job Object launcher. The protocol/build tests run everywhere; the containment gate
// (compile with csc.exe, scratch run, cancel, timeout, crash during launch and run, nested job) runs on Windows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveLaunch } from '../src/platform.js';
import { runProvider } from '../src/providers.js';
import {
  LAUNCHER_CODE, configureLauncher, ensureLauncher, findCsc, launcherVersion, spawnContained, specFrame, statusSplitter,
} from '../src/win-launcher.js';

const windows = process.platform === 'win32';
const fakeProvider = fileURLToPath(new URL('./fixtures/win-fake-provider.mjs', import.meta.url));
const gateMba = fileURLToPath(new URL('./fixtures/win-gate-mba.mjs', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('spec frame: pause, count, then length-prefixed UTF-8 strings', () => {
  const buffer = specFrame('C:\\Program Files\\x.exe', ['-p', 'မြန်မာ "q"'], 7);
  assert.equal(String.fromCharCode(buffer[0]), 'S');
  const payload = buffer.subarray(5);
  assert.equal(buffer.readInt32LE(1), payload.length);
  assert.equal(payload.readUInt32LE(0), 7);
  assert.equal(payload.readInt32LE(4), 3);
  let offset = 8;
  const out = [];
  for (let i = 0; i < 3; i++) {
    const length = payload.readInt32LE(offset); offset += 4;
    out.push(payload.subarray(offset, offset + length).toString('utf8')); offset += length;
  }
  assert.deepEqual(out, ['C:\\Program Files\\x.exe', '-p', 'မြန်မာ "q"']);
});

test('status splitter keeps provider stderr and pulls out the helper status lines, even across chunks', () => {
  let text = '';
  const statuses = [];
  const splitter = statusSplitter(t => { text += t; }, s => statuses.push(s));
  splitter.write('warn: a\n\u001eMBA-LAUNCH {"event":"created","pid":4');
  splitter.write('2}\nmore\u001enot ours\n');
  splitter.write('\u001eMBA-LAUNCH {"event":"exit","code":0,"survivors":0}\ntail');
  splitter.end();
  assert.deepEqual(statuses, [{ event: 'created', pid: 42 }, { event: 'exit', code: 0, survivors: 0 }]);
  assert.equal(text, 'warn: a\nmore\u001enot ours\ntail');
});

test('launcher fails closed off Windows and when csc.exe is missing', async t => {
  assert.equal((await ensureLauncher({ platform: 'darwin' })).code, LAUNCHER_CODE);
  const dir = await mkdtemp(join(tmpdir(), 'mba-launcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(findCsc({ env: { SystemRoot: join(dir, 'no-windows') } }), null);
  const missing = await ensureLauncher({ platform: 'win32', dir: join(dir, 'bin'), env: { SystemRoot: join(dir, 'no-windows') }, source: 'class A {}' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, LAUNCHER_CODE);
  assert.match(missing.reason, /csc\.exe was not found/);
});

test('launcher compiles once per source hash, records it, and rebuilds when the source or exe changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-launcher-'));
  t.after(() => { configureLauncher({}); return rm(dir, { recursive: true, force: true }); });
  const calls = [];
  const exec = async (compiler, args) => {
    calls.push({ compiler, args });
    const out = args.find(arg => arg.startsWith('/out:')).slice(5);
    await writeFile(out, `exe for ${calls.length}`);
    return { stdout: '' };
  };
  const bin = join(dir, 'bin');
  configureLauncher({ dir: bin });
  const first = await ensureLauncher({ platform: 'win32', csc: 'C:\\csc.exe', exec, source: 'class A {}' });
  assert.equal(first.ok, true, first.reason);
  assert.match(first.exe, /mba-win-job-[0-9a-f]{16}\.exe$/);
  assert.deepEqual(calls[0].args.slice(0, 4), ['/nologo', '/target:exe', '/platform:x64', '/optimize+']);
  const manifest = JSON.parse(await readFile(join(bin, 'mba-win-job.json'), 'utf8'));
  assert.equal(manifest.sourceSha256, first.sourceSha256);
  assert.equal(manifest.exeSha256, first.exeSha256);
  // Same source: cached, no recompile (also across a fresh configure, from the manifest).
  await ensureLauncher({ platform: 'win32', csc: 'C:\\csc.exe', exec, source: 'class A {}' });
  configureLauncher({ dir: bin });
  await ensureLauncher({ platform: 'win32', csc: 'C:\\csc.exe', exec, source: 'class A {}' });
  assert.equal(calls.length, 1);
  // A tampered exe is rebuilt.
  await writeFile(first.exe, 'tampered');
  configureLauncher({ dir: bin });
  const rebuilt = await ensureLauncher({ platform: 'win32', csc: 'C:\\csc.exe', exec, source: 'class A {}' });
  assert.equal(calls.length, 2);
  assert.equal(rebuilt.exe, first.exe);
  // A changed source compiles a new exe.
  const changed = await ensureLauncher({ platform: 'win32', csc: 'C:\\csc.exe', exec, source: 'class B {}' });
  assert.notEqual(changed.exe, first.exe);
  assert.equal(calls.length, 3);
  // A compiler error fails closed with the reason.
  const broken = await ensureLauncher({ platform: 'win32', dir: join(dir, 'other'), csc: 'C:\\csc.exe', source: 'class C {}', exec: async () => { const e = new Error('x'); e.stdout = 'error CS1002: ; expected'; throw e; } });
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /CS1002/);
});

test('runProvider on Windows fails closed when the launcher cannot be built', { skip: !windows }, async () => {
  const result = await runProvider('claude', {
    prompt: 'p', signal: new AbortController().signal,
    discoverImpl: async () => ({ status: 'ready', binary: process.execPath, launch: { ok: true, command: process.execPath, args: [] } }),
    containment: { ensure: async () => ({ ok: false, code: LAUNCHER_CODE, reason: 'csc.exe was not found (test)' }) },
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, LAUNCHER_CODE);
  assert.match(result.message, /csc\.exe/);
});

// ---------------------------------------------------------------------------------------------------------------
// Windows containment gate.

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
const readPids = file => {
  try {
    return Object.fromEntries(readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => line.split(' ')).map(([role, pid]) => [role, Number(pid)]));
  } catch { return {}; }
};
async function waitFor(check, ms = 15_000, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(step);
  }
  return null;
}
const allGone = async pids => waitFor(() => Object.values(pids).every(pid => !alive(pid)), 5_000);

async function gateFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mba gate '));
  const bin = join(dir, 'bin');
  configureLauncher({ dir: bin });
  const launcher = await ensureLauncher();
  assert.equal(launcher.ok, true, launcher.reason);
  // A standard npm cmd-shim pointing at the fake provider, exercising resolveLaunch's `node <entrypoint>` path.
  const npm = join(dir, 'npm');
  const pkg = join(npm, 'node_modules', 'fake-claude');
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'cli.mjs'), await readFile(fakeProvider));
  const shim = join(npm, 'claude.cmd');
  await writeFile(shim, [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-claude\\cli.mjs" %*', '',
  ].join('\r\n'));
  const launch = resolveLaunch(shim);
  assert.equal(launch.ok, true, launch.reason);
  let n = 0;
  const pidFile = () => join(dir, `pids-${++n}.txt`);
  t.after(() => { configureLauncher({}); return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const run = (options, file) => runProvider('claude', {
    prompt: 'gate prompt', requireMarkdownHeading: true, ...options,
    extraEnv: { MBA_FAKE_MODE: options.mode ?? 'ok', MBA_FAKE_PIDS: file },
    discoverImpl: async () => ({ status: 'ready', binary: shim, launch }),
  });
  return { dir, bin, launcher, shim, launch, pidFile, run };
}

test('Windows containment gate: launcher version, scratch run, survivors, cancel and timeout', { skip: !windows, timeout: 120_000 }, async t => {
  const fx = await gateFixture(t);

  // Version / discovery of the helper itself; inJob shows whether this test already runs under an outer job.
  const version = await launcherVersion(fx.launcher);
  assert.equal(version.launcher, 'mba-win-job');
  t.diagnostic(`launcher ${version.version}, outer job: ${version.inJob}, csc: ${fx.launcher.csc}`);

  // Scratch run: provider → child → grandchild, all inside the job; success with no leftovers.
  const okPids = fx.pidFile();
  let started;
  const ok = await fx.run({ signal: new AbortController().signal, onStart: info => { started = info; } }, okPids);
  assert.equal(ok.state, 'completed', ok.message);
  assert.match(ok.text, /^# Fake plan/);
  assert.match(started.identity, /^win-job \d+ /);
  const pids = readPids(okPids);
  assert.deepEqual(Object.keys(pids).sort(), ['child', 'grandchild', 'provider']);
  assert.ok(await allGone(pids), 'no process left after a scratch run');

  // A grandchild that outlives the provider is ended by the job and reported.
  const survivorPids = fx.pidFile();
  const survivor = await fx.run({ signal: new AbortController().signal, mode: 'survivor' }, survivorPids);
  assert.equal(survivor.state, 'interrupted', survivor.message);
  assert.ok(await allGone(readPids(survivorPids)), 'survivor terminated with the job');

  // Cancellation: the whole tree goes.
  const cancelPids = fx.pidFile();
  const controller = new AbortController();
  const cancelled = fx.run({ signal: controller.signal, mode: 'hang' }, cancelPids);
  assert.ok(await waitFor(() => Object.keys(readPids(cancelPids)).length === 3), 'hang tree started');
  controller.abort();
  const cancelResult = await cancelled;
  assert.equal(cancelResult.state, 'cancelled');
  assert.ok(await allGone(readPids(cancelPids)), 'no process left after cancel');

  // Timeout (3 s): failed with the timeout reason, nothing left.
  const timeoutPids = fx.pidFile();
  const timedOut = await fx.run({ signal: new AbortController().signal, mode: 'hang', timeoutMinutes: 0.05 }, timeoutPids);
  assert.equal(timedOut.state, 'failed');
  assert.match(timedOut.message, /timed out/);
  assert.equal(Object.keys(readPids(timeoutPids)).length, 3);
  assert.ok(await allGone(readPids(timeoutPids)), 'no process left after timeout');
});

function startMba(args) {
  const child = spawn(process.execPath, [gateMba, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  return { child, output: () => out, lines: () => out.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line)) };
}

test('Windows containment gate: crash during launch (MBA or the helper killed before resume)', { skip: !windows, timeout: 120_000 }, async t => {
  const fx = await gateFixture(t);
  for (const victim of ['mba', 'helper']) {
    const pidFile = fx.pidFile();
    const mba = startMba(['launch', fx.bin, fakeProvider, pidFile]);
    const created = await waitFor(() => mba.lines().find(line => line.created)?.created);
    assert.ok(created, `created status (${mba.output()})`);
    assert.ok(alive(created.pid), 'suspended provider exists');
    assert.equal(existsSync(pidFile), false, 'provider has not run a single instruction of its own yet');
    process.kill(victim === 'mba' ? mba.child.pid : created.helperPid, 'SIGKILL');
    assert.ok(await allGone({ provider: created.pid, helper: created.helperPid }), `suspended provider exits when ${victim} dies`);
    assert.equal(existsSync(pidFile), false);
    if (victim === 'helper') mba.child.kill('SIGKILL');
  }
});

test('Windows containment gate: crash during a run kills provider, child and grandchild; an unrelated process survives', { skip: !windows, timeout: 120_000 }, async t => {
  const fx = await gateFixture(t);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { unrelated.kill('SIGKILL'); } catch {} });
  // 'mba': the MBA process dies (its pipe to the helper closes). 'helper': only the helper dies while MBA lives on,
  // so nothing but the helper's own kill-on-close job can end the (detached) grandchild.
  for (const victim of ['mba', 'helper']) {
    const pidFile = fx.pidFile();
    const mba = startMba(['run', fx.bin, fx.shim, pidFile]);
    const pids = await waitFor(() => { const p = readPids(pidFile); return Object.keys(p).length === 3 ? p : null; });
    assert.ok(pids, `tree started (${mba.output()})`);
    assert.ok(Object.values(pids).every(alive));
    const helperPid = mba.lines().find(line => line.helperPid)?.helperPid;
    assert.ok(helperPid > 0);
    process.kill(victim === 'mba' ? mba.child.pid : helperPid, 'SIGKILL');
    assert.ok(await allGone(pids), `provider, child and grandchild exit after the ${victim} is killed`);
    if (victim === 'helper') mba.child.kill('SIGKILL');
  }
  await sleep(500);
  assert.ok(alive(unrelated.pid), 'an unrelated process survives');
});

test('Windows containment gate: a contained launch works inside another job (nested jobs)', { skip: !windows, timeout: 120_000 }, async t => {
  const fx = await gateFixture(t);
  const pidFile = fx.pidFile();
  // Outer: this test's own contained launch of the stand-in MBA; inner: that MBA's contained launch of the provider.
  const outer = spawnContained(fx.launcher, process.execPath, [gateMba, 'nested', fx.bin, fakeProvider, pidFile], { env: process.env });
  let out = '';
  outer.stdout.on('data', chunk => { out += chunk; });
  outer.stdin.end();
  const code = await new Promise(resolve => outer.on('close', resolve));
  assert.equal(code, 0, out);
  const inner = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(inner.code, 0);
  assert.match(inner.out, /Fake plan/);
  assert.ok(inner.launch.created.pid > 0);
  assert.equal(inner.launch.exit.survivors, 0);
  assert.ok(await allGone(readPids(pidFile)));
});

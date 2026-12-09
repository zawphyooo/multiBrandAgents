// Native Windows job launcher: runs provider CLIs inside a kill-on-close Job Object (process lifetime, not isolation).
// native/win-job-launcher.cs is compiled once with the .NET Framework 4 csc.exe that ships with Windows into MBA's
// data folder, keyed by the source SHA-256 (a changed source compiles a new exe). Fails closed with a reason when
// csc.exe is missing or the compile fails. spawnContained() returns a ChildProcess-like object whose provider runs
// in a kill-on-close Job Object owned by the helper; MBA holds the helper's stdin open for the whole run, so if MBA
// dies the pipe closes and the whole provider tree dies with it.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { envGet } from './platform.js';

const execFileAsync = promisify(execFile);
const w = path.win32;
export const LAUNCHER_CODE = 'launcher-unavailable';
export const launcherSourcePath = fileURLToPath(new URL('../native/win-job-launcher.cs', import.meta.url));

const defaultIsFile = file => {
  try { return statSync(file).isFile(); } catch { return false; }
};

/** The .NET Framework 4 x64 C# compiler that ships with Windows, or null. */
export function findCsc({ env = process.env, isFile = defaultIsFile } = {}) {
  const root = envGet(env, 'SystemRoot', 'win32') || envGet(env, 'windir', 'win32') || 'C:\\Windows';
  const candidate = w.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  return isFile(candidate) ? candidate : null;
}

/** Default folder for the compiled helper: %LOCALAPPDATA%\MBA\bin (overridden by startServer to <dataDir>\bin). */
export function defaultLauncherDir(env = process.env) {
  const local = envGet(env, 'LOCALAPPDATA', 'win32');
  return local ? w.join(local, 'MBA', 'bin') : null;
}

let configuredDir;
let pending = null;
export function configureLauncher({ dir } = {}) {
  configuredDir = dir;
  pending = null;
}

const sha256 = data => createHash('sha256').update(data).digest('hex');
const unavailable = reason => ({ ok: false, code: LAUNCHER_CODE, reason });

/**
 * Compile (once) and verify the helper. { ok: true, exe, sourceSha256, csc } or { ok: false, code, reason }.
 * The manifest records the source and exe hashes; the exe is re-hashed on every call and rebuilt if it changed.
 */
export async function ensureLauncher({ dir = configuredDir, env = process.env, platform = process.platform, csc, exec = execFileAsync, source } = {}) {
  if (platform !== 'win32') return unavailable('The job launcher is Windows-only.');
  const target = dir ?? defaultLauncherDir(env);
  if (!target) return unavailable('No folder for the job launcher (LOCALAPPDATA is not set).');
  // Keyed by folder and source hash, so an edited launcher source is compiled again without a restart.
  let text;
  try { text = source ?? readFileSync(launcherSourcePath); } catch { return unavailable('native/win-job-launcher.cs is missing from the MBA install.'); }
  const key = `${target}\n${sha256(text)}`;
  if (!pending || pending.key !== key) {
    pending = { key, promise: build({ dir: target, env, csc, exec, source: text }) };
  }
  const result = await pending.promise;
  if (!result.ok) pending = null; // Retry next time (e.g. after the user restores csc.exe).
  else {
    // Tamper check: the exe must still match the hash recorded at build time.
    try {
      if (sha256(readFileSync(result.exe)) !== result.exeSha256) {
        pending = null;
        return ensureLauncher({ dir, env, platform, csc, exec, source });
      }
    } catch {
      pending = null;
      return unavailable('The compiled job launcher disappeared; it will be rebuilt on the next run.');
    }
  }
  return result;
}

async function build({ dir, env, csc, exec, source }) {
  let text;
  try { text = source ?? await readFile(launcherSourcePath); } catch { return unavailable('native/win-job-launcher.cs is missing from the MBA install.'); }
  const sourceSha256 = sha256(text);
  // Host path joins: this only runs for real on Windows (where path === path.win32); macOS tests inject exec.
  const exe = path.join(dir, `mba-win-job-${sourceSha256.slice(0, 16)}.exe`);
  const manifestPath = path.join(dir, 'mba-win-job.json');
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest.sourceSha256 === sourceSha256 && manifest.exe === exe && sha256(await readFile(exe)) === manifest.exeSha256) {
      return { ok: true, exe, sourceSha256, exeSha256: manifest.exeSha256, csc: manifest.csc };
    }
  } catch { /* first use or changed source: compile */ }
  const compiler = csc ?? findCsc({ env });
  if (!compiler) {
    return unavailable('Agent CLIs on Windows run inside a Job Object launcher that MBA compiles with the .NET Framework 4 C# compiler, but '
      + 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe was not found. Enable ".NET Framework 4.8 Advanced Services" in Windows Features, or use an API provider.');
  }
  try {
    await mkdir(dir, { recursive: true });
    const sourceCopy = path.join(dir, `mba-win-job-${sourceSha256.slice(0, 16)}.cs`);
    await writeFile(sourceCopy, text);
    const temp = path.join(dir, `mba-win-job-${randomUUID()}.tmp.exe`);
    await exec(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', `/out:${temp}`, sourceCopy],
      { cwd: dir, shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024 });
    await rm(exe, { force: true });
    await rename(temp, exe);
    await rm(sourceCopy, { force: true });
    const exeSha256 = sha256(await readFile(exe));
    await writeFile(manifestPath, JSON.stringify({ sourceSha256, exe, exeSha256, csc: compiler, compiledAt: new Date().toISOString() }, null, 2));
    return { ok: true, exe, sourceSha256, exeSha256, csc: compiler };
  } catch (error) {
    const detail = String(error.stdout || error.message || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return unavailable(`Compiling the Windows job launcher with csc.exe failed${detail ? ` (${detail})` : ''}.`);
  }
}

/** Launcher --version: { launcher, version, inJob } (inJob: the helper itself runs under an outer job). */
export async function launcherVersion(launcher, { exec = execFileAsync } = {}) {
  const { stdout } = await exec(launcher.exe, ['--version'], { shell: false, windowsHide: true, timeout: 10_000 });
  return JSON.parse(stdout);
}

function frame(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head[0] = type.charCodeAt(0);
  head.writeInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/** The spec frame: pause (test hook), argument count, then each UTF-8 string with its byte length. */
export function specFrame(command, args, pauseBeforeResumeMs = 0) {
  const parts = [command, ...args].map(item => Buffer.from(String(item), 'utf8'));
  const head = Buffer.alloc(8);
  head.writeUInt32LE(pauseBeforeResumeMs >>> 0, 0);
  head.writeInt32LE(parts.length, 4);
  const body = parts.flatMap(part => {
    const length = Buffer.alloc(4);
    length.writeInt32LE(part.length, 0);
    return [length, part];
  });
  return frame('S', Buffer.concat([head, ...body]));
}

/**
 * Splits the helper's stderr into provider stderr and the helper's own status lines ("\x1eMBA-LAUNCH {json}\n").
 * Returns { write(text), end() }.
 */
export function statusSplitter(onText, onStatus) {
  let buf = '';
  const drain = final => {
    for (;;) {
      const start = buf.indexOf('\u001e');
      if (start === -1) { if (buf) onText(buf); buf = ''; return; }
      if (start > 0) onText(buf.slice(0, start));
      buf = buf.slice(start);
      const end = buf.indexOf('\n');
      if (end === -1) {
        if (final || buf.length > 4096) { onText(buf); buf = ''; }
        return;
      }
      const line = buf.slice(1, end);
      buf = buf.slice(end + 1);
      if (line.startsWith('MBA-LAUNCH ')) {
        try { onStatus(JSON.parse(line.slice(11))); continue; } catch { /* not ours */ }
      }
      onText('\u001e' + line + '\n');
    }
  };
  return { write(text) { buf += text; drain(false); }, end() { drain(true); } };
}

/**
 * Start `command args` inside a kill-on-close Job Object through the compiled helper. The returned object behaves
 * like a ChildProcess for runProvider (pid, stdin, stdout, stderr, exitCode, 'error', 'close') and adds:
 *   terminate()  end the whole job (cancel / timeout)
 *   alive()      the helper (and so the job) still exists
 *   launch       { created: { pid, helperPid }, exit: { code, survivors }, error } from the helper's status lines
 */
export function spawnContained(launcher, command, args, { cwd, env, pauseBeforeResumeMs = 0 } = {}) {
  const helper = spawn(launcher.exe, [], { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const child = new EventEmitter();
  child.pid = helper.pid;
  child.stdout = helper.stdout;
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.launch = {};
  let controlOpen = true;
  const send = buffer => {
    if (!controlOpen) return;
    try { helper.stdin.write(buffer); } catch { /* helper gone */ }
  };
  helper.stdin.on('error', () => { controlOpen = false; });
  child.stdin = new Writable({
    write(chunk, encoding, callback) { send(frame('D', Buffer.from(chunk))); callback(); },
    final(callback) { send(frame('E')); callback(); },
  });
  child.terminate = () => send(frame('K'));
  child.alive = () => helper.exitCode === null && helper.signalCode === null;

  const decoder = new StringDecoder('utf8');
  const splitter = statusSplitter(text => child.stderr.write(text), status => {
    if (status.event === 'created' && !child.launch.created) child.launch.created = { pid: status.pid, helperPid: status.helperPid };
    else if (status.event === 'exit') child.launch.exit = { code: status.code, survivors: status.survivors };
    else if (status.event === 'error' && !child.launch.created) child.launch.error = { stage: status.stage, win32: status.win32, message: status.message };
    child.emit('launch-status', status);
  });
  helper.stderr.on('data', chunk => splitter.write(decoder.write(chunk)));
  helper.stderr.on('end', () => { splitter.write(decoder.end()); splitter.end(); child.stderr.end(); });

  helper.once('error', error => child.emit('error', error));
  helper.once('close', (code, signal) => {
    child.exitCode = code;
    child.signalCode = signal;
    controlOpen = false;
    try { helper.stdin.end(); } catch { /* already closed */ }
    if (child.launch.error) {
      const error = new Error(`Windows job launcher: ${child.launch.error.message}`);
      error.launchReason = error.message;
      child.emit('error', error);
    }
    child.emit('close', code, signal);
  });
  send(specFrame(command, args, pauseBeforeResumeMs));
  return child;
}

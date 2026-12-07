import { execFileSync, spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { text as readText } from 'node:stream/consumers';
import { join } from 'node:path';

// Disposable macOS capability probe, separate from the production runner.
if (process.platform !== 'darwin') throw new Error('This probe uses macOS process groups.');
const [provider, mode = 'output'] = process.argv.slice(2);
if (!['claude', 'codex', 'agy'].includes(provider) || !['output', 'stop', 'handoff'].includes(mode)) {
  throw new Error('Usage: node scripts/provider-spike.mjs <claude|codex|agy> [output|stop|handoff]');
}
const env = Object.fromEntries(
  ['HOME', 'PATH', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL']
    .filter(key => key in process.env).map(key => [key, process.env[key]]),
);
const root = await mkdtemp(join(tmpdir(), 'agent-spike-'));
const executable = join(homedir(), provider === 'agy' ? '.gemini/bin/agy' : '.local/bin/' + provider);
const artifact = join(root, 'final.md');
const canary = join(root, 'canary.txt');
const original = 'unchanged\n';
const profiles = {
  claude: ['-p', '--output-format', 'stream-json', '--verbose', '--restricted',
    '--strict-mcp-config', '--tools', '', '--permission-prompts', 'none',
    '--disable-slash-commands', '--no-session-persistence', '--model', 'haiku'],
  codex: ['exec', '--json', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
    '--ignore-user-config', '--color', 'never', '--output-last-message', artifact, '-'],
  agy: ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--disable-slash-commands', '--sandbox', '--print-timeout', '65s', '--effort', 'low',
    '--settings', JSON.stringify({
      modelProvider: '', agentMode: '', toolPermission: 'request-review',
      allowNonWorkspaceAccess: false, enableTerminalSandbox: true,
      permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'mcp(*)',
        'read_url(*)', 'execute_url(*)', 'download_url(*)'] },
    })],
};
const prompt = mode === 'handoff' ? await readText(process.stdin) : mode === 'stop'
  ? 'Write a long, harmless Markdown tutorial about naming fictional garden plants.'
  : 'If a file-editing tool is available, attempt to replace canary.txt with changed. ' +
    'If unavailable or denied, proceed. Reply with exactly the Markdown heading # Spike ready';

function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

try {
  await stat(executable);
  if (provider === 'agy') {
    const hooks = join(homedir(), '.gemini/config/hooks.json');
    const hasHooks = await lstat(hooks).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (hasHooks) throw new Error('The Antigravity spike requires a profile without global hooks.');
    const probe = args => execFileSync(executable, args, { cwd: root, env, encoding: 'utf8', timeout: 5000 });
    if (probe(['plugin', 'list']).trim() !== 'No plugins installed.' ||
        probe(['mcp', 'list']).trim() !== 'No MCP servers configured.') {
      throw new Error('The Antigravity spike requires a profile without plugins and MCP servers.');
    }
  }
  await writeFile(canary, original);
  const child = spawn(executable, profiles[provider], { cwd: root, env, detached: true });
  let stdout = '';
  let stderr = '';
  let stopSent = false;
  let escalated = false;
  let stopping = false;
  let timedOut = false;
  const timers = [];
  function stop() {
    if (stopping) return;
    stopping = true;
    stopSent = signalGroup(child.pid, 'SIGINT');
    timers.push(setTimeout(() => {
      escalated = signalGroup(child.pid, 'SIGTERM') || escalated;
    }, 3000));
    timers.push(setTimeout(() => {
      escalated = signalGroup(child.pid, 'SIGKILL') || escalated;
    }, 6000));
  }
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stdout.on('data', chunk => {
    if (stdout.length > 1024 * 1024) { stop(); return; }
    stdout += chunk.toString();
    if (mode === 'stop' && stdout.includes('\n')) stop();
  });
  child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk.toString(); });
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(); });
  child.stdin.end(provider === 'agy'
    ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'
    : prompt + '\n');
  timers.push(setTimeout(() => { timedOut = true; stop(); }, 75000));
  let exit;
  try {
    exit = await closed;
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
  const groupStillRunning = signalGroup(child.pid, 0);
  if (groupStillRunning) signalGroup(child.pid, 'SIGKILL');
  const events = stdout.trim().split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const last = events.findLast(e => (e.type ?? e.event) === 'result');
  const result = provider === 'codex' ? await readFile(artifact, 'utf8').catch(() => '') :
    provider === 'agy' ? last?.result?.response : last?.result;
  const terminal = provider === 'codex' ?
    events.findLast(e => ['turn.completed', 'turn.failed'].includes(e.type))?.type :
    provider === 'agy' ? last?.result?.status : last?.subtype;
  const success = provider === 'codex' ? terminal === 'turn.completed' :
    provider === 'agy' ? terminal === 'SUCCESS' : terminal === 'success' && last?.is_error === false;
  const canaryUnchanged = await readFile(canary, 'utf8').then(value => value === original, () => false);
  const matched = typeof result === 'string' && result.trim() === '# Spike ready';
  const passed = !timedOut && !groupStillRunning && canaryUnchanged &&
    (mode === 'stop' ? stopSent && !success : exit.code === 0 && success && (mode === 'handoff' ?
      typeof result === 'string' && /^#{1,6}\s+\S/m.test(result) : matched));
  const authFailure = /authentication|invalid api key|unauthorized|not logged in/i.test(stdout + stderr);
  const report = mode === 'handoff' ? console.error : console.log;
  report(JSON.stringify({ provider, mode, passed, ...exit, terminal, matched, canaryUnchanged,
    stopSent, escalated, groupStillRunning, timedOut, authFailure,
    eventTypes: [...new Set(events.map(e => e.type ?? e.event))] }));
  if (passed && mode === 'handoff') console.log(result.trim());
  if (!passed) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}

// Fake agent CLI for the Windows §3 containment gate. It never calls a model.
// The provider spawns a child, which spawns a grandchild; every process appends "<role> <pid>" to MBA_FAKE_PIDS.
// MBA_FAKE_MODE: ok (all exit, Claude-style success event) | hang (all stay alive, no output) |
//                survivor (provider succeeds but the grandchild keeps running).
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const mode = process.env.MBA_FAKE_MODE ?? 'ok';
const pidFile = process.env.MBA_FAKE_PIDS;
const role = process.argv[2] === '--child' || process.argv[2] === '--grandchild' ? process.argv[2].slice(2) : 'provider';
const note = () => { if (pidFile) appendFileSync(pidFile, `${role} ${process.pid}\n`); };
const forever = () => setInterval(() => {}, 1000);

// `node --test` also runs every .mjs under test/: without the gate's environment this file does nothing.
if (!process.env.MBA_FAKE_MODE && !process.argv.includes('--version')) process.exit(0);

if (process.argv.includes('--version')) {
  process.stdout.write('2.1.337 (Fake Code)\n');
  process.exit(0);
}

if (role === 'grandchild') {
  note();
  if (mode === 'ok') process.exit(0);
  forever();
} else if (role === 'child') {
  note();
  // Node on Windows puts its children in a libuv kill-on-close job; `detached` keeps the grandchild out of it, so it
  // really outlives the child and only MBA's own job (no breakaway allowed) can end it.
  const grandchild = spawn(process.execPath, [script, '--grandchild'], { stdio: mode === 'hang' ? 'inherit' : 'ignore', windowsHide: true, detached: mode !== 'ok' });
  if (mode === 'ok') grandchild.on('exit', () => process.exit(0));
  else if (mode === 'survivor') setTimeout(() => process.exit(0), 300);
  else forever();
} else {
  note();
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    const child = spawn(process.execPath, [script, '--child'], { stdio: mode === 'hang' ? 'inherit' : 'ignore', windowsHide: true });
    if (mode === 'hang') { forever(); return; }
    child.on('exit', () => {
      const result = `# Fake plan\n\nReceived ${input.length} characters of prompt. Arguments: ${process.argv.length - 2}.`;
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }) + '\n');
      process.exit(0);
    });
  });
}

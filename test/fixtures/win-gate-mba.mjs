// Stand-in "MBA" process for the Windows §3 crash tests: the test kills this process abruptly and checks that the
// provider tree inside the job dies with it. Usage:
//   node win-gate-mba.mjs launch <launcherDir> <fakeProvider> <pidFile>   (stops before resume; prints created pid)
//   node win-gate-mba.mjs run <launcherDir> <npmShim> <pidFile>           (runProvider, provider tree hangs)
//   node win-gate-mba.mjs nested <launcherDir> <fakeProvider> <pidFile>   (a contained launch inside this process)
import { configureLauncher, ensureLauncher, spawnContained } from '../../src/win-launcher.js';
import { resolveLaunch } from '../../src/platform.js';
import { runProvider } from '../../src/providers.js';

const [mode, launcherDir, target, pidFile] = process.argv.slice(2);
// `node --test` also runs every .mjs under test/: with no arguments (or off Windows) this file does nothing.
if (!mode || process.platform !== 'win32') process.exit(0);
configureLauncher({ dir: launcherDir });
const launcher = await ensureLauncher();
if (!launcher.ok) { console.log(JSON.stringify({ error: launcher.reason })); process.exit(2); }

if (mode === 'launch') {
  const child = spawnContained(launcher, process.execPath, [target], {
    env: { ...process.env, MBA_FAKE_MODE: 'hang', MBA_FAKE_PIDS: pidFile }, pauseBeforeResumeMs: 120_000,
  });
  child.on('launch-status', status => { if (status.event === 'created') console.log(JSON.stringify({ created: status })); });
  setInterval(() => {}, 1000);
} else if (mode === 'run') {
  const controller = new AbortController();
  const launch = resolveLaunch(target);
  console.log(JSON.stringify({ started: true }));
  await runProvider('claude', {
    prompt: 'gate', signal: controller.signal, timeoutMinutes: 5, requireMarkdownHeading: false,
    onStart: info => console.log(JSON.stringify({ helperPid: info.pid })),
    extraEnv: { MBA_FAKE_MODE: 'hang', MBA_FAKE_PIDS: pidFile },
    discoverImpl: async () => ({ status: 'ready', binary: target, launch }),
  });
} else if (mode === 'nested') {
  const child = spawnContained(launcher, process.execPath, [target], { env: { ...process.env, MBA_FAKE_MODE: 'ok', MBA_FAKE_PIDS: pidFile } });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stdin.end('nested prompt');
  child.on('close', code => {
    console.log(JSON.stringify({ code, out: out.trim(), launch: child.launch }));
    process.exit(0);
  });
}

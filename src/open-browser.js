// Opens the single-use sign-in link in the default browser when the launchers ask for it (MBA_OPEN_BROWSER=1, set by
// start.sh / start.cmd unless MBA_NO_BROWSER=1). `npm start` never opens a browser. The link is passed straight to
// the OS opener and is never written to a file.
import { spawn } from 'node:child_process';

// Only the exact shape the server prints, so nothing a shell would interpret can reach `cmd /c start`.
const launchUrlPattern = /^http:\/\/127\.0\.0\.1:\d{1,5}\/#ticket=[A-Za-z0-9_-]{1,128}$/;

/** { command, args, verbatim } for the platform, or null when the URL is not a launch URL or there is no opener. */
export function browserCommand(url, platform = process.platform) {
  if (typeof url !== 'string' || !launchUrlPattern.test(url)) return null;
  if (platform === 'darwin') return { command: 'open', args: [url], verbatim: false };
  if (platform === 'win32') return { command: 'cmd.exe', args: ['/d', '/s', '/c', `start "" "${url}"`], verbatim: true };
  if (platform === 'linux') return { command: 'xdg-open', args: [url], verbatim: false };
  return null;
}

/** True when the launchers asked for a browser and the user did not opt out. */
export function wantsBrowser(env = process.env) {
  return env.MBA_OPEN_BROWSER === '1' && env.MBA_NO_BROWSER !== '1';
}

/** Best effort: a missing opener or a headless machine only prints a hint. */
export function openBrowser(url, { platform = process.platform, run = spawn, log = console.log } = {}) {
  const spec = browserCommand(url, platform);
  if (!spec) {
    log('  (Could not open a browser automatically: open the sign-in link above.)');
    return false;
  }
  try {
    const child = run(spec.command, spec.args, { stdio: 'ignore', detached: platform !== 'win32', shell: false, windowsHide: true, windowsVerbatimArguments: spec.verbatim });
    child.on?.('error', () => log('  (Could not open a browser automatically: open the sign-in link above.)'));
    child.unref?.();
    return true;
  } catch {
    log('  (Could not open a browser automatically: open the sign-in link above.)');
    return false;
  }
}

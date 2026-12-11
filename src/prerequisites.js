// Prerequisites panel data (GET /api/prerequisites): per provider installed? / signed in? / what to do, platform
// prerequisites (Node, git, csc.exe on Windows) and the capability matrix denials. Only non-paid local checks run:
// `--version`, `claude auth status`, `codex login status`. CLIs that are off on this platform are never spawned.
// MBA cannot complete a web sign-in for a subscription CLI; the UI says so and points to the CLI's own login.
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { builtinEnvDefaults, envKeyStatus, presetEnvDefaults } from './env-keys.js';
import { capabilityMatrix, checkCapability, findGitExecutable, resolveLaunch } from './platform.js';
import { baseEnv, compareSemver, probeBuiltin } from './providers.js';
import { findCsc } from './win-launcher.js';

const execAsync = promisify(execFile);
const quiet = { timeout: 8000, maxBuffer: 256 * 1024, windowsHide: true, shell: false, cwd: tmpdir() };

export const minimums = { node: '24.0.0', git: '2.40.0' };

/** { [variableName]: boolean } for every env-sourced key in settings plus the preset suggestions. Never values. */
export function envKeyStatuses(settings, options) {
  const names = new Set(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']);
  for (const config of Object.values(settings.providers ?? {})) if (config.apiKeyEnv) names.add(config.apiKeyEnv);
  for (const api of settings.apiProviders ?? []) if (api.apiKeyEnv) names.add(api.apiKeyEnv);
  return Object.fromEntries([...names].map(name => [name, envKeyStatus(name, options).set]));
}

const installHelp = {
  claude: platform => ({
    command: platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash',
    shell: platform === 'win32' ? 'PowerShell' : 'Terminal',
    alternative: 'npm install -g @anthropic-ai/claude-code',
    url: 'https://docs.claude.com/en/docs/claude-code/setup',
  }),
  codex: () => ({ command: 'npm install -g @openai/codex', shell: 'Terminal', url: 'https://github.com/openai/codex' }),
  // The Antigravity IDE alone does not install the agy CLI. Official CLI installer (antigravity.google/docs/cli/install);
  // on Windows it puts agy.exe in %LOCALAPPDATA%\\agy\\bin, where discovery looks.
  agy: platform => (platform === 'win32'
    ? { command: 'irm https://antigravity.google/cli/install.ps1 | iex', shell: 'PowerShell', url: 'https://antigravity.google/docs/cli/install', note: 'prereq.note.agyPath' }
    : { command: null, url: 'https://antigravity.google/docs/cli/install' }),
};
const signInHelp = {
  claude: () => ({ command: 'claude auth login', alternative: 'claude', kind: 'cli' }),
  codex: () => ({ command: 'codex login', kind: 'cli' }),
  // Windows: the CLI keeps its own sign-in (the app's does not carry over); start it once without arguments.
  agy: platform => (platform === 'win32'
    ? { command: '& "$env:LOCALAPPDATA\\agy\\bin\\agy.exe"', kind: 'cli', note: 'prereq.note.agySignIn' }
    : { command: null, kind: 'app' }),
};

/** Best-effort, non-paid sign-in check: true / false / 'unknown', plus the method when the CLI reports one. */
export async function signInState(provider, binary, { platform = process.platform, exec = execAsync } = {}) {
  if (!binary) return { signedIn: 'unknown' };
  const launch = resolveLaunch(binary, { platform });
  if (!launch.ok) return { signedIn: 'unknown' };
  try {
    if (provider === 'claude') {
      // MBA's own allowlisted env: a key in the user's shell environment does not count for MBA's runs.
      const { stdout } = await exec(launch.command, [...launch.args, 'auth', 'status', '--json'], { ...quiet, env: baseEnv });
      const parsed = JSON.parse(stdout);
      if (typeof parsed.loggedIn !== 'boolean') return { signedIn: 'unknown' };
      return { signedIn: parsed.loggedIn, method: typeof parsed.authMethod === 'string' ? parsed.authMethod.slice(0, 40) : undefined };
    }
    if (provider === 'agy') {
      // `agy usage` (quota table, no model call) only succeeds for a signed-in account.
      const { stdout, stderr } = await exec(launch.command, [...launch.args, 'usage'], { ...quiet, env: baseEnv });
      const text = `${stdout} ${stderr}`;
      if (/not (?:signed|logged) in|sign in|log in|login required|unauthenticated/i.test(text)) return { signedIn: false };
      if (/limit remaining/i.test(text)) return { signedIn: true };
      return { signedIn: 'unknown' };
    }
    if (provider === 'codex') {
      const { stdout, stderr } = await exec(launch.command, [...launch.args, 'login', 'status'], { ...quiet, env: baseEnv });
      const text = `${stdout} ${stderr}`;
      if (/not logged in/i.test(text)) return { signedIn: false };
      if (/logged in/i.test(text)) return { signedIn: true };
      return { signedIn: 'unknown' };
    }
  } catch (error) {
    const text = `${error.stdout ?? ''} ${error.stderr ?? ''}`;
    if (/not logged in|not signed in|login required|unauthenticated|"loggedIn":\s*false/i.test(text)) return { signedIn: false };
  }
  return { signedIn: 'unknown' };
}

async function versionOf(command, args, exec) {
  try {
    const { stdout } = await exec(command, args, quiet);
    return stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  } catch {
    return null;
  }
}

export async function buildPrerequisites({
  settings, platform = process.platform, env = process.env, providerRows = [], exec = execAsync,
  probe = probeBuiltin, signIn = signInState, nodeVersion = process.versions.node, gitPath, csc,
} = {}) {
  const matrix = capabilityMatrix({ platform });
  const git = gitPath === undefined ? findGitExecutable({ platform, env }) : gitPath;
  const gitVersion = git ? await versionOf(git, ['--version'], exec) : null;
  const system = [
    { id: 'node', ok: compareSemver(nodeVersion, minimums.node) >= 0, version: nodeVersion, min: minimums.node, url: 'https://nodejs.org/en/download' },
    {
      id: 'git', ok: Boolean(gitVersion) && compareSemver(gitVersion, minimums.git) >= 0, path: git ?? null, version: gitVersion, min: minimums.git,
      command: platform === 'darwin' ? 'xcode-select --install' : null,
      url: platform === 'win32' ? 'https://git-scm.com/download/win' : 'https://git-scm.com/downloads',
    },
  ];
  if (platform === 'win32') {
    const compiler = csc === undefined ? findCsc({ env }) : csc;
    system.push({ id: 'csc', ok: Boolean(compiler), path: compiler ?? null, expected: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe' });
  }

  const providers = [];
  for (const provider of ['claude', 'codex', 'agy']) {
    const config = settings.providers?.[provider] ?? {};
    const capability = checkCapability('cli-planning', { platform, provider });
    const probed = await probe(provider, { cliPath: config.cliPath || undefined, platform, lookupEnv: env }).catch(() => ({ status: 'setup-required' }));
    const path = probed.path ?? null;
    const installed = Boolean(path);
    const row = providerRows.find(item => item.provider === provider);
    let auth;
    if (config.authMode === 'apiKey') {
      auth = config.apiKeySource === 'env'
        ? { method: 'env', envName: config.apiKeyEnv, signedIn: envKeyStatus(config.apiKeyEnv, { env, platform }).set }
        : { method: 'stored', signedIn: Boolean(config.apiKeyRef) };
    } else if (installed && capability.allowed && probed.status === 'ready') {
      auth = { method: 'login', ...(await signIn(provider, probed.path, { platform, exec })) };
    } else {
      auth = { method: 'login', signedIn: 'unknown' };
    }
    providers.push({
      provider,
      enabled: config.enabled !== false,
      installed,
      path,
      version: probed.version ?? null,
      status: probed.status,
      message: probed.message ?? row?.message,
      capability: { allowed: capability.allowed, verified: capability.verified, reason: capability.reason, code: capability.code },
      authMode: config.authMode ?? 'login',
      auth,
      apiKeyAlternative: provider !== 'agy',
      envDefault: builtinEnvDefaults[provider] ?? null,
      install: installHelp[provider](platform),
      signInHelp: signInHelp[provider](platform),
    });
  }

  const apiProviders = (settings.apiProviders ?? []).map(api => ({
    id: api.id,
    name: api.name,
    source: api.apiKeySource ?? 'stored',
    envName: api.apiKeySource === 'env' ? api.apiKeyEnv : null,
    envDefault: presetEnvDefaults[api.preset] ?? null,
    keySet: api.apiKeySource === 'env' ? envKeyStatus(api.apiKeyEnv, { env, platform }).set : Boolean(api.apiKey),
    capability: checkCapability('api-planning', { platform }),
  }));

  return {
    platform: matrix.platform,
    label: matrix.label,
    system,
    providers,
    apiProviders,
    denials: matrix.capabilities.filter(cap => !cap.allowed).map(({ id, code, reason, unlockedBy }) => ({ id, code, reason, unlockedBy })),
  };
}

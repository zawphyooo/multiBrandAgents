// API keys read from the MBA server's own environment (owner request, 2026-12-09). Settings store only the variable
// name; the value is read from process.env at call time (case-insensitive on Windows), handed to that one call, and
// never written to settings, logs, run records, telemetry or the UI (the UI sees "set" / "not set" only).
import { envGet } from './platform.js';

export const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const keySources = ['stored', 'env'];

// Default variable per API preset and per built-in CLI in apiKey mode, so "Environment variable" needs no typing.
export const presetEnvDefaults = {
  anthropic: 'ANTHROPIC_API_KEY',
  'custom-anthropic': 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  'custom-openai': 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  xai: 'XAI_API_KEY',
};
export const builtinEnvDefaults = { claude: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY' };

/** Validated variable name (or the default when blank). Throws a user-facing message on a bad name. */
export function normalizeEnvName(value, fallback, label = 'apiKeyEnv') {
  const name = typeof value === 'string' ? value.trim() : '';
  const out = name || fallback || '';
  if (!envNamePattern.test(out)) throw new Error(`${label} must be an environment variable name (letters, digits and "_", not starting with a digit, at most 64 characters).`);
  return out;
}

/** The key's value from the environment, or null when unset/empty. */
export function readEnvKey(name, { env = process.env, platform = process.platform } = {}) {
  if (!name || !envNamePattern.test(name)) return null;
  const value = envGet(env, name, platform);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** UI-safe status: never the value. */
export function envKeyStatus(name, options) {
  return { name, set: readEnvKey(name, options) !== null };
}

export function missingEnvMessage(name, who) {
  return `The environment variable ${name} (API key for ${who}) is not set for the MBA server process. Set it before starting MBA, or choose "Stored key" in Settings.`;
}

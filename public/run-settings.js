// "Run settings" panel logic: prefill from Settings, validate against the Settings -> Limits ceilings,
// build the per-run `overrides` for POST /api/runs, and fold values back into Settings ("Save as default").
// Pure functions only (no DOM) so they are unit-tested; the server re-validates everything.
import { t, tk } from './i18n.js';

export const timeoutBounds = { min: 1, max: 60 };
const builtin = ['claude', 'codex', 'agy'];

const whole = value => (typeof value === 'number' ? value : value === '' || value == null ? NaN : Number(value));

// Values the form shows before the user edits anything. '' means "use Settings" (per-provider timeout, budget).
export function defaultRunSettings(settings) {
  const limits = settings.limits;
  const timeouts = new Set([
    ...builtin.map(name => settings.providers[name]),
    ...settings.customAgents,
    ...settings.apiProviders,
  ].filter(item => item.enabled).map(item => item.timeoutMinutes));
  const live = builtin.map(name => settings.providers[name]).filter(item => item.enabled);
  return {
    maxRounds: Math.min(settings.defaults.maxRounds, limits.maxRoundsCeiling),
    clarifyTurns: limits.clarifyMaxTurns,
    maxModelCalls: limits.maxModelCalls ? limits.maxModelCalls : '',
    timeoutMinutes: timeouts.size === 1 ? [...timeouts][0] : '',
    liveRepo: live.some(item => item.allowLiveRepo),
    liveRepoAllowed: live.some(item => item.allowLiveRepo),
    referenceFilesMax: limits.referenceFilesMax,
    referenceContextKiB: limits.referenceContextKiB,
  };
}

// { key: message } for invalid fields; the ceilings come from Settings -> Limits.
export function runSettingsErrors(values, settings) {
  const limits = settings.limits;
  const errors = {};
  const check = (key, min, max, label, { blank = false } = {}) => {
    if (blank && (values[key] === '' || values[key] == null)) return;
    const value = whole(values[key]);
    if (!Number.isInteger(value) || value < min || value > max) errors[key] = t('rs.err.range', { label: t(label), min, max });
  };
  check('maxRounds', 1, limits.maxRoundsCeiling, tk('rs.maxRounds'));
  check('clarifyTurns', 1, limits.clarifyMaxTurns, tk('rs.clarifyTurns'));
  check('maxModelCalls', 0, 500, tk('rs.budget'), { blank: true });
  check('timeoutMinutes', timeoutBounds.min, timeoutBounds.max, tk('rs.err.timeout'), { blank: true });
  check('referenceFilesMax', 1, limits.referenceFilesMax, tk('rs.err.refFiles'));
  check('referenceContextKiB', 16, limits.referenceContextKiB, tk('rs.err.refKib'));
  return errors;
}

// Only values that differ from the defaults are sent, so an untouched panel posts no overrides.
export function buildOverrides(values, defaults) {
  const out = {};
  const timeout = whole(values.timeoutMinutes);
  if (Number.isInteger(timeout) && timeout !== whole(defaults.timeoutMinutes)) out.timeoutMinutes = timeout;
  if (defaults.liveRepoAllowed && values.liveRepo === false) out.liveRepo = false;
  for (const key of ['referenceFilesMax', 'referenceContextKiB']) {
    const value = whole(values[key]);
    if (Number.isInteger(value) && value !== whole(defaults[key])) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

// Returns a copy of `settings` with the run values written in, ready for PUT /api/settings.
export function settingsWithRunValues(settings, values) {
  const next = structuredClone(settings);
  const rounds = whole(values.maxRounds);
  if (Number.isInteger(rounds)) next.defaults.maxRounds = rounds;
  const turns = whole(values.clarifyTurns);
  if (Number.isInteger(turns)) next.limits.clarifyMaxTurns = turns;
  const budget = whole(values.maxModelCalls);
  next.limits.maxModelCalls = Number.isInteger(budget) ? budget : 0;
  for (const key of ['referenceFilesMax', 'referenceContextKiB']) {
    const value = whole(values[key]);
    if (Number.isInteger(value)) next.limits[key] = value;
  }
  const timeout = whole(values.timeoutMinutes);
  if (Number.isInteger(timeout)) {
    for (const name of builtin) next.providers[name].timeoutMinutes = timeout;
    for (const item of [...next.customAgents, ...next.apiProviders]) item.timeoutMinutes = timeout;
  }
  if (typeof values.liveRepo === 'boolean') {
    for (const name of builtin) next.providers[name].allowLiveRepo = values.liveRepo;
  }
  return next;
}

// Tools a user may opt to allow, per built-in provider (mirrors toolCatalog in src/providers.js; codex has none).
export const toolOptions = {
  claude: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Bash', 'Edit', 'Write'],
  agy: ['read_file', 'read_url', 'execute_url', 'download_url', 'command', 'write_file'],
};
export const toolClasses = {
  Read: 'read-only', Glob: 'read-only', Grep: 'read-only', WebFetch: 'network', WebSearch: 'network', Bash: 'write', Edit: 'write', Write: 'write',
  read_file: 'read-only', read_url: 'network', execute_url: 'network', download_url: 'network', command: 'write', write_file: 'write',
};

export function parseToolList(text) {
  return [...new Set(String(text ?? '').split(/[\s,]+/).map(item => item.trim()).filter(Boolean))];
}

// Per-run tool overrides (comma list + "ask me" toggle). Kept apart from buildOverrides: untouched = nothing sent.
export function toolOverrides({ allowText = '', askTools = false, toolRestrictions } = {}, settings) {
  const out = {};
  if (typeof toolRestrictions === 'boolean' && toolRestrictions !== (settings?.defaults?.toolRestrictions !== false)) out.toolRestrictions = toolRestrictions;
  const names = parseToolList(allowText);
  const unknown = names.find(name => !Object.hasOwn(toolClasses, name));
  if (unknown) throw new Error(t('rs.err.tools', { tool: unknown }));
  if (names.length) out.allowTools = names;
  const settingAsks = settings?.providers?.claude?.toolApproval === 'ask';
  if (askTools !== settingAsks) out.askTools = askTools;
  return Object.keys(out).length ? out : undefined;
}

export const classLabel = cls => (cls === 'network' ? t('tools.class.network') : cls === 'read-only' ? t('tools.class.read-only') : t('tools.class.write'));
export const decisionLabel = value => ({
  allowed: t('approval.d.allowed'),
  'allowed-for-call': t('approval.d.allowed-for-call'),
  denied: t('approval.d.denied'),
  timeout: t('approval.d.timeout'),
})[value] ?? value;

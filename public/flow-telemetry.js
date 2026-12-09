// Flow telemetry presentation: card tooltip, warning text, the per-attempt rows of a node panel and the overview usage section.
// Pure data comes from flow-model.js (compactTelemetry, callsByKey, planWarnings). Text only through textContent (CSP).
import { t } from './i18n.js';

const DASH = '—';

export const compact = value => (typeof value !== 'number' ? DASH : value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k` : String(value));
export const kb = bytes => (typeof bytes !== 'number' ? DASH : `${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB`);
const money = value => (typeof value === 'number' ? `$${value.toFixed(2)}` : DASH);

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  return node;
}

/** Card meta line: duration · input (cached share) · cost. */
export function metaParts(tel, formatDuration) {
  const parts = [];
  if (typeof tel.durationMs === 'number') parts.push(formatDuration(tel.durationMs));
  if (tel.input !== null && tel.input !== undefined) parts.push(`${compact(tel.input)}${tel.cachedPct !== null ? ` (${tel.cachedPct}%)` : ''}`);
  else if (tel.tokens) parts.push(t('flow.meta.tokens', { tokens: compact((tel.tokens.in ?? 0) + (tel.tokens.out ?? 0)) }));
  if (typeof tel.cost === 'number' && tel.cost > 0) parts.push(money(tel.cost));
  return parts;
}

export function warnText(warning) {
  switch (warning.code) {
    case 'prompt': return t('flow.warn.prompt', { size: kb(warning.bytes) });
    case 'peak': return t('flow.warn.peak', { tokens: compact(warning.tokens) });
    case 'planOver': return t('flow.warn.planOver', { version: warning.version, size: kb(warning.bytes), target: kb(warning.target) });
    case 'planGrew': return t('flow.warn.planGrew', { version: warning.version, pct: warning.pct });
    default: return warning.code;
  }
}

/** The full breakdown shown as the card meta tooltip. */
export function tooltipText(tel, formatDuration) {
  const parts = [];
  if (typeof tel.durationMs === 'number') parts.push(formatDuration(tel.durationMs));
  if (tel.input !== null) parts.push(`${t('flow.tel.in', { value: compact(tel.input) })}${tel.cachedPct !== null ? ` (${t('flow.tel.cachedPct', { pct: tel.cachedPct })})` : ''}`);
  if (tel.output !== null) parts.push(t('flow.tel.out', { value: compact(tel.output) }));
  if (tel.thinking) parts.push(t('telemetry.thinking', { count: compact(tel.thinking) }));
  if (tel.toolCalls !== null) parts.push(t('flow.tel.tools', { count: tel.toolCalls }));
  if (tel.peak !== null) parts.push(t('flow.tel.peak', { value: compact(tel.peak) }));
  if (tel.promptBytes !== null) parts.push(t('flow.tel.prompt', { value: kb(tel.promptBytes) }));
  if (typeof tel.cost === 'number' && tel.cost > 0) parts.push(money(tel.cost));
  for (const warning of tel.warn ?? []) parts.push(`⚠ ${warnText(warning)}`);
  return parts.join(' · ');
}

/** A small marker for the card meta slot. Returns null when there is nothing to warn about. */
export function warnMarker(tel) {
  if (!tel?.warn?.length) return null;
  const text = tel.warn.map(warnText).join(' · ');
  const marker = h('span', 'flow-warn', '⚠');
  marker.title = text;
  marker.setAttribute('role', 'img');
  marker.setAttribute('aria-label', text);
  return marker;
}

function usageText(usage) {
  if (!usage) return DASH;
  const cachedPct = typeof usage.inputTokens === 'number' && usage.inputTokens > 0 && typeof usage.cachedTokens === 'number'
    ? ` (${Math.round((usage.cachedTokens / usage.inputTokens) * 100)}%)` : '';
  return `${t('flow.tel.in', { value: compact(usage.inputTokens ?? undefined) })}${cachedPct} · ${t('flow.tel.out', { value: compact(usage.outputTokens ?? undefined) })}`;
}

/**
 * One row per attempt for a node panel, the prompt size by part of the latest attempt, and the full warning badges.
 * `tel` is the node's compact telemetry; `attempts` its ledger records; legacy records are shown as one attempt.
 */
export function buildNodeTelemetry({ tel, attempts, formatDuration, outcomeLabel }) {
  const root = h('div', 'flow-telemetry');
  if (tel?.warn?.length) {
    const badges = h('div', 'flow-badges');
    for (const warning of tel.warn) badges.append(h('span', 'pill pill-warn', warnText(warning)));
    root.append(badges);
  }
  if (!attempts?.length) return root.childNodes.length ? root : null;
  root.append(h('h3', 'flow-subhead', t('flow.tel.heading')));
  const list = h('ul', 'flow-attempts');
  attempts.forEach((record, index) => {
    const cells = [
      t('flow.tel.attempt', { n: index + 1 }),
      outcomeLabel(record.outcome),
      typeof record.durationMs === 'number' ? formatDuration(record.durationMs) : DASH,
      usageText(record.usage),
      typeof record.usage?.costUsd === 'number' && record.usage.costUsd > 0 ? money(record.usage.costUsd) : null,
      t('flow.tel.tools', { count: record.toolCalls ?? DASH }),
      t('flow.tel.peak', { value: compact(record.peakContextTokens ?? undefined) }),
      t('flow.tel.prompt', { value: kb(record.promptBytes ?? undefined) }),
    ].filter(Boolean);
    const item = h('li', null, cells.join(' · '));
    if (record.disposition === 'held' && record.outcome === 'completed') item.append(document.createTextNode(` · ${outcomeLabel('held')}`));
    list.append(item);
  });
  root.append(list);
  const latest = attempts.at(-1);
  const parts = Object.entries(latest.parts ?? {}).sort((a, b) => b[1] - a[1]);
  if (parts.length) {
    root.append(h('p', 'help', `${t('flow.tel.parts')}: ${parts.map(([name, bytes]) => `${t(`flow.part.${name}`)} ${kb(bytes)}`).join(' · ')}`));
  }
  return root;
}

function metricText(metric, calls, render) {
  if (!metric || metric.n === 0) return DASH;
  return `${render(metric.sum)}${metric.n < calls ? ` (${metric.n}/${calls})` : ''}`;
}

function bucketLine(bucket, formatDuration) {
  const input = metricText(bucket.input, bucket.calls, compact);
  const share = bucket.cachedShare?.pct === null || bucket.cachedShare?.pct === undefined ? '' : ` (${t('flow.tel.cachedPct', { pct: Math.round(bucket.cachedShare.pct * 100) })}${bucket.cachedShare.n < bucket.calls ? `, ${bucket.cachedShare.n}/${bucket.calls}` : ''})`;
  return [
    t('flow.ov.calls', { calls: bucket.calls, time: bucket.callMsN ? formatDuration(bucket.callMs) : DASH }),
    `${t('flow.tel.in', { value: input })}${share}`,
    t('flow.tel.out', { value: metricText(bucket.output, bucket.calls, compact) }),
    t('flow.ov.cost', { value: metricText(bucket.cost, bucket.calls, money) }),
  ].join(' · ');
}

/** Overview section: run totals, per-round rows, coverage notes and plan-size warnings. */
export function buildOverviewTelemetry({ summary, warnings, truncated, formatDuration }) {
  const root = h('div', 'flow-telemetry');
  if (summary?.total?.calls) {
    root.append(h('h3', 'flow-subhead', t('flow.ov.heading')));
    root.append(h('p', 'help', bucketLine(summary.total, formatDuration)));
    const rounds = h('ul', 'flow-attempts');
    for (const bucket of summary.byRound ?? []) {
      const label = bucket.name === 0 ? t('flow.ov.round0') : t('flow.ov.round', { n: bucket.name });
      rounds.append(h('li', null, `${label}: ${bucketLine(bucket, formatDuration)}`));
    }
    if (rounds.childNodes.length > 1) root.append(rounds);
    const gaps = [];
    for (const [key, metricKey] of [['input', 'input'], ['output', 'output'], ['cost', 'cost'], ['cached', 'cached']]) {
      const metric = summary.total[metricKey];
      if (metric && metric.n < summary.total.calls) gaps.push(t('flow.ov.coverage', { metric: t(`flow.ov.m.${key}`), n: metric.n, calls: summary.total.calls }));
    }
    for (const gap of gaps) root.append(h('p', 'help', gap));
    if (truncated) root.append(h('p', 'help', t('flow.ov.truncated')));
  }
  if (warnings?.length) {
    const badges = h('div', 'flow-badges');
    for (const warning of warnings) badges.append(h('span', 'pill pill-warn', warnText(warning)));
    root.append(badges);
  }
  return root.childNodes.length ? root : null;
}

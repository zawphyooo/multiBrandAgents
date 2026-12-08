// Local, free prompt suggestions for an inspected folder. Reads only a few small files through
// readLocal (same path safety as reference files) and never calls a model.
import { readLocal } from './local-files.js';

const stackMarkers = [
  [/^package\.json$/, 'Node.js / JavaScript'],
  [/^tsconfig\.json$/, 'TypeScript'],
  [/^(?:pyproject\.toml|requirements\.txt|setup\.py)$/, 'Python'],
  [/^go\.mod$/, 'Go'],
  [/^Cargo\.toml$/, 'Rust'],
  [/^(?:pom\.xml|build\.gradle(?:\.kts)?)$/, 'Java / Kotlin'],
  [/^Gemfile$/, 'Ruby'],
  [/^composer\.json$/, 'PHP'],
  [/^Package\.swift$/, 'Swift'],
  [/^Dockerfile$/, 'Docker'],
];
const planDoc = /(?:^|\/)[^/]*(?:plan|roadmap|todo|spec|design|architecture)[^/]*\.(?:md|markdown)$/i;
const codeFile = /\.(?:js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|vue|svelte)$/i;
const testPath = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[a-z]+$/i;

// Only markers that open a comment count (`// TODO: x`, `# FIXME(x)`, `/* XXX */`, `* HACK -`).
// Words inside regexes, strings or prose comments ("count TODO markers") are ignored.
const markerWords = ['TO' + 'DO', 'FIX' + 'ME', 'X' + 'XX', 'HA' + 'CK'].join('|');
const markerComment = new RegExp(`(?:^|\\s)(?:\\/\\/+|#+|\\/\\*+|\\*+|<!--|--)\\s*(?:${markerWords})\\b(?=[\\s:(\\-]|$)`, 'gm');
export function countWorkMarkers(text) {
  return (String(text ?? '').match(markerComment) ?? []).length;
}

async function readSmall(root, file, limit = 64 * 1024) {
  try {
    return (await readLocal(root, file, limit)).text;
  } catch {
    return '';
  }
}

function readmeSummary(text) {
  const lines = text.split(/\r?\n/);
  const title = lines.find(line => /^#\s+\S/.test(line))?.replace(/^#\s+/, '').trim();
  const paragraph = [];
  let started = false;
  for (const line of lines) {
    if (/^#/.test(line) || /^\s*(?:!\[|<|```|\[!\[)/.test(line)) {
      if (started) break;
      continue;
    }
    if (line.trim()) {
      started = true;
      paragraph.push(line.trim());
    } else if (started) break;
  }
  return { title, summary: shorten(paragraph.join(' ').replace(/[*_`]/g, ''), 280) };
}

// Cuts at the end of a sentence (or a word) instead of mid-word.
function shorten(text, max) {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const sentence = clean.slice(0, max).match(/^.*[.!?](?=\s|$)/)?.[0];
  if (sentence && sentence.length > max * 0.4) return sentence;
  return clean.slice(0, max).replace(/\s+\S*$/, '') + '…';
}

function firstSentence(text, max = 140) {
  const sentence = (text ?? '').match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text ?? '';
  return shorten(sentence.replace(/[.!?]$/, ''), max);
}

export async function suggestPrompts(root, files, git) {
  const topLevel = files.filter(file => !file.includes('/'));
  const stack = [...new Set(stackMarkers.filter(([re]) => topLevel.some(f => re.test(f))).map(([, name]) => name))];

  const readmeFile = topLevel.find(f => /^readme\.(?:md|markdown|txt)$/i.test(f));
  const readme = readmeFile ? readmeSummary(await readSmall(root, readmeFile)) : {};

  let pkg = {};
  if (topLevel.includes('package.json')) {
    try { pkg = JSON.parse(await readSmall(root, 'package.json')); } catch { pkg = {}; }
  }
  const name = (typeof pkg.name === 'string' && pkg.name) || readme.title || root.split('/').filter(Boolean).at(-1);
  const description = (typeof pkg.description === 'string' && pkg.description) || readme.summary || '';
  const short = firstSentence(description);
  const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }).slice(0, 10);

  const plans = files.filter(f => planDoc.test(f)).slice(0, 5);
  const codeFiles = files.filter(f => codeFile.test(f));
  const tests = codeFiles.filter(f => testPath.test(f));

  // Count open-work markers in a bounded sample of source files.
  let todoCount = 0;
  const todoFiles = [];
  for (const file of codeFiles.filter(f => !testPath.test(f)).slice(0, 120)) {
    const count = countWorkMarkers(await readSmall(root, file, 128 * 1024));
    if (count) {
      todoCount += count;
      if (todoFiles.length < 5) todoFiles.push(file);
    }
  }

  const contextLines = [
    `Project: ${name}${description ? ` — ${description}` : ''}`,
    stack.length ? `Tech stack: ${stack.join(', ')}` : '',
    deps.length ? `Main dependencies: ${deps.join(', ')}` : '',
    pkg.engines?.node ? `Node engine: ${pkg.engines.node}` : '',
    `Files indexed: ${files.length} (${codeFiles.length} source, ${tests.length} test)`,
    git ? `Git: ${git.branch}@${git.commit}, ${git.clean ? 'clean' : `${git.dirtyCount} uncommitted changes`}` : 'Not a Git repository',
    plans.length ? `Existing planning docs: ${plans.join(', ')}` : '',
    todoCount ? `Open TODO/FIXME markers: ${todoCount} (e.g. ${todoFiles.join(', ')})` : '',
  ].filter(Boolean);
  const context = contextLines.join('\n');

  const suggestions = [];
  suggestions.push({
    id: 'next-iteration',
    label: 'Plan the next iteration',
    task:
      `Study the existing ${name} project${short ? ` (${short})` : ''} and write an implementation plan for its next iteration. ` +
      'Start from how the code works today, list the most valuable improvements and known gaps' +
      (todoCount ? ` (including the ${todoCount} TODO/FIXME markers)` : '') +
      ', keep the current architecture unless a change is clearly justified, and give phased steps with acceptance criteria.',
  });
  if (plans.length) {
    suggestions.push({
      id: 'update-plan',
      label: `Update ${plans[0].split('/').at(-1)}`,
      task:
        `Compare ${plans[0]} with the current code of ${name}. Identify what is already done, what is outdated or contradicted by the implementation, ` +
        'and what is still missing, then produce a revised plan that matches reality and lists the remaining work in priority order.',
    });
  }
  suggestions.push({
    id: 'new-project',
    label: 'New project based on this one',
    task:
      `Use ${name} as the reference codebase and plan a NEW project in a separate folder that reuses its proven patterns. ` +
      'State which parts to reuse, adapt or leave out, the new project\'s goals and scope, its architecture, and a phased build plan. ' +
      'Do not plan changes to the reference project itself.',
  });
  suggestions.push({
    id: 'hardening',
    label: tests.length ? 'Quality & test hardening' : 'Add tests & hardening',
    task:
      `Review ${name} for reliability, security and maintainability risks and plan a hardening pass: ` +
      (tests.length ? `strengthen the existing ${tests.length} test files where coverage is weak, ` : 'introduce an automated test suite, ') +
      'fix error handling and edge cases, and document anything a new contributor needs. Prioritise by risk.',
  });

  return { context, suggestions };
}

import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PACKAGE_MAX_RATIO, buildChangePackage, decidePlanMode, outlineOf, packageProviders, packageStats } from '../src/change-package.js';
import { linkWorkspaces } from '../src/local-files.js';
import { Runner } from '../src/runner.js';
import { defaultLimits, validateRunOverrides } from '../src/settings.js';

const doc = lines => lines.join('\n');
const prev = doc(['# Title', '', '## A', 'one', 'two', '', '## B', 'keep', '```', '# not a heading', '```', '', '## C', 'gone soon', '', '## Far', ...Array.from({ length: 30 }, (_, i) => `filler ${i}`), 'tail']);
const next = doc(['# Title', '', '## A', 'one', 'TWO', '', '## B', 'keep', '```', '# not a heading', '# nor this', '```', '', '## D', 'gone soon', '', '## Far', ...Array.from({ length: 30 }, (_, i) => `filler ${i}`), 'tail changed']);

test('every added and removed line appears in the package; headings in code fences are ignored on both sides', () => {
  const text = buildChangePackage({ version: 1, text: prev }, { version: 2, text: next }, '/ctx/plan-v2.md');
  for (const line of ['-two', '+TWO', '+# nor this', '-## C', '+## D', '-tail', '+tail changed']) assert.ok(text.split('\n').includes(line), line);
  assert.ok(text.includes('/ctx/plan-v2.md'));
  const outline = outlineOf(prev, next);
  assert.deepEqual(outline.removed, ['## C']);
  assert.deepEqual(outline.addedHeadings, ['## D'], 'a rename is removed plus added');
  assert.ok(!outline.changed.includes('# not a heading') && !outline.removed.concat(outline.addedHeadings).some(h => h.includes('nor this')));
  assert.ok(outline.changed.includes('## Far'), 'a change far from its heading is still attributed to that section');
  assert.ok(outline.changed.includes('## B'), 'a changed line inside a fence belongs to its section');
  assert.equal(outline.unchangedHeadings, 1, 'only "# Title" is untouched');
});

test('a deleted section lists its heading as removed; a fence on one side only does not leak headings', () => {
  const outline = outlineOf('# T\n\n## Keep\nx\n\n## Gone\ny\n', '# T\n\n## Keep\nx\n');
  assert.deepEqual(outline.removed, ['## Gone']);
  const fenced = outlineOf('# T\n\ntext\n', '# T\n\n```\n## inside\n```\ntext\n');
  assert.deepEqual(fenced.addedHeadings, []);
});

test('package ratio and each fallback rule', () => {
  const big = doc(['# T', ...Array.from({ length: 400 }, (_, i) => `line ${i}`)]);
  const small = packageStats(big, big.replace('line 5', 'edited 5'), '/p/plan.md');
  assert.ok(small.ratio < PACKAGE_MAX_RATIO);
  const rewrite = packageStats(big, big.replaceAll('line', 'ROW'), '/p/plan.md');
  assert.ok(rewrite.ratio > PACKAGE_MAX_RATIO);
  const ok = { enabled: true, round: 2, returning: true, unrestricted: false, liveAccess: true, provider: 'claude', hasPrevPlan: true, ratio: 0.3, eligible: { claude: true } };
  assert.deepEqual(decidePlanMode(ok), { mode: 'package', reason: 'ok' });
  const cases = { enabled: false, round: 1, returning: false, unrestricted: true, liveAccess: false, hasPrevPlan: false, ratio: 0.61, provider: 'agy' };
  const reasons = { enabled: 'disabled', round: 'round-1', returning: 'not-returning', unrestricted: 'unrestricted', liveAccess: 'no-live-access', hasPrevPlan: 'no-previous-plan', ratio: 'ratio', provider: 'provider-not-eligible' };
  for (const [key, value] of Object.entries(cases)) {
    const result = decidePlanMode({ ...ok, [key]: value });
    assert.deepEqual(result, { mode: 'inline', reason: reasons[key] }, key);
  }
  assert.deepEqual(packageProviders, { claude: false, codex: false, agy: false }, 'providers are ineligible until the hand check is done');
});

test('overrides: changePackage and digest are booleans and off unless true', () => {
  assert.deepEqual(validateRunOverrides({ changePackage: true, digest: true }), { changePackage: true, digest: true });
  assert.equal(validateRunOverrides({ changePackage: false }), undefined);
  assert.throws(() => validateRunOverrides({ digest: 'yes' }), /Repository digest must be true or false/);
});

const review = settled => `# Peer Review\n\nVERDICT: ${settled ? 'SETTLED' : 'NEEDS_REVISION'}\nBLOCKING_FINDINGS: ${settled ? 0 : 1}\nSUMMARY: s\n\n## Blocking Findings\n${settled ? 'None.' : '- **[High] x**: fix'}`;
async function waitFor(runner, id, states) {
  const wanted = Array.isArray(states) ? states : [states];
  for (let n = 0; n < 600; n++) {
    const run = runner.get(id);
    if (wanted.includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`expected ${wanted}, got ${runner.get(id).state}`);
}

test('runner: a returning restricted live reviewer gets the package and the context folder; deleting the run removes it', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mba-pkg-')));
  const repo = join(base, 'repo');
  await mkdir(repo);
  await writeFile(join(repo, 'a.md'), '# a');
  t.after(() => rm(base, { recursive: true, force: true }));
  const original = packageProviders.codex;
  packageProviders.codex = true;
  t.after(() => { packageProviders.codex = original; });
  const source = doc(['# Plan', ...Array.from({ length: 80 }, (_, i) => `## S${i}\nbody ${i} with some more words to make it long`)]);
  const revised = source.replace('body 3 ', 'BODY 3 ');
  const calls = [];
  const runner = new Runner(join(base, 'runs.sqlite'), async (provider, options) => {
    calls.push({ provider, options });
    if (options.prompt.includes('consolidating Round')) return { state: 'completed', text: `<<<RESOLUTION_NOTES>>>\nn\n<<<END_RESOLUTION_NOTES>>>\n<<<REVISED_PLAN>>>\n${revised}\n<<<END_REVISED_PLAN>>>` };
    return { state: 'completed', text: review(/Round 2/.test(options.prompt)) };
  }, { limits: () => defaultLimits(), liveAllowed: () => true });
  t.after(() => runner.close());
  const projects = await linkWorkspaces([{ root: repo, accessMode: 'live-readonly', files: [] }]);
  const started = runner.start({
    mode: 'consensus', source, author: { provider: 'claude' }, reviewers: [{ provider: 'codex', model: 'gpt-x' }], maxRounds: 3,
    overrides: { changePackage: true },
  }, { project: projects[0], projects });
  const done = await waitFor(runner, started.id, 'completed');
  const reviews = calls.filter(call => /Peer Reviewer/.test(call.options.prompt));
  assert.equal(reviews.length, 2);
  assert.ok(reviews[0].options.prompt.includes('S79'), 'round 1 is inline');
  assert.ok(!reviews[1].options.prompt.includes('## S79'), 'round 2 receives the package, not the plan');
  assert.match(reviews[1].options.prompt, /change package/);
  assert.match(reviews[1].options.prompt, /\+BODY 3 /);
  assert.deepEqual(done.calls.filter(c => c.stage === 'review').map(c => c.planMode), ['inline', 'package']);
  const extra = reviews[1].options.extraWorkspaces.at(-1).root;
  assert.ok(extra.endsWith(join('run-context', started.id)));
  assert.equal(statSync(extra).mode & 0o777, 0o700);
  const files = readdirSync(extra);
  assert.deepEqual(files, ['plan-v2.md']);
  assert.equal(statSync(join(extra, files[0])).mode & 0o777, 0o400);
  assert.ok(done.calls.at(-1).parts.plan < done.calls[0].parts.plan);
  runner.delete(started.id);
  assert.equal(existsSync(extra), false);
});

test('runner: off by default, and an ineligible provider or an in-memory runner keeps the plan inline', async t => {
  const prompts = [];
  const runner = new Runner(':memory:', async (provider, options) => {
    prompts.push(options.prompt);
    if (options.prompt.includes('consolidating Round')) return { state: 'completed', text: '<<<RESOLUTION_NOTES>>>\nn\n<<<END_RESOLUTION_NOTES>>>\n<<<REVISED_PLAN>>>\n# Revised\n\nA revised plan with enough text.\n<<<END_REVISED_PLAN>>>' };
    return { state: 'completed', text: review(/Round 2/.test(options.prompt)) };
  });
  t.after(() => runner.close());
  const started = runner.start({ mode: 'consensus', source: '# Plan\n\nreal plan content that is long enough.', author: { provider: 'claude' }, reviewers: [{ provider: 'codex', model: 'm' }], maxRounds: 3, overrides: { changePackage: true } });
  const done = await waitFor(runner, started.id, 'completed');
  assert.deepEqual(done.calls.filter(c => c.stage === 'review').map(c => c.planMode), ['inline', 'inline']);
  assert.ok(prompts.filter(p => /Peer Reviewer/.test(p)).every(p => p.includes('Current Plan v')));
});

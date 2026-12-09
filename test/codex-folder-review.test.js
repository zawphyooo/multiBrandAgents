import test from 'node:test';
import assert from 'node:assert/strict';
import { codexReviewProfile, invocation } from '../src/providers.js';
import { folderReviewCallOptions } from '../src/implement-run.js';

test('codex folder review: named permission profile reads only the export, its binary and the OS runtime; no network', () => {
  const args = codexReviewProfile('/tmp/x/export', '/opt/codex/0.173.0');
  const joined = args.join(' ');
  assert.match(joined, /default_permissions="review"/);
  assert.match(joined, /permissions\.review\.filesystem=\{":root"="deny", ":minimal"="read", "\/tmp\/x\/export"="read", "\/opt\/codex\/0\.173\.0"="read"\}/);
  assert.match(joined, /permissions\.review\.network=\{enabled=false\}/);
  assert.match(joined, /approval_policy="never"/);
  assert.throws(() => codexReviewProfile('relative/path'), /absolute export path/);
  // A path with quotes is TOML-escaped, never able to close the table.
  assert.match(codexReviewProfile('/tmp/a"b').join(' '), /"\/tmp\/a\\"b"="read"/);
});

test('codex folder review: no app jail (nested Seatbelt is refused); no legacy --sandbox flag; -C is the export', () => {
  const opts = folderReviewCallOptions({ provider: 'codex', exportDir: '/tmp/x/export', runDir: '/tmp/x/run', privateGitDir: '/tmp/x/run/repo.git', toplevel: '/tmp/src', dataDir: '/tmp/data', mbaPort: 4310 });
  assert.equal(opts.jail, undefined);
  assert.equal(typeof folderReviewCallOptions({ provider: 'claude', exportDir: '/tmp/x/export', runDir: '/tmp/x/run', privateGitDir: '/g', toplevel: '/s', dataDir: '/d', mbaPort: 1 }).jail, 'function');
  const { args } = invocation('codex', 'p', '/tmp/final.md', { profile: 'folder-review', reviewExport: '/tmp/x/export', codexBinaryDir: '/opt/codex/0.173.0' });
  assert.ok(!args.includes('--sandbox'), 'the legacy sandbox policy would override the named profile');
  assert.deepEqual(args.slice(args.indexOf('-C'), args.indexOf('-C') + 2), ['-C', '/tmp/x/export']);
});

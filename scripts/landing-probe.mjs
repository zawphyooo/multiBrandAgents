#!/usr/bin/env node
// Landing probe (plan §19 Phase 0B item 5): runs the lock-first landing of src/gitrepo.js against throwaway repos
// (files and reftable backends) with racing git processes, a killed parent and a crash after every step.
// No provider calls; nothing outside os.tmpdir() is touched. Prints a pass/fail table and "in-app merge: go|no-go".
//   node scripts/landing-probe.mjs [--json]
import { runLandingProbe } from '../src/landing-probe.js';

const result = await runLandingProbe();
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 1));
else {
  console.log(result.gitVersion);
  for (const r of result.results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
  console.log(`\nin-app merge: ${result.go ? 'go' : 'no-go'} (${result.results.filter(r => r.ok).length}/${result.results.length})`);
}
process.exitCode = result.go ? 0 : 1;

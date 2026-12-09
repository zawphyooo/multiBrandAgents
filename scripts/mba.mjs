#!/usr/bin/env node
// Command line for other tools and scripts:  node scripts/mba.mjs plan "task" [--folder DIR] [--rounds N] [--wait] [--out plan.md]
//                                             node scripts/mba.mjs result <runId> [--wait] [--out plan.md]
import { writeFile } from 'node:fs/promises';
import { createClient, summarize } from '../src/mba-client.mjs';

const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const option = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const client = createClient();

async function finish(runId) {
  let run = await client.getRun(runId);
  if (flag('wait')) run = await client.waitRun(runId, { waitSeconds: 6 * 3600 });
  const status = summarize(run, client.origin);
  process.stderr.write(status.text + '\n');
  if (status.plan && (status.done || run.state === 'unsettled')) {
    if (option('out')) await writeFile(option('out'), status.plan);
    else process.stdout.write(status.plan + '\n');
  }
}

try {
  const [command, value] = argv;
  if (command === 'plan') {
    const run = await client.startPlan({ task: value, folder: option('folder'), maxRounds: option('rounds') ? Number(option('rounds')) : undefined, title: option('title') });
    process.stderr.write(`Started run ${run.id}\n`);
    await finish(run.id);
  } else if (command === 'result' && value) {
    await finish(value);
  } else {
    process.stderr.write('Usage: mba.mjs plan "task" [--folder DIR] [--rounds N] [--title T] [--wait] [--out FILE]\n       mba.mjs result <runId> [--wait] [--out FILE]\n');
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`mba: ${error.message}\n`);
  process.exitCode = 1;
}

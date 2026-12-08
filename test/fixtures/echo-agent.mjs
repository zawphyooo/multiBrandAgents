// Test fixture for custom CLI agents. Safe when run bare (exits on stdin EOF).
// Echoes args, cwd, env visibility and the prompt as a Markdown document; with --jsonl emits JSON lines;
// with --hang waits for a signal; with --fail exits 3; with --flood prints a lot of output.
// `node --test` also loads files under test/ as test files; exit immediately in that case.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
const args = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  if (args.includes('--hang')) {
    process.stdout.write('started\n');
    setInterval(() => {}, 1000);
    return;
  }
  if (args.includes('--fail')) {
    process.stderr.write('boom happened\n');
    process.exit(3);
  }
  if (args.includes('--flood')) {
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 12; i++) process.stdout.write(chunk);
    return;
  }
  const prompt = args.includes('--json') || args.includes('--jsonl-in') ? JSON.parse(input).prompt : input;
  const body = [
    '# Echo document',
    '',
    `args: ${JSON.stringify(args)}`,
    `cwd: ${process.cwd()}`,
    `secret-visible: ${process.env.MBA_TEST_SECRET === undefined ? 'no' : 'yes'}`,
    `prompt: ${prompt}`,
  ].join('\n');
  if (args.includes('--jsonl')) {
    console.log(JSON.stringify({ type: 'start' }));
    console.log(JSON.stringify({ result: { response: '# Draft one\n\nThis is only an intermediate draft that must not win.' } }));
    console.log(JSON.stringify({ type: 'end', result: { response: body } }));
    console.log(JSON.stringify({ type: 'done', usage: 1 }));
  } else if (args.includes('--plain')) {
    process.stdout.write('no heading here but non-empty output\n');
  } else {
    process.stdout.write(body + '\n');
  }
});

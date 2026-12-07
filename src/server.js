import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportMarkdown, linkWorkspace, listLocal, readLocal } from './local-files.js';
import { discover, providers } from './providers.js';
import { Runner } from './runner.js';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/markdown-diff.js': ['markdown-diff.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const maxRequest = 2 * 1024 * 1024;
const token = () => randomBytes(32).toString('base64url');

function same(a, b) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new Error('JSON body required.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxRequest) throw new Error('Request exceeds 2 MiB.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function resolveExportContent(run, input) {
  const kind = input.kind ?? 'settled-plan';
  if (kind === 'settled-plan') {
    const plan = run.consensus?.settledPlan ?? run.consensus?.plans?.at(-1);
    if (!plan?.text) throw new Error('No plan artifact is available to export.');
    return plan.text;
  }
  if (kind === 'consensus-report') {
    if (!run.consensus?.report) throw new Error('No consensus report is available to export.');
    return run.consensus.report;
  }
  if (kind === 'plan-version') {
    const plan = run.consensus?.plans?.find(p => p.version === Number(input.version));
    if (!plan?.text) throw new Error('Requested plan version was not found.');
    return plan.text;
  }
  if (kind === 'step') {
    const step = run.steps?.[Number(input.index)];
    if (!step?.artifact?.text) throw new Error('Requested step artifact was not found.');
    return step.artifact.text;
  }
  throw new Error('Unknown export artifact kind.');
}

export async function startServer({
  dataDir = process.env.COMMAND_CENTER_DATA ?? join(homedir(), '.multi-brand-agents'),
  port = process.env.COMMAND_CENTER_PORT !== undefined ? Number(process.env.COMMAND_CENTER_PORT) : null,
  adapter,
} = {}) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const runner = new Runner(join(dataDir, 'runs.sqlite'), adapter);
  runner.claim();
  await runner.reconcile();

  let secrets;
  const sessionPath = join(dataDir, 'session.json');
  try {
    const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
    if (saved?.launchTicket && saved?.session && saved?.csrf) secrets = saved;
  } catch {}
  if (!secrets) {
    secrets = { launchTicket: token(), session: token(), csrf: token() };
    await writeFile(sessionPath, JSON.stringify(secrets), { mode: 0o600 }).catch(() => {});
  }
  const { launchTicket, session, csrf } = secrets;
  let origin;
  let host;
  const streams = new Set();

  const broadcast = (eventName, payload) => {
    const frame = (eventName ? `event: ${eventName}\n` : '') + 'data: ' + JSON.stringify(payload) + '\n\n';
    for (const stream of streams) {
      if (!stream.write(frame)) stream.destroy();
    }
  };

  runner.on('update', id => broadcast('', { id }));
  runner.on('stream', payload => broadcast('stream', payload));

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (request.headers.host !== host) return json(response, 403, { error: 'Unexpected host.' });
    const path = request.url?.split('?')[0];
    const method = request.method;
    try {
      if (method === 'GET' && Object.hasOwn(assets, path)) {
        const [name, type] = assets[path];
        const content = await readFile(new URL('../public/' + name, import.meta.url));
        response.writeHead(200, { 'Content-Type': type });
        return response.end(content);
      }
      if (method === 'POST' && request.headers.origin !== origin) {
        return json(response, 403, { error: 'Unexpected origin.' });
      }
      if (method === 'POST' && path === '/api/login') {
        const input = await body(request);
        if (!same(input.ticket, launchTicket)) {
          return json(response, 401, { error: 'Invalid launch link. Open the current launch URL printed in the terminal.' });
        }
        response.setHeader('Set-Cookie', 'command_center=' + session + '; Path=/; HttpOnly; SameSite=Strict');
        return json(response, 200, { csrf });
      }
      const cookie = request.headers.cookie
        ?.split(';')
        .map(part => part.trim())
        .find(part => part.startsWith('command_center='))
        ?.slice('command_center='.length);
      if (!same(cookie, session)) {
        return json(response, 401, { error: 'Open the launch URL printed by the server.' });
      }
      if (method === 'POST' && !same(request.headers['x-csrf-token'], csrf)) {
        return json(response, 403, { error: 'Invalid request token.' });
      }
      if (method === 'GET' && path === '/api/session') return json(response, 200, { csrf });
      if (method === 'GET' && path === '/api/providers') {
        const output = await Promise.all(
          providers.map(async name => {
            const { binary, ...status } = await discover(name);
            return status;
          }),
        );
        return json(response, 200, output);
      }
      if (method === 'GET' && path === '/api/events') {
        if (streams.size >= 16) return json(response, 429, { error: 'Too many open tabs.' });
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        streams.add(response);
        response.write('retry: 1500\ndata: {}\n\n');
        const heartbeat = setInterval(() => {
          if (!response.write(': heartbeat\n\n')) response.destroy();
        }, 15_000);
        response.on('close', () => {
          streams.delete(response);
          clearInterval(heartbeat);
        });
        return;
      }
      if (method === 'GET' && path === '/api/runs') return json(response, 200, runner.list());
      if (method === 'POST' && path === '/api/local-files') {
        const input = await body(request);
        return json(response, 200, await listLocal(input.root));
      }
      if (method === 'POST' && path === '/api/runs') {
        const input = await body(request);
        const project = await linkWorkspace(input.project);
        let localSource;
        if (input.localSource !== undefined) {
          const allowsLocalSource = ['review', 'review-revise', 'consensus'].includes(input.mode);
          if (!allowsLocalSource || !project || typeof input.localSource !== 'string' ||
              !/\.(md|markdown|txt)$/i.test(input.localSource)) {
            throw new Error('Choose a local Markdown source.');
          }
          localSource = await readLocal(project.root, input.localSource);
        }
        return json(response, 201, runner.start(input, { project, localSource }));
      }
      const route = path?.match(
        /^\/api\/runs\/([a-f\d-]{36})(?:\/(stop|retry|import|approve|resume|finalize|clarify|export|delete))?$/,
      );
      if (route) {
        const [, id, action] = route;
        if (method === 'GET' && !action) return json(response, 200, runner.get(id));
        if (method === 'POST' && action) {
          const input = await body(request);
          if (action === 'stop') {
            await runner.stop(id);
            return json(response, 200, runner.get(id));
          }
          if (action === 'approve') return json(response, 200, runner.approve(id, { slotId: input.slotId }));
          if (action === 'import') return json(response, 200, runner.import(id, input.text, { slotId: input.slotId }));
          if (action === 'retry') return json(response, 201, runner.retry(id, input.index, input.provider, input.model));
          if (action === 'resume') return json(response, 200, runner.resumeConsensus(id, input));
          if (action === 'clarify') return json(response, 200, runner.clarify(id, input));
          if (action === 'finalize') return json(response, 200, runner.finalizeConsensus(id));
          if (action === 'delete') return json(response, 200, runner.delete(id));
          if (action === 'export') {
            const run = runner.get(id);
            const targetRoot = input.root?.trim() || run.project?.root;
            if (!targetRoot) throw new Error('Enter a target project folder path to export the Markdown file.');
            if (typeof input.file !== 'string' || !input.file.trim()) {
              throw new Error('Enter a relative .md file path (for example, settled-plan.md).');
            }
            const content = resolveExportContent(run, input);
            try {
              const saved = await exportMarkdown(targetRoot, input.file, content, {
                overwrite: Boolean(input.overwrite),
              });
              return json(response, 200, saved);
            } catch (err) {
              if (err.code === 'EEXIST') {
                return json(response, 409, { error: err.message, exists: true });
              }
              throw err;
            }
          }
        }
      }
      return json(response, 404, { error: 'Route not found.' });
    } catch (error) {
      if (!response.headersSent) json(response, 400, { error: error.message });
      else response.end();
    }
  });

  const listenOn = targetPort =>
    new Promise((resolveListen, rejectListen) => {
      const onError = err => {
        server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(targetPort, '127.0.0.1');
    });

  try {
    if (port !== null) {
      await listenOn(port);
    } else {
      try {
        await listenOn(4310);
      } catch (err) {
        if (err.code === 'EADDRINUSE') await listenOn(0);
        else throw err;
      }
    }
  } catch (error) {
    runner.close();
    throw error;
  }

  host = '127.0.0.1:' + server.address().port;
  origin = 'http://' + host;
  const launchUrl = origin + '/#ticket=' + launchTicket;

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    for (const stream of streams) stream.end();
    const active = runner.active;
    const stopped = new Promise(resolve => server.close(resolve));
    if (active) {
      await runner.stop(active.id).catch(() => {});
      while (runner.active) await new Promise(resolve => setTimeout(resolve, 50));
    }
    await stopped;
    runner.close();
  }

  return { server, runner, origin, host, launchTicket, launchUrl, shutdown };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const app = await startServer();
    console.log('Open Command Center: ' + app.launchUrl);
    process.on('SIGINT', () => void app.shutdown());
    process.on('SIGTERM', () => void app.shutdown());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const maxFile = 1024 * 1024;
const allowedFile = /^(?:Dockerfile|Makefile|Procfile|Gemfile|Rakefile)|(?:\.(?:md|markdown|txt|js|mjs|cjs|jsx|ts|tsx|json|jsonc|html|css|scss|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|sql|toml|ya?ml|sh|bash|zsh|vue|svelte|astro|graphql|gql|proto|prisma|xml))$/i;
const exportableMarkdown = /\.(?:md|markdown|txt)$/i;
const excluded = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'target', 'out', '__pycache__']);
const hash = text => createHash('sha256').update(text).digest('hex');

export async function folder(input) {
  if (typeof input !== 'string' || !isAbsolute(input) || input.length > 4096) {
    throw new Error('Enter an absolute local folder path.');
  }
  const root = await realpath(input).catch(() => null);
  if (!root || !(await stat(root).catch(() => null))?.isDirectory()) {
    throw new Error('Local folder was not found.');
  }
  return root;
}

function safeParts(file, { markdownOnly = false } = {}) {
  if (typeof file !== 'string' || isAbsolute(file) || file.includes('\\') || file.length > 4096) {
    throw new Error('Choose a file inside the selected folder.');
  }
  const parts = file.split('/').filter(Boolean);
  if (!parts.length || file.startsWith('/') || file.endsWith('/') || file.includes('//')) {
    throw new Error('Choose a valid relative file path.');
  }
  const matcher = markdownOnly ? exportableMarkdown : allowedFile;
  if (parts.some(part => part === '.' || part === '..' || part.startsWith('.') || excluded.has(part) || part.includes(':')) ||
      !matcher.test(parts.at(-1))) {
    throw new Error(markdownOnly
      ? 'Export target must be a non-hidden .md, .markdown, or .txt path inside the project folder.'
      : 'File is outside the supported project files.');
  }
  return parts;
}

export async function readLocal(root, file, limit = maxFile) {
  const parts = safeParts(file);
  if (await folder(root) !== root) throw new Error('The linked folder has moved.');
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if ((await lstat(path).catch(() => null))?.isSymbolicLink()) {
      throw new Error('Symbolic links are unavailable.');
    }
  }
  const resolved = await realpath(path).catch(() => null);
  if (!resolved || relative(root, resolved) !== parts.join(sep)) {
    throw new Error('The linked file is unavailable.');
  }
  const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) {
      throw new Error('The linked file is too large or is not a regular file.');
    }
    const bytes = Buffer.alloc(Math.min(info.size + 1, limit + 1));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error('The linked file exceeds its size limit.');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } catch {
      throw new Error('Linked files must be UTF-8 text.');
    }
    return { text, hash: hash(text), name: basename(file), file };
  } finally {
    await handle.close();
  }
}

export async function gitSnapshot(root) {
  try {
    const opts = { cwd: root, timeout: 4000, maxBuffer: 512 * 1024, windowsHide: true };
    const inside = await exec('git', ['rev-parse', '--is-inside-work-tree'], opts);
    if (inside.stdout.trim() !== 'true') return null;
    const [branchRes, commitRes, statusRes] = await Promise.all([
      exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts).catch(() => ({ stdout: 'HEAD' })),
      exec('git', ['rev-parse', '--short', 'HEAD'], opts).catch(() => ({ stdout: 'uncommitted' })),
      exec('git', ['status', '--porcelain=v1', '-uall'], opts),
    ]);
    const lines = statusRes.stdout.split('\n').filter(Boolean);
    return {
      branch: branchRes.stdout.trim() || 'HEAD',
      commit: commitRes.stdout.trim() || 'uncommitted',
      dirtyCount: lines.length,
      clean: lines.length === 0,
      statusHash: hash(statusRes.stdout),
    };
  } catch {
    return null;
  }
}

async function hasJsonHooks(filePath, mode) {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.size > 256 * 1024) return true;
    const handle = await open(filePath, constants.O_RDONLY);
    try {
      const buf = Buffer.alloc(info.size);
      await handle.read(buf, 0, info.size, 0);
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') return false;
      if (mode === 'claude') {
        return Boolean(parsed.hooks && typeof parsed.hooks === 'object' && Object.keys(parsed.hooks).length > 0);
      }
      return Object.values(parsed).some(entry => entry && typeof entry === 'object' && entry.enabled !== false);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    return true;
  }
}

export async function inspectCustomizations(root) {
  const [agyWorkspaceHooks, claudeSettingsHooks, claudeLocalHooks] = await Promise.all([
    hasJsonHooks(join(root, '.agents', 'hooks.json'), 'agy'),
    hasJsonHooks(join(root, '.claude', 'settings.json'), 'claude'),
    hasJsonHooks(join(root, '.claude', 'settings.local.json'), 'claude'),
  ]);
  const warnings = [];
  if (agyWorkspaceHooks) {
    warnings.push('Workspace defines .agents/hooks.json (Antigravity live-repo mode requires explicit hook trust or scratch mode).');
  }
  if (claudeSettingsHooks || claudeLocalHooks) {
    warnings.push('Workspace defines .claude/settings*.json hooks (isolated automatically by Claude --restricted).');
  }
  return {
    agyWorkspaceHooks,
    claudeWorkspaceHooks: claudeSettingsHooks || claudeLocalHooks,
    warnings,
  };
}

export async function listLocal(input) {
  const root = await folder(input);
  const files = [];
  let visited = 0;
  let truncated = false;
  async function visit(dir, entries, depth) {
    const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of children) {
      if (++visited > 5000 || files.length >= 800) {
        truncated = true;
        return;
      }
      if (entry.name.startsWith('.') || excluded.has(entry.name) || entry.isSymbolicLink()) continue;
      const next = [...entries, entry.name];
      if (entry.isDirectory() && depth < 6) await visit(join(dir, entry.name), next, depth + 1);
      else if (entry.isFile() && allowedFile.test(entry.name)) files.push(next.join('/'));
    }
  }
  const [, git, customizations] = await Promise.all([
    visit(root, [], 0),
    gitSnapshot(root),
    inspectCustomizations(root),
  ]);
  return { root, files, truncated, git, customizations };
}

export const maxProjectFolders = 5;

// Every run's folders, primary first. Old runs only have `project`.
export function runProjects(run) {
  if (Array.isArray(run?.projects) && run.projects.length) return run.projects;
  return run?.project ? [run.project] : [];
}

// Short unique display name per folder (basename, with " (2)" suffixes on collisions).
export function folderNames(projects) {
  const seen = new Map();
  return projects.map(project => {
    const base = basename(project.root) || project.root;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count > 1 ? `${base} (${count})` : base;
  });
}

// `limits` comes from Settings -> Limits ({ referenceFilesMax, referenceContextKiB }); defaults match the built-in values.
// Links one folder. Pass `shared` ({ filesLeft, budget }) to account several folders against one total.
export async function linkWorkspace(input, limits = {}, shared) {
  const maxFiles = limits.referenceFilesMax ?? 25;
  const contextBytes = (limits.referenceContextKiB ?? 256) * 1024;
  if (!input) return undefined;
  const root = await folder(input.root);
  const accessMode = input.accessMode === 'live-readonly' ? 'live-readonly' : 'scratch';
  const allowWorkspaceHooks = Boolean(input.allowWorkspaceHooks);
  const files = input.files ?? [];
  const filesLeft = shared ? shared.filesLeft : maxFiles;
  if (!Array.isArray(files) || files.length > filesLeft) {
    throw new Error(shared
      ? `Select up to ${maxFiles} reference files in total across all folders (Settings → Limits).`
      : `Select up to ${maxFiles} reference files (Settings → Limits).`);
  }
  let budget = shared ? shared.budget : contextBytes;
  const refs = [];
  for (const file of new Set(files)) {
    const data = await readLocal(root, file, Math.min(budget, maxFile)).catch(error => {
      if (/size limit|too large/.test(error.message)) {
        throw new Error(`${error.message} Reference files may total ${contextBytes / 1024} KiB${shared ? ' across all folders' : ''} (Settings → Limits).`);
      }
      throw error;
    });
    budget -= Buffer.byteLength(data.text);
    refs.push({ file, hash: data.hash });
  }
  if (shared) {
    shared.filesLeft -= refs.length;
    shared.budget = budget;
  }
  const [git, customizations] = await Promise.all([gitSnapshot(root), inspectCustomizations(root)]);
  return { root, refs, accessMode, allowWorkspaceHooks, git, customizations };
}

// Links up to maxProjectFolders folders. Reference file count and context size are totals across all of them.
export async function linkWorkspaces(inputs, limits = {}) {
  if (!Array.isArray(inputs) || !inputs.length) return [];
  if (inputs.length > maxProjectFolders) throw new Error(`Link at most ${maxProjectFolders} folders per run.`);
  const shared = {
    filesLeft: limits.referenceFilesMax ?? 25,
    budget: (limits.referenceContextKiB ?? 256) * 1024,
  };
  const projects = [];
  for (const input of inputs) {
    const project = await linkWorkspace(input, limits, shared);
    if (projects.some(item => item.root === project.root)) throw new Error(`Folder "${project.root}" is linked twice.`);
    projects.push(project);
  }
  return projects;
}

export async function loadContext(project, { contextKiB = 256 } = {}) {
  if (!project?.refs?.length) return [];
  let budget = contextKiB * 1024;
  const parts = [];
  for (const ref of project.refs) {
    const data = await readLocal(project.root, ref.file, Math.min(budget, maxFile));
    budget -= Buffer.byteLength(data.text);
    if (data.hash !== ref.hash) {
      throw new Error(`Linked reference file "${ref.file}" changed on disk. Start a new run to use the updated version.`);
    }
    parts.push([`Local reference file ${ref.file} (sha256:${ref.hash.slice(0, 12)})`, data.text]);
  }
  return parts;
}

// Creates a missing output folder (and missing parents). The nearest existing ancestor must be a real directory.
async function ensureFolder(input) {
  if (typeof input !== 'string' || !isAbsolute(input) || input.length > 4096) {
    throw new Error('Enter an absolute local folder path.');
  }
  const target = resolve(input);
  let ancestor = target;
  while (!(await lstat(ancestor).catch(() => null))) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error('Local folder was not found.');
    ancestor = parent;
  }
  if (!(await stat(ancestor).catch(() => null))?.isDirectory()) throw new Error(`"${ancestor}" is not a directory.`);
  await mkdir(target, { recursive: true, mode: 0o755 });
  return folder(target);
}

export async function exportMarkdown(rootInput, targetFile, content, { overwrite = false, createRoot = false, maxBytes = maxFile } = {}) {
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > maxBytes) {
    throw new Error(`Artifact content must be non-empty Markdown up to ${Math.round(maxBytes / 1024)} KiB (Settings → Limits).`);
  }
  let root;
  try {
    root = await folder(rootInput);
  } catch (error) {
    if (error.message !== 'Local folder was not found.') throw error;
    if (!createRoot) {
      const err = new Error(`Folder "${rootInput}" does not exist yet.`);
      err.code = 'ENOROOT';
      throw err;
    }
    root = await ensureFolder(rootInput);
  }
  const parts = safeParts(targetFile.trim(), { markdownOnly: true });
  let currentDir = root;
  for (const dirPart of parts.slice(0, -1)) {
    currentDir = join(currentDir, dirPart);
    const info = await lstat(currentDir).catch(() => null);
    if (info?.isSymbolicLink()) throw new Error('Cannot export through a symbolic link directory.');
    if (info && !info.isDirectory()) throw new Error(`"${dirPart}" is not a directory.`);
    if (!info) await mkdir(currentDir, { mode: 0o755 });
  }
  const resolvedDir = await realpath(currentDir);
  const expectedRelDir = parts.slice(0, -1).join(sep);
  if (relative(root, resolvedDir) !== expectedRelDir) {
    throw new Error('Export target escaped the project root.');
  }
  const finalPath = join(resolvedDir, parts.at(-1));
  const existing = await lstat(finalPath).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error('Cannot overwrite a symbolic link.');
  if (existing && !existing.isFile()) throw new Error('Export target is not a regular file.');
  if (existing && !overwrite) {
    const err = new Error(`"${parts.join('/')}" already exists in the project folder.`);
    err.code = 'EEXIST';
    throw err;
  }
  const tempPath = join(dirname(finalPath), `.mba-export-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content.endsWith('\n') ? content : content + '\n', { encoding: 'utf8', mode: 0o644 });
    await rename(tempPath, finalPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  return { root, file: parts.join('/'), path: finalPath, bytes: Buffer.byteLength(content) };
}

// Reads reference files from every linked folder against one shared context budget.
// With several folders each label names its folder so agents can tell identical file names apart.
export async function loadContexts(projects, { contextKiB = 256 } = {}) {
  const list = (projects ?? []).filter(Boolean);
  if (list.length <= 1) return loadContext(list[0], { contextKiB });
  const names = folderNames(list);
  let budget = contextKiB * 1024;
  const parts = [];
  for (const [index, project] of list.entries()) {
    for (const ref of project.refs ?? []) {
      const data = await readLocal(project.root, ref.file, Math.min(budget, maxFile));
      budget -= Buffer.byteLength(data.text);
      if (data.hash !== ref.hash) {
        throw new Error(`Linked reference file "${ref.file}" in folder "${names[index]}" changed on disk. Start a new run to use the updated version.`);
      }
      parts.push([`Local reference file ${ref.file} in folder "${names[index]}" (sha256:${ref.hash.slice(0, 12)})`, data.text]);
    }
  }
  return parts;
}

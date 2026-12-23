import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const hash = data => createHash('sha256').update(data).digest('hex');
export const info = file => lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

function relative(name) {
  const rel = name.replaceAll('\\', '/');
  if (/[:\0]/u.test(rel) || rel.split('/').some(part => !part || /^\.+$/u.test(part) || /[. ]$/u.test(part))) {
    throw Error('Unsafe relative path: ' + name);
  }
  return rel;
}

export async function safeFile(root, name) {
  let file = root;
  for (const part of ['', ...relative(name).split('/')]) {
    file = path.join(file, part);
    if ((await info(file))?.isSymbolicLink()) throw Error('Unsafe junction: ' + file);
  }
  return file;
}

export async function atomicWrite(file, data, mode = undefined) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, data, { flag: 'wx', mode });
  try { await rename(tmp, file); }
  finally { await rm(tmp, { force: true }); }
}

const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
const names = list => new Set(Array.from(list, item => key(relative(item))));

export async function buildInputManifest(sourceRoot, { excludeTopDirs = [], excludePaths = [] } = {}) {
  const skip = names([...excludeTopDirs, ...excludePaths]);
  const files = [];
  if (!(await lstat(sourceRoot)).isDirectory()) throw Error('Unsafe source root');
  async function walk(prefix) {
    for (const entry of (await readdir(path.join(sourceRoot, prefix))).sort()) {
      const rel = relative(prefix + entry);
      if (skip.has(key(rel))) continue;
      const file = path.join(sourceRoot, rel);
      const st = await lstat(file);
      if (st.isDirectory()) await walk(rel + '/');
      else if (st.isFile()) {
        const bytes = await readFile(file);
        const uht = /\.h$/iu.test(rel) && /\bU(?:CLASS|STRUCT|ENUM|FUNCTION|PROPERTY)\s*\(/u.test(bytes.toString());
        files.push({ path: rel, size: bytes.length, sha256: hash(bytes), ...(uht && { uht }) });
      } else throw Error('Undeclared symlink or special file: ' + rel);
    }
  }
  await walk('');
  return { files, digest: hash(JSON.stringify(files)) };
}

function changeKind(name, before, after) {
  if (/\.(uproject|uplugin)$/iu.test(name)) return 3;
  if (/\.(Build|Target)\.cs$/iu.test(name) || before?.uht || after?.uht) return 2;
  return !after && /\.(cpp|h)$/iu.test(name) ? 2 : 1;
}

export function classifyInvalidation(prevManifest, nextManifest, prevEnv, nextEnv) {
  const levels = ['none', 'incremental', 'structural_rebuild', 'cold_rebuild'];
  if (!prevManifest || !isDeepStrictEqual(prevEnv, nextEnv) || prevEnv?.state === 'DIRTY' || nextEnv?.state === 'DIRTY') {
    return { kind: levels[3], reasons: ['missing inputs, dirty stage or environment changed'] };
  }
  if (prevManifest.digest === nextManifest.digest) return { kind: levels[0], reasons: [] };
  const index = manifest => new Map(manifest.files.map(file => [file.path, file]));
  const prev = index(prevManifest);
  const next = index(nextManifest);
  const reasons = [];
  let level = 1;
  for (const name of new Set([...prev.keys(), ...next.keys()])) {
    const before = prev.get(name);
    const after = next.get(name);
    if (before?.sha256 === after?.sha256) continue;
    level = Math.max(level, changeKind(name, before, after));
    reasons.push(name);
  }
  return { kind: levels[level], reasons };
}

async function sweep(root, tracked, skip, prefix = '') {
  for (const entry of await readdir(path.join(root, prefix))) {
    const rel = relative(prefix + entry);
    const file = path.join(root, rel);
    const st = await lstat(file);
    if (skip.has(key(rel))) continue;
    if (st.isSymbolicLink()) await unlink(file);
    else if (st.isDirectory() && !tracked.has(rel)) {
      await sweep(root, tracked, skip, rel + '/');
      if (!(await readdir(file)).length) await rm(file, { recursive: true });
    } else if (!st.isFile() || !tracked.has(rel)) await rm(file, { recursive: true });
  }
}

export async function syncWorkspaceDifferential({ sourceRoot, stageWorkspace, prevManifest = null, nextManifest,
  preserveDirs = [], mountedRelativePaths = [] }) {
  await mkdir(stageWorkspace, { recursive: true });
  if (!(await lstat(stageWorkspace)).isDirectory()) throw Error('Unsafe workspace');
  const skip = names([...preserveDirs, ...mountedRelativePaths]);
  skip.delete(key('Saved'));
  const previous = new Map((prevManifest?.files ?? []).map(file => [file.path, file.sha256]));
  const files = nextManifest.files.filter(({ path: name }) => {
    const parts = relative(name).split('/');
    return key(parts[0]) !== key('Saved') && !parts.some((_, i) => skip.has(key(parts.slice(0, i + 1).join('/'))));
  });
  await sweep(stageWorkspace, new Set(files.map(item => item.path)), skip);
  for (const { path: name, sha256 } of files) {
    const dest = await safeFile(stageWorkspace, name);
    if (previous.get(name) === sha256 && (await info(dest))?.isFile() && hash(await readFile(dest)) === sha256) continue;
    const src = await safeFile(sourceRoot, name);
    const data = await readFile(src);
    if (hash(data) !== sha256) throw Error('Source changed during sync: ' + name);
    await atomicWrite(dest, data, (await lstat(src)).mode);
  }
}

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createZip } from '../../core/zip.mjs';
import { digest, hashJson, readMaterial, within } from './library.mjs';
import { zipEntries } from './office.mjs';
import { makeEdition, createPage, dataScript, reportText } from './edition.mjs';
import { verifyInBrowser } from './browser.mjs';
import { checkLinks } from './insights.mjs';
import { checkCriteria } from './criteria.mjs';

const names = new Set([
  'index.html',
  'viewer.css',
  'viewer.js',
  'explore.js',
  'collection.js',
  'data/records.json',
  'data/sources.json',
  '说明.md',
  '核验.json',
]);
const permitted = (name) => names.has(name) || /^assets\/[a-f0-9]{64}\.(?:jpg|png|gif|webp)$/u.test(name);
const maxPackage = 384 * 1024 * 1024;
const bytes = (data) => (Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
const pathFor = (root, name) => {
  const target = path.resolve(root, name);
  if (!within(root, target) || !permitted(name)) throw Error('成果目录或文件名不合规。');
  return target;
};

export function versionDir(base, id) {
  if (!/^[\da-f-]{36}$/u.test(id)) throw Error('成果版本编号无效。');
  return path.join(base, 'editions', id);
}
async function prepare(base, id) {
  const dir = versionDir(base, id);
  for (const sub of ['assets', 'data']) {
    const folder = path.join(dir, sub);
    await mkdir(folder, { recursive: true });
    if (path.relative(folder, await realpath(folder))) throw Error('检测到输出目录重定向。');
  }
  return dir;
}
async function checkedFile(dir, entry) {
  const target = pathFor(dir, entry.name);
  const st = await lstat(target);
  if (!st.isFile() || st.nlink !== 1 || st.size !== entry.size || path.relative(target, await realpath(target))) {
    throw Error('文件类型或大小变化 · ' + entry.name);
  }
  const data = await readFile(target);
  if (digest(data) !== entry.hash) throw Error('成果内容与已核验版本不一致 · ' + entry.name);
  return data;
}

async function emit(dir, name, content, manifest) {
  const data = bytes(content);
  await writeFile(pathFor(dir, name), data, { flag: 'wx', mode: 0o600 });
  manifest.push({ name, hash: digest(data), size: data.length });
}

async function baseFiles(dir, info, view, manifest) {
  await emit(dir, 'index.html', createPage(view), manifest);
  for (const filename of ['viewer.css', 'viewer.js', 'explore.js']) {
    await emit(dir, filename, await readFile(new URL('./templates/' + filename, import.meta.url)), manifest);
  }
  await emit(dir, 'collection.js', dataScript(view), manifest);
  await emit(dir, 'data/records.json', JSON.stringify(view), manifest);
  await emit(
    dir,
    'data/sources.json',
    JSON.stringify({ hash: info.scan.digest, files: info.scan.entries, issues: view.issues }, null, 2),
    manifest,
  );
  await emit(dir, '说明.md', reportText(view), manifest);
}

export async function assemble(ctx, info, variant) {
  const { root, base, signal } = ctx;
  const uid = randomUUID();
  const dir = await prepare(base, uid);
  const view = makeEdition(info, variant),
    files = [];
  compareViews(view, ctx);
  await baseFiles(dir, info, view, files);
  const entries = new Map(info.scan.entries.map((f) => [f.id, f]));
  let size = files.reduce((s, f) => s + f.size, 0);
  for (const image of info.data.images) {
    signal.throwIfAborted();
    size += image.size;
    if (size > maxPackage) throw Error('离线包超过 384 MiB，请缩小输入范围。');
    const b = await readMaterial(root, entries.get(image.source), signal);
    await emit(dir, 'assets/' + image.hash + '.' + image.format.ext, b, files);
  }
  const candidate = {
    uid,
    id: variant,
    hash: hashJson(files),
    count: files.length,
    files,
    label: view.label,
    title: view.title,
    source: view.source,
  };
  if (ctx.job.explore) {
    const shot = path.join(dir, 'draft.png');
    await verifyInBrowser({ dir, view, files: files.map((f) => f.name), signal, shot, preview: true });
    candidate.previewHash = digest(await readFile(shot));
  }
  return candidate;
}

function sameCitation(item, original) {
  if (JSON.stringify(item.notice) !== JSON.stringify(original.notice) || (item.notice && item.image)) return false;
  return ['title', 'quote', 'source', 'row', 'year', 'sheet', 'image', 'event', 'match', 'category', 'date'].every(
    (key) => item[key] === original[key],
  );
}
function compareViews(view, ctx) {
  if (ctx.job.criteria)
    checkCriteria(ctx.job.criteria, view, { published: true, preflight: ctx.read('criteria') });
  const source = ctx.read('curate');
  const originals = new Map(source.records.map((r) => [r.id, r]));
  if (view.source !== ctx.job.source || view.records.length !== source.records.length)
    throw Error('数据总数或输入版本不符。');
  const unique = new Set();
  const images = new Set(view.images.map((i) => i.id));
  if (view.links) checkLinks(view.links, source.records);
  if (images.size !== source.images.length || source.images.some((i) => !images.has(i.id)))
    throw Error('配图与确认的资料范围不符。');
  for (const item of view.records) {
    const original = originals.get(item.id);
    if (
      !original ||
      unique.has(item.id) ||
      !sameCitation(item, original) ||
      (item.image && !images.has(item.image))
    )
      throw Error('候选记录无法回到对应来源。');
    unique.add(item.id);
  }
}

async function readCandidate(base, candidate, save = false) {
  if (hashJson(candidate.files) !== candidate.hash) throw Error('成果目录摘要已变化。');
  const dir = versionDir(base, candidate.uid);
  let view;
  const payload = [];
  for (const entry of candidate.files) {
    const b = await checkedFile(dir, entry);
    if (entry.name === 'data/records.json') view = JSON.parse(b.toString('utf8'));
    if (save) payload.push({ name: entry.name, content: b });
  }
  if (!view) throw Error('成果中没有数据清单。');
  return { dir, view, payload };
}

export async function inspectEdition(ctx, candidate) {
  const { dir, view } = await readCandidate(ctx.base, candidate);
  compareViews(view, ctx);
  const shot = path.join(dir, 'preview.png');
  const info = await verifyInBrowser({
    dir,
    view,
    files: candidate.files.map((f) => f.name),
    signal: ctx.signal,
    shot,
  });
  const previewHash = digest(await readFile(shot));
  return { ...info, passed: true, editionHash: candidate.hash, previewHash };
}

async function unpack(archive, dir, manifest) {
  const files = zipEntries(archive, () => true, maxPackage + 8 * 1024 * 1024);
  if (files.size !== manifest.length) throw Error('解包后的文件数量不匹配。');
  for (const entry of manifest) {
    const body = files.get(entry.name);
    if (!body || digest(body) !== entry.hash) throw Error('交付包内文件内容变化 · ' + entry.name);
    await writeFile(pathFor(dir, entry.name), body, { flag: 'wx', mode: 0o600 });
  }
}

export async function publishEdition(ctx, candidate, proof) {
  const { base, signal, job } = ctx;
  const { view, payload } = await readCandidate(base, candidate, true);
  compareViews(view, ctx);
  const verification = ctx.read('verify');
  if (!verification.passed || candidate.hash !== verification.editionHash)
    throw Error('验收记录与成果版本不匹配。');
  const report = Buffer.from(
    JSON.stringify(
      { runId: job.id, source: job.source, edition: candidate.hash, checks: verification, ...proof },
      null,
      2,
    ),
  );
  const files = [...candidate.files, { name: '核验.json', size: report.length, hash: digest(report) }];
  const uid = randomUUID(),
    dir = await prepare(base, uid);
  const archive = createZip([...payload, { name: '核验.json', content: report }]);
  payload.length = 0;
  const file = path.join(dir, 'delivery.zip');
  await writeFile(file, archive, { flag: 'wx', mode: 0o600, signal });
  const hash = digest(archive);
  const saved = await readFile(file, { signal });
  if (digest(saved) !== hash) throw Error('保存后的 ZIP 校验失败。');
  await unpack(saved, dir, files);
  const verified = { uid, hash: hashJson(files), files };
  await readCandidate(base, verified);
  const replay = await verifyInBrowser({
    dir,
    view,
    files: files.map((f) => f.name),
    signal,
    shot: path.join(dir, 'preview.png'),
  });
  await readCandidate(base, verified);
  const previewHash = digest(await readFile(path.join(dir, 'preview.png')));
  return {
    uid,
    hash,
    size: archive.length,
    editionHash: candidate.hash,
    manifestHash: verified.hash,
    files,
    source: job.source,
    previewHash,
    title: view.title,
    edition: view.variant,
    proofHash: proof.proofHash,
    replay,
  };
}

export async function accessCandidate(base, candidate) {
  const { dir } = await readCandidate(base, candidate);
  return path.join(dir, 'index.html');
}
export async function thumbnail(base, item) {
  if (!item.previewHash) return null;
  const file = path.join(versionDir(base, item.uid), item.version ? 'preview.png' : 'draft.png');
  const st = await lstat(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 8200000 || path.relative(file, await realpath(file)))
    throw Error('缩略图文件无效。');
  const bytes = await readFile(file);
  if (digest(bytes) !== item.previewHash) throw Error('缩略图未通过检查。');
  return 'data:image/png;base64,' + bytes.toString('base64');
}
export async function accessVersion(base, version, wantZip = false) {
  const dir = versionDir(base, version.uid);
  if (wantZip) {
    const file = path.join(dir, 'delivery.zip');
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size !== version.size ||
      path.relative(file, await realpath(file)) ||
      digest(await readFile(file)) !== version.hash
    )
      throw Error('交付包已变化，拒绝导出。');
    return file;
  }
  return accessCandidate(base, { ...version, hash: version.manifestHash });
}

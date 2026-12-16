import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { cacheName, privateName, unsafeName } from '../../runtime/git-snapshot.mjs';

const MB = 1024 * 1024;
const limits = { image: 32 * MB, table: 16 * MB, text: 8 * MB, reference: 64 * MB };
const kinds = {
  image: ['jpg', 'jpeg', 'jfif', 'webp', 'png', 'gif'],
  text: ['md', 'txt', 'docx', 'markdown'],
  table: ['xlsx', 'csv', 'tsv', 'json', 'jsonl'],
  reference: ['doc', 'pdf', 'svg', 'xls', 'pptx', 'mp4', 'wav', 'mp3', 'mov'],
};
const archiveName = /^(?:archives?|outputs?|\.?git|node_modules|build|归档|成品|参考成品|参考实现|交付物)$/iu;
const sensitive =
  /^(?:secrets?|tokens?|passwords?|keystore|service[-_]account|accounts?|cookies?|private[-_]key|keyring|desktop|settings|config)(?:[._-]|$)/iu;
export const digest = (data) => createHash('sha256').update(data).digest('hex');
export const hashJson = (obj) => digest(JSON.stringify(obj));
export const kindFor = (name) =>
  Object.keys(kinds).find((k) => kinds[k].includes(path.extname(name).slice(1).toLowerCase()));

function excluded(name) {
  return (
    !name ||
    name.startsWith('.') ||
    name.startsWith('~$') ||
    unsafeName.test(name) ||
    cacheName.test(name) ||
    privateName.test(name) ||
    sensitive.test(name)
  );
}

export function within(root, target) {
  const relative = path.relative(root, target);
  return !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
}

export async function folderIdentity(root) {
  if (!root || !path.isAbsolute(root) || path.parse(root).root === path.resolve(root))
    throw Error('请选择具体的资料文件夹。');
  const full = path.resolve(root);
  const info = await lstat(full);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(full, await realpath(full))) {
    throw Error('请选择真实文件夹，不能用链接或联接目录。');
  }
  if (archiveName.test(path.basename(full)) || excluded(path.basename(full)))
    throw Error('请选择原始输入，不能直接导入归档或受保护的目录。');
  return digest(process.platform === 'win32' ? full.toLowerCase() : full);
}

async function checkedPath(root, rel) {
  if (typeof rel !== 'string' || rel.split('/').some((n) => excluded(n) || archiveName.test(n)))
    throw Error('文件路径无效。');
  const absolute = path.resolve(root, rel);
  if (!within(root, absolute) || path.relative(absolute, await realpath(absolute)))
    throw Error('文件脱离资料目录或是链接。');
  return absolute;
}

export async function checkedRead(file, maxBytes, signal) {
  signal?.throwIfAborted();
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) throw Error('文件类型或大小发生变化。');
  const fh = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await fh.stat();
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size || stat.nlink !== 1)
      throw Error('文件已变化。');
    const bytes = Buffer.alloc(stat.size);
    let cursor = 0;
    while (cursor < stat.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await fh.read(bytes, cursor, Math.min(1 << 20, stat.size - cursor), cursor);
      if (!bytesRead) throw Error('读取时素材已变化。');
      cursor += bytesRead;
    }
    const end = await fh.stat();
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs) throw Error('读取时素材已变化。');
    return bytes;
  } finally {
    await fh.close();
  }
}

// Caller receives bytes bound to a recorded fingerprint, never a freely addressable path.
export async function readMaterial(root, entry, signal) {
  const kind = kindFor(entry.path);
  if (!kind || kind !== entry.kind) throw Error('不支持该资料类型。');
  const file = await checkedPath(root, entry.path);
  const bytes = await checkedRead(file, limits[kind], signal);
  if (bytes.length !== entry.size || digest(bytes) !== entry.hash)
    throw Error('资料自盘点后发生变化，请重新扫描。');
  return bytes;
}

async function addFile(root, rel, info, acc, signal) {
  const kind = kindFor(rel);
  const skip = (reason) => acc.ignored.push({ path: rel, reason });
  if (!info.isFile() || info.nlink !== 1) return skip('链接或特殊文件');
  if (!kind) return skip('仅登记，不导入可执行文件、网页、下载草稿或未知格式');
  if (info.size > limits[kind] || !info.size) return skip('大文件或空文件，未导入');
  if (acc.bytes + info.size > 768 * MB) throw Error('资料超过 768 MiB，请选取较小的子目录。');
  const bytes = await checkedRead(await checkedPath(root, rel), limits[kind], signal);
  const hash = digest(bytes);
  acc.bytes += bytes.length;
  acc.entries.push({ path: rel, kind, hash, size: bytes.length, id: digest(rel + '\0' + hash).slice(0, 24) });
}

export async function inventory(root, { signal, progress } = {}) {
  await folderIdentity(root);
  const acc = { entries: [], ignored: [], protectedCount: 0, bytes: 0 };
  let count = 0;
  async function visit(dir, level) {
    if (level > 24) throw Error('资料目录嵌套过深。');
    const absolute = dir ? await checkedPath(root, dir) : root;
    const names = (await readdir(absolute)).sort();
    for (const name of names) {
      signal?.throwIfAborted();
      if (++count > 12000) throw Error('资料超过 12000 项，请按子目录处理。');
      if (excluded(name)) {
        acc.protectedCount++;
        continue;
      }
      const rel = dir ? dir + '/' + name : name;
      if (archiveName.test(name)) {
        acc.ignored.push({ path: rel, reason: '参考归档或构建产物，未进入' });
        continue;
      }
      const info = await lstat(path.join(absolute, name));
      if (info.isDirectory()) await visit(rel, level + 1);
      else await addFile(root, rel, info, acc, signal);
      if (count % 32 === 0) progress?.(acc.entries.length);
    }
  }
  await visit('', 0);
  if (!acc.entries.length) throw Error('未发现可读取资料。请选择包含文档、图片或表格的原始资料目录。');
  return { ...acc, digest: hashJson(acc.entries) };
}

export function detectImage(bytes) {
  if (bytes.length < 16) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return { ext: 'png', mime: 'image/png' };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { ext: 'jpg', mime: 'image/jpeg' };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return { ext: 'webp', mime: 'image/webp' };
  if (/^GIF8[79]a$/u.test(bytes.toString('ascii', 0, 6))) return { ext: 'gif', mime: 'image/gif' };
  return null;
}

function jpegSize(bytes) {
  let pos = 2;
  while (pos + 8 < bytes.length && bytes[pos] === 255) {
    const code = bytes[pos + 1];
    if (code === 255) {
      pos++;
      continue;
    }
    const length = bytes.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > bytes.length || code === 218) break;
    if (code >= 192 && code <= 207 && ![196, 200, 204].includes(code) && length >= 7) {
      return { width: bytes.readUInt16BE(pos + 7), height: bytes.readUInt16BE(pos + 5) };
    }
    pos += length + 2;
  }
  return null;
}

function webpSize(bytes) {
  const type = bytes.toString('ascii', 12, 16);
  if (type === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  if (type === 'VP8 ') return { width: bytes.readUInt16LE(26) & 16383, height: bytes.readUInt16LE(28) & 16383 };
  if (type === 'VP8L') {
    const size = bytes.readUInt32LE(21);
    return { width: 1 + (size & 16383), height: 1 + ((size >>> 14) & 16383) };
  }
  return null;
}
export function imageSize(bytes, ext) {
  if (bytes.length < 30) return null;
  if (ext === 'jpg') return jpegSize(bytes);
  if (ext === 'webp') return webpSize(bytes);
  if (ext === 'png') return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (ext === 'gif') return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  return null;
}

export function decodeText(bytes) {
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes.includes(0)) throw Error('检测到二进制内容。');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}

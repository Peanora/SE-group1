import { crc32, inflateRawSync } from 'node:zlib';

function directory(bytes) {
  const start = Math.max(0, bytes.length - 65557);
  for (let p = bytes.length - 22; p >= start; p--) {
    if (bytes.readUInt32LE(p) !== 0x06054b50 || p + 22 + bytes.readUInt16LE(p + 20) !== bytes.length) continue;
    const count = bytes.readUInt16LE(p + 10);
    const offset = bytes.readUInt32LE(p + 16);
    if (offset + bytes.readUInt32LE(p + 12) !== p || count > 12000) break;
    return { count, offset };
  }
  throw Error('压缩包目录无效或记录过多。');
}

function member(bytes, pos, maxBytes, expected) {
  if (bytes.readUInt32LE(pos) !== 0x02014b50) throw Error('压缩包索引无效。');
  const len = bytes.readUInt16LE(pos + 28);
  const name = bytes.toString('utf8', pos + 46, pos + 46 + len);
  const next = pos + 46 + len + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
  if (!expected(name)) return { next };
  const off = bytes.readUInt32LE(pos + 42);
  const kind = bytes.readUInt16LE(pos + 10);
  const packed = bytes.readUInt32LE(pos + 20);
  const size = bytes.readUInt32LE(pos + 24);
  if (
    size > maxBytes ||
    ![0, 8].includes(kind) ||
    bytes.readUInt32LE(off) !== 0x04034b50 ||
    bytes.readUInt16LE(pos + 8) & 1
  )
    throw Error('压缩包大小、加密或压缩方式不受支持。');
  const start = off + 30 + bytes.readUInt16LE(off + 26);
  if (bytes.toString('utf8', off + 30, start) !== name) throw Error('压缩包条目不一致。');
  const cursor = start + bytes.readUInt16LE(off + 28);
  const body = bytes.subarray(cursor, cursor + packed);
  const data = kind === 8 ? inflateRawSync(body, { maxOutputLength: Math.max(1, size) }) : body;
  if (data.length !== size || crc32(data) !== bytes.readUInt32LE(pos + 16)) throw Error('压缩包条目校验失败。');
  return { name, data, next };
}

// Always read into bounded memory. Never extract a path supplied by an office document.
export function zipEntries(bytes, expected, maxBytes = 32 * 1024 * 1024) {
  const { count, offset } = directory(bytes);
  const result = new Map();
  let pos = offset;
  for (let i = 0; i < count; i++) {
    const { name, data, next } = member(bytes, pos, maxBytes, expected);
    pos = next;
    if (name === undefined) continue;
    if (result.has(name)) throw Error('压缩包内出现重名文件。');
    maxBytes -= data.length;
    result.set(name, data);
  }
  return result;
}

export function xmlText(raw) {
  const text = raw.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) throw Error('不解析含外部声明的文档。');
  return text;
}

export function unescapeXml(text) {
  const names = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  return text.replace(/&(amp|gt|lt|apos|quot|#x[\da-f]+|#\d+);/giu, (_, key) => {
    if (key[0] !== '#') return names[key];
    return String.fromCodePoint(key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1)));
  });
}

export function wordText(bytes) {
  const xml = zipEntries(bytes, (n) => n === 'word/document.xml', 48 * 1024 * 1024).get('word/document.xml');
  if (!xml) throw Error('找不到 Word 正文。');
  return Array.from(
    xmlText(xml).matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<\/w:p>|<w:(?:br|tab)\b[^>]*\/>/gu),
    (m) => (m[1] === undefined ? '\n' : unescapeXml(m[1])),
  ).join('');
}

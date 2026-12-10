import { createHash } from 'node:crypto';
import { crc32 } from '../core/zip.mjs';

const MAX_ARCHIVE = 8 * 1024 * 1024;
const MAX_SCREENSHOT_ARCHIVE_BYTES = 8 * 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(message); };
const utf8 = bytes => {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail('交付文件不是有效UTF-8文本。'); }
};

function decodeArchiveContent(name, data) {
  if (!/^delivery\/acceptance\/screenshots\/(?:e2e-failure-a\d+-r\d+-[1-4]|failure-[1-4])\.png$/u.test(name)) {
    return utf8(data);
  }
  if (data.length > 512 * 1024 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    fail('交付ZIP中的截图不是有效的有界 PNG 文件。');
  }
  return data;
}

function checkRange(start, length, limit) {
  if (!Number.isSafeInteger(start + length) || start < 0 || start + length > limit) fail('交付ZIP文件边界无效。');
}

function readDirectory(bytes) {
  const end = bytes.length - 22;
  if (bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt16LE(end + 20) !== 0
    || bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0) fail('仅支持平台生成的单卷、无附加注释ZIP。');
  const count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const centralOffset = bytes.readUInt32LE(end + 16);
  if (count < 1 || count > 200 || bytes.readUInt16LE(end + 8) !== count || centralOffset + centralSize !== end) fail('交付ZIP目录不完整或超限。');
  return { end, count, centralOffset };
}

function readCentralEntry(bytes, offset, end) {
  checkRange(offset, 46, end);
  if (bytes.readUInt32LE(offset) !== 0x02014b50 || bytes.readUInt16LE(offset + 4) !== 20 || bytes.readUInt16LE(offset + 6) !== 20
    || bytes.readUInt16LE(offset + 8) !== 0x800 || bytes.readUInt16LE(offset + 10) !== 0
    || bytes.readUInt16LE(offset + 34) !== 0 || bytes.readUInt16LE(offset + 36) !== 0 || bytes.readUInt32LE(offset + 38) !== 0) {
    fail('交付ZIP只接受平台固定的UTF-8非压缩普通文件。');
  }
  const checksum = bytes.readUInt32LE(offset + 16);
  const size = bytes.readUInt32LE(offset + 24);
  const packed = bytes.readUInt32LE(offset + 20);
  const nameLength = bytes.readUInt16LE(offset + 28);
  const extra = bytes.readUInt16LE(offset + 30);
  const comment = bytes.readUInt16LE(offset + 32);
  const local = bytes.readUInt32LE(offset + 42);
  if (size !== packed || size > 2 * 1024 * 1024 || nameLength < 1 || nameLength > 1024 || extra || comment) {
    fail('交付ZIP条目大小或格式不符。');
  }
  checkRange(offset + 46, nameLength, end);
  return { local, checksum, size, nameBytes: bytes.subarray(offset + 46, offset + 46 + nameLength) };
}

function readEntryName(nameBytes, entries) {
  const name = utf8(nameBytes);
  if (!name.isWellFormed() || name !== name.normalize('NFC') || /[\\\x00-\x1f\x7f:%]/u.test(name)
    || name.split('/').some(part => !part || part === '.' || part === '..' || part !== part.trim() || /[. ]$/u.test(part))) {
    fail('交付ZIP包含不安全路径。');
  }
  const folded = name.toUpperCase().toLowerCase();
  if ([...entries.keys()].some(key => key.toUpperCase().toLowerCase() === folded)) fail('交付ZIP包含重复或大小写混淆路径。');
  return name;
}

function readLocalEntry(bytes, { local, checksum, size, nameBytes }, centralOffset) {
  const nameLength = nameBytes.length;
  checkRange(local, 30, centralOffset);
  if (bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 4) !== 20 || bytes.readUInt16LE(local + 6) !== 0x800 || bytes.readUInt16LE(local + 8) !== 0
    || bytes.readUInt32LE(local + 14) !== checksum || bytes.readUInt32LE(local + 18) !== size || bytes.readUInt32LE(local + 22) !== size
    || bytes.readUInt16LE(local + 26) !== nameLength || bytes.readUInt16LE(local + 28) !== 0) {
    fail('交付ZIP本地条目与目录不一致。');
  }
  checkRange(local + 30, nameLength + size, centralOffset);
  if (!bytes.subarray(local + 30, local + 30 + nameLength).equals(nameBytes)) fail('交付ZIP文件名不一致。');
  const data = bytes.subarray(local + 30 + nameLength, local + 30 + nameLength + size);
  if (crc32(data) !== checksum) fail('交付ZIP内容校验失败。');
  return data;
}

function verifyLocalRanges(ranges, centralOffset) {
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges[0][0] !== 0 || ranges.at(-1)[1] !== centralOffset
    || ranges.some((entryRange, index) => index > 0 && entryRange[0] !== ranges[index - 1][1])) {
    fail('交付ZIP条目重叠或包含未归属数据。');
  }
}

export function readWebArchiveEntries(input) {
  if (!Buffer.isBuffer(input) || input.length < 22 || input.length > MAX_ARCHIVE + MAX_SCREENSHOT_ARCHIVE_BYTES) {
    fail('交付ZIP大小或文件类型无效。');
  }
  const bytes = Buffer.from(input);
  const { end, count, centralOffset } = readDirectory(bytes);
  const entries = new Map();
  const ranges = [];
  let offset = centralOffset;
  let screenshotBytes = 0;
  for (let index = 0; index < count; index += 1) {
    const entry = readCentralEntry(bytes, offset, end);
    const name = readEntryName(entry.nameBytes, entries);
    const data = readLocalEntry(bytes, entry, centralOffset);
    const content = decodeArchiveContent(name, data);
    if (Buffer.isBuffer(content)) screenshotBytes += data.length;
    if (screenshotBytes > MAX_SCREENSHOT_ARCHIVE_BYTES) fail('交付ZIP截图总量超限。');
    entries.set(name, { content, bytes: data.length, sha256: hash(data) });
    ranges.push([entry.local, entry.local + 30 + entry.nameBytes.length + data.length]);
    offset += 46 + entry.nameBytes.length;
  }
  if (offset !== end) fail('交付ZIP目录条目数量不一致。');
  if (bytes.length - screenshotBytes > MAX_ARCHIVE) fail('交付ZIP内容总量超限。');
  verifyLocalRanges(ranges, centralOffset);
  return { entries, archiveHash: hash(bytes) };
}

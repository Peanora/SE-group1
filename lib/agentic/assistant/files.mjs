import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { cacheName, privateName, unsafeName } from '../../runtime/git-snapshot.mjs';
import {
  checkedRead,
  digest,
  within,
  hashJson,
  detectImage,
  imageSize,
  decodeText,
} from '../workspace/library.mjs';
import { parseCsv, parseWorkbook } from '../workspace/tables.mjs';
import { wordText } from '../workspace/office.mjs';
import { presentationText, workbook, wordDocument } from './office.mjs';

const blocked =
  /^(?:secrets?|access[-_]tokens?|tokens?|passwords?|keystore|service[-_]account|accounts?|cookies?|private[-_]key|keyring|desktop\.json|settings|auth|config|vendor|Library|Temp|Logs|obj|bin|UserSettings|\.{1,2})(?:[._-]|$)|\.(?:kdbx|p12|pfx|jks|pem|key|keystore|sqlite|db|exe|dll|com|lnk|url|sys)$/iu;
const publicName = (name) =>
  name &&
  !name.startsWith('.') &&
  !name.startsWith('~$') &&
  !/[?*"<>|]/u.test(name) &&
  !unsafeName.test(name) &&
  !privateName.test(name) &&
  !cacheName.test(name) &&
  !blocked.test(name);
export const MAX_INPUT = 16 * 1024 * 1024;

export function safePath(name) {
  if (
    typeof name !== 'string' ||
    name.startsWith('@/') ||
    !name ||
    name.length > 360 ||
    name.split('/').length > 32 ||
    name.split('/').some((n) => !publicName(n) || n.length > 160)
  ) {
    throw Error('路径无效或受保护，请使用工作区内的相对路径。');
  }
  return name;
}

export async function workspaceId(root, base) {
  if (!root) return 'empty';
  const absolute = path.resolve(root);
  if (
    !path.isAbsolute(root) ||
    path.parse(absolute).root === absolute ||
    !publicName(path.basename(absolute)) ||
    within(base, absolute) ||
    within(absolute, base)
  )
    throw Error('请选取具体的工作文件夹，避开工作台数据目录。');
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(absolute, await realpath(absolute)))
    throw Error('工作目录不可使用链接。');
  return digest(
    JSON.stringify([process.platform === 'win32' ? absolute.toLowerCase() : absolute, stat.dev, stat.ino]),
  );
}

async function resolvePath(root, name, folder = false) {
  if (!root) throw Error('本会话尚未关联工作目录。');
  const file = name ? path.join(root, safePath(name)) : root;
  if (!within(root, file) || path.relative(file, await realpath(file)))
    throw Error('不可访问工作目录之外的文件或链接。');
  const info = await lstat(file);
  if (info.isSymbolicLink() || !(folder ? info.isDirectory() : info.isFile() && info.nlink === 1))
    throw Error('仅支持普通文件和真实目录，不访问链接。');
  return { file, info };
}

function excludedEntry(row, rel) {
  return (
    !publicName(row.name) || rel.length > 360 || row.isSymbolicLink() || (!row.isFile() && !row.isDirectory())
  );
}
export async function listSource(root, prefix = '', deep = false, signal, limit = 6000) {
  if (!root) return { entries: [], skipped: 0, truncated: false };
  const entries = [];
  let skipped = 0,
    count = 0,
    truncated = false;
  async function walk(name, level) {
    const { file } = await resolvePath(root, name, true);
    const rows = await readdir(file, { withFileTypes: true });
    const dirs = [];
    for (const row of rows.sort((a, b) => a.name.localeCompare(b.name))) {
      signal?.throwIfAborted();
      if (row.name === '.git' || row.name === '.gitignore') continue;
      if (++count > 16000 || entries.length >= limit) {
        truncated = true;
        break;
      }
      const rel = name ? name + '/' + row.name : row.name;
      if (excludedEntry(row, rel)) {
        skipped++;
        continue;
      }
      if (row.isDirectory() && deep && level < 27) dirs.push(rel);
      else entries.push({ path: rel, directory: row.isDirectory() });
    }
    for (const dir of dirs) {
      if (truncated) break;
      await walk(dir, level + 1);
    }
  }
  await walk(prefix, 0);
  return { entries, skipped, truncated };
}

export async function sourceBytes(root, name, signal) {
  try {
    const { file } = await resolvePath(root, safePath(name));
    return await checkedRead(file, MAX_INPUT, signal);
  } catch (e) {
    signal?.throwIfAborted();
    if (e.code) throw Error('无法读取文件，请核对清单中相对路径、大小和权限。');
    throw e;
  }
}

export async function inventoryView(ctx, prefix = '', deep = true, limit = 6000) {
  if (!ctx.root) return { entries: [], skipped: 0, truncated: false };
  const key = hashJson([prefix, deep, limit]);
  const record = ctx.turn.directories.find((dir) => dir.key === key);
  const snapshot = await listSource(ctx.root, prefix, deep, ctx.signal, limit).catch((e) => {
    ctx.signal?.throwIfAborted();
    if (e.code) throw Object.assign(Error('目录不可访问，请检查选取范围。'), { drift: !!record });
    throw e;
  });
  const hash = hashJson(snapshot);
  if (record && hash !== record.hash) {
    throw Object.assign(Error('参与分析的目录清单已变化，请按新版本重新执行。'), { drift: true });
  }
  if (!record && !ctx.turn.directories.some((dir) => dir.key === key))
    ctx.turn.directories.push({
      prefix,
      deep,
      limit,
      key,
      hash,
      count: snapshot.entries.length,
      truncated: snapshot.truncated,
    });
  return snapshot;
}

export const imageName = (name) => /\.(png|gif|jpe?g|jfif|webp)$/iu.test(name);
export function picture(name, bytes) {
  const detected = detectImage(bytes);
  const ext = name
    .toLowerCase()
    .split('.')
    .at(-1)
    .replace(/^(?:jpeg|jfif)$/u, 'jpg');
  const size = detected && imageSize(bytes, detected.ext);
  if (!size?.width || !size.height || detected.ext !== ext || size.width * size.height > 50000000)
    throw Error('图片头与扩展名不符、图片无效或超过 5000 万像素。');
  return { ...detected, ...size, bytes: bytes.length };
}

export function encodeFile(name, value) {
  if (Buffer.isBuffer(value) && imageName(name)) return value;
  if (/\.docx$/iu.test(name)) return wordDocument(value);
  if (/\.xlsx$/iu.test(name)) return workbook(value);
  if (/\.(?:pdf|pptx?|xls|doc|zip|mp[34]|mov|wav|gz|rar|7z)$/iu.test(name) || imageName(name))
    throw Error('不能将纯文本作为二进制文档或媒体交付。可以交付 DOCX、XLSX、文字、代码或 HTML。');
  if (typeof value !== 'string') throw Error('文字成果须提供字符串。');
  return Buffer.from(value);
}

export function decoded(name, bytes) {
  if (imageName(name)) return picture(name, bytes);
  if (/\.docx$/i.test(name)) return wordText(bytes);
  if (/\.pptx$/i.test(name)) return presentationText(bytes);
  if (/\.xlsx$/i.test(name)) return parseWorkbook(bytes).map(({ name, rows }) => ({ name, rows }));
  if (/\.(txt|md|csv|tsv)$/iu.test(name)) return decodeText(bytes);
  if (!isUtf8(bytes) || bytes.includes(0)) throw Error('二进制文件仅支持核对指纹，请使用已支持的文档或文本。');
  return bytes.toString('utf8').replace(/^\uFEFF/u, '');
}

export function rowsFor(name, text) {
  if (Array.isArray(text)) return text;
  if (/\.json$/iu.test(name)) return JSON.parse(text);
  if (/\.jsonl$/iu.test(name))
    return text
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  if (/\.(csv|tsv)$/iu.test(name)) return parseCsv(text, /\.tsv$/iu.test(name) ? '\t' : ',');
  return text;
}

export function validateFile(name, bytes) {
  safePath(name);
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw Error('每项成果必须有内容且不超过 8 MiB。');
  const text = decoded(name, bytes);
  if (imageName(name)) return { summary: '原图副本 · ' + text.width + ' × ' + text.height, mime: text.mime };
  if (/\.xlsx$/iu.test(name))
    return {
      summary: '已按单元格核对 ' + text.length + ' 张表，首表 ' + text[0].rows.length + ' 行',
      rows: text[0].rows.length,
    };
  if (typeof text === 'string' && !text.trim()) throw Error('成果为空。');
  if (/\.docx$/iu.test(name)) return { summary: 'Word 正文已回读 · ' + text.trim().length + ' 字' };
  const result = rowsFor(name, text);
  if (/\.(csv|tsv)$/iu.test(name)) {
    const width = result[0]?.length;
    if (!width || result.some((r) => r.length !== width)) throw Error('表格列数不一致。');
    return { summary: '已核对 ' + result.length + ' 行 × ' + width + ' 列', rows: result.length, columns: width };
  }
  if (/\.jsonl?$/iu.test(name))
    return { summary: '已回读并解析结构', ...(Array.isArray(result) ? { rows: result.length } : {}) };
  return { summary: '已回读 UTF-8 文本并核对摘要' };
}

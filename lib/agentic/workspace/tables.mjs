import path from 'node:path';
import { decodeText, readMaterial } from './library.mjs';
import { unescapeXml, xmlText, zipEntries } from './office.mjs';

const maxRows = 30000;
const maxColumns = 256;
function checkSize(row, rows) {
  if (row.length > maxColumns || rows.length > maxRows) throw Error('单表超过 30000 行或 256 列，请拆分。');
}

function endOfCell(c, separator) {
  return c === separator || c === '\r' || c === '\n';
}

function completeRows(rows, row, cell, quoted) {
  if (quoted) throw Error('表格有未闭合的引号。');
  if (row.length || cell) rows.push([...row, cell]);
  checkSize(rows.at(-1) ?? [], rows);
  return rows;
}

function startsNewLine(text, i) {
  return text[i] === '\r' || (text[i] === '\n' && text[i - 1] !== '\r');
}

export function parseCsv(source, separator = ',', lineNumbers = []) {
  const rows = [];
  let line = 1;
  lineNumbers.push(line);
  let row = [],
    cell = '',
    quoted = false;
  const text = source.replace(/^\uFEFF/u, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (startsNewLine(text, i)) line++;
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (quoted || !cell) quoted = !quoted;
      else cell += c;
    } else if (!quoted && endOfCell(c, separator)) {
      row.push(cell);
      cell = '';
      checkSize(row, rows);
      if (c !== separator) {
        rows.push(row);
        lineNumbers.push(line);
        row = [];
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
    } else cell += c;
  }
  return completeRows(rows, row, cell, quoted);
}

const tags = (xml) => Array.from(xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/gu), (m) => unescapeXml(m[1])).join('');
const attr = (text, name) => new RegExp('(?:^|\\s)' + name + '="([^"]*)"', 'u').exec(text)?.[1] ?? '';

function cellValue(attrs, content, strings) {
  const type = attr(attrs, 't');
  if (type === 'inlineStr') return tags(content);
  const v = content.match(/<v(?:\s[^>]*)?>([^<]*)<\/v>/u)?.[1] ?? '';
  if (type === 's' && v && strings[Number(v)] === undefined) throw Error('共享字符串索引缺失。');
  return type === 's' && v ? strings[Number(v)] : unescapeXml(v);
}

function parseRow(row, strings) {
  const cells = [];
  for (const m of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
    const ref = attr(m[1], 'r').match(/^[A-Z]+/u)?.[0] ?? '';
    const col = ref ? Array.from(ref).reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0) - 1 : cells.length;
    if (col >= maxColumns || cells.length >= maxColumns) throw Error('表格列数超出范围。');
    while (cells.length < col) cells.push('');
    cells[col] = cellValue(m[1], m[2] ?? '', strings);
  }
  return cells;
}

export function parseWorkbook(bytes) {
  const files = zipEntries(bytes, (n) => /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/u.test(n));
  const shared = xmlText(files.get('xl/sharedStrings.xml') ?? Buffer.alloc(0));
  const strings = Array.from(shared.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu), (m) => tags(m[1]));
  const sheets = [];
  let budget = 16 * 1024 * 1024;
  for (const [name, raw] of files) {
    if (!name.startsWith('xl/worksheets/')) continue;
    const rows = [],
      numbers = [];
    for (const m of xmlText(raw).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gu)) {
      const row = parseRow(m[2] ?? '', strings);
      budget -= row.reduce((sum, c) => sum + c.length + 1, 0);
      if (budget < 0) throw Error('表格展开后超出容量。');
      numbers.push(Number(attr(m[1], 'r')) || rows.length + 1);
      rows.push(row);
      checkSize(row, rows);
    }
    sheets.push({ name: path.basename(name, '.xml'), rows, numbers });
  }
  if (!sheets.length) throw Error('没有可读工作表。');
  return sheets;
}

function jsonRows(text, ext, numbers) {
  numbers.push(0);
  const doc =
    ext === '.jsonl'
      ? text.split(/\r\n?|\n/u).flatMap((line, i) => {
          if (!line.trim()) return [];
          numbers.push(i + 1);
          return [JSON.parse(line)];
        })
      : JSON.parse(text);
  const list = Array.isArray(doc) ? doc : (Object.values(doc ?? {}).find(Array.isArray) ?? [doc]);
  if (list.length > maxRows) throw Error('JSON 记录过多。');
  const keys = new Set();
  for (const obj of list) {
    if (ext === '.json') numbers.push(numbers.length);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error('只处理由对象组成的 JSON 数组。');
    for (const key of Object.keys(obj)) keys.add(key);
    if (keys.size > maxColumns) throw Error('JSON 列数过多。');
  }
  const fields = [...keys];
  return [
    fields,
    ...list.map((obj) =>
      fields.map((key) => {
        const value = Object.hasOwn(obj, key) ? obj[key] : null;
        if (value !== null && typeof value === 'object')
          throw Error('JSON 包含嵌套对象。请先展开成平铺表格，以免丢失字段。');
        return String(value ?? '');
      }),
    ),
  ];
}

function formatSheet(source, sheet) {
  const start = sheet.rows.findIndex((row) => row.some((c) => c.trim()));
  if (start < 0) throw Error('工作表没有数据。');
  const seen = new Set();
  const columns = sheet.rows[start].map((s, i) => {
    let key = s.trim().slice(0, 90) || '列' + (i + 1);
    while (seen.has(key)) key += '_';
    seen.add(key);
    return key;
  });
  const rows = [];
  for (let i = start + 1; i < sheet.rows.length; i++) {
    const cells = sheet.rows[i];
    if (!cells.some((c) => c.trim())) continue;
    if (cells.slice(columns.length).some((c) => c.trim()))
      throw Error('数据行比表头多列，请核对第 ' + (sheet.numbers?.[i] || i + 1) + ' 行。');
    rows.push({ number: sheet.numbers?.[i] || i + 1, cells: columns.map((_, j) => cells[j]?.trim() ?? '') });
  }
  return { fileId: source.id, path: source.path, name: sheet.name, columns, rows };
}

export async function readTable(root, entry, signal) {
  const data = await readMaterial(root, entry, signal);
  const ext = path.extname(entry.path).toLowerCase();
  if (ext === '.xlsx')
    return parseWorkbook(data)
      .filter((s) => s.rows.some((r) => r.some(Boolean)))
      .map((sheet) => formatSheet(entry, sheet));
  const text = decodeText(data);
  const numbers = [];
  const rows = ext.startsWith('.json')
    ? jsonRows(text, ext, numbers)
    : parseCsv(text, ext === '.tsv' ? '\t' : ',', numbers);
  return [formatSheet(entry, { name: '', rows, numbers })];
}

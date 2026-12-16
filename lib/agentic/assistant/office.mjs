import { createZip } from '../../core/zip.mjs';
import { wordText, zipEntries, xmlText, unescapeXml } from '../workspace/office.mjs';
import { parseWorkbook } from '../workspace/tables.mjs';
import { hashJson } from '../workspace/library.mjs';

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const sheetNS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const packageNS = 'http://schemas.openxmlformats.org/package/2006';
const xmlEntry = (name, body) => ({ name, content: xml + body });
const relationships = (path, entries) =>
  xmlEntry(
    path,
    '<Relationships xmlns="' +
      packageNS +
      '/relationships">' +
      entries
        .map(
          ([kind, file], i) =>
            '<Relationship Id="rId' + (i + 1) + '" Type="' + office + '/' + kind + '" Target="' + file + '"/>',
        )
        .join('') +
      '</Relationships>',
  );
function bundle(main, types, parts) {
  const declarations = Object.entries(types)
    .map(
      ([name, kind]) =>
        '<Override PartName="/' +
        name +
        '" ContentType="application/vnd.openxmlformats-officedocument.' +
        kind +
        '+xml"/>',
    )
    .join('');
  return createZip([
    xmlEntry(
      '[Content_Types].xml',
      '<Types xmlns="' +
        packageNS +
        '/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        declarations +
        '</Types>',
    ),
    relationships('_rels/.rels', [['officeDocument', main]]),
    ...parts,
  ]);
}

function escape(text) {
  if (
    typeof text !== 'string' ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(text) ||
    !text.isWellFormed()
  )
    throw Error('文档中含有非法字符。');
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;');
}

function wordParagraph(value) {
  const level = value.match(/^(#{1,3})\s+/u)?.[1].length ?? 0;
  const size = [24, 38, 30, 26][level];
  const family = level ? '黑体' : '宋体';
  const style =
    '<w:pPr>' +
    (level ? '<w:keepNext/>' : '') +
    (level
      ? '<w:spacing w:before="240" w:after="180"/>'
      : '<w:spacing w:after="100" w:line="380" w:lineRule="auto"/>') +
    (level === 1 ? '<w:jc w:val="center"/>' : '') +
    (level ? '<w:outlineLvl w:val="' + (level - 1) + '"/>' : '') +
    '</w:pPr>';
  return (
    '<w:p>' +
    style +
    '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="' +
    family +
    '"/>' +
    (level ? '<w:b/>' : '') +
    '<w:sz w:val="' +
    size +
    '"/></w:rPr><w:t xml:space="preserve">' +
    escape(value.replace(/^#{1,3}\s+/u, '')) +
    '</w:t></w:r></w:p>'
  );
}

export function wordDocument(text) {
  if (typeof text !== 'string' || text.length > 500000 || !text.trim())
    throw Error('Word 成果须提供正文，用 #、##、### 标记标题。');
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  if (lines.length > 8000) throw Error('Word 段落过多，请拆分。');
  const main = 'word/document.xml';
  const bytes = bundle(main, { [main]: 'wordprocessingml.document.main' }, [
    xmlEntry(
      main,
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        lines.map(wordParagraph).join('') +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>' +
        '</w:sectPr></w:body></w:document>',
    ),
  ]);
  if (wordText(bytes) !== lines.map((v) => v.replace(/^#{1,3}\s+/u, '') + '\n').join(''))
    throw Error('Word 回读正文与输入不符。');
  return bytes;
}

const styles =
  '<styleSheet xmlns="' +
  sheetNS +
  '">' +
  '<fonts count="2"><font><sz val="11"/><name val="微软雅黑"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="微软雅黑"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FF284B78"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFill="1" applyFont="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
function column(index) {
  let result = '';
  for (let value = index + 1; value; value = Math.floor((value - 1) / 26))
    result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
  return result;
}

function cellMarkup(value, r, c, widths) {
  if (value !== null && typeof value !== 'string' && !Number.isFinite(value))
    throw Error('单元格请填写文本、数字或 null。');
  const data = String(value ?? '');
  if (data.length > 32767) throw Error('单元格内容过长。');
  widths[c] = Math.max(widths[c], Math.min(60, data.replace(/[^\x00-\x7F]/gu, 'aa').length + 3));
  const cell = '<c r="' + column(c) + (r + 1) + '" s="' + (r === 0 ? '1' : '0') + '"';
  if (typeof value === 'number') return cell + '><v>' + value + '</v></c>';
  // Always inline text. Strings beginning with "=" cannot turn into workbook formulas.
  return cell + ' t="inlineStr"><is><t xml:space="preserve">' + escape(data) + '</t></is></c>';
}

function tableMarkup(rows) {
  if (
    !Array.isArray(rows) ||
    !Array.isArray(rows[0]) ||
    !rows[0].length ||
    rows.length > 30000 ||
    rows[0].length > 256
  )
    throw Error('工作表需要二维数组，最多 30000 行、256 列。');
  const widths = rows[0].map(() => 12);
  if (widths.length * rows.length > 100000) throw Error('请拆分过大的工作表。');
  const body = rows
    .map((row, i) => {
      if (!Array.isArray(row) || row.length !== widths.length) throw Error('工作表列数不一致。');
      return (
        '<row r="' +
        (i + 1) +
        '" ht="' +
        (i ? 20 : 27) +
        '" customHeight="1">' +
        row.map((v, j) => cellMarkup(v, i, j, widths)).join('') +
        '</row>'
      );
    })
    .join('');
  const cols = widths
    .map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>')
    .join('');
  return (
    '<worksheet xmlns="' +
    sheetNS +
    '"><sheetViews><sheetView workbookViewId="0">' +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<cols>' +
    cols +
    '</cols><sheetData>' +
    body +
    '</sheetData><autoFilter ref="A1:' +
    column(widths.length - 1) +
    rows.length +
    '"/></worksheet>'
  );
}

export function workbook(data) {
  const sheets = Array.isArray(data) ? [{ name: '数据', rows: data }] : data?.sheets;
  if (!Array.isArray(sheets) || !sheets.length || sheets.length > 16)
    throw Error('XLSX 内容请提供二维数组或 sheets 列表。');
  const main = 'xl/workbook.xml';
  const types = { [main]: 'spreadsheetml.sheet.main', 'xl/styles.xml': 'spreadsheetml.styles' };
  const seen = new Set(),
    parts = [],
    links = [];
  let size = 0;
  const list = sheets.map(({ name, rows }, i) => {
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 31 ||
      /[\\/?*:[\]]|^'|'$/u.test(name) ||
      seen.has(name.toLowerCase())
    )
      throw Error('工作表名称无效或重复。');
    seen.add(name.toLowerCase());
    const file = 'worksheets/sheet' + (i + 1) + '.xml';
    const sheet = tableMarkup(rows);
    size += Buffer.byteLength(sheet);
    if (size > 8 * 1024 * 1024) throw Error('工作簿太大，请拆分。');
    parts.push(xmlEntry('xl/' + file, sheet));
    types['xl/' + file] = 'spreadsheetml.worksheet';
    links.push(['worksheet', file]);
    return '<sheet name="' + escape(name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
  });
  const bytes = bundle(main, types, [
    xmlEntry(
      main,
      '<workbook xmlns="' +
        sheetNS +
        '" xmlns:r="' +
        office +
        '"><sheets>' +
        list.join('') +
        '</sheets></workbook>',
    ),
    relationships('xl/_rels/workbook.xml.rels', [...links, ['styles', 'styles.xml']]),
    xmlEntry('xl/styles.xml', styles),
    ...parts,
  ]);
  const values = sheets.map((s) => s.rows.map((row) => row.map((v) => String(v ?? ''))));
  if (hashJson(parseWorkbook(bytes).map((s) => s.rows)) !== hashJson(values))
    throw Error('工作簿回读数据与输入不符。');
  return bytes;
}

export function presentationText(bytes) {
  const parts = zipEntries(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/u.test(n));
  if (!parts.size) throw Error('未找到幻灯片。');
  return [...parts]
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([name, content]) => {
      const text = Array.from(xmlText(content).matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|<\/a:p>/gu), (m) =>
        m[1] === undefined ? '\n' : unescapeXml(m[1]),
      ).join('');
      return name + '\n' + text;
    })
    .join('\n');
}

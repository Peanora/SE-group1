import { posix } from 'node:path';
import { decodeText, detectImage, digest, readMaterial, imageSize } from './library.mjs';
import { mapTable, numericField, sensitive } from './schema.mjs';
import { wordText } from './office.mjs';

const leaf = (p) => p.split(/[\\/]/u).at(-1);
const stem = (p) =>
  leaf(p)
    .replace(/\.[^.]+$/u, '')
    .replace(/^(?:t[_-])?\d{1,5}[\s_.-]*/iu, '')
    .trim();
const normalized = (s) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·《》._-]/gu, '');
export function issue(kind, title, paths = [], extra = {}) {
  return {
    id: digest(JSON.stringify([kind, title, paths])).slice(0, 16),
    kind,
    title,
    paths,
    ...extra,
  };
}
const empty = () => ({ items: [], issues: [] });

function addImage(groups, entry, format) {
  if (!groups.has(entry.hash)) {
    groups.set(entry.hash, {
      id: entry.hash.slice(0, 24),
      hash: entry.hash,
      size: entry.size,
      format,
      choices: [],
    });
  }
  const title = stem(entry.path) || leaf(entry.path);
  groups.get(entry.hash).choices.push({ id: entry.id, path: entry.path, title });
}

export async function catalogImages(root, entries, signal) {
  const result = empty(),
    groups = new Map();
  for (const entry of entries.filter((e) => e.kind === 'image')) {
    const bytes = await readMaterial(root, entry, signal);
    const format = detectImage(bytes);
    const size = imageSize(bytes, format?.ext);
    if (!size?.width || !size.height) result.issues.push(issue('corrupt', '无法识别图像尺寸或格式', [entry.path]));
    else if (size.width * size.height > 80000000)
      result.issues.push(issue('corrupt', '图像超过 8000 万像素，未载入', [entry.path]));
    else addImage(groups, entry, { ...format, ...size });
  }
  for (const group of groups.values()) {
    const { choices } = group;
    const conflict = new Set(choices.map((v) => normalized(v.title))).size > 1;
    if (conflict)
      result.issues.push(
        issue(
          'conflict',
          '同一张图片有不同题名',
          choices.map((c) => c.path),
          { image: group.id },
        ),
      );
    result.items.push({
      ...group,
      conflict,
      ...{
        title: choices[0].title,
        path: choices[0].path,
        source: choices[0].id,
      },
    });
  }
  return result;
}

function missingReferences(text, names) {
  const missing = new Set();
  for (const match of text.matchAll(
    /([\p{L}\p{N}_()-]{1,120}\.(?:docx?|xlsx?|csv|tsv|pdf|json))(?![\p{L}\p{N}.])/giu,
  )) {
    if (!names.has(match[1].toLowerCase())) missing.add(match[1]);
  }
  return [...missing];
}

const yearOf = (text) => {
  const match = /(?:^|[^\d])((?:1\d|20|21)\d{2})(?!\d)/u.exec(text);
  return match ? Number(match[1]) : null;
};

export function chunks(text, max = 1200) {
  const paragraphs = text.replaceAll('\r', '').split('\n');
  const result = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const clean = paragraphs[i].trim();
    for (let start = 0; start < clean.length; start += max) {
      if (result.length >= 20000) throw Error('文档分段过多，请拆分。');
      result.push({
        line: i + 1,
        offset: start,
        text: clean.slice(start, start + max),
      });
    }
  }
  return result;
}

export async function readDocuments(root, entries, signal) {
  const result = empty();
  const names = new Set(entries.map((e) => leaf(e.path).toLowerCase()));
  for (const entry of entries) {
    if (entry.kind === 'reference') {
      result.issues.push(issue('reference', '仅登记，未解析正文', [entry.path]));
      continue;
    }
    if (entry.kind !== 'text') continue;
    const bytes = await readMaterial(root, entry, signal);
    const text = /\.docx$/iu.test(entry.path) ? wordText(bytes) : decodeText(bytes);
    const parts = chunks(text);
    const brief = /^(?:readme|需求|任务|说明)/iu.test(leaf(entry.path));
    for (const missing of missingReferences(text, names))
      result.issues.push(issue('missing', '材料提到的文件未找到 · ' + missing, [entry.path]));
    result.items.push({
      id: entry.id,
      path: entry.path,
      brief,
      parts,
      chars: text.length,
    });
  }
  return result;
}

function add(keyed, key, image) {
  if (!key) return;
  const bucket = keyed.get(key) ?? new Set();
  bucket.add(image.id);
  keyed.set(key, bucket);
}

function imageIndex(images) {
  const paths = new Map(),
    files = new Map(),
    titles = new Map();
  for (const img of images) {
    const choices = img.conflict ? [img.choices.find((c) => c.id === img.source)] : img.choices;
    for (const c of choices) {
      add(paths, c.path.toLowerCase(), img);
      add(files, leaf(c.path).toLowerCase(), img);
      add(titles, normalized(c.title), img);
    }
  }
  return { paths, files, titles };
}

// A table can name an image relative to itself or to the selected folder.
// Look up both interpretations only in the approved index. Never open a path
// from a cell or resolve competing candidates by falling back to a title.
function matchFile(index, file, source) {
  const ref = file.trim().replaceAll('\\', '/').toLowerCase();
  const byName = index.files.get(leaf(ref));
  if (!byName) return null;
  if (!/^(?:\/|[a-z][a-z0-9+.-]*:)/iu.test(ref) && (ref.includes('/') || byName.size > 1)) {
    const local = posix.join(posix.dirname(source).toLowerCase(), ref);
    const paths = ref.includes('/') ? [posix.normalize(ref), local] : [local];
    const ids = new Set(paths.flatMap((p) => [...(index.paths.get(p) ?? [])]));
    if (ids.size === 1) return { image: [...ids][0], match: '相对路径' };
  }
  if (byName.size === 1) return { image: [...byName][0], match: '文件名' };
  return {
    image: null,
    match: null,
    notice: {
      kind: 'pending',
      label: '配图待核',
      text: '存在多张同名图片，请核对表格中的相对路径。',
    },
  };
}

function matchTitle(index, names) {
  for (const name of names) {
    const found = index.titles.get(normalized(name));
    if (found?.size === 1)
      return {
        image: [...found][0],
        match: name === names[0] ? '题名候选' : '别名候选',
      };
  }
  return { image: null, match: null };
}

export function cleanValue(value) {
  return String(value ?? '')
    .replace(/\b[a-z]:[\\/][^\r\n]*|https?:\/\/\S+/giu, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/gu, '')
    .trim();
}

// Consider review metadata, never a title or a quoted passage. An affirmative
// download status cannot override a contrary attribution elsewhere in the row.
const contrary =
  /(?:不是|并非|非其|非本人|非该作者)[^。；\n]{0,24}(?:作品|所作|所绘|拍摄|原创)|(?:作者|权属|署名|归属|来源)(?:不明|有误|错误|存疑|有争议|待核)|误署|错配|误归|误标作者|\b(?:misattributed|wrong author|disputed attribution|attribution (?:unknown|disputed)|not (?:written |painted |photographed )?by)\b/iu;
const unavailable =
  /^(?:[✘×❌❎]\uFE0F?|(?:候选|图片|配图|图像|素材|下载)*(?:未确认|未核实|未找到|找不到|失败|待核实)|unconfirmed|unverified|rejected|not found|no match)[。！!]?$/iu;
const annotation =
  /备注|说明|意见|核对|校对|归属|署名|审核|状态|批注|评注|校注|^列\d+$|notes?|comment|status|review|annotation|attribution|remark|flag/iu;
function rowNotice(table, row, hasPictures) {
  let pending;
  for (const [i, column] of table.columns.entries()) {
    if (!annotation.test(column) || sensitive(column) || column === table.fields.title) continue;
    const text = cleanValue(row.cells[i]).slice(0, 300);
    if (!text) continue;
    if (contrary.test(text)) return { kind: 'attribution', label: '归属有异议', column, text };
    if (hasPictures && unavailable.test(text)) pending = { kind: 'pending', label: '素材待核', column, text };
  }
  return pending;
}

function withoutDisputed(images, records, issues) {
  const held = new Set(records.filter((r) => r.notice && r.image).map((r) => r.image));
  for (const r of records)
    if (held.has(r.image)) {
      r.notice ??= {
        kind: 'shared',
        label: '配图待核',
        text: '同一图片在其他记录中有异议。',
      };
      r.image = null;
      r.match = null;
    }
  const cautions = records.filter((r) => r.notice);
  if (cautions.length) {
    const attributed = cautions.filter((r) => r.notice.kind === 'attribution').length;
    issues.push(
      issue(
        'caution',
        attributed +
          ' 条归属有异议，' +
          (cautions.length - attributed) +
          ' 条素材待核。已排除 ' +
          held.size +
          ' 张相关图片',
        [...new Set(cautions.map((r) => r.source))],
      ),
    );
  }
  return images.filter((i) => !held.has(i.id));
}

function recordsFor(table, index) {
  const cols = Object.fromEntries(
    Object.entries(table.fields).map(([k, name]) => [k, table.columns.indexOf(name)]),
  );
  return table.rows.map((row) => {
    const value = (key) => cleanValue(row.cells[cols[key]]);
    const title = (value('title') || '记录 ' + row.number).slice(0, 160);
    const aliases = value('alias')
      .split(/[、;；]/u)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);
    const key = [table.fileId, table.name, row.number].join(':');
    const notice = rowNotice(table, row, index.files.size > 0);
    return {
      id: digest(key).slice(0, 20),
      source: table.path,
      sheet: table.name,
      row: row.number,
      title,
      year: yearOf(value('year')),
      date: value('year').slice(0, 48),
      aliases,
      event: value('event').slice(0, 80),
      category: value('category').slice(0, 60),
      quote: value('quote').slice(0, 1800),
      person: value('person').slice(0, 80),
      place: value('place').slice(0, 80),
      ...(matchFile(index, row.cells[cols.image] ?? '', table.path) ?? matchTitle(index, [title, ...aliases])),
      ...(notice ? { notice } : {}),
    };
  });
}

function fromDocuments(documents, includeBriefs) {
  const entries = [];
  for (const doc of documents.filter((d) => includeBriefs || !d.brief)) {
    let year = null;
    for (const p of doc.parts) {
      const y = yearOf(p.text.slice(0, 32));
      if (y) year = y;
      const quote = cleanValue(p.text);
      if (!quote) continue;
      entries.push({
        id: digest([doc.id, p.line, p.offset].join(':')).slice(0, 20),
        source: doc.path,
        row: p.line,
        sheet: '',
        title: quote.replace(/^#+\s*/u, '').slice(0, 42),
        quote,
        year,
        date: '',
        category: '文献片段',
        image: null,
      });
    }
  }
  return entries;
}

export function tableMetrics(table) {
  const metrics = [];
  for (let i = 0; i < table.columns.length; i++) {
    const name = table.columns[i];
    if (!numericField(name, table.fields)) continue;
    const values = table.rows.map((r) => r.cells[i]).filter(Boolean);
    if (!values.length || values.some((s) => !/^[-+]?\d+(?:\.\d+)?$/u.test(s))) continue;
    const nums = values.map(Number);
    if (!nums.every(Number.isFinite)) continue;
    const total = nums.reduce((s, n) => s + n, 0);
    if (Number.isFinite(total))
      metrics.push({
        name,
        count: nums.length,
        total,
        min: Math.min(...nums),
        max: Math.max(...nums),
        average: total / nums.length,
      });
  }
  return { ...table, metrics };
}

export function joinMaterials({
  tables = [],
  documents = empty(),
  images = empty(),
  resolutions = {},
  mappings = [],
}) {
  const approved = [],
    conflicts = [];
  for (const img of images.items) {
    if (!img.conflict) {
      approved.push(img);
      continue;
    }
    const chosen = img.choices.find((c) => c.id === resolutions[img.id]);
    if (chosen)
      approved.push({
        ...img,
        title: chosen.title,
        path: chosen.path,
        source: chosen.id,
      });
    else conflicts.push(img.id);
  }
  const index = imageIndex(approved);
  const mapped = tables.map((t) => mapTable(t, mappings));
  // A standalone README is a readable source. Beside an archive, its project
  // instructions and example dates are not evidence about the archive.
  const includeBriefs =
    !images.items.length && !mapped.length && !documents.items.some((d) => !d.brief && d.parts.length);
  const records = [
    ...mapped.flatMap((t) => recordsFor(t, index)),
    ...fromDocuments(documents.items, includeBriefs),
  ];
  if (records.length > 30000) throw Error('结构化结果超过 30000 条，请缩小本轮资料范围。');
  const issues = [...documents.issues, ...images.issues];
  const duplicate = Map.groupBy(
    records.filter((r) => r.event),
    (r) => r.event,
  );
  for (const [key, group] of duplicate) {
    if (new Set(group.map((r) => r.year).filter(Boolean)).size > 1) {
      issues.push(
        issue(
          'year',
          '同一事件年份不一致 · ' + key,
          group.map((r) => r.source + ' #' + r.row),
        ),
      );
      for (const row of group) {
        row.year = null;
        row.uncertain = true;
      }
    }
  }
  return {
    images: withoutDisputed(approved, records, issues),
    records,
    issues,
    conflicts,
    tables: mapped.map(tableMetrics),
    documents: documents.items,
  };
}

import { cleanValue } from './analysis.mjs';
import { formats } from './tickets.mjs';
import { hiddenField as redactColumn } from './schema.mjs';

const numeric = (value) => Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 });

function publicTable(table) {
  const keys = table.columns.map((k, i) => (redactColumn.test(k) ? -1 : i)).filter((i) => i >= 0);
  return {
    source: table.path,
    sheet: table.name,
    columns: keys.map((k) => table.columns[k]),
    fields: Object.fromEntries(Object.entries(table.fields ?? {}).filter(([, v]) => !redactColumn.test(v))),
    rows: table.rows.map((r) => ({
      number: r.number,
      cells: keys.map((k) => cleanValue(r.cells[k]).slice(0, 4000)),
    })),
    metrics: table.metrics.filter((m) => !redactColumn.test(m.name)),
  };
}

function openImage(img) {
  return {
    id: img.id,
    path: img.path,
    title: img.title,
    src: 'assets/' + img.hash + '.' + img.format.ext,
    size: img.size,
    hash: img.hash,
    width: img.format.width,
    height: img.format.height,
  };
}

function roleExcerpts(rows, research) {
  const facts = new Map(research.items.map((i) => [i.id, i]));
  return rows.map((row) => {
    const found = facts.get(row.id);
    if (!found) return row;
    const refs = {};
    if (!row.person && found.person && row.quote.includes(found.person)) refs.person = found.person;
    if (!row.place && found.place && row.quote.includes(found.place)) refs.place = found.place;
    return { ...row, ...refs, extracted: Object.keys(refs) };
  });
}

function orderOf(edition, research, records, variant) {
  const ordered = [...new Set([...edition.order, ...research.items.map((item) => item.id)])];
  const rest = [...records].sort((a, b) => (a.year || 9999) - (b.year || 9999));
  const all = variant === 'B' ? rest.map((r) => r.id) : [...new Set([...ordered, ...rest.map((r) => r.id)])];
  const attached = new Set(records.filter((r) => r.image).map((r) => r.id));
  return all.filter((id) => attached.has(id));
}

function materialNotes(data, selection) {
  return data.issues.map((i) => ({
    title: i.title,
    paths: i.paths,
    kind: i.kind,
    result:
      i.image && selection[i.image] && data.images.some((img) => img.id === i.image)
        ? '人工选定 · ' + data.images.find((img) => img.id === i.image)?.path
        : {
            conflict: '暂不展示，保留来源待核',
            caution: '记录留作检索和核对，含异议的候选图不展示。可用「只看待核」回查备注',
            year: '不纳入年代统计',
            reference: '仅列入清单',
            missing: '没有用未提供的内容补写结论',
            corrupt: '未收录',
          }[i.kind],
  }));
}

function introduction(kind, records, tables, images) {
  if (kind === 'report')
    return (
      '本次整理 ' +
      tables.length +
      ' 张表中的 ' +
      records.length +
      ' 条记录。查看字段分布，或按关键词回到单行资料。'
    );
  if (kind === 'reader') return '按原始段落阅读，选择片段可核对所在文件与行号。';
  if (!records.some((r) => r.year))
    return images.length
      ? '逐张浏览图片，点开查看大图和资料出处。图片与记录的对应关系请结合原件核实。'
      : '按原始记录浏览，点开条目核对出处。';
  if (images.length) return '循时间翻阅图像与记录，从中查看关联的文字片段。题名相近的配图请结合来源核实。';
  return '从记录出发，按时间和类别寻找线索。每条记录都可返回原始出处。';
}

export function makeEdition(info, variant) {
  const { edition, research, plan, data, selection, scan } = info;
  const records = roleExcerpts(data.records, research);
  const tables = data.tables.map(publicTable);
  const images = data.images.map(openImage);
  const order = orderOf(edition, research, records, variant);
  const years = records.map((r) => r.year).filter(Boolean);
  const span = years.length ? Math.min(...years) + ' — ' + Math.max(...years) : '';
  const theme = variant === 'A' ? edition.theme : edition.theme === 'plum' ? 'jade' : 'plum';
  const label =
    variant === 'A' ? formats[plan.format] : plan.format === 'gallery' && years.length ? '编年图录' : '索引优先';
  const used = new Set(records.map((r) => r.source));
  const documents = data.documents
    .filter((d) => used.has(d.path))
    .map((d) => ({
      path: d.path,
      parts: d.parts.map((p) => ({ line: p.line, text: cleanValue(p.text) })),
    }));
  return {
    title: edition.title,
    intro: edition.intro || introduction(plan.format, records, tables, images),
    kind: plan.format,
    variant,
    label,
    theme,
    order,
    span,
    records,
    images,
    tables,
    documents,
    source: scan.digest,
    issues: materialNotes(data, selection),
    links: info.links,
    charts: info.charts ?? [],
    timeline: info.timeline ?? [],
    stats: {
      entries: scan.entries.length,
      indexed: records.filter((r) => r.image).length,
      quotes: records.filter((r) => r.quote).length,
    },
  };
}

export function reportText(view) {
  const lines = [
    '# ' + view.title,
    '',
    view.intro,
    '',
    '## 收录范围',
    '',
    '来源快照 ' + view.source,
    '',
    '共 ' +
      view.records.length +
      ' 条记录，' +
      view.images.length +
      ' 张图片，' +
      view.stats.indexed +
      ' 条记录有图片候选。',
  ];
  for (const t of view.tables) {
    lines.push('', '## ' + t.source + ' ' + t.sheet, '', '表格含 ' + t.rows.length + ' 条非空数据。');
    for (const m of t.metrics)
      lines.push(
        '- ' +
          m.name +
          ' 的 ' +
          m.count +
          ' 个数值介于 ' +
          numeric(m.min) +
          ' 和 ' +
          numeric(m.max) +
          ' 之间，均值 ' +
          numeric(m.average) +
          '。',
      );
  }
  if (view.issues.length)
    lines.push('', '## 需复核的材料', '', ...view.issues.map((i) => '- ' + i.title + '。' + i.result + '。'));
  lines.push('', '## 查看方式', '', '打开 index.html 可离线浏览，data/records.json 保留结构化记录及来源。');
  return lines.join('\n');
}

export function createPage(view) {
  const title = view.title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src &#39;self&#39;; script-src &#39;self&#39;; style-src &#39;self&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;">' +
    '<title>' +
    title +
    '</title><link rel="stylesheet" href="viewer.css"></head><body class="' +
    view.theme +
    ' layout-' +
    view.variant +
    '"><main id="collection"></main><dialog id="detail" aria-label="记录与出处"></dialog>' +
    '<script src="collection.js"></script><script src="explore.js"></script><script src="viewer.js"></script></body></html>'
  );
}
export function dataScript(view) {
  return (
    'window.collectionData=JSON.parse(' + JSON.stringify(JSON.stringify(view)).replaceAll('<', '\\u003c') + ');\n'
  );
}

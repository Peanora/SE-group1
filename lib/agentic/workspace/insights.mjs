import { hiddenField } from './schema.mjs';
import { cleanValue } from './analysis.mjs';

// A mention is a search aid, never an assertion about authorship or travel.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const ignored = new Set(
  '之作 是否 一时 殷勤 先生 某某 本年 此际 今日 所作 老人 不知 兄弟 友人 余人 其间 一堂 万余 时候 内容 数据 附件 以及 特别 项目 信息 自己 我们 一个 可以 不能 没有 对于 这个 使用 已经 这样 the and for that are this from was with were'.split(
    ' ',
  ),
);
const recipient =
  /(?:^|[，。；：、\s]|应请|本年)为([\p{Script=Han}]{2,4}?)(?:（[\p{Script=Han}]{1,4}）)?(?:再)?(?:作|画|绘|书|画赠)《/gu;
const letter = /(?:^|[，。；：、\s])(?:与|致)?([\p{Script=Han}]{2,3})(?:书[：“]|致函乞)/gu;
const gift = /(?:寄赠|》赠|应)([\p{Script=Han}]{2,3})(?:之请|函请|[。，；])/gu;
const placeEnd = /(?:山|峰|峡|溪|江|湖|河|省|县|州|村|镇|郡|港|岛|湾|关|岭|城|寺|公园)$/u;
const geographic = new Set(
  '北京 上海 天津 重庆 南京 北平 桂林 西湖 新安 江南 西安 成都 武汉 宁波 广州 香港 澳门 深圳 济南 长沙 昆明 台北 西泠 苏州 杭州 漓江 长江 黄河'.split(
    ' ',
  ),
);
const ambiguous = new Set(
  '林山 春山 名山 石谷 五峰 奇峰 白山 上河 画家 青山 海山 湖山 上山 登山 游山 群山 画山 出生 回城 出山 江山 神州'.split(
    ' ',
  ),
);
function lastKey(record) {
  return [record.title, record.quote, record.place, record.person].filter(Boolean).join('\n');
}

function explicit(groups, r) {
  for (const [key, group] of [
    ['person', 'people'],
    ['place', 'places'],
  ]) {
    const value = r[key];
    if (!value) continue;
    for (const v of value.split(/[、；;,，]/u)) {
      const label = v.trim();
      if (label && label.length <= 24) groups[group].add(label);
    }
  }
  for (const expr of [recipient, letter, gift]) {
    for (const match of r.quote.matchAll(expr)) {
      if (!/^(?:本人|一人|画家|题赠|师友|友人|老人|先生|亲友|始|征|求|祝|画|作)/u.test(match[1]))
        groups.people.add(match[1]);
    }
  }
}

function topicTokens(text) {
  const words = new Set();
  for (const piece of segmenter.segment(text)) {
    if (!piece.isWordLike) continue;
    const word = piece.segment;
    if (word.length < 2 || word.length > 18 || ignored.has(word.toLowerCase())) continue;
    if (!/\p{Letter}/u.test(word) || /^[零一二三四五六七八九十百千\d余]+$/u.test(word)) continue;
    words.add(word);
  }
  return words;
}

function ranked(map, threshold = 1, max = 48) {
  return Array.from(map, ([value, refs]) => ({ value, refs: [...refs] }))
    .filter((v) => v.refs.length >= threshold)
    .sort((a, b) => b.refs.length - a.refs.length || a.value.localeCompare(b.value, 'zh'))
    .slice(0, max);
}

function append(map, word, id) {
  if (!map.has(word)) map.set(word, new Set());
  map.get(word).add(id);
}

export function textLinks(records) {
  const groups = { people: new Set(), places: new Set() };
  const terms = new Map();
  const sample = records.slice(0, 5000);
  let characters = 0,
    analyzed = 0;
  for (const r of sample) {
    const text = lastKey(r);
    characters += text.length;
    if (characters > 2500000) break;
    analyzed++;
    explicit(groups, r);
    for (const word of topicTokens(text)) {
      if (geographic.has(word) || (placeEnd.test(word) && !ambiguous.has(word))) groups.places.add(word);
      else if (terms.size < 60000 || terms.has(word)) append(terms, word, r.id);
    }
  }
  const index = (category) => {
    const all = new Map();
    const labels = [...groups[category]].slice(0, 180);
    for (const r of sample.slice(0, analyzed)) {
      const snippet = lastKey(r);
      for (const word of labels) if (snippet.includes(word)) append(all, word, r.id);
    }
    return ranked(all);
  };
  const people = index('people'),
    places = index('places');
  const known = new Set([...people, ...places].map((t) => t.value));
  const topics = ranked(terms, 2, 80)
    .filter((t) => !known.has(t.value))
    .slice(0, 36);
  return { people, places, topics, analyzed };
}

export function checkLinks(links, records) {
  const byId = new Map(records.map((r) => [r.id, r]));
  let total = 0;
  for (const entry of [...links.people, ...links.places, ...links.topics]) {
    if (!entry.value || new Set(entry.refs).size !== entry.refs.length) throw Error('线索索引重复或缺少原文。');
    for (const id of entry.refs) {
      if (!byId.has(id) || !lastKey(byId.get(id)).includes(entry.value)) throw Error('线索无法定位到原记录。');
      total++;
    }
  }
  return total;
}

function grouping(table, field) {
  const index = table.columns.indexOf(field);
  const groupIndex = table.columns.indexOf(table.fields.category);
  const fallback = table.columns.indexOf(table.fields.title ?? table.fields.year);
  const bucket = groupIndex >= 0 ? groupIndex : fallback;
  if (bucket < 0 || bucket === index) return null;
  const groups = new Map();
  for (const row of table.rows) {
    const key = cleanValue(row.cells[bucket]).slice(0, 60) || '未分类';
    const raw = row.cells[index];
    if (!raw) continue;
    const item = groups.get(key) ?? { name: key, sum: 0, count: 0 };
    item.sum += Number(raw);
    item.count++;
    groups.set(key, item);
  }
  if (!groups.size || groups.size > 250) return null;
  const items = [...groups.values()].sort((a, b) => b.sum - a.sum);
  return { column: table.columns[bucket], items };
}

export function comparisons(tables) {
  const charts = [];
  for (const t of tables) {
    for (const metric of t.metrics.filter((m) => !hiddenField.test(m.name)).slice(0, 12)) {
      const source = grouping(t, metric.name);
      if (!source) continue;
      const count = source.items.reduce((n, item) => n + item.count, 0);
      const sum = source.items.reduce((n, item) => n + item.sum, 0);
      const tolerance = Math.max(1, Math.abs(metric.total)) * 1e-9;
      if (!Number.isFinite(sum) || count !== metric.count || Math.abs(metric.total - sum) > tolerance)
        throw Error('分组对账失败，统计结果与明细不一致。');
      charts.push({ source: t.path, sheet: t.name, metric: metric.name, ...source, total: metric.total, count });
    }
  }
  return charts;
}

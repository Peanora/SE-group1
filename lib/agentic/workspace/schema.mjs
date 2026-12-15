import { readTable } from './tables.mjs';

export const hiddenField =
  /路径|哈希|密码|密钥|手机号|身份证|邮箱|电话|下载地址|图片URL|候选\d|负责人|pass(word)?|token|phone|secret|e-?mail|credential|address|api.?key|file.?path|^url$|(?:^|[_ ])(?:address|tel|ssn|hash|mobile|private)(?:$|[_ ])|[._ ]?path$/iu;
const identifier =
  /编号|序号|编码|邮编|条码|(?:^|[._ ])(?:id|code|zip|row|sku|uuid|guid|serial|numbering)(?:$|[._ ])/iu;
const operational =
  /状态|错误|异常|调试|下载|失败|日志|查询词|diagnostic|stack[_ ]?trace|error|status|debug|url/iu;
const known = {
  title:
    /^(?:标题|作品名(?:称)?|姓名|名称|题名|品名|名称中文|项目|类别名称|name|title|work|label|product|item|subject|(?:product|item|asset)[ _]name)$/iu,
  year: /^(?:日期|年份?|时代|年代|时间|出版年|创作时间|year|date|time|timestamp|created_at|published_at)$/iu,
  image: /^(?:图片路径|图像|图片|文件名|相片|照片|路径|image(?:[_ ]?(?:path|file))?|photo|path|file(?:name)?)$/iu,
  category:
    /^(?:创作类型|类别|分类|题材|类型|系列|地区|门类|城市|小组|组别|门店|地区|区域|科目|班级|国家|省份|分组|部门|category|genre|type|group|series|region|department|city)$/iu,
  quote: /原文|摘要|正文|描述|简介|说明|备注|片段|quote|excerpt|description|summary|notes?|^text$|^body$/iu,
  alias: /^(?:别名|别称|异名|alias(?:es)?)$/iu,
  event: /^(?:事件编号|事件ID|event[_ ]?id)$/iu,
  person: /^(?:人物|作者|画家|交游|艺术家|artist|author|person|people)$/iu,
  place: /^(?:地点|地名|所在地|城市|省份|地区|创作地点|place|location|city|region)$/iu,
};
const roles = ['title', 'year', 'category', 'image', 'quote', 'person', 'place', 'alias', 'event'];
export const sensitive = (name) => hiddenField.test(name);
const denied = (role, column) => hiddenField.test(column) && !(role === 'image' && known.image.test(column));
export function numericField(name, fields) {
  if (identifier.test(name) || hiddenField.test(name) || known.year.test(name)) return false;
  return !['year', 'image', 'category', 'person', 'quote', 'event', 'alias', 'title', 'place'].some(
    (k) => fields[k] === name,
  );
}

function shape(table, index) {
  const name = table.columns[index];
  const list = table.rows
    .slice(0, 400)
    .map((row) => row.cells[index])
    .filter(Boolean);
  const n = list.length || 1;
  const share = (re) => list.filter((s) => re.test(s)).length / n;
  const average = list.reduce((v, s) => v + s.length, 0) / n;
  const distinct = new Set(list).size;
  return {
    name,
    average,
    distinct,
    count: list.length,
    ratio: distinct / n,
    visible: !hiddenField.test(name) && !operational.test(name) && list.length > 0,
    date: share(/^(?:1\d|20|21)\d{2}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?(?:[ T].*)?$/u) > 0.8,
    number: share(/^[-+]?\d+(?:\.\d+)?$/u) > 0.9,
    image: share(/\.(?:jpg|jpeg|png|webp|jfif|gif)$/iu) > 0.8,
  };
}
function infer(fields, profiles) {
  const visible = profiles.filter((f) => f.visible);
  const available = () => visible.filter((f) => !Object.values(fields).includes(f.name));
  if (!fields.year) fields.year = available().find((f) => f.date)?.name;
  if (!fields.image) fields.image = available().find((f) => f.image)?.name;
  if (!fields.quote) fields.quote = available().find((f) => !f.number && f.average > 72 && f.ratio > 0.6)?.name;
  const groups = available().filter(
    (f) => !f.number && !f.date && f.average <= 32 && f.distinct >= 2 && f.ratio <= 0.6,
  );
  if (!fields.category)
    fields.category = groups.sort((a, b) => b.count - a.count || a.distinct - b.distinct)[0]?.name;
  const names = available().filter((f) => !f.number && !f.date && f.average <= 96);
  if (!fields.title)
    fields.title =
      names.sort((a, b) => b.ratio - a.ratio)[0]?.name ??
      visible.find((f) => !f.number && !f.image && !f.date)?.name;
  return Object.fromEntries(Object.entries(fields).filter(([, name]) => !!name));
}
export function inferColumns(table, override = {}) {
  const profiles = table.columns.map((_, i) => shape(table, i));
  const fields = {};
  for (const role of roles) {
    const pick = profiles.find(
      (f) => known[role].test(f.name) && !operational.test(f.name) && !denied(role, f.name),
    );
    if (pick) fields[role] = pick.name;
  }
  const suggested = infer(fields, profiles);
  for (const [role, name] of Object.entries(override)) {
    if (
      !roles.includes(role) ||
      typeof name !== 'string' ||
      (name && (!table.columns.includes(name) || denied(role, name)))
    )
      throw Error('字段对应无效或包含敏感列。');
    if (name) suggested[role] = name;
    else delete suggested[role];
  }
  return suggested;
}
export function mapTable(table, mappings = []) {
  const selected = mappings.find((s) => s.fileId === table.fileId && s.sheet === table.name);
  return { ...table, fields: inferColumns(table, selected?.fields) };
}
export async function validateMappings(root, scan, mappings = []) {
  if (!Array.isArray(mappings) || mappings.length > 64) throw Error('字段配置超出资料范围。');
  const seen = new Set(),
    sheets = new Map(),
    checked = [];
  for (const choice of mappings) {
    const entry = scan.entries.find((e) => choice?.fileId === e.id && e.kind === 'table');
    if (!entry || !choice.fields || typeof choice.fields !== 'object' || Array.isArray(choice.fields))
      throw Error('字段配置没有对应的表格。');
    if (!sheets.has(entry.id)) sheets.set(entry.id, await readTable(root, entry));
    const table = sheets.get(entry.id).find((t) => t.name === choice.sheet);
    if (!table || seen.has(table)) throw Error('工作表不存在或重复映射。');
    inferColumns(table, choice.fields);
    seen.add(table);
    checked.push({ fileId: entry.id, sheet: table.name, fields: { ...choice.fields } });
  }
  return checked;
}

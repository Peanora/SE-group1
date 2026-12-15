import { comparisons } from './insights.mjs';
import { hashJson } from './library.mjs';
import { sensitive } from './schema.mjs';

const thresholds = {
  minRows: '记录',
  minImages: '不同图片',
  minQuotes: '含摘录的记录',
};
const switches = ['timeline', 'groups'];
const allowed = new Set([...Object.keys(thresholds), ...switches, 'source', 'total']);

function collectThresholds(raw, criteria) {
  for (const key of Object.keys(thresholds)) {
    if (!Object.hasOwn(raw, key)) continue;
    if (!Number.isSafeInteger(raw[key]) || raw[key] < 1 || raw[key] > 30000)
      throw Error('最低数量须为 1 到 30000 的整数。');
    criteria[key] = raw[key];
  }
}

function requiredSource(raw) {
  const name = typeof raw.source === 'string' ? raw.source.trim().replaceAll('\\', '/') : '';
  if (
    !name ||
    name.length > 256 ||
    name.split('/').some((part) => !part || part === '.' || part === '..' || /[:\x00-\x1f]/u.test(part))
  ) {
    throw Error('请填写原始资料的文件名或相对路径。');
  }
  return name;
}

function expectedTotal(raw) {
  const name = typeof raw.total?.column === 'string' ? raw.total.column.trim() : '';
  if (
    !name ||
    name.length > 90 ||
    sensitive(name) ||
    !Number.isFinite(raw.total?.value) ||
    Math.abs(raw.total.value) > Number.MAX_SAFE_INTEGER
  ) {
    throw Error('请同时填写可公开的数值列名和预期合计。');
  }
  return { column: name, value: raw.total.value };
}

// Only explicit user input can set acceptance criteria. Do not ask a producer
// to choose thresholds after it has seen the records it will be graded on.
export function userCriteria(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((k) => !allowed.has(k))) {
    throw Error('验收条件包含未支持的项目。');
  }
  const criteria = {};
  collectThresholds(raw, criteria);
  for (const key of switches) {
    if (!Object.hasOwn(raw, key)) continue;
    if (typeof raw[key] !== 'boolean') throw Error('验收选项无效。');
    if (raw[key]) criteria[key] = true;
  }
  if (Object.hasOwn(raw, 'source')) criteria.source = requiredSource(raw);
  if (Object.hasOwn(raw, 'total')) criteria.total = expectedTotal(raw);
  return Object.keys(criteria).length ? criteria : undefined;
}

function hasSource(data, name) {
  const paths = new Set([...data.records.map((r) => r.source), ...data.images.map((i) => i.path)]);
  const found = [...paths].filter((p) => p === name || (!name.includes('/') && p.split('/').at(-1) === name));
  return found.length === 1 ? '已收录' : found.length ? '同名来源不唯一' : '未进入记录或图像';
}

function checkTotal(data, { column, value }) {
  const label = '「' + column + '」合计';
  const tables = data.tables.filter((t) => t.columns.includes(column));
  if (tables.length !== 1)
    return { label, expected: value, actual: tables.length ? '多表同名' : '没有此列', passed: false };
  const table = tables[0],
    index = table.columns.indexOf(column);
  const cells = table.rows.map((row) => row.cells[index]).filter((v) => v !== '');
  const sum = cells.reduce((n, v) => n + Number(v), 0);
  const computed = table.metrics.find((m) => m.name === column);
  if (!computed || !Number.isFinite(sum) || computed.count !== cells.length || computed.total !== sum) {
    return { label, expected: value, actual: '缺少有效指标或与明细不一致', passed: false };
  }
  const tolerance = Math.min(1e-7, Number.EPSILON * 16 * Math.max(1, Math.abs(value)));
  return { label, expected: value, actual: sum, passed: Math.abs(sum - value) <= tolerance };
}

function comparable(data, charts) {
  return charts.some(
    (chart) =>
      chart.items.length > 1 &&
      data.tables.some(
        (t) =>
          (t.path ?? t.source) === chart.source &&
          (t.name ?? t.sheet) === chart.sheet &&
          t.fields.category === chart.column,
      ),
  );
}

function conditions(criteria, data, published) {
  const result = [];
  const counts = {
    minRows: data.records.length,
    minImages: data.images.length,
    minQuotes: data.records.filter((r) => r.quote).length,
  };
  for (const [key, label] of Object.entries(thresholds)) {
    const n = criteria[key];
    if (n) result.push({ label, expected: '至少 ' + n, actual: counts[key], passed: counts[key] >= n });
  }
  if (criteria.source) {
    const actual = hasSource(data, criteria.source);
    result.push({ label: criteria.source, expected: '已收录', actual, passed: actual === '已收录' });
  }
  if (criteria.total) result.push(checkTotal(data, criteria.total));
  if (criteria.timeline) {
    const years = published
      ? data.timeline.map((x) => x.year)
      : data.records.filter((r) => !r.uncertain).map((r) => r.year);
    const count = new Set(years.filter(Boolean)).size;
    result.push({ label: '按年浏览', expected: '至少 2 个有效年份', actual: count, passed: count >= 2 });
  }
  if (criteria.groups) {
    const ok = comparable(data, published ? data.charts : comparisons(data.tables));
    result.push({
      label: '分组比较',
      expected: '同一指标有两组数据',
      actual: ok ? '已满足' : '缺少分组或指标',
      passed: ok,
    });
  }
  return result;
}

export function checkCriteria(criteria, data, { published = false, preflight } = {}) {
  const checks = conditions(criteria, data, published);
  const failed = checks.filter((item) => !item.passed);
  if (failed.length) {
    const message = failed.map((r) => r.label + '需' + r.expected + '，实际为' + r.actual).join('。');
    throw Object.assign(Error('验收条件未满足。' + message + '。'), { code: 'criteria_failed', checks });
  }
  if (published && hashJson(checks) !== hashJson(preflight)) throw Error('成品与启动时核对的验收结果不一致。');
  return checks;
}

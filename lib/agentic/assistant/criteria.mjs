import { isDeepStrictEqual } from 'node:util';
import { digest } from '../workspace/library.mjs';
import { safePath, rowsFor, decoded, sourceBytes } from './files.mjs';
import { bytesFor } from './artifacts.mjs';
import { languageFor, argumentsFor } from './programs.mjs';

function field(value, limit = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw Error('验收条件需要简短、完整的文本。');
  return value.trim();
}
function original(ref) {
  if (typeof ref !== 'string') throw Error('验收输入需要指定原材料。');
  safePath(ref.replace(/^attachment:/u, ''));
  return ref;
}

function examples(cases) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 8)
    throw Error('每个程序需要 1 至 8 组输入与预期输出。');
  return cases.map((sample) => {
    const { stdin = '', stdout, args = [] } = sample ?? {};
    if (![stdin, stdout].every((s) => typeof s === 'string' && s.length <= 8000))
      throw Error('每组程序用例请填写标准输入和预期输出。');
    return { stdin, stdout, args: argumentsFor(args) };
  });
}

function testFor(item) {
  const test = original(item.test);
  if (!languageFor(test)) throw Error('请选择 Node 或 Python 的原始测试文件。');
  if (test.replace(/^attachment:/u, '').toLowerCase() === item.path.toLowerCase())
    throw Error('测试文件与被测程序必须分开。');
  return test;
}

export function validateTestAttachments(attachments, options) {
  for (const file of attachments) {
    if (!file.acceptance) continue;
    if (options.readOnly) throw Error('只读分析没有交付文件，无法启用验收附件。');
    if (!options.execute) throw Error('请允许运行程序和测试，或取消附件的「用作验收」。');
    if (!languageFor(file.path)) throw Error('验收附件需要 Node 或 Python 测试文件。');
  }
}

function structured(rule) {
  if (
    !Array.isArray(rule.keys) ||
    rule.keys.length > 20 ||
    rule.keys.some((k) => typeof k !== 'string' || k.length > 180) ||
    !Object.hasOwn(rule, 'equals') ||
    rule.equals === undefined ||
    JSON.stringify(rule.equals).length > 12000
  )
    throw Error('JSON 验收请提供字段数组和预期值。');
  return { keys: rule.keys, equals: rule.equals };
}

export function extraCriteria(item, execute) {
  const spec = {};
  if (item.cases != null || item.test != null) {
    if (!languageFor(item.path) || !execute)
      throw Error('需要允许在临时副本中运行程序，并指定 JS、TS 或 Python 文件。');
    if (item.cases != null) spec.cases = examples(item.cases);
    if (item.test != null) spec.test = testFor(item);
  }
  if (item.reconcile != null) {
    const { source, column, target, groupBy, targetGroup } = item.reconcile;
    spec.reconcile = { source: original(source), column: field(column), target: field(target ?? column) };
    if (groupBy !== undefined || targetGroup !== undefined) {
      spec.reconcile.groupBy = field(groupBy);
      spec.reconcile.targetGroup = field(targetGroup ?? groupBy);
    }
  }
  if (item.json != null) {
    if (!/\.json$/iu.test(item.path)) throw Error('字段比对适用于 JSON 成果。');
    spec.json = structured(item.json);
  }
  return spec;
}

export function totalFor(table, column) {
  if (!Array.isArray(table) || !Array.isArray(table[0])) throw Error('需要带表头的表格。');
  const index = table[0].indexOf(column);
  if (index < 0 || table[0].lastIndexOf(column) !== index) throw Error('合计列缺失或重复。');
  const result = table.slice(1).reduce((n, row) => {
    if (!Array.isArray(row)) return NaN;
    const value = row[index];
    if (typeof value === 'number') return n + value;
    return n + (typeof value === 'string' && value.trim() ? Number(value) : NaN);
  }, 0);
  if (!Number.isFinite(result)) throw Error('表格包含空白或非数值，无法计算合计。');
  return result;
}

function groupTotals(table, by, column, unique) {
  const key = table[0].indexOf(by),
    value = table[0].indexOf(column);
  if (key < 0 || table[0].lastIndexOf(by) !== key || key === value)
    throw Error('分组字段缺失、重复或与合计列相同。');
  const totals = new Map();
  for (const row of table.slice(1)) {
    const name = String(row[key] ?? '').trim();
    if (!name) throw Error('分组名称不能为空。');
    if (unique && totals.has(name)) throw Error('成果出现重复分组 · ' + name.slice(0, 100));
    const sum = (totals.get(name) ?? 0) + Number(row[value]);
    if (!Number.isFinite(sum)) throw Error('分组合计超出范围。');
    totals.set(name, sum);
  }
  return totals;
}
function compareGroups(input, table, rule) {
  if (!rule.groupBy) return '';
  const expected = groupTotals(input, rule.groupBy, rule.column, false);
  const actual = groupTotals(table, rule.targetGroup, rule.target, true);
  for (const [key, total] of expected) {
    if (!actual.has(key) || Math.abs(actual.get(key) - total) > 1e-8)
      throw Error(
        '分组 ' +
          key.slice(0, 100) +
          ' 对账不符，原表合计 ' +
          total +
          '，成果 ' +
          (actual.get(key) ?? '缺失') +
          '。',
      );
  }
  if (actual.size !== expected.size) throw Error('成果包含原表中不存在的分组。');
  return '，按 ' + rule.groupBy + ' 核对 ' + expected.size + ' 组';
}
export async function reconcile(ctx, table, rule) {
  const match = extraCriteria({ reconcile: rule }).reconcile;
  const { source, column, target } = match;
  const raw = decoded(source, await bytesFor(ctx, source));
  const input = /\.xlsx$/iu.test(source) ? raw[0].rows : rowsFor(source, raw);
  const expected = totalFor(input, column);
  const actual = totalFor(table, target);
  if (Math.abs(expected - actual) > 1e-8)
    throw Error('原表 ' + column + ' 合计 ' + expected + '，成果 ' + target + ' 合计 ' + actual + '，对账不符。');
  return source + ' 的 ' + column + ' 与 ' + target + ' 合计一致 · ' + actual + compareGroups(input, table, match);
}

export function jsonCheck(value, rule) {
  const { keys, equals } = structured(rule);
  let cursor = value;
  for (const key of keys) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, key)) throw Error('缺少 JSON 字段 ' + key);
    cursor = cursor[key];
  }
  const field = keys.join('.') || '完整内容';
  if (!isDeepStrictEqual(cursor, equals))
    throw Error('JSON ' + field + ' 与预期不符，实际 ' + JSON.stringify(cursor).slice(0, 160));
  return 'JSON ' + field + ' 与预期一致';
}
export async function pinOracles(root, required, attachments) {
  const refs = required.flatMap((spec) => [spec.test, spec.reconcile?.source]).filter(Boolean);
  const pinned = [];
  for (const ref of new Set(refs)) {
    if (ref.startsWith('attachment:')) {
      const attachment = attachments.find((f) => f.path === ref.slice('attachment:'.length));
      if (!attachment) throw Error('验收附件必须随本轮一同提交。');
    } else {
      const bytes = await sourceBytes(root, ref);
      pinned.push({ path: ref, hash: digest(bytes), size: bytes.length });
    }
  }
  return pinned;
}

import { Plus, Trash2 } from 'lucide-react';

export type Criterion = {
  file: string;
  contains: string;
  rows: string;
  column: string;
  sum: string;
  click: string;
  appears: string;
  stdin: string;
  stdout: string;
  test: string;
  source: string;
  originColumn: string;
  resultColumn: string;
  groupBy: string;
  targetGroup: string;
  jsonKey: string;
  expected: string;
};
export const emptyCriterion = (): Criterion => ({
  file: '',
  contains: '',
  rows: '',
  column: '',
  sum: '',
  click: '',
  appears: '',
  stdin: '',
  stdout: '',
  test: '',
  source: '',
  originColumn: '',
  resultColumn: '',
  groupBy: '',
  targetGroup: '',
  jsonKey: '',
  expected: '',
});
const page = (file: string) => /\.html?$/iu.test(file.trim());

const program = (file: string) => /\.(?:py|[cm]?[jt]s)$/iu.test(file.trim());
const table = (file: string) => /\.(?:xlsx|csv|tsv)$/iu.test(file.trim());
const jsonFile = (file: string) => /\.json$/iu.test(file.trim());
function expectedValue(value: string) {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function extra(row: Criterion) {
  if (program(row.file))
    return {
      ...(row.test.trim() ? { test: row.test.trim() } : {}),
      ...(row.stdin || row.stdout ? { cases: [{ stdin: row.stdin, stdout: row.stdout }] } : {}),
    };
  if (table(row.file) && (row.source || row.originColumn || row.resultColumn || row.groupBy || row.targetGroup))
    return {
      reconcile: {
        source: row.source.trim(),
        column: row.originColumn.trim(),
        target: row.resultColumn.trim() || row.originColumn.trim(),
        ...(row.groupBy || row.targetGroup
          ? { groupBy: row.groupBy.trim(), targetGroup: row.targetGroup.trim() || row.groupBy.trim() }
          : {}),
      },
    };
  if (jsonFile(row.file) && (row.expected || row.jsonKey))
    return {
      json: { keys: row.jsonKey.trim() ? row.jsonKey.trim().split('.') : [], equals: expectedValue(row.expected) },
    };
  return {};
}
export function requirements(items: Criterion[]) {
  return items
    .filter((row) => row.file.trim())
    .map(({ file, contains, rows, column, sum, click, appears }, i, selected) => ({
      ...extra(selected[i]),
      path: file.trim(),
      contains,
      ...(!page(file) && !program(file) && rows ? { rows: Number(rows) } : {}),
      ...(!page(file) && !program(file) && (column || sum)
        ? { sum: { column: column.trim(), value: sum ? Number(sum) : null } }
        : {}),
      ...(page(file) && (click || appears)
        ? { interaction: { click: click.trim(), appears: appears.trim() } }
        : {}),
    }));
}

export function Criteria({ items, change }: { items: Criterion[]; change: (value: Criterion[]) => void }) {
  function update(i: number, key: keyof Criterion, value: string) {
    change(items.map((row, n) => (n === i ? { ...row, [key]: value } : row)));
  }
  return (
    <details className="agentAccept">
      <summary>
        指定验收条件（可选）
        {items.some((item) => item.file.trim()) ? ' · ' + requirements(items).length + ' 项' : ''}
      </summary>
      {items.map((row, i) => (
        <div className="grantCriteria" key={i}>
          <div className="grantGrid">
            <label>
              必须交付的文件
              <input
                placeholder="如 统计.csv 或 index.html"
                value={row.file}
                onChange={(e) => update(i, 'file', e.target.value)}
              />
            </label>
            <label>
              必须包含
              <input
                disabled={!row.file.trim()}
                value={row.contains}
                onChange={(e) => update(i, 'contains', e.target.value)}
              />
            </label>
            {page(row.file) ? (
              <>
                <label>
                  点击的文字
                  <input
                    value={row.click}
                    placeholder="如 展开"
                    onChange={(e) => update(i, 'click', e.target.value)}
                  />
                </label>
                <label>
                  点击后新出现的文字
                  <input
                    value={row.appears}
                    placeholder="如 23 条记录"
                    onChange={(e) => update(i, 'appears', e.target.value)}
                  />
                </label>
              </>
            ) : program(row.file) ? (
              <>
                <label>
                  标准输入
                  <textarea
                    rows={2}
                    placeholder="可留空"
                    value={row.stdin}
                    onChange={(e) => update(i, 'stdin', e.target.value)}
                  />
                </label>
                <label>
                  预期输出
                  <textarea
                    rows={2}
                    placeholder="忽略末尾一次换行"
                    value={row.stdout}
                    onChange={(e) => update(i, 'stdout', e.target.value)}
                  />
                </label>
                <label className="wideRule">
                  原始测试文件（可选）
                  <input
                    placeholder="如 tests/total.test.mjs 或 attachment:test_total.py"
                    value={row.test}
                    onChange={(e) => update(i, 'test', e.target.value)}
                  />
                </label>
              </>
            ) : (
              <>
                <label>
                  总行数（含表头）
                  <input
                    type="number"
                    min="0"
                    disabled={!row.file.trim()}
                    value={row.rows}
                    onChange={(e) => update(i, 'rows', e.target.value)}
                  />
                </label>
                <label>
                  合计列名
                  <input
                    disabled={!row.file.trim()}
                    value={row.column}
                    onChange={(e) => update(i, 'column', e.target.value)}
                  />
                </label>
                <label>
                  预期合计
                  <input
                    type="number"
                    disabled={!row.file.trim()}
                    value={row.sum}
                    onChange={(e) => update(i, 'sum', e.target.value)}
                  />
                </label>
              </>
            )}
            {table(row.file) && (
              <>
                <label className="wideRule">
                  与原表对账（可选）
                  <input
                    placeholder="如 原始记录.csv"
                    value={row.source}
                    onChange={(e) => update(i, 'source', e.target.value)}
                  />
                </label>
                <label>
                  原表合计列
                  <input value={row.originColumn} onChange={(e) => update(i, 'originColumn', e.target.value)} />
                </label>
                <label>
                  成果合计列
                  <input
                    placeholder="留空时使用同名列"
                    value={row.resultColumn}
                    onChange={(e) => update(i, 'resultColumn', e.target.value)}
                  />
                </label>
                <label>
                  分组列（可选）
                  <input
                    placeholder="如 部门"
                    value={row.groupBy}
                    onChange={(e) => update(i, 'groupBy', e.target.value)}
                  />
                </label>
                <label>
                  成果分组列
                  <input
                    disabled={!row.groupBy.trim()}
                    placeholder="同名可留空，每组一行"
                    value={row.targetGroup}
                    onChange={(e) => update(i, 'targetGroup', e.target.value)}
                  />
                </label>
              </>
            )}
            {jsonFile(row.file) && (
              <>
                <label>
                  JSON 字段
                  <input
                    placeholder="如 result.count"
                    value={row.jsonKey}
                    onChange={(e) => update(i, 'jsonKey', e.target.value)}
                  />
                </label>
                <label>
                  预期值
                  <input
                    placeholder="如 42 或 true"
                    value={row.expected}
                    onChange={(e) => update(i, 'expected', e.target.value)}
                  />
                </label>
              </>
            )}
          </div>
          {items.length > 1 && (
            <button onClick={() => change(items.filter((_, j) => j !== i))}>
              <Trash2 />
              移除此项
            </button>
          )}
        </div>
      ))}
      {items.length < 12 && (
        <button disabled={!items.at(-1)?.file.trim()} onClick={() => change([...items, emptyCriterion()])}>
          <Plus />
          添加验收条件
        </button>
      )}
    </details>
  );
}

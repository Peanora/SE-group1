import { Plus, Trash2 } from 'lucide-react';

export type Criterion = {
  file: string;
  contains: string;
  rows: string;
  column: string;
  sum: string;
  click: string;
  appears: string;
};
export const emptyCriterion = (): Criterion => ({
  file: '',
  contains: '',
  rows: '',
  column: '',
  sum: '',
  click: '',
  appears: '',
});
const page = (file: string) => /\.html?$/iu.test(file.trim());

export function requirements(items: Criterion[]) {
  return items
    .filter((row) => row.file.trim())
    .map(({ file, contains, rows, column, sum, click, appears }) => ({
      path: file.trim(),
      contains,
      ...(!page(file) && rows ? { rows: Number(rows) } : {}),
      ...(!page(file) && (column || sum)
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

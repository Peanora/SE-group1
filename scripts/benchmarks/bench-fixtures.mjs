import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export async function initGitRepo(dir) {
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'bench@taskflow.local'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Taskflow Bench'], { cwd: dir });
  await execFileAsync('git', ['add', '-A'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'chore: initial baseline'], { cwd: dir });
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

export async function scaffoldBenchB(dir) {
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'tests'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'bench-b-expense-ledger',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2) + '\n', 'utf8');

  await writeFile(path.join(dir, 'src', 'ledger.mjs'), [
    'export function createLedger(initial = []) {',
    '  const entries = [...initial];',
    '  return {',
    '    addEntry(entry) {',
    '      if (!entry || !entry.id || typeof entry.amount !== "number" || !Number.isFinite(entry.amount)) {',
    '        throw new Error("Invalid ledger entry");',
    '      }',
    '      entries.push({ ...entry });',
    '      return entry;',
    '    },',
    '    listEntries() {',
    '      return entries.map(e => ({ ...e }));',
    '    },',
    '    totalAmount() {',
    '      return entries.reduce((sum, e) => sum + e.amount, 0);',
    '    },',
    '  };',
    '}',
  ].join('\n') + '\n', 'utf8');

  await writeFile(path.join(dir, 'src', 'filter.mjs'), [
    'export function filterByCategory(entries, category) {',
    '  return (entries || []).filter(e => e.category === category);',
    '}',
  ].join('\n') + '\n', 'utf8');

  await writeFile(path.join(dir, 'src', 'report.mjs'), [
    'export function formatTotal(amount) {',
    '  return Number(amount || 0).toFixed(2);',
    '}',
  ].join('\n') + '\n', 'utf8');

  await writeFile(path.join(dir, 'tests', 'ledger.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { createLedger } from '../src/ledger.mjs';",
    "import { filterByCategory } from '../src/filter.mjs';",
    "import { formatTotal } from '../src/report.mjs';",
    '',
    "test('baseline ledger adds and filters entries', () => {",
    "  const ledger = createLedger();",
    "  ledger.addEntry({ id: 'E1', category: 'food', amount: 12, date: '2026-01-05' });",
    "  ledger.addEntry({ id: 'E2', category: 'travel', amount: 8, date: '2026-01-06' });",
    "  assert.equal(ledger.listEntries().length, 2);",
    "  assert.equal(filterByCategory(ledger.listEntries(), 'food').length, 1);",
    "  assert.equal(formatTotal(ledger.totalAmount()), '20.00');",
    '});',
  ].join('\n') + '\n', 'utf8');

  const commit = await initGitRepo(dir);
  const requirements = [
    '对现有 Node.js 记账仓库（src/ledger.mjs、src/filter.mjs、src/report.mjs、tests/ledger.test.mjs）做以下修复与增量开发：',
    '1. 修复 src/ledger.mjs 中的两处缺陷：',
    '   - totalAmount() 存在浮点精度误差（如 0.1 + 0.2 = 0.30000000000000004），改为按整数分（Math.round(amount * 100)）汇总后返回精确到两位小数的数值（如 0.3）；',
    '   - addEntry(entry) 遇到重复的 entry.id 时必须抛出 Error（拒绝重复入账）。',
    '2. 在 src/filter.mjs 新增导出函数 filterByDateRange(entries, fromDate, toDate)：',
    '   - 按 YYYY-MM-DD 字符串闭区间 [fromDate, toDate] 筛选；',
    '   - 若 fromDate 或 toDate 格式不是合法 YYYY-MM-DD 或 fromDate > toDate，抛出 Error。',
    '3. 在 src/report.mjs 新增导出函数 summarizeByCategory(entries)：',
    '   - 按 category 分组统计，返回按 category 字母升序排列的数组，每项为 { category, count, total }，其中 total 使用整数分汇总返回精确数值（如 0.3）。',
    '4. 保留全部既有导出和基线测试，并在 tests/ledger.test.mjs 补充单元测试，确保 npm test 全绿。',
  ].join('\n');
  return { commit, requirements };
}

export async function scaffoldBenchC(dir) {
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'tests'), { recursive: true });
  await writeFile(path.join(dir, 'pyproject.toml'), [
    '[project]',
    'name = "csvclean"',
    'version = "0.1.0"',
    'requires-python = ">=3.11"',
  ].join('\n') + '\n', 'utf8');
  await writeFile(path.join(dir, '.taskflow', 'project.json').replace(/\\.taskflow.*/u, 'README.md'),
    '# csvclean\nPython 3 standard-library CSV inspection, filtering, and numeric stats CLI.\n', 'utf8');
  await writeFile(path.join(dir, 'src', '__init__.py'), '', 'utf8');
  await writeFile(path.join(dir, 'src', 'csvclean.py'), [
    'import sys',
    '',
    'def main(argv=None):',
    '    sys.stderr.write("not implemented\\n")',
    '    return 1',
    '',
    'if __name__ == "__main__":',
    '    raise SystemExit(main())',
  ].join('\n') + '\n', 'utf8');
  await writeFile(path.join(dir, 'tests', 'test_csvclean.py'), [
    'import unittest',
    '',
    'class PlaceholderTest(unittest.TestCase):',
    '    def test_placeholder(self):',
    '        self.assertTrue(True)',
  ].join('\n') + '\n', 'utf8');

  const commit = await initGitRepo(dir);
  const requirements = [
    '使用 Python 3 标准库（禁止引入第三方 pip 依赖）实现命令行工具 src/csvclean.py（可通过 python src/csvclean.py 运行）及 tests/test_csvclean.py（可通过 python -m unittest 运行）：',
    '1. 子命令 `inspect <input.csv> [--json]`：读取 CSV，输出行数 rows、列名 columns、以及每列空值计数 missing（带 --json 时 stdout 仅输出合法 JSON：{"rows": int, "columns": [...], "missing": {col: int}}）。',
    '2. 子命令 `filter <input.csv> --column <col> --equals <val> -o <output.csv>`：筛选指定列值精确等于 val 的数据行，保留表头写入 output.csv（正确处理带引号/逗号的 CSV 字段）。',
    '3. 子命令 `stats <input.csv> --column <col> --json`：忽略空白单元格后计算数值列的 {"column": col, "count": int, "min": float, "max": float, "sum": float, "avg": float} 输出到 stdout；若遇到非数值内容或无有效数值，向 stderr 输出错误并返回非 0 退出码。',
    '4. 输入文件不存在、列名不存在或参数非法时，必须向 stderr 输出清晰错误并返回非 0 退出码。',
    '5. 在 tests/test_csvclean.py 编写完整 unittest 单元测试覆盖上述全部正向与异常路径。',
  ].join('\n');
  return { commit, requirements };
}

export async function scaffoldBenchA(dir) {
  await mkdir(path.join(dir, 'shared'), { recursive: true });
  await mkdir(path.join(dir, 'backend'), { recursive: true });
  await mkdir(path.join(dir, 'frontend'), { recursive: true });
  await mkdir(path.join(dir, 'tests'), { recursive: true });

  await writeFile(path.join(dir, 'shared', 'api-contract.json'), JSON.stringify({
    version: '1.0',
    endpoints: {
      health: 'GET /healthz -> 200 { ok: true }',
      listItems: 'GET /api/items -> 200 { items: [{ id, sku, name, qty }] }',
      createItem: 'POST /api/items { sku, name, qty } -> 201 { id, sku, name, qty } | 400 | 409',
      adjustItem: 'PATCH /api/items/:id/adjust { delta } -> 200 { id, sku, name, qty } | 400 | 404',
      deleteItem: 'DELETE /api/items/:id -> 204 | 404',
    },
    errorCodes: { invalidInput: 400, notFound: 404, duplicateSku: 409 },
  }, null, 2) + '\n', 'utf8');

  await writeFile(path.join(dir, 'backend', 'server.py'), '# Placeholder backend server\n', 'utf8');
  await writeFile(path.join(dir, 'frontend', 'index.html'), '<!doctype html><html><body><div id="app"></div></body></html>\n', 'utf8');
  await writeFile(path.join(dir, 'frontend', 'app.js'), '// Placeholder frontend\n', 'utf8');
  await writeFile(path.join(dir, 'frontend', 'styles.css'), 'body { margin: 0; font-family: sans-serif; }\n', 'utf8');
  await writeFile(path.join(dir, 'tests', 'test_backend.py'), 'import unittest\nclass InitTest(unittest.TestCase):\n    def test_init(self): self.assertTrue(True)\n', 'utf8');

  const commit = await initGitRepo(dir);
  const requirements = [
    '严格遵循已冻结的 shared/api-contract.json，使用 Python 3 标准库（http.server + sqlite3，零第三方依赖）与原生现代前端（frontend/index.html + frontend/app.js + frontend/styles.css）实现跨语言库存看板：',
    '1. 后端 backend/server.py：',
    '   - 监听 127.0.0.1，端口读取环境变量 PORT（默认 8000），SQLite 路径读取环境变量 DATABASE_PATH（默认 ./data/inventory.sqlite，自动建目录与表）；',
    '   - GET /healthz 返回 200 JSON {"ok": true}；',
    '   - GET /api/items 支持可选查询参数 q（按 sku/name 模糊搜索）与 lowStock=1（qty <= 5），返回 200 JSON {"items": [...]}；',
    '   - POST /api/items 接收 {"sku", "name", "qty"}，校验 sku/name 非空、qty 为非负整数，重复 sku 返回 409 JSON {"error": "..."}，成功返回 201 创建记录；',
    '   - PATCH /api/items/:id/adjust 接收 {"delta": int}，调整库存数量，若结果 < 0 返回 400 JSON {"error": "..."}，找不到 id 返回 404，成功返回 200 更新后记录；',
    '   - DELETE /api/items/:id 删除记录，找不到返回 404，成功返回 204；',
    '   - 同时在 / 与 /app.js、/styles.css 托管 frontend/ 目录的静态资源，返回清晰 Content-Type。',
    '2. 前端 frontend/index.html + frontend/app.js + frontend/styles.css：',
    '   - 禁止使用任何外部 CDN 资源（纯本地 CSS/JS），避免横向溢出；',
    '   - 页面提供新增表单（data-testid="sku-input"、data-testid="name-input"、data-testid="qty-input"、data-testid="add-btn"）、搜索框（data-testid="search-input"）、低库存筛选勾选框（data-testid="low-stock-toggle"）；',
    '   - 每行物品展示 sku、name、qty，以及 +1 按钮（data-testid="inc-btn"）、-1 按钮（data-testid="dec-btn"）和删除按钮（data-testid="del-btn"），并在界面提示接口错误消息（data-testid="error-banner"）；',
    '   - 所有操作实时持久化到后端 SQLite，页面刷新后完整保留数据。',
    '3. 在 tests/test_backend.py 编写 Python unittest 覆盖核心 API 与 SQLite 持久化。',
  ].join('\n');
  return { commit, requirements };
}

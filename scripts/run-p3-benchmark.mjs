import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';
import { createRegistry } from '../desktop/cli/catalog.mjs';
import { createNativeCoder, createNativeReader, createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { installedPython } from '../lib/runtime/python-installation.mjs';
import { createCollaborationHub, ensureProjectRoster } from '../lib/agentic/roster/resident-bots.mjs';
import { scoreUniversalBenchmarkRuns, renderBenchmarkScorecardMarkdown } from '../lib/agentic/benchmarks/universal-suite.mjs';

const execFileAsync = promisify(execFile);
const WORKSPACE_ROOT = path.resolve(process.cwd());
const WORKSPACE_NODE_MODULES = path.join(WORKSPACE_ROOT, 'node_modules');

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

async function initRepo(dir) {
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.email', 'p3-bench@taskflow.local']);
  await git(dir, ['config', 'user.name', 'Taskflow P3 Bench']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'chore: initial baseline']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function buildFrontendScriptSource(nodeModulesDir) {
  const escapedNm = JSON.stringify(nodeModulesDir);
  return `import path from 'node:path';
import { pathToFileURL } from 'node:url';
const nm = ${escapedNm};
const viteMod = await import(pathToFileURL(path.join(nm, 'vite', 'dist', 'node', 'index.js')).href);
const root = path.resolve(process.cwd(), 'frontend');
await viteMod.build({
  root,
  logLevel: 'error',
  resolve: {
    alias: {
      'react/jsx-runtime': path.join(nm, 'react', 'jsx-runtime.js'),
      'react/jsx-dev-runtime': path.join(nm, 'react', 'jsx-dev-runtime.js'),
      'react-dom/client': path.join(nm, 'react-dom', 'client.js'),
      'react-dom': path.join(nm, 'react-dom', 'index.js'),
      react: path.join(nm, 'react', 'index.js'),
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
console.log('FRONTEND_BUILD_OK');
`;
}

function verifyAllScriptSource(pythonBin) {
  const escapedPy = JSON.stringify(pythonBin);
  return `import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
execFileSync(process.execPath, ['scripts/build-frontend.mjs'], { stdio: 'inherit', windowsHide: true });
const dbPath = path.join(os.tmpdir(), 'tf-p3-pytest-' + process.pid + '-' + Date.now() + '.sqlite');
execFileSync(${escapedPy}, ['-m', 'pytest', '-q'], {
  stdio: 'inherit',
  windowsHide: true,
  env: { ...process.env, DATABASE_PATH: dbPath, PYTHONPATH: process.cwd() },
});
`;
}

function startAppScriptSource(pythonBin) {
  const escapedPy = JSON.stringify(pythonBin);
  return `import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
if (!existsSync(path.join(process.cwd(), 'frontend', 'dist', 'index.html'))) {
  execFileSync(process.execPath, ['scripts/build-frontend.mjs'], { stdio: 'inherit', windowsHide: true });
}
const port = String(process.env.PORT || '8000');
const child = spawn(${escapedPy}, ['-m', 'uvicorn', 'backend.main:app', '--host', '127.0.0.1', '--port', port], {
  stdio: 'inherit',
  windowsHide: true,
  env: { ...process.env, PYTHONPATH: process.cwd() },
});
process.on('SIGTERM', () => child.kill('SIGTERM'));
process.on('SIGINT', () => child.kill('SIGINT'));
child.on('exit', code => process.exit(code ?? 0));
`;
}

function buildReactFastApiManifest() {
  return {
    version: 1,
    name: 'bench-a-react-fastapi',
    archetype: 'web-fullstack',
    languages: ['python', 'typescript'],
    frameworks: ['fastapi', 'react', 'vite'],
    commands: {
      build: 'node scripts/build-frontend.mjs',
      test: 'npm test',
      start: 'node scripts/start-app.mjs',
      healthcheckPath: '/healthz',
    },
    contractFiles: ['shared/api-contract.json'],
    e2eScenarios: [
      {
        id: 'E2E-CREATE-AND-PERSIST',
        name: '[REQ-001][REQ-002] React UI 新增库存、+1 调整并验证重启持久化与 409/400 契约',
        path: '/',
        actions: [
          { type: 'fill', selector: '[data-testid="sku-input"]', value: 'SKU-P3-01' },
          { type: 'fill', selector: '[data-testid="name-input"]', value: '机械键盘' },
          { type: 'fill', selector: '[data-testid="qty-input"]', value: '4' },
          { type: 'click', selector: '[data-testid="add-btn"]' },
          { type: 'assertText', text: 'SKU-P3-01' },
          { type: 'click', selector: '[data-testid="inc-btn"]' },
          { type: 'assertText', text: '5' },
          { type: 'restart' },
          { type: 'assertText', text: 'SKU-P3-01' },
        ],
        apiChecks: [
          { method: 'POST', path: '/api/items', body: { sku: 'SKU-P3-01', name: 'Dup', qty: 1 }, expectedStatus: 409 },
          { method: 'GET', path: '/healthz', expectedStatus: 200 },
        ],
      },
    ],
  };
}

async function scaffoldRealReactFastApi(dir, pythonBin, { preImplemented = false } = {}) {
  for (const sub of ['.taskflow', 'shared', 'backend', 'frontend/src', 'scripts', 'tests']) {
    await mkdir(path.join(dir, sub), { recursive: true });
  }
  await writeFile(path.join(dir, '.gitignore'), 'frontend/dist/\n__pycache__/\n*.pyc\n.pytest_cache/\n*.sqlite\ndata/\n', 'utf8');
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'bench-a-react-fastapi',
    version: '1.0.0',
    type: 'module',
    scripts: {
      build: 'node scripts/build-frontend.mjs',
      test: 'node scripts/verify-all.mjs',
      start: 'node scripts/start-app.mjs',
    },
  }, null, 2) + '\n', 'utf8');
  await writeFile(path.join(dir, '.taskflow', 'project.json'), JSON.stringify(buildReactFastApiManifest(), null, 2) + '\n', 'utf8');
  await writeFile(path.join(dir, 'shared', 'api-contract.json'), JSON.stringify({
    version: '1.0',
    endpoints: {
      health: 'GET /healthz -> 200 { ok: true }',
      listItems: 'GET /api/items?q=&lowStock=1 -> 200 { items: [{ id, sku, name, qty }] }',
      createItem: 'POST /api/items { sku, name, qty } -> 201 { id, sku, name, qty } | 400 | 409',
      adjustItem: 'PATCH /api/items/:id/adjust { delta } -> 200 { id, sku, name, qty } | 400 | 404',
      deleteItem: 'DELETE /api/items/:id -> 204 | 404',
    },
    errorCodes: { invalidInput: 400, notFound: 404, duplicateSku: 409 },
  }, null, 2) + '\n', 'utf8');
  await writeFile(path.join(dir, 'scripts', 'build-frontend.mjs'), buildFrontendScriptSource(WORKSPACE_NODE_MODULES), 'utf8');
  await writeFile(path.join(dir, 'scripts', 'verify-all.mjs'), verifyAllScriptSource(pythonBin), 'utf8');
  await writeFile(path.join(dir, 'scripts', 'start-app.mjs'), startAppScriptSource(pythonBin), 'utf8');
  await writeFile(path.join(dir, 'backend', '__init__.py'), '', 'utf8');

  const backendCode = preImplemented ? DRY_RUN_BACKEND_PY : [
    'from fastapi import FastAPI',
    'app = FastAPI()',
    '@app.get("/healthz")',
    'def healthz():',
    '    return {"ok": True}',
  ].join('\n') + '\n';
  await writeFile(path.join(dir, 'backend', 'main.py'), backendCode, 'utf8');

  await writeFile(path.join(dir, 'frontend', 'index.html'), [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<link rel="icon" href="data:," /><title>React + FastAPI Inventory</title></head>',
    '<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
  ].join('\n') + '\n', 'utf8');
  await writeFile(path.join(dir, 'frontend', 'src', 'main.tsx'), [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    "import App from './App';",
    "import './styles.css';",
    "createRoot(document.getElementById('root')!).render(<App />);",
  ].join('\n') + '\n', 'utf8');
  await writeFile(path.join(dir, 'frontend', 'src', 'App.tsx'), preImplemented ? DRY_RUN_APP_TSX : 'export default function App() { return <main><h1>Inventory Placeholder</h1></main>; }\n', 'utf8');
  await writeFile(path.join(dir, 'frontend', 'src', 'styles.css'), 'body { margin: 0; font-family: system-ui, sans-serif; padding: 20px; }\n', 'utf8');
  await writeFile(path.join(dir, 'tests', 'test_api.py'), preImplemented ? DRY_RUN_TEST_PY : 'def test_placeholder():\n    assert True\n', 'utf8');

  const commit = await initRepo(dir);
  const requirements = [
    '严格遵循已冻结的 shared/api-contract.json，在本仓库内实现真实的 **FastAPI + SQLite 后端** 与 **React 19 + TypeScript (Vite 8) 前端** 库存看板：',
    '1. 后端 backend/main.py（导出 FastAPI 实例 `app`）：',
    '   - SQLite 路径读取环境变量 `DATABASE_PATH` 或 `DB_PATH`（默认 `./data/inventory.sqlite`，自动建目录与表，每次请求按当前 env 路径连接以支持重启与测试隔离）；',
    '   - `GET /healthz` 返回 200 JSON `{"ok": true}`；',
    '   - `GET /api/items` 支持可选查询参数 `q`（按 sku/name 忽略大小写模糊搜索）与 `lowStock=1`（`qty <= 5`），返回 200 JSON `{"items": [{"id", "sku", "name", "qty"}]}`；',
    '   - `POST /api/items` 接收 `{"sku", "name", "qty"}`，校验 sku/name 非空且 qty 为 >=0 的整数，非法返回 400 JSON `{"error": "..."}`，重复 sku 返回 409 JSON `{"error": "..."}`，成功返回 201 创建记录；',
    '   - `PATCH /api/items/{item_id}/adjust` 接收 `{"delta": int}`，调整数量，若结果 < 0 返回 400 JSON `{"error": "..."}`，找不到返回 404，成功返回 200 更新后记录；',
    '   - `DELETE /api/items/{item_id}` 找不到返回 404，成功返回 204；',
    '   - 同时挂载 `frontend/dist/assets` 到 `/assets` 并在 `/` 返回 `frontend/dist/index.html`（使用 `FileResponse` / `StaticFiles`）。',
    '2. 前端 frontend/src/App.tsx + frontend/src/styles.css（React 19 TSX，严禁外部 CDN）：',
    '   - 新增表单含 `data-testid="sku-input"`、`data-testid="name-input"`、`data-testid="qty-input"`、`data-testid="add-btn"`；',
    '   - 搜索框 `data-testid="search-input"` 与低库存勾选框 `data-testid="low-stock-toggle"`；',
    '   - 列表每行展示 sku、name、qty，以及 `data-testid="inc-btn"`（+1）、`data-testid="dec-btn"`（-1）、`data-testid="del-btn"`（删除）；',
    '   - 错误提示区 `data-testid="error-banner"` 显示后端返回的错误文本；所有变更持久化到 FastAPI SQLite；禁止出现横向溢出。',
    '3. 在 tests/test_api.py 用 FastAPI `TestClient` + pytest 覆盖正常增删改查、搜索/低库存筛选、重复 409、负库存 400、404 与持久性。',
    '4. 不要修改 scripts/ 或 shared/api-contract.json 或 .taskflow/project.json；完成后必须运行 `npm test` 确保 Vite React 构建与 pytest 全部通过。',
  ].join('\n');
  return { commit, requirements };
}

const DRY_RUN_BACKEND_PY = `import os
import sqlite3
from pathlib import Path
from typing import Optional
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

app = FastAPI()

def db_path() -> str:
    p = os.environ.get("DATABASE_PATH") or os.environ.get("DB_PATH") or "./data/inventory.sqlite"
    Path(p).parent.mkdir(parents=True, exist_ok=True)
    return p

def get_conn():
    conn = sqlite3.connect(db_path())
    conn.row_factory = sqlite3.Row
    conn.execute("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL)")
    return conn

@app.get("/healthz")
def healthz():
    return {"ok": True}

@app.get("/api/items")
def list_items(q: Optional[str] = None, lowStock: Optional[str] = None):
    with get_conn() as conn:
        clauses, params = [], []
        if q:
            clauses.append("(LOWER(sku) LIKE ? OR LOWER(name) LIKE ?)")
            like = f"%{q.strip().lower()}%"
            params.extend([like, like])
        if lowStock in ("1", "true"):
            clauses.append("qty <= 5")
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = conn.execute(f"SELECT id, sku, name, qty FROM items{where} ORDER BY id ASC", params).fetchall()
        return {"items": [dict(r) for r in rows]}

@app.post("/api/items")
async def create_item(req: Request):
    body = await req.json()
    sku = str(body.get("sku") or "").strip()
    name = str(body.get("name") or "").strip()
    qty = body.get("qty")
    if not sku or not name or not isinstance(qty, int) or isinstance(qty, bool) or qty < 0:
        return JSONResponse({"error": "Invalid sku, name, or qty"}, status_code=400)
    try:
        with get_conn() as conn:
            cur = conn.execute("INSERT INTO items (sku, name, qty) VALUES (?, ?, ?)", (sku, name, qty))
            row = conn.execute("SELECT id, sku, name, qty FROM items WHERE id = ?", (cur.lastrowid,)).fetchone()
            return JSONResponse(dict(row), status_code=201)
    except sqlite3.IntegrityError:
        return JSONResponse({"error": "Duplicate SKU"}, status_code=409)

@app.patch("/api/items/{item_id}/adjust")
async def adjust_item(item_id: int, req: Request):
    body = await req.json()
    delta = body.get("delta")
    if not isinstance(delta, int) or isinstance(delta, bool):
        return JSONResponse({"error": "Invalid delta"}, status_code=400)
    with get_conn() as conn:
        row = conn.execute("SELECT id, sku, name, qty FROM items WHERE id = ?", (item_id,)).fetchone()
        if not row:
            return JSONResponse({"error": "Not found"}, status_code=404)
        next_qty = row["qty"] + delta
        if next_qty < 0:
            return JSONResponse({"error": "Stock cannot be negative"}, status_code=400)
        conn.execute("UPDATE items SET qty = ? WHERE id = ?", (next_qty, item_id))
        updated = conn.execute("SELECT id, sku, name, qty FROM items WHERE id = ?", (item_id,)).fetchone()
        return dict(updated)

@app.delete("/api/items/{item_id}")
def delete_item(item_id: int):
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
        if cur.rowcount == 0:
            return JSONResponse({"error": "Not found"}, status_code=404)
    return Response(status_code=204)

DIST_DIR = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if (DIST_DIR / "assets").exists():
    app.mount("/assets", StaticFiles(directory=str(DIST_DIR / "assets")), name="assets")

@app.get("/")
def index():
    return FileResponse(str(DIST_DIR / "index.html"))
`;

const DRY_RUN_APP_TSX = `import React, { useEffect, useState } from 'react';
interface Item { id: number; sku: string; name: string; qty: number; }
export default function App() {
  const [items, setItems] = useState<Item[]>([]);
  const [sku, setSku] = useState('');
  const [name, setName] = useState('');
  const [qty, setQty] = useState('1');
  const [q, setQ] = useState('');
  const [lowStock, setLowStock] = useState(false);
  const [error, setError] = useState('');

  async function load(nextQ = q, nextLow = lowStock) {
    const params = new URLSearchParams();
    if (nextQ.trim()) params.set('q', nextQ.trim());
    if (nextLow) params.set('lowStock', '1');
    const res = await fetch('/api/items' + (params.toString() ? '?' + params.toString() : ''));
    const data = await res.json();
    setItems(data.items || []);
  }
  useEffect(() => { void load(); }, [q, lowStock]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    const res = await fetch('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sku, name, qty: Number(qty) }),
    });
    const data = await res.json();
    if (!res.ok) { setError(data.error || 'Add failed'); return; }
    setSku(''); setName(''); setQty('1');
    await load();
  }
  async function adjust(id: number, delta: number) {
    setError('');
    const res = await fetch('/api/items/' + id + '/adjust', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delta }),
    });
    const data = await res.json();
    if (!res.ok) { setError(data.error || 'Adjust failed'); return; }
    await load();
  }
  async function remove(id: number) {
    setError('');
    await fetch('/api/items/' + id, { method: 'DELETE' });
    await load();
  }
  return (
    <main style={{ maxWidth: 880, margin: '0 auto' }}>
      <h1>React + FastAPI 库存看板</h1>
      <div data-testid="error-banner">{error}</div>
      <form onSubmit={add} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <input data-testid="sku-input" value={sku} onChange={e => setSku(e.target.value)} placeholder="SKU" />
        <input data-testid="name-input" value={name} onChange={e => setName(e.target.value)} placeholder="名称" />
        <input data-testid="qty-input" type="number" value={qty} onChange={e => setQty(e.target.value)} />
        <button data-testid="add-btn" type="submit">新增</button>
      </form>
      <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
        <input data-testid="search-input" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索" />
        <label><input data-testid="low-stock-toggle" type="checkbox" checked={lowStock} onChange={e => setLowStock(e.target.checked)} /> 低库存</label>
      </div>
      <ul>
        {items.map(item => (
          <li key={item.id}>
            <span>{item.sku} · {item.name} · {item.qty}</span>
            <button data-testid="inc-btn" type="button" onClick={() => void adjust(item.id, 1)}>+1</button>
            <button data-testid="dec-btn" type="button" onClick={() => void adjust(item.id, -1)}>-1</button>
            <button data-testid="del-btn" type="button" onClick={() => void remove(item.id)}>删除</button>
          </li>
        ))}
      </ul>
    </main>
  );
}
`;

const DRY_RUN_TEST_PY = `from fastapi.testclient import TestClient
from backend.main import app

client = TestClient(app)

def test_crud_and_errors():
    assert client.get("/healthz").status_code == 200
    r = client.post("/api/items", json={"sku": "S-1", "name": "Mouse", "qty": 3})
    assert r.status_code == 201
    item_id = r.json()["id"]
    assert client.post("/api/items", json={"sku": "S-1", "name": "Dup", "qty": 1}).status_code == 409
    assert client.patch(f"/api/items/{item_id}/adjust", json={"delta": -5}).status_code == 400
    assert client.patch(f"/api/items/{item_id}/adjust", json={"delta": 2}).json()["qty"] == 5
    assert client.delete(f"/api/items/{item_id}").status_code == 204
`;

async function verifyReactFastApiHidden(worktreePath, manifest) {
  const dbPath = path.join(os.tmpdir(), `tf-p3-hidden-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
  const adapter = createProjectAdapter({
    workspace: worktreePath,
    manifest,
    extraEnv: { DATABASE_PATH: dbPath, DB_PATH: dbPath },
  });
  let runtime = await adapter.start({ timeoutMs: 30_000 });
  let browser = null;
  try {
    const health = await runtime.request({ method: 'GET', path: '/healthz' });
    assert.equal(health.status, 200);
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true });
    } catch {
      browser = await chromium.launch({ headless: true });
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(runtime.url, { waitUntil: 'networkidle' });

    // Confirm React root rendered non-empty content
    const rootLen = await page.evaluate(() => (document.getElementById('root')?.innerText || '').trim().length);
    assert.ok(rootLen > 0, 'React #root must render content');

    // Add 2 items via React UI
    await page.fill('[data-testid="sku-input"]', 'HID-101');
    await page.fill('[data-testid="name-input"]', 'USB-C Hub');
    await page.fill('[data-testid="qty-input"]', '3');
    await page.click('[data-testid="add-btn"]');
    await page.waitForSelector('text=HID-101');

    await page.fill('[data-testid="sku-input"]', 'HID-202');
    await page.fill('[data-testid="name-input"]', 'Desk Lamp');
    await page.fill('[data-testid="qty-input"]', '12');
    await page.click('[data-testid="add-btn"]');
    await page.waitForSelector('text=HID-202');

    // Low-stock filter hides qty=12 and keeps qty=3
    await page.click('[data-testid="low-stock-toggle"]');
    await page.waitForFunction(() => !document.body.innerText.includes('HID-202') && document.body.innerText.includes('HID-101'));
    await page.click('[data-testid="low-stock-toggle"]');
    await page.waitForSelector('text=HID-202');

    // Search filter
    await page.fill('[data-testid="search-input"]', 'Lamp');
    await page.waitForFunction(() => document.body.innerText.includes('HID-202') && !document.body.innerText.includes('HID-101'));
    await page.fill('[data-testid="search-input"]', '');
    await page.waitForSelector('text=HID-101');

    // API contract checks (409 dup, 400 negative)
    const dup = await runtime.request({ method: 'POST', path: '/api/items', body: { sku: 'HID-101', name: 'Dup', qty: 1 } });
    assert.equal(dup.status, 409);
    const listRes = await runtime.request({ method: 'GET', path: '/api/items' });
    const items = JSON.parse(listRes.body).items;
    assert.equal(items.length, 2);
    const neg = await runtime.request({ method: 'PATCH', path: `/api/items/${items[0].id}/adjust`, body: { delta: -50 } });
    assert.equal(neg.status, 400);

    // Restart Uvicorn server with SAME SQLite DB -> reload React UI -> verify persistence!
    runtime = await runtime.restart();
    await page.goto(runtime.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=HID-101');
    await page.waitForSelector('text=HID-202');
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (runtime) await runtime.stop().catch(() => {});
    await rm(dbPath, { force: true }).catch(() => {});
  }
}

function makeNativeLlmResolver({ launch, model, nativeSessions, receipts, projectId }) {
  return (role, runObj, scope = {}) => {
    const activeRun = runObj || { projectId, id: 'p3-run' };
    const base = role === 'coding'
      ? createNativeCoder({ launch, model, run: activeRun, nativeSessions })
      : createNativeReader({ launch, model, run: activeRun, role, scope, nativeSessions });
    return {
      ...base,
      async chat(opts) {
        const out = await base.chat(opts);
        if (out.receipt) receipts.push(out.receipt);
        return out;
      },
    };
  };
}

function sumReceiptMetrics(receipts) {
  return {
    modelCalls: receipts.length,
    unknownUsageCalls: receipts.filter(r => !r.usageKnown).length,
    inputTokens: receipts.reduce((s, r) => s + Number(r.inputTokens || 0), 0),
    outputTokens: receipts.reduce((s, r) => s + Number(r.outputTokens || 0), 0),
  };
}

function formatReactFastApiTrialResult({ trialIndex, run, hiddenOk, hiddenError, receipts, startedAt }) {
  const autoReworks = Number(run.autoReworkCount || 0);
  const vl = run.verificationLevel || {};
  const cf = run.contractFreeze || {};
  const e2e = run.brownfieldState?.browserE2e || {};
  return {
    trial: trialIndex,
    id: 'bench-a-react-fastapi',
    archetype: 'web-fullstack',
    stackActual: 'react19-vite8-fastapi-sqlite',
    executionPath: 'workflowEngine.startBrownfieldRun(single_dev_mvp)',
    runId: run.id,
    status: run.status,
    error: run.automaticDelivery?.error || hiddenError || null,
    platformReportedPass: run.status === 'completed',
    hiddenAcceptancePassed: hiddenOk,
    verificationLevel: vl.level || 'L1_EXECUTION',
    realBrowserExecuted: Boolean(vl.realBrowserExecuted),
    interactiveActionsCount: e2e.interactiveActionsCount || 0,
    contractFrozen: Boolean(cf.frozen),
    contractHash: cf.contractHash || null,
    autoReworkCount: autoReworks,
    attempts: 1 + autoReworks,
    humanInterventions: 0,
    topologyMode: run.topologyDecision?.mode || null,
    ...sumReceiptMetrics(receipts),
    durationMs: Date.now() - startedAt,
  };
}

async function runHiddenCheckSafe(run, manifest) {
  if (run.status !== 'completed' || !run.worktreePath) return { hiddenOk: false, hiddenError: null };
  try {
    await verifyReactFastApiHidden(run.worktreePath, manifest);
    return { hiddenOk: true, hiddenError: null };
  } catch (err) {
    return { hiddenOk: false, hiddenError: String(err?.message || err) };
  }
}

async function runReactFastApiTrial({ trialIndex, launch, model, pythonBin, dryRun }) {
  const startedAt = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), `tf-p3-rf-t${trialIndex}-`));
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  let app = null;
  const receipts = [];

  try {
    const { commit, requirements } = await scaffoldRealReactFastApi(repoDir, pythonBin, { preImplemented: dryRun });
    const manifest = buildReactFastApiManifest();
    if (dryRun) {
      await execFileAsync(process.execPath, ['scripts/verify-all.mjs'], { cwd: repoDir, windowsHide: true });
      await verifyReactFastApiHidden(repoDir, manifest);
      return { trial: trialIndex, id: 'bench-a-react-fastapi', dryRun: true, status: 'completed', hiddenAcceptancePassed: true, durationMs: Date.now() - startedAt };
    }

    let nativeSessions = null;
    app = await createApp({
      dataDir,
      teamEnabled: false,
      agenticLlmForRole: (role, runObj, scope) => makeNativeLlmResolver({
        launch, model, nativeSessions, receipts, projectId: runObj?.projectId || 'p3-rf',
      })(role, runObj, scope),
    });
    nativeSessions = createNativeSessions({ memoryStore: app.memoryStore });
    app.commandTrustStore.approve({ repoPath: repoDir, commands: manifest.commands, approvedBy: 'p3-benchmark' });

    const project = await app.store.create({
      name: `P3 Bench-A React+FastAPI Trial #${trialIndex}`,
      source: { content: requirements, filename: 'requirements.md' },
    });
    const run = await app.workflowEngine.startBrownfieldRun(project.id, {
      workflowPreset: 'single_dev_mvp',
      targetRepoPath: repoDir,
      sourceCommit: commit,
      enableE2e: true,
      enableReview: true,
      maxAutoReworkRounds: 2,
      awaitCompletion: true,
    });
    const { hiddenOk, hiddenError } = await runHiddenCheckSafe(run, manifest);
    return formatReactFastApiTrialResult({ trialIndex, run, hiddenOk, hiddenError, receipts, startedAt });
  } finally {
    if (app) await app.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

function buildEvolutionSpecs(hub, memoryStore, projectId) {
  return [
    {
      version: 'V1',
      prompt: [
        'V1 需求：升级 src/store.mjs 中的 createTaskStore()：',
        '1. addTask({ id, title, priority = "P1", status = "open" })：校验 id/title 非空、重复 id 抛出 Error；',
        '2. updateStatus(id, status)：仅允许 open / in_progress / done，找不到 id 或非法状态抛出 Error；',
        '3. list({ status, priority } = {})：返回副本数组，支持按 status 与 priority 过滤；',
        '4. 在 tests/store.test.mjs 补充单元测试，确保 npm test 全绿。',
      ].join('\n'),
    },
    {
      version: 'V2',
      beforeRun: () => {
        const { ticket } = hub.raiseTicket({
          projectId, runId: 'evo-v2', fromBotId: 'frontend', kind: 'escalate', taskId: 'V2-SUMMARY',
          body: '前端分页与状态条需要 listWithMeta() 返回 { items, totalCount, byStatus } 聚合契约',
        });
        hub.adjudicateTicket({
          projectId, ticketId: ticket.id,
          ruling: '同意新增 listWithMeta(filter) 返回 { items, totalCount, byStatus: { open, in_progress, done } }，保留原 list() 不破坏 V1 兼容性',
          updatedContract: 'store.listWithMeta(filter) -> { items: Task[], totalCount: number, byStatus: { open: number, in_progress: number, done: number } }',
          affectedBotIds: ['backend', 'frontend'],
        });
      },
      prompt: [
        'V2 需求（基于 V1 增量演进，必须保留全部 V1 能力与测试）：',
        '1. 遵循主管刚刚写入项目共享记忆的契约裁决，在 createTaskStore() 新增 listWithMeta(filter = {}) 返回 { items, totalCount, byStatus: { open, in_progress, done } }（byStatus 统计当前过滤后的各状态数量，totalCount 为 items.length）；',
        '2. 保留原有 list()、addTask()、updateStatus() 行为完全不变；',
        '3. 在 tests/store.test.mjs 增加 V2 测试，确保 npm test 全绿。',
      ].join('\n'),
    },
    {
      version: 'V3',
      beforeRun: () => {
        memoryStore.distillAndRotateSession({
          projectId, botId: 'backend', role: 'dev:coding', title: 'V2->V3 换班蒸馏',
          summary: 'V1(addTask/updateStatus/list) 与 V2(listWithMeta 含 totalCount/byStatus) 已稳定通过，V3 必须保持 100% 向后兼容。',
        });
      },
      prompt: [
        'V3 需求（基于 V2 增量演进，必须保留全部 V1+V2 能力与测试）：',
        '1. 新增 exportSnapshot() 与 importSnapshot(snapshot) 方法，支持 JSON 序列化的快照导出与完整恢复（导入非法快照时抛 Error 且不破坏现有数据）；',
        '2. 新增 removeTask(id) 删除指定任务，不存在时抛 Error；',
        '3. 在 tests/store.test.mjs 补充 V3 测试并保留 V1/V2 全量测试，确保 npm test 全绿。',
      ].join('\n'),
    },
  ];
}

async function verifyEvolutionHiddenNonRegression(finalWorktree) {
  try {
    const mod = await import(pathToFileURL(path.join(finalWorktree, 'src', 'store.mjs')).href + `?t=${Date.now()}`);
    const s = mod.createTaskStore();
    s.addTask({ id: 'T1', title: 'Alpha', priority: 'P0' });
    s.addTask({ id: 'T2', title: 'Beta', priority: 'P1' });
    assert.throws(() => s.addTask({ id: 'T1', title: 'Dup' }));
    s.updateStatus('T1', 'done');
    assert.throws(() => s.updateStatus('T1', 'invalid_status'));
    assert.equal(s.list({ status: 'done' }).length, 1);

    const meta = s.listWithMeta();
    assert.equal(meta.totalCount, 2);
    assert.equal(meta.byStatus.done, 1);
    assert.equal(meta.byStatus.open, 1);

    const snap = s.exportSnapshot();
    s.removeTask('T2');
    assert.equal(s.list().length, 1);
    assert.throws(() => s.removeTask('NOPE'));
    s.importSnapshot(snap);
    assert.equal(s.list().length, 2);
    assert.throws(() => s.importSnapshot({ invalid: true }));
    assert.equal(s.list().length, 2);
    return { hiddenEvolutionOk: true, hiddenError: null };
  } catch (err) {
    return { hiddenEvolutionOk: false, hiddenError: String(err?.message || err) };
  }
}

async function runEvolutionStep({ app, projectId, repoDir, currentCommit, step, allReceipts }) {
  if (step.beforeRun) step.beforeRun();
  await app.store.updateProject(projectId, proj => {
    proj.source = { ...(proj.source || {}), content: step.prompt, filename: `${step.version}.md` };
  });
  const beforeCalls = allReceipts.length;
  const stepStart = Date.now();
  const run = await app.workflowEngine.startBrownfieldRun(projectId, {
    workflowPreset: 'single_dev_mvp',
    targetRepoPath: repoDir,
    sourceCommit: currentCommit,
    enableE2e: false,
    enableReview: true,
    maxAutoReworkRounds: 2,
    awaitCompletion: true,
  });
  const stepReceipts = allReceipts.slice(beforeCalls);
  const commitSha = run.brownfieldState?.brownfield?.headCommitSha || null;
  const record = {
    version: step.version,
    runId: run.id,
    status: run.status,
    error: run.automaticDelivery?.error || null,
    commitSha,
    autoReworkCount: Number(run.autoReworkCount || 0),
    modelCalls: stepReceipts.length,
    unknownUsageCalls: stepReceipts.filter(r => !r.usageKnown).length,
    inputTokens: stepReceipts.reduce((s, r) => s + Number(r.inputTokens || 0), 0),
    outputTokens: stepReceipts.reduce((s, r) => s + Number(r.outputTokens || 0), 0),
    durationMs: Date.now() - stepStart,
  };
  return { run, record, commitSha };
}

async function runEvolutionTrack({ launch, model, dryRun }) {
  const startedAt = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-p3-evo-'));
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  await mkdir(path.join(repoDir, 'src'), { recursive: true });
  await mkdir(path.join(repoDir, 'tests'), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  let app = null;

  try {
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'p3-evolution-tracker', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n', 'utf8');
    await writeFile(path.join(repoDir, 'src', 'store.mjs'), 'export function createTaskStore() { return { list: () => [] }; }\n', 'utf8');
    await writeFile(path.join(repoDir, 'tests', 'store.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { createTaskStore } from "../src/store.mjs"; test("init", () => assert.deepEqual(createTaskStore().list(), []));\n', 'utf8');
    const baseCommit = await initRepo(repoDir);
    if (dryRun) return { track: 'evolution', dryRun: true, ok: true, durationMs: Date.now() - startedAt };

    const allReceipts = [];
    let nativeSessions = null;
    app = await createApp({
      dataDir,
      teamEnabled: false,
      agenticLlmForRole: (role, runObj, scope) => makeNativeLlmResolver({
        launch, model, nativeSessions, receipts: allReceipts, projectId: runObj?.projectId || 'p3-evo',
      })(role, runObj, scope),
    });
    nativeSessions = createNativeSessions({ memoryStore: app.memoryStore });
    const project = await app.store.create({
      name: 'P3 Multi-Round Evolution + Resident Bots',
      source: { content: '连续 3 轮演进任务台账核心库（V1->V2->V3）并验证常驻班底记忆与主管裁决。' },
    });
    ensureProjectRoster(app.memoryStore, project.id);
    const hub = createCollaborationHub(app.memoryStore);
    const specs = buildEvolutionSpecs(hub, app.memoryStore, project.id);

    const rounds = [];
    let currentCommit = baseCommit;
    let finalWorktree = null;
    for (const step of specs) {
      const { run, record, commitSha } = await runEvolutionStep({ app, projectId: project.id, repoDir, currentCommit, step, allReceipts });
      rounds.push(record);
      if (run.status !== 'completed' || !commitSha) break;
      await git(repoDir, ['fetch', run.worktreePath, 'HEAD']);
      await git(repoDir, ['reset', '--hard', 'FETCH_HEAD']);
      currentCommit = await git(repoDir, ['rev-parse', 'HEAD']);
      finalWorktree = repoDir;
    }

    const allCompleted = rounds.length === 3 && rounds.every(r => r.status === 'completed');
    const hidden = allCompleted && finalWorktree
      ? await verifyEvolutionHiddenNonRegression(finalWorktree)
      : { hiddenEvolutionOk: false, hiddenError: null };
    const board = hub.getBoard({ projectId: project.id });
    const memories = app.memoryStore.recall({ projectId: project.id, limit: 50 });
    return {
      track: 'evolution_v1_v2_v3',
      rounds,
      allRoundsCompleted: allCompleted,
      hiddenNonRegressionPassed: hidden.hiddenEvolutionOk,
      hiddenError: hidden.hiddenError,
      collaborationAnswered: board.answeredTickets.length,
      persistedMemoriesCount: memories.length,
      totalModelCalls: allReceipts.length,
      unknownUsageCalls: allReceipts.filter(r => !r.usageKnown).length,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (app) await app.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name, def) => {
    const hit = args.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : def;
  };
  const dryRun = args.includes('--dry-run');
  const track = flag('track', 'all');
  const trials = Math.max(1, Number(flag('trials', '3')));
  const agentId = flag('agent', 'cli-agy');
  const model = flag('model', agentId === 'codex-local' ? 'gpt-6.3-astra' : 'gemini-4-neon-medium');

  const pythonBin = (await installedPython()) || 'python';
  let launch = null;
  if (!dryRun) {
    const registry = createRegistry();
    await registry.refresh();
    const launchKey = agentId === 'codex-local' ? 'codex' : 'agy';
    launch = registry.requireLaunch(launchKey);
  }

  const out = {
    startedAt: new Date().toISOString(),
    dryRun,
    agentId,
    model,
    track,
    reactFastApiTrials: [],
    reactFastApiScorecard: null,
    evolution: null,
  };

  if (track === 'all' || track === 'react-fastapi') {
    for (let i = 1; i <= trials; i += 1) {
      console.error(`[P3] Running Track 1 (bench-a-react-fastapi) Trial ${i}/${trials}...`);
      const res = await runReactFastApiTrial({ trialIndex: i, launch, model, pythonBin, dryRun });
      out.reactFastApiTrials.push(res);
      console.error(`[P3] Trial ${i} done: status=${res.status} level=${res.verificationLevel || 'n/a'} hidden=${res.hiddenAcceptancePassed} calls=${res.modelCalls ?? 0}`);
    }
    if (!dryRun && out.reactFastApiTrials.length) {
      out.reactFastApiScorecard = scoreUniversalBenchmarkRuns(out.reactFastApiTrials);
    }
  }

  if (track === 'all' || track === 'evolution') {
    console.error('[P3] Running Track 2 (Continuous Evolution V1 -> V2 -> V3 + Resident Bots)...');
    out.evolution = await runEvolutionTrack({ launch, model, dryRun });
    console.error(`[P3] Evolution done: allCompleted=${out.evolution.allRoundsCompleted} hidden=${out.evolution.hiddenNonRegressionPassed}`);
  }

  console.log(JSON.stringify(out, null, 2));
  if (out.reactFastApiScorecard) {
    console.error('\n' + renderBenchmarkScorecardMarkdown(out.reactFastApiScorecard));
  }
}

await main();

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { dispatchCoderToolCall } from '../lib/agentic/coder/tool-handlers.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

function createLocalRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const app = await mod.createApp({ databasePath: path.join(tmpDir, 'app.sqlite') });
    const server = http.createServer(async (req, res) => {
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: '' });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      pid: process.pid,
      async stop() {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

function build40FileWorkspace() {
  const padding = '// '.padEnd(900, 'x') + '\n';
  const files = [
    {
      path: 'src/db.mjs',
      content: [
        'export function initDatabase(db) {',
        '  db.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT);`);',
        '  db.exec(`CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, resource_id TEXT);`);',
        '  db.exec(`CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, action TEXT);`);',
        '}',
        padding.repeat(2),
      ].join('\n'),
    },
    {
      path: 'src/app.mjs',
      content: [
        'export async function createApp({ databasePath }) {',
        '  return {',
        '    async handle(req) {',
        '      const url = new URL(req.path, "http://localhost");',
        '      if (req.method === "GET" && url.pathname === "/api/projects") return { status: 200, headers: {}, body: "[]" };',
        '      if (req.method === "POST" && url.pathname === "/api/bookings") return { status: 201, headers: {}, body: "{}" };',
        '      if (req.method === "GET" && url.pathname === "/api/audit-logs") return { status: 200, headers: {}, body: "[]" };',
        '      return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" };',
        '    },',
        '    close() {},',
        '  };',
        '}',
        padding.repeat(2),
      ].join('\n'),
    },
  ];
  for (let i = 1; i <= 38; i += 1) {
    files.push({
      path: `src/modules/mod-${String(i).padStart(2, '0')}.mjs`,
      content: [
        `export function handleModule${i}(input) {`,
        `  return { module: ${i}, ok: Boolean(input) };`,
        '}',
        padding.repeat(2),
      ].join('\n'),
    });
  }
  return files;
}

test('S4-1: 40-file workspace generates compact Repo Map within budget with 100% key export/route/table coverage', async () => {
  const { buildRepoMap } = await import('../lib/agentic/coder/repo-map.mjs');
  const files = build40FileWorkspace();
  const totalSourceChars = files.reduce((sum, f) => sum + f.content.length, 0);
  const repoMap = buildRepoMap(files, { maxChars: 4000 });

  assert.ok(repoMap.chars <= 4000, `Repo Map exceeded 4000 char budget: ${repoMap.chars}`);
  assert.ok(
    repoMap.chars < totalSourceChars * 0.15,
    `Repo Map (${repoMap.chars} chars) should be < 15% of total source (${totalSourceChars} chars)`,
  );

  for (const sym of ['initDatabase', 'createApp']) {
    assert.ok(repoMap.text.includes(sym), `Repo Map missing key export: ${sym}`);
  }
  for (const route of ['/api/projects', '/api/bookings', '/api/audit-logs']) {
    assert.ok(repoMap.text.includes(route), `Repo Map missing key route: ${route}`);
  }
  for (const table of ['projects', 'bookings', 'audit_logs']) {
    assert.ok(repoMap.text.includes(table), `Repo Map missing key SQL table: ${table}`);
  }
});

test('S4-2: switching to Layer 2 resets conversation history and injects Repo Map + commit summary instead of full Layer 1 dump', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 's4-layer-isolation-'));
  const capturedRequests = [];
  const layer1UniqueMarker = 'LAYER1_VERBOSE_IMPLEMENTATION_BODY_SHOULD_NOT_BE_IN_LAYER2_PROMPT_'.repeat(30);
  const layer1DbSource = [
    `// ${layer1UniqueMarker}`,
    'export function initStore() {',
    '  return { tables: ["items"] };',
    '}',
    'export const SCHEMA_SQL = "CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY);";',
    '',
  ].join('\n');
  const layer2AppSource = [
    'import { initStore } from "./db.mjs";',
    'export async function createApp() {',
    '  initStore();',
    '  return {',
    '    async handle(req) {',
    '      if (req.path === "/api/items") return { status: 200, headers: { "content-type": "application/json" }, body: "[]" };',
    '      return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" };',
    '    },',
    '    close() {},',
    '  };',
    '}',
    '',
  ].join('\n');

  let callCount = 0;
  const llm = {
    async chat({ messages, purpose }) {
      callCount += 1;
      capturedRequests.push({ callCount, purpose, messages: structuredClone(messages) });
      const receipt = { role: 'coding', purpose, model: 'mock-s4', finishReason: 'tool_calls', inputTokens: 20, outputTokens: 20, usageKnown: true, durationMs: 2, error: null };
      if (purpose.includes('layer_0')) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: { path: 'src/db.mjs', content: layer1DbSource }, argumentsText: '{}', parseError: null },
            { id: 'c2', name: 'finish', arguments: { summary: 'Layer 0 DB schema ready', checklistSelfCheck: buildValidCodingChecklist('src/db.mjs', layer1DbSource, 2) }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      return {
        content: '',
        toolCalls: [
          { id: 'c3', name: 'write_file', arguments: { path: 'src/app.mjs', content: layer2AppSource }, argumentsText: '{}', parseError: null },
          { id: 'c4', name: 'finish', arguments: { summary: 'Layer 1 API ready', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', layer2AppSource, 2) }, argumentsText: '{}', parseError: null },
        ],
        finishReason: 'tool_calls',
        receipt,
      };
    },
  };

  try {
    const result = await runAgenticCoder({
      llm,
      requirements: 'Build items API with SQLite table items.',
      spec: { title: 'Items', requirements: [{ id: 'REQ-001', title: 'Items' }], apiRoutes: ['GET /api/items'], dataModel: ['items'] },
      taskPlan: {
        architecture: { overview: 'Two-layer app' },
        tasks: [
          { id: 'T1', title: 'Create DB module', writePaths: ['src/db.mjs'], acceptance: ['exports initStore'] },
          { id: 'T2', title: 'Create App module', writePaths: ['src/app.mjs'], acceptance: ['GET /api/items 200'] },
        ],
      },
      layeredPlan: {
        layers: [
          { layer: 0, taskIds: ['T1'] },
          { layer: 1, taskIds: ['T2'] },
        ],
      },
      rootDir,
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      maxTurns: 8,
    });

    assert.equal(result.status, 'completed', `Expected layered coding to complete, got: ${result.error}`);
    const layer2FirstReq = capturedRequests.find(r => r.purpose.includes('layer_1'));
    assert.ok(layer2FirstReq, 'Expected Layer 1 (second layer) LLM request to be captured');
    assert.equal(layer2FirstReq.messages.length, 2, 'Layer 2 first turn must start with clean [system, user] messages');
    const userText = layer2FirstReq.messages[1].content;
    assert.ok(!userText.includes(layer1UniqueMarker), 'Layer 2 prompt must NOT contain raw verbose Layer 1 file body');
    assert.ok(userText.includes('Repo Map'), 'Layer 2 prompt must include Repo Map section');
    assert.ok(userText.includes('initStore'), 'Layer 2 Repo Map must include Layer 1 exported symbol');
    assert.ok(userText.includes('src/app.mjs'), 'Layer 2 prompt must include current layer writePaths');
    assert.ok(userText.includes('Layer 0') || userText.includes('feat(layer-0)'), 'Layer 2 prompt must include previous layer commit summary');
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S4-3: grep_search and line-ranged read_file return exact line numbers and reject workspace escapes', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 's4-tools-'));
  try {
    await installWebShell({ workspace });
    await applyProjectFiles({
      workspace,
      files: [
        {
          path: 'src/app.mjs',
          content: [
            'line1: import { helper } from "./util.mjs";',
            'line2: export async function createApp() {',
            'line3:   const route = "/api/tasks";',
            'line4:   return { handle() { return helper(route); }, close() {} };',
            'line5: }',
          ].join('\n'),
        },
        {
          path: 'src/util.mjs',
          content: 'export function helper(path) {\n  return { status: 200, headers: {}, body: path };\n}\n',
        },
      ],
    });

    const mockCtx = { workspace, projectProfile: 'small-zero-dep' };
    const grepRes = await dispatchCoderToolCall(
      mockCtx,
      { name: 'grep_search', arguments: { pattern: '/api/tasks', dir: 'src' }, parseError: null },
      {},
      {},
    );
    assert.equal(grepRes.output.ok, true, `Expected grep_search ok, got: ${JSON.stringify(grepRes.output)}`);
    assert.equal(grepRes.output.matches.length, 1);
    assert.equal(grepRes.output.matches[0].path, 'src/app.mjs');
    assert.equal(grepRes.output.matches[0].line, 3);

    const rangeRead = await dispatchCoderToolCall(
      mockCtx,
      { name: 'read_file', arguments: { path: 'src/app.mjs', startLine: 2, endLine: 4 }, parseError: null },
      {},
      {},
    );
    assert.equal(rangeRead.output.ok, true);
    assert.equal(rangeRead.output.startLine, 2);
    assert.equal(rangeRead.output.endLine, 4);
    assert.equal(rangeRead.output.totalLines, 5);
    assert.ok(rangeRead.output.content.includes('line2:'));
    assert.ok(rangeRead.output.content.includes('line4:'));
    assert.ok(!rangeRead.output.content.includes('line1:'));
    assert.ok(!rangeRead.output.content.includes('line5:'));

    const escapeRead = await dispatchCoderToolCall(
      mockCtx,
      { name: 'read_file', arguments: { path: '../secret.txt', startLine: 1, endLine: 2 }, parseError: null },
      {},
      {},
    );
    assert.equal(escapeRead.output.ok, false);
    assert.match(String(escapeRead.output.error || ''), /boundary|escape|越界|invalid|relative/iu);

    const escapeGrep = await dispatchCoderToolCall(
      mockCtx,
      { name: 'grep_search', arguments: { pattern: 'secret', dir: '../' }, parseError: null },
      {},
      {},
    );
    assert.equal(escapeGrep.output.ok, false);
    assert.match(String(escapeGrep.output.error || ''), /boundary|escape|越界|invalid/iu);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

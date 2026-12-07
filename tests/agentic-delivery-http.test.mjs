import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../server.mjs';
import { readWebArchiveEntries } from '../lib/web-archive.mjs';
import { normalizeSpec, normalizeTaskDag } from '../lib/agentic-planning.mjs';

function createLocalSqliteRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'app.sqlite');
    const app = await mod.createApp({ databasePath: dbPath });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key.toLowerCase()] = value;
      }
      const out = await app.handle({ method: req.method, path: req.url, headers, body });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

async function pollUntilDone(baseUrl, projectId, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}/automatic-delivery`);
    const body = await res.json();
    if (['completed', 'failed', 'stopped'].includes(body.status)) return body;
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for agentic delivery completion');
}

const VALID_BROWSER_SCRIPT = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { openPage } from "./harness.mjs";',
  'test("desktop and mobile render", async () => {',
  '  const d = await openPage({ viewport: "desktop" });',
  '  assert.ok(d);',
  '  const m = await openPage({ viewport: "mobile" });',
  '  assert.ok(m);',
  '});',
].join('\n');

const HTTP_TEST_SCRIPT = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson, restartApp } from "./harness.mjs";',
  'test("notes CRUD + persistence across restart", async () => {',
  '  const bad = await requestJson("/api/notes", { method: "POST", body: { text: "" } });',
  '  assert.equal(bad.status, 400);',
  '  const created = await requestJson("/api/notes", { method: "POST", body: { text: "Hello" } });',
  '  assert.equal(created.status, 201);',
  '  await restartApp();',
  '  const listed = await requestJson("/api/notes");',
  '  assert.equal(listed.status, 200);',
  '  assert.equal(listed.json.notes.length, 1);',
  '  assert.equal(listed.json.notes[0].text, "Hello");',
  '});',
].join('\n');

test('agentic delivery HTTP flow completes rework, seals ZIP, downloads, and re-verifies clean archive', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-http-test-'));
  let codingTurn = 0;
  let reviewCalls = 0;

  const llmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-agentic', finishReason: 'stop', inputTokens: 100, outputTokens: 60, usageKnown: true, durationMs: 5, error: null };
      if (role === 'spec') {
        return {
          content: JSON.stringify({
            title: 'Notes App',
            summary: 'Persistent notes with validation.',
            persistenceRequired: true,
            features: ['Create note', 'List notes', 'Reject empty note'],
            dataModel: ['notes(id, text)'],
            apiRoutes: ['GET /api/notes', 'POST /api/notes'],
            uiFlows: ['Add note and reload'],
            edgeCases: ['Empty note returns 400'],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
          receipt,
        };
      }
      if (role === 'engineering') {
        return {
          content: JSON.stringify({
            architecture: {
              overview: 'SQLite backed Notes API with static UI.',
              layers: [{ name: '数据与接口层', responsibility: 'SQLite CRUD & validation', files: ['src/app.mjs'] }],
              dataFlow: 'UI -> /api/notes -> SQLite',
              persistence: 'node:sqlite',
              verificationStrategy: 'HTTP restart test + Edge test',
            },
            tasks: [
              { id: 'TASK-001', title: 'SQLite 存储与表结构', description: 'Init notes table', phase: '数据层', owner: '后端工程师', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['重启保留笔记'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-002', title: '笔记接口与空值校验', description: 'GET/POST /api/notes', phase: '接口层', owner: '后端工程师', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], acceptance: ['空文本返回 400'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-003', title: '页面渲染与联调验证', description: 'Render homepage & test', phase: '集成层', owner: '全栈工程师', dependsOn: ['TASK-002'], requirementIds: ['REQ-001'], acceptance: ['首页返回 200'], writePaths: ['src/app.mjs', 'tests/app.test.mjs'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 120, outputTokens: 80, usageKnown: true },
          receipt,
        };
      }
      if (role === 'coding') {
        codingTurn += 1;
        if (codingTurn === 1) {
          // Attempt 1: forgets empty text validation (returns 201 instead of 400)
          return {
            content: '',
            toolCalls: [
              {
                id: 'c1',
                name: 'write_file',
                arguments: {
                  path: 'src/app.mjs',
                  content: [
                    'import { DatabaseSync } from "node:sqlite";',
                    'export async function createApp({ databasePath }) {',
                    '  const db = new DatabaseSync(databasePath);',
                    '  db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)");',
                    '  return {',
                    '    async handle(req) {',
                    '      const url = new URL(req.path, "http://localhost");',
                    '      if (req.method === "GET" && url.pathname === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<main>Notes</main>" };',
                    '      if (req.method === "GET" && url.pathname === "/api/notes") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ notes: db.prepare("SELECT id, text FROM notes").all() }) };',
                    '      if (req.method === "POST" && url.pathname === "/api/notes") {',
                    '        const body = JSON.parse(req.body || "{}");',
                    '        const info = db.prepare("INSERT INTO notes (text) VALUES (?)").run(String(body.text || ""));',
                    '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: Number(info.lastInsertRowid), text: String(body.text || "") }) };',
                    '      }',
                    '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
                    '    },',
                    '    close() { db.close(); },',
                    '  };',
                    '}',
                  ].join('\n'),
                },
                argumentsText: '{}',
                parseError: null,
              },
              { id: 'c2', name: 'finish', arguments: { summary: 'Initial notes app.' }, argumentsText: '{}', parseError: null },
            ],
            finishReason: 'tool_calls',
            usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
            receipt,
          };
        }
        // Attempt 2: targeted edit_file adds 400 validation
        return {
          content: '',
          toolCalls: [
            {
              id: 'c3',
              name: 'edit_file',
              arguments: {
                path: 'src/app.mjs',
                target: 'const body = JSON.parse(req.body || "{}");',
                replacement: 'const body = JSON.parse(req.body || "{}");\n        if (!String(body.text || "").trim()) return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "text required" }) };',
              },
              argumentsText: '{}',
              parseError: null,
            },
            { id: 'c4', name: 'finish', arguments: { summary: 'Added empty text validation.' }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
          receipt,
        };
      }
      if (role === 'verification') {
        return {
          content: JSON.stringify({
            coverageSummary: 'Notes CRUD + validation + restart persistence',
            httpTestCode: HTTP_TEST_SCRIPT,
            browserTestCode: VALID_BROWSER_SCRIPT,
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
          receipt,
        };
      }
      // review
      reviewCalls += 1;
      if (reviewCalls === 1) {
        return {
          content: JSON.stringify({
            verdict: 'fail',
            summary: 'Empty note validation missing.',
            issues: [{ category: 'code_defect', severity: 'blocking', key: 'empty_note_400', title: 'Reject empty note', detail: 'POST /api/notes must return 400 for empty text.', target: 'src/app.mjs' }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
          receipt,
        };
      }
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: 'All checks passed.',
          issues: [{ category: 'documentation_evidence', severity: 'advisory', key: 'readme_hint', title: 'Optional README note', detail: 'Document curl examples.', target: 'README.md' }],
        }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
        receipt,
      };
    },
  });

  const app = await createApp({
    dataDir,
    agenticLlmForRole: llmForRole,
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: false,
    agenticColdStartCheck: false,
    agenticVerifyArchive: true,
  });

  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.agenticDelivery.ready, true);

    const createdProj = await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Notes', filename: 'requirements.md', content: 'Build a persistent Notes app with GET/POST /api/notes rejecting empty text.' }),
    })).json();
    const projectId = createdProj.project.id;

    const started = await (await fetch(`${baseUrl}/api/projects/${projectId}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, engine: 'agentic' } }),
    })).json();
    const runId = started.run.id;
    assert.equal(started.run.automaticDelivery.engine, 'agentic');

    const status = await pollUntilDone(baseUrl, projectId, runId);
    assert.equal(status.status, 'completed', `Unexpected error: ${status.error}`);
    assert.equal(status.workflowTemplate, 'standard');
    assert.equal(status.taskCount, 3);
    assert.equal(status.attempts.length, 2);
    assert.equal(status.attempts[0].routing, 'rework_code');
    assert.equal(status.attempts[1].routing, 'accepted');
    assert.equal(status.releaseVerification.status, 'checks_passed');
    assert.equal(status.downloadReady, true);
    assert.equal(status.usage.calls, 7); // 1 spec + 1 PM engineering + 2 coding + 1 test gen + 2 review

    // Verify full SE workflow state (Homework 1 Spec + Homework 2 PM Task DAG + Homework 3 Trace)
    const runDetail = (await (await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}`)).json()).run;
    assert.equal(runDetail.tasks.length, 3);
    assert.deepEqual(runDetail.tasks.map(t => t.id), ['TASK-001', 'TASK-002', 'TASK-003']);
    assert.ok(runDetail.stages.every(s => s.status === 'succeeded'));
    assert.ok(runDetail.events.length >= 6);
    const artifactNames = new Set(runDetail.artifacts.map(a => a.name));
    for (const expected of ['spec.md', 'architecture.md', 'task.md', 'tasks.json', 'review.json', 'evidence-index.md']) {
      assert.ok(artifactNames.has(expected), `Missing artifact ${expected}`);
    }
    const specArtifactRes = await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}/artifacts/spec.md`);
    assert.equal(specArtifactRes.status, 200);
    assert.match(await specArtifactRes.text(), /设计规格：Notes/u);

    const zipRes = await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}/automatic-delivery/download`);
    assert.equal(zipRes.status, 200);
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    const { entries } = readWebArchiveEntries(zipBytes);
    assert.ok(entries.has('src/app.mjs'));
    assert.ok(entries.has('server.mjs'));
    assert.ok(entries.has('delivery/manifest.json'));
    assert.ok(entries.has('delivery/spec.md'));
    assert.ok(entries.has('delivery/architecture.md'));
    assert.ok(entries.has('delivery/task.md'));
    assert.ok(entries.has('delivery/tasks.json'));
    assert.ok(entries.has('delivery/evidence-index.md'));
    assert.ok(entries.has('delivery/acceptance/http.test.mjs'));
    assert.ok(entries.has('delivery/acceptance/browser.test.mjs'));

    const verifyRes = await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}/automatic-delivery/verify-archive`, { method: 'POST' });
    assert.equal(verifyRes.status, 200);
    const verified = await verifyRes.json();
    assert.equal(verified.status, 'checks_passed');
    assert.equal(verified.terminationConfirmed, true);
    assert.equal(verified.sourceUnchanged, true);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('agentic delivery stops after 2 consecutive attempts with identical blocking defects', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-stall-http-'));
  const llmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-stall', finishReason: 'stop', inputTokens: 50, outputTokens: 30, usageKnown: true, durationMs: 5, error: null };
      if (role === 'spec') {
        return { content: JSON.stringify({ title: 'Stall', summary: 'x', persistenceRequired: false, features: [], dataModel: [], apiRoutes: [], uiFlows: [], edgeCases: [] }), toolCalls: [], finishReason: 'stop', receipt };
      }
      if (role === 'coding') {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: { path: 'src/app.mjs', content: 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>stub</main>" }; }, close(){} }; }' }, argumentsText: '{}', parseError: null },
            { id: 'c2', name: 'finish', arguments: { summary: 'stub' }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') {
        return {
          content: JSON.stringify({ coverageSummary: 'check', httpTestCode: HTTP_TEST_SCRIPT, browserTestCode: VALID_BROWSER_SCRIPT }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      return {
        content: JSON.stringify({
          verdict: 'fail',
          summary: 'Still missing /api/notes.',
          issues: [{ category: 'code_defect', severity: 'blocking', key: 'missing_api_notes', title: 'Missing API', detail: 'Implement /api/notes.', target: 'src/app.mjs' }],
        }),
        toolCalls: [],
        finishReason: 'stop',
        receipt,
      };
    },
  });

  const app = await createApp({
    dataDir,
    agenticLlmForRole: llmForRole,
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: false,
    agenticColdStartCheck: false,
    agenticBudget: { maxCodeAttempts: 5 },
  });

  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const createdProj = await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Stall', filename: 'requirements.md', content: 'Notes app.' }),
    })).json();
    const started = await (await fetch(`${baseUrl}/api/projects/${createdProj.project.id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, engine: 'agentic' } }),
    })).json();
    const status = await pollUntilDone(baseUrl, createdProj.project.id, started.run.id);
    assert.equal(status.status, 'failed');
    assert.equal(status.attempts.length, 2);
    assert.match(status.error, /Stalled: identical blocking defects/u);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('agenticDeliveryDefault routes default automatic runs to agentic and honors engine: legacy opt-out', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-default-route-'));
  const llmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-default', finishReason: 'stop', inputTokens: 20, outputTokens: 10, usageKnown: true, durationMs: 2, error: null };
      if (role === 'spec') return { content: JSON.stringify({ title: 'Default', summary: 'x', persistenceRequired: false, features: [], dataModel: [], apiRoutes: [], uiFlows: [], edgeCases: [] }), toolCalls: [], finishReason: 'stop', receipt };
      if (role === 'coding') return { content: '', toolCalls: [{ id: 'c1', name: 'finish', arguments: { summary: 'done' }, argumentsText: '{}', parseError: null }], finishReason: 'tool_calls', receipt };
      if (role === 'verification') return { content: JSON.stringify({ coverageSummary: 'ok', httpTestCode: HTTP_TEST_SCRIPT, browserTestCode: VALID_BROWSER_SCRIPT }), toolCalls: [], finishReason: 'stop', receipt };
      return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }), toolCalls: [], finishReason: 'stop', receipt };
    },
  });
  const app = await createApp({
    dataDir,
    agenticDeliveryDefault: true,
    agenticLlmForRole: llmForRole,
    agenticUseSandbox: false,
    agenticStartRuntime: createLocalSqliteRuntime(),
    agenticRunBrowser: false,
    agenticColdStartCheck: false,
  });
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.agenticDelivery.default, true);

    const createdProj = await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DefaultRoute', filename: 'requirements.md', content: 'Simple app.' }),
    })).json();
    const projectId = createdProj.project.id;

    // 1. Omitting `engine` routes to Agentic when agenticDeliveryDefault is true (and `fast` template skips PM model call)
    const defaultStart = await fetch(`${baseUrl}/api/projects/${projectId}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'fast' } }),
    });
    assert.equal(defaultStart.status, 201);
    const defaultRun = (await defaultStart.json()).run;
    assert.equal(defaultRun.automaticDelivery.engine, 'agentic');
    assert.equal(defaultRun.workflowTemplate, 'fast');
    const fastStatus = await pollUntilDone(baseUrl, projectId, defaultRun.id);
    assert.equal(fastStatus.workflowTemplate, 'fast');
    assert.ok(fastStatus.taskCount >= 3);

    // 2. Explicitly passing `engine: 'legacy'` bypasses Agentic (legacy returns 400 when legacy auto config is not wired)
    const legacyStart = await fetch(`${baseUrl}/api/projects/${projectId}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, engine: 'legacy' } }),
    });
    assert.notEqual(legacyStart.status, 201);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('normalizeTaskDag strips cyclic/invalid edges and guarantees full requirement coverage', () => {
  const { spec } = normalizeSpec({
    title: 'Sample',
    features: ['Feature A', 'Feature B', 'Feature C'],
  });
  const tasks = normalizeTaskDag([
    { id: 'TASK-001', title: 'Core', dependsOn: ['TASK-002', 'TASK-999'], requirementIds: ['REQ-001'] },
    { id: 'TASK-002', title: 'API', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'] },
  ], spec);
  assert.equal(tasks.length, 2);
  // First edge TASK-001 -> TASK-002 is kept (since TASK-002 hasn't processed yet), then reverse edge TASK-002 -> TASK-001 is rejected as cyclic!
  assert.ok(!(tasks[0].dependsOn.includes('TASK-002') && tasks[1].dependsOn.includes('TASK-001')));
  assert.ok(!tasks[0].dependsOn.includes('TASK-999'));
  const covered = new Set(tasks.flatMap(t => t.requirementIds));
  assert.deepEqual([...covered].sort(), ['REQ-001', 'REQ-002', 'REQ-003']);
});

test('failed clean-directory ZIP re-verification blocks download and allows zero-call retry via verify-archive', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-retry-zip-'));
  let runtimeStarts = 0;
  let totalLlmCalls = 0;
  const baseRuntime = createLocalSqliteRuntime();
  // Pass during coder self-check (1) + independent acceptance HTTP (2, 3), fail once on clean-dir archive re-verify (4), then pass on retry (5, 6)!
  const flakyArchiveRuntime = async opts => {
    runtimeStarts += 1;
    if (runtimeStarts === 4) {
      throw new Error('Transient clean-dir startup flake');
    }
    return baseRuntime(opts);
  };
  const llmForRole = role => ({
    async chat({ purpose }) {
      totalLlmCalls += 1;
      const receipt = { role, purpose, model: 'mock-retry', finishReason: 'stop', inputTokens: 40, outputTokens: 20, usageKnown: true, durationMs: 2, error: null };
      if (role === 'spec') return { content: JSON.stringify({ title: 'Notes', summary: 'Notes', persistenceRequired: true, features: ['Notes CRUD'], dataModel: [], apiRoutes: ['GET /api/notes', 'POST /api/notes'], uiFlows: [], edgeCases: [] }), toolCalls: [], finishReason: 'stop', receipt };
      if (role === 'coding') {
        return {
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'write_file',
              arguments: {
                path: 'src/app.mjs',
                content: [
                  'import { DatabaseSync } from "node:sqlite";',
                  'export async function createApp({ databasePath }) {',
                  '  const db = new DatabaseSync(databasePath);',
                  '  db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)");',
                  '  return {',
                  '    async handle(req) {',
                  '      const url = new URL(req.path, "http://localhost");',
                  '      if (req.method === "GET" && url.pathname === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<main>Notes</main>" };',
                  '      if (req.method === "GET" && url.pathname === "/api/notes") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ notes: db.prepare("SELECT id, text FROM notes").all() }) };',
                  '      if (req.method === "POST" && url.pathname === "/api/notes") {',
                  '        const body = JSON.parse(req.body || "{}");',
                  '        const text = String(body.text || "").trim();',
                  '        if (!text) return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "required" }) };',
                  '        const info = db.prepare("INSERT INTO notes (text) VALUES (?)").run(text);',
                  '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: Number(info.lastInsertRowid), text }) };',
                  '      }',
                  '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
                  '    },',
                  '    close() { db.close(); },',
                  '  };',
                  '}',
                ].join('\n'),
              },
              argumentsText: '{}',
              parseError: null,
            },
            { id: 'c2', name: 'finish', arguments: { summary: 'Done' }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') return { content: JSON.stringify({ coverageSummary: 'notes', httpTestCode: HTTP_TEST_SCRIPT, browserTestCode: VALID_BROWSER_SCRIPT }), toolCalls: [], finishReason: 'stop', receipt };
      return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }), toolCalls: [], finishReason: 'stop', receipt };
    },
  });

  const app = await createApp({
    dataDir,
    agenticDeliveryDefault: true,
    agenticLlmForRole: llmForRole,
    agenticUseSandbox: false,
    agenticStartRuntime: flakyArchiveRuntime,
    agenticRunBrowser: false,
    agenticColdStartCheck: false,
    agenticVerifyArchive: true,
  });
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const proj = (await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'RetryZip', filename: 'req.md', content: 'Build Notes app.' }),
    })).json()).project;
    const started = (await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'fast' } }),
    })).json()).run;

    const failedStatus = await pollUntilDone(baseUrl, proj.id, started.id);
    assert.equal(failedStatus.status, 'failed');
    assert.equal(failedStatus.phase, 'verifying_archive');
    assert.equal(failedStatus.canRetryArchiveVerification, true);
    assert.equal(failedStatus.downloadReady, false);
    assert.match(failedStatus.error, /干净目录 ZIP 复验未通过/u);

    // Download MUST stay strictly blocked while archive re-verification failed
    const blockedRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic-delivery/download`);
    assert.equal(blockedRes.status, 409);

    const callsBeforeRetry = totalLlmCalls;
    const retryRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic-delivery/verify-archive`, { method: 'POST', body: '{}' });
    assert.equal(retryRes.status, 200);
    const rv = await retryRes.json();
    assert.equal(rv.status, 'checks_passed');
    assert.equal(totalLlmCalls, callsBeforeRetry); // ZERO extra model calls!

    const passedStatus = await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic-delivery`)).json();
    assert.equal(passedStatus.status, 'completed');
    assert.equal(passedStatus.downloadReady, true);
    assert.equal(passedStatus.canRetryArchiveVerification, false);

    const dlRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic-delivery/download`);
    assert.equal(dlRes.status, 200);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

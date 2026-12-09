import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../server.mjs';
import { createAgenticDeliveryService } from '../lib/agentic/delivery.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { normalizeSpec, normalizeTaskDag } from '../lib/agentic/planning.mjs';

async function removeTempDir(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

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
        server.closeAllConnections?.();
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
      if (purpose === 'design_review_gate') {
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'Pre-coding design review passed.',
            checklist: [{ id: 'DR-01', item: '需求覆盖完整性', status: 'pass', evidence: '全覆盖' }],
            blockingFindings: [],
            testPlan: {
              testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge 1280/390' },
              testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', dimension: '笔记持久化', scenario: '创建并重启读回', inputType: 'persistence', viewport: 'api', expectedResult: '201 并保留' }],
              exitCriteria: ['P0 100% 通过'],
            },
            risks: [{ id: 'RSK-001', category: 'technical', description: '空文本校验缺失风险', probability: 0.4, impact: 4, mitigation: '接口 400 校验', monitoring: 'HTTP 验收', contingency: '定向返工' }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 60, usageKnown: true },
          receipt,
        };
      }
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
    // 7 meeting (3 seats + 3 cross-critiques + 1 moderator) + 1 spec + 1 PM + 1 design_review + 3 coding (L0 + L2 + rework) + 1 test gen + 6 review = 20
    assert.equal(status.usage.calls, 20);

    // Verify full white-box SE workflow state (Meeting PRD + Spec + PM DAG + Split API/E2E Tests + 3-Agent Review Report + NodeTraces)
    const runDetail = (await (await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}`)).json()).run;
    assert.equal(runDetail.tasks.length, 3);
    assert.deepEqual(runDetail.tasks.map(t => t.id), ['TASK-001', 'TASK-002', 'TASK-003']);
    assert.ok(runDetail.stages.every(s => s.status === 'succeeded'));
    assert.ok(runDetail.events.length >= 6);
    assert.ok(runDetail.nodeTraces?.meeting?.handoffToNext?.nextPromptPreview);
    assert.equal(runDetail.nodeTraces?.review?.reviewSeats?.mode, 'multi_agent_parallel');
    assert.equal(runDetail.nodeTraces?.review?.reviewSeats?.seats?.length, 3);
    assert.ok(runDetail.nodeTraces?.api_test?.testSuite?.rawLog);
    const artifactNames = new Set(runDetail.artifacts.map(a => a.name));
    for (const expected of ['meeting-minutes.md', 'prd.md', 'spec.md', 'architecture.md', 'task.md', 'schedule-plan.md', 'design-review-report.md', 'test-plan.md', 'risk-register.md', 'static-check-report-r1.md', 'static-check-report-r2.md', 'tasks.json', 'review.json', 'http-tests-r1.test.mjs', 'http-test-log-r1.txt', 'review-report-r1.md', 'review-report-r2.md', 'evidence-index.md', 'rtm-matrix.md', 'integration-test-report.md', 'psp-postmortem.md']) {
      assert.ok(artifactNames.has(expected), `Missing artifact ${expected}`);
    }
    assert.ok(runDetail.rtm && runDetail.rtm.summary.verificationPassPct === 100);
    assert.ok(runDetail.psp && runDetail.psp.quality.closedDefects >= 1);
    const reviewReport2 = runDetail.artifacts.find(a => a.name === 'review-report-r2.md')?.content ?? '';
    assert.match(reviewReport2, /缺陷密度/u);
    assert.match(reviewReport2, /FTR Checklist/u);
    assert.match(reviewReport2, /empty_note_400/u);
    assert.match(reviewReport2, /R1:open → R2:resolved → R2:closed/u);
    assert.ok(runDetail.nodeTraces?.review?.reviewSeats?.metrics);
    // Verify archived ZIP contains all formal SE documents including Step 1-5 reports
    const zipCheckBytes = Buffer.from(await (await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}/automatic-delivery/download`)).arrayBuffer());
    const { entries: zipCheckEntries } = readWebArchiveEntries(zipCheckBytes);
    for (const docPath of [
      'delivery/meeting-minutes.md',
      'delivery/prd.md',
      'delivery/schedule-plan.md',
      'delivery/design-review-report.md',
      'delivery/test-plan.md',
      'delivery/risk-register.md',
      'delivery/review-report.md',
      'docs/rtm-matrix.md',
      'docs/integration-test-report.md',
      'docs/psp-postmortem.md',
    ]) {
      assert.ok(zipCheckEntries.has(docPath), `Missing archived SE report ${docPath}`);
    }

    const trackedEmptyNote = (runDetail.nodeTraces?.review?.reviewSeats?.bugTracker || []).find(b => b.key === 'empty_note_400');
    assert.equal(trackedEmptyNote?.status, 'closed');
    assert.ok(Array.isArray(runDetail.layerCommits) && runDetail.layerCommits.length >= 3, 'Expected incremental commits across all 3 topological layers');
    assert.equal(runDetail.taskStatuses?.['TASK-001']?.status, 'passed');
    assert.ok(runDetail.taskStatuses?.['TASK-001']?.commitSha);
    assert.equal(runDetail.taskStatuses?.['TASK-003']?.status, 'passed');
    assert.ok(runDetail.schedule && runDetail.schedule.totalExpectedHours > 0);
    assert.ok(runDetail.schedule.criticalPaths.length >= 1);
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
    assert.ok(entries.has('delivery/meeting-minutes.md'));
    assert.ok(entries.has('delivery/prd.md'));
    assert.ok(entries.has('delivery/review-report.md'));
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
    await removeTempDir(dataDir);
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
    await removeTempDir(dataDir);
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

    // 1. Omitting `engine` routes to Agentic by default (and `fast` template skips meeting + PM model calls)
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
    assert.equal(fastStatus.nodeTraces?.meeting?.status, 'skipped');
    assert.ok(fastStatus.taskCount >= 3);

    // 2. Rejects launch without explicit modelUsageConfirmed authorization
    const unconfirmed = await fetch(`${baseUrl}/api/projects/${projectId}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: false } }),
    });
    assert.equal(unconfirmed.status, 400);
  } finally {
    await app.close();
    await removeTempDir(dataDir);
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
    await removeTempDir(dataDir);
  }
});

test('agentic delivery supports manifest inspection, source viewing, live preview lifecycle, and iterative refinement', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-iter-test-'));
  let iterationRunSeen = false;

  const llmForRole = role => ({
    async chat({ purpose, messages }) {
      const receipt = { role, purpose, model: 'mock-iter', finishReason: 'stop', inputTokens: 90, outputTokens: 50, usageKnown: true, durationMs: 4, error: null };
      const allUserText = (messages || []).filter(m => m.role === 'user').map(m => m.content).join('\n');
      const isIteration = allUserText.includes('Dark Mode') || allUserText.includes('user_iteration');
      if (isIteration) iterationRunSeen = true;

      if (role === 'spec') {
        return {
          content: JSON.stringify({
            title: isIteration ? 'Notes App v2' : 'Notes App',
            summary: isIteration ? 'Notes with dark mode.' : 'Notes app.',
            persistenceRequired: true,
            requirements: [
              { id: 'REQ-001', title: 'Notes CRUD', description: 'Create and list notes', sourceQuote: 'Notes' },
            ],
            features: ['Notes CRUD'],
            dataModel: ['notes(id, text)'],
            apiRoutes: ['GET /api/notes', 'POST /api/notes'],
            uiFlows: ['Create note'],
            edgeCases: ['Empty note returns 400'],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'engineering') {
        return {
          content: JSON.stringify({
            architecture: { overview: 'SQLite notes', layers: [{ name: '后端', responsibility: 'API', files: ['package.json', 'src/server.js', 'src/app.mjs', 'tests/app.test.js'] }], dataFlow: 'UI -> API', persistence: 'node:sqlite', verificationStrategy: 'HTTP' },
            tasks: [
              { id: 'TASK-001', title: '存储与接口', description: 'API', phase: '后端', owner: '后端', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['OK'], writePaths: ['package.json', 'src/app.mjs'] },
              { id: 'TASK-002', title: '测试', description: 'Tests', phase: '测试', owner: 'QA', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], acceptance: ['OK'], writePaths: ['tests/app.test.js'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') {
        if (isIteration) {
          // Verify previous files were pre-populated in prompt
          assert.match(allUserText, /Existing Workspace Files/u);
          return {
            content: '',
            toolCalls: [
              { id: 'i1', name: 'edit_file', arguments: { path: 'src/app.mjs', target: '<main>Notes</main>', replacement: "<main data-theme='dark'>Notes Dark Mode</main>" }, argumentsText: '{}', parseError: null },
              { id: 'i2', name: 'finish', arguments: { summary: 'Added Dark Mode per user feedback.' }, argumentsText: '{}', parseError: null },
            ],
            finishReason: 'tool_calls',
            receipt,
          };
        }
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
            { id: 'c2', name: 'finish', arguments: { summary: 'Done v1' }, argumentsText: '{}', parseError: null },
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
    agenticStartRuntime: createLocalSqliteRuntime(),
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
      body: JSON.stringify({ name: 'IterNotes', filename: 'req.md', content: 'Build Notes app.' }),
    })).json()).project;
    const run1 = (await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' } }),
    })).json()).run;

    const status1 = await pollUntilDone(baseUrl, proj.id, run1.id);
    assert.equal(status1.status, 'completed');
    assert.equal(status1.previewAvailable, true);
    assert.equal(status1.manifestAvailable, true);
    assert.equal(status1.canIterate, true);

    // Verify PM task paths were sanitized (no package.json/src/server.js, .test.js -> .test.mjs)
    const run1Detail = (await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}`)).json()).run;
    const allPaths = run1Detail.tasks.flatMap(t => t.writePaths);
    assert.ok(!allPaths.includes('package.json'));
    assert.ok(!allPaths.includes('src/server.js'));
    assert.ok(allPaths.includes('tests/app.test.mjs'));

    // Manifest & source file viewer
    const manifestRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/manifest`);
    assert.equal(manifestRes.status, 200);
    const { manifest } = await manifestRes.json();
    assert.equal(manifest.archiveHash, status1.delivery.sha256);
    assert.ok(manifest.files.some(f => f.path === 'src/app.mjs' && f.category === 'source'));

    const fileRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/file?path=src/app.mjs`);
    assert.equal(fileRes.status, 200);
    const filePayload = await fileRes.json();
    assert.match(filePayload.content, /<main>Notes<\/main>/u);

    const traversalRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/file?path=../.env`);
    assert.equal(traversalRes.status, 400);

    // Start & verify live preview, then stop it
    const startPrev = await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/preview`, { method: 'POST', body: '{}' })).json();
    assert.equal(startPrev.preview.active, true);
    assert.match(startPrev.preview.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const previewHtml = await (await fetch(startPrev.preview.url)).text();
    assert.equal(previewHtml, '<main>Notes</main>');

    const stopPrev = await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/stop-preview`, { method: 'POST', body: '{}' })).json();
    assert.equal(stopPrev.preview.active, false);

    // Iterate from run1 with user feedback
    const iterRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/iterate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'Add Dark Mode theme to homepage.', modelUsageConfirmed: true }),
    });
    assert.equal(iterRes.status, 201);
    const { run: run2 } = await iterRes.json();
    assert.notEqual(run2.id, run1.id);
    const status2 = await pollUntilDone(baseUrl, proj.id, run2.id);
    assert.equal(status2.status, 'completed', `run2 failed: ${status2.phase} - ${status2.error}`);
    assert.equal(status2.parentRunId, run1.id);
    assert.equal(iterationRunSeen, true);

    const file2 = await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run2.id}/automatic-delivery/file?path=src/app.mjs`)).json();
    assert.match(file2.content, /Notes Dark Mode/u);
    // Original run1 remains untouched
    const file1Again = await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${run1.id}/automatic-delivery/file?path=src/app.mjs`)).json();
    assert.match(file1Again.content, /<main>Notes<\/main>/u);
  } finally {
    await app.close();
    await removeTempDir(dataDir);
  }
});

test('PRD approval gate pauses after meeting, validates empty feedback (400), supports up to 3 revisions, and resumes to completion on approval', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-prd-gate-'));
  let meetingModeratorCalls = 0;
  let specCalls = 0;
  const moderatorUserPrompts = [];

  const llmForRole = role => ({
    async chat({ purpose, messages }) {
      const receipt = { role, purpose, model: 'mock-gate', finishReason: 'stop', inputTokens: 60, outputTokens: 40, usageKnown: true, durationMs: 4, error: null };
      if (role === 'spec') {
        if (purpose === 'meeting_moderator_converge') {
          meetingModeratorCalls += 1;
          moderatorUserPrompts.push(messages[1]?.content || '');
          return {
            content: JSON.stringify({
              projectTitle: `Notes PRD Round ${meetingModeratorCalls}`,
              executiveSummary: `Converged PRD round ${meetingModeratorCalls}.`,
              roles: ['个人用户'],
              nabcd: {
                need: '快速记录待办与笔记',
                approach: '本地 Node.js + SQLite',
                benefit: '重启不丢失',
                competitors: '轻量化无外部依赖',
                delivery: '本地浏览器应用',
              },
              personas: [{ id: 'PER-001', name: '张敏', role: '个人用户', background: '高频记录笔记', painPoints: ['易丢草稿'], goals: ['随时增查'] }],
              scenarios: [{ id: 'SCN-001', personaId: 'PER-001', title: '新建并重启校验', context: '打开首页', steps: ['创建笔记', '重启查询'], expectedOutcome: '笔记保留', relatedPrdIds: ['PRD-001'] }],
              inScope: [{ id: 'PRD-001', title: `笔记增查 R${meetingModeratorCalls}`, priority: 'P0', personaIds: ['PER-001'], requirement: '支持 GET/POST /api/notes 并拒绝空文本', sourceBasis: '原始需求' }],
              nonFunctionalRequirements: [{ id: 'NFR-001', category: 'reliability', requirement: '重启保留数据', metric: 'SQLite 持久化测试通过' }],
              outOfScope: ['云同步'],
              decisions: [{ topic: `轮次 ${meetingModeratorCalls}`, resolution: '收敛完成', rationale: '贴合需求与 PO 反馈' }],
              acceptanceCriteria: [{ id: 'AC-001', given: '空库', when: '提交非空笔记', then: '返回 201 且重启后仍可见' }],
            }),
            toolCalls: [],
            finishReason: 'stop',
            receipt,
          };
        }
        if (purpose.startsWith('meeting_seat_')) {
          return {
            content: JSON.stringify({
              stanceSummary: '支持基于 SQLite 持久化',
              proposals: [{ topic: '接口校验', detail: '拒绝空笔记', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
              risksAndQuestions: [],
              nonGoals: ['云同步'],
            }),
            toolCalls: [],
            finishReason: 'stop',
            receipt,
          };
        }
        if (purpose.startsWith('meeting_critique_')) {
          return {
            content: JSON.stringify({
              critiques: [{
                targetRole: 'product_manager',
                severity: 'advisory',
                issue: '确认空笔记必须返回 400 并覆盖 SQLite 重启验证',
                sourceIds: ['SRC-01'],
                suggestedResolution: '纳入 PRD-001 与 NFR-001',
              }],
            }),
            toolCalls: [],
            finishReason: 'stop',
            receipt,
          };
        }
        specCalls += 1;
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
          receipt,
        };
      }
      if (role === 'engineering') {
        return {
          content: JSON.stringify({
            architecture: {
              overview: 'SQLite backed Notes API.',
              layers: [{ name: '数据与接口层', responsibility: 'SQLite CRUD', files: ['src/app.mjs'] }],
              dataFlow: 'UI -> /api/notes -> SQLite',
              persistence: 'node:sqlite',
              verificationStrategy: 'HTTP restart test',
            },
            tasks: [
              { id: 'TASK-001', title: '数据与接口', description: 'Notes CRUD', phase: '接口层', owner: '后端工程师', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['通过单测'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-002', title: '集成验收', description: 'Verify notes', phase: '集成层', owner: '测试工程师', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], acceptance: ['通过验收'], writePaths: ['tests/app.test.mjs'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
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
                  '        if (!String(body.text || "").trim()) return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "text required" }) };',
                  '        const info = db.prepare("INSERT INTO notes (text) VALUES (?)").run(String(body.text));',
                  '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: Number(info.lastInsertRowid), text: String(body.text) }) };',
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
            { id: 'c2', name: 'finish', arguments: { summary: 'Done.' }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') {
        return {
          content: JSON.stringify({ coverageSummary: 'notes', httpTestCode: HTTP_TEST_SCRIPT, browserTestCode: VALID_BROWSER_SCRIPT }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      return {
        content: JSON.stringify({ verdict: 'pass', summary: 'All passed.', issues: [] }),
        toolCalls: [],
        finishReason: 'stop',
        receipt,
      };
    },
  });

  const pollUntilStatus = async (baseUrl, projectId, runId, targetStatuses, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await (await fetch(`${baseUrl}/api/projects/${projectId}/runs/${runId}/automatic-delivery`)).json();
      if (targetStatuses.includes(body.status)) return body;
      await new Promise(r => setTimeout(r, 60));
    }
    throw new Error(`Timed out waiting for statuses ${targetStatuses.join(',')}`);
  };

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
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const proj = (await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Notes Gate', filename: 'req.md', content: 'Build a persistent Notes app with GET/POST /api/notes rejecting empty text.' }),
    })).json()).project;

    const started = (await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'model',
        automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard', requirePrdApproval: true },
      }),
    })).json()).run;

    const paused1 = await pollUntilStatus(baseUrl, proj.id, started.id, ['awaiting_prd_approval', 'failed']);
    assert.equal(paused1.status, 'awaiting_prd_approval');
    assert.equal(paused1.requirePrdApproval, true);
    assert.equal(paused1.prdApproval.round, 1);
    assert.equal(paused1.prdApproval.revisionCount, 0);
    assert.equal(paused1.nodeTraces.meeting.status, 'awaiting_approval');
    assert.equal(specCalls, 0, 'Spec must not run before human PRD approval');
    const firstHash = paused1.prdApproval.prdHash;
    assert.ok(firstHash);

    // Check prd.md artifact contains NABCD, Persona, Scenario, Priority, NFR, Given/When/Then
    const prdMdText = await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/artifacts/prd.md`)).text();
    assert.match(prdMdText, /NABCD/u);
    assert.match(prdMdText, /PER-001/u);
    assert.match(prdMdText, /SCN-001/u);
    assert.match(prdMdText, /\*\*P0\*\*/u);
    assert.match(prdMdText, /NFR-001/u);
    assert.match(prdMdText, /Given 空库；When 提交非空笔记；Then 返回 201/u);

    // Empty revision feedback must return 400
    const badRevise = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic/approve-prd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'revise', feedback: '   ' }),
    });
    assert.equal(badRevise.status, 400);

    // Valid revisions up to max 3 rounds
    for (let rev = 1; rev <= 3; rev += 1) {
      const revRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic/approve-prd`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'revise', feedback: `第 ${rev} 次人工修订：强化边界规则 #${rev}` }),
      });
      assert.equal(revRes.status, 200);
      const pausedNext = await pollUntilStatus(baseUrl, proj.id, started.id, ['awaiting_prd_approval', 'failed']);
      assert.equal(pausedNext.status, 'awaiting_prd_approval');
      assert.equal(pausedNext.prdApproval.round, rev + 1);
      assert.equal(pausedNext.prdApproval.revisionCount, rev);
      assert.equal(pausedNext.prdApproval.history.length, rev);
      assert.match(moderatorUserPrompts.at(-1), new RegExp(`强化边界规则 #${rev}`, 'u'));
    }

    // 4th revision must be blocked with 409 (max 3 revisions)
    const fourthRevise = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic/approve-prd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'revise', feedback: '第 4 次修订应被拦截' }),
    });
    assert.equal(fourthRevise.status, 409);
    assert.equal(specCalls, 0);

    // Approve latest PRD and resume full pipeline
    const approveRes = await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic/approve-prd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve', note: 'PO 最终审阅通过' }),
    });
    assert.equal(approveRes.status, 200);

    const done = await pollUntilDone(baseUrl, proj.id, started.id);
    assert.equal(done.status, 'completed', `Unexpected failure: ${done.phase} - ${done.error}`);
    assert.equal(specCalls, 1);
    assert.equal(done.prdApproval.status, 'approved');
    assert.equal(done.prdApproval.note, 'PO 最终审阅通过');
    assert.ok(done.prdApproval.approvedAt);
    assert.notEqual(done.prdApproval.prdHash, firstHash);
    assert.equal(done.nodeTraces.meeting.status, 'passed');
    assert.equal(done.releaseVerification.status, 'checks_passed');
    assert.equal(done.downloadReady, true);

    // Verify archived delivery/prd.md has latest revised round (Round 4)
    const zipBytes = Buffer.from(await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs/${started.id}/automatic-delivery/download`)).arrayBuffer());
    const { entries } = readWebArchiveEntries(zipBytes);
    assert.match(entries.get('delivery/prd.md').content, /Notes PRD Round 4/u);
    assert.match(entries.get('delivery/prd.md').content, /NABCD/u);
  } finally {
    await app.close();
    await removeTempDir(dataDir);
  }
});

test('DAG topological layered coding executes Layer 0 -> Layer 1 -> Layer 2 incrementally with distinct Git commits and persisted taskStatuses', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-layered-dag-'));
  const observedLayerPurposes = [];

  const llmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-layer', finishReason: 'stop', inputTokens: 60, outputTokens: 40, usageKnown: true, durationMs: 4, error: null };
      if (role === 'spec') {
        return {
          content: JSON.stringify({
            title: 'Layered Notes',
            summary: 'Multi-layer incremental notes app.',
            persistenceRequired: true,
            features: ['Create note', 'List notes'],
            dataModel: ['notes(id, text)'],
            apiRoutes: ['GET /api/notes', 'POST /api/notes'],
            uiFlows: ['Open homepage'],
            edgeCases: ['Reject empty text with 400'],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'engineering') {
        return {
          content: JSON.stringify({
            architecture: { overview: '3-layer modular app', layers: [{ name: 'DB', responsibility: 'SQLite', files: ['src/db.mjs'] }], dataFlow: 'UI->API->DB', persistence: 'SQLite', verificationStrategy: 'HTTP+Edge' },
            tasks: [
              { id: 'TASK-001', title: 'SQLite 数据层', description: 'DB module', phase: '数据层', owner: '后端', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['Init DB'], writePaths: ['src/db.mjs'] },
              { id: 'TASK-002', title: 'HTTP 接口层', description: 'App module', phase: '接口层', owner: '后端', dependsOn: ['TASK-001'], requirementIds: ['REQ-001', 'REQ-002'], acceptance: ['CRUD 200/201/400'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-003', title: '单元集成测试层', description: 'Tests', phase: '测试层', owner: '测试', dependsOn: ['TASK-002'], requirementIds: ['REQ-002'], acceptance: ['Unit tests pass'], writePaths: ['tests/app.test.mjs'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') {
        observedLayerPurposes.push(purpose);
        if (purpose.startsWith('coding_layer_0_')) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'l0-1',
                name: 'write_file',
                arguments: {
                  path: 'src/db.mjs',
                  content: [
                    'import { DatabaseSync } from "node:sqlite";',
                    'export function openNotesDb(databasePath) {',
                    '  const db = new DatabaseSync(databasePath);',
                    '  db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)");',
                    '  return {',
                    '    list: () => db.prepare("SELECT id, text FROM notes").all(),',
                    '    create: text => Number(db.prepare("INSERT INTO notes (text) VALUES (?)").run(text).lastInsertRowid),',
                    '    close: () => db.close(),',
                    '  };',
                    '}',
                  ].join('\n'),
                },
                argumentsText: '{}',
                parseError: null,
              },
              { id: 'l0-2', name: 'finish', arguments: { summary: 'Layer 0 DB ready.' }, argumentsText: '{}', parseError: null },
            ],
            finishReason: 'tool_calls',
            receipt,
          };
        }
        if (purpose.startsWith('coding_layer_1_')) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'l1-1',
                name: 'write_file',
                arguments: {
                  path: 'src/app.mjs',
                  content: [
                    'import { openNotesDb } from "./db.mjs";',
                    'export async function createApp({ databasePath }) {',
                    '  const store = openNotesDb(databasePath);',
                    '  return {',
                    '    async handle(req) {',
                    '      const url = new URL(req.path, "http://localhost");',
                    '      if (req.method === "GET" && url.pathname === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<main>Layered Notes</main>" };',
                    '      if (req.method === "GET" && url.pathname === "/api/notes") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ notes: store.list() }) };',
                    '      if (req.method === "POST" && url.pathname === "/api/notes") {',
                    '        const body = JSON.parse(req.body || "{}");',
                    '        if (!String(body.text || "").trim()) return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "text required" }) };',
                    '        const id = store.create(String(body.text));',
                    '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id, text: String(body.text) }) };',
                    '      }',
                    '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
                    '    },',
                    '    close() { store.close(); },',
                    '  };',
                    '}',
                  ].join('\n'),
                },
                argumentsText: '{}',
                parseError: null,
              },
              { id: 'l1-2', name: 'finish', arguments: { summary: 'Layer 1 HTTP API ready.' }, argumentsText: '{}', parseError: null },
            ],
            finishReason: 'tool_calls',
            receipt,
          };
        }
        return {
          content: '',
          toolCalls: [
            {
              id: 'l2-1',
              name: 'write_file',
              arguments: {
                path: 'tests/app.test.mjs',
                content: [
                  'import test from "node:test";',
                  'import assert from "node:assert/strict";',
                  'import os from "node:os";',
                  'import path from "node:path";',
                  'import { createApp } from "../src/app.mjs";',
                  'test("layered app smoke", async () => {',
                  '  const db = path.join(os.tmpdir(), `layered-${Date.now()}.sqlite`);',
                  '  const app = await createApp({ databasePath: db });',
                  '  const res = await app.handle({ method: "GET", path: "/", headers: {}, body: "" });',
                  '  assert.equal(res.status, 200);',
                  '  app.close();',
                  '});',
                ].join('\n'),
              },
              argumentsText: '{}',
              parseError: null,
            },
            { id: 'l2-2', name: 'finish', arguments: { summary: 'Layer 2 integration tests ready.' }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') {
        return {
          content: JSON.stringify({ coverageSummary: 'layered notes', httpTestCode: HTTP_TEST_SCRIPT, browserTestCode: VALID_BROWSER_SCRIPT }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      return { content: JSON.stringify({ verdict: 'pass', summary: 'Passed', issues: [] }), toolCalls: [], finishReason: 'stop', receipt };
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
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const proj = (await (await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Layered DAG', filename: 'req.md', content: 'Build a persistent 3-layer Notes app.' }),
    })).json()).project;

    const run = (await (await fetch(`${baseUrl}/api/projects/${proj.id}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' } }),
    })).json()).run;

    const done = await pollUntilDone(baseUrl, proj.id, run.id);
    assert.equal(done.status, 'completed', `Unexpected error: ${done.phase} - ${done.error}`);
    assert.equal(done.layerCommits.length, 3);
    assert.match(done.layerCommits[0].message, /feat\(layer-0\): TASK-001/u);
    assert.match(done.layerCommits[1].message, /feat\(layer-1\): TASK-002/u);
    assert.match(done.layerCommits[2].message, /feat\(layer-2\): TASK-003/u);
    // Distinct incremental commit SHAs across layers
    const uniqueShas = new Set(done.layerCommits.map(c => c.commitSha));
    assert.equal(uniqueShas.size, 3);
    assert.ok(observedLayerPurposes.some(p => p.startsWith('coding_layer_0_')));
    assert.ok(observedLayerPurposes.some(p => p.startsWith('coding_layer_1_')));
    assert.ok(observedLayerPurposes.some(p => p.startsWith('coding_layer_2_')));
    assert.equal(done.taskStatuses['TASK-001'].commitSha, done.layerCommits[0].commitSha);
    assert.equal(done.taskStatuses['TASK-002'].commitSha, done.layerCommits[1].commitSha);
    assert.equal(done.taskStatuses['TASK-003'].commitSha, done.layerCommits[2].commitSha);
  } finally {
    await app.close();
    await removeTempDir(dataDir);
  }
});

test('agenticDelivery.shutdown drains in-flight persist writes before store close', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-shutdown-drain-'));
  let saveCompleted = false;
  let releaseSave;
  const saveBlocked = new Promise(resolve => { releaseSave = resolve; });
  const fakeProject = {
    id: 'p1',
    name: 'Drain',
    source: { content: 'Notes app', revision: 1, generation: 1 },
    runs: [],
    updatedAt: new Date().toISOString(),
  };
  let saveCount = 0;
  const fakeStore = {
    get: () => fakeProject,
    getRun: (_pid, rid) => ({ project: fakeProject, run: fakeProject.runs.find(r => r.id === rid) }),
    getSourceVersion: () => ({ revision: 1, generation: 1 }),
    async save() {
      saveCount += 1;
      if (saveCount >= 2) {
        await saveBlocked;
        saveCompleted = true;
      }
    },
  };
  let deliverySettled;
  const deliveryDone = new Promise(resolve => { deliverySettled = resolve; });
  const service = createAgenticDeliveryService({
    store: fakeStore,
    dataDir,
    runDelivery: async () => {
      deliverySettled();
      return { status: 'failed', phase: 'spec', error: 'stub', usage: { calls: 0 }, receipts: [], durationMs: 1, attempts: [] };
    },
  });
  try {
    await service.start('p1', {
      automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'fast' },
    });
    await deliveryDone;
    await new Promise(r => setTimeout(r, 20));
    let shutdownResolved = false;
    const shutdownPromise = service.shutdown().then(() => { shutdownResolved = true; });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(shutdownResolved, false, 'shutdown must wait for in-flight persistence writes to finish');
    releaseSave();
    await shutdownPromise;
    assert.equal(saveCompleted, true);
  } finally {
    releaseSave?.();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

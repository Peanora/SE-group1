import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { verifyWebShell } from '../lib/runtime/web-delivery.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

function createLocalMockRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const dbPath = path.join(workspace, '.platform', 'tmp', 'test.sqlite');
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

function scriptedLlm(turns) {
  let index = 0;
  return {
    async chat({ messages, purpose }) {
      const step = turns[index++];
      assert.ok(step, `Unexpected LLM turn ${index} (${purpose})`);
      const response = typeof step === 'function' ? step(messages) : step;
      const usageKnown = response.usageKnown !== false;
      const inputTokens = usageKnown ? (response.inputTokens ?? 100) : null;
      const outputTokens = usageKnown ? (response.outputTokens ?? 50) : null;
      return {
        content: response.content ?? '',
        toolCalls: (response.toolCalls ?? []).map((call, i) => ({
          id: `call_${index}_${i + 1}`,
          name: call.name,
          arguments: call.arguments ?? {},
          argumentsText: JSON.stringify(call.arguments ?? {}),
          parseError: null,
        })),
        finishReason: response.toolCalls?.length ? 'tool_calls' : 'stop',
        usage: { inputTokens, outputTokens, usageKnown },
        receipt: {
          role: 'coding',
          purpose,
          model: 'mock-coder',
          finishReason: response.toolCalls?.length ? 'tool_calls' : 'stop',
          inputTokens,
          outputTokens,
          usageKnown,
          durationMs: 10,
          error: null,
        },
      };
    },
  };
}

test('agentic coder self-debugs a failing unit test via tool loop and freezes verified git commit', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-test-'));
  try {
    const llm = scriptedLlm([
      {
        // Turn 1: write buggy src/app.mjs + public/index.html + tests/app.test.mjs
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'export async function createApp() {',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Counter</h1>" };',
                '      if (req.path === "/api/add") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ sum: 999 }) };',
                '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'tests/app.test.mjs',
              content: [
                'import test from "node:test";',
                'import assert from "node:assert/strict";',
                'import { createApp } from "../src/app.mjs";',
                'test("add returns 3", async () => {',
                '  const app = await createApp({ databasePath: ":memory:" });',
                '  const res = await app.handle({ method: "GET", path: "/api/add", headers: {}, body: "" });',
                '  assert.equal(JSON.parse(res.body).sum, 3);',
                '  app.close();',
                '});',
              ].join('\n'),
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      // Turn 2: verify tool output contains the real assertion failure, then fix with edit_file + re-check
      messages => {
        const checkMsg = messages.filter(m => m.role === 'tool').at(-1);
        const parsed = JSON.parse(checkMsg.content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.tests.failed, 1);
        assert.match(parsed.tests.failures[0].message, /999|3/u);
        return {
          usageKnown: false,
          toolCalls: [
            {
              name: 'edit_file',
              arguments: { path: 'src/app.mjs', target: 'sum: 999', replacement: 'sum: 3' },
            },
            { name: 'run_self_check', arguments: {} },
          ],
        };
      },
      // Turn 3: self-check passed, call finish
      messages => {
        const checkMsg = messages.filter(m => m.role === 'tool').at(-1);
        const parsed = JSON.parse(checkMsg.content);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.tests.passed, 1);
        assert.equal(parsed.smoke.ok, true);
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Fixed /api/add to return 3.',
              checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', 'export async function createApp() {', 1),
            },
          }],
        };
      },
    ]);

    const result = await runAgenticCoder({
      llm,
      requirements: 'Build a simple endpoint /api/add returning sum: 3.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 6,
    });

    assert.equal(result.status, 'completed');
    assert.match(result.candidateCommit, /^[a-f0-9]{40}$/u);
    assert.match(result.sourceHash, /^[a-f0-9]{64}$/u);
    assert.equal(result.turns, 3);
    assert.equal(result.usage.calls, 3);
    assert.equal(result.usage.unknownUsageCalls, 1);
    assert.equal(result.usage.inputTokens, 200);
    await verifyWebShell({ workspace: result.workspace });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder blocks protected shell writes and rejects premature finish()', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-guard-'));
  try {
    const llm = scriptedLlm([
      {
        // Attempt to overwrite server.mjs, package.json, and escape path, plus write broken syntax
        toolCalls: [
          { name: 'write_file', arguments: { path: 'server.mjs', content: 'hacked' } },
          { name: 'write_file', arguments: { path: 'package.json', content: '{}' } },
          { name: 'write_file', arguments: { path: '../outside.mjs', content: 'x' } },
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: 'export function broken( {' } },
          { name: 'finish', arguments: { summary: 'Pretend done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', 'export function broken( {', 1) } },
        ],
      },
      messages => {
        const toolResults = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
        assert.equal(toolResults[0].ok, false);
        assert.match(toolResults[0].error, /platform-owned/u);
        assert.equal(toolResults[1].ok, false);
        assert.equal(toolResults[2].ok, false);
        // finish() was rejected because syntax check failed
        assert.equal(toolResults[4].ok, false);
        assert.equal(toolResults[4].accepted, false);
        assert.equal(toolResults[4].selfCheck.syntax.ok, false);
        const fixedSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close(){} }; }\n';
        return {
          toolCalls: [
            { name: 'write_file', arguments: { path: 'src/app.mjs', content: fixedSource } },
            // Missing checklistSelfCheck must also be rejected before accepting a valid build
            { name: 'finish', arguments: { summary: 'Missing checklist.' } },
          ],
        };
      },
      messages => {
        const toolResults = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
        const rejectedFinish = toolResults.at(-1);
        assert.equal(rejectedFinish.ok, false);
        assert.equal(rejectedFinish.accepted, false);
        assert.match(rejectedFinish.error, /incomplete or unverified coding checklist/u);
        const fixedSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close(){} }; }\n';
        return {
          toolCalls: [
            { name: 'finish', arguments: { summary: 'Actually fixed now.', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', fixedSource, 1) } },
          ],
        };
      },
    ]);

    const result = await runAgenticCoder({
      llm,
      requirements: 'Minimal page.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 5,
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
    await verifyWebShell({ workspace: result.workspace });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder stops cleanly after 2 consecutive no-progress turns', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-stall-'));
  try {
    const llm = scriptedLlm([
      { content: 'Thinking about it...', toolCalls: [] },
      { content: 'Still thinking...', toolCalls: [] },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Minimal page.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 6,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.turns, 2);
    assert.match(result.error, /2 consecutive turns/u);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

const STALL_APP = 'export async function createApp(){ return { async handle(){ return { status: 200, body: "old" }; }, close(){} }; }\n';
const editTurn = (target, replacement) => ({
  toolCalls: [{ name: 'edit_file', arguments: { path: 'src/app.mjs', target, replacement } }],
});

async function runWriteStreakFixture(t, turns) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-write-streak-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10 }));
  return runAgenticCoder({
    llm: scriptedLlm(turns), requirements: 'Return fixed.', rootDir,
    initialFiles: [{ path: 'src/app.mjs', content: STALL_APP }],
    allowedWritePaths: ['src/app.mjs'], useSandbox: false, startRuntime: createLocalMockRuntime(), maxTurns: 8,
  });
}

test('two rejected edits trigger a corrective message and the coder recovers on turn three', async t => {
  const result = await runWriteStreakFixture(t, [
    editTurn('missing text', 'fixed'),
    editTurn('missing text', 'fixed'),
    messages => {
      const nudge = messages.at(-1);
      assert.equal(nudge.role, 'user');
      assert.match(nudge.content, /edit_file.*src\/app\.mjs.*Target string not found/u);
      assert.match(nudge.content, /read_file.*startLine.*endLine.*allowedWritePaths/u);
      const correction = editTurn('old', 'fixed');
      correction.toolCalls.push({ name: 'finish', arguments: {
        summary: 'Fixed output.',
        checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', STALL_APP.replace('old', 'fixed')),
      } });
      return correction;
    },
  ]);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.turns, 3);
});

for (const [name, turn] of [
  ['mismatched', editTurn('missing text', 'fixed')],
  ['no-op', editTurn('old', 'old')],
]) {
  test(`five ${name} edits halt the rejected write streak`, async t => {
    const result = await runWriteStreakFixture(t, Array(5).fill(turn));
    assert.equal(result.status, 'failed');
    assert.equal(result.turns, 5);
    assert.match(result.error, /5 consecutive rejected write turns/u);
    if (name === 'no-op') assert.match(result.error, /no changes/u);
  });
}

test('agentic coder allows inspecting multiple files before editing during rework', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-rework-read-'));
  try {
    const initialFiles = [
      { path: 'src/app.mjs', content: 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>old</main>" }; }, close(){} }; }\n' },
      { path: 'public/index.html', content: '<main>old</main>\n' },
    ];
    const llm = scriptedLlm([
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/app.mjs' } }] },
      { toolCalls: [{ name: 'read_file', arguments: { path: 'public/index.html' } }] },
      { toolCalls: [{ name: 'edit_file', arguments: { path: 'src/app.mjs', target: 'old', replacement: 'fixed' } }, { name: 'finish', arguments: { summary: 'Fixed after reading both files.', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>fixed</main>" }; }, close(){} }; }\n', 1) } }] },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Render fixed.',
      rootDir,
      initialFiles,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 6,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder browserSmoke catches client JS pageerror in real Edge and lets coder self-fix', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-browser-smoke-'));
  try {
    const llm = scriptedLlm([
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'import fs from "node:fs";',
                'export async function createApp() {',
                '  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");',
                '  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: html };',
                '      if (req.path === "/app.js") return { status: 200, headers: { "content-type": "application/javascript" }, body: js };',
                '      return { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/index.html',
              content: '<!doctype html><html><body><main data-testid="app-root">Hello</main><div data-testid="empty-state" hidden>Empty</div><script src="/app.js"></script></body></html>',
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/app.js',
              content: 'undefinedBrokenFn();',
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      messages => {
        const checkMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkMsg.ok, false);
        assert.equal(checkMsg.smoke.browserSmoke.ok, false);
        assert.ok(checkMsg.smoke.browserSmoke.pageErrors.some(e => /undefinedBrokenFn/u.test(e)));
        assert.ok(checkMsg.smoke.browserSmoke.visibleTestIds.includes('app-root'));
        assert.ok(checkMsg.smoke.browserSmoke.hiddenTestIds.includes('empty-state'));
        return {
          toolCalls: [
            {
              name: 'edit_file',
              arguments: {
                path: 'public/app.js',
                target: 'undefinedBrokenFn();',
                replacement: 'document.querySelector("[data-testid=empty-state]").hidden = false;',
              },
            },
            { name: 'run_self_check', arguments: {} },
          ],
        };
      },
      messages => {
        const checkMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkMsg.ok, true);
        assert.equal(checkMsg.smoke.browserSmoke.ok, true);
        assert.ok(checkMsg.smoke.browserSmoke.visibleTestIds.includes('empty-state'));
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Fixed client JS error and unhid empty state.',
              checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', 'import fs from "node:fs";', 1),
            },
          }],
        };
      },
    ]);

    const result = await runAgenticCoder({
      llm,
      requirements: 'Render empty state cleanly.',
      rootDir,
      useSandbox: false,
      browserSmoke: true,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 5,
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder probe_browser runs declarative Edge interaction steps and reports real DOM text', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-probe-'));
  try {
    const llm = scriptedLlm([
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'import fs from "node:fs";',
                'export async function createApp() {',
                '  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");',
                '  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: html };',
                '      if (req.path === "/app.js") return { status: 200, headers: { "content-type": "application/javascript" }, body: js };',
                '      return { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/index.html',
              content: '<!doctype html><html><body><input data-testid="name-input"><button type="button" data-testid="add-btn">Add</button><div data-testid="greeting">Empty</div><script src="/app.js"></script></body></html>',
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/app.js',
              content: 'document.querySelector("[data-testid=add-btn]").addEventListener("click", () => { document.querySelector("[data-testid=greeting]").textContent = "Hi " + document.querySelector("[data-testid=name-input]").value; });',
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      {
        toolCalls: [
          {
            name: 'probe_browser',
            arguments: {
              viewport: 'desktop',
              steps: [
                { action: 'fill', testId: 'name-input', value: 'Taskflow' },
                { action: 'click', testId: 'add-btn' },
                { action: 'text', testId: 'greeting' },
                { action: 'assertNoOverflow' },
              ],
            },
          },
        ],
      },
      messages => {
        const probeMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(probeMsg.ok, true);
        assert.equal(probeMsg.steps.length, 4);
        assert.equal(probeMsg.steps[2].value, 'Hi Taskflow');
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Verified interactive flow via probe_browser.',
              checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', 'import fs from "node:fs";', 1),
            },
          }],
        };
      },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Interactive greeting.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      browserSmoke: true,
      maxTurns: 6,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder browserSmoke tolerates expected HTTP 401 on /api/auth/me during unauthenticated initial load', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-auth401-'));
  try {
    const llm = scriptedLlm([
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'import fs from "node:fs";',
                'export async function createApp() {',
                '  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");',
                '  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: html };',
                '      if (req.path === "/app.js") return { status: 200, headers: { "content-type": "application/javascript" }, body: js };',
                '      if (req.path === "/api/auth/me") return { status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "unauthorized" }) };',
                '      return { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/index.html',
              content: '<!doctype html><html><body><main data-testid="login-view">Please sign in</main><script src="/app.js"></script></body></html>',
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/app.js',
              content: 'fetch("/api/auth/me").catch(() => {});',
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      messages => {
        const checkMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkMsg.ok, true);
        assert.equal(checkMsg.smoke.browserSmoke.ok, true);
        assert.deepEqual(checkMsg.smoke.browserSmoke.failedRequests, []);
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Auth-gated homepage passed smoke cleanly.',
              checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', 'import fs from "node:fs";', 1),
            },
          }],
        };
      },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Auth gated web app.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      browserSmoke: true,
      maxTurns: 5,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 2);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

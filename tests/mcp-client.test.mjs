import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { callMcpTool, extractMcpReceiptError, probeMcpServer } from '../lib/integrations/mcp-client.mjs';
import { runMcpVerifiers } from '../lib/runtime/mcp-verifier.mjs';
import { buildDeliverySummary } from '../lib/agentic/reports.mjs';

const http = { transport: 'http', url: 'https://example.invalid/mcp', bearerToken: 'fixture-token' };
const stdio = { transport: 'stdio', command: 'mock-mcp', args: ['serve'] };

function httpFixture(finalResponse) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    const payload = JSON.parse(options.body);
    requests.push({ url, headers: options.headers, payload });
    if (payload.method === 'initialize') {
      return Response.json({ id: 1, result: { serverInfo: { name: 'fixture', version: '1' } } },
        { headers: { 'Mcp-Session-Id': 'session-1' } });
    }
    if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return finalResponse;
  };
  return { requests, fetchImpl };
}

test('E8 MCP HTTP probe carries the session through initialization and reads SSE tools', async () => {
  const response = new Response('data: {"id":2,"result":{"tools":[{"name":"search"},{"name":""}]}}\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } });
  const { requests, fetchImpl } = httpFixture(response);
  const result = await probeMcpServer(http, { fetchImpl });
  assert.deepEqual(requests.map(r => r.payload.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.equal(requests[0].headers['Mcp-Session-Id'], undefined);
  for (const request of requests.slice(1)) {
    assert.equal(request.url, http.url);
    assert.equal(request.headers.Authorization, 'Bearer fixture-token');
    assert.equal(request.headers['Mcp-Session-Id'], 'session-1');
  }
  assert.equal(result.serverName, 'fixture');
  assert.equal(result.toolCount, 1);
  assert.equal(result.tools[0].name, 'search');
});

test('E8 MCP HTTP forwards arguments and distinguishes tool errors from RPC failures', async () => {
  const tool = { name: 'search', arguments: { query: 'test' } };
  const content = [{ type: 'text', text: 'invalid input' }];
  const fixture = httpFixture(Response.json({ id: 2, result: { isError: true, content } }));
  const result = await callMcpTool(http, tool, fixture);
  assert.equal(fixture.requests[2].payload.method, 'tools/call');
  assert.deepEqual(fixture.requests[2].payload.params, tool);
  assert.equal(result.ok, false);
  assert.deepEqual(result.content, content);
  const failure = httpFixture(Response.json({ id: 2, error: { code: -32601, message: 'unknown method' } }));
  await assert.rejects(callMcpTool(http, tool, failure), /-32601.*unknown method/u);
});

function fakeChild(t) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = t.mock.fn();
  return child;
}

test('E8 MCP stdio handles split JSON lines and cleans up the child after a tool call', async t => {
  const child = fakeChild(t);
  const methods = [];
  child.stdin.on('data', chunk => {
    const { id, method } = JSON.parse(chunk.toString());
    methods.push(method);
    if (id === undefined) return;
    const result = method === 'initialize' ? {} : { content: [{ type: 'text', text: 'done' }] };
    const line = JSON.stringify({ id, result });
    child.stdout.write('server log\n' + line.slice(0, 5));
    child.stdout.write(line.slice(5) + '\n');
  });
  const result = await callMcpTool(stdio, { name: 'run' }, { spawnImpl: () => child });
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal(result.content[0].text, 'done');
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(child.kill.mock.callCount(), 1);
});

test('E8 MCP stdio rejects early process exit and cleans up once', async t => {
  const child = fakeChild(t);
  const pending = probeMcpServer(stdio, { spawnImpl: () => child });
  child.emit('exit', 7);
  await assert.rejects(pending, /exit 7/u);
  assert.equal(child.kill.mock.callCount(), 1);
});

test('probeMcpServer rejects empty Unity MCP tool lists with real editor.status diagnostics', async t => {
  const unityCfg = { id: 'unity-mcp', name: 'Unity 6 Live Editor MCP', presetId: 'unity-mcp', transport: 'stdio', command: 'unity.exe', args: ['mcp'] };
  let spawnCount = 0;
  const spawnImpl = () => {
    spawnCount += 1;
    const child = fakeChild(t);
    child.stdin.on('data', chunk => {
      const { id, method } = JSON.parse(chunk.toString());
      if (id === undefined) return;
      let result = {};
      if (method === 'initialize') result = { serverInfo: { name: 'unity-mcp', version: '1.0.0-beta.12' } };
      else if (method === 'tools/list') result = { tools: [] };
      else if (method === 'tools/call') {
        result = {
          isError: true,
          content: [{ type: 'text', text: 'Error: No Unity Editor instances found with reachable Pipeline servers.' }],
        };
      }
      child.stdout.write(`${JSON.stringify({ id, result })}\n`);
    });
    return child;
  };
  await assert.rejects(
    probeMcpServer(unityCfg, { spawnImpl }),
    err => err.code === 'mcp_host_unavailable'
      && /0 个工具/u.test(err.message)
      && /No Unity Editor instances found/u.test(err.message),
  );
  assert.equal(spawnCount, 2);
});

test('runMcpVerifiers preserves receipt error text, classifies host vs test failure, and deliverySummary reports failed api_test gate', async () => {
  assert.equal(
    extractMcpReceiptError({ content: [{ type: 'text', text: '\x1b[31mError:\x1b[0m   No Unity\nEditor' }] }),
    'Error: No Unity Editor',
  );
  const res = await runMcpVerifiers({
    verifiers: [
      { id: 'unity-editor-ready', serverId: 'unity-mcp', tool: 'editor.status', level: 'L2_ENGINEERING' },
      { id: 'unity-editmode', serverId: 'unity-mcp', tool: 'run_editmode_tests', level: 'L2_ENGINEERING' },
    ],
    resolveServer: () => ({ id: 'unity-mcp', enabled: true }),
    callTool: async (_server, call) => (call.name === 'editor.status'
      ? { ok: false, isError: true, content: [{ type: 'text', text: 'Error: No Unity Editor instances found with reachable Pipeline servers.' }] }
      : { ok: true, isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: false, failed: 2, passed: 5 }) }] }),
  });
  assert.equal(res.ok, false);
  assert.match(res.results[0].summary, /No Unity Editor instances found/u);
  assert.equal(res.results[0].failureKind, 'host_unavailable');
  assert.equal(res.results[1].failureKind, 'test_failure');

  const summary = buildDeliverySummary({
    status: 'failed',
    phase: 'api_test',
    executionMode: 'brownfield',
    error: 'MCP 外部宿主验收失败',
    nodeTraces: {
      coding: { status: 'passed', summary: 'ok' },
      api_test: { status: 'failed', summary: 'MCP 外部宿主验收失败：unity-editor-ready' },
    },
    brownfieldState: {
      brownfield: { testResult: { ok: true, command: 'npm test', exitCode: 0 } },
    },
  });
  const apiGate = summary.gates.find(g => g.id === 'api_test');
  assert.equal(apiGate?.status, 'failed');
  assert.match(apiGate?.detail || '', /npm test \(exit 0\).*外部验收失败/u);
});

test('runMcpVerifiers accepts verified Unity Pipeline 1.2.0 status payloads and fails closed on errors/compiling', async () => {
  const passPayloads = {
    'editor.status': { status: 'ready', compiling: false, domainReloadInProgress: false, unityVersion: '6000.6.5f1' },
    'script.recompile_status': { status: 'idle', failed: false, errors: [], compilationFailed: false },
    'console.status': { counts: { error: 0, warn: 0, log: 0 }, groundTruth: { compilationFailed: false, consoleErrors: 0 } },
  };
  const okRes = await runMcpVerifiers({
    verifiers: [
      { id: 'unity-editor-ready', serverId: 'unity-mcp', tool: 'editor.status', level: 'L2_ENGINEERING' },
      { id: 'unity-compile-clean', serverId: 'unity-mcp', tool: 'script.recompile_status', level: 'L2_ENGINEERING' },
      { id: 'unity-console-clean', serverId: 'unity-mcp', tool: 'console.status', level: 'L2_ENGINEERING' },
    ],
    resolveServer: () => ({ id: 'unity-mcp', enabled: true }),
    callTool: async (_server, call) => ({ ok: true, isError: false, content: [{ type: 'text', text: JSON.stringify(passPayloads[call.name]) }] }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.passedCount, 3);
  assert.equal(okRes.highestLevel, 'L2_ENGINEERING');

  const failPayloads = {
    'editor.status': { status: 'ready', compiling: true, domainReloadInProgress: false },
    'script.recompile_status': { status: 'idle', failed: true, errors: ['CS1002'], compilationFailed: true },
    'console.status': { counts: { error: 0 }, groundTruth: { compilationFailed: false, consoleErrors: 2 } },
    'unknown.tool': { status: 'ready' },
  };
  const failRes = await runMcpVerifiers({
    verifiers: [
      { id: 'ed', serverId: 'unity-mcp', tool: 'editor.status', level: 'L2_ENGINEERING' },
      { id: 'comp', serverId: 'unity-mcp', tool: 'script.recompile_status', level: 'L2_ENGINEERING' },
      { id: 'con', serverId: 'unity-mcp', tool: 'console.status', level: 'L2_ENGINEERING' },
      { id: 'unk', serverId: 'unity-mcp', tool: 'unknown.tool', level: 'L2_ENGINEERING' },
    ],
    resolveServer: () => ({ id: 'unity-mcp', enabled: true }),
    callTool: async (_server, call) => ({ ok: true, isError: false, content: [{ type: 'text', text: JSON.stringify(failPayloads[call.name]) }] }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.failedCount, 4);
});

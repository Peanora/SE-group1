import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { callMcpTool, probeMcpServer } from '../lib/integrations/mcp-client.mjs';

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

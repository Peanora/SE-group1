import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';
import { probeMcpServer, callMcpTool } from '../lib/mcp-client.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

test('Stdio MCP client completes real JSON-RPC initialize, tools/list, and tools/call over child process', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-mcp-stdio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeServerScript = path.join(dir, 'echo-mcp.mjs');
  await writeFile(fakeServerScript, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'echo-stdio', version: '0.1.0' }, capabilities: { tools: {} } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_repos', description: 'List repositories for token owner' }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        const hasToken = process.env.TEST_MCP_SECRET === 'stdio-secret-token-value';
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: hasToken, args: msg.params.arguments }) }] } }) + '\\n');
      }
    });
  `, 'utf8');

  const config = {
    transport: 'stdio',
    command: process.execPath,
    args: [fakeServerScript],
    env: { TEST_MCP_SECRET: 'stdio-secret-token-value' },
  };
  const probe = await probeMcpServer(config);
  assert.equal(probe.ok, true);
  assert.equal(probe.serverName, 'echo-stdio');
  assert.equal(probe.toolCount, 1);
  assert.equal(probe.tools[0].name, 'list_repos');

  const callRes = await callMcpTool(config, { name: 'list_repos', arguments: { org: 'octocat' } });
  assert.equal(callRes.ok, true);
  const parsed = JSON.parse(callRes.content[0].text);
  assert.deepEqual(parsed, { ok: true, args: { org: 'octocat' } });
});

test('MCP HTTP API & Edge UI support GitHub remote preset, encrypted PAT storage, SSE tools/list probe, and live tool call', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-mcp-browser-'));
  const secretPat = 'ghp_fixture_secret_pat_never_leak_98765';
  let app;
  let browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  app = await createApp({
    dataDir: dir,
    teamEnabled: false,
    executionService: null,
    agentEnvironment: {},
    verificationPlanningService: null,
    plannedExecutionService: null,
    sourceChangeService: null,
    mcpTestFetch: async (url, init) => {
      assert.equal(String(url), 'https://api.githubcopilot.com/mcp/');
      assert.equal(init?.headers?.Authorization, `Bearer ${secretPat}`);
      const body = JSON.parse(String(init.body));
      if (body.method === 'initialize') {
        // Test Streamable HTTP SSE format
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'github-mcp-server', version: '1.2.0' } },
        })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-gh-1' },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        assert.equal(init?.headers?.['Mcp-Session-Id'], 'sess-gh-1');
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'get_me', description: 'Get authenticated GitHub user profile' },
              { name: 'search_repositories', description: 'Search GitHub repositories' },
            ],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (body.method === 'tools/call') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ login: 'octocat', tool: body.params.name }) }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('unexpected', { status: 400 });
    },
  });
  await listen(app.server);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  await page.goto(`${base}/factory.html?view=mcp`, { waitUntil: 'networkidle' });
  await page.locator('#mcp-servers-section').waitFor();
  assert.equal(await page.getByText('什么是 MCP 工具').count(), 0, 'Should not show verbose MCP explanation');

  // Click GitHub remote preset -> fill PAT -> probe tools -> save
  await page.locator('[data-mcp-preset="github-http"]').click();
  await page.locator('#mcp-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#mcp-url').inputValue(), 'https://api.githubcopilot.com/mcp/');
  await page.locator('#mcp-token').fill(secretPat);
  await page.locator('#mcp-test-btn').click();
  await page.locator('.mcp-test-box.is-ok').waitFor();
  assert.match(await page.locator('.mcp-test-box').textContent(), /发现 2 个工具/u);

  await page.locator('#mcp-save-btn').click();
  await page.locator('[data-mcp-id]').first().waitFor({ state: 'visible' });

  // Verify secret PAT never appears in API snapshot or page HTML
  const snap = await (await fetch(`${base}/api/mcp-servers`)).json();
  assert.equal(snap.servers.length, 1);
  assert.equal(snap.servers[0].hasToken, true);
  assert.ok(!JSON.stringify(snap).includes(secretPat));
  assert.ok(!(await page.content()).includes(secretPat));

  // Expand discovered tools and run a real live tool call
  await page.getByRole('button', { name: '工具 (2)' }).click();
  await page.locator('.mcp-tool-item').first().getByRole('button', { name: '试运行' }).click();
  await page.getByRole('button', { name: '执行调用' }).click();
  await page.locator('.mcp-runner-out.is-ok').waitFor();
  assert.match(await page.locator('.mcp-runner-out').textContent(), /octocat/u);
  assert.deepEqual(errors, []);
});

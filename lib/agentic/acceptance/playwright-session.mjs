import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv } from '../../runtime/managed-process.mjs';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { scrubHostPaths } from '../coder/workspace.mjs';

const require = createRequire(import.meta.url);
// Use the same pinned transport and agent definitions as the official CLI.
const { Client, StdioClientTransport } = require('playwright-core/lib/utilsBundle');
const testEntry = require.resolve('@playwright/test');
const playwrightDir = path.dirname(createRequire(testEntry).resolve('playwright/package.json'));
const seedFile = 'tests/seed.spec.cjs';
const fileName = 'tests/generated.test.mjs';

export async function playwrightRole(role) {
  if (!['planner', 'generator', 'healer'].includes(role)) throw new Error('Unknown Playwright role');
  const source = await readFile(path.join(playwrightDir, 'lib', 'agents', 'playwright-test-' + role + '.agent.md'), 'utf8');
  const body = source.replace(/^---[\s\S]*?\r?\n---\r?\n/u, '').trim();
  return 'Playwright Test ' + role + '\n' + body;
}

async function writeSeed(dir, url, wsEndpoint) {
  const { origin, hostname, protocol } = new URL(url);
  if (protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(hostname)) throw new Error('Expected a local sandbox URL.');
  const config = {
    testDir: './tests', testMatch: '**/seed.spec.cjs', outputDir: './out', workers: 1, retries: 0,
    use: { browserName: 'chromium', connectOptions: { wsEndpoint }, locale: 'zh-CN',
      serviceWorkers: 'block', viewport: { width: 1280, height: 800 }, acceptDownloads: false },
  };
  await mkdir(path.join(dir, 'tests'));
  await writeFile(path.join(dir, 'playwright.config.cjs'), 'module.exports = ' + JSON.stringify(config));
  // Never load candidate files or generated test modules in the MCP worker.
  await writeFile(path.join(dir, seedFile), [
    'const { test } = require(' + JSON.stringify(testEntry) + ');',
    'test("Taskflow seed", async ({ page, context }) => {',
    '  const origin = ' + JSON.stringify(origin) + ';',
    '  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());',
    '  await context.routeWebSocket("**/*", socket => socket.close());',
    '  await page.goto(origin + "/", { waitUntil: "networkidle", timeout: 15000 });',
    '});',
  ].join('\n'));
}

const allowed = new Set([
  'browser_click', 'browser_fill_form', 'browser_type', 'browser_select_option', 'browser_press_key',
  'browser_snapshot', 'browser_generate_locator', 'browser_reload', 'browser_wait_for',
  'browser_verify_text_visible', 'browser_handle_dialog', 'browser_hover', 'browser_drag',
]);

function browserTool(tool) {
  const { name, description, inputSchema } = tool;
  const parameters = structuredClone(inputSchema);
  delete parameters.$schema;
  delete parameters.properties.filename;
  return { type: 'function', function: { name, description, parameters } };
}

function publicText(raw, url, dir) {
  return scrubHostPaths(raw.replaceAll(new URL(url).origin, '<app>').replace(/wss?:\/\/\S+/gu, '<browser>'), dir);
}

async function toolsForSession({ client, url, dir, signal, trace }) {
  const options = { signal, timeout: 45_000 };
  const { tools } = await client.listTools({}, options);
  const available = tools.filter(tool => allowed.has(tool.name)).map(browserTool);
  async function call(name, args = {}) {
    signal?.throwIfAborted();
    trace(name);
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    const raw = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (result.isError) throw new Error(name + ': ' + publicText(raw, url, dir).slice(0, 1200));
    return raw;
  }
  return {
    tools: available,
    async setup(plan) {
      const output = plan ? await call('generator_setup_page', { seedFile, plan }) : await call('planner_setup_page', { seedFile });
      return publicText(output, url, dir);
    },
    async inspect(name, args) {
      const tool = available.find(item => item.function.name === name);
      if (!tool || Object.keys(args).some(key => !Object.hasOwn(tool.function.parameters.properties, key))) {
        throw new Error('Disallowed Playwright action or argument: ' + name);
      }
      const output = await call(name, args);
      if (name === 'browser_snapshot') return publicText(output, url, dir);
      const snapshot = await call('browser_snapshot');
      return publicText(output.split('### Snapshot')[0] + '\n' + snapshot, url, dir);
    },
    async journal() {
      const log = await call('generator_read_log');
      // Drop the seed section entirely: it contains host paths and the private origin.
      const start = log.lastIndexOf('\n# Steps\n');
      if (start < 0) throw new Error('Missing Playwright generator journal.');
      return publicText(log.slice(start).split('\n# Best practices')[0], url, dir);
    },
    async write(code) {
      await call('generator_write_test', { fileName, code });
      if (await readFile(path.join(dir, fileName), 'utf8') !== code) throw new Error('Playwright test write mismatch.');
    },
  };
}

async function withServer({ dir, url, wsEndpoint, signal, trace }, task) {
  await writeSeed(dir, url, wsEndpoint);
  const client = new Client({ name: 'taskflow', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [require.resolve('@playwright/test/cli'), 'run-test-mcp-server', '--headless', '-c', 'playwright.config.cjs'],
    env: minimalEnv(), cwd: dir, stderr: 'ignore',
  });
  try {
    await client.connect(transport, { signal, timeout: 30_000 });
    return await task(await toolsForSession({ client, dir, url, signal, trace }));
  } finally {
    await client.close();
    if (transport.pid != null) throw new Error('Playwright MCP process termination unconfirmed.');
  }
}

async function closeChecked(handle, method) {
  const record = await handle[method]();
  if (!record?.terminationConfirmed || record.sourceUnchanged === false || record.status !== 'stopped') {
    throw new Error('Playwright exploration failed integrity or shutdown checks: ' + method);
  }
}

// Exploration has a disposable database, browser and test directory. Only the
// generated source crosses into the real acceptance worker after validation.
export async function withPlaywrightSession(opts, task) {
  const { startRuntime, launchBrowser, signal, executable, candidateFiles, trace } = opts;
  signal?.throwIfAborted();
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskflow-playwright-'));
  const workspace = path.join(root, 'app');
  const dir = path.join(root, 'agents');
  try {
    await mkdir(dir);
    await mkdir(workspace);
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: candidateFiles });
    await verifyWebShell({ workspace });
    const app = await startRuntime({ workspace, executable, signal, timeoutMs: 600_000, requestTimeoutMs: 12_000 });
    try {
      const browser = await launchBrowser({ signal });
      try {
        return await withServer({ dir, url: app.url, wsEndpoint: browser.wsEndpoint, trace, signal }, task);
      } finally { await closeChecked(browser, 'close'); }
    } finally { await closeChecked(app, 'stop'); }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

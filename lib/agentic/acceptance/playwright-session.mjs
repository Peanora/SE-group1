import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { cli, projects } from './playwright-native.mjs';
import { withBrowserProject } from './runner.mjs';

const require = createRequire(import.meta.url);
const { Client, StdioClientTransport } = require('playwright-core/lib/utilsBundle');
const packageRoot = path.dirname(createRequire(cli).resolve('playwright/package.json'));
const seedFile = 'tests/seed.spec.mjs';
const planFile = 'specs/plan.md';

export async function playwrightRole(role, completed = []) {
  if (!['planner', 'generator', 'healer'].includes(role)) throw new Error('Unknown Playwright role');
  const source = await readFile(path.join(packageRoot, 'lib', 'agents', 'playwright-test-' + role + '.agent.md'), 'utf8');
  const body = source.replace(/^---[\s\S]*?\r?\n---\r?\n/u, '');
  // Keep Playwright's investigation steps. The standalone remediation policy
  // permits changing expectations and skipping failures, which we cannot do.
  const instructions = role === 'healer' ? body.split(/^\d+\. \*\*Code Remediation\*\*/mu)[0] : body;
  return instructions.split('\n').filter(line => !completed.some(name => line.includes('`' + name + '`'))).join('\n').trim();
}

// No arbitrary navigation, filesystem tools, credential APIs or server-side JS.
// Page inspection stays inside the disposable browser and isolated app origin.
const browserTools = new Set([
  'browser_click', 'browser_fill_form', 'browser_type', 'browser_select_option', 'browser_press_key',
  'browser_snapshot', 'browser_generate_locator', 'browser_reload', 'browser_wait_for', 'browser_evaluate',
  'browser_verify_text_visible', 'browser_verify_element_visible', 'browser_verify_value', 'browser_handle_dialog',
  'browser_console_messages', 'browser_network_requests', 'browser_hover', 'browser_drag', 'browser_check', 'browser_uncheck',
]);

function asTool({ name, description, inputSchema }) {
  const parameters = structuredClone(inputSchema);
  delete parameters.$schema;
  delete parameters.properties.filename;
  return { type: 'function', function: { name, description, parameters } };
}

function testIds(list) {
  const ids = new Map();
  for (const line of list) {
    const match = line.match(/\[id=([\w-]+)\] \[project=([\w-]+)\]/u);
    if (!match || ids.has(match[2])) throw new Error('Expected one native test per generated file.');
    ids.set(match[2], match[1]);
  }
  if (ids.size !== projects.length || !projects.every(p => ids.has(p.name))) {
    throw new Error('Expected one Playwright test in the desktop project.');
  }
  return ids;
}

function detachedPage(error, project, completed) {
  const detached = /reading ['"]modalStates['"]|Target page, context or browser has been closed|page\.ariaSnapshot: Test ended\./u;
  if (error.name === 'AbortError' || !detached.test(error.message)) throw error;
  return { project, completed, detached: true, snapshot: 'Debugger page unavailable. Use the original native reports below.' };
}

// Sent to the official browser_evaluate tool. Return a boolean, never submit
// another form or return the contents of either field to the controller.
function disabledSignIn() {
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const password = [...document.querySelectorAll('input[type="password"]')].find(visible);
  const form = password?.form;
  if (!form || !password.value || !password.validity.valid || form.matches(':invalid')) return false;
  const fields = [...form.elements].filter(visible);
  const users = fields.filter(f => ['email', 'text'].includes(f.type));
  const buttons = fields.filter(f => f.type === 'submit');
  const last = performance.getEntriesByType('resource').filter(e => /\/login\/?$/iu.test(new URL(e.name).pathname)).at(-1);
  const refused = last?.responseStatus === 401 || /登录失败|用户名或密码错误|invalid credentials|incorrect password|login failed/iu.test(document.body.innerText);
  return refused && users.length === 1 && Boolean(users[0].value.trim()) && buttons.length === 1 && buttons[0].disabled;
}

async function blockedLogin(call, snapshot, output) {
  if (!/Received:\s*(?:<[^>]+>)?disabled|element is not enabled/iu.test(output)) return false;
  if (!/(?:login|sign.in|登录)/iu.test(output)) return false;
  if (!/button [^\n]*(?:登录|login|sign.in)[^\n]*\[disabled\]/iu.test(snapshot)) return false;
  if (/锁定|秒后|分钟后|稍后重试|too many|locked|try again in|rate.limit/iu.test(snapshot)) return false;
  const answer = await call('browser_evaluate', { intent: 'Check if the rejected sign-in can be corrected', function: '(' + disabledSignIn.toString() + ')' }, true);
  return /^\s*(?:### Result\s*)?true(?:\s|$)/u.test(answer);
}

// Require the same symptom in both the native failure and the debugger.
function repeatedDisplayFailure(snapshot, output) {
  if (/(?:logout|sign.out|退出登录)/iu.test(output) && /Received:\s*disabled|element is not enabled/iu.test(output) &&
    /button [^\n]*(?:退出登录|登出|logout|sign.out|log.out)[^\n]*\[disabled\]/iu.test(snapshot)) {
    return 'The logout control stayed disabled on the native run and in debug. Restore the control on all completion paths and allow a switch after saving.';
  }
  const expected = /\bExpected[^\n]+/iu.exec(output)?.[0] ?? '';
  const token = /\bReceived(?: string)?:[^\n]*?([:：]\s*(?:undefined|NaN|\[object Object\]))/imu.exec(output)?.[1];
  if (expected && token && !expected.includes(token.slice(1).trim()) && snapshot.includes(token)) {
    return 'Rendered ' + token.trim() + ' in a labeled field during native run and debug. Check the response keys used by the UI.';
  }
  return null;
}

async function inspectFailure(call, project, completed) {
  try {
    const snapshot = await call('browser_snapshot');
    const observed = repeatedDisplayFailure(snapshot, completed.test_run);
    if (observed) return { project, applicationError: observed };
    if (await blockedLogin(call, snapshot, completed.test_run)) {
      return { project, applicationError: 'Submit stayed disabled after rejected login. The visible form is filled and passes native validation after the rejection. Review the in-flight flag and allow another attempt without reload.' };
    }
    return { project, completed, snapshot };
  } catch (error) {
    // The stock debugger sometimes tears down the page while paused. Keep
    // both native reports and let the healer propose a fully re-run draft.
    return detachedPage(error, project, completed);
  }
}

export async function runCase(call, fileName, title) {
  const list = (await call('test_list')).split('\n').filter(line => line.includes(path.basename(fileName) + ':'));
  const ids = testIds(list);
  const output = await call('test_run', { locations: [fileName] });
  // The official test_run method returns ListReporter text even on failure.
  // Check the discovered IDs and the runner's pass count.
  const failed = output.match(/^\s*\d+\) \[id=([\w-]+)\] \[project=([\w-]+)\]/mu);
  if (!failed) {
    const complete = [...ids.values()].every(id => output.includes('[id=' + id + ']'));
    const passed = Number(output.match(/\b(\d+) passed \(/u)?.[1]);
    if (complete && passed === ids.size && !/\d+ (?:failed|skipped|flaky|interrupted)/u.test(output)) return null;
    throw new Error('Incomplete Playwright run: ' + output.slice(-1300));
  }
  const [, id, project] = failed;
  if (ids.get(project) !== id) throw new Error('Unexpected Playwright failure identity.');
  // A teardown assertion runs after the page step. There is no failing locator
  // to pause on, and debugging it used to destroy the entire acceptance round.
  const defect = /Error: (?:Unexpected browser errors|Horizontal overflow)\b/u;
  const diagnostic = text => ({ project, applicationError: text.slice(text.search(defect), text.search(defect) + 2600) });
  if (defect.test(output)) return diagnostic(output);
  let debug;
  try {
    debug = await call('test_debug', { test: { id, title } });
  } catch (cause) {
    if (defect.test(cause.message)) return diagnostic(cause.message);
    return detachedPage(cause, project, { test_list: list.join('\n'), test_run: output, test_debug: cause.message });
  }
  if (defect.test(debug)) return diagnostic(debug);
  if (!debug.includes('Paused on error')) {
    if (/\b1 passed\b/u.test(debug)) return {
      project,
      applicationError: 'Intermittent failure in ' + title + '. The same case passed in debug. Investigate timing before release.\n' + output.slice(-2000),
    };
    return detachedPage(new Error('Debug did not reach the failing step in ' + title + ': ' + debug.slice(-720)),
      project, { test_list: list.join('\n'), test_run: output, test_debug: debug });
  }
  return inspectFailure(call, project, { test_list: list.join('\n'), test_run: output, test_debug: debug });
}

// The bundled MCP SDK retains a cancellation callback on each signal.
// Detach completed requests from the long-lived workflow signal.
export async function withMcpSignal(parent, task) {
  if (!parent) return task(undefined);
  parent.throwIfAborted();
  const child = new AbortController();
  const cancel = () => child.abort(parent.reason);
  parent.addEventListener('abort', cancel, { once: true });
  try {
    return await task(child.signal);
  } finally {
    parent.removeEventListener('abort', cancel);
  }
}

async function sessionTools(client, project, signal, trace) {
  const { dir, clean } = project;
  const request = fn => withMcpSignal(signal, active => fn({ signal: active, timeout: 120_000 }));
  const { tools } = await request(options => client.listTools({}, options));
  const catalog = new Map(tools.map(t => [t.name, asTool(t)]));
  async function call(name, args = {}, interactive = false) {
    signal?.throwIfAborted();
    trace(name);
    const result = await request(options => client.callTool({ name, arguments: args }, undefined, options));
    const raw = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (result.isError && !interactive) throw new Error(name + ': ' + clean(raw).slice(0, 1200));
    if (name === 'generator_read_log') {
      const start = raw.lastIndexOf('\n# Steps\n');
      if (start < 0) throw new Error('Missing Playwright generator journal.');
      return clean(raw.slice(start));
    }
    return clean(raw);
  }
  return {
    tools(role, completed) {
      const names = [...browserTools, role === 'planner' ? 'planner_save_plan' : 'generator_write_test'];
      if (role === 'generator') names.push('generator_read_log');
      const live = names.map(name => catalog.get(name)).filter(Boolean);
      const recorded = completed.map(name => asTool({
        name, description: 'Read the original ' + name + ' result for this case without restarting or changing the page.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }));
      return [...live, ...recorded];
    },
    async setup(plan) {
      const view = projects[0].name;
      const name = plan ? 'generator_setup_page' : 'planner_setup_page';
      const snapshot = await call(name, plan ? { seedFile, plan, project: view } : { seedFile, project: view });
      return { [name]: snapshot };
    },
    async savePlan(plan) {
      await call('planner_save_plan', { ...plan, fileName: planFile });
      return readFile(path.join(dir, planFile), 'utf8');
    },
    async inspect(name, args) {
      const fields = catalog.get(name)?.function.parameters.properties;
      if (!browserTools.has(name) || !fields || Object.keys(args).some(key => !Object.hasOwn(fields, key))) {
        throw new Error('Disallowed Playwright action or argument: ' + name);
      }
      const output = await call(name, args, true);
      if (name === 'browser_snapshot') return output;
      return output.split('### Snapshot')[0] + '\n' + await call('browser_snapshot');
    },
    journal: () => call('generator_read_log'),
    async write(fileName, code) {
      if (!/^tests\/case-\d+\.spec\.mjs$/u.test(fileName)) throw new Error('Invalid Playwright test path.');
      await call('generator_write_test', { fileName, code });
      if (await readFile(path.join(dir, fileName), 'utf8') !== code) throw new Error('Playwright test write mismatch.');
    },
    runCase: (fileName, title) => runCase(call, fileName, title),
  };
}

async function withServer(project, signal, trace, task) {
  await writeFile(path.join(project.dir, seedFile), [
    'import { test } from "./fixtures.mjs";',
    'test("Taskflow seed", async ({ page }) => { await page.locator("body").waitFor(); });',
  ].join('\n'));
  const client = new Client({ name: 'taskflow', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, 'run-test-mcp-server', '--headless', '-c', 'playwright.config.cjs'],
    env: project.env, cwd: project.dir, stderr: 'ignore',
  });
  try {
    await withMcpSignal(signal, active => client.connect(transport, { signal: active, timeout: 30_000 }));
    return await task(await sessionTools(client, project, signal, trace));
  } finally {
    await client.close();
    if (transport.pid != null) throw new Error('Playwright MCP process termination unconfirmed.');
  }
}

export async function withPlaywrightSession(opts, task) {
  const { startRuntime, launchBrowser, signal, executable, candidateFiles, trace } = opts;
  signal?.throwIfAborted();
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskflow-playwright-'));
  const workspace = path.join(root, 'app');
  const testDir = path.join(root, 'agents');
  const processes = [];
  try {
    await mkdir(workspace);
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: candidateFiles });
    await verifyWebShell({ workspace });
    const result = await withBrowserProject({
      workspace, executable, combinedSignal: signal, startRuntime, launchBrowser, testDir,
      processes, authoring: true, timeoutMs: 600_000,
    }, project => withServer(project, signal, trace, task));
    if (!processes.length || processes.some(r => !r.terminationConfirmed || r.sourceUnchanged === false || r.status !== 'stopped')) {
      throw new Error('Playwright authoring failed integrity or shutdown checks.');
    }
    await verifyWebShell({ workspace });
    return result;
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

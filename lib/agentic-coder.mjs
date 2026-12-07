import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';
import { getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from './web-delivery.mjs';
import { startWebRuntime } from './web-runtime.mjs';
import { createWindowsSandbox } from './windows-sandbox.mjs';
import { summarizeReceipts } from './agentic-llm.mjs';

const SHA1 = /^[a-f0-9]{40}$/u;
const TEST_FILE_PATTERN = /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u;
const PROTECTED_SHELL_PATHS = new Set(['package.json', 'package-lock.json', 'server.mjs', 'START-HERE.md', '.env.example', '.gitignore']);
const MAX_TOOL_OUTPUT_CHARS = 8000;
const digest = value => createHash('sha256').update(value).digest('hex');

export function computeSourceHash(files) {
  return digest(JSON.stringify(validateProjectFiles(files)));
}

function scrubHostPaths(text, workspace) {
  if (typeof text !== 'string' || !text) return '';
  let cleaned = text;
  if (workspace) {
    const posix = workspace.replace(/\\/gu, '/');
    const escapedWin = workspace.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const escapedPosix = posix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    cleaned = cleaned.replace(new RegExp(`file:///${escapedPosix}/?`, 'giu'), '');
    cleaned = cleaned.replace(new RegExp(`${escapedWin}[\\\\/]?`, 'giu'), '');
    cleaned = cleaned.replace(new RegExp(`${escapedPosix}/?`, 'giu'), '');
  }
  cleaned = cleaned.replace(/[A-Za-z]:\\[^\s"'`)]+/gu, '<host-path>');
  cleaned = cleaned.replace(/file:\/\/\/[A-Za-z]:\/[^\s"'`)]+/gu, '<host-url>');
  return cleaned.length > MAX_TOOL_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...(truncated)`
    : cleaned;
}

const NODE_TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { readFileSync } = require('node:fs');
const { resolve, relative } = require('node:path');
const { run } = require('node:test');

(async () => {
  const cwd = process.cwd();
  const paths = JSON.parse(readFileSync(0, 'utf8'));
  const files = paths.map(file => resolve(cwd, file));
  let passed = 0;
  let failed = 0;
  const failures = [];
  for await (const event of run({ files, isolation: 'process', concurrency: 1 })) {
    if (event.type === 'test:pass' && event.data?.nesting === 0) passed += 1;
    if (event.type === 'test:fail') {
      if (event.data?.nesting === 0) failed += 1;
      if (failures.length < 12) {
        const err = event.data?.details?.error;
        const cause = err?.cause ?? err;
        failures.push({
          file: event.data?.file ? relative(cwd, event.data.file).replace(/\\/g, '/') : null,
          name: event.data?.name ?? 'unknown',
          message: String(cause?.message ?? err?.message ?? 'test failed').slice(0, 600),
          stack: String(cause?.stack ?? err?.stack ?? '').slice(0, 1200),
        });
      }
    }
  }
  const success = failed === 0;
  process.stdout.write(JSON.stringify({ success, passed, failed, failures }));
  if (!success) process.exitCode = 1;
})().catch(cause => {
  process.stdout.write(JSON.stringify({
    success: false,
    passed: 0,
    failed: 1,
    failures: [{ file: null, name: 'runner', message: String(cause?.message ?? 'runner failed').slice(0, 600), stack: '' }],
  }));
  process.exitCode = 1;
});
`;

export const CODER_TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List all project files currently in the isolated candidate workspace.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a project file from the isolated candidate workspace (src/, public/, tests/, migrations/, docs/, README.md).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path, e.g. src/app.mjs' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or completely overwrite a project file under src/, public/, tests/, migrations/, docs/, or README.md. Never write server.mjs, package.json, runtime/*, or .env.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path, e.g. src/app.mjs or public/app.js' },
          content: { type: 'string', description: 'Complete UTF-8 file contents' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact substring in an existing project file. Prefer this for targeted bug fixes.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path' },
          target: { type: 'string', description: 'Exact existing text to replace' },
          replacement: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence if true (default false)' },
        },
        required: ['path', 'target', 'replacement'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete an obsolete project file under src/, public/, tests/, migrations/, or docs/.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path to remove' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_self_check',
      description: 'Run syntax check on JS/MJS files, run tests/*.test.mjs in the sandbox, and start src/app.mjs in the protected runtime to verify GET / responds cleanly. Always run this after writing or editing code.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: 'Declare the implementation complete once run_self_check has passed on your latest code.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Concise summary of implemented routes, data model, UI testids, and fixes.' },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    },
  },
]);

export function buildCoderSystemPrompt() {
  return [
    'You are an autonomous full-stack Web Coding Agent working inside a controlled, isolated workspace.',
    'Implement the user requirements completely, cleanly, and with zero third-party npm packages (Node.js >= 22.21 built-ins only).',
    '',
    '## Platform Runtime Contract (STRICT — MUST FOLLOW)',
    '1. Entry module MUST be `src/app.mjs` exporting `export async function createApp({ databasePath })` returning `{ async handle(request), close() }`.',
    '2. `request` is `{ method, path, headers, body }` where `body` is a UTF-8 string (never a Node stream), `path` includes query string (parse via `new URL(request.path, "http://localhost")`), and `headers` keys are lowercased (`content-type`, `accept`, `cookie`).',
    '3. `handle(request)` MUST return `{ status, headers, body }` where `status` is 200-599, `headers` only uses `content-type`, `cache-control`, `set-cookie`, `location`, and `body` is a UTF-8 string or Buffer (<= 256 KiB; for 204/205/304 `body` MUST be `""`).',
    '4. Strict CSP is enforced on every page: `default-src \'self\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; img-src \'self\'; object-src \'none\'; base-uri \'none\'; form-action \'self\'`.',
    '   - NEVER use inline `<script>`, inline `<style>`, `style="..."` is ok only in CSS classes (prefer CSS classes in `public/styles.css`), NEVER use inline event handlers like `onclick="..."`, NEVER load external fonts/CDNs.',
    '   - Serve HTML at `GET /` (`public/index.html`) and static JS/CSS files (`public/app.js`, `public/styles.css`) via `src/app.mjs`.',
    '5. Persistence: if the requirement needs persistence, use Node 22 built-in `import { DatabaseSync } from "node:sqlite"` with `new DatabaseSync(databasePath)`. Note: `DatabaseSync` does NOT have `.transaction()` — use explicit `db.exec("BEGIN")` / `COMMIT` / `ROLLBACK`. Close the DB in `close()`.',
    '6. Cookies (if auth/sessions are needed): cookie names MUST start with `app_` and include `HttpOnly; Path=/` (no `Domain=`).',
    '7. Allowed file locations ONLY: `src/`, `public/`, `tests/`, `migrations/`, `docs/`, `README.md`. NEVER write `server.mjs`, `package.json`, `runtime/*`, or `.env` (platform owns the launcher).',
    '8. UI Quality & Testability:',
    '   - Responsive layout that works cleanly at BOTH Desktop (1280x800) and Mobile/Narrow (390x844) with zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).',
    '   - Include `[hidden] { display: none !important; }` in `public/styles.css` so the HTML `hidden` attribute is never overridden by class `display` rules; verify empty states become visible on initial empty load.',
    '   - Keep success/error status banners visible after form submissions and actions — never let a follow-up `loadAll()`/`refresh()` immediately wipe or overwrite a freshly shown banner.',
    '   - Put clear, stable `data-testid="..."` attributes on every form, input, button, filter, list container, item card, empty state, and error/status banner.',
    '   - Avoid `window.alert`, `window.confirm`, `window.prompt` (use in-page UI controls/messages instead).',
    '   - Never leave uncaught JS exceptions or console errors.',
    '   - Ensure every create/update/delete/filter/status change updates the UI reliably and persists across full page reloads when persistence is required.',
    '9. Workflow:',
    '   - IMPORTANT: Call multiple `write_file` tools in parallel in a SINGLE turn (e.g. write `src/*` together, then `public/*` + `tests/app.test.mjs` together) to minimize turns and keep the code clean and modular (3–6 focused files, avoid over-fragmenting into 10 tiny files).',
    '   - Write a concise `tests/app.test.mjs` using `node:test` and `node:assert/strict` that imports `../src/app.mjs` directly and verifies core API behavior, validation/error cases, state transitions, and persistence across `close()` + reopen on the same `databasePath`.',
    '   - SANDBOX RULE FOR `tests/app.test.mjs`: The workspace directory is READ-ONLY during `run_self_check`; ONLY `os.tmpdir()` is writable! ALWAYS create temporary SQLite files inside `os.tmpdir()` with a unique filename (e.g. `path.join(os.tmpdir(), "app-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".sqlite")`), and ignore `EPERM`/`EBUSY` if deleting temp files in cleanup.',
    '   - Call `run_self_check` to verify syntax, unit tests, and protected runtime `GET /` startup.',
    '   - If `run_self_check` reports any error, fix it with `edit_file` and re-run `run_self_check` until it passes.',
    '   - Call `finish` only after `run_self_check` succeeds.',
  ].join('\n');
}

async function runSyntaxCheck(workspace, files, signal) {
  const jsFiles = files.filter(file => /\.(?:mjs|cjs|js)$/u.test(file.path));
  const errors = [];
  for (const file of jsFiles) {
    signal?.throwIfAborted();
    const target = path.join(workspace, ...file.path.split('/'));
    const res = await runProcess(process.execPath, ['--check', target], {
      cwd: workspace,
      env: minimalEnv(),
      signal,
      timeoutMs: 10_000,
      maxOutputBytes: 32_768,
    });
    if (res.exitCode !== 0 || !res.terminationConfirmed) {
      errors.push({
        file: file.path,
        error: scrubHostPaths((res.stderr || res.stdout || 'syntax error').trim(), workspace),
      });
    }
  }
  return { ok: errors.length === 0, checked: jsFiles.length, errors };
}

async function runCandidateNodeTests({ workspace, files, executable, sandbox, signal, timeoutMs = 45_000 }) {
  const testFiles = files.filter(file => TEST_FILE_PATTERN.test(file.path)).map(file => file.path);
  if (!testFiles.length) {
    return { ok: true, skipped: true, passed: 0, failed: 0, failures: [], terminationConfirmed: true };
  }
  const platformDir = path.join(workspace, '.platform');
  const tmpDir = path.join(platformDir, 'tmp');
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const runnerFile = path.join(platformDir, 'runner.cjs');
  await writeFile(runnerFile, NODE_TEST_RUNNER_SOURCE, 'utf8');

  let result;
  if (sandbox) {
    result = await sandbox.run({
      workspace,
      runnerFile,
      input: JSON.stringify(testFiles),
      signal,
      timeoutMs,
      maxOutputBytes: 128 * 1024,
    });
  } else {
    const env = minimalEnv({ TEMP: tmpDir, TMP: tmpDir });
    result = await runProcess(process.execPath, [runnerFile], {
      cwd: workspace,
      env,
      input: JSON.stringify(testFiles),
      signal,
      timeoutMs,
      maxOutputBytes: 128 * 1024,
    });
  }

  let parsed = null;
  try {
    parsed = JSON.parse((result.stdout || '').trim());
  } catch { /* fallback below */ }

  if (parsed && typeof parsed === 'object') {
    return {
      ok: Boolean(parsed.success && result.exitCode === 0 && result.terminationConfirmed),
      skipped: false,
      passed: Number(parsed.passed) || 0,
      failed: Number(parsed.failed) || 0,
      failures: (Array.isArray(parsed.failures) ? parsed.failures : []).map(item => ({
        file: item.file ?? null,
        name: item.name ?? 'test',
        message: scrubHostPaths(item.message ?? '', workspace),
        stack: scrubHostPaths(item.stack ?? '', workspace),
      })),
      stderr: scrubHostPaths(result.stderr ?? '', workspace),
      terminationConfirmed: Boolean(result.terminationConfirmed),
      exitCode: result.exitCode,
    };
  }
  return {
    ok: false,
    skipped: false,
    passed: 0,
    failed: 1,
    failures: [{
      file: testFiles[0],
      name: 'node_test_runner',
      message: scrubHostPaths((result.stderr || result.stdout || `node test runner exited with ${result.exitCode}`).trim(), workspace),
      stack: '',
    }],
    terminationConfirmed: Boolean(result.terminationConfirmed),
    exitCode: result.exitCode,
  };
}

async function probeHeadlessEdgeSmoke({ url, signal, timeoutMs = 18_000 }) {
  const result = {
    ok: false,
    skipped: false,
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    desktopOverflow: false,
    mobileOverflow: false,
    visibleTestIds: [],
    hiddenTestIds: [],
    error: null,
  };
  let browser = null;
  try {
    const pw = await import('playwright-core');
    const chromium = pw.chromium ?? pw.default?.chromium;
    if (!chromium) throw new Error('Playwright chromium driver unavailable.');
    signal?.throwIfAborted();
    browser = await chromium.launch({
      channel: 'msedge',
      headless: true,
      chromiumSandbox: true,
      env: minimalEnv(),
      timeout: Math.min(10_000, timeoutMs),
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-extensions',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ],
    });
    const origin = new URL(url).origin;
    const inspectViewport = async (name, viewport) => {
      const context = await browser.newContext({ viewport, locale: 'zh-CN' });
      try {
        const page = await context.newPage();
        await page.route('**/*', route => {
          const reqUrl = route.request().url();
          if (reqUrl.startsWith(origin) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
            return route.continue();
          }
          result.failedRequests.push(`blocked external request: ${reqUrl}`);
          return route.abort();
        });
        page.on('pageerror', err => {
          const stack = typeof err?.stack === 'string'
            ? err.stack.split('\n').slice(0, 5).map(l => l.replace(new RegExp(origin.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu'), '')).join(' | ')
            : String(err?.message || err);
          result.pageErrors.push(`[${name}] ${stack.slice(0, 500)}`);
        });
        page.on('console', msg => {
          if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
            result.consoleErrors.push(`[${name}] ${msg.text().slice(0, 300)}`);
          }
        });
        page.on('response', res => {
          if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
            result.failedRequests.push(`[${name}] HTTP ${res.status()} ${new URL(res.url()).pathname}`);
          }
        });
        await page.goto(new URL('/', url).href, { waitUntil: 'networkidle', timeout: Math.min(12_000, timeoutMs) });
        const dom = await page.evaluate(() => {
          const visibleTestIds = [];
          const hiddenTestIds = [];
          for (const el of document.querySelectorAll('[data-testid]')) {
            const id = el.getAttribute('data-testid');
            if (!id) continue;
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            const isHidden = el.hidden || style.display === 'none' || style.visibility === 'hidden' || (rect.width === 0 && rect.height === 0);
            if (isHidden) {
              if (hiddenTestIds.length < 40) hiddenTestIds.push(id);
            } else if (visibleTestIds.length < 40) {
              visibleTestIds.push(id);
            }
          }
          return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            textLen: (document.body?.innerText || '').trim().length,
            visibleTestIds,
            hiddenTestIds,
          };
        });
        const overflow = dom.scrollWidth > dom.innerWidth + 1;
        if (name === 'desktop') {
          result.desktopOverflow = overflow;
          result.visibleTestIds = dom.visibleTestIds;
          result.hiddenTestIds = dom.hiddenTestIds;
        } else {
          result.mobileOverflow = overflow;
        }
        return dom.textLen > 0;
      } finally {
        await context.close().catch(() => {});
      }
    };
    const desktopHasText = await inspectViewport('desktop', { width: 1280, height: 800 });
    const mobileHasText = await inspectViewport('mobile', { width: 390, height: 844 });
    result.ok = Boolean(
      desktopHasText
      && mobileHasText
      && result.pageErrors.length === 0
      && result.consoleErrors.length === 0
      && result.failedRequests.length === 0
      && !result.desktopOverflow
      && !result.mobileOverflow,
    );
    if (!result.ok && !result.error) {
      const reasons = [];
      if (result.pageErrors.length) reasons.push(`pageErrors: ${result.pageErrors.slice(0, 3).join('; ')}`);
      if (result.consoleErrors.length) reasons.push(`consoleErrors: ${result.consoleErrors.slice(0, 3).join('; ')}`);
      if (result.failedRequests.length) reasons.push(`failedRequests: ${result.failedRequests.slice(0, 3).join('; ')}`);
      if (result.desktopOverflow) reasons.push('desktop horizontal overflow');
      if (result.mobileOverflow) reasons.push('mobile (390px) horizontal overflow');
      if (!desktopHasText || !mobileHasText) reasons.push('empty page body');
      result.error = reasons.join(' | ');
    }
  } catch (cause) {
    result.error = String(cause?.message || 'browser smoke failed').slice(0, 400);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return result;
}

async function runRuntimeSmoke({ workspace, executable, startRuntime = startWebRuntime, browserSmoke = false, signal, timeoutMs = 35_000 }) {
  let runtime = null;
  const smoke = { ok: false, started: false, status: null, contentType: null, startupDiagnostic: null, browserSmoke: null, error: null, terminationConfirmed: false };
  try {
    runtime = await startRuntime({
      workspace,
      executable,
      signal,
      timeoutMs,
      requestTimeoutMs: Math.min(8000, timeoutMs),
    });
    smoke.started = true;
    const response = await fetch(new URL('/', runtime.url), {
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(8000, timeoutMs))]),
    });
    smoke.status = response.status;
    smoke.contentType = response.headers.get('content-type') || '';
    const body = await response.text();
    if (response.status >= 200 && response.status < 400 && body.trim().length > 0) {
      smoke.ok = true;
      if (browserSmoke && /text\/html/iu.test(smoke.contentType)) {
        smoke.browserSmoke = await probeHeadlessEdgeSmoke({ url: runtime.url, signal, timeoutMs: Math.min(20_000, timeoutMs) });
        if (!smoke.browserSmoke.ok) {
          smoke.ok = false;
          smoke.error = `Browser smoke failed: ${smoke.browserSmoke.error}`;
        }
      }
    } else {
      smoke.error = `GET / returned HTTP ${response.status} (body length ${body.length})`;
    }
  } catch (cause) {
    smoke.error = scrubHostPaths(cause?.message ?? 'runtime startup failed', workspace);
    smoke.startupDiagnostic = cause?.result?.startupDiagnostic ?? null;
  } finally {
    if (runtime) {
      try {
        const stopped = await runtime.stop();
        smoke.terminationConfirmed = stopped?.terminationConfirmed === true;
        if (!smoke.terminationConfirmed || stopped?.sourceUnchanged === false || (smoke.ok && stopped?.exitCode !== 0)) {
          smoke.ok = false;
          smoke.error = smoke.error || `Runtime did not stop cleanly (status=${stopped?.status}, exitCode=${stopped?.exitCode}).`;
        }
      } catch {
        smoke.ok = false;
        smoke.terminationConfirmed = false;
      }
    } else {
      smoke.terminationConfirmed = true;
    }
  }
  return smoke;
}

export async function commitCandidateWorkspace({ workspace, files, baseCommit = null, baseWorkspace = null, signal, timeoutMs = 20_000 }) {
  const shell = await getWebShellFiles();
  const shellPaths = shell.map(file => file.path);
  const env = {
    ...minimalEnv({ PATH: process.env.PATH || '' }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  await mkdir(path.join(workspace, '.platform'), { recursive: true, mode: 0o700 });
  async function git(args) {
    signal?.throwIfAborted();
    const res = await runProcess('git', [
      '-c', 'core.hooksPath=.platform/no-hooks',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false',
      '-c', 'core.longpaths=true',
      '-c', 'commit.gpgsign=false',
      ...args,
    ], { cwd: workspace, env, signal, timeoutMs, maxOutputBytes: 65_536 });
    if (res.terminationConfirmed !== true || res.exitCode !== 0 || res.stopReason) {
      throw new Error(`Git 操作失败 (${args[0]}): ${res.stderr || res.stdout || res.exitCode}`);
    }
    return res.stdout;
  }
  await git(['init', '--quiet', '--template=', '--object-format=sha1']);
  if (baseCommit && baseWorkspace) {
    await git(['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', path.join(baseWorkspace, '.git'), baseCommit]);
    await git(['update-ref', 'HEAD', baseCommit]);
  }
  await git(['--literal-pathspecs', 'add', '--force', '--', ...shellPaths, ...files.map(file => file.path)]);
  await git(['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@localhost', 'commit', '--quiet', '--allow-empty', '-m', 'Freeze agentic candidate']);
  const commit = (await git(['rev-parse', 'HEAD'])).trim();
  if (!SHA1.test(commit)) throw new Error('固定候选缺少有效的 Git 提交哈希。');

  const tree = new Map((await git(['ls-tree', '-rz', '--full-tree', commit])).split('\0').filter(Boolean).map(line => {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/su.exec(line);
    if (!match) throw new Error('候选 Git 树包含非普通文件。');
    return [match[2], match[1]];
  }));
  for (const file of files) {
    const bytes = Buffer.from(file.content);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (tree.get(file.path) !== blob) throw new Error(`固定 Git 版本与候选文件 ${file.path} 不一致。`);
  }
  return { candidateCommit: commit, shellHash: digest(JSON.stringify(shell)) };
}

function validateFilePathForTool(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, error: 'path must be a non-empty relative POSIX path.' };
  }
  const normalized = rawPath.trim().replace(/^\/+/u, '');
  if (PROTECTED_SHELL_PATHS.has(normalized) || normalized.startsWith('runtime/') || normalized.startsWith('.platform/') || normalized.startsWith('.git/')) {
    return { ok: false, error: `Path "${normalized}" is platform-owned and read-only. Only write files under src/, public/, tests/, migrations/, docs/, or README.md.` };
  }
  if (normalized.startsWith('tests/') && /\.test\.[cm]?js$/u.test(normalized) && !TEST_FILE_PATTERN.test(normalized)) {
    return { ok: false, error: 'Test files under tests/ must match tests/<name>.test.mjs.' };
  }
  return { ok: true, path: normalized };
}

/**
 * Controlled tool-loop Coding Agent operating inside an isolated workspace.
 * Writes/edits only whitelisted project files, runs sandboxed self-check + runtime smoke,
 * and freezes a verified Git commit on completion.
 */
export async function runAgenticCoder({
  llm,
  requirements,
  spec = null,
  taskPlan = null,
  feedback = null,
  rootDir,
  initialFiles = [],
  baseCommit = null,
  baseWorkspace = null,
  executable = process.env.EXECUTION_SANDBOX_EXE,
  useSandbox = Boolean(executable),
  startRuntime = startWebRuntime,
  runTests = null,
  browserSmoke = false,
  maxTurns = 14,
  timeoutMs = 240_000,
  signal,
  onProgress = () => {},
} = {}) {
  if (!llm || typeof llm.chat !== 'function') throw new Error('runAgenticCoder requires an llm client with chat().');
  if (typeof requirements !== 'string' || !requirements.trim()) throw new Error('requirements text is required.');
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new Error('rootDir must be an absolute path.');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('coding_timeout')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const combinedSignal = controller.signal;

  const receipts = [];
  const wrappedChat = async opts => {
    const res = await llm.chat({ ...opts, signal: combinedSignal, role: 'coding' });
    if (res.receipt) receipts.push(res.receipt);
    return res;
  };

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-candidate-'));

  let sandbox = null;
  let sandboxReady = false;
  const toolLog = [];
  const selfCheckHistory = [];
  let lastSelfCheckHash = null;
  let lastSelfCheckPassed = false;
  let turns = 0;

  try {
    await installWebShell({ workspace });
    if (Array.isArray(initialFiles) && initialFiles.length) {
      await applyProjectFiles({ workspace, files: validateWebDeliverySources(initialFiles) });
    }

    if (useSandbox && !runTests) {
      sandbox = createWindowsSandbox({ executable });
      await sandbox.preflight({ workspace, signal: combinedSignal });
      sandboxReady = true;
    }

    const executeSelfCheck = async () => {
      const files = await readProjectFiles(workspace);
      if (!files.some(file => file.path === 'src/app.mjs')) {
        return {
          ok: false,
          sourceHash: null,
          error: 'Missing required entry file src/app.mjs.',
        };
      }
      try {
        validateWebDeliverySources(files);
        await verifyWebShell({ workspace });
      } catch (cause) {
        return {
          ok: false,
          sourceHash: null,
          error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', workspace),
        };
      }
      const sourceHash = computeSourceHash(files);
      const syntax = await runSyntaxCheck(workspace, files, combinedSignal);
      let tests = { ok: false, skipped: true, passed: 0, failed: 0, failures: [], terminationConfirmed: true };
      let smoke = { ok: false, started: false, status: null, error: 'Skipped due to syntax error.', terminationConfirmed: true };
      if (syntax.ok) {
        tests = runTests
          ? await runTests({ workspace, files, signal: combinedSignal })
          : await runCandidateNodeTests({ workspace, files, executable, sandbox: sandboxReady ? sandbox : null, signal: combinedSignal });
        smoke = await runRuntimeSmoke({ workspace, executable, startRuntime, browserSmoke, signal: combinedSignal });
      }
      const ok = Boolean(syntax.ok && tests.ok && smoke.ok);
      lastSelfCheckHash = sourceHash;
      lastSelfCheckPassed = ok;
      const report = { ok, sourceHash, syntax, tests, smoke };
      selfCheckHistory.push(report);
      onProgress({ phase: 'self_check', ok, syntaxOk: syntax.ok, testsPassed: tests.passed, testsFailed: tests.failed, smokeStatus: smoke.status });
      return report;
    };

    const existingFiles = await readProjectFiles(workspace);
    const userParts = [
      '## Raw User Requirements',
      requirements.trim(),
    ];
    if (spec && typeof spec === 'object') {
      userParts.push('', '## Confirmed Specification Summary', JSON.stringify(spec, null, 2));
    } else if (typeof spec === 'string' && spec.trim()) {
      userParts.push('', '## Confirmed Specification Summary', spec.trim());
    }
    if (taskPlan && Array.isArray(taskPlan.tasks) && taskPlan.tasks.length) {
      const compactPlan = {
        overview: taskPlan.architecture?.overview ?? '',
        tasks: taskPlan.tasks.map(t => ({
          id: t.id,
          title: t.title,
          phase: t.phase,
          dependsOn: t.dependsOn,
          requirementIds: t.requirementIds,
          writePaths: t.writePaths,
          acceptance: t.acceptance,
        })),
      };
      userParts.push('', '## PM Architecture & Task Decomposition Plan (follow this modular structure and cover every task)', JSON.stringify(compactPlan, null, 2));
    }
    if (existingFiles.length) {
      const totalExistingBytes = existingFiles.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
      if (totalExistingBytes <= 80 * 1024) {
        userParts.push(
          '',
          `## Existing Workspace Files (${existingFiles.length} — full contents provided; use edit_file directly without wasting turns re-reading!)`,
          ...existingFiles.map(file => `--- FILE: ${file.path} ---\n${file.content}`),
        );
      } else {
        userParts.push('', `## Existing Workspace Files (${existingFiles.length})`, existingFiles.map(file => file.path).join('\n'));
      }
    }
    if (feedback) {
      userParts.push(
        '',
        '## Previous Acceptance / Review Feedback (MUST FIX ALL BLOCKING ISSUES)',
        typeof feedback === 'string' ? feedback : JSON.stringify(feedback, null, 2),
      );
    }
    userParts.push('', 'Start by writing or updating the application files and tests, then run `run_self_check`, fix any failures, and call `finish`.');

    const messages = [
      { role: 'system', content: buildCoderSystemPrompt() },
      { role: 'user', content: userParts.join('\n') },
    ];

    let finished = false;
    let finishSummary = '';
    let noProgressTurns = 0;
    let lastFailSig = null;
    let repeatedFailCount = 0;

    while (turns < maxTurns && !finished) {
      combinedSignal.throwIfAborted();
      turns += 1;
      onProgress({ phase: 'coding_turn', turn: turns, maxTurns });

      const response = await wrappedChat({
        messages,
        tools: CODER_TOOLS,
        toolChoice: 'auto',
        maxOutputTokens: 8192,
        purpose: `coding_turn_${turns}`,
      });

      const assistantMsg = {
        role: 'assistant',
        content: response.content || null,
        ...(response.toolCalls.length
          ? {
            tool_calls: response.toolCalls.map(call => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.argumentsText || '{}' },
            })),
          }
          : {}),
      };
      messages.push(assistantMsg);

      if (!response.toolCalls.length) {
        noProgressTurns += 1;
        if (noProgressTurns >= 2) {
          return {
            status: 'failed',
            workspace,
            candidateCommit: null,
            sourceHash: null,
            shellHash: null,
            files: await readProjectFiles(workspace).catch(() => []),
            summary: '',
            turns,
            selfChecks: selfCheckHistory,
            toolCalls: toolLog,
            usage: summarizeReceipts(receipts),
            receipts,
            error: 'Coding agent stopped calling tools for 2 consecutive turns without finishing.',
          };
        }
        messages.push({
          role: 'user',
          content: 'Please use the provided tools (`write_file`, `edit_file`, `run_self_check`, `finish`) to complete and verify the application.',
        });
        continue;
      }

      let mutatedInTurn = false;
      let ranCheckInTurn = false;
      let readInTurn = false;

      for (const call of response.toolCalls) {
        combinedSignal.throwIfAborted();
        let output;
        if (call.parseError || !call.arguments || typeof call.arguments !== 'object') {
          output = { ok: false, error: `Invalid JSON arguments: ${call.parseError || 'expected object'}` };
        } else if (call.name === 'list_files') {
          const files = await readProjectFiles(workspace);
          readInTurn = true;
          output = { ok: true, files: files.map(file => ({ path: file.path, bytes: Buffer.byteLength(file.content, 'utf8') })) };
        } else if (call.name === 'read_file') {
          const check = validateFilePathForTool(call.arguments.path);
          if (!check.ok) {
            output = check;
          } else {
            const files = await readProjectFiles(workspace);
            const found = files.find(file => file.path === check.path);
            if (found) readInTurn = true;
            output = found
              ? { ok: true, path: found.path, content: found.content }
              : { ok: false, error: `File not found: ${check.path}` };
          }
        } else if (call.name === 'write_file') {
          const check = validateFilePathForTool(call.arguments.path);
          if (!check.ok) {
            output = check;
          } else if (typeof call.arguments.content !== 'string') {
            output = { ok: false, error: 'content must be a UTF-8 string.' };
          } else {
            try {
              const existing = await readProjectFiles(workspace);
              const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: call.arguments.content }];
              validateProjectFiles(merged);
              if (merged.some(file => file.path === 'src/app.mjs')) {
                validateWebDeliverySources(merged);
              } else {
                validateWebDeliverySources([...merged, { path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
              }
              await applyProjectFiles({ workspace, files: [{ path: check.path, content: call.arguments.content }] });
              mutatedInTurn = true;
              output = { ok: true, path: check.path, bytes: Buffer.byteLength(call.arguments.content, 'utf8') };
            } catch (cause) {
              output = { ok: false, error: scrubHostPaths(cause?.message ?? 'write_file failed', workspace) };
            }
          }
        } else if (call.name === 'edit_file') {
          const check = validateFilePathForTool(call.arguments.path);
          if (!check.ok) {
            output = check;
          } else if (typeof call.arguments.target !== 'string' || !call.arguments.target || typeof call.arguments.replacement !== 'string') {
            output = { ok: false, error: 'target (non-empty string) and replacement (string) are required.' };
          } else {
            const existing = await readProjectFiles(workspace);
            const current = existing.find(file => file.path === check.path);
            if (!current) {
              output = { ok: false, error: `File not found: ${check.path}` };
            } else {
              const parts = current.content.split(call.arguments.target);
              if (parts.length === 1) {
                output = { ok: false, error: `Target string not found in ${check.path}. Call read_file to inspect exact contents.` };
              } else if (parts.length > 2 && call.arguments.replace_all !== true) {
                output = { ok: false, error: `Target matched ${parts.length - 1} occurrences in ${check.path}. Provide more surrounding context or set replace_all: true.` };
              } else {
                const updated = call.arguments.replace_all === true
                  ? parts.join(call.arguments.replacement)
                  : current.content.replace(call.arguments.target, () => call.arguments.replacement);
                try {
                  const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: updated }];
                  if (merged.some(file => file.path === 'src/app.mjs')) validateWebDeliverySources(merged);
                  await applyProjectFiles({ workspace, files: [{ path: check.path, content: updated }] });
                  mutatedInTurn = true;
                  output = { ok: true, path: check.path, replacements: call.arguments.replace_all ? parts.length - 1 : 1 };
                } catch (cause) {
                  output = { ok: false, error: scrubHostPaths(cause?.message ?? 'edit_file failed', workspace) };
                }
              }
            }
          }
        } else if (call.name === 'delete_file') {
          const check = validateFilePathForTool(call.arguments.path);
          if (!check.ok) {
            output = check;
          } else if (check.path === 'src/app.mjs') {
            output = { ok: false, error: 'Cannot delete required entry file src/app.mjs.' };
          } else {
            const existing = await readProjectFiles(workspace);
            if (!existing.some(file => file.path === check.path)) {
              output = { ok: false, error: `File not found: ${check.path}` };
            } else {
              await unlink(path.join(workspace, ...check.path.split('/')));
              mutatedInTurn = true;
              output = { ok: true, deleted: check.path };
            }
          }
        } else if (call.name === 'run_self_check') {
          ranCheckInTurn = true;
          output = await executeSelfCheck();
          if (!output.ok) {
            const sig = JSON.stringify({
              e: output.error ?? null,
              s: (output.syntax?.errors ?? []).map(x => `${x.file}:${x.error?.slice(0, 80)}`),
              t: (output.tests?.failures ?? []).map(x => `${x.name}:${x.message?.slice(0, 100)}`),
              m: output.smoke?.error?.slice(0, 100) ?? null,
            });
            if (sig === lastFailSig) repeatedFailCount += 1;
            else { lastFailSig = sig; repeatedFailCount = 1; }
          } else {
            lastFailSig = null;
            repeatedFailCount = 0;
          }
        } else if (call.name === 'finish') {
          const files = await readProjectFiles(workspace);
          const currentHash = files.length ? computeSourceHash(files) : null;
          let checkResult = null;
          if (!lastSelfCheckPassed || lastSelfCheckHash !== currentHash) {
            ranCheckInTurn = true;
            checkResult = await executeSelfCheck();
          }
          if (lastSelfCheckPassed && lastSelfCheckHash === computeSourceHash(await readProjectFiles(workspace))) {
            finished = true;
            finishSummary = typeof call.arguments.summary === 'string' ? call.arguments.summary.trim() : '';
            output = { ok: true, accepted: true, ...(checkResult ? { selfCheck: checkResult } : {}) };
          } else {
            output = {
              ok: false,
              accepted: false,
              error: 'Cannot finish while run_self_check fails. Fix the reported issues and try again.',
              selfCheck: checkResult,
            };
          }
        } else {
          output = { ok: false, error: `Unknown tool: ${call.name}` };
        }

        toolLog.push({ turn: turns, tool: call.name, ok: Boolean(output?.ok) });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(output),
        });
      }

      if (repeatedFailCount >= 3) {
        return {
          status: 'failed',
          workspace,
          candidateCommit: null,
          sourceHash: null,
          shellHash: null,
          files: await readProjectFiles(workspace).catch(() => []),
          summary: '',
          turns,
          selfChecks: selfCheckHistory,
          toolCalls: toolLog,
          usage: summarizeReceipts(receipts),
          receipts,
          error: `Coding agent stalled: identical self-check failure repeated 3 times (${lastFailSig?.slice(0, 300)}).`,
        };
      }

      if (mutatedInTurn || ranCheckInTurn || finished) {
        noProgressTurns = 0;
      } else {
        noProgressTurns += 1;
        // Allow up to 4 read-only inspection turns (e.g. reading 2-3 files during rework before edit_file),
        // but stop after 2 turns if not even a valid read succeeded.
        const stallLimit = readInTurn ? 5 : 2;
        if (noProgressTurns >= stallLimit) {
          return {
            status: 'failed',
            workspace,
            candidateCommit: null,
            sourceHash: null,
            shellHash: null,
            files: await readProjectFiles(workspace).catch(() => []),
            summary: '',
            turns,
            selfChecks: selfCheckHistory,
            toolCalls: toolLog,
            usage: summarizeReceipts(receipts),
            receipts,
            error: `Coding agent made no code or check progress across ${noProgressTurns} consecutive turns.`,
          };
        }
      }
    }

    const finalFiles = await readProjectFiles(workspace);
    if (!finished) {
      // If budget ran out right after writing working code, give one final platform self-check
      // so we don't discard a working candidate just because finish() wasn't called.
      if (finalFiles.some(file => file.path === 'src/app.mjs')) {
        const finalHash = computeSourceHash(finalFiles);
        if (!lastSelfCheckPassed || lastSelfCheckHash !== finalHash) {
          await executeSelfCheck();
        }
        if (lastSelfCheckPassed && lastSelfCheckHash === finalHash) {
          finished = true;
          finishSummary = 'Completed at turn limit with passing platform self-check.';
        }
      }
    }

    if (!finished) {
      return {
        status: 'failed',
        workspace,
        candidateCommit: null,
        sourceHash: null,
        shellHash: null,
        files: finalFiles,
        summary: '',
        turns,
        selfChecks: selfCheckHistory,
        toolCalls: toolLog,
        usage: summarizeReceipts(receipts),
        receipts,
        error: `Coding agent reached turn budget (${maxTurns}) without a passing self-check.`,
      };
    }

    const validatedFiles = validateWebDeliverySources(finalFiles);
    await verifyWebShell({ workspace });
    const sourceHash = computeSourceHash(validatedFiles);
    const { candidateCommit, shellHash } = await commitCandidateWorkspace({
      workspace,
      files: validatedFiles,
      baseCommit,
      baseWorkspace,
      signal: combinedSignal,
    });

    return {
      status: 'completed',
      workspace,
      candidateCommit,
      sourceHash,
      shellHash,
      files: validatedFiles,
      summary: finishSummary,
      turns,
      selfChecks: selfCheckHistory,
      toolCalls: toolLog,
      usage: summarizeReceipts(receipts),
      receipts,
      error: null,
    };
  } catch (cause) {
    return {
      status: 'failed',
      workspace,
      candidateCommit: null,
      sourceHash: null,
      shellHash: null,
      files: await readProjectFiles(workspace).catch(() => []),
      summary: '',
      turns,
      selfChecks: selfCheckHistory,
      toolCalls: toolLog,
      usage: summarizeReceipts(receipts),
      receipts,
      error: scrubHostPaths(cause?.message ?? 'Coding agent failed unexpectedly.', workspace),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function cleanupWorkspace(workspace) {
  if (!workspace) return;
  try {
    await rm(workspace, { recursive: true, force: true });
  } catch { /* ignore */ }
}

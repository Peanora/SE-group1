import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { includeSource, readGitSnapshot } from '../../runtime/git-snapshot.mjs';

export const DIAGNOSTIC_DISCLAIMER = Object.freeze({
  diagnosticOnly: true,
  countsAsAcceptance: false,
});

const ALLOWED_BINARIES = new Set(['node', 'python', 'py', 'dotnet', 'git']);
const BLOCKED_ARG_RE = /\.\.[\\/]+\.\.|(?:^|[\\/])\.(?:env|ssh|aws|git)(?:$|[\\/])|id_rsa|id_ed25519|child_process|worker_threads|shutil\s*\.\s*rmtree|os\s*\.\s*(?:system|popen|spawn)|subprocess|https?:\/\/(?!(?:localhost|127\.0\.0\.1)(?:[:/?#\s'"`]|$))/iu;
const ALLOWED_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'ls-files', 'show']);
const ALLOWED_DOTNET_SUBCOMMANDS = new Set(['build', 'test', '--version']);
const MIME_BY_EXT = new Map([
  ['html', 'text/html; charset=utf-8'],
  ['htm', 'text/html; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['webp', 'image/webp'],
]);

function baseBinary(command) {
  return String(command || '').trim().toLowerCase().replace(/\.exe$/u, '');
}

function assertValidDiagnosticArgs(args) {
  const invalid = !Array.isArray(args) || args.length > 24 || args.some(a => typeof a !== 'string' || a.length > 4000);
  if (invalid) throw new Error('诊断命令参数格式无效或过长。');
  if (BLOCKED_ARG_RE.test(args.join(' '))) {
    throw new Error('诊断命令包含敏感路径、外网访问或危险执行模式，已拒绝。');
  }
}

function assertAllowedSubcommand(bin, sub) {
  if (bin === 'git' && !ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new Error(`诊断沙箱仅允许只读 git 子命令，拒绝：${sub || '(empty)'}`);
  }
  if (bin === 'dotnet' && !ALLOWED_DOTNET_SUBCOMMANDS.has(sub)) {
    throw new Error(`诊断沙箱仅允许只读 dotnet 子命令，拒绝：${sub || '(empty)'}`);
  }
}

export function validateDiagnosticCommand(command, args = []) {
  const bin = baseBinary(command);
  if (!ALLOWED_BINARIES.has(bin)) {
    throw new Error(`诊断沙箱不允许执行命令：${command}`);
  }
  assertValidDiagnosticArgs(args);
  assertAllowedSubcommand(bin, String(args[0] || ''));
  return { bin: bin === 'node' ? process.execPath : command, args };
}

function buildMinimalEnv(cwd) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => /^(?:path|systemroot|windir|pathext|programfiles|dotnet_root|lang)$/iu.test(k)),
  );
  return {
    ...env,
    HOME: cwd,
    USERPROFILE: cwd,
    APPDATA: cwd,
    LOCALAPPDATA: cwd,
    TEMP: cwd,
    TMP: cwd,
    TMPDIR: cwd,
    PYTHONDONTWRITEBYTECODE: '1',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
    TASKFLOW_DIAGNOSTIC_ONLY: '1',
  };
}

function spawnIsolated({ cwd, command, args, env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      signal,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const out = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', chunk => {
        out[stream] = Buffer.concat([out[stream], chunk]).subarray(-8192);
      });
    }
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', exitCode => {
      clearTimeout(timer);
      resolve({
        exitCode,
        timedOut,
        stdout: out.stdout.toString('utf8'),
        stderr: out.stderr.toString('utf8'),
      });
    });
  });
}

async function materializeSnapshot(files, prefix) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), prefix));
  for (const [rel, data] of files) {
    const dest = path.join(cwd, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, data, { flag: 'wx' });
  }
  return cwd;
}

export async function runDiagnosticCommand({
  repoPath,
  commit,
  command,
  args = [],
  timeoutMs = 15_000,
  signal,
  execFn = spawnIsolated,
}) {
  const validated = validateDiagnosticCommand(command, args);
  const boundedTimeout = Math.max(1000, Math.min(30_000, Number(timeoutMs) || 15_000));
  const files = await readGitSnapshot({
    repoPath,
    commit,
    signal,
    include: includeSource,
    maxBytes: 16 * 1024 * 1024,
  });
  const cwd = await materializeSnapshot(files, 'tf-diag-cmd-');
  try {
    const res = await execFn({
      cwd,
      command: validated.bin,
      args: validated.args,
      env: buildMinimalEnv(cwd),
      timeoutMs: boundedTimeout,
      signal,
    });
    return {
      ...DIAGNOSTIC_DISCLAIMER,
      commit,
      command,
      args: validated.args,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      stdout: String(res.stdout || '').slice(-4096),
      stderr: String(res.stderr || '').slice(-4096),
    };
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
  }
}

function resolveHtmlEntry(files, requested) {
  if (requested) {
    const clean = String(requested).replaceAll('\\', '/').replace(/^\.\//u, '');
    if (files.has(clean)) return clean;
  }
  for (const candidate of ['index.html', 'public/index.html', 'dist/index.html']) {
    if (files.has(candidate)) return candidate;
  }
  return [...files.keys()].find(f => /(?:^|\/)index\.html$/u.test(f) && !/(?:^|\/)(?:tests?|node_modules)\//iu.test(f)) || null;
}

export function analyzeStaticHtmlAssets(files, entryPath) {
  const html = files.get(entryPath)?.toString('utf8') || '';
  const dir = path.posix.dirname(entryPath);
  const refs = [];
  const pattern = /<(?:script|link|img)\b[^>]*(?:src|href)=["']([^"']+)["']/giu;
  for (const match of html.matchAll(pattern)) {
    const raw = String(match[1] || '').trim();
    if (!raw || /^(?:https?:|data:|blob:|mailto:|#)/iu.test(raw)) continue;
    const clean = raw.split(/[?#]/u)[0];
    const resolved = clean.startsWith('/')
      ? clean.slice(1)
      : path.posix.normalize(dir === '.' ? clean : path.posix.join(dir, clean));
    refs.push({ raw, resolved, exists: files.has(resolved) });
  }
  const missingAssets = refs.filter(r => !r.exists).map(r => r.resolved);
  const title = /<title>([^<]*)<\/title>/iu.exec(html)?.[1]?.trim() || '';
  return { title, referencedAssets: refs, missingAssets };
}

async function launchDiagnosticBrowser(launchBrowser) {
  if (typeof launchBrowser === 'function') return launchBrowser();
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch {
    return chromium.launch({ headless: true });
  }
}

function fulfillSnapshotRoute(files, origin, failedRequests, route) {
  const url = new URL(route.request().url());
  if (url.origin !== origin) {
    failedRequests.push({ url: url.href, status: 0, reason: 'blocked_external_origin' });
    return route.abort();
  }
  const rel = decodeURIComponent(url.pathname.slice(1));
  if (!files.has(rel)) {
    failedRequests.push({ url: url.href, status: 404, reason: 'missing_snapshot_asset' });
    return route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'Not Found' });
  }
  const ext = rel.split('.').at(-1)?.toLowerCase() || '';
  const contentType = MIME_BY_EXT.get(ext) || 'application/octet-stream';
  return route.fulfill({
    status: 200,
    body: files.get(rel),
    contentType,
    headers: { 'Content-Security-Policy': "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'" },
  });
}

async function captureBrowserDiagnostics(files, entryPath, timeoutMs, launchBrowser) {
  const origin = 'https://taskflow-diag.invalid';
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const browser = await launchDiagnosticBrowser(launchBrowser);
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await context.route('**/*', route => fulfillSnapshotRoute(files, origin, failedRequests, route));
    const page = await context.newPage();
    page.on('pageerror', err => pageErrors.push(String(err?.message || err)));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto(`${origin}/${entryPath}`, { waitUntil: 'load', timeout: timeoutMs });
    const dom = await page.evaluate(() => {
      const text = (document.body?.innerText || '').trim();
      return {
        title: document.title || '',
        textLength: text.length,
        textPreview: text.slice(0, 400),
        interactiveCount: document.querySelectorAll('button, a, input, select, textarea, [role="button"]').length,
        canvasCount: document.querySelectorAll('canvas, svg').length,
        horizontalOverflowPx: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    await context.close();
    const whiteScreen = dom.textLength === 0 && dom.interactiveCount === 0 && dom.canvasCount === 0;
    return { browserExecuted: true, staticFallback: false, dom, whiteScreen, consoleErrors, pageErrors, failedRequests };
  } finally {
    await browser.close();
  }
}

export async function runDiagnosticBrowserInspect({
  repoPath,
  commit,
  entryPath = null,
  timeoutMs = 8000,
  signal,
  launchBrowser = null,
}) {
  const files = await readGitSnapshot({
    repoPath,
    commit,
    signal,
    include: includeSource,
    maxBytes: 16 * 1024 * 1024,
  });
  const entry = resolveHtmlEntry(files, entryPath);
  if (!entry) {
    return { ...DIAGNOSTIC_DISCLAIMER, commit, entryPath: null, error: '当前快照未找到可诊断的 HTML 入口文件。' };
  }
  const staticAnalysis = analyzeStaticHtmlAssets(files, entry);
  try {
    const live = await captureBrowserDiagnostics(files, entry, Math.max(2000, Math.min(15_000, Number(timeoutMs) || 8000)), launchBrowser);
    return {
      ...DIAGNOSTIC_DISCLAIMER,
      commit,
      entryPath: entry,
      ...live,
      missingAssets: staticAnalysis.missingAssets,
    };
  } catch (err) {
    return {
      ...DIAGNOSTIC_DISCLAIMER,
      commit,
      entryPath: entry,
      browserExecuted: false,
      staticFallback: true,
      browserUnavailableReason: String(err?.message || err).slice(0, 240),
      title: staticAnalysis.title,
      missingAssets: staticAnalysis.missingAssets,
      referencedAssets: staticAnalysis.referencedAssets.slice(0, 24),
    };
  }
}

import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateProjectFiles } from './project-files.mjs';
import {
  buildTrustedWebShellVariants,
  normalizeLineEndingsToLf,
} from './web-shell-variants.mjs';

const runtimeNames = ['managed-process.mjs', 'sandbox-platform.mjs', 'web-protocol.mjs', 'web-runtime.mjs', 'web-worker.cjs', 'windows-sandbox.mjs'];
const hash = value => createHash('sha256').update(value).digest('hex');
const fold = value => value.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
const fail = message => { throw new Error(message); };
const queues = new Map();
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameVersion = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const sorted = files => files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
// Defense in depth for common literal forms, never a proof that arbitrary code
// cannot compute a secret. Platform credentials must stay outside candidate inputs.
const literalQuotes = "\"'`";
const literalQuoteClass = '[' + literalQuotes + ']';
const credentialKey = '\\b(?:[a-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization)\\b';
const credentialLiteral = new RegExp(credentialKey + literalQuoteClass + '?\\s*[:=]\\s*(' + literalQuoteClass
  + ')(?:(?:Bearer|Basic)\\s+)?[^\\s' + literalQuotes + ']{8,}\\1', 'iu');
const dotenvCredential = new RegExp('(?:^|[\\r\\n' + literalQuotes + '])\\s*(?:export[ \\t]+)?' + credentialKey
  + '\\s*=\\s*[^\\s' + literalQuotes + '#]{8,}(?:[ \\t]*#[^\\r\\n' + literalQuotes + ']*)?[ \\t]*(?=$|[\\r\\n' + literalQuotes + '])', 'imu');
const authorizationCredential = new RegExp('\\bauthorization\\b' + literalQuoteClass + '?\\s*[:=]\\s*' + literalQuoteClass
  + '?\\s*(?:Bearer|Basic)[ \\t]+[A-Za-z0-9._~+/=-]{8,}', 'iu');

const packageFile = {
  name: 'taskflow-protected-web-project', version: '1.0.0', private: true, type: 'module',
  engines: { node: '>=22.21.0' }, scripts: { start: 'node server.mjs' },
};
const json = value => JSON.stringify(value, null, 2) + '\n';
const serverSource = `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const workspace = path.dirname(fileURLToPath(import.meta.url));
const runtimeIntegrity = __TASKFLOW_RUNTIME_INTEGRITY__;
const controller = new AbortController();
let runtime, stopping = false, input = '';
const stoppedCleanly = result => result.terminationConfirmed === true && result.status === 'stopped'
  && result.exitCode === 0 && result.stopAcknowledged === true && result.sourceUnchanged === true;
function stop() {
  if (stopping) return;
  stopping = true;
  if (runtime) void runtime.stop(); else controller.abort();
}
const receive = chunk => {
  input += chunk;
  if (input.length > 4096) input = '';
  for (;;) {
    const end = input.indexOf('\\n');
    if (end < 0) break;
    const line = input.slice(0, end).trim(); input = input.slice(end + 1);
    if (line === 'STOP') stop();
  }
};
process.once('SIGINT', stop); process.once('SIGTERM', stop);
process.stdin.setEncoding('utf8'); process.stdin.on('data', receive); process.stdin.resume();
try {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if ((process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') || major < 22 || (major === 22 && minor < 21)) throw new Error();
  // Only the executor path is read. Application credentials never enter the worker.
  if (!process.env.EXECUTION_SANDBOX_EXE) {
    let text = '';
    try { text = await readFile(path.join(workspace, '.env'), 'utf8'); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    const line = text.split(/\\r?\\n/u).find(value => /^\\s*EXECUTION_SANDBOX_EXE\\s*=/u.test(value));
    if (line) {
      let value = line.slice(line.indexOf('=') + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      process.env.EXECUTION_SANDBOX_EXE = value;
    }
  }
  if (!process.env.EXECUTION_SANDBOX_EXE) throw new Error();
  const directory = path.join(workspace, 'runtime'), directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || (await realpath(directory)).toLowerCase() !== directory.toLowerCase()) throw new Error();
  for (const file of runtimeIntegrity) {
    const target = path.join(workspace, ...file.path.split('/')), info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== file.bytes) throw new Error();
    if (createHash('sha256').update(await readFile(target)).digest('hex') !== file.sha256) throw new Error();
  }
  // Trusted runtime bytes are checked before any local runtime module is imported.
  const { startWebRuntime } = await import('./runtime/web-runtime.mjs');
  runtime = await startWebRuntime({ workspace, signal: controller.signal, timeoutMs: 600000 });
  if (stopping) void runtime.stop();
  console.log('Preview URL: ' + runtime.url);
  console.log('Press Ctrl+C or enter STOP to stop. Session limit: 10 minutes.');
  const result = await runtime.done;
  if (result.terminationConfirmed) console.log('STOP_CONFIRMED');
  if (!stoppedCleanly(result)) {
    console.error('Protected application did not finish cleanly. Check the execution environment before restarting.');
    process.exitCode = 1;
  }
} catch {
  console.error('Protected startup refused. Supported OS (Windows/macOS/Linux), Node.js >=22.21.0 and a working EXECUTION_SANDBOX_EXE are required.');
  process.exitCode = 1;
} finally {
  if (runtime) {
    const result = await runtime.stop();
    if (!stoppedCleanly(result)) process.exitCode = 1;
  }
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  process.stdin.removeListener('data', receive); process.stdin.pause();
}
`;

function buildWebShellFiles(runtime) {
  const integrity = runtime.map(file => ({
    path: file.path,
    bytes: Buffer.byteLength(file.content, 'utf8'),
    sha256: hash(file.content),
  }));
  return sorted([
    { path: 'package.json', content: json(packageFile) },
    { path: 'package-lock.json', content: json({ name: packageFile.name, version: packageFile.version, lockfileVersion: 3, requires: true,
      packages: { '': { name: packageFile.name, version: packageFile.version, engines: packageFile.engines } } }) },
    { path: 'server.mjs', content: normalizeLineEndingsToLf(serverSource).replace('__TASKFLOW_RUNTIME_INTEGRITY__', JSON.stringify(integrity)) },
    { path: '.env.example', content: '# Set the absolute path of the native Codex executable that supports Windows MXC.\nEXECUTION_SANDBOX_EXE=\n' },
    { path: '.gitignore', content: '.env\n.platform/\nnode_modules/\n*.sqlite\n*.sqlite-*\n*.db\n*.db-*\n' },
    { path: 'START-HERE.md', content: '# Run this protected project\n\nRequires Windows, Node.js >=22.21.0, npm, and a native Codex executable with working Windows MXC. No npm dependencies or npm install are required.\n\n1. Set EXECUTION_SANDBOX_EXE in the environment, or copy .env.example to .env and fill in that executable path.\n2. Run npm start in this folder. Open the printed random localhost preview URL.\n3. Press Ctrl+C or enter STOP. Wait for STOP_CONFIRMED before restarting or editing files. A session stops after ten minutes.\n\nThe launcher runs src/app.mjs only inside Windows MXC with networking disabled and source files read-only. SQLite data is written only to .platform/tmp/app.sqlite and stays local. Missing or failed protection refuses startup. Keep the platform-owned root files and runtime folder unchanged.\n\nThe delivery/ folder records the previously accepted candidate and its version bindings. Extracting or downloading this package does not run new acceptance tests, and it contains no database or local .env.\n\nPlatform API credentials are not supplied to candidate applications or this package. The literal credential scan is a backup check for common text forms; it cannot identify arbitrary secrets assembled by code.\n' },
    ...runtime,
  ]);
}

async function readTrustedRuntimeSources(readRuntimeFile = name => fs.readFile(new URL(name, import.meta.url), 'utf8')) {
  return Promise.all(runtimeNames.map(async name => ({
    name,
    path: `runtime/${name}`,
    content: normalizeLineEndingsToLf(await readRuntimeFile(name)),
  })));
}

/** Platform-owned launcher and its complete dependency closure (canonical LF). Never contains candidate imports. */
export async function getWebShellFiles({ readRuntimeFile } = {}) {
  const runtimeSources = await readTrustedRuntimeSources(readRuntimeFile);
  return buildWebShellFiles(runtimeSources.map(({ path: filePath, content }) => ({ path: filePath, content })));
}

/** Complete trusted web shell variants (canonical LF + known historical line-ending variants) derived from local runtime sources. */
export async function getTrustedWebShellVariants({ readRuntimeFile } = {}) {
  const runtimeSources = await readTrustedRuntimeSources(readRuntimeFile);
  return buildTrustedWebShellVariants({ runtimeSources, buildFiles: buildWebShellFiles });
}

async function statOrNull(target) {
  try { return await fs.lstat(target, { bigint: true }); } catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
}
function ordinary(stat, directory = false) {
  if (!stat || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) || (!directory && stat.nlink !== 1n)) fail('保护路径包含链接、硬链接或非普通文件，已拒绝访问。');
}
async function rootContext(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || workspace.includes('\0')) fail('请提供已存在的可信工作区绝对路径。');
  const root = path.resolve(workspace), anchor = path.parse(root).root;
  if (root === anchor) fail('文件系统根目录不能作为工作区。');
  let current = anchor;
  ordinary(await statOrNull(current), true);
  for (const part of root.slice(anchor.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); ordinary(await statOrNull(current), true);
  }
  if (fold(await fs.realpath(root)) !== fold(root)) fail('工作区路径解析越界。');
  return { root, stat: await fs.lstat(root, { bigint: true }) };
}
async function assertRoot(context) {
  if (!sameFile(context.stat, (await rootContext(context.root)).stat)) fail('工作区已被替换，已停止访问。');
}
async function inspect(context, relative) {
  await assertRoot(context);
  const target = path.resolve(context.root, ...relative.split('/'));
  const boundary = path.relative(context.root, target);
  if (!boundary || boundary === '..' || boundary.startsWith(`..${path.sep}`) || path.isAbsolute(boundary)) fail('保护路径越过工作区边界。');
  let parent = context.root;
  for (const [index, segment] of relative.split('/').entries()) {
    const names = await fs.readdir(parent);
    if (names.some(name => fold(name) === fold(segment) && name !== segment)) fail('保护路径存在大小写或 Unicode 冲突。');
    const child = path.join(parent, segment), stat = await statOrNull(child);
    if (!stat) return null;
    ordinary(stat, index < relative.split('/').length - 1);
    if (index === relative.split('/').length - 1) return stat;
    parent = child;
  }
}
async function checkRuntimeDirectory(context) {
  await assertRoot(context);
  const names = await fs.readdir(context.root);
  if (names.some(name => fold(name) === 'runtime' && name !== 'runtime')) fail('保护路径存在大小写或 Unicode 冲突。');
  const directory = path.join(context.root, 'runtime'), stat = await statOrNull(directory);
  if (!stat) return;
  ordinary(stat, true);
  for (const name of await fs.readdir(directory)) {
    if (!runtimeNames.includes(name)) fail('runtime 目录包含非平台保护文件。');
    ordinary(await fs.lstat(path.join(directory, name), { bigint: true }));
  }
}
async function readProtected(context, file, before) {
  if (before.size !== BigInt(Buffer.byteLength(file.content))) fail('平台保护文件内容发生变化。');
  const handle = await fs.open(path.join(context.root, ...file.path.split('/')), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true }); ordinary(opened);
    if (!sameVersion(before, opened)) fail('平台保护文件在打开时变化。');
    const chunks = []; let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(16 * 1024), { bytesRead } = await handle.read(chunk);
      if (!bytesRead) break;
      length += bytesRead;
      if (length > Buffer.byteLength(file.content)) fail('平台保护文件读取超限。');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks);
    const after = await inspect(context, file.path);
    if (!after || !sameVersion(before, after) || !sameVersion(before, await handle.stat({ bigint: true }))) fail('平台保护文件在读取时变化。');
    if (!bytes.equals(Buffer.from(file.content))) fail('平台保护文件内容发生变化。');
  } finally { await handle.close(); }
}
async function inspectShell(context, files, requireAll) {
  await checkRuntimeDirectory(context);
  for (const file of files) {
    const before = await inspect(context, file.path);
    if (before) await readProtected(context, file, before);
    else if (requireAll) fail('平台保护文件缺失。');
  }
}
async function locked(workspace, run) {
  const key = typeof workspace === 'string' ? fold(path.resolve(workspace)) : '';
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  queues.set(key, next);
  try { return await next; } finally { if (queues.get(key) === next) queues.delete(key); }
}

/** Caller must own this isolated workspace and stop all candidate processes before installation. */
export async function installWebShell({ workspace } = {}) {
  return locked(workspace, async () => {
    const context = await rootContext(workspace), files = await getWebShellFiles();
    await inspectShell(context, files, false);
    let runtimeCreated = null;
    const created = [];
    try {
      if (!await statOrNull(path.join(context.root, 'runtime'))) {
        await assertRoot(context); await fs.mkdir(path.join(context.root, 'runtime'), { mode: 0o700 });
        runtimeCreated = await fs.lstat(path.join(context.root, 'runtime'), { bigint: true });
      }
      for (const file of files) {
        if (await inspect(context, file.path)) continue;
        const target = path.join(context.root, ...file.path.split('/'));
        const handle = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        const entry = { path: file.path, target, stat: await handle.stat({ bigint: true }) };
        created.push(entry);
        try { await handle.writeFile(file.content, 'utf8'); await handle.sync(); entry.stat = await handle.stat({ bigint: true }); }
        finally { await handle.close(); }
      }
      await inspectShell(context, files, true);
      return { hash: hash(JSON.stringify(files)), files: files.map(file => file.path) };
    } catch {
      for (const entry of created.reverse()) {
        try {
          const current = await inspect(context, entry.path);
          if (current && sameVersion(current, entry.stat)) await fs.unlink(entry.target);
        } catch { /* Never remove unknown replacements. */ }
      }
      if (runtimeCreated) {
        try {
          await assertRoot(context);
          const current = await statOrNull(path.join(context.root, 'runtime')); ordinary(current, true);
          if (sameFile(current, runtimeCreated)) await fs.rmdir(path.join(context.root, 'runtime'));
        }
        catch { /* Preserve populated or replaced directories. */ }
      }
      fail('保护外壳安装失败，已停止；未知文件及替换数据保留，请核对工作区。');
    }
  });
}

export async function verifyWebShell({ workspace } = {}) {
  return locked(workspace, async () => {
    const context = await rootContext(workspace), files = await getWebShellFiles();
    await inspectShell(context, files, true);
    return { hash: hash(JSON.stringify(files)) };
  });
}

const machinePath = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|(?:^|[\s"'=(:])\/(?:Users|home|tmp|var|etc|root|opt|usr|mnt|Volumes|private)\//mu;
const credentials = [
  /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/u,
  credentialLiteral, dotenvCredential, authorizationCredential,
  /https?:\/\/[^\s/@:]+:[^\s/@]+@/iu,
];

function rejectLiteral(label, kind, text, match) {
  // Do not include even a snippet of a rejected file in the repair context.
  // Escaped quotes and slashes can shift columns but do not change the line.
  const offset = match.index + (match[0].match(/^\s*/u)?.[0].length ?? 0);
  const line = text.slice(0, offset).split(/\r\n?|\n/u).length;
  fail(`${label}包含凭据或宿主绝对路径，不能加入交付包。第 ${line} 行疑似${kind}，请删除硬编码内容，原文件未修改。`);
}

function safeMaterial(value, label) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value) || Buffer.byteLength(value) > 512 * 1024) fail(`${label}必须是有界 UTF-8 文本。`);
  const inspected = value.replace(/\\(["'`\\/])/gu, '$1');
  for (const text of [value, inspected]) {
    const match = machinePath.exec(text);
    if (match) rejectLiteral(label, '宿主路径', text, match);
  }
  for (const pattern of credentials) {
    const match = pattern.exec(inspected);
    if (match) rejectLiteral(label, '凭据', inspected, match);
  }
  return value;
}

export function validateWebDeliverySources(files) {
  const sources = validateProjectFiles(files);
  if (!sources.some(file => file.path === 'src/app.mjs')) fail('交付项目必须包含 src/app.mjs。');
  for (const file of sources) {
    if (file.path.split('/').some(part => /^\.env(?:\.|$)/iu.test(part))) fail('本地环境配置不能加入交付包。');
    safeMaterial(file.content, '项目源码');
  }
  return sources;
}

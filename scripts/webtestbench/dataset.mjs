import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { minimalEnv, runProcess } from '../../lib/runtime/managed-process.mjs';

export const revision = '2feeec346c71f7adb30dff9c64e185bb4cdfc0fe';
const base = 'https://huggingface.co/datasets/friedrichor/WebTestBench/resolve/' + revision;
const catalogue = '5b9a2f11a4e224ba714258f98424ae2a40e634e5446b08c903a231ed346402f2';
// Auto-build only the inspected Vite templates. Other tasks accept a pre-built static site.
export const archives = {
  '0040': '8651119f6929decf9e82779e674df0068448d366934dfc6745e3a4e57f767ace',
  '0042': 'b4f816cef584ff821dffbe6d9e7282f01af58329ab8a4c456c5061d507b2fbb5',
  '0049': '10dd8353bc63d48d580d26c6bcc1b42d9fb2ebecf6f314bc4633d5ecd67503ca',
};
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function validateAsset(bytes, expected) {
  if (digest(bytes) !== expected) throw new Error('WebTestBench 数据 SHA-256 不匹配，请检查缓存或数据版本。');
  return bytes;
}

async function asset({ cache, signal, offline }, name, sha) {
  const file = path.join(cache, path.basename(name));
  try {
    return validateAsset(await readFile(file), sha);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (offline) throw new Error('离线缓存缺失 ' + file);
  }
  const response = await fetch(base + '/' + name, { signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]) });
  if (!response.ok) throw new Error(name + ' HTTP ' + response.status);
  const bytes = validateAsset(Buffer.from(await response.arrayBuffer()), sha);
  await mkdir(cache, { recursive: true });
  const partial = file + '.' + randomUUID();
  await writeFile(partial, bytes, { flag: 'wx' });
  await rename(partial, file);
  return bytes;
}

export function readSample(dataset, id) {
  const record = dataset.find(item => item.index === 'WebTestBench_' + id);
  if (!record?.instruction || !record.checklist?.length) throw new Error('题库未包含有效样本 ' + id);
  return record;
}

export async function loadSample(options) {
  const bytes = await asset(options, 'WebTestBench.json', catalogue);
  return readSample(JSON.parse(bytes.toString('utf8')), options.id);
}

export function checkedFiles(entries, index) {
  const files = [];
  const root = index + '/';
  for (const [key, bytes] of Object.entries(entries)) {
    if (!key.startsWith(root) || /[\\:\0]/u.test(key) || key.split('/').some(s => s === '..' || s === '.')) {
      throw new Error('无效的样本路径 ' + key);
    }
    const name = key.slice(root.length);
    if (name.endsWith('/') || !/^(?:src\/|public\/|(?:package(?:-lock)?\.json|index\.html|postcss\.config\.js|tailwind\.config\.ts|tsconfig(?:\.\w+)?\.json)$)/u.test(name)) continue;
    files.push([name, bytes]);
  }
  return files;
}

async function buildStep(workspace, args, signal) {
  const env = { ...minimalEnv(), HOME: workspace, USERPROFILE: workspace, CI: '1' };
  const result = await runProcess(process.execPath, args, { cwd: workspace, env, signal, timeoutMs: 360000 });
  signal.throwIfAborted();
  if (result.exitCode !== 0 || !result.terminationConfirmed) {
    throw new Error('样本构建失败 ' + (result.stderr || result.stdout || result.stopReason).slice(-1800));
  }
}

async function buildSample(options, workspace) {
  const { id, signal, cache, offline } = options;
  if (!archives[id]) throw new Error('该题需指定 --dist <已构建的静态站点目录>，可自动构建 0040、0042、0049。');
  const index = 'WebTestBench_' + id;
  const bytes = await asset(options, 'web_applications_zip/' + index + '.zip', archives[id]);
  for (const [name, content] of checkedFiles(unzipSync(bytes), index)) {
    const file = path.join(workspace, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, { flag: 'wx' });
  }
  // No dev server, template Vite plugins, npm lifecycle scripts or user npmrc.
  const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const npmrc = path.join(workspace, 'empty.npmrc');
  await writeFile(npmrc, '');
  await buildStep(workspace, [npm, 'ci', '--ignore-scripts', '--no-fund', '--no-audit',
    '--userconfig', npmrc, '--cache', path.join(cache, 'npm'), offline ? '--offline' : '--prefer-offline'], signal);
  await writeFile(path.join(workspace, 'vite.config.mjs'), `import { resolve } from 'node:path';
export default { envDir: false, resolve: { alias: { '@': resolve('src') } }, esbuild: { jsx: 'automatic' } };`);
  await buildStep(workspace, ['node_modules/vite/bin/vite.js', 'build'], signal);
  return path.join(workspace, 'dist');
}

export async function prepareSite(options, scratch) {
  const source = options.dist || await buildSample(options, path.join(scratch, 'build'));
  const site = path.join(scratch, 'site');
  const files = [];
  // Freeze a private copy. Never serve the source tree, model inputs, or the answer key.
  const entries = await readdir(source, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error('静态站点不能包含链接。');
    if (!entry.isFile() || !/\.(html|css|m?js|json|svg|png|jpe?g|webp|ico|woff2?)$/iu.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(source, file);
    const target = path.join(site, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(file, target);
    files.push([relative.split(path.sep).join('/'), digest(await readFile(target))]);
  }
  if (!files.some(([name]) => name === 'index.html')) throw new Error('静态站点缺少 index.html。');
  return { site, siteHash: digest(JSON.stringify(files.sort())) };
}

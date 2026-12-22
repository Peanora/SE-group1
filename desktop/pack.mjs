import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, cp, readFile, writeFile, rename, copyFile } from 'node:fs/promises';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = path.resolve(process.argv[2] || path.join(root, 'output', 'Taskflow Desktop'));
const resources = path.join(dest, 'resources');
const app = path.join(resources, 'app');
const require = createRequire(import.meta.url);

async function nodeLicense() {
  if (process.env.NODE_LICENSE_FILE) return readFile(process.env.NODE_LICENSE_FILE, 'utf8');
  const response = await fetch('https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE');
  if (!response.ok) throw Error('请通过 NODE_LICENSE_FILE 提供当前 Node.js 版本的 LICENSE');
  return response.text();
}

async function verifyReviewRuntime() {
  const fromPackage = createRequire(path.join(app, 'package.json'));
  const expected = path.join(app, 'node_modules', 'eslint') + path.sep;
  if (!fromPackage.resolve('eslint').startsWith(expected)) throw Error('便携包缺少独立审查所需的 ESLint。');
  const { lintGeneratedCode } = await import(pathToFileURL(path.join(app, 'lib/agentic/review/eslint.mjs')).href);
  const audit = await lintGeneratedCode([{ path: 'src/fixture.mjs', content: 'const unused = 1;' }]);
  if (audit.status !== 'completed' || !audit.findings.some(item => item.ruleId === 'no-unused-vars')) {
    throw Error('便携包内的代码审查自检未通过。');
  }
}

async function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('该打包脚本在 Windows x64 下运行');
  const electron = require('electron');
  const license = await nodeLicense();
  if (!license.includes('Node.js is licensed')) throw Error('缺少 Node.js 许可声明');
  await mkdir(path.dirname(dest), { recursive: true });
  await mkdir(dest);
  await cp(path.dirname(electron), dest, {
    recursive: true,
    filter: (p) => path.basename(p) !== 'default_app.asar',
  });
  await rename(path.join(dest, 'electron.exe'), path.join(dest, 'Taskflow.exe'));
  await copyFile(process.execPath, path.join(resources, 'node.exe'));
  await writeFile(path.join(dest, 'LICENSE.node.txt'), license);
  await mkdir(app, { recursive: true });
  const pkg = require('../package.json');
  const meta = {
    name: 'taskflow-desktop',
    productName: 'Taskflow Desktop',
    version: pkg.version,
    type: 'module',
    main: 'desktop/main.mjs',
  };
  await writeFile(path.join(app, 'package.json'), JSON.stringify(meta, null, 2));
  const release = [
    'desktop/main.mjs',
    'desktop/renderer-recovery.mjs',
    'desktop/session-history.mjs',
    'desktop/materials.mjs',
    'desktop/assistant.mjs',
    'desktop/development.mjs',
    'desktop/cli',
    'desktop/host.mjs',
    'desktop/runtime.mjs',
    'desktop/preload.cjs',
    'desktop/files.mjs',
    'desktop/preview-server.mjs',
    'desktop/journal.mjs',
    'desktop/supervisor.mjs',
    'server.mjs',
    'lib',
    'public',
  ];
  for (const file of release) await cp(path.join(root, file), path.join(app, file), { recursive: true });
  const packages = require('../package-lock.json').packages;
  for (const [name, dep] of Object.entries(packages)) {
    if (!name || dep.dev || dep.optional) continue;
    const source = path.join(root, name);
    if (require(path.join(source, 'package.json')).version !== dep.version)
      throw Error('依赖与锁文件不一致 ' + name);
    await cp(source, path.join(app, name), {
      recursive: true,
      filter: (p) => {
        if (path.basename(p) === 'node_modules') return false;
        if (name !== 'node_modules/node-pty') return true;
        const [folder, platform] = path.relative(source, p).split(path.sep);
        if (folder === 'prebuilds' && platform && platform !== 'win32-x64') return false;
        return !p.endsWith('.pdb');
      },
    });
  }
  await verifyReviewRuntime();
  // With no IPC start message the host only loads its modules and exits.
  // Check the copied controller with the bundled Node, outside the source tree.
  execFileSync(path.join(resources, 'node.exe'), ['desktop/host.mjs'], {
    cwd: app, windowsHide: true, timeout: 30_000, stdio: 'pipe',
  });
  console.log(pathToFileURL(path.join(dest, 'Taskflow.exe')).href);
}
await build();

import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['server.mjs', 'vite.config.mjs'];

for (const base of ['lib', 'scripts', 'tests', 'desktop']) {
  const dir = path.join(root, base);
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:mjs|cjs|js)$/u.test(entry.name)) continue;
    const rel = path.relative(root, path.join(entry.parentPath, entry.name)).replace(/\\/gu, '/');
    files.push(rel);
  }
}
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) { process.exitCode = 1; break; }
}
if (!process.exitCode) console.log(`${files.length} 个脚本语法检查通过。`);

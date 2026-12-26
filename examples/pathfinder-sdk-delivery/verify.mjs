import { execFileSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), 'pathfinder-consumer-'));
const npm = (...args) =>
  execFileSync(
    process.execPath,
    [process.env.npm_execpath, ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd, encoding: 'utf8' },
  );
try {
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const [pack] = JSON.parse(npm('pack', root, '--json'));
  npm('install', './' + pack.filename);
  for (const script of ['consumer.mjs', 'blackbox.mjs']) {
    copyFileSync(join(root, script), join(cwd, script));
    execFileSync(process.execPath, [script], { cwd, stdio: 'inherit' });
  }
  const { fixed, random, large, assertions } = JSON.parse(readFileSync(join(cwd, 'results.json'), 'utf8'));
  console.log({ fixed, random, large, assertions });
} finally {
  rmSync(cwd, { force: true, recursive: true });
}

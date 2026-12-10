import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';

function gitPaths(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
}

const extensions = /\.(?:js|cjs|mjs)$/u;
const tracked = gitPaths(['ls-files', '-z']);
const added = gitPaths(['ls-files', '--others', '--exclude-standard', '-z']);
const files = [...tracked, ...added].filter(file => extensions.test(file) && existsSync(file));
const ref = process.env.LINT_BASE || 'origin/main';
const base = /^0+$/u.test(ref)
  ? execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], { input: '', encoding: 'utf8' }).trim()
  : execFileSync('git', ['merge-base', ref, 'HEAD'], { encoding: 'utf8' }).trim();
const changed = new Set([...added, ...gitPaths(['diff', '--name-only', '-z', base])]);
const baseline = JSON.parse(readFileSync(new URL('./lint-baseline.json', import.meta.url), 'utf8'));
const eslint = new ESLint();
const results = await eslint.lintFiles(files);
let warnings = 0;
for (const result of results) {
  const file = path.relative(process.cwd(), result.filePath).split(path.sep).join('/');
  const ceiling = changed.has(file) ? 0 : baseline[file] ?? 0;
  warnings += result.warningCount;
  if (result.errorCount || result.warningCount > ceiling) {
    process.exitCode = 1;
    for (const issue of result.messages) {
      console.error(`${file}:${issue.line}:${issue.column} ${issue.message} (${issue.ruleId ?? 'parse error'})`);
    }
  }
}
console.log(`Linted ${results.length} files; ${warnings} warnings. Changed files require zero warnings.`);

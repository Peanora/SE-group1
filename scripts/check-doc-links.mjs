import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'], {
  cwd: root,
  encoding: 'utf8',
}).split('\0').filter(file => file && existsSync(path.join(root, file)));
const guides = new Set(['README.md', 'AGENTS.md', 'docs/API.md', 'docs/STATUS.md', 'docs/PROTOTYPE_DESIGN.md']);
let checked = 0;
let broken = 0;
function check(file, line, raw, directory) {
  const target = raw.split(/[?#]/u, 1)[0];
  if (!target) return;
  if (/^file:/iu.test(target)) {
    checked++;
    broken++;
    console.error(`${file}:${line} → ${target}（禁止提交本机 file:// 绝对路径）`);
    return;
  }
  if (/^(?:[a-z][a-z+.-]*:|\/\/)/iu.test(target)) return;
  checked++;
  let decoded;
  try {
    decoded = decodeURIComponent(target);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    broken++;
    console.error(`${file}:${line} → ${target}（路径编码无效）`);
    return;
  }
  const absolute = decoded.startsWith('/') ? path.resolve(root, '.' + decoded) : path.resolve(root, directory, decoded);
  const relative = path.relative(root, absolute);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && existsSync(absolute)) return;
  broken++;
  console.error(`${file}:${line} → ${target}`);
}

for (const file of files) {
  const lines = readFileSync(path.join(root, file), 'utf8').split(/\r?\n/u);
  let fence = '';
  for (const [index, line] of lines.entries()) {
    const marker = line.trimStart().match(/^(?:`{3,}|~{3,})/u)?.[0];
    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? '' : marker;
      continue;
    }
    if (fence) continue;
    for (const match of line.matchAll(/\]\(\s*(?:<([^>]+)>|([^\s)]+))/gu)) {
      check(file, index + 1, match[1] ?? match[2], path.dirname(file));
    }
    const ref = line.match(/^\s*\[(?!\^)[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/u);
    if (ref) check(file, index + 1, ref[1] ?? ref[2], path.dirname(file));
    if (guides.has(file)) {
      for (const match of line.matchAll(/`((?:lib|frontend|scripts|tests)\/[\w./-]+\.(?:mjs|tsx?|json|css))`/gu)) {
        check(file, index + 1, match[1], '.');
      }
    }
  }
}
console.log(`检查 ${files.length} 份 Markdown、${checked} 个本地路径；失效路径 ${broken} 个。`);
if (broken) process.exitCode = 1;

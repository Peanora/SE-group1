import { parse } from 'acorn';
import { includeSource, readGitSnapshot } from '../../runtime/git-snapshot.mjs';

const testFile = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?js$/iu;
const javascript = /\.[cm]?js$/iu;

// A green legacy test command says nothing about an empty or cosmetic patch.
export function assertMaterialChange(diff) {
  if (!diff?.changedFiles?.length) throw Error('未产生任何文件变更，不能将原有测试通过视为本次交付。');
  if (!diff.patch || !diff.changedFiles.every(name => javascript.test(name))) return;
  const changed = diff.patch.split(/\r?\n/u).filter(line => /^[+-]/u.test(line) && !/^(?:\+\+\+|---) /u.test(line));
  const meaningful = changed.map(line => line.slice(1).trim()).filter(line =>
    line && !/^(?:\/\/|\/\*.*\*\/$|\*\/$)/u.test(line));
  if (!meaningful.length) throw Error('只检测到注释或空白变更，不能作为功能交付。');
}

function statements(value, path) {
  const source = value.toString('utf8');
  const ast = parse(source, { sourceType: path.endsWith('.cjs') ? 'script' : 'module', ecmaVersion: 'latest' });
  const modules = ast.body.filter(n => n.type === 'ImportDeclaration');
  const bindings = modules.flatMap(n => n.specifiers.map(s => [n.source.value, s.imported?.name, s.local.name]));
  const other = ast.body.filter(n => n.type !== 'ImportDeclaration' && n.type !== 'EmptyStatement');
  return [...bindings, ...other].map(n => JSON.stringify(n, (key, v) => {
    if (['start', 'end', 'raw'].includes(key)) return undefined;
    return typeof v === 'bigint' ? String(v) : v;
  }));
}

// Keep baseline tests and runner configuration intact. Extra tests may be added.
export async function assertBaselineTests(bf, signal) {
  const include = name => includeSource(name) && (name === 'package.json' || (testFile.test(name) && javascript.test(name)));
  const load = commit => readGitSnapshot({ repoPath: bf.worktreePath, commit, include, signal });
  const before = await load(bf.baseCommitSha);
  const after = await load(bf.headCommitSha);
  for (const [name, old] of before) {
    const next = after.get(name);
    if (next?.equals(old)) continue;
    if (!next) throw Error('候选版本删除了原始测试或配置，请保留 ' + name);
    if (name === 'package.json') {
      const scripts = file => JSON.stringify(JSON.parse(file.toString()).scripts || {});
      if (scripts(old) !== scripts(next)) throw Error('原始测试命令发生变化，请保留基线脚本。');
      continue;
    }
    const remaining = statements(next, name);
    for (const original of statements(old, name)) {
      const index = remaining.indexOf(original);
      if (index < 0) throw Error('候选版本修改或移除了已有测试，请保留原断言并追加用例。文件 ' + name);
      remaining.splice(index, 1);
    }
  }
}

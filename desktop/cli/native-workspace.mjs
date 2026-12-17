import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { isUtf8 } from 'node:buffer';
import { readGitSnapshot, includeSource, privateName, cacheName, unsafeName } from '../../lib/runtime/git-snapshot.mjs';

const maxBytes = 64 * 1024 * 1024;
const maxFiles = 10_000;
const maxChangeBytes = 2 * 1024 * 1024;

function checkEntry(name, stat) {
  if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink > 1)) || unsafeName.test(name)) {
    throw Error('原生工作区包含链接、特殊文件或不安全的文件名，未导入。');
  }
}

async function snapshot(root, { source = false, signal } = {}) {
  const files = new Map();
  let count = 0;
  let bytes = 0;
  async function visit(relative, depth) {
    if (depth > 64) throw Error('原生工作区目录过深。');
    const names = await readdir(path.join(root, relative));
    for (const name of names) {
      signal?.throwIfAborted();
      const rel = relative ? relative + '/' + name : name;
      if (rel === '.taskflow-tmp') continue;
      if (privateName.test(name)) {
        if (source) continue;
        throw Error('原生 Agent 创建了受保护的文件，未导入。');
      }
      if (++count > maxFiles) throw Error('原生工作区文件过多，请缩小项目范围。');
      const absolute = path.join(root, rel);
      const stat = await lstat(absolute);
      checkEntry(name, stat);
      if (stat.isDirectory()) {
        if (!cacheName.test(name)) await visit(rel, depth + 1);
        continue;
      }
      bytes += stat.size;
      if (bytes > maxBytes) throw Error('原生工作区源码超过 64 MiB，请缩小项目范围。');
      files.set(rel, await readFile(absolute, { signal }));
    }
  }
  await visit('', 0);
  return files;
}

function collectChanges(before, after, canWrite) {
  const changes = [];
  const outOfScope = [];
  let bytes = 0;
  for (const key of before.keys()) {
    if (!after.has(key)) throw Error('原生模式暂不导入删除或重命名，请保留原文件。');
  }
  for (const [rel, value] of after) {
    if (before.get(rel)?.equals(value)) continue;
    if (!canWrite(rel)) {
      if (outOfScope.length < 8) outOfScope.push(rel);
      continue;
    }
    if (!isUtf8(value) || value.includes(0)) throw Error('原生模式只导入 UTF-8 文本。');
    bytes += value.length;
    if (bytes > maxChangeBytes) throw Error('原生 Agent 变更超过 2 MiB，未导入。');
    changes.push({ path: rel, content: value.toString('utf8') });
  }
  if (outOfScope.length) {
    throw Object.assign(
      Error('原生 Agent 的变更超出任务写入范围，未导入。文件 ' + outOfScope.join('、')),
      { code: 'native_out_of_scope', outOfScopePaths: outOfScope },
    );
  }
  return changes;
}

function candidateSnapshot(files = []) {
  const result = new Map();
  let bytes = 0;
  for (const file of files) {
    if (!includeSource(file.path)) continue;
    const value = Buffer.from(file.content);
    bytes += value.length;
    if (bytes > maxBytes || result.size >= maxFiles || result.has(file.path)) throw Error('候选快照过大或含重复路径。');
    result.set(file.path, value);
  }
  return result;
}

export async function withReadOnlyCopy(scope, signal, execute) {
  const before = scope.repoPath
    ? await readGitSnapshot({ ...scope, include: includeSource, maxFiles, maxBytes, signal })
    : candidateSnapshot(scope.files);
  return withSnapshot(before, signal, async cwd => {
    const response = await execute(cwd);
    signal?.throwIfAborted();
    const after = await snapshot(cwd, { signal });
    if (before.size !== after.size || [...before].some(([key, data]) => !after.get(key)?.equals(data))) {
      throw Error('只读任务修改了快照，已拒绝该结果。');
    }
    return response;
  });
}

async function withSnapshot(before, signal, execute) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'tf-native-'));
  try {
    await mkdir(path.join(cwd, '.taskflow-tmp'));
    for (const [rel, value] of before) {
      signal?.throwIfAborted();
      const target = path.join(cwd, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, value, { flag: 'wx', signal });
    }
    return await execute(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
}

// The CLI has exited before the second walk. Reject the entire change set
// on a policy violation or a concurrent edit, before passing data to Taskflow.
export async function withNativeCopy({ workspace, canWrite }, signal, execute) {
  if (!workspace || !path.isAbsolute(workspace) || typeof canWrite !== 'function') throw Error('缺少原生编码工作区。');
  const root = await realpath(workspace);
  const before = await snapshot(root, { source: true, signal });
  return withSnapshot(before, signal, async cwd => {
    const result = await execute(cwd);
    signal?.throwIfAborted();
    const after = await snapshot(cwd, { signal });
    const changes = collectChanges(before, after, canWrite);
    const current = await snapshot(root, { source: true, signal });
    if (before.size !== current.size || [...before].some(([key, data]) => !current.get(key)?.equals(data))) {
      throw Error('执行期间源文件发生变化，未导入原生变更。');
    }
    return { ...result, changes };
  });
}

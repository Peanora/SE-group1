import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { getWebShellFiles, installWebShell, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { computeSourceHash } from './workspace.mjs';

const sha = /^[a-f0-9]{40}$/u;
const safeBranch = /^codex\/(?:base|(?:task|candidate|integrate)\/[A-Za-z0-9-]+(?:\.[0-9]+)?)$/u;
const hashBlob = file => {
  const raw = Buffer.from(file.content);
  return createHash('sha1').update('blob ' + raw.length + '\0').update(raw).digest('hex');
};

// The delivery candidate owns the only .git directory. The index points at
// throw-away, already validated trees, never at Taskflow or a user's repo.
// The caller has resolved file conflicts before requesting a two-parent tree.
export async function createStageGit(workspace, signal) {
  const shell = await getWebShellFiles();
  const gitDir = path.join(workspace, '.git');
  const metadata = path.join(workspace, '.platform');
  await mkdir(metadata, { recursive: true, mode: 0o700 });
  const env = {
    ...minimalEnv({ PATH: process.env.PATH || '' }), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(metadata, 'gitconfig'), GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Taskflow', GIT_AUTHOR_EMAIL: 'taskflow@localhost',
    GIT_COMMITTER_NAME: 'Taskflow', GIT_COMMITTER_EMAIL: 'taskflow@localhost',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  async function git(args, tree = workspace, jobSignal = signal) {
    jobSignal?.throwIfAborted();
    const result = await runProcess('git', [
      '-c', 'core.hooksPath=' + path.join(metadata, 'no-hooks'), '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '-c', 'commit.gpgsign=false',
      '--git-dir=' + gitDir, '--work-tree=' + tree, '--literal-pathspecs', ...args,
    ], { cwd: tree, env, signal: jobSignal, timeoutMs: 20000, maxOutputBytes: 256 * 1024 });
    if (result.terminationConfirmed !== true || result.exitCode !== 0 || result.stopReason)
      throw new Error('任务分支写入失败 ' + args[0] + ' ' + (result.stderr || result.stopReason || result.exitCode));
    return result.stdout;
  }
  await git(['init', '--quiet', '--template=', '--object-format=sha1']);
  async function verifyTree(commit, files, jobSignal = signal) {
    const tree = await git(['ls-tree', '-rz', '--full-tree', commit], workspace, jobSignal);
    const expected = new Map([...shell, ...files].map(file => [file.path, hashBlob(file)]));
    for (const line of tree.split('\0').filter(Boolean)) {
      const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/su.exec(line);
      if (!match || expected.get(match[2]) !== match[1]) throw new Error('Git 树与声明的源码或平台入口不符。');
      expected.delete(match[2]);
    }
    if (expected.size) throw new Error('Git 提交遗漏已声明的源码。');
  }
  return {
    async commit({ files, digest, parents, branch, signal: jobSignal }) {
      if (!safeBranch.test(branch) || !parents.every(id => sha.test(id)) || parents.length > 2
        || digest !== computeSourceHash(files)) throw new Error('非法的集成基线、分支名或文件摘要。');
      const temp = await mkdtemp(path.join(path.dirname(workspace), 'agentic-stage-git-'));
      try {
        await installWebShell({ workspace: temp });
        const valid = validateProjectFiles(files);
        if (valid.length) await applyProjectFiles({ workspace: temp, files: valid });
        await verifyWebShell({ workspace: temp });
        const cmd = args => git(args, temp, jobSignal);
        await cmd(['read-tree', '--empty']);
        await cmd(['add', '--force', '--', ...shell.map(f => f.path), ...valid.map(f => f.path)]);
        const tree = (await cmd(['write-tree'])).trim();
        if (!sha.test(tree)) throw new Error('Git 未返回有效的源码树。');
        const commit = (await cmd(['commit-tree', tree, ...parents.flatMap(id => ['-p', id]), '-m', branch + ' ' + digest])).trim();
        if (!sha.test(commit)) throw new Error('Git 未返回有效的提交。');
        await verifyTree(commit, valid, jobSignal);
        const ref = 'refs/heads/' + branch;
        const existing = (await cmd(['for-each-ref', '--format=%(objectname)', ref])).trim();
        if (!existing) await cmd(['update-ref', ref, commit, '0'.repeat(40)]);
        else if (existing !== commit) throw new Error('拒绝覆盖已存在的任务分支。');
        return { commit };
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    },
    async materialize(candidate) {
      const { commit, branch, files, digest } = candidate;
      if (!safeBranch.test(branch) || !sha.test(commit) || !branch.startsWith('codex/candidate/')) throw new Error('只能检出已验收的候选分支。');
      const ref = 'refs/heads/' + branch;
      if ((await git(['rev-parse', '--verify', ref])).trim() !== commit) throw new Error('候选指针已被修改。');
      await verifyTree(commit, files);
      await applyProjectFiles({ workspace, files });
      await git(['symbolic-ref', 'HEAD', ref]);
      await git(['read-tree', commit]);
      await verifyWebShell({ workspace });
      if (computeSourceHash(await readProjectFiles(workspace)) !== digest) throw new Error('交付工作区与阶段验收版本不同。');
      return createHash('sha256').update(JSON.stringify(shell)).digest('hex');
    },
  };
}

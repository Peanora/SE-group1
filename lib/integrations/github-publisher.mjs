import { HttpError } from '../core/documents.mjs';
import { runProcess } from '../runtime/managed-process.mjs';
import { TASKFLOW_BOT_MARKER } from './github-webhook.mjs';

function defaultRunCmd(exe, args, opts) {
  return runProcess(exe, args, opts);
}

/**
 * Publish a verified candidate branch as a Draft PR via `gh` CLI (argument array, shell: false).
 * Requires explicit `policy.allowPrPublish === true` — never unlocked merely by `policy.enabled` (C12 / R11).
 * @param {any} options
 */
export async function publishCandidatePullRequest({
  repoPath,
  policy,
  branchName,
  baseBranch = 'main',
  title,
  body,
  draft = true,
  runCmd = defaultRunCmd,
  signal,
}) {
  if (!policy?.allowPrPublish) {
    throw new HttpError(403, '项目自动化策略未单独授权 PR 发布（allowPrPublish=false），已拒绝创建 PR。');
  }
  if (!branchName || /[\s~^:?*[\]\\]/u.test(branchName)) {
    throw new HttpError(400, '无效的候选分支名。');
  }
  const safeBody = `${String(body || '').trim()}\n\n${TASKFLOW_BOT_MARKER}\n`;
  const args = [
    'pr', 'create',
    '--head', String(branchName),
    '--base', String(baseBranch),
    '--title', String(title || `Taskflow candidate: ${branchName}`).slice(0, 180),
    '--body', safeBody,
    ...(draft ? ['--draft'] : []),
  ];
  const res = await runCmd('gh', args, {
    cwd: repoPath,
    env: process.env,
    timeoutMs: 30_000,
    maxOutputBytes: 256 * 1024,
    signal,
  });
  if (res.exitCode !== 0) {
    throw new HttpError(502, `创建 PR 失败：${(res.stderr || res.stdout || '').trim().slice(0, 240)}`);
  }
  return {
    published: true,
    url: (res.stdout || '').trim(),
    branchName,
    baseBranch,
    draft: Boolean(draft),
  };
}

/**
 * Report verification status back to a GitHub commit/PR.
 * Requires explicit `policy.allowStatusPublish === true`.
 * @param {any} options
 */
export async function publishCommitStatus({
  repoFullName,
  commitSha,
  state,
  description,
  context = 'taskflow/independent-verification',
  policy,
  runCmd = defaultRunCmd,
  signal,
}) {
  if (!policy?.allowStatusPublish) {
    throw new HttpError(403, '项目自动化策略未单独授权状态回写（allowStatusPublish=false）。');
  }
  const validState = ['pending', 'success', 'failure', 'error'].includes(state) ? state : 'error';
  const args = [
    'api',
    '-X', 'POST',
    `repos/${repoFullName}/statuses/${commitSha}`,
    '-f', `state=${validState}`,
    '-f', `context=${context}`,
    '-f', `description=${String(description || '').slice(0, 140)}`,
  ];
  const res = await runCmd('gh', args, {
    env: process.env,
    timeoutMs: 20_000,
    maxOutputBytes: 128 * 1024,
    signal,
  });
  if (res.exitCode !== 0) {
    throw new HttpError(502, `回写提交状态失败：${(res.stderr || res.stdout || '').trim().slice(0, 240)}`);
  }
  return { published: true, commitSha, state: validState, context };
}

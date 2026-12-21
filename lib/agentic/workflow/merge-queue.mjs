import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { GIT_COMMIT_SHA_RE } from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { provisionWorktree, removeWorktree } from '../../runtime/git-worktree.mjs';

const execFileAsync = promisify(execFile);
const NO_LFS_ARGS = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];

const MERGE_QUEUE_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS merge_queue_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  candidate_revision_id TEXT NOT NULL,
  candidate_commit_sha TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  expected_target_sha TEXT NOT NULL DEFAULT '',
  integration_commit_sha TEXT NOT NULL DEFAULT '',
  verification_policy_digest TEXT NOT NULL DEFAULT '',
  evidence_digest TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_expires_at TEXT NOT NULL DEFAULT '',
  fencing_token INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  diagnostics_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_merge_queue_project_status
  ON merge_queue_items(project_id, status, created_at);
`;

function safeParse(raw, fallback) {
  try {
    return JSON.parse(String(raw || ''));
  } catch {
    return fallback;
  }
}

function hydrateItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    candidateRevisionId: row.candidate_revision_id,
    candidateCommitSha: row.candidate_commit_sha,
    branchName: row.branch_name,
    targetBranch: row.target_branch,
    expectedTargetSha: row.expected_target_sha,
    integrationCommitSha: row.integration_commit_sha,
    verificationPolicyDigest: row.verification_policy_digest,
    evidenceDigest: row.evidence_digest,
    status: row.status,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    fencingToken: Number(row.fencing_token || 0),
    attempts: Number(row.attempts || 0),
    diagnostics: safeParse(row.diagnostics_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function runGit(cwd, args, { allowFailure = false } = {}) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync(
      'git',
      ['-c', 'user.name=Taskflow Merge Queue', '-c', 'user.email=taskflow-mq@local.invalid', ...NO_LFS_ARGS, ...args],
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 25_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return { ok: true, stdout, stderr };
  } catch (err) {
    const res = { ok: false, stdout: String(err?.stdout || ''), stderr: String(err?.stderr || err?.message || 'git failed') };
    if (allowFailure) return res;
    throw new HttpError(500, `Merge Queue Git 操作失败：${res.stderr.trim().slice(0, 220)}`);
  }
}

/**
 * Durable SQLite-backed Verified Merge Queue with lease + fencingToken protection (C11 / R7 / E06).
 * @param {string} dbPath
 */
export function openMergeQueueStore(dbPath) {
  const resolved = path.resolve(dbPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec(MERGE_QUEUE_SCHEMA);

  const get = id => hydrateItem(db.prepare('SELECT * FROM merge_queue_items WHERE id = ?').get(String(id)));

  const enqueue = ({
    projectId,
    runId,
    candidateRevisionId,
    candidateCommitSha,
    branchName,
    targetBranch = 'main',
    verificationPolicyDigest = '',
    evidenceDigest = '',
  }) => {
    if (!GIT_COMMIT_SHA_RE.test(String(candidateCommitSha || ''))) {
      throw new HttpError(400, '入队需要有效的候选提交 SHA。');
    }
    if (!candidateRevisionId || !evidenceDigest) {
      throw new HttpError(409, '入队必须绑定已通过独立验收的候选修订与证据摘要。');
    }
    const id = `mq-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO merge_queue_items (
        id, project_id, run_id, candidate_revision_id, candidate_commit_sha,
        branch_name, target_branch, verification_policy_digest, evidence_digest,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
    `).run(
      id, String(projectId), String(runId), String(candidateRevisionId), String(candidateCommitSha),
      String(branchName), String(targetBranch), String(verificationPolicyDigest), String(evidenceDigest),
      now, now,
    );
    return get(id);
  };

  const list = ({ projectId = null, status = null } = {}) => {
    if (projectId && status) {
      return db.prepare('SELECT * FROM merge_queue_items WHERE project_id = ? AND status = ? ORDER BY created_at ASC')
        .all(String(projectId), String(status)).map(hydrateItem);
    }
    if (projectId) {
      return db.prepare('SELECT * FROM merge_queue_items WHERE project_id = ? ORDER BY created_at ASC')
        .all(String(projectId)).map(hydrateItem);
    }
    return db.prepare('SELECT * FROM merge_queue_items ORDER BY created_at ASC').all().map(hydrateItem);
  };

  /**
   * Atomically claim the next queued or lease-expired item, incrementing `fencingToken` (E06).
   */
  const leaseNext = ({ projectId = null, leaseOwner = 'local-mq', leaseMs = 120_000, now = () => Date.now() } = {}) => {
    const nowIso = new Date(now()).toISOString();
    const expiresIso = new Date(now() + leaseMs).toISOString();
    const candidate = projectId
      ? db.prepare(`
          SELECT * FROM merge_queue_items
          WHERE project_id = ? AND (status = 'queued' OR (status IN ('leased','integrating','verifying','promoting') AND lease_expires_at < ?))
          ORDER BY created_at ASC LIMIT 1
        `).get(String(projectId), nowIso)
      : db.prepare(`
          SELECT * FROM merge_queue_items
          WHERE status = 'queued' OR (status IN ('leased','integrating','verifying','promoting') AND lease_expires_at < ?)
          ORDER BY created_at ASC LIMIT 1
        `).get(nowIso);
    if (!candidate) return null;
    const nextToken = Number(candidate.fencing_token || 0) + 1;
    const res = db.prepare(`
      UPDATE merge_queue_items
      SET status = 'leased', lease_owner = ?, lease_expires_at = ?, fencing_token = ?, attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND fencing_token = ?
    `).run(String(leaseOwner), expiresIso, nextToken, nowIso, candidate.id, Number(candidate.fencing_token || 0));
    if (res.changes !== 1) return null;
    return get(candidate.id);
  };

  /**
   * Fencing-token guarded state transition — rejects stale workers whose lease was superseded (E06).
   */
  const transitionWithFence = (id, fencingToken, patch = {}) => {
    const nowIso = new Date().toISOString();
    const current = get(id);
    if (!current || current.fencingToken !== Number(fencingToken)) {
      throw Object.assign(
        new HttpError(409, `Merge Queue 租约已过期（fencingToken=${fencingToken} 失效），拒绝写入状态。`),
        { code: 'stale_fencing_token' },
      );
    }
    const nextStatus = patch.status ?? current.status;
    const nextExpected = patch.expectedTargetSha ?? current.expectedTargetSha;
    const nextIntegration = patch.integrationCommitSha ?? current.integrationCommitSha;
    const nextDiag = patch.diagnostics !== undefined ? { ...current.diagnostics, ...patch.diagnostics } : current.diagnostics;
    const res = db.prepare(`
      UPDATE merge_queue_items
      SET status = ?, expected_target_sha = ?, integration_commit_sha = ?, diagnostics_json = ?, updated_at = ?
      WHERE id = ? AND fencing_token = ?
    `).run(nextStatus, nextExpected, nextIntegration, JSON.stringify(nextDiag), nowIso, String(id), Number(fencingToken));
    if (res.changes !== 1) {
      throw Object.assign(new HttpError(409, 'Merge Queue 条件更新失败（并发租约变更）。'), { code: 'stale_fencing_token' });
    }
    return get(id);
  };

  const cancel = id => {
    const nowIso = new Date().toISOString();
    db.prepare(`UPDATE merge_queue_items SET status = 'cancelled', updated_at = ? WHERE id = ? AND status NOT IN ('merged')`)
      .run(nowIso, String(id));
    return get(id);
  };

  const close = () => db.close();

  return { enqueue, get, list, leaseNext, transitionWithFence, cancel, close };
}

async function resolveBranchSha(repoPath, branchName) {
  const res = await runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${branchName}`], { allowFailure: true });
  return res.ok ? res.stdout.trim() : '';
}

async function assertCleanHostForPromotion(repoPath, targetBranch) {
  const headBranch = await runGit(repoPath, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  const currentBranch = headBranch.ok ? headBranch.stdout.trim() : '';
  if (currentBranch === targetBranch) {
    const status = await runGit(repoPath, ['status', '--porcelain']);
    if (status.stdout.trim()) {
      throw new HttpError(409, '宿主仓库当前签出的目标分支存在未提交改动，拒绝自动晋升合并。');
    }
  }
  return currentBranch;
}

/**
 * Execute one full verified integration cycle for a leased Merge Queue item (C11 / R7 / E06):
 * 1. Pin `expectedTargetSha` on target branch.
 * 2. Create ephemeral integration worktree & merge candidate commit.
 * 3. Run mandatory post-merge verification on `integrationCommitSha`.
 * 4. Re-check live target branch SHA AND `fencingToken`; if target moved during verification,
 *    NEVER reuse stale test results — mark `stale_target` (or requeue).
 * 5. Atomically fast-forward target branch to the exact verified `integrationCommitSha`.
 * @param {any} options
 */
async function promoteVerifiedIntegration({ queueStore, item, repoPath, expectedTargetSha, integrationCommitSha, verifySummary, requeueOnStaleTarget }) {
  queueStore.transitionWithFence(item.id, item.fencingToken, { status: 'promoting', expectedTargetSha, integrationCommitSha });
  const liveTargetSha = await resolveBranchSha(repoPath, item.targetBranch);
  if (liveTargetSha !== expectedTargetSha) {
    return queueStore.transitionWithFence(item.id, item.fencingToken, {
      status: requeueOnStaleTarget ? 'queued' : 'stale_target',
      integrationCommitSha: '',
      diagnostics: {
        reason: 'target_branch_moved_during_verification',
        expectedTargetSha, liveTargetSha, invalidatedIntegrationCommitSha: integrationCommitSha,
      },
    });
  }
  const checkedOutBranch = await assertCleanHostForPromotion(repoPath, item.targetBranch);
  if (checkedOutBranch === item.targetBranch) {
    await runGit(repoPath, ['merge', '--ff-only', integrationCommitSha]);
  } else {
    await runGit(repoPath, ['update-ref', `refs/heads/${item.targetBranch}`, integrationCommitSha, expectedTargetSha]);
  }
  return queueStore.transitionWithFence(item.id, item.fencingToken, {
    status: 'merged', expectedTargetSha, integrationCommitSha,
    diagnostics: { mergedAt: new Date().toISOString(), promotedCommitSha: integrationCommitSha, verifySummary },
  });
}

async function handleMergeConflict(queueStore, item, worktreePath, expectedTargetSha, mergeRes) {
  const conflictRes = await runGit(worktreePath, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
  const conflictFiles = conflictRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
  await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
  return queueStore.transitionWithFence(item.id, item.fencingToken, {
    status: 'conflict_rework',
    diagnostics: {
      reason: 'git_merge_conflict', expectedTargetSha, conflictFiles,
      stderr: mergeRes.stderr.trim().slice(0, 400),
      reworkAction: { kind: 'conflict_rework', targetPaths: conflictFiles, baseTargetSha: expectedTargetSha },
    },
  });
}

function recordVerificationRework(queueStore, item, expectedTargetSha, integrationCommitSha, verify) {
  return queueStore.transitionWithFence(item.id, item.fencingToken, {
    status: 'verification_rework',
    integrationCommitSha,
    diagnostics: {
      reason: 'post_merge_verification_failed',
      expectedTargetSha,
      integrationCommitSha,
      verifySummary: String(verify?.summary || verify?.error || '合并后回归验证失败'),
      reworkAction: { kind: 'semantic_regression_rework', integrationCommitSha, failedTests: verify?.failedTests || [] },
    },
  });
}

async function cleanupMergeWorktree(repoPath, wt) {
  if (!wt?.worktreePath) return;
  await removeWorktree({ repoPath, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName }).catch(() => {});
}

export async function processLeasedMergeItem({
  queueStore, item, repoPath, worktreesRoot, verifyIntegrationCommit,
  requeueOnStaleTarget = false, beforePromoteHook = null,
}) {
  if (!item || !queueStore) throw new HttpError(400, '缺少已租约的合并队列条目。');
  if (typeof verifyIntegrationCommit !== 'function') {
    throw new HttpError(400, 'Merge Queue 必须提供合并后独立回归验证函数（verifyIntegrationCommit）。');
  }
  const expectedTargetSha = await resolveBranchSha(repoPath, item.targetBranch);
  if (!GIT_COMMIT_SHA_RE.test(expectedTargetSha)) {
    return queueStore.transitionWithFence(item.id, item.fencingToken, {
      status: 'failed', diagnostics: { error: `找不到目标分支 refs/heads/${item.targetBranch}` },
    });
  }
  queueStore.transitionWithFence(item.id, item.fencingToken, { status: 'integrating', expectedTargetSha });

  let wt = null;
  try {
    wt = await provisionWorktree({ repoPath, worktreesRoot, runId: `mq-${item.id}-${Date.now().toString(36)}`, startPoint: expectedTargetSha });
    const mergeRes = await runGit(wt.worktreePath, ['merge', '--no-ff', item.candidateCommitSha, '-m', `merge(queue): integrate ${item.branchName} (${item.candidateRevisionId})`], { allowFailure: true });
    if (!mergeRes.ok) return handleMergeConflict(queueStore, item, wt.worktreePath, expectedTargetSha, mergeRes);

    const integrationCommitSha = (await runGit(wt.worktreePath, ['rev-parse', 'HEAD'])).stdout.trim();
    queueStore.transitionWithFence(item.id, item.fencingToken, { status: 'verifying', expectedTargetSha, integrationCommitSha });
    const verify = await verifyIntegrationCommit({
      worktreePath: wt.worktreePath, integrationCommitSha, expectedTargetSha, candidateCommitSha: item.candidateCommitSha, item,
    });
    if (!verify?.ok) return recordVerificationRework(queueStore, item, expectedTargetSha, integrationCommitSha, verify);
    if (typeof beforePromoteHook === 'function') await beforePromoteHook({ item, expectedTargetSha, integrationCommitSha });
    return promoteVerifiedIntegration({
      queueStore, item, repoPath, expectedTargetSha, integrationCommitSha,
      verifySummary: String(verify.summary || '合并后独立回归通过'), requeueOnStaleTarget,
    });
  } finally {
    await cleanupMergeWorktree(repoPath, wt);
  }
}

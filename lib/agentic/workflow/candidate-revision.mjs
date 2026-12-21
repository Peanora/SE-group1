import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from '../../core/documents.mjs';
import { GIT_COMMIT_SHA_RE } from '../../core/contracts.mjs';

const VALID_CREATED_BY = new Set(['coding', 'micro', 'rollback', 'rework', 'merge_rework', 'worker_import']);
const DOWNSTREAM_CANDIDATE_NODES = ['api_test', 'e2e_test', 'review', 'release'];

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

function normalizeCommitSha(sha, label = 'headCommitSha') {
  const clean = String(sha ?? '').trim();
  if (!GIT_COMMIT_SHA_RE.test(clean)) {
    throw new HttpError(400, `无效的提交 SHA（${label}）。`);
  }
  return clean;
}

function ensureRevisionState(run) {
  if (!run || typeof run !== 'object') {
    throw new HttpError(400, '缺少有效的运行记录。');
  }
  run.candidateRevision ??= {
    revisionId: `rev-${randomUUID().slice(0, 12)}`,
    parentRevisionId: null,
    runId: run.id || '',
    baseCommitSha: run.baseCommitSha || run.brownfieldState?.brownfield?.baseCommitSha || null,
    headCommitSha: run.brownfieldState?.brownfield?.headCommitSha || run.baseCommitSha || null,
    changeSetDigest: '',
    verificationPolicyDigest: '',
    createdBy: 'coding',
    mutationState: 'verification_pending',
    targetedVerification: null,
    createdAt: run.createdAt || new Date().toISOString(),
  };
  run.candidateRevisionHistory ??= [];
  return run.candidateRevision;
}

export function getCurrentCandidateRevision(run) {
  return ensureRevisionState(run);
}

function assertExpectedRevision(current, { expectedRevisionId = null, expectedHeadCommit = null }) {
  if (expectedRevisionId && current.revisionId !== expectedRevisionId) {
    throw new HttpError(409, `候选修订已变更为 ${current.revisionId}（预期 ${expectedRevisionId}），请刷新后重试。`);
  }
  if (expectedHeadCommit && current.headCommitSha && current.headCommitSha !== expectedHeadCommit) {
    throw new HttpError(
      409,
      `候选提交已变更为 ${current.headCommitSha.slice(0, 10)}（预期 ${String(expectedHeadCommit).slice(0, 10)}），已拒绝过期修改。`,
    );
  }
}

/**
 * Mark a durable mutation-pending intent BEFORE mutating Git HEAD so a crash
 * between `git commit` and SQLite state persistence can never leave stale
 * release/merge eligibility intact (C09).
 * @param {any} run
 * @param {any} [options]
 */
export function beginCandidateMutation(run, options = {}) {
  const current = ensureRevisionState(run);
  if (current.mutationState === 'mutation_pending') {
    throw new HttpError(409, '当前候选版本正处于待提交变更状态，请先完成恢复或核对 Git HEAD。');
  }
  assertExpectedRevision(current, options);
  const intentId = `mut-${randomUUID().slice(0, 12)}`;
  current.mutationState = 'mutation_pending';
  current.pendingMutation = {
    intentId,
    expectedRevisionId: current.revisionId,
    expectedHeadCommit: current.headCommitSha,
    reason: String(options.reason || 'micro'),
    actor: String(options.actor || 'local-owner'),
    startedAt: new Date().toISOString(),
  };
  if (run.status === 'completed') {
    run.status = 'paused';
    if (run.automaticDelivery) run.automaticDelivery.status = 'paused';
  }
  return { intentId, revisionId: current.revisionId, headCommitSha: current.headCommitSha };
}

function invalidateNodeTraceForNewRevision(trace, reasonText) {
  if (!trace || trace.status === 'skipped') return;
  trace.status = 'pending';
  trace.finishedAt = null;
  trace.summary = reasonText;
  delete trace.testCommitSha;
  delete trace.testCommand;
  delete trace.releasedCommitSha;
  delete trace.evidence;
  delete trace.reviewSeats;
  delete trace.testSuite;
  trace.artifacts = [];
  if (trace.inputContext && typeof trace.inputContext === 'object') {
    delete trace.inputContext.candidateCommit;
  }
}

function collectCandidateDependentNodeIds(run) {
  const ids = new Set(DOWNSTREAM_CANDIDATE_NODES);
  const nodes = run.workflowGraph?.nodes;
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      if (node?.id && (node.dependsOnCandidate === true || DOWNSTREAM_CANDIDATE_NODES.includes(node.id))) {
        ids.add(node.id);
      }
    }
  }
  return [...ids];
}

function invalidateCandidateBoundEvidence(run, { newHeadCommit, refreshedDiff, reasonText }) {
  // Never clear run.nodeEvidenceVersion, run.nodeTraces.intake.evidence, original requirements,
  // workflow locks, or usage budgets — only candidate-bound verification/review/release artifacts.
  if (run.status === 'completed' || run.status === 'running') {
    run.status = 'paused';
  }
  if (run.automaticDelivery) {
    run.automaticDelivery.status = 'paused';
    run.automaticDelivery.downloadReady = false;
  }
  if (run.mergedBranchInfo) {
    run.mergeHistory ??= [];
    run.mergeHistory.push({ ...run.mergedBranchInfo, supersededAt: new Date().toISOString() });
    delete run.mergedBranchInfo;
  }
  delete run.deliverySummary;
  delete run.verificationWarnings;
  delete run.mcpVerification;
  run.pendingHumanNodeId = null;

  if (refreshedDiff) {
    run.brownfieldDiff = refreshedDiff;
  }

  for (const nodeId of collectCandidateDependentNodeIds(run)) {
    invalidateNodeTraceForNewRevision(run.nodeTraces?.[nodeId], reasonText);
  }

  if (run.brownfieldState) {
    delete run.brownfieldState.review;
    delete run.brownfieldState.releaseVerification;
    delete run.brownfieldState.browserProof;
    delete run.brownfieldState.browserE2e;
    delete run.brownfieldState.mcpVerification;
    delete run.brownfieldState.reviewEvidencePaths;
    if (run.brownfieldState.brownfield) {
      run.brownfieldState.brownfield.headCommitSha = newHeadCommit;
      delete run.brownfieldState.brownfield.independentTest;
      run.brownfieldState.brownfield.testResult = null;
      run.brownfieldState.brownfield.ok = false;
      if (refreshedDiff) {
        run.brownfieldState.brownfield.diff = refreshedDiff;
      }
    }
  }
}

/**
 * Atomically advance a run to a new CandidateRevision and invalidate all stale
 * candidate-bound verification/review/release evidence (C08, C09).
 * @param {any} run
 * @param {any} options
 */
export function transitionCandidateRevision(run, options = {}) {
  const current = ensureRevisionState(run);
  const cleanHead = normalizeCommitSha(options.newHeadCommit, 'newHeadCommit');
  const createdBy = VALID_CREATED_BY.has(options.reason) ? options.reason : 'rework';
  assertExpectedRevision(current, options);

  const rawPaths = Array.isArray(options.changedPaths) ? options.changedPaths : [];
  const normalizedPaths = [...new Set(rawPaths.map(p => String(p || '').trim()).filter(Boolean))].sort();
  const changeSetDigest = sha256Hex(JSON.stringify({
    parentRevisionId: current.revisionId, from: current.headCommitSha, to: cleanHead, changedPaths: normalizedPaths,
  }));

  const archivedPrevious = { ...current };
  delete archivedPrevious.pendingMutation;
  run.candidateRevisionHistory.push(archivedPrevious);

  invalidateCandidateBoundEvidence(run, {
    newHeadCommit: cleanHead,
    refreshedDiff: options.refreshedDiff ?? null,
    reasonText: options.summary || '候选代码已更新，旧版本的验收、审查与发布凭据已失效，需重新执行独立验收。',
  });

  const nextRevision = {
    revisionId: `rev-${randomUUID().slice(0, 12)}`,
    parentRevisionId: current.revisionId,
    runId: run.id || current.runId || '',
    baseCommitSha: current.baseCommitSha || run.baseCommitSha || null,
    headCommitSha: cleanHead,
    changeSetDigest,
    verificationPolicyDigest: String(options.verificationPolicyDigest ?? current.verificationPolicyDigest ?? ''),
    createdBy,
    actor: String(options.actor || 'local-owner'),
    changedPaths: normalizedPaths,
    mutationState: 'verification_pending',
    targetedVerification: null,
    createdAt: new Date().toISOString(),
  };

  run.candidateRevision = nextRevision;
  return nextRevision;
}

/**
 * Reconcile a crash that occurred during `mutation_pending` against live Git HEAD.
 * @param {any} run
 * @param {string} liveHeadCommitSha
 * @param {any} [refreshedDiff]
 */
export function reconcilePendingMutation(run, liveHeadCommitSha, refreshedDiff = null) {
  const current = ensureRevisionState(run);
  if (current.mutationState !== 'mutation_pending') {
    return { reconciled: false, revision: current };
  }
  const liveHead = normalizeCommitSha(liveHeadCommitSha, 'liveHeadCommitSha');
  const pending = current.pendingMutation || {};
  if (pending.expectedHeadCommit && liveHead !== pending.expectedHeadCommit) {
    const revision = transitionCandidateRevision(run, {
      newHeadCommit: liveHead,
      reason: pending.reason || 'rework',
      actor: pending.actor || 'crash-recovery',
      refreshedDiff,
      summary: '检测到崩溃窗口期间已生成新提交，旧候选凭据已作废，需重新验收。',
    });
    return { reconciled: true, committed: true, revision };
  }
  current.mutationState = 'verification_pending';
  delete current.pendingMutation;
  return { reconciled: true, committed: false, revision: current };
}

/**
 * Reject stale late-arriving evidence from an older revision or commit (E01).
 * @param {any} run
 * @param {{ revisionId?: string | null, commitSha?: string | null }} receipt
 */
export function assertEvidenceMatchesRevision(run, { revisionId = null, commitSha = null } = {}) {
  const current = ensureRevisionState(run);
  if (current.mutationState === 'mutation_pending') {
    throw new HttpError(409, '候选版本正在变更中，拒绝写入验收凭据。');
  }
  if (revisionId && current.revisionId !== revisionId) {
    throw new HttpError(409, `验收结果属于旧候选修订 ${revisionId}（当前为 ${current.revisionId}），已拒绝污染当前状态。`);
  }
  if (commitSha && current.headCommitSha && current.headCommitSha !== commitSha) {
    throw new HttpError(
      409,
      `验收结果绑定的提交 ${String(commitSha).slice(0, 10)} 与当前候选提交 ${current.headCommitSha.slice(0, 10)} 不一致，已拒绝写入。`,
    );
  }
  return current;
}

/**
 * Record fast local/targeted verification after micro-iteration.
 * Always marks `releaseEligible: false` so it can NEVER satisfy full release or merge gates (C08).
 * @param {any} run
 * @param {any} input
 */
export function recordTargetedVerification(run, input = {}) {
  const current = assertEvidenceMatchesRevision(run, {
    revisionId: input.revisionId || null,
    commitSha: input.commitSha || null,
  });
  const record = {
    verificationKind: 'targeted',
    revisionId: current.revisionId,
    commitSha: current.headCommitSha,
    status: input.ok ? 'passed' : 'failed',
    releaseEligible: false,
    command: String(input.command || ''),
    durationMs: Number(input.durationMs || 0),
    summary: String(input.summary || (input.ok ? '局部校验通过（仅限继续迭代预览，不可直接发布或合并）' : '局部校验失败')),
    recordedAt: new Date().toISOString(),
  };
  current.targetedVerification = record;
  return record;
}

function assertCommitBound(headCommit, boundCommit, message) {
  if (headCommit && boundCommit && boundCommit !== headCommit) {
    throw new HttpError(409, message);
  }
}

function assertTargetedNotUsedForRelease(current, apiTrace, head) {
  if (current.targetedVerification?.releaseEligible !== false) return;
  const apiPassedOnCurrent = apiTrace?.status === 'passed' && apiTrace?.testCommitSha === head;
  if (!apiPassedOnCurrent) {
    throw new HttpError(409, '当前候选版本仅完成局部验证（targeted），未通过完整独立验收，禁止发布或合并。');
  }
}

/**
 * Verify that the run's current candidate revision is not mid-mutation and is not
 * attempting to promote targeted-only verification into a release/merge.
 * @param {any} run
 */
export function assertCandidateRevisionReleaseSafe(run) {
  const current = run?.candidateRevision;
  if (!current) return { ok: true };
  if (current.mutationState === 'mutation_pending') {
    throw new HttpError(409, '候选版本处于未完成变更状态（mutation_pending），禁止发布或合并。');
  }
  const head = current.headCommitSha;
  const traces = run.nodeTraces || {};
  const apiTrace = traces.api_test || null;
  assertCommitBound(head, run.brownfieldState?.brownfield?.headCommitSha, '候选修订记录与工作树提交不一致，禁止发布或合并。');
  assertCommitBound(head, apiTrace?.testCommitSha || null, '接口/仓库测试凭据不属于当前候选提交，禁止复用旧验收结果。');
  assertCommitBound(head, traces.release?.releasedCommitSha, '发布凭据不属于当前候选提交，禁止复用旧发布记录。');
  assertTargetedNotUsedForRelease(current, apiTrace, head);
  return { ok: true, revisionId: current.revisionId, headCommitSha: head };
}

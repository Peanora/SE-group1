import { randomUUID } from 'node:crypto';
import { hashWorkflowGraph } from '../workflow-validator.mjs';
import { getNodeSpec } from '../workflow/node-registry.mjs';

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

function nullable(value) {
  return value ?? null;
}

function nullableString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeAction(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isBuiltinNodeId(nodeId) {
  return Boolean(getNodeSpec(nodeId));
}

function assertFieldEqual(left, right, message) {
  if ((left || right) && left !== right) throw conflict(message);
}

export function computeWorkflowGraphHash(workflowGraph) {
  if (!workflowGraph || typeof workflowGraph !== 'object') return null;
  return hashWorkflowGraph(workflowGraph);
}

export function createGateChallenge(nodeId, {
  workflowGraph = null,
  workflowGraphHash = null,
  workflowVersionId = null,
  workflowVersionTag = null,
  attemptNumber = 1,
} = {}) {
  return {
    challengeId: randomUUID(),
    nodeId: String(nodeId || ''),
    workflowGraphHash: workflowGraphHash ?? computeWorkflowGraphHash(workflowGraph),
    workflowVersionId: nullable(workflowVersionId),
    workflowVersionTag: nullable(workflowVersionTag),
    attemptNumber: Number.isFinite(attemptNumber) ? attemptNumber : 1,
    createdAt: new Date().toISOString(),
  };
}

export function createBoundGateApproval(input = {}) {
  return {
    nodeId: String(input.nodeId || ''),
    runId: nullable(input.runId),
    challengeId: nullable(input.challengeId),
    workflowGraphHash: nullable(input.workflowGraphHash),
    workflowVersionId: nullable(input.workflowVersionId),
    workflowVersionTag: nullable(input.workflowVersionTag),
    actor: String(input.actor || '负责人'),
    action: String(input.action || 'approve'),
    feedback: String(input.feedback || '').trim(),
    at: input.at ?? new Date().toISOString(),
  };
}

/**
 * Collect challenge IDs that have already been consumed by prior approvals or decisions.
 */
export function collectConsumedChallengeIds(cp, run) {
  const consumed = new Set();
  const add = value => {
    const id = nullableString(value);
    if (id) consumed.add(id);
  };
  add(cp?.consumedChallengeId);
  for (const list of [cp?.gateApprovals, run?.gateApprovals, run?.decisions]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) add(item?.challengeId);
  }
  return consumed;
}

function resolveVerifiedRunGraphHash(run) {
  const computed = computeWorkflowGraphHash(run?.workflowGraph);
  const declared = nullableString(run?.workflowGraphHash);
  if (declared && computed && declared !== computed) {
    throw conflict('运行内工作流图已被修改，旧审批记录不可复用，请按新版本重新发起运行。');
  }
  return computed ?? declared;
}

function resolveVerifiedCheckpointGraphHash(cp) {
  const computed = cp.workflowGraph ? computeWorkflowGraphHash(cp.workflowGraph) : nullableString(cp.workflowGraphHash);
  const declared = nullableString(cp.workflowGraphHash);
  if (declared && computed && declared !== computed) {
    throw conflict('检查点内工作流图摘要不一致，已拒绝继续使用旧审批。');
  }
  return computed ?? declared;
}

/**
 * Verify a persisted checkpoint still belongs to the exact run, workflow graph hash,
 * and locked workflow version before consuming or resuming it.
 */
export function assertCheckpointWorkflowBinding(cp, run) {
  if (!cp || typeof cp !== 'object') return;
  if (cp.runId && run?.id && cp.runId !== run.id) {
    throw conflict('检查点与当前运行不匹配，禁止跨运行复用审批或断点。');
  }
  const runGraphHash = resolveVerifiedRunGraphHash(run);
  const cpGraphHash = resolveVerifiedCheckpointGraphHash(cp);
  assertFieldEqual(runGraphHash, cpGraphHash, '工作流图已发生变化，旧审批记录不可换版本复用，请按新版本重新发起运行。');
  assertFieldEqual(nullableString(run?.workflowVersionId), nullableString(cp.workflowVersionId), '工作流锁定版本已发生变化，旧审批记录不可换版本复用。');
  assertFieldEqual(nullableString(run?.workflowVersionTag), nullableString(cp.workflowVersionTag), '工作流版本标签已发生变化，旧审批记录不可换版本复用。');
}

function resumeField(resumeFrom, key) {
  return nullableString(resumeFrom[key]) ?? nullableString(resumeFrom.greenfieldSnapshot?.[key]);
}

function assertBoundResumeMatch(resumeVal, currentVal, message) {
  if (resumeVal && resumeVal !== nullableString(currentVal)) throw conflict(message);
}

/**
 * Verify a resumeFrom payload passed into runAgenticDelivery matches the active run, graph & version.
 */
export function assertResumeWorkflowBinding(input = {}) {
  const resumeFrom = input.resumeFrom;
  if (!resumeFrom || typeof resumeFrom !== 'object') return;
  const currentHash = nullableString(input.workflowGraphHash) ?? computeWorkflowGraphHash(input.workflowGraph);
  assertBoundResumeMatch(resumeField(resumeFrom, 'runId'), input.runId, '恢复断点与当前运行不匹配，禁止跨运行复用审批或断点。');
  assertBoundResumeMatch(resumeField(resumeFrom, 'workflowGraphHash'), currentHash, '恢复断点所属的工作流图与当前版本不一致，禁止换版本复用审批或断点。');
  assertBoundResumeMatch(resumeField(resumeFrom, 'workflowVersionId'), input.workflowVersionId, '恢复断点所属的工作流锁定版本与当前版本不一致，禁止换版本复用。');
  assertBoundResumeMatch(resumeField(resumeFrom, 'workflowVersionTag'), input.workflowVersionTag, '恢复断点所属的工作流版本标签与当前版本不一致，禁止换版本复用。');
}

function hasStrictContextBinding(record, ctx) {
  const recGraph = nullableString(record.workflowGraphHash);
  const recVer = nullableString(record.workflowVersionId);
  const recTag = nullableString(record.workflowVersionTag);
  const recRun = nullableString(record.runId);
  if (recGraph !== ctx.workflowGraphHash) return false;
  if (recVer !== ctx.workflowVersionId) return false;
  if (recTag !== ctx.workflowVersionTag) return false;
  if (recRun !== ctx.runId) return false;
  return Boolean(recGraph || recVer || recTag || recRun);
}

function isValidBoundApproval(record, ctx) {
  if (!record || typeof record !== 'object') return false;
  if (normalizeAction(record.action) !== 'approve') return false;
  return hasStrictContextBinding(record, ctx);
}

function selectLatestRecord(records) {
  if (!records?.length) return null;
  if (records.length === 1) return records[0];
  const parsedTimes = records.map(rec => (typeof rec?.at === 'string' && rec.at.trim() ? Date.parse(rec.at) : Number.NaN));
  if (parsedTimes.every(Number.isFinite)) {
    let bestIdx = 0;
    for (let i = 1; i < parsedTimes.length; i += 1) {
      if (parsedTimes[i] >= parsedTimes[bestIdx]) bestIdx = i;
    }
    return records[bestIdx];
  }
  return records[records.length - 1];
}

function indexGateApprovals(gateApprovals) {
  const byNode = new Map();
  if (!Array.isArray(gateApprovals)) return byNode;
  for (const rec of gateApprovals) {
    const key = nullableString(rec?.nodeId);
    if (!key) continue;
    if (!byNode.has(key)) byNode.set(key, []);
    byNode.get(key).push(rec);
  }
  return byNode;
}

function collectApprovedGateInputs(approvedGates) {
  const orderedNodeIds = [];
  const seen = new Set();
  const inlineByNode = new Map();
  const addNode = id => {
    if (!seen.has(id)) {
      seen.add(id);
      orderedNodeIds.push(id);
    }
  };
  for (const item of Array.isArray(approvedGates) ? approvedGates : []) {
    if (item && typeof item === 'object') {
      const nodeId = nullableString(item.nodeId);
      if (!nodeId) continue;
      addNode(nodeId);
      if (!inlineByNode.has(nodeId)) inlineByNode.set(nodeId, []);
      inlineByNode.get(nodeId).push(item);
      continue;
    }
    const nodeId = nullableString(item);
    if (nodeId) addNode(nodeId);
  }
  return { orderedNodeIds, inlineByNode };
}

function collectCustomGateIds(workflowGraph) {
  const custom = new Set();
  for (const node of workflowGraph?.nodes ?? []) {
    const id = nullableString(node?.id);
    if (!id) continue;
    if (!isBuiltinNodeId(id) || node.kind === 'human_gate') custom.add(id);
  }
  return custom;
}

function pickWinningApprovalRecord(gateRecords, inlineRecords, ctx) {
  const latestGate = selectLatestRecord(gateRecords);
  const latestInline = selectLatestRecord(inlineRecords);
  if (latestGate && !isValidBoundApproval(latestGate, ctx)) return null;
  if (latestInline && !isValidBoundApproval(latestInline, ctx)) return null;
  if (latestGate && latestInline) {
    const overall = selectLatestRecord([...gateRecords, ...inlineRecords]);
    if (!isValidBoundApproval(overall, ctx)) return null;
    return nullableString(overall.challengeId) ? overall : (nullableString(latestGate.challengeId) ? latestGate : latestInline);
  }
  return latestGate ?? latestInline;
}

function evaluateNodeApproval(nodeId, { recordsByNode, inlineByNode, customGateIds, hasGateLedger, ctx, usedChallengeIds }) {
  const gateRecords = recordsByNode.get(nodeId) ?? [];
  const inlineRecords = inlineByNode.get(nodeId) ?? [];
  if (gateRecords.length || inlineRecords.length) {
    const winning = pickWinningApprovalRecord(gateRecords, inlineRecords, ctx);
    if (!winning) return { valid: false, record: null };
    const challengeId = nullableString(winning.challengeId);
    if (challengeId) {
      if (usedChallengeIds.has(challengeId)) return { valid: false, record: null };
      usedChallengeIds.add(challengeId);
    }
    return { valid: true, record: winning };
  }
  const allowLegacyBuiltin = isBuiltinNodeId(nodeId)
    && !customGateIds.has(nodeId)
    && !hasGateLedger
    && !ctx.workflowVersionId;
  return { valid: allowLegacyBuiltin, record: null };
}

/**
 * Filter approvedGates against bound gateApprovals (and any inline bound objects) so
 * approvals created for another workflow graph hash, version, run, rejected action,
 * unbound payload, or reused challenge token can never bypass a gate.
 */
export function resolveEffectiveApprovedGates({
  approvedGates = [],
  gateApprovals = null,
  workflowGraph = null,
  workflowGraphHash = null,
  workflowVersionId = null,
  workflowVersionTag = null,
  runId = null,
} = {}) {
  const ctx = {
    workflowGraphHash: nullableString(workflowGraphHash) ?? computeWorkflowGraphHash(workflowGraph),
    workflowVersionId: nullableString(workflowVersionId),
    workflowVersionTag: nullableString(workflowVersionTag),
    runId: nullableString(runId),
  };
  const hasGateLedger = Array.isArray(gateApprovals);
  const recordsByNode = indexGateApprovals(gateApprovals);
  const { orderedNodeIds, inlineByNode } = collectApprovedGateInputs(approvedGates);
  const customGateIds = collectCustomGateIds(workflowGraph);
  const usedChallengeIds = new Set();
  const validGates = [];
  const rejectedGates = [];
  const validApprovals = [];

  for (const nodeId of orderedNodeIds) {
    const verdict = evaluateNodeApproval(nodeId, {
      recordsByNode,
      inlineByNode,
      customGateIds,
      hasGateLedger,
      ctx,
      usedChallengeIds,
    });
    if (verdict.valid) {
      validGates.push(nodeId);
      if (verdict.record) validApprovals.push(verdict.record);
    } else {
      rejectedGates.push(nodeId);
    }
  }

  return {
    validGates,
    rejectedGates,
    validApprovals,
  };
}

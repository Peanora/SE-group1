import { optionalStages } from './director.mjs';
import { sha256Utf8 } from '../../core/artifact-blobs.mjs';
import { resolveProjectProfile } from '../../stacks/registry.mjs';
import { fingerprint, NODE_EVIDENCE_VERSION, receiptIntact } from './node-evidence.mjs';

export function excludedVerificationNodes(profile) {
  const engines = profile?.verificationEngines || ['http', 'browser'];
  const excluded = [];
  if (!engines.includes('browser')) excluded.push('e2e_test');
  if (!engines.some(id => ['http', 'package', 'cli'].includes(id))) excluded.push('api_test');
  return excluded;
}

function artifactMatches(file, ref) {
  if (!file || file.sha256 !== ref.sha256 || !file.bytes) return false;
  if (typeof file.content === 'string') return sha256Utf8(file.content) === ref.sha256;
  return file.blobRef === ref.sha256;
}

// Validate externalized evidence bodies at the points where a user can use
// the deliverable. A matching reference alone says nothing about availability.
export async function storedEvidenceAvailable(run, store) {
  if (!run.nodeEvidenceVersion) return true;
  const files = new Map((run.artifacts ?? []).map(file => [file.name, file]));
  const refs = Object.values(run.nodeTraces ?? {}).flatMap(t => [
    ...(t?.evidence?.references ?? []), ...(t?.evidence?.inputs ?? []),
  ]);
  const verified = new Set();
  for (const ref of refs) {
    const file = files.get(ref.name);
    if (!artifactMatches(file, ref)) return false;
    if (!file.blobRef && typeof file.content === 'string') continue;
    if (file.blobRef !== ref.sha256) return false;
    if (verified.has(ref.sha256)) continue;
    const content = await store?.readArtifactContent?.(file, { verify: true });
    if (typeof content !== 'string' || sha256Utf8(content) !== ref.sha256) return false;
    verified.add(ref.sha256);
  }
  return true;
}

function referenceIssue(trace, artifacts) {
  const evidence = trace.evidence;
  for (const ref of evidence.references) {
    const local = trace.artifacts?.find(item => item.name === ref.name);
    const stored = artifacts.get(ref.name);
    if (local?.sha256 !== ref.sha256 || stored?.nodeId !== trace.nodeId || !artifactMatches(stored, ref)) {
      return '产物缺失或内容已变化 ' + ref.name;
    }
  }
  for (const ref of evidence.inputs ?? []) {
    if (!artifactMatches(artifacts.get(ref.name), ref)) return '上游验收依据已变化 ' + ref.name;
  }
  return null;
}

function versionIssue(record, context) {
  const { run, mode, requirementsHash, workflowHash } = context;
  if (record.runId !== run.id || record.mode !== mode || record.workflowHash !== workflowHash) return '运行或工作流版本不匹配';
  if (!requirementsHash || record.requirementsHash !== requirementsHash) return '需求版本不匹配';
  if (!record.candidateCommit) return null;
  if (mode === 'brownfield') return repositoryVersionIssue(record, run.brownfieldState ?? {});
  return deliveryVersionIssue(record, run.automaticDelivery ?? {});
}

function repositoryVersionIssue(record, { brownfield, review, releaseVerification }) {
  if (record.candidateCommit !== brownfield?.headCommitSha) return '仓库候选提交与实测版本不一致';
  if (record.kind === 'review' && record.candidateCommit !== review?.candidateCommit) return '审查版本不一致';
  if (record.kind === 'release' && record.candidateCommit !== releaseVerification?.commitSha) return '发布版本不一致';
  return null;
}

function deliveryVersionIssue(record, { attempts, delivery = {} }) {
  const candidate = attempts?.at(-1);
  if (record.attemptHash && record.attemptHash !== fingerprint(candidate)) return '本轮验收结果已变化';
  if (record.candidateCommit !== candidate?.candidateCommit || record.sourceHash !== candidate?.sourceHash) return '候选提交或源码指纹不匹配';
  if (record.kind === 'release' && (!delivery || record.archiveHash !== delivery.sha256 || record.candidateCommit !== delivery.candidateCommit
    || record.sourceHash !== delivery.sourceHash)) return '交付包与已验证候选不一致';
  return null;
}

function receiptIssue(trace, id) {
  const record = trace?.evidence;
  if (!record || record.version !== NODE_EVIDENCE_VERSION || record.nodeId !== id || trace.nodeId !== id) return '缺少对应的节点证据';
  if (!receiptIntact(trace)) return '执行记录或证据已变化';
  if (trace.status !== 'passed' || record.status !== 'passed') return record.reason || '未通过验收';
  if (trace.testSuite && (trace.testSuiteCurrent !== true || trace.testSuiteAttempt !== trace.attempt)) return '测试结果已过期';
  return null;
}

function approvalIssue(id, record, context) {
  const cfg = context.config.get(id);
  const needsApproval = cfg?.requireHumanApproval || cfg?.kind === 'human_gate';
  if (!record.approvalHash) return needsApproval ? '缺少当前版本的审批记录' : null;
  const approval = context.run.gateApprovals?.find(item => item.nodeId === id);
  if (record.boundApproval && (!approval || approval.runId !== context.run.id || approval.action !== 'approve'
    || fingerprint(approval) !== record.approvalHash)) return '审批记录缺失或已变化';
  return null;
}

export function authorizedOmission(run,id) {
  const trace=run.nodeTraces?.[id];
  return run.nodeEvidenceVersion===NODE_EVIDENCE_VERSION && trace?.status==='skipped' &&
    trace.evidence?.status==='not_applicable' && optionalStages(run).includes(id) &&
    trace.nodeId===id && receiptIntact(trace) &&
    run.brownfieldState?.directorLog?.some(row=>row.skipped?.includes(id));
}

function traceIssue(id, context) {
  const trace = context.run.nodeTraces?.[id];
  if (authorizedOmission(context.run,id)) {
    return versionIssue(trace.evidence,context);
  }
  const issue = receiptIssue(trace, id);
  if (issue) return issue;
  const record = trace.evidence;
  return approvalIssue(id, record, context) || versionIssue(record, context) || referenceIssue(trace, context.artifacts);
}

function requiredIds(run, specs, context) {
  const { config, mode } = context;
  const required = new Set(specs.filter(n => n.requiredModes.includes(mode)).map(n => n.id));
  for (const id of run.nodeTraces?.intake?.evidence?.expectedNodes ?? []) required.add(id);
  for (const cfg of config.values()) if (cfg.enabled !== false) required.add(cfg.id);
  if (mode === 'greenfield') {
    const profile = resolveProjectProfile(run.appProfile ?? run.automaticDelivery?.appProfile ?? null);
    for (const id of excludedVerificationNodes(profile)) required.delete(id);
  }
  return required;
}

function evidenceContext(run, mode) {
  const artifacts = new Map((run.artifacts ?? []).map(a => [a.name, a]));
  const config = new Map((run.workflowGraph?.nodes ?? []).map(n => [n.id, n]));
  const requirementsHash = artifacts.get('requirements.md')?.sha256;
  return { run, mode, artifacts, requirementsHash, workflowHash: fingerprint(run.workflowGraph), config };
}

export function evaluateNodeEvidence(run, specs, mode, requireCompletedRelease) {
  const blockers = [];
  const warnings = [];
  const context = evidenceContext(run, mode);
  const required = requiredIds(run, specs, context);
  if (run.nodeEvidenceVersion !== NODE_EVIDENCE_VERSION) blockers.push('缺少兼容的节点证据版本。');
  for (const id of required) {
    if (id === 'release' && !requireCompletedRelease) continue;
    const issue = traceIssue(id, context);
    if (issue) blockers.push('节点 ' + id + ' 无法放行，' + issue + '。');
  }
  for (const trace of Object.values(run.nodeTraces ?? {})) {
    if (trace?.evidence?.status === 'not_applicable' && !required.has(trace.nodeId)) warnings.push(trace.evidence.reason);
  }
  return { blockers, warnings };
}

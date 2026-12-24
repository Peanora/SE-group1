import { deriveUnityWriteScope, isUnityProfile } from './unity-write-scope.mjs';
import { includeSource } from '../../runtime/git-snapshot.mjs';
import { validateDomainScopeAmendment } from './domain-packs/registry.mjs';

const DEFAULT_MAX_PATHS_PER_AMENDMENT = 4;
const PROTECTED_HARNESS_RE = /(?:^|\/)(?:_taskflow_supplement[^/]*|_taskflow_verify(?:\/|$)|run-unity-tests\.mjs$)/iu;
const SECRET_SEGMENT_RE = /(?:^|\/)(?:\.git|\.ssh|\.aws|\.env(?:\.[^/]+)?|\.taskflow|credentials(?:\.[^/]+)?|id_(?:rsa|ed25519)[^/]*|[^/]+\.(?:pem|key|pfx|p12))(?:\/|$)/iu;

export function normalizeRepoRelativePath(rawPath) {
  const clean = String(rawPath || '').trim().replaceAll('\\', '/').replace(/^\.\//u, '');
  if (!clean || clean.startsWith('/') || clean.includes('\0') || clean.split('/').includes('..')) {
    return null;
  }
  return clean;
}

export function isInspectableRepoPath(candidatePath) {
  const clean = normalizeRepoRelativePath(candidatePath);
  if (!clean) return { blocked: true, code: 'invalid_path', reason: '路径格式无效或包含越界段' };
  if (SECRET_SEGMENT_RE.test(clean)) {
    return { blocked: true, code: 'secret_or_metadata_path', reason: `禁止访问敏感或元数据路径：${clean}` };
  }
  try {
    if (!includeSource(clean)) {
      return { blocked: true, code: 'excluded_source_path', reason: `禁止访问平台受保护或缓存路径：${clean}` };
    }
  } catch {
    return { blocked: true, code: 'invalid_path', reason: `路径包含非法字符：${clean}` };
  }
  return { blocked: false, clean };
}

export function isProtectedOrSensitivePath(candidatePath) {
  const base = isInspectableRepoPath(candidatePath);
  if (base.blocked) return base;
  if (PROTECTED_HARNESS_RE.test(base.clean)) {
    return { blocked: true, code: 'protected_harness_path', reason: `禁止通过返工扩权修改独立验收脚本：${base.clean}` };
  }
  return { blocked: false, clean: base.clean };
}

function findOtherCardOwner(clean, task, allTasks) {
  for (const other of allTasks || []) {
    if (!other || other.id === task.id) continue;
    const owned = [...(other.writePaths || []), ...(other.approvedAmendmentPaths || [])]
      .map(normalizeRepoRelativePath)
      .filter(Boolean);
    if (owned.some(p=>p.toLowerCase()===clean.toLowerCase())) return other;
  }
  return null;
}

function checkSingleAmendmentPath(rawPath, { task, allTasks, state, activeTaskIds }) {
  const security = isProtectedOrSensitivePath(rawPath);
  if (security.blocked) {
    return { ok: false, path: String(rawPath || ''), code: security.code, reason: security.reason };
  }
  const { clean } = security;
  const domainCheck = validateDomainScopeAmendment(clean, task, { state, tasks: allTasks });
  if (domainCheck.allowed === false) {
    return {
      ok: false,
      path: clean,
      code: 'domain_guardrail_blocked',
      reason: domainCheck.reason || `领域护栏拒绝修改路径：${clean}`,
      ...(domainCheck.suggestion ? { suggestion: domainCheck.suggestion } : {}),
      ...(domainCheck.packId ? { packId: domainCheck.packId } : {}),
    };
  }
  if (!amendableUnityPath(clean,task,state)) {
    return {ok:false,path:clean,code:'domain_guardrail_blocked',reason:'Unity 受保护文件或未授权的元数据'};
  }
  const ownerCard = findOtherCardOwner(clean, task, allTasks);
  if (ownerCard) {
    const busy = activeTaskIds?.has?.(ownerCard.id);
    const kind = ownerCard.fixedOwner ? '固定负责人' : busy ? '运行中' : '其他';
    return {
      ok: false,
      path: clean,
      code: 'owned_by_other_card',
      reason: `路径 ${clean} 归属${kind}任务卡 ${ownerCard.id}（${ownerCard.owner || '未命名'}），请召回或协同该卡而非跨卡夺取写权限。`,
    };
  }
  return { ok: true, path: clean };
}

function amendmentRejectResult(taskId, code, reason, rationale, evidence, at) {
  return { approved: false, taskId, approvedPaths: [], rejected: [{ path: '', code, reason }], rationale, evidence, at };
}

function validateAmendmentPreconditions({ task, addPaths, cleanRationale, cleanEvidence, maxPathsPerAmendment, at }) {
  if (!task?.id) {
    return amendmentRejectResult(null, 'unknown_task', '未指定有效的目标任务卡。', cleanRationale, cleanEvidence, at);
  }
  if (!cleanRationale || !cleanEvidence) {
    return amendmentRejectResult(task.id, 'missing_evidence', '受控写范围变更必须同时提供变更理由（rationale）和诊断证据（evidence）。', cleanRationale, cleanEvidence, at);
  }
  if (!Array.isArray(addPaths) || !addPaths.length || addPaths.length > maxPathsPerAmendment) {
    return amendmentRejectResult(task.id, 'invalid_path_count', `单次范围变更路径数必须在 1 到 ${maxPathsPerAmendment} 个之间。`, cleanRationale, cleanEvidence, at);
  }
  return null;
}

export function evaluateScopeAmendment({
  task,
  allTasks = [],
  addPaths = [],
  rationale = '',
  evidence = '',
  state = {},
  activeTaskIds = null,
  maxPathsPerAmendment = DEFAULT_MAX_PATHS_PER_AMENDMENT,
}) {
  const at = new Date().toISOString();
  const cleanRationale = String(rationale || '').trim().slice(0, 600);
  const cleanEvidence = String(evidence || '').trim().slice(0, 600);
  const preError = validateAmendmentPreconditions({ task, addPaths, cleanRationale, cleanEvidence, maxPathsPerAmendment, at });
  if (preError) return preError;
  const approvedPaths = [];
  const rejected = [];
  for (const rawPath of [...new Set(addPaths)]) {
    const check = checkSingleAmendmentPath(rawPath, { task, allTasks, state, activeTaskIds });
    if (check.ok) approvedPaths.push(check.path);
    else rejected.push(check);
  }
  return {
    approved: rejected.length === 0 && approvedPaths.length > 0,
    taskId: task.id,
    approvedPaths,
    rejected,
    rationale: cleanRationale,
    evidence: cleanEvidence,
    at,
  };
}

export function recordScopeAmendment(ctx, entry) {
  if (!ctx?.state) return;
  const list = (ctx.state.scopeAmendments ??= []);
  list.push(entry);
  const status = entry.approved ? 'approved' : 'rejected';
  const summary = `${entry.taskId || 'unknown'} · ${status} · ${entry.approved ? entry.approvedPaths.join(', ') : entry.rejected.map(r => `${r.path || r.code}:${r.reason}`).join('；')}`;
  ctx.tracer?.log?.('coding', entry.approved ? 'info' : 'warn', 'supervisor_scope_amendment', summary.slice(0, 600));
  ctx.tracer?.registerArtifact?.({
    nodeId: 'coding',
    stageId: 'diagnosis',
    name: 'scope-amendments.json',
    title: '主管受控写范围变更台账',
    kind: 'json',
    content: JSON.stringify(list, null, 2),
  });
}

export function effectiveTaskWritePaths(task) {
  return [...new Set([...(task?.writePaths || []), ...(task?.approvedAmendmentPaths || [])])];
}

function amendableUnityPath(file,task,state) {
  if (!isUnityProfile(state?.repositoryProfile) && !task.writePaths?.some(p=>/^assets\//iu.test(p))) return true;
  const rules = [...task.writePaths || [],...task.approvedAmendmentPaths || []];
  if (!/\.meta$/iu.test(file)) rules.push(file);
  return deriveUnityWriteScope({writePaths:rules, existingPaths:state?.brownfield?.inspection?.existingPaths || state?.unityAssetPaths,
    isUnity:true, excluded:task.excludedMetaPaths}).isAllowed(file);
}

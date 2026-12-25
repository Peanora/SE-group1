import {runtimeCaptureSource} from '../experience/capture-source.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const record = value => value && typeof value === 'object' && !Array.isArray(value);

const criteriaOf = spec => spec?.experienceContract?.criteria;

/** @param {{manifest?: any, spec?: any, requirements?: unknown, repositoryProfile?: unknown}} [options] */
export function resolveRuntimeProofPolicy({ manifest, spec } = {}) {
  const config = manifest?.runtimeProof || {};
  const required = config.required === true;
  const criteria = criteriaOf(spec);
  const ids = Array.isArray(config.requiredFlowIds) ? [...config.requiredFlowIds] : [];
  if (required && Array.isArray(criteria)) {
    for (const item of criteria) {
      const id = record(item) ? item.id : item;
      if (/^EXP-\d{2,}$/u.test(id)) ids.push(id);
    }
  }
  const policy = { required, runtime: config.runtime || null, target: config.target || null,
    requireUprightCharacter: config.requireUprightCharacter === true,
    requirePlayerExperience: config.requirePlayerExperience === true,
    report: config.report || 'visual-qa/runtime-proof.json',
    requiredFlowIds: Object.freeze([...new Set(ids.filter(nonempty))].sort()) };
  const requireCompositedFrame = config.requireCompositedFrame === true;
  const fingerprintInput = requireCompositedFrame ? {...policy,requireCompositedFrame} : policy;
  const policyFingerprint = createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
  return Object.freeze({ ...policy, requireCompositedFrame, policyFingerprint });
}

export function readRuntimeProof(workspacePath, policy) {
  const report = policy?.report || 'visual-qa/runtime-proof.json';
  const result = { exists: false, path: report, proof: null, parseError: null, readErrorCode: null };
  if (!workspacePath) return result;
  try {
    if (/^[/\\]|:|(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(report)) throw Object.assign(Error('报告路径越界'), { code: 'EPATH' });
    result.path = path.resolve(workspacePath, report);
    const file = realpathSync.native(result.path);
    const relative = path.relative(realpathSync.native(workspacePath), file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Object.assign(Error('报告链接越界'), { code: 'EPATH' });
    result.exists = true;
    result.proof = JSON.parse(readFileSync(file, 'utf8'));
    if (!record(result.proof)) result.parseError = '报告必须为对象';
  } catch (err) {
    if (err.code !== 'ENOENT') {
      result.parseError = err.message;
      if (typeof err.code === 'string' && err.code !== 'EPATH') result.readErrorCode = err.code;
    }
  }
  return result;
}

function observable(value) {
  if (Array.isArray(value)) return value.length > 0;
  return record(value) ? Object.keys(value).length > 0 : nonempty(value);
}

export { resolveUnityDeliveryStrategy } from './windows-delivery.mjs';

function outcomeContract(strategy) {
  if (strategy==='unity_platform_windows') return 'PlayMode 先验证流程、截图和提交绑定。Windows 构建和启动由平台随后验证，尚未运行时省略 buildOk、bootOk，勿伪造结果。';
  if (strategy==='unity_editor_only') return '仅验收 Editor PlayMode 流程和截图，要求 ok: true, blockingIssues: []，不要求独立构建或启动。';
  return '通过条件 buildOk: true, bootOk: true, blockingIssues: [], ok: true。由仓库实测填写，失败不得标记通过。';
}

export function formatRuntimeProofContract(policy,{deliveryStrategy='non_unity'}={}) {
  if (!policy?.required) return '';
  return [
    '报告路径 ' + policy.report,
    'schemaVersion: 1, runtime: ' + (policy.runtime || '实际运行环境') + ', target: ' + (policy.target || '实际目标'),
    'commitSha 取 process.env.TASKFLOW_CANDIDATE_COMMIT 或 git rev-parse HEAD，executionId 取 process.env.TASKFLOW_EXECUTION_ID。',
    outcomeContract(deliveryStrategy),
    'flows 数组每项格式 {"id": "<FLOW_ID>", "ok": true, "before": {...}, "after": {...}, "evidence": "..."}',
    '必须提供布尔字段 "ok": true，仅提供 "passed": true 会失败。以下冻结 ID 必须逐一验证且不得重复。',
    JSON.stringify(policy.requiredFlowIds || []),
    ...(policy.requireCompositedFrame ? ['playerExperience.captureSource 必须为 composited_window 或 headless_browser，含完整界面。'] : []),
    ...(policy.requirePlayerExperience === true ? [
      'playerExperience: {"pawnVisible": true, "characterUprightVerified": true, "cameraTurnVerified": true, "hudCrisp": true, "playerShotPath": "visual-qa/shot_player_pie.png"}',
      '玩家角色必须有可见模型且保持直立姿态（包围盒高度 > 宽度与厚度、头高于脚，禁止躺着走/倒立/埋地）。视角输入必须使画面明显转动。UI/HUD 使用现代矢量/UI Toolkit/UMG 渲染，禁止粗糙旧版 OnGUI 黑框或拉伸糊字。',
      'playerShotPath 必须指向 visual-qa/ 下真实、非空白的 Play-In-Editor 玩家视角 PNG 截图。',
    ] : []),
  ].join('\n');
}

function failedFlowMessage(flow) {
  return flow.ok !== true && flow.passed === true
    ? '流程缺少布尔字段 ok: true（仅提供 passed） ' + flow.id
    : '流程失败或缺少观测证据 ' + flow.id;
}

function verifyFlows(flows, blockers) {
  const seen = new Set();
  const verified = [];
  if (!Array.isArray(flows) || !flows.length) {
    blockers.push('缺少运行态流程 flows');
    return verified;
  }
  for (const [index,flow] of flows.entries()) {
    if (!nonempty(flow?.id) || seen.has(flow.id)) {
      blockers.push('流程 ID 无效或重复 flows[' + index + '].id ' + String(flow?.id ?? ''));
      continue;
    }
    seen.add(flow.id);
    if (flow.ok !== true || (flow.after === undefined && !observable(flow.evidence) && !observable(flow.observed))) {
      blockers.push(failedFlowMessage(flow));
    } else verified.push(flow.id);
  }
  return verified;
}

function checkHeader(p, policy, candidateCommit, executionId, blockers) {
  if (p.schemaVersion !== 1) blockers.push('schemaVersion 必须为 1');
  for (const key of ['runtime', 'target']) {
    if (!nonempty(p[key]) || (policy[key] && p[key] !== policy[key])) blockers.push(key + ' 缺失或不匹配');
  }
  if (candidateCommit && p.commitSha !== candidateCommit) blockers.push('commitSha 与候选提交不一致');
  if (executionId && 'executionId' in p && p.executionId !== executionId) blockers.push('executionId 不匹配');
}

function validPlayerShotPath(shot) {
  return nonempty(shot) && !shot.includes('..') && !shot.includes('\0')
    && /^visual-qa\/(?:[^/:\\]+\/)*[^/:\\]+\.png$/u.test(shot);
}

function hasPlayerShot(workspacePath, shot) {
  try {
    const file = realpathSync.native(path.resolve(workspacePath, shot));
    const relative = path.relative(realpathSync.native(workspacePath), file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function checkPlayerShot(pe, workspacePath, blockers) {
  if (!validPlayerShotPath(pe.playerShotPath)) {
    blockers.push('缺少有效的 PIE 玩家视口截图路径 playerExperience.playerShotPath');
  } else if (workspacePath && !hasPlayerShot(workspacePath, pe.playerShotPath)) {
    blockers.push('PIE 玩家视口截图不存在或为空 ' + pe.playerShotPath);
  }
}

function checkPlayerExperience(p, policy, workspacePath, blockers) {
  if (policy.requireCompositedFrame === true && !['composited_window','headless_browser'].includes(runtimeCaptureSource(p.playerExperience?.captureSource)))
    blockers.push('缺少完整合成画面，playerExperience.captureSource 必须为 composited_window 或 headless_browser');
  if (policy.requirePlayerExperience !== true) {
    if (uprightMissing(policy,p)) blockers.push('缺少 characterUprightVerified');
    return;
  }
  const pe = record(p.playerExperience) ? p.playerExperience : {};
  if (!record(p.playerExperience)) {
    blockers.push('缺少玩家实机体验验证 playerExperience');
    return;
  }
  if (pe.pawnVisible !== true) blockers.push('玩家角色模型不可见（playerExperience.pawnVisible 必须为 true）');
  if (pe.characterUprightVerified === false || (policy.requireUprightCharacter === true && pe.characterUprightVerified !== true)) {
    blockers.push('玩家角色未保持直立姿态（playerExperience.characterUprightVerified 必须为 true，防止躺倒/倒立/埋地）');
  }
  if (pe.cameraTurnVerified !== true) blockers.push('玩家视角转向未通过验证（playerExperience.cameraTurnVerified 必须为 true）');
  if (pe.hudCrisp !== true) blockers.push('HUD 清晰度未通过验证（playerExperience.hudCrisp 必须为 true）');
  checkPlayerShot(pe, workspacePath, blockers);
}

function checkOutcome(p, blockers) {
  const interpreted = /^(?:node(?:js|\.js)?|python|browser|web|javascript|ruby|php|deno|bun)$/iu.test(p.runtime);
  if (p.buildOk !== true && !(interpreted && p.buildNotApplicable === true)) blockers.push('构建未通过');
  if (p.bootOk !== true) blockers.push('启动未通过');
  if ('blockingIssues' in p && (!Array.isArray(p.blockingIssues) || p.blockingIssues.length)) blockers.push('存在 blockingIssues 或格式错误');
  if (p.ok === false) blockers.push('报告声明失败');
}

function buildProofBinding(p, policy, workspacePath) {
  return {
    ...(['L1', 'L2', 'L3', 'L4'].includes(p.evidenceLevel) ? { evidenceLevel: p.evidenceLevel } : {}),
    runtime: policy.runtime || p.runtime,
    target: policy.target || p.target,
    commitSha: p.commitSha,
    executionId: p.executionId,
    workspacePath,
    policyFingerprint: policy.policyFingerprint,
  };
}

/**
 * @param {unknown} proofInput
 * @param {{policy?: Partial<ReturnType<typeof resolveRuntimeProofPolicy>> & { requireUprightCharacter?: boolean }, candidateCommit?: string, executionId?: string, stage?: 'candidate'|'delivery'|'editor', workspacePath?: string}} [options]
 */
export function evaluateRuntimeProof(proofInput, { policy = {}, candidateCommit, executionId, workspacePath, stage } = {}) {
  if (!policy?.required && !proofInput) {
    return { status: 'not_required', ok: true, blockers: [], missingFlowIds: [], verifiedFlowIds: [], binding: null };
  }
  const activePolicy = policy || {};
  const blockers = [];
  const p = /** @type {Record<string, any>} */ (record(proofInput) ? proofInput : {});
  if (!record(proofInput)) blockers.push('缺少有效运行态证明 ' + activePolicy.report);
  checkHeader(p, activePolicy, candidateCommit, executionId, blockers);
  const pendingWindowsDelivery = checkStage(p, stage, blockers);
  checkPlayerExperience(p, activePolicy, workspacePath, blockers);
  const verifiedFlowIds = verifyFlows(p.flows, blockers);
  if (stage) auditFlowFields(p.flows,blockers);
  const missingFlowIds = (activePolicy.requiredFlowIds || []).filter(id => !verifiedFlowIds.includes(id));
  if (missingFlowIds.length) blockers.push('缺失流程 ' + missingFlowIds.join(', '));
  const ok = blockers.length === 0;
  return {
    ...(stage === 'candidate' ? { pendingWindowsDelivery } : {}),
    status: ok ? 'passed' : 'failed',
    ok,
    blockers,
    missingFlowIds,
    verifiedFlowIds,
    binding: buildProofBinding(p, activePolicy, workspacePath),
  };
}

export function formatRuntimeProofBlock(evaluation) {
  if (!evaluation?.binding) return '';
  const { binding, verifiedFlowIds, missingFlowIds, blockers } = evaluation;
  return ['### 端到端运行态证明', '目标 ' + [binding.runtime, binding.target].join('/'),
    '已验证 ' + (verifiedFlowIds.join(', ') || '无'), '缺失 ' + (missingFlowIds.join(', ') || '无'),
    ...blockers.map(reason => '- 阻塞 ' + reason)].join('\n');
}

const CN_PENDING_WINDOWS_RE = /^(?:缺少|缺失|未完成|尚未|待完成|等待)(?:本次|当前)?(?:成功的\s*)?(?:(?:Windows(?:\s*x64)?|Win64)\s*(?:x64\s*)?(?:独立)?(?:包|程序|Player)?\s*(?:构建|打包|冷启动|启动|运行|回执|启动证据)(?:证据|回执)?|(?:本次)?(?:构建|独立包)的?(?:冷启动|启动)(?:证据|回执)?)$/iu;
const EN_PENDING_WINDOWS_RE = /^(?:missing[ _-]+(?:platform[ _-]+)?(?:windows[ _-]+)?(?:launch[ _-]+receipt|execution[ _-]+id|TASKFLOW_EXECUTION_ID)|(?:visual-qa\/)?launch\.json (?:is )?missing|(?:missing|pending|awaiting)[ _:-]*(?:windows[ _-]*)?(?:launch(?:\.json)?|execution(?:id)?|build|boot)|(?:windows[ _-]*)?(?:launch(?:\.json)?|execution(?:id)?|build|boot)[ _:-]*(?:missing|pending|not found|not run|不存在|缺失|未执行)|缺少(?:启动证据\s*)?launch\.json)$/iu;
const PENDING_ISSUE_ALLOWED_KEYS = new Set(['code', 'message', 'stage', 'pending']);
const PENDING_ISSUE_STAGES = new Set(['windows', 'delivery', 'windows_delivery', 'release']);

function isPendingIssueText(text) {
  const trimmed = String(text || '').trim();
  return Boolean(trimmed) && (CN_PENDING_WINDOWS_RE.test(trimmed) || EN_PENDING_WINDOWS_RE.test(trimmed));
}

function isAllowedPendingField(key, val) {
  if (!PENDING_ISSUE_ALLOWED_KEYS.has(key)) return false;
  if (key === 'code') return isPendingIssueText(val);
  if (key === 'message') return val === undefined || val === null || val === '' || (typeof val === 'string' && isPendingIssueText(val));
  if (key === 'stage') return typeof val === 'string' && PENDING_ISSUE_STAGES.has(val.trim().toLowerCase());
  return val === true;
}

function pendingIssue(issue) {
  if (typeof issue === 'string') return isPendingIssueText(issue);
  if (!record(issue) || !isPendingIssueText(issue.code)) return false;
  return Object.entries(issue).every(([key, val]) => isAllowedPendingField(key, val));
}

function checkStage(p, stage, blockers) {
  if (!stage && !/^unity/iu.test(p.runtime)) {
    checkOutcome(p, blockers);
    return false;
  }
  if (!nonempty(p.commitSha)) blockers.push('commitSha missing');
  if (!nonempty(p.executionId)) blockers.push('executionId missing');
  if (stage === 'editor') {
    if (p.ok !== true || !Array.isArray(p.blockingIssues)) blockers.push('Editor PlayMode requires ok and blockingIssues');
    checkIssues(p,false,blockers);
    return false;
  }
  const pending = stage === 'candidate' && pendingBuild(p);
  if (!pending) {
    if (p.buildOk !== true) blockers.push('buildOk must be true');
    if (p.bootOk !== true) blockers.push('bootOk must be true');
    if (!Array.isArray(p.blockingIssues)) blockers.push('blockingIssues must be []');
    if (p.ok !== true) blockers.push('ok must be true');
  }
  checkIssues(p, pending, blockers);
  return Boolean(pending);
}

function pendingBuild(p) {
  return p.buildOk !== true || p.bootOk !== true || (Array.isArray(p.blockingIssues) && p.blockingIssues.some(pendingIssue));
}

function checkIssues(p, pending, blockers) {
  if ('blockingIssues' in p && !Array.isArray(p.blockingIssues)) {
    blockers.push('invalid blockingIssues');
    return;
  }
  const issues = p.blockingIssues || [];
  for (const issue of issues) {
    if (!pending || !pendingIssue(issue)) blockers.push('blockingIssues: ' + JSON.stringify(issue));
  }
  if (!pending) return;
  for (const field of ['buildOk','bootOk','ok']) {
    if (field in p && typeof p[field] !== 'boolean') blockers.push(field + ' must be boolean');
  }
  if (p.ok === false && !issues.some(pendingIssue)) blockers.push('ok: false');
}

export function mergePlatformWindowsProof(proofInput, windowsReceipt, { candidateCommit, executionId }) {
  const w = windowsReceipt;
  if (!matchesReceipt(w,candidateCommit,executionId) || !record(proofInput) ||
      proofInput.commitSha !== candidateCommit || !nonempty(proofInput.executionId) || proofInput.executionId !== executionId) return proofInput;
  const issues = proofInput.blockingIssues === undefined ? [] : proofInput.blockingIssues;
  if (!Array.isArray(issues)) return proofInput;
  const blockingIssues = issues.filter(issue => !pendingIssue(issue));
  const resolved = issues.length > blockingIssues.length;
  return { ...proofInput, windowsReceipt: {...w}, buildOk:true, bootOk:true, blockingIssues,
    ok: !blockingIssues.length && (proofInput.ok === true || proofInput.ok === undefined || resolved) };
}

export function buildOneShotRuntimeProofFeedback(evaluation, policy) {
  const gaps = [...evaluation.blockers, ...(evaluation.missingFlowIds || []).map(id => 'flow ' + id)];
  if (gaps.includes('缺少玩家实机体验验证 playerExperience')) {
    for (const field of ['pawnVisible','cameraTurnVerified','hudCrisp','playerShotPath']) gaps.push('playerExperience.'+field);
  }
  return ['runtime-proof ' + (policy.report || 'visual-qa/runtime-proof.json'),
    ...new Set(gaps), formatRuntimeProofContract(policy)].join('\n');
}

function matchesReceipt(w,commit,id) {
  return nonempty(commit) && nonempty(id) && w?.commitSha === commit && w.executionId === id &&
    w.buildOk === true && w.bootOk === true;
}

function auditFlowFields(flows,blockers) {
  if (!Array.isArray(flows)) return;
  for (const [index,flow] of flows.entries()) {
    const prefix = 'flows['+index+'] '+String(flow?.id || '');
    if (flow?.ok !== true) blockers.push(prefix+' ok must be true');
    if (flow?.after == null && !observable(flow?.evidence) && !observable(flow?.observed))
      blockers.push(prefix+' missing after/evidence/observed');
  }
}

function uprightMissing(policy,proof) {
  return policy.requireUprightCharacter && proof.playerExperience?.characterUprightVerified !== true;
}

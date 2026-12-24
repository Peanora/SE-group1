import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const record = value => value && typeof value === 'object' && !Array.isArray(value);

const criteriaOf = spec => spec?.experienceContract?.criteria;

/** @param {{manifest?: any, spec?: any, requirements?: unknown, repositoryProfile?: unknown}} [options] */
export function resolveRuntimeProofPolicy({ manifest, spec } = {}) {
  const { runtimeProof: config = {} } = manifest ?? {};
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
  const result = { exists: false, path: report, proof: null, parseError: null };
  if (!workspacePath) return result;
  try {
    if (/^[/\\]|:|(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(report)) throw Error('报告路径越界');
    result.path = path.resolve(workspacePath, report);
    const file = realpathSync.native(result.path);
    const relative = path.relative(realpathSync.native(workspacePath), file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('报告链接越界');
    result.exists = true;
    result.proof = JSON.parse(readFileSync(file, 'utf8'));
    if (!record(result.proof)) result.parseError = '报告必须为对象';
  } catch (err) {
    if (err.code !== 'ENOENT') result.parseError = err.message;
  }
  return result;
}

function observable(value) {
  if (Array.isArray(value)) return value.length > 0;
  return record(value) ? Object.keys(value).length > 0 : nonempty(value);
}

export function formatRuntimeProofContract(policy) {
  if (!policy?.required) return '';
  return [
    '报告路径 ' + policy.report,
    'schemaVersion: 1, runtime: ' + (policy.runtime || '实际运行环境') + ', target: ' + (policy.target || '实际目标'),
    'commitSha 取 process.env.TASKFLOW_CANDIDATE_COMMIT 或 git rev-parse HEAD，executionId 取 process.env.TASKFLOW_EXECUTION_ID。',
    '通过条件 buildOk: true, bootOk: true, blockingIssues: [], ok: true。按实测填写，失败不得标记通过。',
    'flows 数组每项格式 {"id": "<FLOW_ID>", "ok": true, "before": {...}, "after": {...}, "evidence": "..."}',
    '必须提供布尔字段 "ok": true，仅提供 "passed": true 会失败。以下冻结 ID 必须逐一验证且不得重复。',
    JSON.stringify(policy.requiredFlowIds || []),
    ...(policy.requireCompositedFrame ? ['playerExperience.captureSource 必须为 composited_window 或 headless_browser，含完整界面。'] : []),
    ...(policy.requirePlayerExperience === true ? [
      'playerExperience: {"pawnVisible": true, "cameraTurnVerified": true, "hudCrisp": true, "playerShotPath": "visual-qa/shot_player_pie.png"}',
      '玩家角色必须有可见模型，禁止隐形裸 Pawn。视角输入必须使画面明显转动。UI/HUD 使用清晰的矢量、UMG 或 Slate 渲染，禁止拉伸旧位图字体或缺字。',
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
  for (const flow of flows) {
    if (!nonempty(flow?.id) || seen.has(flow.id)) {
      blockers.push('流程 ID 无效或重复');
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

function checkPlayerExperience(p, policy, workspacePath, blockers) {
  if (policy.requireCompositedFrame === true && !['composited_window','headless_browser'].includes(p.playerExperience?.captureSource))
    blockers.push('缺少完整合成画面，playerExperience.captureSource 必须为 composited_window 或 headless_browser');
  if (policy.requirePlayerExperience !== true) return;
  const pe = record(p.playerExperience) ? p.playerExperience : null;
  if (!pe) {
    blockers.push('缺少玩家实机体验验证 playerExperience');
    return;
  }
  if (pe.pawnVisible !== true) blockers.push('玩家角色模型不可见（playerExperience.pawnVisible 必须为 true）');
  if (pe.cameraTurnVerified !== true) blockers.push('玩家视角转向未通过验证（playerExperience.cameraTurnVerified 必须为 true）');
  if (pe.hudCrisp !== true) blockers.push('HUD 清晰度未通过验证（playerExperience.hudCrisp 必须为 true）');
  if (!validPlayerShotPath(pe.playerShotPath)) {
    blockers.push('缺少有效的 PIE 玩家视口截图路径 playerExperience.playerShotPath');
  } else if (workspacePath && !hasPlayerShot(workspacePath, pe.playerShotPath)) {
    blockers.push('PIE 玩家视口截图不存在或为空 ' + pe.playerShotPath);
  }
}

function checkOutcome(p, blockers) {
  const interpreted = /^(?:node(?:js|\.js)?|python|browser|web|javascript|ruby|php|deno|bun)$/iu.test(p.runtime);
  if (p.buildOk !== true && !(interpreted && p.buildNotApplicable === true)) blockers.push('构建未通过');
  if (p.bootOk !== true) blockers.push('启动未通过');
  if ('blockingIssues' in p && (!Array.isArray(p.blockingIssues) || p.blockingIssues.length)) blockers.push('存在 blockingIssues 或格式错误');
  if (p.ok === false) blockers.push('报告声明失败');
}

/**
 * @param {unknown} proofInput
 * @param {{policy?: Partial<ReturnType<typeof resolveRuntimeProofPolicy>>, candidateCommit?: string, executionId?: string, workspacePath?: string}} [options]
 */
export function evaluateRuntimeProof(proofInput, { policy = {}, candidateCommit, executionId, workspacePath } = {}) {
  if (!policy?.required && !proofInput) {
    return { status: 'not_required', ok: true, blockers: [], missingFlowIds: [], verifiedFlowIds: [], binding: null };
  }
  policy ??= {};
  const blockers = [];
  const p = /** @type {Record<string, any>} */ (record(proofInput) ? proofInput : {});
  if (!record(proofInput)) blockers.push('缺少有效运行态证明 ' + policy.report);
  checkHeader(p, policy, candidateCommit, executionId, blockers);
  checkOutcome(p, blockers);
  checkPlayerExperience(p, policy, workspacePath, blockers);
  const verifiedFlowIds = verifyFlows(p.flows, blockers);
  const missingFlowIds = (policy.requiredFlowIds || []).filter(id => !verifiedFlowIds.includes(id));
  if (missingFlowIds.length) blockers.push('缺失流程 ' + missingFlowIds.join(', '));
  const binding = { ...(['L1','L2','L3','L4'].includes(p.evidenceLevel) ? {evidenceLevel:p.evidenceLevel} : {}),
    runtime: policy.runtime || p.runtime, target: policy.target || p.target,
    commitSha: p.commitSha, executionId: p.executionId, workspacePath, policyFingerprint: policy.policyFingerprint };
  const ok = blockers.length === 0;
  return { status: ok ? 'passed' : 'failed', ok, blockers, missingFlowIds, verifiedFlowIds, binding };
}

export function formatRuntimeProofBlock(evaluation) {
  if (!evaluation?.binding) return '';
  const { binding, verifiedFlowIds, missingFlowIds, blockers } = evaluation;
  return ['### 端到端运行态证明', '目标 ' + [binding.runtime, binding.target].join('/'),
    '已验证 ' + (verifiedFlowIds.join(', ') || '无'), '缺失 ' + (missingFlowIds.join(', ') || '无'),
    ...blockers.map(reason => '- 阻塞 ' + reason)].join('\n');
}

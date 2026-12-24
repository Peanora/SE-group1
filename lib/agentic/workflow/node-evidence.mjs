import { createHash } from 'node:crypto';

export const NODE_EVIDENCE_VERSION = 1;
const hash = text => createHash('sha256').update(text).digest('hex');
export const fingerprint = value => hash(JSON.stringify(value ?? null));

function contract(inputs, expected, permission, verifier, failureTarget, rollback) {
  return Object.freeze({ inputs, expected, permission, verifier, failureTarget, rollback });
}

// Built-in and custom nodes share the same contract in both workflow modes.
// Files are referenced by digest. Never copy model prompts, command output or approval notes here.
export const NODE_CONTRACTS = Object.freeze({
  intake: contract('原始需求', '原文与快照一致', '只读原文', '平台摘要校验', 'intake', '恢复需求快照'),
  meeting: contract('需求快照', '来源、范围及争议处理记录', '起草需求，争议交人确认', '需求核验器与负责人', 'meeting', '退回上版需求'),
  spec: contract('需求和已确认条款', '非空且可追踪的规格', '编写规格', '规格与覆盖检查', 'spec', '恢复规格并作废下游结果'),
  planning: contract('需求与规格', '任务、架构与排期', '编排任务', '任务依赖检查', 'planning', '恢复计划并重新评审'),
  design_review: contract('规格和计划', '评审、测试矩阵与风险记录', '只读评审并制定验收标准', '前置设计评审', 'planning', '撤销评审并修订计划'),
  coding: contract('冻结的需求和规格', '版本化变更与自检', '仅写候选工作区', '平台静态检查或仓库差异检查', 'coding', '恢复候选前的检查点'),
  api_test: contract('候选版本与验收条款', '同版本独立检查和实测结果', '只读候选，独立执行测试', '接口或契约测试程序', 'api_test', '作废旧结果并重新测试'),
  e2e_test: contract('候选版本与验收条款', '同版本浏览器脚本和执行结果', '隔离执行浏览器测试', '浏览器执行器', 'e2e_test', '重置环境并重新验收'),
  review: contract('候选版本与独立测试', '无阻塞的审查结论和报告', '只读审查', '独立审查席', 'coding', '撤销放行并返工'),
  release: contract('验收、审批及版本记录', '归档复验或仓库同版本放行', '封包或准备候选分支', '平台交付检查', 'release', '阻止下载或合并，保留上一版本'),
  checkpoint: contract('当前工作区', '可恢复的提交与标签', '创建检查点', 'Git', 'checkpoint', '恢复上一检查点'),
  human_gate: contract('上游结果', '人工决定及绑定版本', '仅人工可批准', '负责人', 'human_gate', '撤回审批并重新确认'),
});

export function makeEvidenceScope(scope, defaults) {
  if (!scope) return null;
  const { runId, mode, graph, requirements, excluded = [] } = scope;
  const nodes = graph?.nodes?.length ? graph.nodes : defaults;
  const expectedNodes = nodes.filter(n => n.enabled !== false && !excluded.includes(n.id)).map(n => n.id);
  return {
    expectedNodes, attemptFiles: new Map(),
    runId, mode, workflowHash: fingerprint(graph), requirementsHash: scope.requirementsHash ?? hash(requirements),
    config: new Map((graph?.nodes ?? []).map(n => [n.id, n])),
    excluded: new Set(excluded),
    approvals: new Map((scope.gateApprovals ?? []).filter(a => a?.action === 'approve' && a.runId === runId).map(a => [a.nodeId, a])),
  };
}

// Storage moves the log body to the content-addressed artifact and keeps
// only its reference. The artifact digest is always checked separately.
function storedSuite(suite) {
  if (!suite?.logArtifact || typeof suite.rawLog !== 'string') return suite;
  const { rawLog, ...facts } = suite;
  return { ...facts, rawLogRef: suite.logArtifact, rawLogBytes: Buffer.byteLength(rawLog, 'utf8') };
}

function traceFacts(trace) {
  const { nodeId, attempt, status, testSuite, testSuiteCurrent, testSuiteAttempt, testCommitSha, testCommand,
    reviewSeats, meetingAudit, releasedCommitSha } = trace;
  return { nodeId, attempt, status, testSuite: storedSuite(testSuite), testSuiteCurrent, testSuiteAttempt, testCommitSha, testCommand,
    reviewSeats, meetingAudit, releasedCommitSha };
}

function sign(trace, record) {
  const fields = { ...record };
  delete fields.digest;
  return { ...fields, digest: fingerprint([traceFacts(trace), fields]) };
}

export function receiptIntact(trace) {
  return Boolean(trace?.evidence?.digest && sign(trace, trace.evidence).digest === trace.evidence.digest);
}

function check(id, label, status, detail) {
  return { id, label, status, detail };
}
const required = (id, label, ok, detail) => check(id, label, ok ? 'passed' : 'missing', detail);
const countCheck = (id, label, count) => required(id, label, Number.isInteger(count) && count > 0, (count ?? 0) + ' 项');

function testChecks(suite) {
  const { passed = 0, failed = 0, skipped, notRun, cases = [] } = suite ?? {};
  const incomplete = skipped || notRun || cases.some(item => item.skipped || item.passed === false);
  return [
    countCheck('executed', '实际通过的检查', passed),
    check('result', '检查完整性', failed ? 'failed' : (incomplete || !passed ? 'missing' : 'passed'),
      '失败 ' + failed + '，未执行或跳过 ' + Number(notRun || skipped || 0)),
  ];
}

function meetingChecks({ trace }) {
  const audit = trace.meetingAudit;
  return [
    countCheck('sources', '原文依据', audit?.sourceSegments?.length),
    countCheck('items', '确认范围', audit?.prd?.inScope?.length),
    check('disputes', '争议处理', audit?.blockers?.length ? 'awaiting_human' : 'passed',
      audit?.blockers?.length ? '存在需负责人确认的条款' : '无待裁决的条款'),
  ];
}

function codingChecks({ proof, trace, repository, file }) {
  const checks = [countCheck('changes', '变更文件', proof.files)];
  if (repository) {
    if (proof.milestoneGateStatus) checks.push(required('milestones','里程碑验收',proof.milestoneGateStatus==='passed',proof.milestoneGateStatus));
    checks.push(required('diff', '仓库变更', proof.checked, '已核对非空差异和候选提交'));
  } else {
    checks.push(file('static-check-report-r' + trace.attempt + '.md'),
      required('static', '静态检查', proof.checked, proof.checked ? '检查完成' : '静态检查未完成'),
      ...testChecks(trace.testSuite));
    if (trace.testSuite?.scriptArtifact) checks.push(file(trace.testSuite.scriptArtifact, '单元测试脚本'));
  }
  return checks;
}

function recordedCases(suite) {
  const cases = suite?.cases ?? [];
  const browser = suite?.kind === 'e2e_browser_edge';
  const completed = cases.filter(c => c.passed && !c.skipped && (!browser || (c.pageChecked && c.assertions > 0)));
  const valid = completed.length > 0 && completed.length === cases.length && completed.length === suite.passed;
  return required('cases', browser ? '页面与断言实测' : '用例执行记录', valid,
    completed.length + ' / ' + cases.length + ' 条具备通过依据');
}

function verificationChecks({ trace, repository, file, proof }) {
  if (repository) {
    const logFile = trace.nodeId === 'e2e_test' ? 'brownfield-e2e-results.json' : 'brownfield-test.log';
    const checks = [file(logFile), required('command', '仓库测试命令', trace.testCommand, trace.testCommand || '缺少测试命令'),
      required('execution', '实测结果', proof.checked, proof.checked ? '当前提交执行成功' : '缺少成功执行记录')];
    if (proof.independent) checks.push(file('independent-behavior.json'));
    return checks;
  }
  return [file(trace.testSuite?.scriptArtifact, '验收脚本或契约'), file(trace.testSuite?.logArtifact, '实测日志'),
    recordedCases(trace.testSuite), ...testChecks(trace.testSuite)];
}

function reviewChecks({ trace, file }) {
  const seats = trace.reviewSeats;
  const accepted = seats?.complete !== false && seats?.verdict === 'pass' && seats?.routing === 'accepted'
    && seats?.openBlockingIssues === 0;
  return [file(seats?.reportArtifact, '独立审查报告'), required('decision', '审查裁决', accepted,
    accepted ? '审查通过且无阻塞项' : '缺少完整、无阻塞的放行结论')];
}

function releaseChecks({ repository, proof, file }) {
  const checks = [file('rtm-matrix.md')];
  if (!repository) checks.push(file('integration-test-report.md'),
    required('archive', '归档指纹', proof.archiveHash, proof.archiveHash?.slice(0, 12) || '缺失'));
  checks.push(required('verified', '交付复验', proof.checked, proof.checked ? '版本和检查结果一致' : '交付复验未通过'));
  return checks;
}

const checksByKind = {
  intake: ({ file, artifacts, scope }) => [file('requirements.md'),
    required('source', '原文一致', artifacts.get('requirements.md')?.sha256 === scope.requirementsHash, scope.requirementsHash.slice(0, 12))],
  meeting: input => [input.file('srs.json'), ...meetingChecks(input)],
  spec: ({ file, proof }) => [file('spec.md'), file('spec.json'), countCheck('clauses', '结构化需求', proof.count),
    required('coverage', '条款映射', proof.uncovered === 0,
      proof.uncovered == null ? '缺少覆盖检查' : proof.uncovered + ' 条未覆盖')],
  planning: ({ file, repository, proof }) => [file('architecture.md'), file(repository ? 'tasks.md' : 'tasks.json'),
    file('schedule-plan.md'), countCheck('tasks', '计划任务', proof.count)],
  design_review: ({ file, proof }) => [file('design-review-report.md'), file('test-plan.md'), file('risk-register.md'),
    countCheck('matrix', '测试矩阵', proof.count)],
  coding: codingChecks,
  api_test: verificationChecks,
  e2e_test: verificationChecks,
  review: reviewChecks,
  release: releaseChecks,
  checkpoint: ({ proof }) => [required('checkpoint', '检查点', proof.tag && proof.candidateCommit, proof.tag || '缺少标签')],
  human_gate: () => [],
};

function approvalCheck(approval) {
  return check('approval', '人工审批', approval ? 'passed' : 'awaiting_human', approval ? '已批准当前版本' : '等待人工决定');
}

function conclude(trace, record) {
  const { checks } = record;
  const issue = ['failed', 'missing', 'awaiting_human'].map(status => checks.find(c => c.status === status)).find(Boolean);
  const status = trace.status === 'awaiting_approval' ? 'awaiting_human' : issue?.status ?? 'passed';
  const reason = issue ? issue.label + ' · ' + issue.detail : '所需证据齐全';
  if (trace.status === 'passed' && (status === 'missing' || status === 'failed')) {
    trace.status = 'failed';
    trace.summary = '验收未通过，' + reason + '。';
  }
  return sign(trace, { ...record, status, reason: status === 'awaiting_human' ? '等待人工裁决' : reason });
}

export function assertCurrentNodeEvidence(ctx, nodeId) {
  // An explicitly failed review can already be returning the candidate for
  // repairs. Do not replace that path with an error about a later, unrun test.
  if (nodeId === 'acceptance' && ctx.lastAcceptance?.status === 'failed') return;
  const ids = nodeId === 'acceptance' ? ['api_test', 'e2e_test', 'review'] : [nodeId];
  const traces = ctx.tracer.snapshot();
  for (const id of ids) {
    const trace = traces[id];
    if (trace?.evidence?.status !== 'missing') continue;
    // Explicit diagnostic runs can omit a browser. Preserve their existing
    // quality report and human review; release still requires a real result.
    if (nodeId === 'acceptance' && id === 'e2e_test' && trace.status === 'skipped') continue;
    throw Object.assign(new Error(trace.title + '未通过验收，' + trace.evidence.reason + '。'),
      { code: 'missing_node_evidence', nodeId: id });
  }
}

function applyApproval(trace, record, approval) {
  const checks = record.checks.filter(c => c.id !== 'approval').map(c => c.id === 'disputes' && approval
    ? check(c.id, c.label, 'passed', '负责人已裁决') : c);
  checks.push(approvalCheck(approval));
  return conclude(trace, { ...record, checks, approvalHash: approval ? fingerprint(approval) : null,
    boundApproval: approval?.nodeId === trace.nodeId && approval?.action === 'approve' });
}

// The decision handler has already checked the challenge / revision. Re-seal
// only that receipt; approval never converts missing execution evidence to a pass.
export function approveNodeEvidence(trace, approval) {
  if (trace.evidence && !receiptIntact(trace)) throw new Error('审批对应的节点证据已变化，请重新执行。');
  trace.status = 'passed';
  if (trace.evidence) trace.evidence = applyApproval(trace, trace.evidence, approval);
}

function fileCheck({ trace, artifacts, record, currentFiles }, name, label = name) {
  if (currentFiles && !currentFiles.has(name)) return required('file:' + (name || label), label, false, '本轮未产生该文件');
  const artifact = artifacts.get(name);
  const ref = trace.artifacts?.find(item => item.name === name);
  const valid = artifact && ref && ref.sha256 === artifact.sha256 && artifact.nodeId === trace.nodeId
    && artifact.bytes > 0 && (typeof artifact.content !== 'string' || artifact.content.trim());
  if (valid) record.references.push({ name, sha256: ref.sha256 });
  return required('file:' + (name || label), label, valid, valid ? ref.sha256.slice(0, 12) : '缺少当前版本的产物');
}

function candidateEvidence({ trace, proof, repository, record }) {
  const commit = proof.candidateCommit || trace.testCommitSha || trace.releasedCommitSha || trace.inputContext?.candidateCommit;
  const source = proof.sourceHash || trace.inputContext?.sourceHash;
  record.candidateCommit = commit || null;
  if (!repository) record.sourceHash = source || null;
  if (proof.archiveHash) record.archiveHash = proof.archiveHash;
  return required('candidate', '候选版本', commit && (repository || source), commit?.slice(0, 12) || '缺少版本');
}

function assess(input, cfg) {
  const { trace, record } = input;
  const kind = record.kind;
  const build = checksByKind[kind];
  if (!Object.hasOwn(checksByKind, kind)) return [required('unknown', '节点契约', false, '没有已登记的验收规则')];
  const checks = build(input);
  if (['coding', 'api_test', 'e2e_test', 'review', 'release'].includes(kind)) checks.unshift(candidateEvidence(input));
  if (cfg?.requireHumanApproval || kind === 'human_gate' || trace.status === 'awaiting_approval') checks.push(approvalCheck(null));
  return checks;
}

function relatedClauses(trace, proof) {
  const ids = new Set(proof.clauseIds ?? []);
  for (const item of trace.meetingAudit?.prd?.inScope ?? []) {
    if (item.id) ids.add(item.id);
    for (const src of item.sourceIds ?? []) ids.add(src);
  }
  for (const item of trace.testSuite?.cases ?? []) {
    for (const [, id] of String(item.name).matchAll(/\[((?:REQ|TM|NFR|AC)-[\w-]+)\]/gu)) ids.add(id);
  }
  return [...ids].filter(id => typeof id === 'string' && /^[\w.-]{1,64}$/u.test(id));
}

function bindCriteria(record, trace, proof, artifacts) {
  record.clauseIds = relatedClauses(trace, proof);
  if (['coding', 'api_test', 'e2e_test', 'review', 'release'].includes(record.kind)) {
    record.inputs = ['srs.json', 'spec.json', 'test-plan.md'].map(name => artifacts.get(name))
      .filter(Boolean).map(({ name, sha256 }) => ({ name, sha256 }));
  }
  if (record.kind === 'release' && proof.attempt) record.attemptHash = fingerprint(proof.attempt);
}

function unsuccessfulRecord(scope, trace, cfg, record, proof) {
  const { nodeId, status } = trace;
  const nativeSkip=scope.mode==='brownfield' && nodeId==='e2e_test' && proof.nativeProject===true;
  if (status === 'skipped' && (nativeSkip || cfg?.enabled === false || scope.excluded.has(nodeId))) {
    const reason = '未覆盖' + (trace.title || nodeId) + '。' + (trace.summary || '本次未启用');
    return sign(trace, { ...record, status: 'not_applicable', reason, checks: [check('scope', '适用范围', 'not_applicable', reason)] });
  }
  const reason = trace.summary || '节点未完成';
  const result = status === 'skipped' ? 'missing' : 'failed';
  return sign(trace, { ...record, status: result, reason, checks: [check('execution', '节点执行', result, reason)] });
}

export function recordNodeEvidence(scope, trace, artifacts, proof = {}) {
  if (!scope || ['pending', 'running'].includes(trace.status)) return undefined;
  const { nodeId, status, attempt } = trace;
  const cfg = scope.config.get(nodeId);
  const kind = Object.hasOwn(NODE_CONTRACTS, nodeId) ? nodeId : cfg?.kind;
  const record = { version: NODE_EVIDENCE_VERSION, runId: scope.runId, nodeId, kind, attempt, mode: scope.mode,
    verifier: NODE_CONTRACTS[kind]?.verifier,
    requirementsHash: scope.requirementsHash, workflowHash: scope.workflowHash, references: [], checks: [] };
  if (nodeId === 'intake') record.expectedNodes = scope.expectedNodes;
  if (!['passed', 'awaiting_approval'].includes(status)) return unsuccessfulRecord(scope, trace, cfg, record, proof);
  if (status === 'awaiting_approval' && trace.evidence?.attempt === attempt) return applyApproval(trace, trace.evidence, null);
  const currentFiles = scope.attemptFiles.get(nodeId);
  const input = { scope, trace, proof, record, artifacts, repository: scope.mode === 'brownfield',
    file: (name, label) => fileCheck({ trace, artifacts, record, currentFiles }, name, label) };
  bindCriteria(record, trace, proof, artifacts);
  record.checks = assess(input, cfg);
  const approval = scope.approvals.get(nodeId) ?? proof.approval;
  return approval ? applyApproval(trace, record, approval) : conclude(trace, record);
}

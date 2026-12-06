import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './documents.mjs';
import { CLARIFICATION_LIMIT, hasCommittedScopeEvidence, hasUserClarification, usesExplicitScope } from './requirement-scope.mjs';
import { contentRevision } from './planning-review.mjs';
import { engineeringRepositoryEvidence } from './engineering-browser-readiness.mjs';

const need = (condition, message, status = 409) => { if (!condition) throw new HttpError(status, message); };
const now = () => new Date().toISOString();
export const MEETING_NODES = [
  { id: 'baseline', title: '确认需求基线', owner: 'product' },
  { id: 'proposals', title: '形成专业提案', owner: 'facilitator' },
  { id: 'decisions', title: '讨论并决策', owner: 'facilitator' },
  { id: 'specification', title: '汇编设计规格', owner: 'author' },
  { id: 'checklist', title: '确定阶段 Review 要求', owner: 'acceptance' },
  { id: 'confirmation', title: '提交用户确认', owner: 'author' },
];
export const MEETING_ROLES = { facilitator: '会议主持', product: '产品需求', author: '规格主笔', acceptance: '验收设计', independent: '独立 Review',
  interaction: '交互席', data: '数据席', access: '权限席', interface: '接口席', reliability: '可靠性席' };
const DELIVERED_ARCHIVE_RUN_EVIDENCE = '在干净目录解包实际候选源码 ZIP，按其中 README 执行启动并记录命令和结果。在该 ZIP 启动的网页上逐项操作已承诺功能，记录检查范围、实际结果和结论。冷启动记录和网页功能检查记录均绑定该 ZIP 的 SHA-256。';
const REVIEWED_ARCHITECTURE = '同版已审阅架构及规格到模块、接口的映射，标明实际适用的接口和存储层边界';
const APPROVED_CHECKS = '同版已审阅任务计划及其批准的验收定义，按任务编号和检查编号映射断言及承接阶段';
const DELEGATED_CHECKS = '开发阶段转交的检查清单，逐项列出任务编号、检查编号、预期结果和集成或交付承接阶段';
const INTEGRATION_RESULTS = '集成交接索引关联已验收集成提交、批准的验收定义、每项检查的实际结果或交付承接责任，以及已审阅架构和模块、接口映射的固定版本和可定位记录。';
const DELIVERY_EVIDENCE_BINDING = Object.freeze({ package: 'archive_sha256', reusedEvidence: 'accepted_integration_commit', index: 'delivery_evidence_index' });
const INTEGRATION_EXECUTION_EVIDENCE = '记录启动命令及启动结果、适用测试的执行入口或命令与范围、退出码或等效运行状态及逐项测试结果。单独记录运行中网页的逐项检查结果。按已批准验收的检查编号和集成提交索引这两类结果，并区分交付阶段按 ZIP 的 SHA-256 记录的复验。';
const DELIVERY_CHECK_INDEX = '覆盖索引按检查编号列出预期结果、证据位置、版本归属、实际结果及通过结论。实际包内容和运行证据绑定该 ZIP 的 SHA-256，同一提交产生的每个不同 ZIP 分别提供包内证据。可复用的源码审查及验收记录定位到该包对应的已验收集成提交和具体记录。';
const DELIVERY_CONTENT_EVIDENCE = '依据已批准的规格核对实际 ZIP 的目录和文件路径、模块职责及调用关系的源码位置、测试入口及关键断言、README 与实际工程的比对、必要依赖配置及需求至设计、源码与验收结果的索引。各项材料范围以已确认要求为准。';
const DELIVERY_STAGE_CONTRACTS = [
  {
    id: 'architecture', title: '架构设计', owner: 'architect',
    condition: '每条关键需求定位承载模块、接口责任和失败行为',
    evidence: '同版本架构、模块/需求映射和独立Review',
    inputs: ['已联合确认的设计规格和 Review 清单'],
    deliverables: ['同版架构文档', REVIEWED_ARCHITECTURE, '独立 Review 记录，注明审阅的架构版本和结论'],
    reviewers: ['product', 'independent'], focus: '核对承载模块、接口责任与失败处理。',
    evidenceBinding: 'specification_revision',
  },
  {
    id: 'tasks', title: '任务拆解', owner: 'pm',
    condition: '每条规格有任务承接，任务具备输入、产物、依赖和验收。每条直接依赖指向同版计划中已存在的有效任务，整张任务图无环且可拓扑排序。处理写入重叠而新增或调整串行依赖后，重新核对依赖完整性和拓扑排序。',
    evidence: '任务图、需求覆盖及写入冲突检查',
    inputs: [`${REVIEWED_ARCHITECTURE}。核对同版架构与需求 Review 定义属于当前规格`],
    deliverables: [
      '每项任务的输入（inputs），逐项列出所承接的需求编号、所需前置产物和上下文',
      '每项任务的输出（outputs），列出可核对的交接产物',
      '每项任务的直接依赖（dependsOn），列出必须先完成的任务',
      '每项任务的验收条件（acceptance），列出可复核的预期结果',
      '每项任务的精确写入范围（writePaths）。逐一核对可并行任务的范围，在任务图中记录每处重叠写入的串行依赖或消除重叠后的归属。',
    ],
    reviewers: ['architect', 'independent'], focus: '核对任务边界、承接条款、版本、依赖与写入冲突。',
    evidenceBinding: 'reviewed_architecture_revision',
  },
  {
    id: 'acceptance', title: '验收设计', owner: 'tester',
    condition: '测试定义须通过现有验收清单批准门禁，且有可观察、可执行的断言，覆盖适用的正常、异常、权限及边界',
    evidence: '已批准的测试定义、可观察断言和规则覆盖',
    inputs: ['已审阅的任务计划', '逐需求 Review 定义'],
    deliverables: ['逐要求可执行断言和必要测试数据', APPROVED_CHECKS,
      '涉及实际字段、状态或界面反馈时，在同版验收设计确认适用格式。尚未定义的格式条目保留待确认状态，只将已定义的检查关联到后续执行。'],
    reviewers: ['product', 'independent'], focus: '核对正常、失败、权限和边界输入是否对应可观察结果。',
    evidenceBinding: 'approved_plan_revision',
  },
  {
    id: 'development', title: '单任务开发', owner: 'developer',
    condition: '同一候选提交自测、独立测试和代码Review通过，阻塞关闭',
    evidence: '命令、退出码、结果、候选提交及独立Review',
    inputs: ['同版已审阅的任务条目及其写入范围、需求和验收条件',
      `${APPROVED_CHECKS}。标明本候选必须执行的断言及转交的检查`, '已放行的直接前置任务产物'],
    deliverables: ['每项改动的固定候选、自测和独立验证记录', DELEGATED_CHECKS],
    reviewers: ['tester', 'independent'],
    focus: '按逐需求 Review 定义核对适用的行为和格式断言，为各项结果保留同一候选提交、命令及退出码的可核对证据。',
    evidenceBinding: 'candidate_commit',
  },
  {
    id: 'integration', title: '集成验证', owner: 'integrator',
    condition: '同一集成提交通过跨模块端到端、数据一致性及关键回归。逐项核对本版各需求适用的可观察断言，复验证据绑定同一集成提交',
    evidence: `同一集成提交的浏览器端到端结果、状态及数据一致性检查。按已审阅架构核对适用的接口和存储层（包括数据库或浏览器存储）证据，记录不适用项及其架构依据。${INTEGRATION_EXECUTION_EVIDENCE}`,
    inputs: [REVIEWED_ARCHITECTURE, APPROVED_CHECKS, DELEGATED_CHECKS, '已放行的直接前置任务产物和跨模块端到端用例'],
    deliverables: ['固定集成版本和跨模块回归结果', INTEGRATION_RESULTS],
    reviewers: ['tester', 'independent'], focus: '依据已审阅架构识别适用接口和存储层，并将开发转交集成的检查逐项对应到同一集成提交的验证计划及结果。记录仍由交付核对的检查。',
    evidenceBinding: 'integration_commit',
  },
  {
    id: 'delivery', title: '交付', owner: 'delivery',
    condition: '规格、代码、测试、Review及交付包同版可核对。实际候选源码 ZIP 的启动和网页检查通过，证据均绑定该包 SHA-256',
    evidence: `交付证据索引关联交付包 SHA-256 和已验收集成提交。${DELIVERED_ARCHIVE_RUN_EVIDENCE}实际测试执行记录可来自该包，或经证据索引追溯至该包对应的已验收集成提交。${DELIVERY_CONTENT_EVIDENCE}${DELIVERY_CHECK_INDEX}`,
    inputs: [REVIEWED_ARCHITECTURE, APPROVED_CHECKS, INTEGRATION_RESULTS],
    deliverables: ['可运行交付包和版本证据索引', '按需求及 Review 定义关联同版验收证据。覆盖索引逐项关联转交交付的检查编号、实际 ZIP 的 SHA-256、已验收集成提交及检查结果'],
    reviewers: ['tester', 'independent'], focus: `逐项核对已承诺功能的运行结果，并按包哈希核对实际解包启动、网页检查和已验收集成提交的对应关系。${DELIVERY_CONTENT_EVIDENCE}${DELIVERY_CHECK_INDEX}`,
    evidenceBinding: DELIVERY_EVIDENCE_BINDING,
  },
];
export const DELIVERY_STAGES = DELIVERY_STAGE_CONTRACTS.map(({ id, title, owner, condition, evidence }) => ({ id, title, owner, condition, evidence }));
const specialists = run => [...run.spec.requirements.map(r => `business:${r.id}`), 'interaction', 'data', 'access', 'interface', 'reliability'];
const PROPOSAL_REVIEWERS = { interaction: 'access', data: 'interface', access: 'interaction', interface: 'reliability', reliability: 'data' };
const REVIEW_PROTOCOL = 3;
export const CONSOLIDATED_REVIEW_PROTOCOL = 4;
const COMPLETE_OBSERVABLE_EVIDENCE = 1;
const hasProposalReview = round => [2, REVIEW_PROTOCOL].includes(round.reviewProtocol);
export const isConsolidatedReview = round => round?.reviewProtocol === CONSOLIDATED_REVIEW_PROTOCOL;
const hasIssueRouting = round => [REVIEW_PROTOCOL, CONSOLIDATED_REVIEW_PROTOCOL].includes(round?.reviewProtocol);
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const CHECKLIST_AMENDMENT_FIELDS = new Set(['inputs', 'deliverables', 'condition', 'selfTest', 'requiredEvidence', 'independentReview', 'rules']);
export const CHECKLIST_REPAIR_PROTOCOL = 2;
const checkedText = value => typeof value === 'string' && value.trim().length > 0;
const checkedTexts = value => Array.isArray(value) && value.length > 0 && value.every(checkedText);
const proposalReviewers = seat => [PROPOSAL_REVIEWERS[seat] ?? 'acceptance', 'independent'];
const selfTestKind = round => round.kind === 'model_review' ? 'platform_structural' : 'offline_fixture';
const explicitMeetingScope = (run, round) => round.kind === 'model_review' && usesExplicitScope(run);
export const currentMeeting = run => run.specReview?.rounds?.find(round => round.id === run.specReview.currentRoundId) ?? null;
export function requiresPackagedBrowserEvidence(run) {
  const round = currentMeeting(run), approval = run.approvals?.spec;
  return Boolean(round?.confirmation && round.binding.specRevision === run.specRevision && approval?.revision === run.specRevision
    && approval?.meetingRevision === round.bundleRevision
    && round.checklist?.find(stage => stage.id === 'delivery')?.requiredEvidence?.includes?.(DELIVERED_ARCHIVE_RUN_EVIDENCE));
}
const pendingNode = round => round.nodes.find(node => node.status !== 'passed');

// Locate only checks already present in this stage's frozen definition. A legacy
// reviewer can name a check in prose, but a bare B-number needs a visible owner.
export function checklistFindingTargets(finding, checklist) {
  if (finding?.definitionField !== 'rules') return [];
  const rules = checklist?.find(stage => stage.id === finding.stageId)?.rules ?? [];
  const targets = new Map(rules.flatMap(rule => (rule.checkDefinitionIds ?? []).map(checkDefinitionId =>
    [checkDefinitionId, { requirementId: rule.requirementId, checkDefinitionId }])));
  const supplied = finding.requirementIds ?? (finding.requirementId ? [finding.requirementId] : []);
  const allowed = supplied.length ? new Set(supplied) : null;
  const located = new Set();
  const location = String(finding.location ?? '');
  const requirements = new Set(rules.map(rule => rule.requirementId));
  const scan = (value, scope, fallback) => {
    const ids = new Set();
    let owner = fallback?.size === 1 ? [...fallback][0] : undefined;
    for (const match of String(value ?? '').matchAll(/(?<![A-Za-z0-9-])(?:[A-Za-z][A-Za-z0-9_-]*|[BEFP]\d+)(?![A-Za-z0-9-])/gu)) {
      const token = match[0];
      const target = targets.get(token);
      if (target) {
        owner = target.requirementId;
        if (!scope || scope.has(owner)) ids.add(token);
      } else if (requirements.has(token)) owner = token;
      else if (owner && /^[BEFP]\d+$/u.test(token) && (!scope || scope.has(owner)) && targets.has(`${owner}-${token}`)) ids.add(`${owner}-${token}`);
    }
    return ids;
  };
  for (const token of location.match(/[A-Za-z][A-Za-z0-9_-]*/gu) ?? []) {
    if (requirements.has(token)) located.add(token);
    else if (targets.has(token)) located.add(targets.get(token).requirementId);
  }
  const scope = new Set([...(allowed ?? (located.size ? located : requirements))].filter(id => requirements.has(id)));
  const explicit = finding.checkDefinitionIds ?? (finding.checkDefinitionId ? [finding.checkDefinitionId] : undefined);
  if (explicit) return Array.isArray(explicit) && explicit.length && new Set(explicit).size === explicit.length
    && explicit.every(id => targets.has(id) && scope.has(targets.get(id).requirementId)) ? explicit.map(id => targets.get(id)) : [];
  const atLocation = scan(location, scope, located);
  // A reviewer may mention another check for context in the remedy. A named
  // location controls single-check findings; a range can be expanded by the remedy.
  if (atLocation.size === 1 && !/(?:至|到|–|—)/u.test(location)) return [...atLocation].map(id => targets.get(id));
  const body = scan(finding.condition, scope, located.size ? located : allowed);
  const ids = new Set([...atLocation, ...body]);
  for (const value of [location, String(finding.condition ?? '')]) {
    for (const [, firstId, lastId] of value.matchAll(/([A-Za-z][A-Za-z0-9_-]*-[A-Z]\d+)\s*(?:至|到|–|—)\s*([A-Za-z][A-Za-z0-9_-]*-[A-Z]\d+|[A-Z]\d+)/gu)) {
      const first = targets.get(firstId);
      const last = first && targets.get(lastId.includes('-') ? lastId : `${first.requirementId}-${lastId}`);
      if (!first || !last || first.requirementId !== last.requirementId || !scope.has(first.requirementId)) continue;
      const family = /[A-Z](?=\d+$)/u.exec(firstId)?.[0];
      if (family !== /[A-Z](?=\d+$)/u.exec(last.checkDefinitionId)?.[0]) continue;
      const start = Number(/\d+$/u.exec(firstId)[0]), end = Number(/\d+$/u.exec(last.checkDefinitionId)[0]);
      for (const [id, target] of targets) {
        const position = /([A-Z])(\d+)$/u.exec(id);
        if (target.requirementId === first.requirementId && position?.[1] === family && Number(position[2]) >= start && Number(position[2]) <= end) ids.add(id);
      }
    }
  }
  if (ids.size) return [...ids].map(id => targets.get(id));
  if ((allowed?.size === 1 || located.size === 1) && scope.size === 1) return [...targets.values()].filter(target => scope.has(target.requirementId));
  return [];
}
export function canRecheckStageChecklist(run) {
  return stageChecklistRecheck(run) !== null;
}
function stageChecklistRecheck(run) {
  const round = currentMeeting(run);
  if (run.status !== 'awaiting_spec' || round?.kind !== 'model_review' || round.status !== 'blocked' || round.confirmation
    || !sameBinding(round.binding, binding(run))) return null;
  const node = pendingNode(round);
  if (node?.id !== 'checklist' || node.status !== 'rejected' || node.attempts.length >= 20 || !node.blocking.length) return null;
  const legacy = node.blocking.some(finding => !finding.stageId || !finding.definitionField);
  const legacyObligation = legacy && round.obligations.some(item => item.nodeId === node.id && (!item.stageId || !item.definitionField));
  const usedLegacyRecheck = attempt => attempt.definitionRecheck === true
    && (attempt.legacyDefinitionRecheck ?? (!attempt.definitionChanges?.length || legacyObligation));
  if (legacy && node.attempts.some(usedLegacyRecheck)) return null;
  const definitionChanges = checklistDefinitionChanges(run, round, node);
  return definitionChanges === null ? null : { definitionChanges, legacy };
}

function checklistRepairTarget(run) {
  const round = currentMeeting(run), node = round && pendingNode(round);
  if (run.status !== 'awaiting_spec' || round?.kind !== 'model_review' || round.status !== 'blocked' || round.confirmation
    || !sameBinding(round.binding, binding(run)) || contentRevision(run.spec) !== run.specRevision
    || contentRevision(run.sourceSnapshot) !== run.sourceRevision || node?.id !== 'checklist' || node.status !== 'rejected'
    || node.attempts.length >= 20 || !node.blocking.length || !checklistPriorArtifact(round, node) || canRecheckStageChecklist(run)) return null;
  const findings = node.blocking.map(finding => nodeObligation(round, node, finding));
  if (!findings.every(item => CHECKLIST_AMENDMENT_FIELDS.has(item.definitionField) && checkedText(item.condition)
    && round.checklist.some(stage => stage.id === item.stageId && Object.hasOwn(stage, item.definitionField)))) return null;
  const distinct = [...new Map(findings.map(finding => [finding.id, finding])).values()];
  // The reviewer can vary its location or seat without changing the condition
  // it already asked this round to address.
  if (distinct.some(finding => !checklistFindingTargets(finding, node.artifact.checklist).length
    && round.checklistAmendments?.some(amendment => amendment.findingId === finding.id
      || amendment.conditionKey === checklistConditionKey(finding)))) return null;
  return { round, node, findings: distinct, artifactRevision: node.selfTest.artifactRevision };
}

const checklistConditionKey = ({ stageId, definitionField, condition, checkDefinitionIds }) => contentRevision([stageId, definitionField,
  condition.trim().replace(/\s+/gu, ' '), ...(Array.isArray(checkDefinitionIds) && checkDefinitionIds.length ? [[...checkDefinitionIds].sort()] : [])]);
const sortedFindingIds = findings => findings.map(finding => finding.id).sort();
const sameFindingIds = (ids, findings) => Array.isArray(ids) && contentRevision([...ids].sort()) === contentRevision(sortedFindingIds(findings));

export function getStageChecklistRepair(run) {
  const target = checklistRepairTarget(run);
  if (!target) return null;
  const { round, node, findings, artifactRevision } = target;
  const attempts = (round.checklistRepairAttempts ?? []).filter(attempt => sameFindingIds(attempt.findingIds, findings));
  const prior = attempts.at(-1);
  const protocolUpgrade = prior?.status === 'no_change' && prior.repairProtocol === undefined
    && prior.artifactRevision === artifactRevision && findings.some(finding => checklistFindingTargets(finding, node.artifact.checklist).length > 0);
  const retry = prior?.status === 'failed' && prior.retryable === true && checkedText(prior.feedback)
    && attempts.filter(attempt => attempt.repairProtocol === prior.repairProtocol).length === 1;
  if (prior && !retry && !protocolUpgrade) return null;
  return { findings: structuredClone(findings), artifactRevision, checklist: structuredClone(node.artifact.checklist),
    repairProtocol: CHECKLIST_REPAIR_PROTOCOL, ...(protocolUpgrade ? { protocolUpgrade: true } : {}),
    minimumCalls: 1 + reviewers(node, run).length + reviewers({ id: 'confirmation' }, run).length,
    ...(retry ? { retryFeedback: prior.feedback } : {}) };
}

export function applyStageChecklistAmendments(run, result) {
  const target = checklistRepairTarget(run);
  const modern = Object.hasOwn(result ?? {}, 'unresolvedFindings');
  if (!target || !result || Object.keys(result).length !== (modern ? 2 : 1) || !Array.isArray(result.amendments)
    || !result.amendments.length || modern && !Array.isArray(result.unresolvedFindings)) return false;
  const { round, node, findings, artifactRevision } = target;
  const running = round.checklistRepairAttempts?.at(-1);
  if (running?.status !== 'running' || running.roundId !== round.id || running.revision !== run.specRevision
    || running.artifactRevision !== artifactRevision || !sameFindingIds(running.findingIds, findings)
    || (!modern && result.amendments.length !== findings.length)) return false;
  const required = new Map(findings.map(finding => [finding.id, finding]));
  const requirements = new Map(run.spec.requirements.map(requirement => [requirement.id, requirement]));
  const sources = sourceTexts(run), amendments = [], handled = new Map(), replacements = new Set(), seededRules = new Set(), unresolved = new Set();
  const targets = new Map(findings.map(finding => [finding.id, checklistFindingTargets(finding, node.artifact.checklist)]));
  const plainText = (value, limit) => checkedText(value) && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value);
  const safeText = value => plainText(value, 1200)
    && !/(?:跳过|绕过|伪造|直接标记|免除).{0,16}(?:测试|评审|审查|Review|验收|通过|签名|证据)/iu.test(value);
  const anchored = (quote, ids) => checkedText(quote) && quote.length <= 2400 && sources.some(source => source.includes(quote))
    && ids.every(id => {
      const requirementQuote = requirements.get(id)?.sourceQuote;
      return checkedText(requirementQuote) && (requirementQuote.includes(quote) || quote.includes(requirementQuote));
    });
  for (const item of result.unresolvedFindings ?? []) {
    if (!item || Object.keys(item).length !== 2 || !required.has(item.findingId) || unresolved.has(item.findingId) || !plainText(item.reason, 800)) return false;
    unresolved.add(item.findingId);
  }
  for (const item of result.amendments) {
    if (modern && item && Object.hasOwn(item, 'replacement')) {
      const { findingIds, requirementId, checkDefinitionId, sourceQuote, replacement } = item;
      if (Object.keys(item).length !== 5 || !checkedTexts(findingIds) || new Set(findingIds).size !== findingIds.length
        || !checkedText(checkDefinitionId) || !anchored(sourceQuote, [requirementId]) || !safeText(replacement)
        || !findingIds.every(id => !handled.get(id)?.has('addition')
          && targets.get(id)?.some(target => target.requirementId === requirementId && target.checkDefinitionId === checkDefinitionId))) return false;
      const reasons = findingIds.map(id => required.get(id));
      const { stageId } = reasons[0];
      if (!reasons.every(finding => finding.stageId === stageId && finding.definitionField === 'rules')) return false;
      const key = `${stageId}:${checkDefinitionId}`;
      if (replacements.has(key)) return false;
      const rule = node.artifact.checklist.find(stage => stage.id === stageId).rules.find(rule => rule.requirementId === requirementId);
      const ruleKey = `${stageId}:${requirementId}`;
      const criteria = ruleCriteria(rule, round.featureReviews?.find(feature => feature.requirementId === requirementId), stageId !== 'delivery');
      const previousCriterion = criteria.get(checkDefinitionId);
      if (Array.isArray(rule.checkCriteria) && replacement.trim() === previousCriterion?.trim()) return false;
      const initialCriteria = !Array.isArray(rule.checkCriteria) && !seededRules.has(ruleKey) ? [...criteria] : undefined;
      amendments.push({ findingIds, stageId, definitionField: 'rules', requirementId, checkDefinitionId, sourceQuote,
        replacement: replacement.trim(), previousReviewFocus: rule.reviewFocus, previousCriterion, artifactRevision,
        repairProtocol: CHECKLIST_REPAIR_PROTOCOL, conditionKeys: reasons.map(checklistConditionKey), ...(initialCriteria ? { initialCriteria } : {}) });
      seededRules.add(ruleKey);
      replacements.add(key);
      for (const id of findingIds) {
        if (!handled.has(id)) handled.set(id, new Set());
        handled.get(id).add(checkDefinitionId);
      }
      continue;
    }
    if (!item || Object.keys(item).length !== 4) return false;
    const { findingId, requirementIds, sourceQuote, addition } = item;
    const finding = required.get(findingId);
    const findingScope = finding?.requirementIds ?? (finding?.requirementId ? [finding.requirementId] : []);
    if (!finding || handled.has(findingId) || !checkedTexts(requirementIds) || new Set(requirementIds).size !== requirementIds.length
      || (findingScope.length && requirementIds.some(id => !findingScope.includes(id)))
      || !anchored(sourceQuote, requirementIds) || !safeText(addition)) return false;
    const { stageId, definitionField } = finding;
    if (modern && definitionField === 'rules') return false;
    const prior = node.artifact.checklist.find(stage => stage.id === stageId)[definitionField];
    if (definitionField === 'rules' && !requirementIds.every(id => prior.some(rule => rule.requirementId === id))) return false;
    const surfaces = definitionField === 'rules' ? prior.filter(rule => requirementIds.includes(rule.requirementId)).map(rule => rule.reviewFocus)
      : Array.isArray(prior) ? prior : [prior];
    const text = addition.trim();
    if (surfaces.some(value => value.includes(text))) return false;
    amendments.push({ findingId, stageId, definitionField, requirementIds, sourceQuote, addition: text, artifactRevision,
      conditionKey: checklistConditionKey(finding), ...(modern ? { repairProtocol: CHECKLIST_REPAIR_PROTOCOL } : {}) });
    handled.set(findingId, new Set(['addition']));
  }
  if (findings.some(finding => !unresolved.has(finding.id) && (!handled.has(finding.id)
    || !handled.get(finding.id).has('addition') && targets.get(finding.id).some(({ checkDefinitionId }) => !handled.get(finding.id).has(checkDefinitionId))))) return false;
  const combined = [...(round.checklistAmendments ?? []), ...amendments];
  const candidateRound = { ...round, checklistAmendments: combined };
  if (!checklistDefinitionChanges(run, candidateRound, node)?.length) return false;
  round.checklistAmendments = combined;
  return true;
}

export function hasUncertainMeetingRequests(run) {
  return (run.specReview?.rounds ?? []).some(round => round.modelRequests?.attempts.some(attempt =>
    attempt.used == null || attempt.requests.some(request => request.dispatched !== false && request.usage == null)));
}
function nodeObligation(round, node, finding) {
  const scope = finding.proposalSeat ? [finding.proposalSeat] : [];
  const definition = finding.stageId ? [finding.stageId, finding.definitionField] : [];
  const checks = Array.isArray(finding.checkDefinitionIds) && finding.checkDefinitionIds.length ? [[...finding.checkDefinitionIds].sort()] : [];
  const id = finding.id ?? contentRevision([node.id, ...scope, finding.role, finding.location, finding.condition, ...definition, ...checks]);
  return { ...finding, id, nodeId: node.id, fromSpecRevision: finding.fromSpecRevision ?? round.binding.specRevision };
}
const binding = run => ({ projectId: run.projectId, runId: run.id, sourceRevision: run.sourceRevision,
  sourceGeneration: run.sourceGeneration ?? 0, specRevision: run.specRevision, answersRevision: contentRevision(run.clarificationHistory ?? []) });
const sameBinding = (a, b) => !!a && !!b && contentRevision(a) === contentRevision(b);
function assertCurrent(run, round) {
  need(round && sameBinding(round.binding, binding(run)) && contentRevision(run.spec) === run.specRevision
    && contentRevision(run.sourceSnapshot) === run.sourceRevision, '规格或需求版本已变化，旧评审只保留历史，请为当前规格新建评审。');
}
export function meetingCoverage(run) {
  return run.spec.requirements.map(requirement => ({ requirementId: requirement.id, clause: `${requirement.id} ${requirement.title}`,
    owner: `business:${requirement.id}`, reviewer: 'independent',
    specialists: [`business:${requirement.id}`, 'interaction', 'data', 'access', 'interface', 'reliability'],
    observable: [...requirement.acceptance], verificationNodes: DELIVERY_STAGES.map(stage => stage.id) }));
}
function checkCoverage(run, coverage) {
  return run.spec.requirements.length > 0 && coverage.length === run.spec.requirements.length
    && run.spec.requirements.every(requirement => coverage.some(row => row.requirementId === requirement.id && row.owner !== row.reviewer
      && row.owner && row.reviewer === 'independent' && row.observable?.length && row.observable.every(text => typeof text === 'string' && text.trim())
      && specialists(run).filter(seat => !seat.startsWith('business:') || seat === `business:${requirement.id}`).every(seat => row.specialists.includes(seat))
      && DELIVERY_STAGES.every(stage => row.verificationNodes.includes(stage.id))));
}
const hasFormatDefinition = requirement => !Object.hasOwn(requirement, 'formatAcceptance')
  || checkedTexts(requirement.formatAcceptance) && requirement.formatAcceptance.length <= 20
  && requirement.formatAcceptance.every(value => value.length <= 1200);
export function startSpecificationMeeting(run, { revision, scenario = 'reservation' } = {}) {
  need(run.workflowVersion === 2 && run.status === 'awaiting_spec' && run.spec?.requirements?.length, '请在完整规格的人工确认停点启用评审。');
  need(revision === run.specRevision, '规格版本已变化，请刷新后启用评审。');
  need(['reservation', 'reject_review', 'late_review', 'model_review'].includes(scenario), '未知评审模式。', 400);
  const previous = currentMeeting(run);
  if (previous && sameBinding(previous.binding, binding(run))) throw new HttpError(409, '本版已有评审，请继续当前节点；Review退回须实际修订规格，不能原样重开。');
  need(scenario === 'model_review' || !run.specReview?.rounds?.some(round => round.kind === 'model_review'),
    '当前规划已进入模型评审，修订及裁决后须继续模型评审。');
  run.specReview ??= { required: true, currentRoundId: null, rounds: [] };
  need(run.specReview.rounds.length < 20, '最多保留20轮评审，请新建规划运行。');
  if (previous) previous.status = 'superseded';
  const kind = scenario === 'model_review' ? 'model_review' : 'offline_fixture';
  const carriedIssues = carryBlockingIssues(run);
  const reviewProtocol = kind === 'model_review' ? CONSOLIDATED_REVIEW_PROTOCOL : REVIEW_PROTOCOL;
  const round = { id: randomUUID(), number: run.specReview.rounds.length + 1, binding: binding(run), kind, scenario, reviewProtocol,
    ...(kind === 'model_review' && usesExplicitScope(run) ? { proposalMode: 'spec_references', proposalEvidenceVersion: COMPLETE_OBSERVABLE_EVIDENCE } : {}),
    notice: kind === 'model_review' ? run.automaticDelivery
      ? '规格阶段执行一次合并模型评审，不评审阶段清单定义，通过后自动确认进入工程规划。'
      : '模型对当前版本规格执行一次合并审阅，不评审阶段清单定义。用户确认后进入工程规划。'
      : '离线角色模型夹具，仅验证规格评审流程；不代表真实模型审阅、测试执行或软件验收。',
    createdAt: now(), status: 'in_progress', seats: { ...MEETING_ROLES, ...Object.fromEntries(run.spec.requirements.map(r => [`business:${r.id}`, `业务域 ${r.title}`])) },
    coverage: meetingCoverage(run), proposals: [], issues: [], carriedIssues, decisions: structuredClone(run.spec.meetingDecisions ?? []),
    nodes: MEETING_NODES.map(node => ({ ...node, status: 'pending', artifact: null, selfTest: null, reviews: [], attempts: [], blocking: [] })),
    bundleRevision: null, confirmation: null };
  const obligations = new Map((previous?.obligations ?? []).map(item => [item.id, item]));
  for (const prior of run.specReview.rounds) for (const node of prior.nodes) for (const finding of node.blocking) {
    const obligation = nodeObligation(prior, node, finding);
    obligations.set(obligation.id, obligation);
  }
  round.obligations = [...obligations.values()];
  refreshDiscussion(run, round, 'collecting');
  run.specReview.required = true; run.specReview.currentRoundId = round.id; run.specReview.rounds.push(round);
  run.approvals.spec = null; return round;
}

const RELEASE = ['取消后立即释放原时段，其他人可重新预约', '取消后仍保留原时段，本版不支持重新预约'];
const CANCEL_ACCESS = ['仅预约本人及管理员可取消，其他人拒绝且不改记录', '仅管理员可取消，其他人拒绝且不改记录'];
/** Isolated role calls for the first-release fixture. No network or credential access. */
export class OfflineSpecificationRoles {
  async propose({ seat, spec, source, confirmedAnswers = [] }) {
    const applicable = spec.requirements.filter(r => !seat.startsWith('business:') || seat === `business:${r.id}`);
    const dimension = {
      interaction: '核对角色所见、操作反馈和异常恢复', data: '核对字段、状态变化与持久记录',
      access: '核对发起角色、可见范围和拒绝行为', interface: '核对输入、可观察输出和失败反馈',
      reliability: '核对恢复后结果、原状态和操作证据',
    }[seat] ?? '核对业务角色、状态与验收场景';
    const rules = applicable.map(r => ({ requirementId: r.id, rule: r.description, exception: dimension,
      observable: [...r.acceptance], sourceQuote: r.sourceQuote }));
    const issues = [], sourceResolutions = [];
    for (const r of applicable) {
      const clause = `${r.description}\n${r.sourceQuote}`, decided = spec.meetingDecisions ?? [];
      if (!/预约/.test(clause) || !/取消/.test(clause)) continue;
      const question = seat === 'data' ? '取消后原时段是否立即释放并允许他人重新预约？'
        : seat === 'access' ? '哪些角色可以取消预约，被拒绝时原记录应如何处理？' : null;
      if (!question || decided.some(d => d.question === question && d.requirementIds.includes(r.id))) continue;
      const authoritative = [source?.content ?? '', ...confirmedAnswers.map(item => item.answer)].join('\n');
      const supported = authoritative.match(seat === 'data' ? /取消后(?:原)?时段(?:立即)?重新可预约/ : /仅(?:预约本人及管理员|管理员)可取消/);
      if (supported) {
        sourceResolutions.push({ requirementIds: [r.id], question, answer: supported[0], roles: [seat],
          sourceQuote: supported[0], basis: '原文或已确认答复' });
        continue;
      }
      issues.push({ topic: `cancel-policy:${r.id}`, requirementIds: [r.id], question, options: seat === 'data' ? RELEASE : CANCEL_ACCESS,
        impact: seat === 'data' ? '影响时段占用、并发重新预约及集成断言。' : '影响取消权限、拒绝反馈及数据是否变化。', blocking: true });
    }
    return { seat, rules, issues, sourceResolutions, reservations: ['离线夹具只能验证结构、引用和状态门禁，真实业务充分性仍需人工核对。'] };
  }
  async review(request) {
    const { role, nodeId, artifact, scenario, attempt, proposalSeat } = request;
    const resolutions = (request.obligations ?? []).map(obligation => ({ id: obligation.id,
      resolved: obligation.condition.includes('失败时保持原记录') && artifact.spec?.requirements.some(r => r.id === obligation.requirementId && r.acceptance.some(text => text.includes('失败时保持原记录'))),
      evidence: '按当前版本条款重新核对原阻塞的复核条件；未知条件不自动关闭。' }));
    const rejected = scenario === 'reject_review' && nodeId === 'specification' && role === 'independent'
      && !artifact.spec.requirements[0].acceptance.some(text => text.includes('失败时保持原记录'));
    return { binding: request.binding, nodeId, artifactRevision: request.artifactRevision, role, kind: 'offline_fixture',
      ...(proposalSeat ? { proposalSeat } : {}),
      passed: !rejected && resolutions.every(item => item.resolved), resolutions, findings: rejected ? [{ requirementId: artifact.spec.requirements[0].id, location: `${artifact.spec.requirements[0].id}.acceptance`,
        impact: '失败后数据行为未明确', condition: '在首条需求验收中明确“失败时保持原记录”，保存真实修订后重审。', blocking: true }] : (request.obligations ?? []).filter(o => !resolutions.find(r => r.id === o.id)?.resolved),
      evidence: proposalSeat ? `离线夹具 ${role} 核对 ${proposalSeat} 的 ${artifact.proposal.rules.length} 条规则、来源与可观察结果。`
        : '离线夹具确认当前产物哈希、自测结果及必需证据字段，业务充分性须人工核对。',
      ...(scenario === 'late_review' && nodeId === 'specification' && role === 'independent' && attempt === 1
        ? { binding: { ...request.binding, specRevision: '0'.repeat(64) } } : {}) };
  }
}

const REVIEW_REWORK = '记录缺陷所在条款、影响和复核条件；主责修订并冻结新版本，同一版本重跑受影响自测、独立验证及 Review。';

function featureReviewDefinitions(run, round) {
  const behaviorAmendments = new Map((run.verificationBehaviorVersion === 1 ? round.checklistAmendments ?? [] : [])
    .filter(item => item.stageId === 'acceptance' && item.definitionField === 'rules' && item.repairProtocol === CHECKLIST_REPAIR_PROTOCOL
      && checkedText(item.checkDefinitionId) && checkedText(item.replacement))
    .map(item => [`${item.requirementId}:${item.checkDefinitionId}`, item]));
  return run.spec.requirements.map((requirement, index) => {
    const covered = round.coverage[index];
    const checks = covered.observable.map((expected, position) => {
      const id = `${requirement.id}-B${position + 1}`;
      const amendment = behaviorAmendments.get(`${requirement.id}:${id}`);
      const projected = amendment ? addChecklistText(expected, amendment.replacement) : expected;
      return { id, kind: 'behavior', expected: projected, evidence: '在同一候选上记录输入、角色、实际结果及与验收条件的差异。',
        ...(projected === expected ? {} : { baseExpected: expected, definitionAmendment: {
          sourceQuote: amendment.sourceQuote, artifactRevision: amendment.artifactRevision, findingIds: [...amendment.findingIds],
        } }) };
    });
    const proposal = round.proposals.find(item => item.seat === `business:${requirement.id}` && item.status === 'passed');
    const proposedFormats = proposal?.rules.find(rule => rule.requirementId === requirement.id)?.formatAcceptance;
    const explicitFormats = requirement.formatAcceptance ?? proposedFormats;
    const formats = explicitFormats ?? ['本条尚无独立格式断言；在验收设计中确认字段、状态值或界面反馈的适用格式。'];
    checks.push(...formats.map((expected, position) => ({ id: `${requirement.id}-F${position + 1}`, kind: 'format', expected,
      definitionStatus: explicitFormats ? 'defined' : 'pending',
      ...(requirement.formatAcceptance ? { definitionSource: 'specification' }
        : proposedFormats ? { definitionSource: 'reviewed_business_proposal', proposalRevision: proposal.artifactRevision } : {}),
      evidence: '保留界面截图、响应样例或状态记录，以及对应规格条款。' })));
    return { id: `review:${requirement.id}`, requirementId: requirement.id, title: requirement.title, specClause: covered.clause,
      inputVersion: round.binding, sourceQuote: requirement.sourceQuote, owner: covered.owner,
      requiredReviewers: ['tester', 'independent'], checks,
      selfTest: '按本条规格逐项核对行为、格式和失败反馈，并保留可重复的候选证据。',
      independentReview: '独立测试与审查复查同一候选的逐项证据，需求行为或约定格式不符即退回。',
      rework: REVIEW_REWORK, upstream: ['acceptance'], downstream: ['integration'], definitionOnly: true, executed: false };
  });
}

function checksRunningProject({ title, description, acceptance } = {}) {
  return /(?:实际|真实)(?:启动|运行)(?:交付(?:的)?)?(?:项目|应用)|实际启动命令|运行中的网页.{0,12}(?:检查|验证)|\b(?:start|run) the (?:delivered )?(?:project|application)\b/iu
    .test([title, description, ...(acceptance ?? [])].join('\n'));
}

function architectureConstraintChecks(requirements) {
  const checks = new Map();
  const projectEvidence = engineeringRepositoryEvidence({ requirements });
  for (const requirement of requirements) {
    const { id, kind, title, sourceQuote } = requirement;
    if (kind !== 'constraint' || !checkedText(sourceQuote)) continue;
    const focus = [];
    const runtimeProof = checksRunningProject(requirement);
    const repositoryTests = /测试(?:源码|文件|用例)(?:及其)?(?:入口|及|、|和)|(?:编写|添加|补充|提供|运行|执行)(?:必要的?|所需的?|自动化|单元|集成|回归)*测试|\b(?:write|add|provide) (?:automated )?tests\b/iu;
    if (/目录结构|目录布局|(?:directory|repository) (?:structure|layout)/iu.test(sourceQuote)
      && /划分模块|模块(?:划分|职责|分层)|解耦|\bmodul(?:es?|ar)\b/iu.test(sourceQuote)) {
      focus.push('核对同版架构和模块映射是否列出按职责划分的目录、模块职责及交互接口，并检查核心职责没有集中在一个模块。');
    }
    if (/完整.{0,12}(?:项目|开发流程)|可运行项目|\b(?:complete|runnable) (?:project|application)\b/iu.test(sourceQuote)
      && /交付|代码片段|\b(?:deliver\w*|snippets?)\b/iu.test(sourceQuote)) {
      focus.push('核对同版架构是否标明完整可运行交付的范围，并将适用的前端、服务端或数据层、配置和启动入口落实到对应模块与交付物。');
    }
    for (const { requirementIds, artifact } of projectEvidence) {
      if (!requirementIds.includes(id)) continue;
      // A source sentence can support separate test-artifact and run-time requirements.
      if (artifact.kind === 'node-tests' && (!runtimeProof || repositoryTests.test(title))) {
        focus.push('核对同版架构的测试源码目录、覆盖模块及隔离运行入口。');
      }
      if (artifact.kind === 'readme') focus.push('核对同版架构是否标明 README 的交付位置与职责，确认其目录、技术方案和启动说明可追溯到实际模块及运行入口。');
    }
    if (runtimeProof) {
      focus.push(`按同版架构和模块映射核对应用启动入口、运行中网页的功能检查范围及取证责任。开发负责候选的适用测试，集成负责同一提交的实际测试和网页检查，交付负责按以下规则取证。${DELIVERED_ARCHIVE_RUN_EVIDENCE}架构阶段依据设计与映射判定，实际执行证据由对应阶段产生。`);
    }
    if (focus.length) checks.set(id, focus.join(''));
  }
  return checks;
}

function definedCheckIds(feature) {
  return feature.checks.filter(check => check.definitionStatus !== 'pending').map(check => check.id);
}

function projectedObservable(coverage, feature) {
  return feature?.checks.some(check => check.definitionAmendment) ? feature.checks.filter(check => check.kind === 'behavior').map(check => check.expected)
    : coverage.observable;
}

const DELIVERED_CONTENT_SCOPES = [
  { pattern: /目录结构|目录树|目录及文件|项目目录|目录组织|\bdirectory (?:tree|structure|layout)\b/iu,
    proof: '实际 ZIP 的目录和文件路径可定位本检查指定的项目入口、实现及测试文件。' },
  { pattern: /划分模块|模块(?:划分|职责|边界)|职责边界|(?:模块间|模块之间).{0,12}调用|过度耦合|\b(?:module boundaries|call sites)\b/iu,
    proof: '实际 ZIP 的源码路径及行号能定位承诺的模块职责和调用关系，经源码审查与同版架构映射核对一致。' },
  { pattern: /测试(?:源码|用例|脚本|入口)|(?:测试|关键).{0,10}断言|\b(?:test source|test assertions?)\b/iu,
    proof: '实际 ZIP 的测试入口、源码路径及关键断言位置可定位，相关输入、预期结果和断言符合批准的测试范围。' },
  { pattern: /\bREADME\b/iu,
    proof: '核对实际 ZIP 的 README 路径与内容，目录、技术选型和启动说明与交付工程相符。' },
  { pattern: /完整(?:可运行)?项目|依赖配置|需求分析.{0,40}架构设计|\b(?:complete project|dependency configuration|project materials)\b/iu,
    proof: '已承诺的源码、必要依赖配置及项目材料可在实际 ZIP 定位，索引可从对应需求追溯到架构、实现和验收结果。' },
];

const DELIVERY_RULE_INDEX = '按规则所列检查编号核对预期与实际结果、证据位置及通过结论。包内容和运行证据绑定实际 ZIP 的 SHA-256，复用记录按索引定位对应已验收集成提交的具体结果。';

function deliveryRuleReview(requirement, feature) {
  const index = DELIVERY_RULE_INDEX;
  const webProof = '在实际 ZIP 启动的网页按本条批准断言操作，实际结果符合验收预期。';
  if (requirement?.kind !== 'constraint') return index + webProof;
  if (checksRunningProject(requirement)) {
    return index + '按 README 启动实际 ZIP，记录启动命令与结果并逐项完成本条的运行中网页检查。实际测试执行结果可从同包证据或其对应已验收集成提交的记录核对。';
  }
  const scopeText = [requirement.title, requirement.description, ...(requirement.acceptance ?? [])].join('\n');
  const scope = DELIVERED_CONTENT_SCOPES.filter(({ pattern }) => pattern.test(scopeText));
  if (!scope.length) return index;
  const checks = feature?.checks?.filter(check => check.definitionStatus !== 'pending') ?? [];
  if (!checks.length) return index + scope.map(item => item.proof).join('');
  return index + checks.map(check => {
    const matched = scope.filter(item => item.pattern.test(check.expected));
    const bootProof = /按(?:其)?(?:说明|启动)|(?:能够|可以|可)启动|\b(?:start|launch) using\b/iu.test(check.expected)
      ? '按批准的启动说明从实际 ZIP 启动并可访问应用，保存命令和结果。' : '';
    return `${check.id} ${(matched.length ? matched : scope).map(item => item.proof).join('')}${bootProof}`;
  }).join(' ');
}

function ruleCriteria(rule, feature, preserveStageFocus = false) {
  if (Array.isArray(rule.checkCriteria)) return new Map(rule.checkCriteria.map(({ checkDefinitionId, criterion }) => [checkDefinitionId, criterion]));
  const checkedIds = rule.checkDefinitionIds ?? [];
  const expected = new Map((feature?.checks ?? []).filter(check => check.definitionStatus !== 'pending').map(({ id, expected }) => [id, expected]));
  // Historical additions can repeat check IDs across paragraphs. Read explicit
  // sections first. For a shared early-stage rule, keep its stage-specific focus
  // instead of importing the final acceptance criteria from the feature review.
  const [base, ...additions] = rule.reviewFocus.split('\n');
  const sections = checkedIds.map(id => [id, base.indexOf(`${id} `)]).filter(([, offset]) => offset >= 0).sort((a, b) => a[1] - b[1]);
  const criteria = new Map(checkedIds.map(id => [id, preserveStageFocus && checkedText(base) ? base.trim() : expected.get(id)]));
  for (const [[id, offset], next] of sections.map((section, index) => [section, sections[index + 1]])) {
    const previous = base.slice(offset + id.length + 1, next?.[1]).trim();
    const approved = expected.get(id);
    criteria.set(id, checkedText(approved) && !previous.includes(approved) ? `${previous}\n同版检查要求：${approved}` : previous);
  }
  for (const addition of additions) {
    const tokens = new Set(addition.match(/[A-Za-z][A-Za-z0-9_-]*/gu) ?? []);
    const named = checkedIds.filter(id => tokens.has(id));
    if (named.length === 1 && checkedText(criteria.get(named[0]))) criteria.set(named[0], `${criteria.get(named[0])}\n${addition}`);
  }
  return criteria;
}

function addChecklistText(current, addition) {
  return current.includes(addition) ? current : `${current}\n${addition}`;
}

function stageEvidence(round, definition) {
  return (round.checklistAmendments ?? []).filter(item => item.stageId === definition.id && item.definitionField === 'requiredEvidence')
    .reduce((evidence, item) => addChecklistText(evidence, item.addition), definition.evidence);
}

function stageChecklist(run, round, featureReviews = hasProposalReview(round) ? featureReviewDefinitions(run, round) : []) {
  const architectureChecks = architectureConstraintChecks(run.spec.requirements);
  const featureByRequirement = new Map(featureReviews.map(feature => [feature.requirementId, feature]));
  const byRequirement = new Map(run.spec.requirements.map(requirement => [requirement.id, requirement]));
  return DELIVERY_STAGE_CONTRACTS.map((definition, index) => {
    const { id, title, owner, focus, evidenceBinding } = definition;
    const evidence = stageEvidence(round, definition);
    const inputs = ['当前设计规格', ...definition.inputs], deliverables = [...definition.deliverables];
    if (id === 'tasks') {
      const requirementIds = round.coverage.map(row => row.requirementId);
      deliverables[0] += `；全部任务的输入合计覆盖本版需求编号：${requirementIds.join('、')}`;
      if (featureReviews.length) inputs.push(`本版逐需求 Review 定义：${featureReviews.map(feature => feature.id).join('、')}`);
    }
    const checks = id === 'architecture' ? architectureChecks : null;
    const reviewDetails = checks?.size ? ' ' + [...checks].map(([id, focus]) => `${id} ${focus}`).join(' ') : '';
    const condition = definition.condition + reviewDetails;
    const stage = { id, title, owner, evidence, condition, inputVersion: round.binding, inputs,
      deliverables, requiredReviewers: [...definition.reviewers],
      selfTest: condition, requiredEvidence: evidence, independentReview: focus + reviewDetails,
      blockingPolicy: '必审缺席、自测或 Review 未通过，以及证据过期或阻塞未关闭时继续等待。',
      rework: REVIEW_REWORK, dependsOn: [DELIVERY_STAGE_CONTRACTS[index - 1]?.id ?? 'spec_confirmation'],
      downstream: DELIVERY_STAGE_CONTRACTS[index + 1] ? [DELIVERY_STAGE_CONTRACTS[index + 1].id] : [],
      rules: round.coverage.map(row => {
        const feature = featureByRequirement.get(row.requirementId), requirement = byRequirement.get(row.requirementId);
        const runtimeIntegration = id === 'integration' && checksRunningProject(requirement)
          ? '将本条实际测试和网页功能检查分别关联到规则中的检查编号，记录测试执行命令、退出码和两类逐项结果及同一集成提交。' : '';
        return { requirementId: row.requirementId, specClause: row.clause, observable: projectedObservable(row, feature),
          verificationNode: id, ...(feature ? { featureReviewId: feature.id, checkDefinitionIds: definedCheckIds(feature) } : {}),
          reviewFocus: id === 'delivery' ? deliveryRuleReview(requirement, feature) : focus + (checks?.get(row.requirementId) ?? '') + runtimeIntegration,
          evidence, evidenceBinding: typeof evidenceBinding === 'string' ? evidenceBinding : { ...evidenceBinding }, executed: false };
      }),
      definitionOnly: true };
    for (const amendment of round.checklistAmendments ?? []) {
      const { stageId, definitionField, requirementIds, addition } = amendment;
      if (stageId !== id || definitionField === 'requiredEvidence' || !CHECKLIST_AMENDMENT_FIELDS.has(definitionField)) continue;
      if (definitionField === 'rules') {
        if (amendment.checkDefinitionId) {
          const rule = stage.rules.find(item => item.requirementId === amendment.requirementId);
          const feature = featureByRequirement.get(rule.requirementId);
          const criteria = !rule.checkCriteria && amendment.initialCriteria
            ? new Map(amendment.initialCriteria) : ruleCriteria(rule, feature);
          const canonical = id === 'acceptance' && feature?.checks.find(check => check.id === amendment.checkDefinitionId && check.definitionAmendment);
          criteria.set(amendment.checkDefinitionId, canonical ? canonical.expected : amendment.replacement);
          rule.checkCriteria = [...criteria].map(([checkDefinitionId, criterion]) => ({ checkDefinitionId, criterion }));
          const extra = id === 'integration' && checksRunningProject(byRequirement.get(rule.requirementId))
            ? '适用测试的执行命令、结果及退出码或等效状态按实际验证的已批准检查编号索引并绑定同一集成提交。' : '';
          rule.reviewFocus = [id === 'delivery' ? DELIVERY_RULE_INDEX : focus, extra,
            ...rule.checkCriteria.map(({ checkDefinitionId, criterion }) => `${checkDefinitionId} ${criterion}`)].filter(Boolean).join('\n');
        } else for (const rule of stage.rules) if (requirementIds.includes(rule.requirementId)) rule.reviewFocus = addChecklistText(rule.reviewFocus, addition);
      } else if (Array.isArray(stage[definitionField])) {
        if (!stage[definitionField].includes(addition)) stage[definitionField].push(addition);
      } else stage[definitionField] = addChecklistText(stage[definitionField], addition);
    }
    return stage;
  });
}

function checkStageChecklist(round) {
  const featureByRequirement = new Map((round.featureReviews ?? []).map(feature => [feature.requirementId, feature]));
  if (hasProposalReview(round) && featureByRequirement.size !== round.coverage.length) return false;
  return round.checklist.length === DELIVERY_STAGE_CONTRACTS.length && round.checklist.every((stage, index) => {
    const definition = DELIVERY_STAGE_CONTRACTS[index], evidence = stageEvidence(round, definition);
    return stage.id === definition.id && stage.owner === definition.owner && stage.definitionOnly === true
      && sameBinding(stage.inputVersion, round.binding) && checkedTexts(stage.inputs) && checkedTexts(stage.deliverables)
      && stage.evidence === evidence && stage.requiredEvidence === evidence && stage.requiredReviewers.includes('independent')
      && stage.dependsOn.length === 1 && stage.dependsOn[0] === (DELIVERY_STAGE_CONTRACTS[index - 1]?.id ?? 'spec_confirmation')
      && stage.downstream.length === (index + 1 < DELIVERY_STAGE_CONTRACTS.length ? 1 : 0)
      && stage.downstream[0] === DELIVERY_STAGE_CONTRACTS[index + 1]?.id
      && stage.rules.length === round.coverage.length && stage.rules.every((rule, ruleIndex) => {
        const covered = round.coverage[ruleIndex], feature = featureByRequirement.get(covered.requirementId);
        return rule.requirementId === covered.requirementId && rule.specClause === covered.clause
          && contentRevision(rule.observable) === contentRevision(projectedObservable(covered, feature))
          && rule.verificationNode === stage.id && rule.evidence === stage.requiredEvidence
          && isDeepStrictEqual(rule.evidenceBinding, definition.evidenceBinding) && rule.executed === false
          && (rule.checkCriteria === undefined || rule.checkCriteria.length === rule.checkDefinitionIds?.length
            && rule.checkCriteria.every(({ checkDefinitionId, criterion }, offset) => checkDefinitionId === rule.checkDefinitionIds[offset] && checkedText(criterion)))
          && (!hasProposalReview(round) || feature?.definitionOnly === true && feature.executed === false
            && sameBinding(feature.inputVersion, round.binding) && rule.featureReviewId === feature.id
            && contentRevision(rule.checkDefinitionIds) === contentRevision(definedCheckIds(feature)));
      });
  });
}

function checklistPriorArtifact(round, node) {
  const previous = node.artifact?.checklist;
  return Array.isArray(previous) && Array.isArray(round.checklist)
    && sameBinding(node.selfTest?.binding, round.binding) && node.selfTest.artifactRevision === contentRevision(node.artifact)
    && contentRevision(previous) === contentRevision(round.checklist) ? previous : null;
}

function checklistDefinitionChanges(run, round, node) {
  const typed = node.blocking.filter(finding => finding.stageId && finding.definitionField);
  if (!typed.length) return [];
  const previous = checklistPriorArtifact(round, node);
  if (!previous) return null;
  const featureReviews = hasProposalReview(round) ? featureReviewDefinitions(run, round) : undefined;
  const current = stageChecklist(run, round, featureReviews), changes = new Map();
  const currentArtifact = { ...node.artifact, checklist: current, ...(featureReviews ? { featureReviews } : {}) };
  if (Buffer.byteLength(JSON.stringify(currentArtifact)) > MAX_ARTIFACT_BYTES) return null;
  const currentArtifactRevision = contentRevision(currentArtifact);
  if (node.attempts.some(attempt => attempt.selfTest?.artifactRevision === currentArtifactRevision)) return null;
  const partial = round.checklistAmendments?.some(item => item.repairProtocol === CHECKLIST_REPAIR_PROTOCOL
    && item.artifactRevision === node.selfTest.artifactRevision);
  for (const { stageId, definitionField } of typed) {
    const before = previous.find(stage => stage.id === stageId), after = current.find(stage => stage.id === stageId);
    if (!before || !after || !Object.hasOwn(before, definitionField) || !Object.hasOwn(after, definitionField)) return null;
    const fromRevision = contentRevision(before[definitionField]), revision = contentRevision(after[definitionField]);
    if (revision === fromRevision && partial) continue;
    if (revision === fromRevision || node.attempts.some(attempt => attempt.checklistFieldRevisions?.[stageId]?.[definitionField] === revision
      || attempt.definitionChanges?.some(change => change.stageId === stageId && change.definitionField === definitionField
        && (change.fromRevision === revision || change.revision === revision)))) return null;
    changes.set(`${stageId}.${definitionField}`, { stageId, definitionField, fromRevision, revision });
  }
  return partial && !changes.size ? null : [...changes.values()];
}

function reviewers(node, run, round) {
  if (isConsolidatedReview(round)) return node.id === 'specification' ? ['independent'] : [];
  if (node.id === 'specification') return [...specialists(run), 'acceptance', 'independent'];
  if (node.id === 'checklist') return [...DELIVERY_STAGES.map(stage => stage.owner), 'independent'];
  return ['independent', ...(node.id === 'confirmation' ? ['product', 'acceptance'] : [])];
}
export function meetingModelAdvanceLimit(run, { includeConfirmation = false } = {}) {
  const round = currentMeeting(run);
  if (!round || round.kind !== 'model_review' || !sameBinding(round.binding, binding(run)) || round.confirmation) return 0;
  const node = pendingNode(round);
  if (!node || (['rejected', 'awaiting_user'].includes(node.status) && !canRecheckStageChecklist(run))) return 0;
  if (isConsolidatedReview(round)) {
    return round.nodes.some(item => item.id === 'specification' && item.status !== 'passed') ? 1 : 0;
  }
  const nodeReviews = reviewers(node, run, round).length;
  if (includeConfirmation && node.id === 'checklist') return nodeReviews + reviewers({ id: 'confirmation' }, run, round).length;
  if (node.id !== 'proposals') return nodeReviews;
  const prepared = new Map(round.proposals.map(proposal => [proposal.seat, proposal]));
  return specialists(run).reduce((count, seat) => {
    const proposal = prepared.get(seat);
    const required = proposalReviewers(seat);
    if (!proposal) return count + 1 + required.length;
    return count + required.filter(role => !proposal.reviews.some(review => review.role === role)).length;
  }, nodeReviews);
}
function digestBundle(run, round) {
  return contentRevision({ binding: round.binding, spec: run.spec, coverage: round.coverage,
    nodes: round.nodes.map(node => ({ id: node.id, artifact: node.artifact, selfTest: node.selfTest, reviews: node.reviews })),
    proposals: round.proposals, issues: round.issues, decisions: round.decisions, obligations: round.obligations, checklist: round.checklist,
    ...(round.proposalEvidenceVersion === COMPLETE_OBSERVABLE_EVIDENCE ? { proposalEvidenceVersion: round.proposalEvidenceVersion } : {}),
    ...(hasProposalReview(round) || isConsolidatedReview(round) ? { reviewProtocol: round.reviewProtocol, featureReviews: round.featureReviews } : {}),
    ...(hasIssueRouting(round) ? { discussion: round.discussion, carriedIssues: round.carriedIssues } : {}) });
}
async function bounded(work, timeoutMs, signal) {
  let timer, abort;
  try { return await Promise.race([work, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('评审角色超时，节点继续等待。')), timeoutMs);
    abort = () => reject(new Error('评审已中断，节点继续等待。'));
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
  })]); } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

function proposalContent(proposal) {
  const { seat, rules, issues, sourceResolutions, reservations } = proposal;
  return { seat, rules, issues, sourceResolutions, reservations };
}

const topicId = requirementId => `MT-${contentRevision(requirementId).slice(0, 12)}`;
const sourceTexts = run => [run.sourceSnapshot.content,
  ...(run.clarificationHistory ?? []).flatMap(item => item.answers.map(answer => answer.answer))];
const excerpt = (value, size) => Array.from(value).slice(0, size).join('');

function discussionTopics(run, proposals = [], completeObservables = false) {
  // Each topic is keyed by the existing clause identity across specification revisions.
  const topics = new Map(run.spec.requirements.map(requirement => [requirement.id, {
    id: topicId(requirement.id), requirementId: requirement.id, title: requirement.title,
    sourceQuote: requirement.sourceQuote, positions: [], challenges: [],
  }]));
  const specObservables = completeObservables ? new Map(run.spec.requirements.map(requirement =>
    [requirement.id, contentRevision(requirement.acceptance)])) : null;
  for (const proposal of proposals) for (const rule of proposal.rules) {
    const topic = topics.get(rule.requirementId);
    // Reviewers can expand a shared, exact reference through currentRequirements.
    // A proposal with genuinely different evidence must carry the complete text.
    const observableRevision = completeObservables ? contentRevision(rule.observable) : null;
    const observations = completeObservables && specObservables.get(rule.requirementId) === observableRevision
      ? { observableReference: { requirementId: rule.requirementId, field: 'acceptance', revision: observableRevision } }
      : { observable: completeObservables ? [...rule.observable] : rule.observable.slice(0, 2).map(item => excerpt(item, 80)) };
    topic.positions.push({ seat: proposal.seat, proposalRevision: proposal.authorRevision ?? proposal.artifactRevision,
      rule: excerpt(rule.rule, 150),
      exception: excerpt(rule.exception ?? '', 80),
      ...observations,
      questions: (proposal.issues ?? []).filter(issue => issue.requirementIds.includes(rule.requirementId))
        .map(({ topic: issue, question, options }) => ({ topic: issue, question, options })) });
    for (const review of proposal.reviews) {
      const findings = review.findings.filter(finding => {
        const ids = finding.requirementIds ?? (finding.requirementId ? [finding.requirementId] : []);
        return ids.length ? ids.includes(rule.requirementId) : proposal.rules.length === 1;
      });
      topic.challenges.push({ proposalSeat: proposal.seat, role: review.role, artifactRevision: review.artifactRevision,
        evidence: excerpt(review.evidence, 240), findings });
    }
  }
  return [...topics.values()];
}

function proposalReviewTopics(run, round) {
  return discussionTopics(run, round.proposals, round.proposalEvidenceVersion === COMPLETE_OBSERVABLE_EVIDENCE);
}

function reviewProposalArtifact(proposal, topics, decisions) {
  const covered = new Set(proposal.rules.map(rule => rule.requirementId));
  return { proposal: proposalContent(proposal), discussion: {
    topics: topics.filter(topic => covered.has(topic.requirementId)).map(({ challenges, ...topic }) => topic),
    decisions: decisions.filter(decision => decision.requirementIds.some(id => covered.has(id))),
  } };
}

function findingIds(finding, proposal) {
  return finding.requirementIds ?? (finding.requirementId ? [finding.requirementId] :
    proposal?.rules.length === 1 ? [proposal.rules[0].requirementId] : []);
}

function findingScopeError(findings, run, proposal) {
  const knownIds = new Set(run.spec.requirements.map(item => item.id));
  const localIds = proposal && new Set(proposal.rules.map(rule => rule.requirementId));
  for (const finding of findings) {
    const ids = findingIds(finding, proposal);
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || !ids.every(id => knownIds.has(id))) {
      return 'findings.requirementIds 必须使用当前规格的条款编号且不能重复。原文章节编号可写入 location。';
    }
    if (finding.requirementId && !ids.includes(finding.requirementId)) {
      return 'findings.requirementId 必须包含在同项的 requirementIds 中。';
    }
    if (localIds && ids.length && !ids.some(id => localIds.has(id))) {
      return '每项 finding 至少关联一个当前被审提案的条款编号。';
    }
    if (finding.topicId && !ids.some(id => topicId(id) === finding.topicId)) {
      return 'findings.topicId 必须对应同项的条款编号。';
    }
  }
  return '';
}

const humanIssueKey = (question, requirementIds) => contentRevision([question, [...requirementIds].sort()]);
const isBlockingIssue = issue => issue.blocking && issue.status === 'open';

function carryBlockingIssues(run) {
  const pending = new Map();
  for (const round of run.specReview.rounds.filter(hasIssueRouting)) for (const issue of round.issues) {
    const id = humanIssueKey(issue.question, issue.requirementIds);
    if (['closed', 'resolved_pending_recheck'].includes(issue.status)) pending.delete(id);
    else if (isBlockingIssue(issue)) {
      pending.set(id, { ...structuredClone(issue),
        carriedFrom: issue.carriedFrom ?? { roundId: round.id, specRevision: round.binding.specRevision } });
    }
  }
  // User decisions recorded by the orchestration action remain authoritative when
  // later reviewers omit the old question or use a different topic label.
  const decided = new Set((run.spec.meetingDecisions ?? []).filter(item => item.basis === '用户明确裁决')
    .map(item => humanIssueKey(item.question, item.requirementIds)));
  return [...pending.entries()].filter(([id]) => !decided.has(id)).map(([, issue]) => issue);
}

function canAnswerIssue(run, issue) {
  return isBlockingIssue(issue) && issue.requirementIds.every(id => run.spec.requirements.some(requirement => requirement.id === id));
}

function collectIssues(round, proposals, reviewFindings = []) {
  const grouped = new Map((round.carriedIssues ?? []).map(issue =>
    [humanIssueKey(issue.question, issue.requirementIds), structuredClone(issue)]));
  const decided = (question, requirementIds) => round.decisions.some(item =>
    humanIssueKey(item.question, item.requirementIds) === humanIssueKey(question, requirementIds));
  function add(issue, role) {
    const ids = hasProposalReview(round) ? [...issue.requirementIds].sort() : issue.requirementIds;
    const key = contentRevision(hasIssueRouting(round) ? [issue.question, ids] : [issue.topic, issue.question, ids]);
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, { ...issue, id: `MR-${key.slice(0, 12)}`, roles: [role], status: 'open' });
    else if (hasProposalReview(round)) {
      existing.roles = [...new Set([...existing.roles, role])];
      existing.options = [...new Set([...existing.options, ...issue.options])];
      if (existing.impact !== issue.impact && !existing.impact.split('\n').includes(issue.impact)) existing.impact += `\n${issue.impact}`;
      existing.blocking ||= issue.blocking;
    } else existing.roles.push(role);
    return grouped.get(key);
  }
  for (const proposal of proposals) for (const issue of proposal.issues ?? []) {
    if (!hasIssueRouting(round) || !decided(issue.question, issue.requirementIds)) add(issue, proposal.seat);
  }
  for (const input of reviewFindings) {
    const { finding, role, requirementIds } = input;
    if (finding.kind !== 'human_decision' || !requirementIds.length || !checkedText(finding.question)
      || !checkedTexts(finding.options) || new Set(finding.options).size < 2 || !finding.blocking
      || decided(finding.question, requirementIds)) continue;
    const issue = add({ topic: finding.topic ?? `decision:${[...requirementIds].sort().join(',')}`, requirementIds,
      question: finding.question, options: finding.options, impact: finding.impact, blocking: true,
      ...(finding.sourceQuote ? { sourceQuote: finding.sourceQuote } : {}) }, role);
    input.issueId = issue.id;
  }
  return [...grouped.values()];
}

function refreshDiscussion(run, round, phase) {
  const proposals = new Map(round.proposals.map(proposal => [proposal.seat, proposal]));
  const findings = [];
  function append(nodeId, reviews, blockers, proposal) {
    const proposalSeat = proposal?.seat;
    for (const review of reviews) for (const finding of review.findings) {
      findings.push({ finding, nodeId, role: review.role, proposalSeat, requirementIds: findingIds(finding, proposal) });
    }
    // A prior obligation can still be unresolved even when this pass adds no new finding.
    for (const finding of blockers) if (finding.id) {
      findings.push({ finding, nodeId, role: finding.role, proposalSeat, requirementIds: findingIds(finding, proposal) });
    }
  }
  for (const proposal of round.proposals) append('proposals', proposal.reviews, proposal.blocking, proposal);
  for (const node of round.nodes) append(node.id, node.reviews, node.blocking);
  const knownSource = sourceTexts(run);
  round.issues = collectIssues(round, round.proposals, findings);
  const byId = new Map(round.issues.map(issue => {
    const missingScope = issue.requirementIds.some(id => !run.spec.requirements.some(requirement => requirement.id === id));
    return [issue.id, {
      id: issue.id, ...(missingScope ? { condition: '恢复涉及的规格条款，或通过需求变更重新核对业务范围。' } : { issueId: issue.id }),
      kind: missingScope ? 'review_required' : 'human_decision', requirementIds: issue.requirementIds,
      blocking: issue.blocking, status: issue.status, role: issue.roles[0], roles: issue.roles, impact: issue.impact,
      question: issue.question, options: issue.options, ...(issue.carriedFrom ? { carriedFrom: issue.carriedFrom } : {}),
    }];
  }));
  for (const { finding, nodeId, role, proposalSeat, requirementIds, issueId } of findings) {
    if (issueId) continue;
    const source = checkedText(finding.sourceQuote) && knownSource.some(text => text.includes(finding.sourceQuote));
    const stageDefinition = nodeId === 'checklist' && finding.stageId && finding.definitionField;
    const kind = stageDefinition ? 'stage_definition'
      : finding.kind === 'source_rework' && requirementIds.length && source ? 'source_rework'
      : finding.kind === 'cross_requirement_conflict' && requirementIds.length > 1 ? 'cross_requirement_conflict'
      : 'review_required';
    const definition = stageDefinition ? [finding.stageId, finding.definitionField] : [];
    const id = `MF-${contentRevision([kind, nodeId, role, proposalSeat, finding.location, finding.condition, [...requirementIds].sort(), ...definition]).slice(0, 12)}`;
    byId.set(id, { id, kind, nodeId, role, ...(proposalSeat ? { proposalSeat } : {}), requirementIds, status: 'open',
      blocking: finding.blocking, location: finding.location, impact: finding.impact, condition: finding.condition,
      ...(stageDefinition ? { stageId: finding.stageId, definitionField: finding.definitionField } : {}),
      ...(source ? { sourceQuote: finding.sourceQuote } : {}) });
  }
  for (const resolution of round.sourceResolutions ?? round.proposals.flatMap(proposal => proposal.sourceResolutions ?? [])) {
    const id = `MF-${contentRevision(['source_basis', resolution.requirementIds, resolution.question, resolution.sourceQuote]).slice(0, 12)}`;
    if (!byId.has(id)) byId.set(id, { id, kind: 'source_rework', nodeId: 'proposals', role: resolution.roles[0],
      requirementIds: resolution.requirementIds, status: 'open', blocking: true,
      impact: resolution.question, condition: resolution.answer, sourceQuote: resolution.sourceQuote });
  }
  round.discussion = {
    phase, topics: discussionTopics(run, round.proposals),
    awaitingProposals: isConsolidatedReview(round) ? [] : specialists(run).filter(seat => !proposals.has(seat)),
    awaitingReviews: isConsolidatedReview(round) ? [] : round.proposals.flatMap(proposal => proposal.requiredReviewers
      .filter(role => !proposal.reviews.some(review => review.role === role)).map(role => ({ seat: proposal.seat, role }))),
    routes: [...byId.values()],
  };
  const needsUser = round.issues.some(issue => canAnswerIssue(run, issue));
  if (needsUser && explicitMeetingScope(run, round) && hasUserClarification(run)) {
    round.clarificationLimitReached = CLARIFICATION_LIMIT;
    return false;
  }
  delete round.clarificationLimitReached;
  return needsUser;
}

function specificationProposalEvidence(round) {
  return round.proposals.map(proposal => ({
    seat: proposal.seat,
    artifactRevision: proposal.artifactRevision,
    ...(proposal.authorRevision ? { authorRevision: proposal.authorRevision } : {}),
    reviewerRoles: proposal.reviews.map(review => review.role),
    rules: proposal.rules.map(({ requirementId, rule, exception, observable, formatAcceptance }) =>
      ({ requirementId, rule, exception, observable, ...(formatAcceptance ? { formatAcceptance } : {}) })),
  }));
}

function versionedProposal(result, seat, run, round) {
  need(result?.seat === seat && Array.isArray(result.rules) && result.rules.length, `专业席 ${seat} 缺席或未提交规则。`);
  const expected = run.spec.requirements.filter(r => !seat.startsWith('business:') || seat === `business:${r.id}`);
  need(result.rules.length === expected.length && expected.every(requirement => {
    const rule = result.rules.find(rule => rule?.requirementId === requirement.id);
    return rule?.sourceQuote === requirement.sourceQuote && checkedText(rule.rule) && checkedTexts(rule.observable) && hasFormatDefinition(rule)
      && (!hasIssueRouting(round) || (rule.exception === undefined || typeof rule.exception === 'string')
        && (rule.topicId === undefined || rule.topicId === topicId(requirement.id)));
  }), `专业席 ${seat} 的条款范围、来源或可观察结果未通过自测。`);
  need(['issues', 'sourceResolutions', 'reservations'].every(key => !Object.hasOwn(result, key) || Array.isArray(result[key])),
    `专业席 ${seat} 的附属提案字段格式无效。`);
  const ids = new Set(expected.map(requirement => requirement.id));
  const inScope = items => Array.isArray(items) && items.length && new Set(items).size === items.length && items.every(id => ids.has(id));
  need((result.issues ?? []).every(issue => issue && inScope(issue.requirementIds)
    && [issue.topic, issue.question, issue.impact].every(checkedText)
    && checkedTexts(issue.options) && new Set(issue.options).size === issue.options.length
    && issue.options.length >= 2 && typeof issue.blocking === 'boolean')
    && (result.reservations ?? []).every(checkedText), `专业席 ${seat} 的异议或保留意见未通过自测。`);
  const authoritative = sourceTexts(run);
  need((result.sourceResolutions ?? []).every(item => item && inScope(item.requirementIds) && checkedText(item.question)
    && checkedText(item.sourceQuote) && item.answer === item.sourceQuote && Array.isArray(item.roles) && item.roles.length === 1
    && item.roles[0] === seat && authoritative.some(text => text.includes(item.sourceQuote))),
  `专业席 ${seat} 不得把未经来源支持的建议当作业务裁决。`);
  const proposal = proposalContent(result);
  if (explicitMeetingScope(run, round) && proposal.issues.length) {
    const committed = proposal.issues.filter(item => hasCommittedScopeEvidence(run, item.sourceQuote, item.requirementIds));
    const excluded = proposal.issues.filter(item => !committed.includes(item));
    proposal.issues = committed;
    proposal.reservations = [...(proposal.reservations ?? []), ...excluded.map(item => item.question)];
  }
  const artifactRevision = contentRevision({ proposal });
  need(Buffer.byteLength(JSON.stringify(proposal)) <= MAX_ARTIFACT_BYTES, `专业席 ${seat} 的提案超出2MB限制。`);
  return { ...proposal, ...(hasIssueRouting(round) ? { authorRevision: artifactRevision } : {}),
    status: 'awaiting_review', artifactRevision, requiredReviewers: proposalReviewers(seat), reviews: [], blocking: [],
    selfTest: { passed: true, method: '核对分席范围、逐条来源与可观察结果', binding: round.binding,
      artifactRevision, owner: seat, kind: selfTestKind(round), evidence: expected.map(requirement => `${requirement.id} 的来源和可观察结果已关联`) } };
}

function reviewHasEvidence(result, obligations = []) {
  return typeof result?.passed === 'boolean' && checkedText(result.evidence) && Array.isArray(result.findings)
    && result.findings.every(finding => finding && [finding.location, finding.impact, finding.condition].every(checkedText)
      && typeof finding.blocking === 'boolean')
    && (result.passed || result.findings.some(finding => finding.blocking)
      || Array.isArray(result.resolutions) && result.resolutions.some(item => item?.resolved === false && checkedText(item.evidence)
        && obligations.some(obligation => obligation.id === item.id)));
}

function reviewMatches(result, { role, nodeId, proposalSeat, artifactRevision, binding: signed }) {
  return result?.role === role && result.nodeId === nodeId && result.proposalSeat === proposalSeat
    && sameBinding(result.binding, signed) && result.artifactRevision === artifactRevision;
}

function scopedObligations(round, nodeId, role, proposalSeat) {
  return round.obligations.filter(item => item.nodeId === nodeId && item.role === role && item.proposalSeat === proposalSeat);
}

function unresolvedObligations(result, obligations) {
  return obligations.filter(obligation => !Array.isArray(result.resolutions)
    || !result.resolutions.some(resolution => resolution?.id === obligation.id && resolution.resolved === true && checkedText(resolution.evidence)));
}

async function requestReview({ executor, request, timeoutMs, signal, check, record, run, proposal, round }) {
  const allowedRequirementIds = run?.spec.requirements.map(item => item.id);
  const explicitScope = run && explicitMeetingScope(run, round);
  const result = await bounded(Promise.resolve().then(() => executor.review({ ...structuredClone(request), signal,
    ...(allowedRequirementIds ? { allowedRequirementIds, focusRequirementIds: proposal?.rules.map(rule => rule.requirementId) ?? allowedRequirementIds } : {}),
    ...(explicitScope ? { explicitScope: true, clarificationUsed: hasUserClarification(run),
      source: run.sourceSnapshot, confirmedAnswers: (run.clarificationHistory ?? []).flatMap(item => item.answers) } : {}),
    ...(round?.proposalMode === 'spec_references' ? { proposalMode: round.proposalMode, currentRequirements: structuredClone(run.spec.requirements) } : {}),
  })), timeoutMs, signal);
  check();
  // An adapter may omit the proposal discriminator; the exact digest still
  // binds the result to that author's proposal. Any supplied seat must match.
  const receipt = request.proposalSeat && result && result.proposalSeat === undefined
    ? { ...result, proposalSeat: request.proposalSeat } : result;
  need(Buffer.byteLength(JSON.stringify(receipt ?? null)) <= MAX_ARTIFACT_BYTES, 'Review 回执超出2MB限制。');
  if (request.proposalSeat) {
    record.proposalReviewReceipts.push({ proposalSeat: request.proposalSeat, role: request.role, result: structuredClone(receipt ?? null) });
  } else {
    record.reviewReceipts.push(structuredClone(receipt ?? null));
  }
  if (!reviewMatches(receipt, request)) {
    record.ignored.push({ role: request.role, ...(request.proposalSeat ? { proposalSeat: request.proposalSeat } : {}),
      reason: '缺席或旧版本/不匹配的Review不计入放行。' });
    return null;
  }
  need(request.role !== request.selfTest.owner, 'Review 须由其他席位提交。');
  const hasEvidence = reviewHasEvidence(receipt, request.obligations);
  const scope = run && hasEvidence ? findingScopeError(receipt.findings, run, proposal) : '';
  if (scope || !hasEvidence) throw Object.assign(
    new HttpError(409, scope || 'Review 缺少证据。请提交 evidence，并为每个 finding 填写位置、影响及复核条件。'),
    { code: 'meeting_model_invalid_output' });
  if (!explicitScope) return structuredClone(receipt);
  const findings = receipt.findings.map(item => item.kind === 'human_decision' && item.blocking
    && !hasCommittedScopeEvidence(run, item.sourceQuote, findingIds(item, proposal))
    ? { ...item, blocking: false } : item);
  const narrowed = findings.some((item, index) => item !== receipt.findings[index]);
  const passed = narrowed && !findings.some(item => item.blocking) && !unresolvedObligations(receipt, request.obligations).length;
  return structuredClone({ ...receipt, findings, passed: receipt.passed || passed });
}

function replyFailure(error, seat, role) {
  const retryable = error?.code === 'meeting_model_invalid_output' || error?.retryable === true;
  const message = typeof error?.message === 'string' ? error.message : '席位未返回有效回执。';
  return { seat, ...(role ? { role } : {}), message, retryable };
}

function savedNodeReview(reviews, request, { keepRejection = false } = {}) {
  return reviews.find(review => reviewMatches(review, request) && reviewHasEvidence(review, request.obligations)
    && (keepRejection || review.passed === true && !review.findings.some(finding => finding.blocking)
      && !unresolvedObligations(review, request.obligations).length));
}

function recordNodeReview(node, review, obligations) {
  node.reviews.push(review);
  node.blocking.push(...review.findings.filter(finding => finding.blocking).map(finding => ({ ...finding, role: review.role })),
    ...unresolvedObligations(review, obligations));
}

async function collectChecklistReviews({ run, round, executor, timeoutMs, signal, check, record, previous, savedReviews, requestFor }) {
  const node = pendingNode(round), roles = reviewers(node, run);
  // A checklist repair changes a shared artifact. Every seat must get a chance
  // to report defects against this revision before the next revision is chosen.
  const receipts = roles.map(() => ({ reviewReceipts: [], ignored: [] }));
  const requests = roles.map(requestFor);
  const results = await Promise.allSettled(requests.map(async (request, index) => {
    const saved = savedNodeReview(savedReviews, request, { keepRejection: true });
    if (saved) return { review: saved, reused: true };
    const failure = previous?.checklistReviewFailures?.find(item => item.seat === request.role && item.retryable);
    const review = await requestReview({ executor, timeoutMs, signal, check, record: receipts[index], round,
      ...(hasIssueRouting(round) ? { run } : {}), request: { ...request,
        ...(failure ? { retryFeedback: failure.message } : previous?.retryable && !previous.checklistReviewFailures ? { retryFeedback: previous.reason } : {}) } });
    return { review, reused: false };
  }));
  check();
  const failures = [];
  for (const [index, item] of results.entries()) {
    const { role, obligations } = requests[index];
    const receipt = receipts[index];
    record.reviewReceipts.push(...receipt.reviewReceipts);
    record.ignored.push(...receipt.ignored);
    if (item.status === 'rejected' || !item.value.review) {
      failures.push(replyFailure(item.status === 'rejected' ? item.reason : new Error('席位缺少当前版本的有效 Review。'), role));
      continue;
    }
    if (item.value.reused) (record.reusedReviewRoles ??= []).push(role);
    recordNodeReview(node, item.value.review, obligations);
  }
  return failures;
}

function proposalRetryFeedback(previous, seat, role) {
  const failure = previous?.proposalFailures?.find(item => item.seat === seat && item.role === role && item.retryable);
  return failure ? { retryFeedback: failure.message } : {};
}

async function prepareProposals({ run, round, executor, timeoutMs, signal, check, record, attempt, previous }) {
  const seats = specialists(run);
  const proposals = new Map(round.proposals.map(proposal => [proposal.seat, proposal]));
  const confirmedAnswers = (run.clarificationHistory ?? []).flatMap(item => item.answers);
  const routeIssues = hasIssueRouting(round);
  const agenda = routeIssues ? discussionTopics(run).map(({ positions, challenges, ...topic }) => topic) : [];
  const responses = await Promise.allSettled(seats.map(async seat => {
    if (proposals.has(seat)) return proposals.get(seat);
    const result = await bounded(Promise.resolve().then(() => executor.propose({ seat, spec: structuredClone(run.spec),
      source: structuredClone(run.sourceSnapshot), confirmedAnswers: structuredClone(confirmedAnswers),
      ...(routeIssues ? { topics: structuredClone(agenda.filter(item => !seat.startsWith('business:') || seat === `business:${item.requirementId}`)) } : {}),
      binding: structuredClone(round.binding), ...proposalRetryFeedback(previous, seat),
      ...(round.proposalMode ? { proposalMode: round.proposalMode } : {}),
      ...(explicitMeetingScope(run, round) ? { explicitScope: true, clarificationUsed: hasUserClarification(run) } : {}), signal })), timeoutMs, signal);
    check();
    return versionedProposal(result, seat, run, round);
  }));
  check();
  const ready = round.proposals = responses.flatMap(response => response.status === 'fulfilled' ? [response.value] : []);
  const missing = responses.flatMap((result, index) => result.status === 'rejected' ? [replyFailure(result.reason, seats[index])] : []);
  if (missing.length) record.proposalFailures = missing;
  if (routeIssues && missing.length) return { ready, blocked: [], complete: false, phase: 'collecting' };
  const topics = routeIssues ? proposalReviewTopics(run, round) : [];

  await Promise.all(ready.map(async proposal => {
    if (proposal.status === 'passed') return;
    const artifact = routeIssues ? reviewProposalArtifact(proposal, topics, round.decisions) : { proposal: proposalContent(proposal) };
    if (routeIssues) {
      proposal.artifactRevision = contentRevision(artifact);
      proposal.selfTest.artifactRevision = proposal.artifactRevision;
    }
    const pending = proposal.requiredReviewers.filter(role => !proposal.reviews.some(result => result.role === role));
    const reviewed = await Promise.allSettled(pending.map(async role => {
      const obligations = scopedObligations(round, 'proposals', role, proposal.seat);
      const result = await requestReview({ executor, timeoutMs, signal, check, record, round,
        ...(routeIssues ? { run, proposal } : {}),
        request: { role, nodeId: 'proposals', proposalSeat: proposal.seat, artifact, selfTest: proposal.selfTest,
          binding: round.binding, artifactRevision: proposal.artifactRevision, scenario: round.scenario, attempt, obligations,
          ...proposalRetryFeedback(previous, proposal.seat, role),
          ...(routeIssues ? { source: run.sourceSnapshot, confirmedAnswers } : {}) } });
      if (!result) return;
      proposal.reviews.push(result);
      proposal.blocking.push(...[...result.findings.filter(finding => finding.blocking), ...unresolvedObligations(result, obligations)]
        .map(finding => ({ ...finding, role, proposalSeat: proposal.seat })));
    }));
    check();
    for (const [index, result] of reviewed.entries()) if (result.status === 'rejected') {
      (record.proposalFailures ??= []).push(replyFailure(result.reason, proposal.seat, pending[index]));
    }
    proposal.reviews.sort((a, b) => proposal.requiredReviewers.indexOf(a.role) - proposal.requiredReviewers.indexOf(b.role));
    proposal.status = proposal.blocking.length ? 'rejected' : proposal.reviews.length === proposal.requiredReviewers.length ? 'passed' : 'waiting';
  }));
  const complete = missing.length === 0 && ready.every(proposal => proposal.status === 'passed');
  const awaiting = ready.some(proposal => proposal.reviews.length < proposal.requiredReviewers.length);
  return { ready, blocked: ready.flatMap(proposal => proposal.blocking), complete, phase: awaiting ? 'challenging' : 'routing' };
}
async function advanceSingleNode(run, round, input, { executor, timeoutMs, signal, assertAccess }) {
  const node = pendingNode(round);
  const consolidated = isConsolidatedReview(round);
  const recheck = consolidated ? null : stageChecklistRecheck(run);
  need(node && (recheck || !['rejected', 'awaiting_user'].includes(node.status)), '当前节点有阻塞，须用户裁决或实际修订后重审。');
  const captured = binding(run), nodeIndex = round.nodes.indexOf(node), attempt = node.attempts.length + 1;
  const routeIssues = hasIssueRouting(round);
  const previous = node.attempts.at(-1);
  const previousReviews = !recheck && ['waiting', 'awaiting_review'].includes(previous?.status) && previous.selfTest?.passed === true
    && sameBinding(previous.selfTest.binding, captured) ? node.reviews : [];
  const check = () => { assertAccess(); assertCurrent(run, round); need(!signal?.aborted && sameBinding(captured, binding(run)), '旧评审结果已失效，不放行下游。'); };
  check(); need(node.attempts.length < 20, '本节点最多20次离线尝试。');
  if (recheck) {
    const obligations = new Map(round.obligations.map(item => [item.id, item]));
    for (const finding of node.blocking) {
      const obligation = nodeObligation(round, node, finding);
      obligations.set(obligation.id, obligation);
    }
    round.obligations = [...obligations.values()];
  }
  node.reviews = []; node.blocking = [];
  const record = { at: now(), attempt, binding: captured, status: 'authoring', ignored: [], reviewReceipts: [], proposalReviewReceipts: [],
    ...(recheck ? { definitionRecheck: true, legacyDefinitionRecheck: recheck.legacy } : {}),
    ...(recheck?.definitionChanges.length ? { definitionChanges: recheck.definitionChanges, previousArtifactRevision: node.selfTest.artifactRevision } : {}) };
  node.attempts.push(record);
  let artifact;
  try {
    if (node.id === 'baseline') artifact = { source: structuredClone(run.sourceSnapshot), confirmedAnswers: structuredClone(run.clarificationHistory ?? []),
      requirements: structuredClone(run.spec.requirements), sourceRevision: run.sourceRevision, coverage: round.coverage };
    if (node.id === 'proposals') {
      let proposals;
      if (consolidated) {
        proposals = [];
        round.proposals = [];
        round.sourceResolutions = [];
        refreshDiscussion(run, round, 'routing');
      } else if (hasProposalReview(round)) {
        const prepared = await prepareProposals({ run, round, executor, timeoutMs, signal, check, record, attempt, previous });
        node.artifact = { proposals: prepared.ready };
        const needsUser = routeIssues && refreshDiscussion(run, round, prepared.phase);
        if (needsUser && !prepared.complete && round.issues.some(issue => issue.carriedFrom && canAnswerIssue(run, issue))) {
          node.blocking = prepared.blocked;
          node.status = prepared.blocked.length ? 'rejected' : 'awaiting_review';
          round.discussion.phase = 'routing'; round.status = 'awaiting_decision'; record.status = 'awaiting_user'; return;
        }
        if (prepared.blocked.length) {
          node.blocking = prepared.blocked;
          if (!routeIssues || needsUser || prepared.phase === 'routing') {
            if (needsUser) round.discussion.phase = 'routing';
            node.status = 'rejected'; round.status = needsUser ? 'awaiting_decision' : 'blocked';
            record.status = needsUser ? 'awaiting_user' : 'review_rejected'; return;
          }
        }
        if (!prepared.complete) {
          node.status = 'awaiting_review'; round.status = 'waiting'; record.status = 'waiting';
          record.proposalWarnings = record.proposalFailures?.map(item => item.message) ?? [];
          record.reason = record.proposalWarnings[0] ?? '至少一个提案缺少当前版本的必审回执。';
          record.retryable = Boolean(record.proposalFailures?.length && !record.ignored.length
            && record.proposalFailures.every(item => item.retryable));
          return;
        }
        proposals = prepared.ready;
      } else proposals = await Promise.all(specialists(run).map(async seat => {
        const result = await bounded(Promise.resolve().then(() => executor.propose({ seat, spec: structuredClone(run.spec),
          source: structuredClone(run.sourceSnapshot), confirmedAnswers: structuredClone((run.clarificationHistory ?? []).flatMap(round => round.answers)), binding: structuredClone(captured), signal })), timeoutMs, signal);
        check(); need(result?.seat === seat && Array.isArray(result.rules) && result.rules.length, `专业席 ${seat} 缺席或未提交规则。`);
        const expected = run.spec.requirements.filter(r => !seat.startsWith('business:') || seat === `business:${r.id}`);
        need(expected.every(r => result.rules.some(rule => rule.requirementId === r.id && rule.sourceQuote === r.sourceQuote
          && typeof rule.rule === 'string' && rule.rule.trim() && Array.isArray(rule.observable) && rule.observable.length)), `专业席 ${seat} 条款缺少来源或可观察结果。`);
        return { ...result, selfTest: { passed: true, method: '条款来源、覆盖和场景走查', binding: captured, owner: seat, kind: 'offline_fixture' } };
      }));
      round.proposals = structuredClone(proposals);
      const authoritative = sourceTexts(run);
      round.sourceResolutions = consolidated ? [] : proposals.flatMap(proposal => (proposal.sourceResolutions ?? []).map(resolution => {
        need(typeof resolution.sourceQuote === 'string' && resolution.sourceQuote.trim() && authoritative.some(text => text.includes(resolution.sourceQuote))
          && resolution.answer === resolution.sourceQuote && resolution.requirementIds?.length
          && resolution.requirementIds.every(id => run.spec.requirements.some(r => r.id === id))
          && resolution.roles?.length === 1 && resolution.roles[0] === proposal.seat, '来源裁决必须逐字引用原文或已确认答复并绑定受影响条款。');
        return { ...resolution, fromSpecRevision: run.specRevision, at: now() };
      }));
      if (routeIssues) refreshDiscussion(run, round, 'routing');
      else {
        for (const proposal of proposals) for (const issue of proposal.issues ?? []) {
          need(typeof issue.question === 'string' && issue.question.trim() && issue.requirementIds?.length
            && issue.requirementIds.every(id => run.spec.requirements.some(r => r.id === id)) && issue.options?.length >= 2
            && issue.options.every(option => typeof option === 'string' && option.trim()), '专业异议缺少条款、选项或依据。');
        }
        round.issues = collectIssues(round, proposals);
      }
      artifact = { proposals, issues: round.issues,
        ...(routeIssues ? { discussionRevision: contentRevision(round.discussion) } : {}) };
    }
    if (node.id === 'decisions') {
      const open = round.issues.filter(issue => issue.blocking && issue.status !== 'closed');
      artifact = { topics: [...new Set(round.issues.map(issue => issue.topic))], issues: round.issues, decisions: round.decisions, sourceResolutions: round.sourceResolutions ?? [] };
      if (open.length) {
        const canAnswer = !routeIssues || !round.clarificationLimitReached && open.some(issue => canAnswerIssue(run, issue));
        node.artifact = artifact;
        node.status = canAnswer ? 'awaiting_user' : 'rejected'; round.status = canAnswer ? 'awaiting_decision' : 'blocked';
        record.status = canAnswer ? 'awaiting_user' : 'review_rejected';
        if (!canAnswer) record.reason = round.clarificationLimitReached || '此前的业务问题涉及当前规格中缺失的条款，请先恢复条款或更新需求范围。';
        return;
      }
    }
    if (node.id === 'specification') artifact = {
      spec: structuredClone(run.spec), coverage: round.coverage, decisions: round.decisions,
      ...(hasProposalReview(round) ? { proposalEvidence: specificationProposalEvidence(round) } : {}),
    };
    if (node.id === 'checklist') {
      if (hasProposalReview(round) || consolidated) round.featureReviews = featureReviewDefinitions(run, round);
      round.checklist = stageChecklist(run, round, round.featureReviews);
      record.checklistFieldRevisions = Object.fromEntries(round.checklist.map(({ id, ...fields }) => [id,
        Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, contentRevision(value)]))]));
      artifact = { checklist: round.checklist, ...(round.featureReviews ? { featureReviews: round.featureReviews } : {}) };
    }
    if (node.id === 'confirmation') artifact = { specRevision: run.specRevision, priorNodeVersions: round.nodes.slice(0, 5).map(n => ({ id: n.id, revision: n.selfTest?.artifactRevision })),
      decisions: round.decisions, checklistRevision: contentRevision(round.checklist),
      ...(hasProposalReview(round) || consolidated ? { featureReviewRevision: contentRevision(round.featureReviews) } : {}) };
    check(); need(Buffer.byteLength(JSON.stringify(artifact)) <= MAX_ARTIFACT_BYTES, '评审产物超出2MB限制。');
    node.artifact = structuredClone(artifact);
    const artifactRevision = contentRevision(artifact);
    const selfPassed = checkCoverage(run, round.coverage) && round.nodes.slice(0, nodeIndex).every(n => n.status === 'passed')
      && run.spec.requirements.every(r => r.sourceQuote && r.acceptance?.length)
      && (!hasProposalReview(round) || run.spec.requirements.every(hasFormatDefinition))
      && (node.id !== 'checklist' || checkStageChecklist(round));
    node.selfTest = { owner: node.owner, binding: captured, artifactRevision, passed: selfPassed, kind: selfTestKind(round),
      evidence: ['原文与已确认答复引用核对', '需求主责/独立审阅/专业维度覆盖检查', '关键场景、可观察条件与下游承接走查'] };
    record.selfTest = structuredClone(node.selfTest);
    if (!selfPassed) { node.status = 'rejected'; round.status = 'blocked'; record.status = 'self_test_failed'; return; }
    node.status = 'awaiting_review';
    const savedReviews = previous?.selfTest?.artifactRevision === artifactRevision ? previousReviews : [];
    const requestFor = role => ({ role, nodeId: node.id, artifact, selfTest: node.selfTest, binding: captured,
      artifactRevision, scenario: round.scenario, attempt, obligations: scopedObligations(round, node.id, role, undefined),
      ...(consolidated ? { consolidated: true } : {}) });
    const nodeRoles = reviewers(node, run, round);
    if (node.id === 'checklist' && !consolidated) {
      const failures = await collectChecklistReviews({ run, round, executor, timeoutMs, signal, check, record, previous, savedReviews, requestFor });
      if (failures.length) {
        record.checklistReviewFailures = failures;
        record.status = 'waiting'; round.status = 'waiting';
        record.reason = (failures.find(item => !item.retryable) ?? failures[0]).message;
        record.retryable = failures.every(item => item.retryable);
        return;
      }
    } else {
      for (const role of nodeRoles) {
        const request = requestFor(role);
        const saved = savedNodeReview(savedReviews, request);
        if (saved) {
          recordNodeReview(node, saved, request.obligations);
          (record.reusedReviewRoles ??= []).push(role);
          continue;
        }
        const result = await requestReview({ executor, timeoutMs, signal, check, record, round,
          ...(routeIssues ? { run } : {}), request: { ...request,
            ...(previous?.retryable ? { retryFeedback: previous.reason } : {}) } });
        if (!result) { record.status = 'awaiting_review'; round.status = 'waiting'; return; }
        recordNodeReview(node, result, request.obligations);
        if (!result.passed || node.blocking.length) break;
      }
    }
    if (node.blocking.length || node.reviews.some(review => !review.passed)) {
      const needsUser = routeIssues && refreshDiscussion(run, round, 'routing');
      node.status = 'rejected'; round.status = needsUser ? 'awaiting_decision' : 'blocked';
      record.status = needsUser ? 'awaiting_user' : 'review_rejected'; return;
    }
    check(); node.status = 'passed'; record.status = 'passed'; record.finishedAt = now(); round.status = 'in_progress';
    if (routeIssues) refreshDiscussion(run, round, 'routing');
    if (node.id === 'decisions' && round.sourceResolutions?.length) round.status = 'needs_source_revision';
    if (round.nodes.every(node => node.status === 'passed')) { round.bundleRevision = digestBundle(run, round); round.status = 'awaiting_confirmation'; }
  } catch (error) {
    // A missing role or timeout is durable waiting, not a fabricated pass.
    check();
    node.status = 'awaiting_review';
    record.status = 'waiting';
    const failure = replyFailure(error);
    record.reason = failure.message;
    record.retryable = failure.retryable;
    round.status = 'waiting';
  }
}

export async function advanceSpecificationMeeting(run, input, { executor = new OfflineSpecificationRoles(), timeoutMs = 3000, signal, assertAccess = () => {} } = {}) {
  const round = currentMeeting(run); assertCurrent(run, round);
  need(input.roundId === round.id && input.revision === run.specRevision, '评审轮次或版本已变化，请刷新。');
  need(!round.confirmation, '已确认的评审只保留记录。');
  if (!isConsolidatedReview(round)) {
    return advanceSingleNode(run, round, input, { executor, timeoutMs, signal, assertAccess });
  }
  while (pendingNode(round) && ['in_progress', 'waiting'].includes(round.status)) {
    const before = pendingNode(round)?.id;
    await advanceSingleNode(run, round, input, { executor, timeoutMs, signal, assertAccess });
    if (round.status !== 'in_progress' || pendingNode(round)?.id === before) break;
  }
}

export function assertSpecificationMeeting(run, expectedBundle) {
  if (!run.specReview?.required) return;
  const round = currentMeeting(run); assertCurrent(run, round);
  need(round.status === 'awaiting_confirmation' && round.nodes.length === MEETING_NODES.length && checkCoverage(run, round.coverage)
    && !round.issues.some(issue => issue.blocking && issue.status !== 'closed') && round.bundleRevision === digestBundle(run, round), '规格评审尚未通过或联合产物已变化，工程规划继续等待。');
  if (hasProposalReview(round)) {
    const seats = specialists(run);
    const topics = hasIssueRouting(round) ? proposalReviewTopics(run, round) : [];
    need(round.proposals.length === seats.length && seats.every(seat => {
      const proposal = round.proposals.find(item => item.seat === seat);
      if (!proposal || proposal.status !== 'passed' || proposal.blocking.length) return false;
      const authorRevision = contentRevision({ proposal: proposalContent(proposal) });
      if (hasIssueRouting(round) && proposal.authorRevision !== authorRevision) return false;
      const artifactRevision = hasIssueRouting(round) ? contentRevision(reviewProposalArtifact(proposal, topics, round.decisions)) : authorRevision;
      return proposal.artifactRevision === artifactRevision && proposal.selfTest.passed === true
        && proposal.selfTest.owner === seat && proposal.selfTest.artifactRevision === artifactRevision
        && sameBinding(proposal.selfTest.binding, round.binding) && proposalReviewers(seat).every(role => {
          const obligations = scopedObligations(round, 'proposals', role, seat);
          return proposal.reviews.some(receipt => receipt.passed === true && reviewHasEvidence(receipt, obligations)
            && reviewMatches(receipt, { role, nodeId: 'proposals', proposalSeat: seat, artifactRevision, binding: round.binding })
            && !receipt.findings.some(finding => finding.blocking) && !unresolvedObligations(receipt, obligations).length);
        });
    }) && run.spec.requirements.every(hasFormatDefinition)
      && contentRevision(round.featureReviews ?? []) === contentRevision(featureReviewDefinitions(run, round))
      && contentRevision(round.nodes.find(node => node.id === 'specification')?.artifact?.proposalEvidence ?? [])
        === contentRevision(specificationProposalEvidence(round)),
    '专业提案或逐需求 Review 定义缺少同版本证据，不能确认。');
    need(round.obligations.filter(item => item.proposalSeat).every(item =>
      seats.includes(item.proposalSeat) && proposalReviewers(item.proposalSeat).includes(item.role)),
    '有历史提案阻塞尚无同一责任席位复核，须核对修订范围。');
  }
  if (isConsolidatedReview(round)) {
    need(contentRevision(round.featureReviews ?? []) === contentRevision(featureReviewDefinitions(run, round)),
      '逐需求 Review 定义缺少同版本证据，不能确认。');
  }
  if (hasIssueRouting(round)) {
    const reconstructed = { ...round };
    refreshDiscussion(run, reconstructed, 'routing');
    need(contentRevision(reconstructed.discussion) === contentRevision(round.discussion)
      && !round.discussion.awaitingProposals.length && !round.discussion.awaitingReviews.length
      && !round.discussion.routes.some(route => route.blocking && route.status !== 'closed'),
    '尚有议题回执缺失或者分流阻塞未关闭，请先核对本版。');
  }
  for (const [index, node] of round.nodes.entries()) {
    const expected = MEETING_NODES[index];
    const hash = contentRevision(node.artifact);
    need(node.id === expected.id && node.owner === expected.owner && node.status === 'passed' && node.selfTest?.passed === true
      && node.selfTest.owner === expected.owner && sameBinding(node.selfTest.binding, binding(run)) && node.selfTest.artifactRevision === hash
      && reviewers(node, run, round).every(role => node.reviews.some(review => review.role === role && role !== node.owner && review.passed === true
        && review.nodeId === node.id && sameBinding(review.binding, binding(run)) && review.artifactRevision === hash && !review.findings.some(finding => finding.blocking)
        && !unresolvedObligations(review, scopedObligations(round, node.id, role, undefined)).length)),
    `${node.title}的自测、必审席位或同版本Review尚未通过。`);
  }
  if (expectedBundle !== undefined) need(expectedBundle === round.bundleRevision, '确认包版本已变化，请核对规格、纪要和清单后重新确认。');
}
export function specificationMeetingIssue(run) {
  const round = currentMeeting(run);
  if (!round || run.status !== 'awaiting_spec' || !sameBinding(round.binding, binding(run)) || round.status !== 'awaiting_decision'
    || explicitMeetingScope(run, round) && hasUserClarification(run)) return null;
  const qa = round.issues.filter(issue => hasIssueRouting(round) ? canAnswerIssue(run, issue) : issue.blocking && issue.status !== 'closed')
    .map(issue => {
      const { id, requirementIds, question: prompt, options, impact } = issue;
      const roles = issue.roles.map(role => round.seats[role] ?? role);
      const question = `${requirementIds.join('、')} / ${roles.join('、')}：${prompt}\n请选择并原样填写一个选项：\n${options.join('\n')}\n影响：${impact}`;
      return { id, question, prompt, options: [...options], impact, requirementIds: [...requirementIds], roles };
    });
  // Drafts and older clients use the original presentation to identify the issue.
  const id = contentRevision([round.id, round.binding, qa.map(({ id, question }) => ({ id, question }))]);
  return { id, kind: 'specification_meeting', stageId: 'spec', title: '多 Agent 规格评审业务裁决',
    message: '每题选一项。提交后生成新版规格并重新评审。',
    qa, questions: qa.map(row => row.question), answers: run.planningIssueDraft?.id === id ? run.planningIssueDraft.answers ?? {} : {},
    allowQuestions: true, autoExplain: false, canExplain: false, pending: false, canSave: true, canContinue: true };
}
export function prepareMeetingAnswers(run, issue, input) {
  const round = currentMeeting(run); assertCurrent(run, round);
  need(issue.id === input.issueId && typeof input.continue === 'boolean' && input.answers && typeof input.answers === 'object', '议题版本或回答格式不正确。');
  need(Object.keys(input.answers).every(id => issue.qa.some(q => q.id === id)), '包含旧版或未知议题。');
  const decisions = round.issues.filter(item => issue.qa.some(entry => entry.id === item.id)).flatMap(item => {
    const answer = input.answers[item.id]; if (!answer) return [];
    need(typeof answer === 'string' && item.options.includes(answer.trim()), '请原样选择列出的业务选项；新增范围须先走需求变更。', 400);
    return [{ issueId: item.id, topic: item.topic, requirementIds: item.requirementIds, question: item.question, answer: answer.trim(),
      roles: item.roles, fromSpecRevision: run.specRevision, basis: '用户明确裁决', at: now() }];
  });
  need(decisions.length > 0 && (!input.continue || decisions.length === issue.qa.length), '请回答全部阻塞议题再继续。', 400);
  return decisions;
}
export function meetingArtifacts(run) {
  const round = currentMeeting(run); if (!round) return [];
  const reviewed = round.nodes.find(node => node.id === 'specification');
  return [{ name: 'spec-review-minutes.json', title: '规格评审会议纪要', content: JSON.stringify({ kind: round.kind,
    rounds: run.specReview.rounds, currentRoundId: round.id, ...(run.specReview.repairAttempts ? { repairAttempts: run.specReview.repairAttempts } : {}) }, null, 2) },
  { name: 'stage-review-checklist.json', title: '阶段验收与Review清单', content: JSON.stringify({ definitionOnly: true,
    binding: round.binding, bundleRevision: round.bundleRevision, confirmation: round.confirmation,
    checklist: round.checklist ?? [], featureReviews: round.featureReviews ?? [] }, null, 2) },
  { name: 'reviewed-design-specification.json', title: '设计规格同版评审证据', content: JSON.stringify({
    kind: round.kind, state: round.status, current: sameBinding(round.binding, binding(run)), binding: round.binding,
    bundleRevision: round.bundleRevision, confirmation: round.confirmation, artifactRevision: reviewed?.selfTest?.artifactRevision ?? null,
    specification: reviewed?.artifact ?? null, selfTest: reviewed?.selfTest ?? null, reviews: reviewed?.reviews ?? [],
  }, null, 2) }];
}

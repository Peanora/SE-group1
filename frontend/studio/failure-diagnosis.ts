import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { stageName } from './ExecutionFlowChart';
import type {
  AttemptIssue,
  AutomaticDeliveryStatus,
  BugLifecycleRecord,
  DiagnosticItem,
  NodeReviewSeats,
  NodeTestSuite,
  NodeTrace,
  RunArtifact,
  RunRecord,
} from './types';

export type FailureErrorKind =
  | 'token_budget' | 'call_budget' | 'timeout' | 'max_attempts' | 'operator_cancelled'
  | 'archive_verification' | 'test_failure' | 'review_blocking' | 'design_review' | 'runtime_error';

export interface ParsedFailureReason {
  kind: FailureErrorKind;
  badge: string;
  headline: string;
  detail: string;
  rawError: string | null;
  hasExpandableRaw: boolean;
  tone: 'halt' | 'blocking';
  budgetMetrics?: { used: number; limit: number; overage: number; unit: 'tokens' | 'calls' } | null;
}

export interface PassedEvidenceItem {
  stageId: string;
  label: string;
  summary: string;
  isHistoricalRound: boolean;
  round: number | null;
}

export interface ReviewTimelineItem {
  stageId: string;
  routing: string;
  routingLabel: string;
  verdict: string;
  openBlockingIssues: number;
  summary: string;
  isPriorRound: boolean;
  topIssues: string[];
  advisoryIssues: string[];
}

export interface PrimaryActionPlan {
  kind: 'retry_archive' | 'retry_node' | 'resume_checkpoint' | 'none';
  nodeId: string | null;
  label: string;
  scopeHint: string;
  blastRadius: string[];
  archiveOnly: boolean;
  caution?: string;
  disabledReason?: string;
}

export interface RoundSummary {
  archivedAttempts: number;
  observedVerificationRound: number;
  inProgressOrInterrupted: boolean;
  headline: string;
  detail: string;
}

export interface MissingEvidenceItem {
  id: string;
  label: string;
}

export interface RunDiagnosisModel {
  isTerminalIssue: boolean;
  status: string;
  primaryStageId: string;
  primaryStageLabel: string;
  primaryRound: number | null;
  reason: ParsedFailureReason;
  passedEvidence: PassedEvidenceItem[];
  reviewStep: ReviewTimelineItem | null;
  missingEvidence: MissingEvidenceItem[];
  extraDiagnostics: DiagnosticItem[];
  primaryAction: PrimaryActionPlan;
  rounds: RoundSummary;
  staleTestNodeIds: Set<string>;
}

const STAGE_ORDER = [
  'intake', 'meeting', 'spec', 'planning', 'design_review',
  'coding', 'api_test', 'e2e_test', 'review', 'release',
] as const;
const APPENDIX_NAMES = new Set([
  'appendix-requirements-design.md',
  'appendix-verification-rtm.md',
  'appendix-review-metrics.md',
]);
const BARE_RULE_ID_RE = /^[a-z0-9_./:@-]+$/iu;

type RawReviewIssue = AttemptIssue & { level?: string };

export function stagePhrase(stageId: string): string {
  return stageId === 'e2e_test' ? '端到端测试' : stageName(stageId);
}

function downstreamStages(stageId: string): string[] {
  const idx = STAGE_ORDER.indexOf(stageId as (typeof STAGE_ORDER)[number]);
  return idx > 0 ? STAGE_ORDER.slice(idx + 1) : [];
}

function parseTimestamp(iso: string | null | undefined): number {
  const ts = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ts) ? ts : 0;
}

function getTraces(run: RunRecord, ad: AutomaticDeliveryStatus | null): Record<string, NodeTrace> {
  return ad?.nodeTraces ?? run.nodeTraces ?? {};
}

function normalizePhaseToStage(phase: string | null | undefined, traces: Record<string, NodeTrace>): string | null {
  if (!phase) return null;
  if (phase === 'verifying_archive') return 'release';
  if (phase === 'quality_gate' || phase === 'acceptance') {
    for (const id of ['review', 'e2e_test', 'api_test']) if (traces[id]?.status === 'failed') return id;
  }
  return traces[phase] || (STAGE_ORDER as readonly string[]).includes(phase) ? phase : null;
}

function hasMostlyAsciiText(text: string): boolean {
  if (!text) return false;
  const ascii = (text.match(/[A-Za-z0-9]/gu) ?? []).length;
  const cjk = (text.match(/[\u4e00-\u9fff]/gu) ?? []).length;
  return ascii >= 12 && ascii > cjk * 2;
}

function normalizeIssueKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[。.!！;；]+$/u, '');
}

function makeReason(
  kind: FailureErrorKind,
  badge: string,
  headline: string,
  detail: string,
  opts: Partial<Pick<ParsedFailureReason, 'rawError' | 'hasExpandableRaw' | 'tone' | 'budgetMetrics'>> = {},
): ParsedFailureReason {
  return {
    kind, badge, headline, detail,
    rawError: opts.rawError ?? null,
    hasExpandableRaw: opts.hasExpandableRaw ?? false,
    tone: opts.tone ?? 'blocking',
    budgetMetrics: opts.budgetMetrics ?? null,
  };
}

function noAction(disabledReason?: string): PrimaryActionPlan {
  return { kind: 'none', nodeId: null, label: '', scopeHint: '', blastRadius: [], archiveOnly: false, ...(disabledReason ? { disabledReason } : {}) };
}

export function isStaleTestSuite(node: NodeTrace | null | undefined): boolean {
  if (!node?.testSuite) return false;
  if (typeof node.testSuiteCurrent === 'boolean') return !node.testSuiteCurrent;
  if (node.status !== 'failed') return false;
  return !node.testSuite.skipped && !hasRealTestFailure(node.testSuite) && (node.testSuite.passed ?? 0) > 0;
}

export function hasRealTestFailure(suite: NodeTestSuite | null | undefined): boolean {
  return Boolean(suite && !suite.skipped && ((suite.failed ?? 0) > 0 || suite.failures?.length));
}

export function routingLabel(routing: string | null | undefined): string {
  if (routing === 'reverify_same_candidate') return '同候选补测';
  if (routing === 'rework_code') return '返回代码修改';
  if (routing === 'accepted') return '审查放行';
  if (routing === 'stalled') return '补测未收敛';
  return routing ? `裁决：${routing}` : '审查拦截';
}

export function isRetryableNodeForRun(nodeId: string, run: RunRecord, ad: AutomaticDeliveryStatus | null): boolean {
  const status = ad?.status ?? run.automaticDelivery?.status ?? run.status ?? 'idle';
  if (!['failed', 'paused', 'interrupted', 'interrupted_recoverable', 'stopped'].includes(status)) return false;
  if (ad?.engine !== 'agentic' && run.executionMode !== 'brownfield') return false;

  const traces = getTraces(run, ad);
  const trace = traces[nodeId];
  if (!trace || trace.status === 'pending' || trace.status === 'skipped') return false;
  if (run.executionMode === 'brownfield') return nodeId !== 'release' || traces.review?.status === 'passed';

  // Match backend checkpoint.mjs rewindExecution prerequisites strictly
  const codingPassed = traces.coding?.status === 'passed';
  const apiSuite = traces.api_test?.testSuite;
  const apiReady = traces.api_test?.status === 'passed' || Boolean(apiSuite && !apiSuite.skipped && (apiSuite.passed ?? 0) > 0);
  const e2eReady = traces.e2e_test?.status === 'passed' || Boolean(traces.e2e_test?.testSuite && !traces.e2e_test.testSuite.skipped);

  if (nodeId === 'release') {
    return Boolean(ad?.canRetryArchiveVerification || (traces.review?.status === 'passed' && traces.review?.reviewSeats?.routing === 'accepted'));
  }
  if (nodeId === 'review') return codingPassed && apiReady && e2eReady && traces.e2e_test?.status !== 'failed';
  if (nodeId === 'e2e_test') return codingPassed && apiReady;
  if (nodeId === 'api_test') return codingPassed;
  return true;
}

export function hasFormalAppendices(artifacts: RunArtifact[] | null | undefined): boolean {
  return (artifacts ?? []).some(a => !a.versionOf && (a.tier === 'appendix' || APPENDIX_NAMES.has(a.name)));
}

export function summarizeRunRounds(run: RunRecord, ad: AutomaticDeliveryStatus | null): RoundSummary {
  const status = ad?.status ?? run.automaticDelivery?.status ?? run.status ?? 'idle';
  const traces = getTraces(run, ad);
  const archivedAttempts = ad?.attempts?.length ?? 0;
  const verifyNodes = ['api_test', 'e2e_test', 'review'].map(id => traces[id]).filter((t): t is NodeTrace => Boolean(t));

  let observed = 0;
  for (const node of verifyNodes) {
    if (node.attempt > observed) observed = node.attempt;
    else if (observed === 0 && (node.status !== 'pending' && node.status !== 'skipped' || node.testSuite || node.reviewSeats)) observed = 1;
  }
  const progressAttempt = ad?.progress?.attempt ?? 0;
  if (progressAttempt > observed && verifyNodes.some(n => n.status !== 'pending')) observed = progressAttempt;

  const isFailedOrStopped = ['failed', 'stopped', 'interrupted'].includes(status);
  const isRunning = ['running', 'queued', 'stop_requested'].includes(status);
  const unarchived = observed > archivedAttempts;

  if (archivedAttempts > 0 && !unarchived) {
    return { archivedAttempts, observedVerificationRound: observed, inProgressOrInterrupted: false, headline: `${archivedAttempts} 轮`, detail: `已归档 ${archivedAttempts} 轮独立验收` };
  }
  if (archivedAttempts > 0) {
    return {
      archivedAttempts, observedVerificationRound: observed, inProgressOrInterrupted: true,
      headline: `${archivedAttempts} 轮已归档`,
      detail: isFailedOrStopped ? `第 ${observed} 轮中断未归档` : `第 ${observed} 轮进行中`,
    };
  }
  if (observed > 0) {
    return {
      archivedAttempts: 0, observedVerificationRound: observed, inProgressOrInterrupted: true,
      headline: isFailedOrStopped ? `第 ${observed} 轮未归档` : isRunning ? `第 ${observed} 轮进行中` : `第 ${observed} 轮`,
      detail: isFailedOrStopped ? '已执行验收节点，中断前尚未完成轮次归档' : '本轮验收尚未完成封账',
    };
  }
  const codingStarted = Boolean(traces.coding && traces.coding.status !== 'pending');
  return {
    archivedAttempts: 0, observedVerificationRound: 0, inProgressOrInterrupted: false,
    headline: codingStarted ? '未进入验收' : '0 轮',
    detail: codingStarted ? '尚无独立验收轮次记录' : '尚未开始验收执行',
  };
}

function resolvePrimaryStageId(run: RunRecord, ad: AutomaticDeliveryStatus | null, diagnostics: DiagnosticItem[]): string {
  const traces = getTraces(run, ad);
  const failedTraces = Object.values(traces).filter(t => t.status === 'failed');
  const rawError = String(ad?.error ?? '').trim();

  if (ad?.releaseVerification?.status === 'checks_failed' || traces.release?.status === 'failed') return 'release';

  const phaseStage = normalizePhaseToStage(ad?.phase ?? run.currentNodeId, traces);
  if (phaseStage && traces[phaseStage]?.status === 'failed') return phaseStage;

  if (rawError) {
    const matched = failedTraces.find(t => t.summary && (t.summary.includes(rawError) || rawError.includes(t.summary)));
    if (matched) return matched.nodeId;
  }

  if (failedTraces.length > 1) {
    const reviewFailed = failedTraces.find(t => t.nodeId === 'review');
    const testFailed = failedTraces.find(t => t.nodeId === 'e2e_test' || t.nodeId === 'api_test');
    if (reviewFailed?.reviewSeats?.routing === 'reverify_same_candidate' && testFailed) {
      const reviewTs = Math.max(parseTimestamp(reviewFailed.finishedAt), parseTimestamp(reviewFailed.startedAt));
      const testTs = Math.max(parseTimestamp(testFailed.finishedAt), parseTimestamp(testFailed.startedAt));
      if (testTs >= reviewTs || (testFailed.attempt ?? 0) >= (reviewFailed.attempt ?? 0)) return testFailed.nodeId;
    }
    const sorted = [...failedTraces].sort((a, b) =>
      (Math.max(parseTimestamp(b.finishedAt), parseTimestamp(b.startedAt)) - Math.max(parseTimestamp(a.finishedAt), parseTimestamp(a.startedAt)))
      || ((b.attempt ?? 0) - (a.attempt ?? 0))
      || (STAGE_ORDER.indexOf(b.nodeId as (typeof STAGE_ORDER)[number]) - STAGE_ORDER.indexOf(a.nodeId as (typeof STAGE_ORDER)[number])),
    );
    return sorted[0].nodeId;
  }
  return failedTraces[0]?.nodeId ?? phaseStage ?? diagnostics[0]?.stageId ?? 'coding';
}

function collectRawError(run: RunRecord, ad: AutomaticDeliveryStatus | null, primaryTrace: NodeTrace | null, diagnostics: DiagnosticItem[]): string {
  const candidates = [
    ad?.error,
    ad?.releaseVerification?.status === 'checks_failed' ? ad.releaseVerification.error : null,
    primaryTrace?.status === 'failed' ? primaryTrace.summary : null,
    diagnostics[0]?.actual,
    [...(run.events ?? [])].reverse().find(e => e.level === 'error')?.message,
  ];
  for (const candidate of candidates) {
    const clean = safeTrace(candidate ?? '').trim();
    if (clean) return clean;
  }
  return '';
}

export function parseFailureReason({
  status, primaryStageId, primaryTrace, rawError, diagnostics, releaseVerificationError,
}: {
  status: string;
  primaryStageId: string;
  primaryTrace: NodeTrace | null;
  rawError: string;
  diagnostics: DiagnosticItem[];
  releaseVerificationError?: string | null;
}): ParsedFailureReason {
  const phrase = stagePhrase(primaryStageId);
  const cleanRaw = safeTrace(rawError).trim();

  if (status === 'stopped') {
    const ascii = hasMostlyAsciiText(cleanRaw);
    return makeReason('operator_cancelled', '人工停止', `${phrase}已由人工停止`,
      cleanRaw && !ascii ? cleanRaw : '已完成阶段的检查点与过程记录已保留。',
      { rawError: cleanRaw || null, hasExpandableRaw: Boolean(cleanRaw && ascii), tone: 'halt' });
  }

  const tokenMatch = cleanRaw.match(/Exceeded delivery input token budget\s*\((\d+)\s*>\s*(\d+)\)/iu);
  if (tokenMatch) {
    const used = Number(tokenMatch[1]);
    const limit = Number(tokenMatch[2]);
    const isTestStage = primaryStageId === 'api_test' || primaryStageId === 'e2e_test';
    return makeReason('token_budget', '预算上限', `输入 Token 达到上限，${phrase}已中止`,
      isTestStage ? '本次运行的输入预算不足以继续测试，本轮未产出新测试结果。' : '本次运行的输入预算不足以继续执行。',
      { rawError: cleanRaw, hasExpandableRaw: true, tone: 'halt', budgetMetrics: { used, limit, overage: Math.max(0, used - limit), unit: 'tokens' } });
  }

  const callMatch = cleanRaw.match(/Exceeded delivery call budget\s*\((\d+)\)/iu);
  if (callMatch) {
    const limit = Number(callMatch[1]);
    return makeReason('call_budget', '调用上限', `模型调用达到上限，${phrase}已中止`,
      '本轮模型调用总次数已达上限，系统已中止后续调用。',
      { rawError: cleanRaw, hasExpandableRaw: true, tone: 'halt', budgetMetrics: { used: limit, limit, overage: 0, unit: 'calls' } });
  }

  if (/delivery_timeout|timed?\s*out/iu.test(cleanRaw)) {
    return makeReason('timeout', '运行超时', `${phrase}运行超时，执行已中止`,
      '单轮耗时达到预设上限，已完成阶段与日志已保留。',
      { rawError: cleanRaw, hasExpandableRaw: Boolean(cleanRaw), tone: 'halt' });
  }

  const maxAttemptMatch = cleanRaw.match(/Reached max coding attempts\s*\((\d+)\)/iu);
  if (maxAttemptMatch) {
    return makeReason('max_attempts', '返工达上限', `经过 ${Number(maxAttemptMatch[1])} 轮返工仍未全部通过`,
      '已达到最大编码返工轮次，需结合审查与测试结论调整后再继续。',
      { rawError: cleanRaw, hasExpandableRaw: true });
  }

  if (primaryStageId === 'release' && (releaseVerificationError || diagnostics.some(d => d.attribution === 'archive_verification'))) {
    const detail = safeTrace(releaseVerificationError || cleanRaw || '交付包冷启动或双套件复验未通过。');
    const raw = cleanRaw || detail;
    return makeReason('archive_verification', '复验未通过', '交付包空目录复验未通过',
      hasMostlyAsciiText(detail) ? '交付 ZIP 解包后冷启动或复验测试未通过，可展开原始报错查看。' : detail,
      { rawError: raw, hasExpandableRaw: hasMostlyAsciiText(raw) });
  }

  if (!isStaleTestSuite(primaryTrace) && hasRealTestFailure(primaryTrace?.testSuite)) {
    const suite = primaryTrace!.testSuite!;
    const firstFail = suite.failures?.[0];
    const failCount = Math.max(suite.failed ?? 0, suite.failures?.length ?? 0);
    const detail = firstFail ? `首条失败用例：${safeTrace(firstFail.name)}。` : `本轮共 ${failCount} 条用例失败，请查看下方测试详情。`;
    const rawDetail = firstFail?.message ? safeTrace(firstFail.message) : cleanRaw;
    return makeReason('test_failure', '用例未通过', `${phrase}有 ${failCount} 条用例未通过`, detail,
      { rawError: rawDetail || null, hasExpandableRaw: Boolean(rawDetail && (hasMostlyAsciiText(rawDetail) || rawDetail !== detail)) });
  }

  if (primaryStageId === 'design_review') {
    const detail = safeTrace(diagnostics.find(d => d.stageId === 'design_review')?.actual || primaryTrace?.summary || cleanRaw || '前置设计评审存在未解决阻塞项。');
    return makeReason('design_review', '设计阻塞', '前置设计评审未通过', detail,
      { rawError: cleanRaw && cleanRaw !== detail ? cleanRaw : null, hasExpandableRaw: Boolean(cleanRaw && hasMostlyAsciiText(cleanRaw)) });
  }

  if (primaryStageId === 'review' && primaryTrace?.reviewSeats && primaryTrace.reviewSeats.verdict !== 'pass') {
    const rev = primaryTrace.reviewSeats;
    const detail = `审查裁决为${routingLabel(rev.routing)}，请先处理下方阻塞问题。`;
    return makeReason('review_blocking', '审查阻塞', `代码审查存在 ${rev.openBlockingIssues} 项阻塞问题`, detail,
      { rawError: cleanRaw && cleanRaw !== detail ? cleanRaw : null, hasExpandableRaw: Boolean(cleanRaw && hasMostlyAsciiText(cleanRaw)) });
  }

  const ascii = hasMostlyAsciiText(cleanRaw);
  return makeReason('runtime_error', '执行中断', `${phrase}执行中断`,
    cleanRaw ? (ascii ? `${phrase}返回运行错误，可展开下方原始报错查看详情。` : cleanRaw) : `${phrase}未通过，请查看节点执行日志确认原因。`,
    { rawError: cleanRaw || null, hasExpandableRaw: Boolean(cleanRaw && ascii) });
}

function isAdvisoryIssue(issue: RawReviewIssue, seatBlockingCount?: number): boolean {
  const sev = String(issue.severity ?? '').toLowerCase();
  if (sev === 'advisory' || sev === 'warning' || sev === 'info' || sev === 'minor') return true;
  if (sev === 'blocking' || sev === 'error') return false;
  const level = String(issue.level ?? '').toLowerCase();
  if (level === 'minor' || level === 'detail' || level === 'advisory' || level === 'warn') return true;
  if (level === 'blocking') return false;
  return issue.category === 'documentation_evidence' || String(issue.sev ?? '').toLowerCase() === 'sev3' || seatBlockingCount === 0;
}

function formatIssueDescription(issue: { title?: string; detail?: string; symptom?: string; target?: string; key?: string; rootCause?: string }): string {
  const title = safeTrace(issue.title ?? '').trim();
  const detail = safeTrace(issue.detail ?? '').trim();
  const symptom = safeTrace(issue.symptom ?? '').trim();
  const target = safeTrace(issue.target ?? '').trim();
  const key = safeTrace(issue.key ?? '').trim();
  const rootCause = safeTrace(issue.rootCause ?? '').trim();

  const isBareRuleId = Boolean(title && (BARE_RULE_ID_RE.test(title) || (key && title === key) || (rootCause && title === rootCause && BARE_RULE_ID_RE.test(title))));
  const text = (isBareRuleId && (detail || symptom)) ? (detail || symptom) : (title || symptom || detail);
  if (!text) return '';
  return target && !text.includes(target) && (isBareRuleId || text.length < 36) ? `${target}：${text}` : text;
}

function pushUniqueText(list: string[], seen: Set<string>, text: string, key?: string) {
  const norm = normalizeIssueKey(text);
  const keyNorm = key ? `key:${key.trim().toLowerCase()}` : '';
  if (!norm || seen.has(norm) || (keyNorm && seen.has(keyNorm))) return;
  seen.add(norm);
  if (keyNorm) seen.add(keyNorm);
  list.push(text);
}

function extractReviewStep(traces: Record<string, NodeTrace>, primaryStageId: string): ReviewTimelineItem | null {
  const reviewTrace = traces.review;
  const seats: NodeReviewSeats | null | undefined = reviewTrace?.reviewSeats;
  if (!reviewTrace || !seats || (seats.verdict === 'pass' && primaryStageId === 'release')) return null;

  const isPriorRound = primaryStageId !== 'review' && (
    seats.routing === 'reverify_same_candidate' || seats.routing === 'rework_code' || reviewTrace.status === 'failed'
  );
  const blockingSeen = new Set<string>();
  const advisorySeen = new Set<string>();
  const blockingIssues: string[] = [];
  const advisoryIssues: string[] = [];

  for (const seat of seats.seats ?? []) {
    for (const raw of (seat.issues ?? []) as RawReviewIssue[]) {
      const desc = formatIssueDescription(raw);
      if (!desc) continue;
      if (isAdvisoryIssue(raw, seat.blockingCount)) pushUniqueText(advisoryIssues, advisorySeen, desc, raw.key);
      else pushUniqueText(blockingIssues, blockingSeen, desc, raw.key);
    }
  }
  if (blockingIssues.length === 0 && seats.openBlockingIssues > 0 && seats.bugTracker?.length) {
    for (const bug of seats.bugTracker as (BugLifecycleRecord & { level?: string })[]) {
      if (bug.status === 'closed' || bug.status === 'resolved' || isAdvisoryIssue(bug)) continue;
      const desc = formatIssueDescription(bug);
      if (desc) pushUniqueText(blockingIssues, blockingSeen, desc, bug.key);
    }
  }

  const cleanAdvisories = advisoryIssues.filter(text => !blockingSeen.has(normalizeIssueKey(text)));
  const seatSummary = (seats.seats ?? []).map(s => safeTrace(s.summary)).filter(Boolean)[0] || '';
  const summary = seats.routing === 'reverify_same_candidate'
    ? `未发现代码阻塞缺陷，需针对 ${seats.openBlockingIssues} 项验证缺口补测。`
    : seats.routing === 'rework_code'
      ? `发现 ${seats.openBlockingIssues} 项阻塞问题，需修改代码后复验。`
      : seatSummary || `独立审查未放行（阻塞 ${seats.openBlockingIssues} 项）。`;

  return {
    stageId: 'review', routing: seats.routing, routingLabel: routingLabel(seats.routing),
    verdict: seats.verdict, openBlockingIssues: seats.openBlockingIssues,
    summary, isPriorRound, topIssues: blockingIssues, advisoryIssues: cleanAdvisories,
  };
}

function collectPassedEvidence(run: RunRecord, ad: AutomaticDeliveryStatus | null, primaryStageId: string, reviewStep: ReviewTimelineItem | null): PassedEvidenceItem[] {
  const traces = getTraces(run, ad);
  const items: PassedEvidenceItem[] = [];
  const isReverify = Boolean(reviewStep?.isPriorRound && reviewStep.routing === 'reverify_same_candidate');

  const coding = traces.coding;
  if (coding?.status === 'passed') {
    const tasks = Object.values(ad?.taskStatuses ?? run.taskStatuses ?? {});
    const passedTasks = tasks.filter(t => t.status === 'passed').length;
    const selfCheck = ad?.attempts?.at(-1)?.selfCheck;
    const suite = coding.testSuite;
    const summary = suite && suite.passed > 0 && suite.failed === 0
      ? `自测 ${suite.passed}/${suite.passed}`
      : selfCheck?.ok && selfCheck.testsPassed > 0
        ? `自测 ${selfCheck.testsPassed}/${selfCheck.testsPassed}`
        : tasks.length > 0 && passedTasks > 0 ? `任务 ${passedTasks}/${tasks.length}` : '已通过自检';
    items.push({ stageId: 'coding', label: stageName('coding'), summary, isHistoricalRound: false, round: coding.attempt > 0 ? coding.attempt : null });
  }

  for (const stageId of ['api_test', 'e2e_test'] as const) {
    const node = traces[stageId];
    const suite = node?.testSuite;
    if (!node || !suite || suite.skipped || suite.passed <= 0 || hasRealTestFailure(suite)) continue;
    const denom = suite.passed + (suite.notRun ?? 0);
    items.push({
      stageId, label: stageName(stageId),
      summary: `${suite.passed}/${denom > 0 ? denom : suite.passed} 通过`,
      isHistoricalRound: isReverify || isStaleTestSuite(node),
      round: node.testSuiteAttempt ?? (isStaleTestSuite(node) && node.attempt > 1 ? node.attempt - 1 : (node.attempt > 0 ? node.attempt : null)),
    });
  }

  if (primaryStageId === 'release' && traces.review?.status === 'passed') {
    items.push({ stageId: 'review', label: stageName('review'), summary: '0 项阻塞', isHistoricalRound: false, round: traces.review.attempt > 0 ? traces.review.attempt : null });
  }
  return items;
}

function collectMissingEvidence(run: RunRecord, ad: AutomaticDeliveryStatus | null, primaryStageId: string, primaryTrace: NodeTrace | null, rounds: RoundSummary): MissingEvidenceItem[] {
  const missing: MissingEvidenceItem[] = [];
  if (isStaleTestSuite(primaryTrace)) missing.push({ id: 'current_test_result', label: `本轮${stagePhrase(primaryStageId)}尚未产出新测试结果` });
  if (rounds.archivedAttempts === 0 && rounds.observedVerificationRound > 0) missing.push({ id: 'attempts_empty', label: '本轮验收尚未完成轮次归档' });
  if (!hasFormalAppendices(run.artifacts)) missing.push({ id: 'appendices_missing', label: '专题附录未生成' });
  if (primaryStageId !== 'release' && !ad?.releaseVerification) missing.push({ id: 'release_verification', label: '交付包冷启动复验未执行' });
  return missing;
}

function resolvePrimaryAction(run: RunRecord, ad: AutomaticDeliveryStatus | null, primaryStageId: string, reason: ParsedFailureReason, diagnostics: DiagnosticItem[]): PrimaryActionPlan {
  const status = ad?.status ?? run.automaticDelivery?.status ?? run.status ?? 'idle';

  if (status === 'paused' || status === 'interrupted_recoverable') {
    return { kind: 'resume_checkpoint', nodeId: primaryStageId, label: '从断点恢复', scopeHint: '从最近检查点继续执行。', blastRadius: [], archiveOnly: false };
  }
  if (ad?.canRetryArchiveVerification) {
    return { kind: 'retry_archive', nodeId: 'release', label: '重新复验 ZIP（不调模型）', scopeHint: '保留已通过审查的候选代码，仅重新解包并冷启动复验。', blastRadius: [], archiveOnly: true };
  }
  if (ad?.engine !== 'agentic' && run.executionMode !== 'brownfield') return noAction('当前引擎不支持节点级续跑，可在顶部发起新运行。');
  if (reason.kind === 'call_budget') return noAction('本轮模型调用总次数已达上限，同运行续跑会继续命中限制；请查看日志后在顶部发起新运行。');

  const candidates = [
    ...(reason.kind === 'token_budget' || reason.kind === 'timeout' || reason.kind === 'operator_cancelled' ? [primaryStageId] : []),
    ...(diagnostics[0]?.recommendedRetryNode ? [diagnostics[0].recommendedRetryNode] : []),
    primaryStageId, 'api_test', 'coding',
  ];
  const validNode = [...new Set(candidates.filter(Boolean))].find(id => isRetryableNodeForRun(id, run, ad)) ?? null;
  if (!validNode) return noAction('当前无可用前置检查点，请在顶部发起新运行。');

  const archiveOnly = validNode === 'release' && run.executionMode !== 'brownfield';
  return {
    kind: 'retry_node',
    nodeId: validNode,
    label: archiveOnly ? '重新打包并复验' : `从「${stageName(validNode)}」继续重试`,
    scopeHint: archiveOnly ? '保留已通过审查的候选与测试，重新打包并复验，不调用模型。' : `保留「${stageName(validNode)}」之前已通过阶段，仅重跑本节点及下游。`,
    blastRadius: downstreamStages(validNode),
    archiveOnly,
    caution: reason.kind === 'token_budget'
      ? '重试会沿用已累计输入 Token。请先核对用量，预算不足时可缩小需求后发起新运行。'
      : undefined,
  };
}

export function analyzeRunDiagnosis(run: RunRecord, ad: AutomaticDeliveryStatus | null, diagnostics: DiagnosticItem[]): RunDiagnosisModel {
  const status = ad?.status ?? run.automaticDelivery?.status ?? run.status ?? 'idle';
  const isTerminalIssue = ['failed', 'stopped', 'interrupted'].includes(status);
  const traces = getTraces(run, ad);
  const rounds = summarizeRunRounds(run, ad);
  const primaryStageId = resolvePrimaryStageId(run, ad, diagnostics);
  const primaryTrace = traces[primaryStageId] ?? null;
  const rawError = collectRawError(run, ad, primaryTrace, diagnostics);
  const staleTestNodeIds = new Set(Object.values(traces).filter(isStaleTestSuite).map(t => t.nodeId));

  const reason = parseFailureReason({
    status, primaryStageId, primaryTrace, rawError, diagnostics,
    releaseVerificationError: ad?.releaseVerification?.status === 'checks_failed' ? ad.releaseVerification.error : null,
  });

  const reviewStep = extractReviewStep(traces, primaryStageId);
  const passedEvidence = collectPassedEvidence(run, ad, primaryStageId, reviewStep);
  const missingEvidence = isTerminalIssue ? collectMissingEvidence(run, ad, primaryStageId, primaryTrace, rounds) : [];

  const primaryErrorNorm = rawError.toLowerCase();
  const reviewIssueKeys = new Set([...(reviewStep?.topIssues ?? []), ...(reviewStep?.advisoryIssues ?? [])].map(normalizeIssueKey));
  const extraDiagnostics = diagnostics.filter((item, idx) => {
    const actualNorm = safeTrace(item.actual).trim().toLowerCase();
    const titleNorm = normalizeIssueKey(safeTrace(item.title));
    if (idx === 0 && item.stageId === primaryStageId && (!actualNorm || actualNorm === primaryErrorNorm || primaryErrorNorm.includes(actualNorm))) return false;
    if (reviewStep && item.stageId === 'review') {
      if (item.attribution === 'stage_failure') return false;
      if (titleNorm && [...reviewIssueKeys].some(k => titleNorm.includes(k) || k.includes(titleNorm))) return false;
    }
    return !(item.stageId === primaryStageId && actualNorm && actualNorm === primaryErrorNorm);
  });

  return {
    isTerminalIssue,
    status,
    primaryStageId,
    primaryStageLabel: stageName(primaryStageId),
    primaryRound: primaryTrace && primaryTrace.attempt > 0 ? primaryTrace.attempt : null,
    reason,
    passedEvidence,
    reviewStep,
    missingEvidence,
    extraDiagnostics,
    primaryAction: isTerminalIssue ? resolvePrimaryAction(run, ad, primaryStageId, reason, diagnostics) : noAction(),
    rounds,
    staleTestNodeIds,
  };
}

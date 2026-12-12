import { runReviewSeat } from '../review/seats.mjs';
import { buildReviewScope } from '../review/scope.mjs';
import { readReviewKnowledge, recordReviewKnowledge } from '../review/knowledge.mjs';
import { computeProcessReviewMetrics } from '../review/metrics.mjs';
import { lintGeneratedCode } from '../review/eslint.mjs';
const reviewSnapshots = new WeakMap();
import { appendLintFindings } from '../review/issues.mjs';
import { decideReview, reviewIssueKey } from '../review/decision.mjs';
import { markBugTrackerResolvedForRework, updateBugTracker } from '../review/lifecycle.mjs';
export { markBugTrackerResolvedForRework, updateBugTracker };
import { summarizeReceipts } from '../llm.mjs';
import { REVIEW_SEATS, buildReviewSourceContext } from '../prompts/review.mjs';
import { runStaticAudit } from '../static-audit.mjs';
import { ACCEPTANCE_POLICY_HASH } from './validation.mjs';

const round2 = value => Number(Number(value).toFixed(2));
const escapeCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
const provided = value => value === null || value === undefined ? '未提供' : value;

export function computeReviewMetrics({ issues = [], staticAudit = null, candidateFiles = [] }) {
  issues = issues.filter(issue => issue.evidenceStatus === 'verified');
  const audit = staticAudit ?? runStaticAudit(candidateFiles);
  const sloc = audit.metrics?.totalSloc ?? 0;
  const kloc = audit.metrics?.kloc ?? 0;
  const errSev1 = issues.filter(i => i.sev === 'Sev1').length;
  const errSev2 = issues.filter(i => i.sev === 'Sev2').length;
  const errSev3 = issues.filter(i => i.sev === 'Sev3').length;
  const { errMajor, errMinor, unclassified } = computeProcessReviewMetrics({ issues, sloc });
  const errTotal = issues.length;
  const defectDensity = kloc > 0 ? round2(errTotal / kloc) : null;
  return {
    sloc,
    kloc,
    errSev1,
    errSev2,
    errSev3,
    errMajor,
    errMinor,
    unclassified,
    errTotal,
    defectDensity,
  };
}

function resolveModeLabel(reviewResult) {
  return reviewResult.reviewMode === 'multi_agent_parallel'
    ? `多 Agent 并行独立审查（${reviewResult.seats?.length ?? 0} 席并发）`
    : '单 Agent 独立代码审查';
}

function resolveRoutingLabel(reviewResult) {
  const labels = {
    accepted: '通过并放行封包（accepted）',
    rework_code: '退回编码 Agent 定点修复（rework_code）',
    reverify_same_candidate: reviewResult.complete === false
      ? '保留候选，补齐独立审查或缺陷关闭证据；不得自动改写源码或测试（reverify_same_candidate）'
      : '零编码修正测试脚本并同提交复验（reverify_same_candidate）',
  };
  return labels[reviewResult.routing] || reviewResult.routing;
}

function formatSuiteCounts(suite) {
  if (suite?.skipped === true) return '已跳过（未验证）';
  if (suite?.countSource === 'exit_code_only') return '用例计数未知（仅有命令退出状态）';
  return `${suite?.passed ?? 0} 通过 / ${suite?.failed ?? 0} 失败`;
}

function formatReviewScopeSummary(scope) {
  const mode = scope?.mode ?? '未提供';
  const baseCommit = scope?.baseCommit ?? '未提供';
  const changed = (scope?.changedPaths ?? []).map(escapeCell).join('、') || '未提供';
  return `${mode}；基线 ${baseCommit}；变更文件 ${changed}`;
}

function formatReviewHeaderLines({ attempt, round, candidateCommit, sourceHash, executionResult, reviewResult }) {
  const pendingBugs = (reviewResult.pendingBugVerification ?? []).map(bug => escapeCell(bug.key)).join('、') || '无';
  return [
    `# 独立代码审查报告（第 ${attempt} 轮候选 · 第 ${round} 次审查）`,
    '',
    `- **审查架构模式**：${resolveModeLabel(reviewResult)}`,
    `- **候选提交（Git Commit）**：\`${candidateCommit || '—'}\``,
    `- **源码摘要（SHA-256）**：\`${sourceHash || '—'}\``,
    `- **实际审查范围**：${formatReviewScopeSummary(reviewResult.reviewScope)}`,
    `- **跨运行清单保存**：${reviewResult.knowledgeStatus ?? '未提供'}（未提供运行绑定时不猜测归属）`,
    `- **自动化接口测试（HTTP/SQLite）**：${formatSuiteCounts(executionResult?.http)}`,
    `- **端到端集成验收（桌面+窄屏 Edge）**：${formatSuiteCounts(executionResult?.browserSuite)}`,
    `- **最终审查裁决**：\`${reviewResult.verdict}\` → **${resolveRoutingLabel(reviewResult)}**`,
    `- **历史阻塞缺陷待验证**：${pendingBugs}（缺关联测试或同版关闭证据时不能放行；应补验，不应无依据改写业务代码）`,
    `- **开放阻塞项**：${reviewResult.openBlockingIssues} 项（代码缺陷 ${reviewResult.blockingCodeDefects.length} / 测试缺口 ${reviewResult.blockingVerificationGaps.length}），非阻塞建议 ${reviewResult.advisories.length} 项`,
  ];
}

function formatMetricsSectionLines(metrics) {
  return [
    '',
    '## 一、FTR 评审质量度量（WPS & 缺陷密度 DD）',
    '',
    '| 指标 | 数值 | 说明 |',
    '| --- | --- | --- |',
    `| 工作产品规模（WPS） | \`${metrics.sloc} SLOC (${metrics.kloc} KLOC)\` | 业务源码有效代码行数 |`,
    `| Errmajor / Errminor / 待分类 | ${provided(metrics.errMajor)} / ${provided(metrics.errMinor)} / ${provided(metrics.unclassified)} | 按返工轮次或改动行数分类；缺数据不按严重性代填 |`,
    `| Ep / Ea / Er / Ereview | ${provided(metrics.Ep)} / ${provided(metrics.Ea)} / ${provided(metrics.Er)} / ${provided(metrics.Ereview)} | Agent毫秒，不是人时；Ea为并行席位耗时之和，Ereview = Ep + Ea + Er，任一未知则总量未知 |`,
    `| 缺陷密度（DD = Err_tot / KLOC） | **\`${provided(metrics.defectDensity)} 缺陷/KLOC\`** | 仅计算有源码证据的问题；无源码规模则未知 |`,
    `| 跨运行基线 | ${provided(metrics.historicalBaseline)}，样本 ${provided(metrics.baselineRuns)} | 只使用已记录且完整的审查，不混入未知或未完成记录 |`,
    `| 密度核对提示 | ${metrics.warning ?? '无提示或数据不足'} | 不能以偏低密度直接证明审查有遗漏 |`,
  ];
}

function formatChecklistSectionLines(seats) {
  const lines = [
    '',
    '## 二、各席位正式检查清单汇总（FTR Checklist）',
    '',
    '| 审查席位 | 检查项 | 结果 | 核验说明 |',
    '| --- | --- | --- | --- |',
  ];
  for (const seat of seats || []) {
    for (const chk of seat.checklist || []) {
      lines.push(`| ${escapeCell(seat.title)} | ${escapeCell(chk.item)} | \`${chk.status.toUpperCase()}\` | ${escapeCell(chk.note)} |`);
    }
  }
  return lines;
}

function formatSeatIssueLine(issue) {
  const bugId = issue.bugId || '未编号';
  const level = issue.level || issue.sev;
  const target = issue.target || '未提供';
  const status = issue.evidenceStatus ?? '未提供';
  const evidencePath = issue.evidence?.path ?? '';
  const startLine = issue.evidence?.startLine ?? '';
  return `- **[${bugId} · ${level}/${issue.category}] \`${issue.key}\` ${issue.title}**（目标：\`${target}\`，证据：${status} ${evidencePath}:${startLine}）：${issue.detail}`;
}

function formatSeatConclusionsLines(seats) {
  const lines = ['', '## 三、各审查席位独立结论', ''];
  for (const seat of seats || []) {
    const duration = seat.durationMs != null ? ` · ${seat.durationMs}ms` : '';
    lines.push(
      `### ${seat.title}（\`${seat.verdict}\`${duration}）`,
      '',
      seat.summary || '已完成本席位独立审计。',
      '',
    );
    if (seat.issues?.length) {
      lines.push(...seat.issues.map(formatSeatIssueLine), '');
    } else {
      lines.push('- 本席位未发现阻塞或建议项。', '');
    }
  }
  return lines;
}

function formatBugListSectionLines(reviewResult) {
  const lines = ['## 四、标准 Bug 清单（三要素：Symptom / Fault / Root Cause）', ''];
  const allIssues = reviewResult.issues || [];
  if (!allIssues.length) {
    lines.push(
      reviewResult.routing === 'accepted'
        ? '- 本轮审查完成，未检出已核实缺陷。'
        : '- 本轮未检出已核实缺陷；审查未完整通过，不能据此放行。',
      '',
    );
    return lines;
  }
  lines.push('| Bug ID | 严重度 | 分类 | 目标位置 | 症状（Symptom） | 错误定位（Fault） | 根本原因（Root Cause） |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const issue of allIssues) {
    lines.push(
      `| \`${escapeCell(issue.bugId)}\` | \`${escapeCell(issue.sev)}\` | \`${escapeCell(issue.category)}\` | \`${escapeCell(issue.target || '—')}\` | ${escapeCell(issue.symptom)} | ${escapeCell(issue.fault)} | ${escapeCell(issue.rootCause)} |`,
    );
  }
  lines.push('');
  return lines;
}

function formatBugTrackerSectionLines(bugTracker) {
  if (!bugTracker.length) return [];
  const lines = [
    '## 五、跨轮次 Bug 生命周期追踪（Open → Resolved → Closed）',
    '',
    '| Bug ID | 键名 | 严重度 | 当前状态 | 状态轨迹 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const b of bugTracker) {
    const trail = (b.history || []).map(h => `R${h.attempt}:${h.status}`).join(' → ');
    lines.push(`| \`${escapeCell(b.bugId)}\` | \`${escapeCell(b.key)}\` | \`${escapeCell(b.sev)}\` | **\`${b.status.toUpperCase()}\`** | ${escapeCell(trail)} |`);
  }
  lines.push('');
  return lines;
}

export function buildReviewReportMarkdown({
  attempt = 1,
  round = 1,
  candidateCommit = '',
  sourceHash = '',
  executionResult,
  reviewResult,
  bugTracker = [],
}) {
  const metrics = reviewResult.metrics ?? { sloc: 0, kloc: 0, errMajor: 0, errMinor: 0, errTotal: 0, defectDensity: 0 };
  const lines = [
    ...formatReviewHeaderLines({ attempt, round, candidateCommit, sourceHash, executionResult, reviewResult }),
    ...formatMetricsSectionLines(metrics),
    ...formatChecklistSectionLines(reviewResult.seats),
    ...formatSeatConclusionsLines(reviewResult.seats),
    ...formatBugListSectionLines(reviewResult),
    ...formatBugTrackerSectionLines(bugTracker),
    '## 六、审查总结',
    '',
    reviewResult.summary || '审查已完成。',
    '',
  ];
  return lines.join('\n');
}

function resolveReviewOptions(options = {}) {
  const defaults = {
    staticAudit: null,
    bugTracker: [],
    previousIssues: [],
    parallelSeats: true,
    attempt: 1,
    round: 1,
    candidateCommit: '',
    sourceHash: '',
    tracer: null,
    previousCandidateFiles: null,
    baseCommit: null,
    reviewDataDir: null,
    reviewIdentity: null,
    reworkMs: null,
    reworkEvidence: {},
  };
  const resolved = { ...options };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (resolved[key] === undefined) resolved[key] = fallback;
  }
  return resolved;
}

async function prepareReviewContext(opts) {
  const started = performance.now();
  const resolvedStaticAudit = {
    ...(opts.staticAudit ?? runStaticAudit(opts.candidateFiles)),
    lint: await lintGeneratedCode(opts.candidateFiles),
  };
  const evidenceFiles = [
    ...opts.candidateFiles.filter(file => !['http.test.mjs', 'browser.test.mjs'].includes(file.path)),
    { path: 'http.test.mjs', content: opts.httpTestCode },
    { path: 'browser.test.mjs', content: opts.browserTestCode },
  ];
  const prior = opts.tracer ? reviewSnapshots.get(opts.tracer) : null;
  const reviewScope = buildReviewScope({
    candidateFiles: evidenceFiles,
    previousFiles: opts.previousCandidateFiles ?? prior?.files,
    baseCommit: opts.baseCommit ?? prior?.candidateCommit,
    candidateCommit: opts.candidateCommit,
  });
  const sourceContext = opts.reviewTopics ? null : buildReviewSourceContext({
    candidateFiles: evidenceFiles,
    reviewScope,
    previousIssues: [...opts.previousIssues, ...opts.bugTracker.filter(bug => bug.status !== 'closed')],
    executionResult: opts.executionResult,
  });
  if (sourceContext && opts.basicAcceptance) sourceContext.basicAcceptance = true;
  let knowledge;
  let knowledgeError = null;
  try {
    knowledge = await readReviewKnowledge(opts.reviewDataDir);
  } catch {
    knowledgeError = 'knowledge_unavailable';
    knowledge = await readReviewKnowledge();
  }
  const preparationMs = performance.now() - started;
  return { resolvedStaticAudit, evidenceFiles, reviewScope, sourceContext, knowledge, knowledgeError, preparationMs };
}

function validSuiteCases(executionResult, suite) {
  const cases = executionResult?.[suite]?.cases;
  if (!Array.isArray(cases)) return [];
  return cases.filter(test => typeof test?.name === 'string' && !test.skipped && !test.todo);
}

function hasValidRegressionRef(issue, executionResult) {
  if (!Array.isArray(issue.regressionTests) || !issue.regressionTests.length) return false;
  return issue.regressionTests.some(ref => validSuiteCases(executionResult, ref?.suite).some(test => test.name === ref.name));
}

function fallbackRegressionTests(issue, executionResult) {
  const isUi = String(issue.evidence?.path ?? issue.target ?? '').startsWith('public/');
  const order = isUi ? ['browserSuite', 'http'] : ['http', 'browserSuite'];
  for (const suite of order) {
    const failing = validSuiteCases(executionResult, suite).filter(test => test.passed === false);
    if (failing.length) return failing.slice(0, 2).map(test => ({ suite, name: test.name }));
  }
  for (const suite of order) {
    const executed = validSuiteCases(executionResult, suite);
    if (executed.length) return [{ suite, name: executed[0].name }];
  }
  return [];
}

function bindMissingBugRegressions(issues, executionResult) {
  return issues.map(issue => {
    if (issue.category !== 'code_defect' || issue.severity !== 'blocking' || issue.evidenceStatus !== 'verified') return issue;
    if (hasValidRegressionRef(issue, executionResult)) return issue;
    const bound = fallbackRegressionTests(issue, executionResult);
    return bound.length ? { ...issue, regressionTests: bound } : issue;
  });
}

function mergeSeatIssues(seatResults, reworkEvidence, attempt) {
  const mergedMap = new Map();
  for (const seat of seatResults) {
    for (const issue of seat.issues) {
      const dedupeKey = `${issue.category}:${issue.key}`;
      const existing = mergedMap.get(dedupeKey);
      if (!existing || (issue.severity === 'blocking' && existing.severity !== 'blocking')) {
        mergedMap.set(dedupeKey, issue);
      }
    }
  }
  return [...mergedMap.values()].map((item, idx) => ({
    ...(reworkEvidence[item.key] ?? {}),
    ...item,
    bugId: `BUG-R${attempt}-${String(idx + 1).padStart(2, '0')}`,
  }));
}

function evaluateReviewOutcome({
  seatResults,
  normalizedIssues,
  executionResult,
  resolvedStaticAudit,
  candidateFiles,
  preparationMs,
  reworkMs,
  knowledge,
  bugTracker,
  attempt,
  candidateCommit,
  sourceHash,
  promotedCommits,
}) {
  let complete = seatResults.every(seat => seat.complete);
  let { routing, verdict, blockingCodeDefects, blockingVerificationGaps, advisories } = decideReview({
    normalizedIssues,
    executionResult,
    attempt,
    complete,
  });
  const metrics = computeReviewMetrics({
    issues: normalizedIssues,
    staticAudit: resolvedStaticAudit,
    candidateFiles,
  });
  const processMetrics = computeProcessReviewMetrics({
    issues: normalizedIssues,
    seats: seatResults,
    preparationMs,
    reworkMs,
    sloc: resolvedStaticAudit.metrics.totalSloc,
    history: knowledge.reviews,
  });
  Object.assign(metrics, processMetrics);
  const nextBugTracker = updateBugTracker(bugTracker, {
    attempt,
    issues: normalizedIssues,
    closureEvidence: {
      reviewComplete: complete && (!promotedCommits || routing === 'accepted'),
      candidateCommit, sourceHash, executionResult, promotedCommits,
    },
  });
  const pendingBugVerification = nextBugTracker.filter(
    bug => bug.category === 'code_defect' && bug.severity === 'blocking' && bug.status !== 'closed',
  );
  if (routing === 'accepted' && pendingBugVerification.length) {
    routing = 'reverify_same_candidate';
    verdict = 'incomplete';
    complete = false;
  }
  return {
    complete,
    routing,
    verdict,
    blockingCodeDefects,
    blockingVerificationGaps,
    advisories,
    metrics,
    nextBugTracker,
    pendingBugVerification,
  };
}

async function persistReviewKnowledge({
  reviewDataDir,
  reviewIdentity,
  candidateCommit,
  sourceHash,
  complete,
  metrics,
  nextBugTracker,
  bugTracker,
}) {
  if (!reviewDataDir || !reviewIdentity?.runId || !reviewIdentity?.reviewId) {
    return 'not_recorded_missing_run_binding';
  }
  try {
    const closedBugs = nextBugTracker.filter(
      bug => bug.status === 'closed' && !bugTracker.some(old => reviewIssueKey(old) === reviewIssueKey(bug) && old.status === 'closed'),
    );
    await recordReviewKnowledge(reviewDataDir, {
      reviewId: reviewIdentity.reviewId,
      review: { runId: reviewIdentity.runId, candidateCommit, sourceHash, complete, defectDensity: metrics.defectDensity },
      closedBugs,
    });
    return 'saved';
  } catch {
    return 'save_failed';
  }
}

function formatCombinedSummary(seatResults) {
  return seatResults
    .map(s => `[${s.title}] ${s.summary || (s.verdict === 'pass' ? '通过' : '发现阻塞项')}`)
    .join(' | ');
}

/** Review frozen controller-owned files. Optional scope/data/effort fields are
 * supplied by the controller, never copied from a model response. */
async function runTopics(topics, seats, request, strict) {
  const results = [];
  for (const topic of topics ?? [null]) {
    const call = async seat => {
      const row = await request(seat, topic);
      return topic ? { ...row, topicId: topic.id, title: topic.id + ' · ' + row.title } : row;
    };
    if (strict) {
      for (const seat of seats) {
        const row = await call(seat);
        results.push(row);
        if (!row.complete || row.verdict !== 'pass') return results;
      }
    } else results.push(...await Promise.all(seats.map(call)));
  }
  return results;
}

export async function reviewCandidateAndTests(options = {}) {
  const opts = resolveReviewOptions(options);
  const {
    llm, requirements, candidateFiles, httpTestCode, browserTestCode, executionResult,
    bugTracker, previousIssues, parallelSeats, attempt, round,
    candidateCommit, sourceHash, tracer, signal, reviewDataDir, reviewIdentity,
    reworkMs, reworkEvidence,
  } = opts;
  const receipts = [];
  const {
    resolvedStaticAudit, evidenceFiles, reviewScope, sourceContext, knowledge, knowledgeError, preparationMs,
  } = await prepareReviewContext(opts);
  const seatsToRun = parallelSeats ? REVIEW_SEATS : [null];
  const reviewMode = parallelSeats ? 'multi_agent_parallel' : 'single_agent';

  if (parallelSeats) {
    tracer?.log('review', 'info', 'parallel_start', `并发启动 ${REVIEW_SEATS.length} 席独立审查 Agent（${REVIEW_SEATS.map(s => s.title).join('、')}）审查同一冻结提交 ${String(candidateCommit || '').slice(0, 8)}。`);
  }

  const seatResults = await runTopics(opts.reviewTopics, seatsToRun, (seat, topic) => runReviewSeat({
    seat, llm, requirements, candidateFiles, httpTestCode, browserTestCode, executionResult, resolvedStaticAudit,
    previousIssues, bugTracker, reviewScope, sourceContext, knowledge, knowledgeError, attempt, candidateCommit, sourceHash, tracer, signal, receipts,
    bounded: opts.bounded,
    ...(topic && { topicId: topic.id, sourceContext: topic.sourceContext, executionResult: topic.executionResult,
      requirements: topic.requirements }),
  }), llm.stopOnFirstFailure);
  appendLintFindings({ seatResults, resolvedStaticAudit, candidateFiles, evidenceFiles, candidateCommit, sourceHash });

  const normalizedIssues = bindMissingBugRegressions(mergeSeatIssues(seatResults, reworkEvidence, attempt), executionResult);
  const evaluation = evaluateReviewOutcome({
    seatResults, normalizedIssues, executionResult, resolvedStaticAudit, candidateFiles,
    preparationMs, reworkMs, knowledge, bugTracker, attempt, candidateCommit, sourceHash, promotedCommits: opts.promotedCommits,
  });
  const knowledgeStatus = await persistReviewKnowledge({
    reviewDataDir, reviewIdentity, candidateCommit, sourceHash,
    complete: evaluation.complete, metrics: evaluation.metrics,
    nextBugTracker: evaluation.nextBugTracker, bugTracker,
  });
  if (tracer && evaluation.complete) {
    reviewSnapshots.set(tracer, { files: structuredClone(evidenceFiles), candidateCommit });
  }

  const result = {
    reviewMode,
    candidateCommit,
    sourceHash,
    reviewId: reviewIdentity?.reviewId ?? null,
    complete: evaluation.complete,
    reviewScope: { mode: opts.reviewTopics ? 'integration' : reviewScope.mode, reason: reviewScope.reason ?? null,
      ...(opts.reviewTopics && { topics: opts.reviewTopics.map(({ id, caseIds, taskIds }) => ({ id, caseIds, taskIds })) }),
      baseCommit: reviewScope.baseCommit, changedPaths: reviewScope.changes.map(item => item.path) },
    knowledgeStatus,
    pendingBugVerification: evaluation.pendingBugVerification,
    seats: seatResults,
    verdict: evaluation.verdict,
    routing: evaluation.routing,
    summary: formatCombinedSummary(seatResults),
    issues: normalizedIssues,
    blockingCodeDefects: evaluation.blockingCodeDefects,
    blockingVerificationGaps: evaluation.blockingVerificationGaps,
    advisories: evaluation.advisories,
    openBlockingIssues: evaluation.blockingCodeDefects.length + evaluation.blockingVerificationGaps.length,
    metrics: evaluation.metrics,
    bugTracker: evaluation.nextBugTracker,
    policyHash: ACCEPTANCE_POLICY_HASH,
    receipts,
    usage: summarizeReceipts(receipts),
    reportMarkdown: '',
  };
  result.reportMarkdown = buildReviewReportMarkdown({
    attempt,
    round,
    candidateCommit,
    sourceHash,
    executionResult,
    reviewResult: result,
    bugTracker: evaluation.nextBugTracker,
  });
  return result;
}

function formatEvidenceSuite(suite) {
  if (suite.skipped === true) return 'Skipped (not verified)';
  return `${suite.passed} passed / ${suite.failed} failed`;
}

export function buildEvidenceIndexMarkdown({
  requirements,
  candidateCommit,
  sourceHash,
  httpHash,
  browserHash,
  executionResult,
  reviewResult,
}) {
  const reviewVerdict = reviewResult.skipped
    ? 'Skipped (not verified, 0 model calls)'
    : `\`${reviewResult.verdict}\` (open blocking issues: ${reviewResult.openBlockingIssues}, DD: ${reviewResult.metrics?.defectDensity ?? 0} / KLOC)`;
  const lines = [
    '# Delivery Evidence Index',
    '',
    `- **Candidate Commit**: \`${candidateCommit}\``,
    `- **Source SHA-256**: \`${sourceHash}\``,
    `- **HTTP Acceptance Script SHA-256**: \`${httpHash}\``,
    `- **Browser Acceptance Script SHA-256**: \`${browserHash}\``,
    `- **Source Unchanged During Verification**: \`${executionResult.sourceUnchanged}\``,
    `- **Process Termination Confirmed**: \`${executionResult.terminationConfirmed}\``,
    `- **Independent HTTP Tests**: ${formatEvidenceSuite(executionResult.http)}`,
    `- **Independent Browser Tests (Desktop + Mobile Edge)**: ${formatEvidenceSuite(executionResult.browserSuite)}`,
    `- **Independent Review Mode**: \`${reviewResult.reviewMode || 'multi_agent_parallel'}\` (${reviewResult.seats?.length ?? 1} seat(s))`,
    `- **Independent Review Verdict**: ${reviewVerdict}`,
    '',
    '## Requirement Snapshot (Excerpt)',
    '',
    requirements.trim().slice(0, 600),
    '',
    '## Independent Review Summary',
    '',
    reviewResult.summary || 'All acceptance checks and review criteria passed.',
  ];
  if (reviewResult.advisories?.length) {
    lines.push('', '## Non-Blocking Advisories (Documentation / Evidence)');
    for (const item of reviewResult.advisories) {
      lines.push(`- **${item.title}** (${item.category}): ${item.detail}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

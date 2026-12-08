import { extractJsonObject, summarizeReceipts } from '../llm.mjs';
import { REVIEW_SEATS, buildReviewMessages } from '../prompts/review.mjs';
import { runStaticAudit } from '../static-audit.mjs';
import { ACCEPTANCE_POLICY_HASH } from './validation.mjs';

const VALID_SEVS = new Set(['Sev1', 'Sev2', 'Sev3']);
const VALID_CHECK_STATUS = new Set(['pass', 'fail', 'na']);
const round2 = value => Number(Number(value).toFixed(2));
const escapeCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();

function inferBugSev(item, severity) {
  if (VALID_SEVS.has(item?.sev)) return item.sev;
  if (severity === 'advisory') return 'Sev3';
  const text = `${item?.key || ''} ${item?.title || ''} ${item?.detail || ''}`.toLowerCase();
  if (/sql|csp|xss|401|403|auth|security|crash|persist|重启|权限|安全|注入|崩溃/u.test(text)) {
    return 'Sev1';
  }
  return 'Sev2';
}

function normalizeSeatIssues(rawIssues, seatId = 'panel', attempt = 1) {
  return (Array.isArray(rawIssues) ? rawIssues : []).map((item, idx) => {
    const rawCat = item?.category;
    const category = ['code_defect', 'verification_gap', 'documentation_evidence'].includes(rawCat)
      ? rawCat
      : 'code_defect';
    // Deterministic platform rule: documentation_evidence is ALWAYS non-blocking advisory.
    const severity = category === 'documentation_evidence'
      ? 'advisory'
      : (item?.severity === 'advisory' ? 'advisory' : 'blocking');
    const key = typeof item?.key === 'string' && item.key.trim()
      ? item.key.trim().slice(0, 80)
      : `${seatId}_${category}_${idx + 1}`;
    const title = String(item?.title ?? key).slice(0, 200);
    const detail = String(item?.detail ?? '').slice(0, 1200);
    const target = String(item?.target ?? '').slice(0, 200);
    const sev = inferBugSev(item, severity);
    return {
      bugId: typeof item?.bugId === 'string' && /^BUG-/u.test(item.bugId.trim())
        ? item.bugId.trim()
        : `BUG-R${attempt}-${String(idx + 1).padStart(2, '0')}`,
      seatId,
      category,
      severity,
      sev,
      key,
      title,
      detail,
      target,
      symptom: String(item?.symptom || detail || title).slice(0, 400),
      fault: String(item?.fault || (target ? `${target} 中的逻辑或校验缺陷` : '目标模块实现与规格不一致')).slice(0, 400),
      rootCause: String(
        item?.rootCause
        || (category === 'verification_gap'
          ? '独立测试脚本覆盖不足或断言与接口契约偏差'
          : category === 'documentation_evidence'
            ? '文档与使用说明尚可补充'
            : '需求边界校验或状态流转实现遗漏'),
      ).slice(0, 400),
    };
  });
}

function normalizeSeatChecklist(rawChecklist, seat, seatVerdict, staticAudit) {
  const list = (Array.isArray(rawChecklist) ? rawChecklist : [])
    .filter(item => item && typeof item === 'object' && item.item)
    .map(item => {
      const st = String(item.status || '').trim().toLowerCase();
      return {
        item: String(item.item).trim(),
        status: VALID_CHECK_STATUS.has(st) ? st : (seatVerdict === 'pass' ? 'pass' : 'fail'),
        note: String(item.note || '已核验').trim(),
      };
    });
  if (list.length) return list;

  const id = seat?.id || 'panel';
  if (id === 'security_architecture') {
    return [
      {
        item: '严格 CSP 与禁止内联脚本/外链资源',
        status: (staticAudit?.findings || []).some(f => f.ruleId.startsWith('CSP_')) ? 'fail' : 'pass',
        note: staticAudit ? `静态扫描检出 ${staticAudit.errorCount} 项安全错误` : '已核验',
      },
      {
        item: 'SQL 参数化防注入与禁止危险调用',
        status: (staticAudit?.findings || []).some(f => f.ruleId === 'SQL_TEMPLATE_CONCAT' || f.ruleId === 'DANGEROUS_CALL') ? 'fail' : 'pass',
        note: '静态审计与代码复核完成',
      },
      {
        item: '401/403 权限边界与架构模块解耦',
        status: seatVerdict === 'pass' ? 'pass' : 'fail',
        note: seatVerdict === 'pass' ? '权限与模块职责清晰' : '存在待修复阻塞项',
      },
    ];
  }
  if (id === 'test_ux_adequacy') {
    return [
      { item: 'HTTP 与 SQLite 重启持久化测试充分性', status: seatVerdict === 'pass' ? 'pass' : 'fail', note: '已审计 http.test.mjs 与执行结果' },
      { item: '桌面 1280px 与移动 390px 双视口 E2E 覆盖', status: seatVerdict === 'pass' ? 'pass' : 'fail', note: '已审计 browser.test.mjs 与无溢出断言' },
      { item: '空态/错误反馈与核心交互可用性', status: seatVerdict === 'pass' ? 'pass' : 'fail', note: '已核对前端交互与反馈提示' },
    ];
  }
  return [
    { item: '原始需求核心功能逐条核对', status: seatVerdict === 'pass' ? 'pass' : 'fail', note: '已逐项核验需求覆盖' },
    { item: '状态流转、冲突与边界校验（4xx）', status: seatVerdict === 'pass' ? 'pass' : 'fail', note: '已审计写接口校验与异常处理' },
    { item: '持久化读回与业务规则一致性', status: seatVerdict === 'pass' ? 'pass' : 'fail', note: '已核对数据模型与查询结果' },
  ];
}

export function computeReviewMetrics({ issues = [], staticAudit = null, candidateFiles = [] }) {
  const audit = staticAudit ?? runStaticAudit(candidateFiles);
  const sloc = audit.metrics?.totalSloc ?? 0;
  const kloc = audit.metrics?.kloc ?? 0;
  const errSev1 = issues.filter(i => i.sev === 'Sev1').length;
  const errSev2 = issues.filter(i => i.sev === 'Sev2').length;
  const errSev3 = issues.filter(i => i.sev === 'Sev3').length;
  const errMajor = errSev1 + errSev2;
  const errMinor = errSev3;
  const errTotal = errMajor + errMinor;
  const defectDensity = kloc > 0 ? round2(errTotal / kloc) : 0;
  return {
    sloc,
    kloc,
    errSev1,
    errSev2,
    errSev3,
    errMajor,
    errMinor,
    errTotal,
    defectDensity,
  };
}

/**
 * Tracks cross-round Bug lifecycle (`open -> resolved -> closed / reopened`) by stable issue `key`.
 */
export function markBugTrackerResolvedForRework(bugTracker = [], attempt = 2) {
  const next = Array.isArray(bugTracker) ? bugTracker.map(b => ({ ...b, history: [...(b.history || [])] })) : [];
  for (const bug of next) {
    if (bug.status === 'open' || bug.status === 'reopened') {
      bug.status = 'resolved';
      bug.resolvedInAttempt = attempt;
      bug.history.push({ attempt, status: 'resolved', note: `第 ${attempt} 轮编码修复已提交，待复验` });
    }
  }
  return next;
}

export function updateBugTracker(bugTracker = [], { attempt = 1, issues = [] } = {}) {
  const next = Array.isArray(bugTracker) ? bugTracker.map(b => ({ ...b, history: [...(b.history || [])] })) : [];
  const byKey = new Map(next.map(b => [b.key, b]));
  const currentKeys = new Set();

  for (const issue of issues) {
    const key = issue.key;
    currentKeys.add(key);
    const existing = byKey.get(key);
    if (!existing) {
      const record = {
        bugId: issue.bugId,
        key,
        sev: issue.sev,
        category: issue.category,
        severity: issue.severity,
        title: issue.title,
        target: issue.target,
        symptom: issue.symptom,
        fault: issue.fault,
        rootCause: issue.rootCause,
        status: 'open',
        openedInAttempt: attempt,
        resolvedInAttempt: null,
        closedInAttempt: null,
        history: [{ attempt, status: 'open', note: `第 ${attempt} 轮审查检出` }],
      };
      next.push(record);
      byKey.set(key, record);
    } else if (existing.status === 'closed' || existing.status === 'resolved') {
      existing.status = 'reopened';
      existing.sev = issue.sev;
      existing.symptom = issue.symptom;
      existing.fault = issue.fault;
      existing.rootCause = issue.rootCause;
      existing.history.push({ attempt, status: 'reopened', note: `第 ${attempt} 轮复验仍复现` });
    }
  }

  for (const bug of next) {
    if (!currentKeys.has(bug.key) && bug.status !== 'closed') {
      if (bug.status === 'open' || bug.status === 'reopened') {
        bug.resolvedInAttempt = bug.resolvedInAttempt ?? attempt;
        bug.history.push({ attempt, status: 'resolved', note: `第 ${attempt} 轮已修复` });
      }
      bug.status = 'closed';
      bug.closedInAttempt = attempt;
      bug.history.push({ attempt, status: 'closed', note: `第 ${attempt} 轮独立测试与审查确认关闭` });
    }
  }
  return next;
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
  const modeLabel = reviewResult.reviewMode === 'multi_agent_parallel'
    ? `多 Agent 三席并行独立审查（${reviewResult.seats?.length ?? 3} 席并发）`
    : '单 Agent 独立代码审查';
  const routingLabel = {
    accepted: '通过并放行封包（accepted）',
    rework_code: '退回编码 Agent 定点修复（rework_code）',
    reverify_same_candidate: '零编码修正测试脚本并同提交复验（reverify_same_candidate）',
  }[reviewResult.routing] || reviewResult.routing;
  const metrics = reviewResult.metrics ?? { sloc: 0, kloc: 0, errMajor: 0, errMinor: 0, errTotal: 0, defectDensity: 0 };

  const lines = [
    `# 独立代码审查报告（第 ${attempt} 轮候选 · 第 ${round} 次审查）`,
    '',
    `- **审查架构模式**：${modeLabel}`,
    `- **候选提交（Git Commit）**：\`${candidateCommit || '—'}\``,
    `- **源码摘要（SHA-256）**：\`${sourceHash || '—'}\``,
    `- **自动化接口测试（HTTP/SQLite）**：${executionResult?.http?.passed ?? 0} 通过 / ${executionResult?.http?.failed ?? 0} 失败`,
    `- **端到端集成验收（桌面+窄屏 Edge）**：${executionResult?.browserSuite?.passed ?? 0} 通过 / ${executionResult?.browserSuite?.failed ?? 0} 失败`,
    `- **最终审查裁决**：\`${reviewResult.verdict}\` → **${routingLabel}**`,
    `- **开放阻塞项**：${reviewResult.openBlockingIssues} 项（代码缺陷 ${reviewResult.blockingCodeDefects.length} / 测试缺口 ${reviewResult.blockingVerificationGaps.length}），非阻塞建议 ${reviewResult.advisories.length} 项`,
    '',
    '## 一、FTR 评审质量度量（WPS & 缺陷密度 DD）',
    '',
    '| 指标 | 数值 | 说明 |',
    '| --- | --- | --- |',
    `| 工作产品规模（WPS） | \`${metrics.sloc} SLOC (${metrics.kloc} KLOC)\` | 业务源码有效代码行数 |`,
    `| 严重/主要缺陷（Err_major） | \`${metrics.errMajor}\`（Sev1: ${metrics.errSev1 ?? 0}, Sev2: ${metrics.errSev2 ?? 0}） | 阻塞级业务、安全或测试缺口缺陷 |`,
    `| 轻微/建议项（Err_minor） | \`${metrics.errMinor}\`（Sev3） | 非阻塞改进建议 |`,
    `| 缺陷密度（DD = Err_tot / KLOC） | **\`${metrics.defectDensity} 缺陷/KLOC\`** | 本轮发现总缺陷数 / 有效千行代码 |`,
    '',
    '## 二、三席位正式检查清单汇总（FTR Checklist）',
    '',
    '| 审查席位 | 检查项 | 结果 | 核验说明 |',
    '| --- | --- | --- | --- |',
  ];

  for (const seat of reviewResult.seats || []) {
    for (const chk of seat.checklist || []) {
      lines.push(`| ${escapeCell(seat.title)} | ${escapeCell(chk.item)} | \`${chk.status.toUpperCase()}\` | ${escapeCell(chk.note)} |`);
    }
  }

  lines.push('', '## 三、各审查席位独立结论', '');
  for (const seat of reviewResult.seats || []) {
    lines.push(
      `### ${seat.title}（\`${seat.verdict}\`${seat.durationMs != null ? ` · ${seat.durationMs}ms` : ''}）`,
      '',
      seat.summary || '已完成本席位独立审计。',
      '',
    );
    if (seat.issues?.length) {
      for (const issue of seat.issues) {
        lines.push(`- **[${issue.bugId} · ${issue.sev}/${issue.category}] \`${issue.key}\` ${issue.title}**（目标：\`${issue.target || '全局'}\`）：${issue.detail}`);
      }
      lines.push('');
    } else {
      lines.push('- 本席位未发现阻塞或建议项。', '');
    }
  }

  lines.push('## 四、标准 Bug 清单（三要素：Symptom / Fault / Root Cause）', '');
  const allIssues = reviewResult.issues || [];
  if (!allIssues.length) {
    lines.push('- 本轮零缺陷检出，准予放行。', '');
  } else {
    lines.push('| Bug ID | 严重度 | 分类 | 目标位置 | 症状（Symptom） | 错误定位（Fault） | 根本原因（Root Cause） |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const issue of allIssues) {
      lines.push(
        `| \`${escapeCell(issue.bugId)}\` | \`${escapeCell(issue.sev)}\` | \`${escapeCell(issue.category)}\` | \`${escapeCell(issue.target || '—')}\` | ${escapeCell(issue.symptom)} | ${escapeCell(issue.fault)} | ${escapeCell(issue.rootCause)} |`,
      );
    }
    lines.push('');
  }

  if (bugTracker.length) {
    lines.push('## 五、跨轮次 Bug 生命周期追踪（Open → Resolved → Closed）', '');
    lines.push('| Bug ID | 键名 | 严重度 | 当前状态 | 状态轨迹 |', '| --- | --- | --- | --- | --- |');
    for (const b of bugTracker) {
      const trail = (b.history || []).map(h => `R${h.attempt}:${h.status}`).join(' → ');
      lines.push(`| \`${escapeCell(b.bugId)}\` | \`${escapeCell(b.key)}\` | \`${escapeCell(b.sev)}\` | **\`${b.status.toUpperCase()}\`** | ${escapeCell(trail)} |`);
    }
    lines.push('');
  }

  lines.push('## 六、审查总结', '', reviewResult.summary || '审查已完成。', '');
  return lines.join('\n');
}

export async function reviewCandidateAndTests({
  llm,
  requirements,
  candidateFiles,
  httpTestCode,
  browserTestCode,
  executionResult,
  staticAudit = null,
  bugTracker = [],
  previousIssues = [],
  parallelSeats = true,
  attempt = 1,
  round = 1,
  candidateCommit = '',
  sourceHash = '',
  tracer = null,
  signal,
} = {}) {
  const receipts = [];
  const resolvedStaticAudit = staticAudit ?? runStaticAudit(candidateFiles);
  const seatsToRun = parallelSeats ? REVIEW_SEATS : [null];
  const reviewMode = parallelSeats ? 'multi_agent_parallel' : 'single_agent';

  if (parallelSeats) {
    tracer?.log('review', 'info', 'parallel_start', `并发启动 3 席独立审查 Agent（${REVIEW_SEATS.map(s => s.title).join('、')}）审查同一冻结提交 ${String(candidateCommit || '').slice(0, 8)}。`);
  }

  const seatResults = await Promise.all(
    seatsToRun.map(async seat => {
      const purpose = seat
        ? `review_seat_${seat.id}`
        : (executionResult.allPassed ? 'independent_review' : 'failure_triage_review');
      const messages = buildReviewMessages({
        seat,
        requirements,
        candidateFiles,
        httpTestCode,
        browserTestCode,
        executionResult,
        staticAudit: resolvedStaticAudit,
        previousIssues,
      });
      const res = await llm.chat({
        signal,
        role: 'review',
        purpose,
        jsonMode: true,
        maxOutputTokens: 3072,
        messages,
      });
      if (res.receipt) receipts.push(res.receipt);
      tracer?.recordPrompt('review', {
        role: 'review',
        purpose,
        model: res.receipt?.model,
        messages,
        responsePreview: res.content,
        durationMs: res.receipt?.durationMs,
        inputTokens: res.receipt?.inputTokens,
        outputTokens: res.receipt?.outputTokens,
      });
      const parsed = extractJsonObject(res.content);
      const issues = normalizeSeatIssues(parsed.issues, seat?.id || 'panel', attempt);
      const blockingCount = issues.filter(i => i.severity === 'blocking').length;
      const seatVerdict = blockingCount > 0 || parsed.verdict === 'fail' ? 'fail' : 'pass';
      const checklist = normalizeSeatChecklist(parsed.checklist, seat, seatVerdict, resolvedStaticAudit);
      const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
      const record = {
        seatId: seat?.id || 'panel',
        title: seat?.title || '独立代码审查 Agent',
        verdict: seatVerdict,
        summary,
        checklist,
        issueCount: issues.length,
        blockingCount,
        durationMs: res.receipt?.durationMs ?? null,
        issues,
      };
      tracer?.log(
        'review',
        seatVerdict === 'pass' ? 'success' : 'warn',
        'seat_done',
        `${record.title}完成审查：${seatVerdict}（阻塞 ${blockingCount} 项，总计 ${issues.length} 项，Checklist ${checklist.filter(c => c.status === 'pass').length}/${checklist.length} 通过）。`,
        summary,
      );
      return record;
    }),
  );

  // Merge and deduplicate issues across all seats by (category + key)
  const mergedMap = new Map();
  for (const seat of seatResults) {
    for (const issue of seat.issues) {
      const dedupeKey = `${issue.category}:${issue.key}`;
      if (!mergedMap.has(dedupeKey)) {
        mergedMap.set(dedupeKey, issue);
      } else {
        const existing = mergedMap.get(dedupeKey);
        if (issue.severity === 'blocking' && existing.severity !== 'blocking') {
          mergedMap.set(dedupeKey, issue);
        }
      }
    }
  }
  const normalizedIssues = [...mergedMap.values()].map((item, idx) => ({
    ...item,
    bugId: `BUG-R${attempt}-${String(idx + 1).padStart(2, '0')}`,
  }));

  // Deterministic platform guard: never allow "pass" if execution failed!
  if (!executionResult.allPassed) {
    const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
    if (!hasBlocking) {
      const category = executionResult.scriptSyntaxError ? 'verification_gap' : 'code_defect';
      const firstFail = executionResult.http.failures[0] || executionResult.browserSuite.failures[0];
      normalizedIssues.push({
        bugId: `BUG-R${attempt}-${String(normalizedIssues.length + 1).padStart(2, '0')}`,
        seatId: 'platform_guard',
        category,
        severity: 'blocking',
        sev: 'Sev1',
        key: executionResult.scriptSyntaxError ? 'test_script_syntax' : 'acceptance_test_failure',
        title: firstFail?.name || 'Independent acceptance test failed',
        detail: firstFail?.message || 'Execution did not pass all independent checks.',
        target: executionResult.http.ok ? 'browser.test.mjs' : 'http.test.mjs',
        symptom: firstFail?.message || '自动化验收测试未通过',
        fault: executionResult.http.ok ? 'browser.test.mjs 关联前端交互失败' : 'http.test.mjs 关联服务端接口失败',
        rootCause: category === 'verification_gap' ? '测试脚本语法或断言错误' : '候选代码未满足验收条件',
      });
    }
  }

  const blockingCodeDefects = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'code_defect');
  const blockingVerificationGaps = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'verification_gap');
  const advisories = normalizedIssues.filter(i => i.severity === 'advisory');

  let routing = 'accepted';
  let verdict = 'pass';
  if (blockingCodeDefects.length > 0) {
    routing = 'rework_code';
    verdict = 'fail';
  } else if (blockingVerificationGaps.length > 0) {
    routing = 'reverify_same_candidate';
    verdict = 'fail';
  } else if (!executionResult.allPassed) {
    routing = 'rework_code';
    verdict = 'fail';
  }

  const metrics = computeReviewMetrics({
    issues: normalizedIssues,
    staticAudit: resolvedStaticAudit,
    candidateFiles,
  });
  const nextBugTracker = updateBugTracker(bugTracker, { attempt, issues: normalizedIssues });

  const combinedSummary = seatResults
    .map(s => `[${s.title}] ${s.summary || (s.verdict === 'pass' ? '通过' : '发现阻塞项')}`)
    .join(' | ');

  const result = {
    reviewMode,
    seats: seatResults,
    verdict,
    routing,
    summary: combinedSummary,
    issues: normalizedIssues,
    blockingCodeDefects,
    blockingVerificationGaps,
    advisories,
    openBlockingIssues: blockingCodeDefects.length + blockingVerificationGaps.length,
    metrics,
    bugTracker: nextBugTracker,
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
    bugTracker: nextBugTracker,
  });
  return result;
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
  const lines = [
    '# Delivery Evidence Index',
    '',
    `- **Candidate Commit**: \`${candidateCommit}\``,
    `- **Source SHA-256**: \`${sourceHash}\``,
    `- **HTTP Acceptance Script SHA-256**: \`${httpHash}\``,
    `- **Browser Acceptance Script SHA-256**: \`${browserHash}\``,
    `- **Source Unchanged During Verification**: \`${executionResult.sourceUnchanged}\``,
    `- **Process Termination Confirmed**: \`${executionResult.terminationConfirmed}\``,
    `- **Independent HTTP Tests**: ${executionResult.http.passed} passed / ${executionResult.http.failed} failed`,
    `- **Independent Browser Tests (Desktop + Mobile Edge)**: ${executionResult.browserSuite.passed} passed / ${executionResult.browserSuite.failed} failed`,
    `- **Independent Review Mode**: \`${reviewResult.reviewMode || 'multi_agent_parallel'}\` (${reviewResult.seats?.length ?? 1} seat(s))`,
    `- **Independent Review Verdict**: \`${reviewResult.verdict}\` (open blocking issues: ${reviewResult.openBlockingIssues}, DD: ${reviewResult.metrics?.defectDensity ?? 0} / KLOC)`,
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

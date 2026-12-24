import { buildPresentationReviewPacket, formatPresentationReviewBrief, presentation3dChecklist } from '../experience/presentation-review.mjs';
import { runReviewToolLoop } from './reader-tools.mjs';
import { matchingPrefix } from './continuation.mjs';
import { extractJsonObject } from '../llm.mjs';
import { planReviewMessageShards } from '../prompts/review.mjs';
import { isIndependentFinding, normalizeSeatIssues } from './issues.mjs';
import { attachIssueEvidence } from './evidence.mjs';
import { normalizeReviewChecklist } from './checklist.mjs';
import { verifyShardCoverage } from './sharding.mjs';

function recordSeatPrompt(tracer, purpose, messages, res) {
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
}

function buildSeatEvidenceFiles(candidateFiles, httpTestCode, browserTestCode) {
  const files = Array.isArray(candidateFiles) ? candidateFiles : [];
  if (!httpTestCode && !browserTestCode) return files;
  return [
    ...files.filter(file => !['http.test.mjs', 'browser.test.mjs'].includes(file.path)),
    { path: 'http.test.mjs', content: String(httpTestCode ?? '') },
    { path: 'browser.test.mjs', content: String(browserTestCode ?? '') },
  ];
}

function isSeatReviewComplete({ knowledgeError, resolvedStaticAudit, check, parsed, issues, blockingCount }) {
  if (knowledgeError || resolvedStaticAudit.lint.status !== 'completed') return false;
  if (!check.complete || !Array.isArray(parsed.issues) || !['pass', 'fail'].includes(parsed.verdict)) return false;
  if (issues.some(issue => issue.evidenceStatus === 'unverified' && issue.originalSeverity === 'blocking')) return false;
  if (parsed.verdict === 'fail' && blockingCount === 0 && !issues.length) return false;
  if (check.items.some(item => item.status === 'fail') && (parsed.verdict === 'fail' ? blockingCount === 0 : !issues.length)) return false;
  return true;
}

function reviewChecklist(seat, parsed, summary) {
  // The independent review contract asks for a verdict, a summary and
  // findings. A formal panel still has to supply its individual checklists.
  if (!seat && summary && parsed.checklist === undefined) {
    return { items: [], status: 'not_requested', complete: true };
  }
  return normalizeReviewChecklist(parsed.checklist);
}

function reviewFinding(compact, issue, files, binding) {
  if (compact && issue.evidence === undefined && issue.severity === 'blocking') {
    return { ...issue, evidenceStatus: 'reported' };
  }
  return attachIssueEvidence(issue, files, binding);
}

function buildSeatRecord({
  seat, res, candidateFiles, httpTestCode, browserTestCode,
  resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
}) {
  let parsed;
  try { parsed = extractJsonObject(res.content); } catch { parsed = {}; }
  const compact = !seat && parsed.checklist === undefined;
  // Do not let normalization turn empty findings into invented code defects.
  if (compact && Array.isArray(parsed.issues) && !parsed.issues.every(isIndependentFinding)) {
    parsed.issues = null;
  }
  const seatId = seat?.id || 'independent';
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const evidenceFiles = buildSeatEvidenceFiles(candidateFiles, httpTestCode, browserTestCode);
  const issues = normalizeSeatIssues(parsed.issues, seatId, attempt)
    .map(issue => reviewFinding(compact, issue, evidenceFiles, { candidateCommit, sourceHash }));
  const blockingCount = issues.filter(i => i.severity === 'blocking').length;
  const check = reviewChecklist(seat, parsed, summary);
  const complete = isSeatReviewComplete({ knowledgeError, resolvedStaticAudit, check, parsed, issues, blockingCount });
  const seatVerdict = !complete ? 'incomplete' : blockingCount > 0 ? 'fail' : 'pass';
  return {
    seatId,
    title: seat?.title || '独立代码审查 Agent',
    verdict: seatVerdict,
    summary,
    checklist: check.items,
    checklistStatus: check.status,
    complete,
    issueCount: issues.length,
    blockingCount,
    durationMs: res.receipt?.durationMs ?? null,
    issues,
  };
}

function collectShardIssues(records) {
  const deduped = new Map();
  for (const rec of records) {
    for (const issue of rec.issues || []) {
      const key = `${issue.category}:${issue.key}`;
      const existing = deduped.get(key);
      if (!existing || (issue.severity === 'blocking' && existing.severity !== 'blocking')) {
        deduped.set(key, issue);
      }
    }
  }
  return [...deduped.values()];
}

function sumShardDurations(records) {
  const vals = records.map(r => r.durationMs).filter(v => v != null);
  return vals.length ? vals.reduce((acc, v) => acc + v, 0) : null;
}

function attachCoverageToRecord(record, coverage) {
  if (!coverage) return record;
  const complete = Boolean(record.complete && coverage.complete);
  const notice = !coverage.complete && coverage.unreviewedScope?.notice ? coverage.unreviewedScope.notice : '';
  const summary = notice
    ? (record.summary ? `${record.summary}；${notice}` : notice)
    : record.summary;
  return {
    ...record,
    complete,
    verdict: !complete ? 'incomplete' : (record.blockingCount > 0 ? 'fail' : 'pass'),
    summary,
    coverage,
    ...(coverage.unreviewedScope ? { unreviewedScope: coverage.unreviewedScope } : {}),
  };
}

function computeMergedVerdict(complete, blockingCount) {
  if (!complete) return 'incomplete';
  return blockingCount > 0 ? 'fail' : 'pass';
}

function mergeShardSeatRecords(seat, records, coverage) {
  if (records.length === 1 && (!coverage || coverage.totalShards <= 1)) {
    return attachCoverageToRecord(records[0], coverage);
  }
  const issues = collectShardIssues(records);
  const blockingCount = issues.filter(i => i.severity === 'blocking').length;
  const complete = records.length > 0 && records.every(r => r.complete) && (coverage?.complete !== false);
  const totalCount = coverage?.totalShards ?? records.length;
  const baseSummary = records.map((r, i) => `[分片 ${i + 1}/${totalCount}] ${r.summary}`).filter(Boolean).join('；');
  const baseRecord = {
    seatId: seat?.id || 'independent',
    title: seat?.title || '独立代码审查 Agent',
    verdict: computeMergedVerdict(complete, blockingCount),
    summary: baseSummary,
    checklist: records.flatMap(r => r.checklist || []),
    checklistStatus: records.every(r => r.checklistStatus === 'not_requested') ? 'not_requested' : 'provided',
    complete,
    sharded: totalCount > 1,
    shardCount: totalCount,
    issueCount: issues.length,
    blockingCount,
    durationMs: sumShardDurations(records),
    issues,
  };
  return attachCoverageToRecord(baseRecord, coverage);
}

async function executeReviewShard(shard, basePurpose, context) {
  const {
    seat, llm, candidateFiles, httpTestCode, browserTestCode,
    resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash, tracer, signal, receipts,
  } = context;
  const purpose = shard.shardIndex > 1 ? `${basePurpose}_shard_${shard.shardIndex}` : basePurpose;
  const request = {
    signal,
    role: 'review',
    purpose,
    jsonMode: true,
    useConfiguredReasoning: true,
    maxOutputTokens: seat ? 6144 : 8192,
    messages: shard.messages,
    ...(shard.compactedSections?.length ? { _compacted: true } : {}),
  };
  const chat = async messages => {
    const response = await llm.chat({ ...request, messages });
    if (response.receipt) receipts.push(response.receipt);
    recordSeatPrompt(tracer, purpose, messages, response);
    return response;
  };
  const { reviewRevision } = context;
  const { res, fetchedFiles } = reviewRevision?.repoPath && reviewRevision?.commit
    ? await runReviewToolLoop({ chat, messages: shard.messages, reviewRevision, candidateCommit, signal })
    : { res: await chat(shard.messages), fetchedFiles: new Map() };
  const extra = [...fetchedFiles.values()].filter(file => !candidateFiles.some(item => item.path === file.path));
  return buildSeatRecord({
    seat, res, candidateFiles: [...candidateFiles, ...extra], httpTestCode, browserTestCode,
    resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
  });
}

function logSeatCompletion(tracer, record) {
  const passedChecks = record.checklist.filter(c => c.status === 'pass').length;
  const shardPart = record.shardCount > 1 ? `，${record.shardCount} 分片` : '';
  const checkPart = record.checklist.length ? `，Checklist ${passedChecks}/${record.checklist.length} 通过）。` : '）。';
  tracer?.log(
    'review',
    record.verdict === 'pass' ? 'success' : 'warn',
    'seat_done',
    `${record.title}完成审查，结论为 ${record.verdict}（阻塞 ${record.blockingCount} 项，总计 ${record.issueCount} 项${shardPart}${checkPart}`,
    record.summary,
  );
}

function restoreShards(shards, params) {
  const matches = matchingPrefix(shards, params);
  if (!matches.length) return [];
  // Repeat all normalization and location/evidence checks. Do not create a
  // new provider receipt or let an incomplete result count towards coverage.
  const records = matches.map(({ content }) => buildSeatRecord({ ...params, res: { content } }));
  if (!records.every(r => r.complete)) return [];
  params.tracer?.log('review', 'info', 'review_shard_resume',
    '已复核同版候选、脚本、输入与回执，保留前 ' + records.length + ' 个分片及其问题，从中断处分片继续。',
    JSON.stringify(matches.map(({ purpose, callIndex }) => ({ purpose, callIndex }))));
  return records;
}

export function presentationReviewBrief(params) {
  const presentationSpec=params.presentationSpec || params.spec?.presentationSpec;
  const manifest=params.evidenceManifest || params.experienceEvidence?.evidenceManifest;
  const {experienceEvaluation:scenarioEvaluation,impactAnalysis,milestone}=params;
  const {requirements,repositoryProfile,spec}=params;
  if (!presentationSpec && !manifest && !scenarioEvaluation) return presentation3dChecklist(params);
  const packet=buildPresentationReviewPacket({presentationSpec,manifest,scenarioEvaluation,impactAnalysis,milestone,
    requirements,repositoryProfile,spec});
  return formatPresentationReviewBrief(packet);
}

function compactExperience(evidence) {
  if (!evidence?.evidenceManifest) return evidence;
  const copy={...evidence};
  delete copy.evidenceManifest;
  return copy;
}

export async function runReviewSeat(params) {
  const {
    seat, requirements, requirementsBaseline, candidateFiles, httpTestCode, browserTestCode, executionResult,
    resolvedStaticAudit, previousIssues, bugTracker, reviewScope, knowledge, tracer,
    maxShards = null, maxMessageTokens,
  } = params;
  const basePurpose = seat
    ? `review_seat_${seat.id}`
    : (executionResult.allPassed ? 'independent_review' : 'failure_triage_review');
  const openTrackerIssues = bugTracker.filter(bug => bug.status !== 'closed' && !previousIssues.some(issue => issue.key === bug.key));
  const combinedPrevious = [...previousIssues, ...openTrackerIssues];
  const nativeBudget = params.llm?.nativeAgent && !(Number.isInteger(maxMessageTokens) && maxMessageTokens > 0)
    ? { maxMessageTokens: 160_000, maxShardTokens: 120_000, maxFilesPerShard: 128 }
    : {};
  const brief=presentationReviewBrief(params);
  const plan = planReviewMessageShards({
    repositoryProfile:params.repositoryProfile,experienceContract:params.experienceContract,experienceEvidence:compactExperience(params.experienceEvidence),
    seat,
    requirements:brief ? [requirements,brief].join('\n\n') : requirements,
    requirementsBaseline,
    candidateFiles,
    httpTestCode,
    browserTestCode,
    executionResult,
    staticAudit: resolvedStaticAudit,
    previousIssues: combinedPrevious,
    reviewScope,
    codingChecklist: knowledge,
    ...nativeBudget,
    ...(Number.isInteger(maxMessageTokens) && maxMessageTokens > 0 ? { maxMessageTokens } : {}),
  });
  const shardLimit = Number.isInteger(maxShards) && maxShards > 0 ? maxShards : plan.shards.length;
  const executedShards = plan.shards.slice(0, shardLimit);
  const truncatedReason = executedShards.length < plan.shards.length ? 'shard_limit_reached' : null;
  const shardRecords = restoreShards(executedShards, params);
  for (const shard of executedShards.slice(shardRecords.length)) {
    shardRecords.push(await executeReviewShard(shard, basePurpose, params));
  }
  const coverage = verifyShardCoverage({ plan, executedShards, shardRecords, truncatedReason });
  const record = mergeShardSeatRecords(seat, shardRecords, coverage);
  logSeatCompletion(tracer, record);
  return record;
}

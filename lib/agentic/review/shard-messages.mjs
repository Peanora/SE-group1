import path from 'node:path';
import { buildRepoMap } from '../coder/interface-index.mjs';
import { compactRequirementsPreservingClauses } from '../context-budget.mjs';

function filterByPaths(items, pathSet, extractPath) {
  if (!Array.isArray(items) || !items.length) return [];
  return items.filter(item => {
    const p = extractPath(item);
    return typeof p === 'string' && pathSet.has(p);
  });
}

function compactSuiteSummary(suite, keepDetails, extraKeys) {
  const base = {
    ok: suite?.ok,
    skipped: suite?.skipped,
    passed: suite?.passed,
    failed: suite?.failed,
  };
  if (!keepDetails || !suite) return base;
  for (const key of extraKeys) {
    if (suite[key] !== undefined) base[key] = suite[key];
  }
  return base;
}

function buildCompactExecutionSummary(fullSummary, coveredPaths, isFollowup, compactLevel = 0) {
  if (!fullSummary) return null;
  if (fullSummary.stack === 'unity') return fullSummary;
  if (!isFollowup && compactLevel === 0) return fullSummary;
  const pathSet = new Set(coveredPaths);
  const keepHttpDetails = pathSet.has('http.test.mjs') || (!isFollowup && compactLevel === 1);
  const keepBrowserDetails = pathSet.has('browser.test.mjs') || (!isFollowup && compactLevel === 1);
  const repoTest = fullSummary.repoTest
    ? {
      ok: fullSummary.repoTest.ok,
      command: fullSummary.repoTest.command,
      exitCode: fullSummary.repoTest.exitCode,
      ...(keepHttpDetails ? { failures: fullSummary.repoTest.failures } : {}),
    }
    : null;
  return {
    allPassed: fullSummary.allPassed,
    sourceUnchanged: fullSummary.sourceUnchanged,
    terminationConfirmed: fullSummary.terminationConfirmed,
    scriptSyntaxError: fullSummary.scriptSyntaxError,
    ...(repoTest ? { repoTest } : {}),
    http: compactSuiteSummary(fullSummary.http, keepHttpDetails, ['cases', 'failures', 'regressions', 'disputed']),
    browser: compactSuiteSummary(fullSummary.browser, keepBrowserDetails, ['cases', 'failures', 'diagnostics', 'repairNotes']),
  };
}

function buildScopedReviewScope(reviewScope, shardChanges, allChangedPaths) {
  if (!reviewScope) return null;
  return {
    mode: reviewScope.mode,
    ...(reviewScope.reason ? { reason: reviewScope.reason } : {}),
    baseCommit: reviewScope.baseCommit ?? null,
    ...(reviewScope.candidateCommit ? { candidateCommit: reviewScope.candidateCommit } : {}),
    ...(reviewScope.scopeNotice ? { scopeNotice: reviewScope.scopeNotice } : {}),
    changedPaths: allChangedPaths,
    changes: shardChanges,
  };
}

function buildScopedLint(lint, pathSet, isFollowup, compactLevel) {
  if (!lint) return { status: 'not_provided' };
  const findings = Array.isArray(lint.findings) ? lint.findings : [];
  if (!isFollowup && compactLevel === 0) return lint;
  const scoped = isFollowup
    ? filterByPaths(findings, pathSet, item => item?.path)
    : findings.slice(0, 40);
  return {
    ...lint,
    findings: scoped,
    ...(scoped.length < findings.length ? { totalFindings: findings.length, scopedToShard: true } : {}),
  };
}

function buildScopedStaticAudit(summary, pathSet, isFollowup, compactLevel) {
  if (!summary) return null;
  const findings = Array.isArray(summary.findings) ? summary.findings : [];
  if (!isFollowup && compactLevel === 0) return summary;
  const scoped = isFollowup
    ? filterByPaths(findings, pathSet, item => item?.path || item?.file)
    : findings.slice(0, 30);
  return {
    ...summary,
    findings: scoped,
    ...(scoped.length < findings.length ? { totalFindings: findings.length, scopedToShard: true } : {}),
  };
}

function buildScopedChecklist(codingChecklist, isFollowup, compactLevel) {
  if (!codingChecklist) return null;
  const items = Array.isArray(codingChecklist.items) ? codingChecklist.items : [];
  if (isFollowup || compactLevel >= 2) {
    return { version: codingChecklist.version, itemCount: items.length, inheritedFromShard1: isFollowup };
  }
  return { version: codingChecklist.version, items };
}

function normalizeIssueTargetPath(rawTarget) {
  if (typeof rawTarget !== 'string') return '';
  const cleaned = rawTarget
    .trim()
    .replaceAll('\\', '/')
    .replace(/:\d+(?:[:-]\d+)?(?:[（(、,\s].*)?$/u, '')
    .replace(/^(?:\.\/)?(?:tests|delivery\/acceptance)\//u, '');
  if (/^httpTestCode$/iu.test(cleaned)) return 'http.test.mjs';
  if (/^browserTestCode$/iu.test(cleaned)) return 'browser.test.mjs';
  return cleaned;
}

function buildScopedPreviousIssues(previousIssues, pathSet, isFollowup) {
  const list = Array.isArray(previousIssues) ? previousIssues : [];
  if (!isFollowup || !list.length) return list;
  return list.filter(issue => {
    const rawTarget = issue?.evidence?.path || issue?.target;
    const normalized = normalizeIssueTargetPath(rawTarget);
    return Boolean(normalized) && pathSet.has(normalized);
  });
}

function buildReviewShardingMeta(shardParts, singleShotUnreviewed) {
  if (shardParts.totalShards <= 1) return null;
  const base = {
    shardIndex: shardParts.shardIndex,
    totalShards: shardParts.totalShards,
    coveredPaths: shardParts.coveredPaths,
    coveredRanges: shardParts.coveredRanges,
    coverageComplete: !singleShotUnreviewed,
  };
  if (!singleShotUnreviewed) return base;
  return {
    ...base,
    omittedPaths: singleShotUnreviewed.unreviewedPaths,
    unreviewedScope: {
      reason: singleShotUnreviewed.reason,
      unreviewedPaths: singleShotUnreviewed.unreviewedPaths,
      unreviewedRangeCount: singleShotUnreviewed.unreviewedRanges.length,
      unreviewedRanges: singleShotUnreviewed.unreviewedRanges.slice(0, 20),
      incompleteShards: singleShotUnreviewed.incompleteShards,
      notice: singleShotUnreviewed.notice,
    },
  };
}

function buildSeatSpecificFields({ seat, staticAuditSummary, codingChecklist, generatedCodeLint, pathSet, isFollowup, compactLevel }) {
  if (!seat) return {};
  return {
    reviewSeat: { id: seat.id, title: seat.title, focus: seat.focus },
    staticAuditSummary: buildScopedStaticAudit(staticAuditSummary, pathSet, isFollowup, compactLevel),
    codingChecklist: buildScopedChecklist(codingChecklist, isFollowup, compactLevel),
    generatedCodeLint: buildScopedLint(generatedCodeLint, pathSet, isFollowup, compactLevel),
  };
}

function resolveShardRequirements(requirements, isFollowup, compactLevel, compactedSections) {
  const rawReq = String(requirements || '').trim();
  const reqCap = isFollowup ? 2400 : (compactLevel >= 2 ? 2800 : 6000);
  const reqText = compactRequirementsPreservingClauses(rawReq, { maxChars: reqCap, label: 'requirements' });
  if (reqText.length < rawReq.length) compactedSections.push('requirements');
  return reqText;
}

function collectDirectlyImportedFiles(candidateFilesForMap, allChangedPaths) {
  const files = Array.isArray(candidateFilesForMap) ? candidateFilesForMap : [];
  const changedSet = new Set(Array.isArray(allChangedPaths) ? allChangedPaths : []);
  if (!files.length || !changedSet.size) return [];
  const byPath = new Map(files.filter(f => f?.path).map(f => [f.path, f]));
  const imported = new Map();
  for (const changedPath of changedSet) {
    const file = byPath.get(changedPath);
    if (!file || typeof file.content !== 'string') continue;
    const baseDir = path.posix.dirname(changedPath);
    for (const match of file.content.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/gu)) {
      const resolved = path.posix.normalize(path.posix.join(baseDir, match[1]));
      for (const candidate of [resolved, `${resolved}.mjs`, `${resolved}.js`]) {
        if (!changedSet.has(candidate) && byPath.has(candidate)) {
          imported.set(candidate, byPath.get(candidate));
          break;
        }
      }
    }
  }
  return [...imported.values()];
}

function buildSupplementalRepoMap(candidateFilesForMap, reviewScope, isSharded, compactLevel, allChangedPaths = []) {
  if (compactLevel >= 2) return { repoMap: '', relatedContracts: '' };
  if (reviewScope?.mode === 'incremental') {
    const deps = collectDirectlyImportedFiles(candidateFilesForMap, allChangedPaths);
    return {
      repoMap: '',
      relatedContracts: deps.length ? buildRepoMap(deps, { maxChars: compactLevel === 1 ? 900 : 1600 }) : '',
    };
  }
  if (!isSharded) return { repoMap: '', relatedContracts: '' };
  return {
    repoMap: buildRepoMap(candidateFilesForMap || [], { maxChars: compactLevel === 1 ? 1800 : 3600 }),
    relatedContracts: '',
  };
}

function resolveShardSupplementalContext({
  requirementsBaseline, candidateFilesForMap, reviewScope, isSharded, isFollowup, compactLevel, compactedSections, allChangedPaths,
}) {
  if (isFollowup) return {};
  const fields = {};
  if (requirementsBaseline && compactLevel < 2) fields.requirementsBaseline = requirementsBaseline;
  else if (requirementsBaseline) compactedSections.push('requirementsBaseline');

  const { repoMap, relatedContracts } = buildSupplementalRepoMap(
    candidateFilesForMap, reviewScope, isSharded, compactLevel, allChangedPaths,
  );
  if (repoMap) fields.repoMap = repoMap;
  if (relatedContracts) fields.relatedContracts = relatedContracts;
  if (compactLevel > 0) compactedSections.push('executionSummary');
  return fields;
}

/**
 * Assemble the final OpenAI messages for one review shard, keeping shard-specific context minimal.
 */
export function assembleShardMessages(options) {
  const {
    seat, systemPrompt, resolveSystemPrompt = null, requirements, requirementsBaseline, executionSummary,
    staticAuditSummary, generatedCodeLint, previousIssues, reviewScope, codingChecklist,
    candidateFilesForMap, shardParts, allChangedPaths, singleShotUnreviewed = null, compactLevel = 0,
  } = options;
  const isSharded = shardParts.totalShards > 1;
  const isFollowup = shardParts.shardIndex > 1;
  const pathSet = new Set(shardParts.coveredPaths);
  const compactedSections = [];

  const reqText = resolveShardRequirements(requirements, isFollowup, compactLevel, compactedSections);
  const supplemental = resolveShardSupplementalContext({
    requirementsBaseline, candidateFilesForMap, reviewScope, isSharded, isFollowup, compactLevel, compactedSections, allChangedPaths,
  });
  const reviewSharding = buildReviewShardingMeta(shardParts, singleShotUnreviewed);
  const seatFields = buildSeatSpecificFields({
    seat, staticAuditSummary, codingChecklist, generatedCodeLint, pathSet, isFollowup, compactLevel,
  });

  const useInlineScripts = !isSharded
    && reviewScope?.mode !== 'incremental'
    && Boolean(shardParts.inlineScripts)
    && shardParts.testScripts.length === 0;
  const hasTestScripts = !useInlineScripts && shardParts.testScripts.length > 0;
  const scriptFields = useInlineScripts
    ? {
      httpTestCode: shardParts.inlineScripts.httpTestCode,
      browserTestCode: shardParts.inlineScripts.browserTestCode,
    }
    : (hasTestScripts ? { testScripts: shardParts.testScripts } : {});

  const basePayload = {
    ...seatFields,
    requirements: reqText,
    ...supplemental,
    executionSummary: buildCompactExecutionSummary(executionSummary, shardParts.coveredPaths, isFollowup, compactLevel),
    previousIssues: buildScopedPreviousIssues(previousIssues, pathSet, isFollowup),
    reviewScope: buildScopedReviewScope(reviewScope, shardParts.changes, allChangedPaths),
    ...(reviewSharding ? { reviewSharding } : {}),
    candidateFiles: shardParts.candidateFiles,
    ...(executionSummary?.stack === 'unity' ? {} : scriptFields),
  };

  const effectiveSystemPrompt = typeof resolveSystemPrompt === 'function'
    ? resolveSystemPrompt({ sharded: isSharded, hasTestScripts })
    : systemPrompt;

  const messages = [
    { role: 'system', content: effectiveSystemPrompt },
    { role: 'user', content: JSON.stringify(basePayload) },
  ];
  return { messages, payload: basePayload, compactedSections };
}

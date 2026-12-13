import {
  CONTEXT_BUDGETS,
  estimateMessagesTokens,
} from '../context-budget.mjs';
import {
  buildShardPayloadParts,
  collectReviewCorpus,
  formatRangeLabel,
  hasPartialOrMultiChunkScript,
  measureUnitPayloadTokens,
  normalizePatchChunkMetadata,
  splitSingleCorpusUnit,
} from './shard-corpus.mjs';
import { assembleShardMessages } from './shard-messages.mjs';

export { assembleShardMessages, collectReviewCorpus };

const SHARD_SAFETY_TOKENS = 280;

const PLAN_DEFAULTS = Object.freeze({
  seat: null,
  requirements: '',
  requirementsBaseline: null,
  candidateFiles: [],
  httpTestCode: '',
  browserTestCode: '',
  executionSummary: null,
  staticAuditSummary: null,
  generatedCodeLint: null,
  previousIssues: [],
  reviewScope: null,
  codingChecklist: null,
  maxMessageTokens: CONTEXT_BUDGETS.review_shard,
  maxShardTokens: 14_000,
  maxFilesPerShard: 8,
});

function measureSkeletonOverhead(assemblerBase, shardIndex, totalShards, targetMessageTokens) {
  const emptyParts = {
    shardIndex,
    totalShards,
    candidateFiles: [],
    testScripts: [],
    changes: [],
    coveredPaths: [],
    coveredRanges: [],
    units: [],
  };
  for (let compactLevel = 0; compactLevel <= 2; compactLevel += 1) {
    const { messages } = assembleShardMessages({ ...assemblerBase, shardParts: emptyParts, compactLevel });
    const tokens = estimateMessagesTokens(messages);
    if (tokens <= targetMessageTokens - 1024 || compactLevel === 2) {
      return { overheadTokens: tokens, compactLevel };
    }
  }
  return { overheadTokens: 0, compactLevel: 2 };
}

function packUnitsAgainstMessageBudget({
  splitUnits,
  corpus,
  assemblerBase,
  targetMessageTokens,
  maxShardTokens,
  maxFilesPerShard,
}) {
  const emittedSmallPaths = new Set();
  const packedBuckets = [];
  const queue = [...splitUnits];
  let current = [];
  let currentUnitTokens = 0;

  function buildFor(units, shardIdx, totalHint, dryEmitted) {
    const useInlineScripts = totalHint <= 1 && !corpus.incremental && !hasPartialOrMultiChunkScript(units);
    const parts = buildShardPayloadParts(units, {
      shardIndex: shardIdx,
      totalShards: totalHint,
      corpus,
      emittedSmallPaths: dryEmitted,
      useInlineScripts,
    });
    const compactLevel = shardIdx === 1 ? assemblerBase.shard1CompactLevel : assemblerBase.followupCompactLevel;
    const built = assembleShardMessages({ ...assemblerBase, shardParts: parts, compactLevel });
    return { parts, built, messageTokens: estimateMessagesTokens(built.messages) };
  }

  function flushCurrent() {
    for (const u of current) {
      if (corpus.smallChangesByPath.has(u.path)) emittedSmallPaths.add(u.path);
    }
    packedBuckets.push({ units: current, unitTokens: currentUnitTokens });
    current = [];
    currentUnitTokens = 0;
  }

  while (queue.length > 0) {
    const unit = queue.shift();
    const shardIdx = packedBuckets.length + 1;
    const totalHint = packedBuckets.length === 0 && queue.length === 0
      ? 1
      : Math.max(2, shardIdx + (queue.length > 0 ? 1 : 0));
    const overCount = current.length >= maxFilesPerShard;
    const overFileBudget = current.length > 0 && currentUnitTokens + unit.estimatedTokens > maxShardTokens;

    if (overCount || overFileBudget) {
      flushCurrent();
      queue.unshift(unit);
      continue;
    }

    const candidateUnits = [...current, unit];
    const dryEmitted = new Set(emittedSmallPaths);
    const probe = buildFor(candidateUnits, shardIdx, totalHint, dryEmitted);
    const probeTarget = Math.max(512, targetMessageTokens - 32);

    if (probe.messageTokens <= probeTarget) {
      current = candidateUnits;
      currentUnitTokens += unit.estimatedTokens;
      continue;
    }

    if (current.length > 0) {
      flushCurrent();
      queue.unshift(unit);
      continue;
    }

    // Single unit exceeded targetMessageTokens: re-split tighter against actual overshoot.
    const emptyOverhead = measureSkeletonOverhead(assemblerBase, shardIdx, totalHint, targetMessageTokens).overheadTokens;
    const overshoot = Math.max(0, probe.messageTokens - probeTarget);
    const tighterCap = Math.max(
      256,
      Math.min(
        targetMessageTokens - emptyOverhead - SHARD_SAFETY_TOKENS,
        unit.estimatedTokens - overshoot - SHARD_SAFETY_TOKENS,
      ),
    );
    const resplitCount = unit._resplitCount || 0;
    const reSplit = resplitCount < 2
      ? splitSingleCorpusUnit(unit, tighterCap).map(part => ({ ...part, _resplitCount: resplitCount + 1 }))
      : [unit];
    if (reSplit.length > 1) {
      queue.unshift(...reSplit);
      continue;
    }
    if (corpus.smallChangesByPath.has(unit.path)) emittedSmallPaths.add(unit.path);
    packedBuckets.push({ units: [unit], unitTokens: unit.estimatedTokens });
  }

  if (current.length > 0) {
    flushCurrent();
  }
  return packedBuckets;
}

function resolvePlanOptions(options = {}) {
  const out = {
    ...PLAN_DEFAULTS,
    systemPrompt: options.systemPrompt,
    resolveSystemPrompt: options.resolveSystemPrompt ?? null,
  };
  for (const key of Object.keys(PLAN_DEFAULTS)) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

function tryBuildUnshardedPlan(opts, corpus, provisionalBase) {
  if (corpus.incremental) return null;
  if (corpus.sourceUnits.length > opts.maxFilesPerShard) return null;
  let sourceTokens = 0;
  for (const unit of corpus.sourceUnits) {
    sourceTokens += measureUnitPayloadTokens(unit);
  }
  if (sourceTokens > opts.maxShardTokens) return null;

  const parts = buildShardPayloadParts(corpus.units, {
    shardIndex: 1,
    totalShards: 1,
    corpus,
    emittedSmallPaths: new Set(),
    useInlineScripts: true,
  });
  const built = assembleShardMessages({ ...provisionalBase, shardParts: parts, compactLevel: 0 });
  const messageTokens = estimateMessagesTokens(built.messages);
  if (messageTokens > opts.maxMessageTokens) return null;

  return {
    corpus,
    shards: [{
      _planned: true,
      shardIndex: 1,
      totalShards: 1,
      estimatedTokens: sourceTokens,
      messageTokens,
      files: parts.candidateFiles,
      testScripts: parts.testScripts,
      changes: parts.changes,
      coveredPaths: parts.coveredPaths,
      coveredRanges: parts.coveredRanges,
      compactedSections: built.compactedSections,
      messages: built.messages,
      payload: built.payload,
      overBudget: false,
    }],
    totalShards: 1,
    maxMessageTokens: opts.maxMessageTokens,
  };
}

/**
 * Plan bounded review shards whose final assembled OpenAI messages target CONTEXT_BUDGETS.review_shard.
 */
export function planReviewMessageShards(rawOptions = {}) {
  const opts = resolvePlanOptions(rawOptions);
  const { maxMessageTokens, maxShardTokens, maxFilesPerShard } = opts;
  const corpus = collectReviewCorpus(opts);
  const provisionalBase = {
    ...opts,
    candidateFilesForMap: opts.candidateFiles,
    allChangedPaths: corpus.allChangedPaths,
  };

  const unsharded = tryBuildUnshardedPlan(opts, corpus, provisionalBase);
  if (unsharded) return unsharded;

  const s1 = measureSkeletonOverhead(provisionalBase, 1, 2, maxMessageTokens);
  const sN = measureSkeletonOverhead(provisionalBase, 2, 2, maxMessageTokens);
  const assemblerBase = {
    ...provisionalBase,
    shard1CompactLevel: s1.compactLevel,
    followupCompactLevel: sN.compactLevel,
  };

  const effectiveUnitCap = Math.min(
    maxShardTokens,
    Math.max(512, maxMessageTokens - Math.max(s1.overheadTokens, sN.overheadTokens) - SHARD_SAFETY_TOKENS),
  );
  const splitUnits = corpus.units.flatMap(unit => splitSingleCorpusUnit(unit, effectiveUnitCap));

  const buckets = splitUnits.length
    ? packUnitsAgainstMessageBudget({
      splitUnits,
      corpus,
      assemblerBase,
      targetMessageTokens: maxMessageTokens,
      maxShardTokens,
      maxFilesPerShard,
    })
    : [{ units: [], unitTokens: 0 }];

  normalizePatchChunkMetadata(buckets);

  const totalShards = buckets.length;
  const emittedSmallPaths = new Set();
  const shards = buckets.map((bucket, idx) => {
    const shardIndex = idx + 1;
    const useInlineScripts = totalShards === 1 && !corpus.incremental && !hasPartialOrMultiChunkScript(bucket.units);
    const parts = buildShardPayloadParts(bucket.units, {
      shardIndex,
      totalShards,
      corpus,
      emittedSmallPaths,
      useInlineScripts,
    });
    const compactLevel = shardIndex === 1 ? s1.compactLevel : sN.compactLevel;
    const built = assembleShardMessages({ ...assemblerBase, shardParts: parts, compactLevel });
    const messageTokens = estimateMessagesTokens(built.messages);
    return {
      _planned: true,
      shardIndex,
      totalShards,
      estimatedTokens: bucket.unitTokens,
      messageTokens,
      files: parts.candidateFiles,
      testScripts: parts.testScripts,
      changes: parts.changes,
      coveredPaths: parts.coveredPaths,
      coveredRanges: parts.coveredRanges,
      compactedSections: built.compactedSections,
      messages: built.messages,
      payload: built.payload,
      overBudget: messageTokens > maxMessageTokens,
    };
  });

  return {
    corpus,
    shards,
    totalShards,
    maxMessageTokens,
  };
}

/**
 * Build an explicit unreviewed-scope report when review completeness cannot be guaranteed.
 */
export function buildUnreviewedScope({ reason, unreviewedRanges = [], incompleteShards = [], emptyScope = false }) {
  const unreviewedPaths = [...new Set(unreviewedRanges.map(r => r.path).filter(Boolean))];
  const rangeLabels = unreviewedRanges.slice(0, 12).map(formatRangeLabel);
  const moreCount = Math.max(0, unreviewedRanges.length - rangeLabels.length);
  const fallbackLabel = emptyScope ? '空审查范围（仅元数据/执行摘要）' : '未知范围';
  const scopeText = rangeLabels.length
    ? `${rangeLabels.join('、')}${moreCount > 0 ? ` 等共 ${unreviewedRanges.length} 段` : ''}`
    : (unreviewedPaths.length ? unreviewedPaths.join('、') : fallbackLabel);
  const shardText = incompleteShards.length ? `（未完成分片：${incompleteShards.join(', ')}）` : '';
  return {
    reason,
    unreviewedPaths,
    unreviewedRanges,
    incompleteShards,
    notice: `审查完整性无法保证（${reason}）${shardText}，未审范围：${scopeText}。`,
  };
}

function collectShardCoverageOutcome(plannedShards, shardRecords) {
  const coveredPaths = new Set();
  const incompleteShards = [];
  const unreviewedRanges = [];
  let allIncompleteEmpty = true;
  for (let idx = 0; idx < plannedShards.length; idx += 1) {
    const planned = plannedShards[idx];
    const record = shardRecords[idx];
    if (!record?.complete) {
      incompleteShards.push(planned.shardIndex);
      if (planned.coveredRanges.length > 0 || planned.coveredPaths.length > 0) {
        allIncompleteEmpty = false;
      }
      unreviewedRanges.push(...planned.coveredRanges);
      continue;
    }
    for (const p of planned.coveredPaths) coveredPaths.add(p);
  }
  return {
    coveredPaths: [...coveredPaths],
    incompleteShards,
    unreviewedRanges,
    emptyScope: incompleteShards.length > 0 && allIncompleteEmpty,
  };
}

function resolveCoverageFailureReason(truncatedReason, incompleteShards, allShardsMatched) {
  if (truncatedReason) return truncatedReason;
  if (incompleteShards.length) return 'incomplete_shards';
  return allShardsMatched ? null : 'shard_count_mismatch';
}

/**
 * Verify whether executed shards completely covered every planned review unit without omission.
 */
export function verifyShardCoverage({ plan, executedShards = [], shardRecords = [], truncatedReason = null }) {
  const plannedShards = Array.isArray(plan?.shards) ? plan.shards : [];
  const totalShards = plan?.totalShards ?? executedShards.length;
  const { coveredPaths, incompleteShards, unreviewedRanges, emptyScope } = collectShardCoverageOutcome(plannedShards, shardRecords);
  const allShardsMatched = plannedShards.length === totalShards
    && executedShards.length === totalShards
    && shardRecords.length === totalShards;
  const reason = resolveCoverageFailureReason(truncatedReason, incompleteShards, allShardsMatched);
  const complete = !reason;
  return {
    complete,
    totalShards,
    completedShards: shardRecords.filter(r => r?.complete).length,
    coveredPaths,
    unreviewedScope: complete
      ? null
      : buildUnreviewedScope({ reason, unreviewedRanges, incompleteShards, emptyScope }),
  };
}

/**
 * Unified token-budget estimator, slot-based prompt assembler, deterministic file sharding,
 * and context-governance telemetry for all agentic LLM calls.
 */

import { compactRequirementsPreservingClauses } from './requirement-compaction.mjs';

export { compactRequirementsPreservingClauses };

export const CONTEXT_BUDGETS = Object.freeze({
  meeting: 18_000,
  spec: 20_000,
  planning: 20_000,
  design_review: 20_000,
  coder_base: 14_000,
  coder_turn: 48_000,
  http_acceptance: 20_000,
  playwright: 18_000,
  review_shard: 20_000,
});

const PRIORITY_TRIM_ORDER = Object.freeze(['low', 'medium', 'high']);

function isCjkCode(code) {
  return (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF);
}

const JSON_PUNCT_CODES = new Set([123, 125, 91, 93, 34, 58, 44]);

/**
 * Zero-dependency weighted token estimator accounting for CJK density, JSON punctuation,
 * and ASCII prose. Designed to slightly overestimate rather than undercount.
 * @param {unknown} input
 * @returns {number}
 */
export function estimateTokens(input) {
  if (input == null) return 0;
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  if (!text) return 0;
  let cjk = 0;
  let punct = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isCjkCode(code)) cjk += 1;
    else if (JSON_PUNCT_CODES.has(code)) punct += 1;
    else other += 1;
  }
  const weighted = Math.ceil(cjk * 0.85 + punct * 0.45 + other * 0.28);
  return Math.max(1, weighted);
}

/**
 * Estimate total prompt tokens for an OpenAI-compatible message list + optional tool schemas.
 * @param {Array<Object>} messages
 * @param {Array<Object>} [tools]
 * @returns {number}
 */
export function estimateMessagesTokens(messages = [], tools = []) {
  let total = 0;
  for (const msg of Array.isArray(messages) ? messages : []) {
    total += 6;
    total += estimateTokens(msg?.content);
    if (Array.isArray(msg?.tool_calls)) total += estimateTokens(msg.tool_calls);
    total += estimateTokens(msg?.extra_content) + estimateTokens(msg?.tool_call_id) + estimateTokens(msg?.name);
  }
  if (Array.isArray(tools) && tools.length) total += estimateTokens(tools);
  return total;
}

/**
 * Deterministically clip long text preserving head + tail with an explicit omission marker.
 * @param {string} text
 * @param {number} maxChars
 * @param {string} [label]
 */
export function clipTextHeadTail(text, maxChars, label = 'content') {
  const str = String(text ?? '');
  if (!str || maxChars <= 0 || str.length <= maxChars) return str;
  const marker = `\n... [${label}: compacted from ${str.length} chars] ...\n`;
  if (maxChars <= marker.length + 32) return `${str.slice(0, Math.max(16, maxChars - 16))}...[clipped]`;
  const usable = maxChars - marker.length;
  const headLen = Math.floor(usable * 0.68);
  const tailLen = Math.max(0, usable - headLen);
  return `${str.slice(0, headLen)}${marker}${tailLen ? str.slice(-tailLen) : ''}`;
}

function charsForTokens(text, targetTokens) {
  const est = estimateTokens(text);
  if (est <= targetTokens) return text.length;
  const ratio = targetTokens / Math.max(1, est);
  return Math.max(32, Math.floor(text.length * ratio * 0.92));
}

function sumSlotTokens(entries) {
  let sum = 0;
  for (const entry of entries) sum += entry.tokens;
  return sum;
}

function trimSlotEntry(entry, reduceBy) {
  const minTokens = entry.minTokens ?? (entry.priority === 'high' ? 120 : 0);
  const nextTarget = Math.max(minTokens, entry.tokens - reduceBy);
  if (nextTarget >= entry.tokens) return 0;
  const before = entry.tokens;
  if (nextTarget <= 0) {
    entry.text = `[${entry.id}: omitted to stay within context budget (${before} est. tokens)]`;
  } else {
    const targetChars = charsForTokens(entry.text, nextTarget);
    entry.text = entry.preserveClauses
      ? compactRequirementsPreservingClauses(entry.text, { maxChars: targetChars, label: entry.id })
      : clipTextHeadTail(entry.text, targetChars, entry.id);
  }
  entry.tokens = estimateTokens(entry.text);
  entry.truncated = true;
  return Math.max(0, before - entry.tokens);
}

/**
 * Assemble prioritized prompt sections under a strict token ceiling.
 * Mandatory ('required') slots are never silently dropped; exceeding hard cap fails closed.
 * @param {{ budgetTokens: number, hardMaxTokens?: number, label?: string, slots: Array<{ id: string, priority?: 'required'|'high'|'medium'|'low'|string, content: string, minTokens?: number, preserveClauses?: boolean }> }} options
 */
export function assembleBudgetedSlots({
  budgetTokens,
  hardMaxTokens = Math.ceil(budgetTokens * 1.15),
  label = 'prompt',
  slots = [],
}) {
  const entries = slots
    .filter(s => typeof s?.content === 'string' && s.content.length > 0)
    .map(s => ({
      id: s.id || 'slot',
      priority: s.priority || 'medium',
      minTokens: s.minTokens,
      preserveClauses: Boolean(s.preserveClauses),
      text: s.content,
      tokens: estimateTokens(s.content),
      truncated: false,
    }));

  const requiredTokens = sumSlotTokens(entries.filter(e => e.priority === 'required'));
  if (requiredTokens > hardMaxTokens) {
    throw Object.assign(
      new Error(`Context budget exceeded for ${label}: mandatory sections require ~${requiredTokens} tokens (hard cap ${hardMaxTokens}).`),
      { code: 'context_budget_exceeded', requiredTokens, hardMaxTokens, label },
    );
  }

  let excess = sumSlotTokens(entries) - budgetTokens;
  if (excess > 0) {
    for (const tier of PRIORITY_TRIM_ORDER) {
      const candidates = entries.filter(e => e.priority === tier).sort((a, b) => b.tokens - a.tokens);
      for (const entry of candidates) {
        if (excess <= 0) break;
        excess -= trimSlotEntry(entry, excess);
      }
    }
  }

  const text = entries.map(e => e.text).join('\n');
  const estimatedTokens = estimateTokens(text);
  const truncatedSections = entries.filter(e => e.truncated).map(e => e.id);
  return {
    text,
    estimatedTokens,
    compacted: truncatedSections.length > 0,
    truncatedSections,
  };
}

function charTokenWeight(code) {
  if (isCjkCode(code)) return 0.85;
  if (JSON_PUNCT_CODES.has(code)) return 0.45;
  return 0.28;
}

function jsonEscapedCharWeight(code) {
  // Account for JSON string escaping (\", \\, \n, \r, \t, control chars) when sizing JSON-embedded content.
  if (code === 34 || code === 92) return 0.45 + 0.28;
  if (code === 10 || code === 13 || code === 9) return 0.28 * 2;
  if (code < 0x20) return 0.28 * 6;
  return charTokenWeight(code);
}

function measureUnitTokens(text, jsonAware) {
  return estimateTokens(jsonAware ? JSON.stringify(text) : text);
}

function extractRawLine(line, lineNo, hasLinePrefix) {
  if (!hasLinePrefix) return line;
  const prefix = `${lineNo}: `;
  return line.startsWith(prefix) ? line.slice(prefix.length) : line;
}

function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF;
}

function adjustForSurrogate(rawLine, offset, minOffset) {
  if (offset < rawLine.length && offset > minOffset && isHighSurrogate(rawLine.charCodeAt(offset - 1))) {
    return offset - 1;
  }
  return offset;
}

function scanSingleLineEndOffset(rawLine, startOffset, bodyBudget, weightFn) {
  const totalLen = rawLine.length;
  let endOffset = startOffset;
  let weight = 0;
  while (endOffset < totalLen) {
    const w = weightFn(rawLine.charCodeAt(endOffset));
    if (endOffset > startOffset && Math.ceil(weight + w) > bodyBudget) break;
    weight += w;
    endOffset += 1;
  }
  return Math.max(startOffset + 1, adjustForSurrogate(rawLine, endOffset, startOffset + 1));
}

function fitSingleLineSegment(rawLine, lineNo, startOffset, initialEnd, maxTokens, jsonAware) {
  let endOffset = Math.min(rawLine.length, initialEnd);
  let formatted = `${lineNo}[${startOffset}..${endOffset}]: ${rawLine.slice(startOffset, endOffset)}`;
  let segTokens = measureUnitTokens(formatted, jsonAware) + 24;
  while (segTokens > maxTokens && endOffset > startOffset + 1) {
    const shrink = Math.max(1, Math.floor((endOffset - startOffset) * 0.1));
    endOffset = adjustForSurrogate(rawLine, Math.max(startOffset + 1, endOffset - shrink), startOffset + 1);
    formatted = `${lineNo}[${startOffset}..${endOffset}]: ${rawLine.slice(startOffset, endOffset)}`;
    segTokens = measureUnitTokens(formatted, jsonAware) + 24;
  }
  return { endOffset, formatted, segTokens };
}

function nextOffsetWithOverlap(rawLine, startOffset, endOffset) {
  const span = endOffset - startOffset;
  const overlap = Math.min(128, Math.floor(span / 8));
  const candidate = Math.max(startOffset + 1, endOffset - overlap);
  if (candidate < rawLine.length && candidate > startOffset + 1 && isHighSurrogate(rawLine.charCodeAt(candidate - 1))) {
    return candidate + 1;
  }
  return candidate;
}

function splitLongSingleLine(file, lineNo, rawLine, maxTokens, { jsonAware = false } = {}) {
  const chunks = [];
  const weightFn = jsonAware ? jsonEscapedCharWeight : charTokenWeight;
  const totalLen = rawLine.length;
  let startOffset = 0;

  while (startOffset < totalLen) {
    const headerTokens = measureUnitTokens(`${lineNo}[${startOffset}..${totalLen}]: `, jsonAware);
    const bodyBudget = Math.max(32, maxTokens - 24 - headerTokens);
    const initialEnd = scanSingleLineEndOffset(rawLine, startOffset, bodyBudget, weightFn);
    const { endOffset, formatted, segTokens } = fitSingleLineSegment(rawLine, lineNo, startOffset, initialEnd, maxTokens, jsonAware);

    chunks.push({
      path: file.path,
      ...(file.kind ? { kind: file.kind } : {}),
      startLine: lineNo,
      endLine: lineNo,
      startOffset,
      endOffset,
      lineLength: totalLen,
      partial: true,
      content: formatted,
      estimatedTokens: segTokens,
    });

    if (endOffset >= totalLen) break;
    startOffset = nextOffsetWithOverlap(rawLine, startOffset, endOffset);
  }

  return chunks;
}

function flushLineChunk(chunks, file, chunkLines, startLine, endLine, totalEndLine, baseLine, jsonAware) {
  if (!chunkLines.length) return;
  const content = chunkLines.join('\n');
  chunks.push({
    path: file.path,
    ...(file.kind ? { kind: file.kind } : {}),
    startLine,
    endLine,
    partial: startLine > baseLine || endLine < totalEndLine,
    content,
    estimatedTokens: measureUnitTokens(content, jsonAware) + 24,
  });
}

/**
 * Losslessly split a single file entry into bounded chunks preserving exact line numbers
 * and character offsets for super-long single lines (never clipping middle content).
 */
export function splitLargeFileEntry(file, maxTokens, { jsonAware = false } = {}) {
  const safeMax = Math.max(128, Math.floor(Number(maxTokens) || 2000));
  const lines = String(file.content ?? '').split('\n');
  const baseLine = Number.isInteger(file.startLine) && file.startLine >= 1 ? file.startLine : 1;
  const hasLinePrefix = Number.isInteger(file.startLine) && lines.length > 0 && lines[0].startsWith(`${baseLine}: `);
  const totalEndLine = baseLine + lines.length - 1;
  const chunks = [];

  let chunkLines = [];
  let chunkStartLine = baseLine;
  let chunkTokens = 24;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = baseLine + i;
    const rawLine = extractRawLine(lines[i], lineNo, hasLinePrefix);
    const numbered = `${lineNo}: ${rawLine}`;
    const lineTokens = measureUnitTokens(numbered, jsonAware) + 1;

    if (lineTokens + 24 > safeMax) {
      flushLineChunk(chunks, file, chunkLines, chunkStartLine, lineNo - 1, totalEndLine, baseLine, jsonAware);
      chunkLines = [];
      chunkTokens = 24;
      chunks.push(...splitLongSingleLine(file, lineNo, rawLine, safeMax, { jsonAware }));
      chunkStartLine = lineNo + 1;
      continue;
    }

    if (chunkLines.length > 0 && chunkTokens + lineTokens > safeMax) {
      flushLineChunk(chunks, file, chunkLines, chunkStartLine, lineNo - 1, totalEndLine, baseLine, jsonAware);
      chunkLines = [];
      chunkTokens = 24;
      chunkStartLine = lineNo;
    }

    if (chunkLines.length === 0) chunkStartLine = lineNo;
    chunkLines.push(numbered);
    chunkTokens += lineTokens;
  }

  flushLineChunk(chunks, file, chunkLines, chunkStartLine, totalEndLine, totalEndLine, baseLine, jsonAware);
  return chunks;
}

function expandFilesToUnits(list, maxShardTokens, jsonAware) {
  const unitCap = maxShardTokens >= 2400
    ? Math.floor(maxShardTokens * 0.85)
    : Math.max(128, maxShardTokens);
  const units = [];
  for (const file of list) {
    const est = measureUnitTokens(file.content || '', jsonAware) + 24;
    if (est <= maxShardTokens) {
      units.push({ ...file, estimatedTokens: est });
    } else {
      units.push(...splitLargeFileEntry(file, unitCap, { jsonAware }));
    }
  }
  return units;
}

function packUnitsIntoShards(units, maxShardTokens, maxFilesPerShard) {
  const shards = [];
  let current = [];
  let currentTokens = 0;
  for (const unit of units) {
    const exceeds = current.length >= maxFilesPerShard || (current.length > 0 && currentTokens + unit.estimatedTokens > maxShardTokens);
    if (exceeds) {
      shards.push({ files: current, estimatedTokens: currentTokens });
      current = [];
      currentTokens = 0;
    }
    current.push(unit);
    currentTokens += unit.estimatedTokens;
  }
  if (current.length) shards.push({ files: current, estimatedTokens: currentTokens });
  return shards;
}

/**
 * Partition candidate files into bounded shards so review calls never exceed per-call token budgets.
 * @param {Array<{ path: string, content: string, startLine?: number, endLine?: number, kind?: string }>} files
 * @param {{ maxShardTokens?: number, maxFilesPerShard?: number, jsonAware?: boolean }} [options]
 */
export function planFileShards(files = [], { maxShardTokens = 14_000, maxFilesPerShard = 8, jsonAware = false } = {}) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return [];
  const units = expandFilesToUnits(list, maxShardTokens, jsonAware);
  const shards = packUnitsIntoShards(units, maxShardTokens, maxFilesPerShard);
  return shards.map((shard, idx) => ({
    shardIndex: idx + 1,
    totalShards: shards.length,
    estimatedTokens: shard.estimatedTokens,
    files: shard.files.map(({ estimatedTokens: _ignore, ...rest }) => rest),
  }));
}

function recordPrefixReuse(state, hash, tokens) {
  if (!hash || tokens <= 0) return;
  const prev = state.seenSystemHashes.get(hash) ?? 0;
  if (prev > 0) state.duplicatePrefixTokens += tokens;
  state.seenSystemHashes.set(hash, prev + 1);
}

const toNonNegSafeInt = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);

function requestPeak(entry, fallback) {
  const native = entry.native || entry.executor === 'native' || entry.transport === 'codex-app-server';
  return native ? toNonNegSafeInt(entry.peakContextTokens) ?? 0 : fallback;
}

function applyPriorReceipt(state, receipt) {
  if (!receipt || typeof receipt !== 'object') return;
  const actual = toNonNegSafeInt(receipt.inputTokens);
  const est = toNonNegSafeInt(receipt.estimatedInputTokens);
  const cached = toNonNegSafeInt(receipt.cachedInputTokens);
  if (cached !== null) {
    state.totalCachedInputTokens += cached;
    state.cachedCount += 1;
  }
  if (actual !== null) {
    state.callCount += 1;
    state.totalActualInputTokens += actual;
    state.actualCount += 1;
    state.totalEstimatedInputTokens += est ?? actual;
    state.totalEffectiveInputTokens += actual;
    state.peakCallTokens = Math.max(state.peakCallTokens, requestPeak(receipt,actual));
    return;
  }
  if (receipt.error) return;
  state.callCount += 1;
  state.unknownUsageCalls += 1;
  if (est !== null) {
    state.totalEstimatedInputTokens += est;
    state.totalEffectiveInputTokens += est;
    state.peakCallTokens = Math.max(state.peakCallTokens, requestPeak(receipt,est));
  }
}

function restoreLedgerState(state, priorLedger) {
  const effective = toNonNegSafeInt(priorLedger?.totalEffectiveInputTokens);
  const receiptCount = toNonNegSafeInt(priorLedger?.receiptCount);
  if (effective === null || receiptCount === null) return null;
  state.callCount = toNonNegSafeInt(priorLedger.callCount) ?? receiptCount;
  state.totalEstimatedInputTokens = toNonNegSafeInt(priorLedger.totalEstimatedInputTokens) ?? effective;
  state.totalActualInputTokens = toNonNegSafeInt(priorLedger.totalActualInputTokens) ?? 0;
  state.totalCachedInputTokens = toNonNegSafeInt(priorLedger.totalCachedInputTokens) ?? 0;
  state.cachedCount = toNonNegSafeInt(priorLedger.cachedCount) ?? 0;
  state.actualCount = toNonNegSafeInt(priorLedger.actualCount) ?? 0;
  state.unknownUsageCalls = toNonNegSafeInt(priorLedger.unknownUsageCalls) ?? 0;
  state.totalEffectiveInputTokens = effective;
  state.peakCallTokens = toNonNegSafeInt(priorLedger.peakCallTokens) ?? 0;
  return receiptCount;
}

/**
 * Track per-run context budget telemetry and atomic input-token reservations across all LLM invocations.
 */
export function createContextTelemetry() {
  const state = {
    callCount: 0,
    totalEstimatedInputTokens: 0,
    totalActualInputTokens: 0,
    totalCachedInputTokens: 0,
    cachedCount: 0,
    actualCount: 0,
    unknownUsageCalls: 0,
    totalEffectiveInputTokens: 0,
    reservedInputTokens: 0,
    peakCallTokens: 0,
    compactedCount: 0,
    shardedCalls: 0,
    truncatedSections: new Set(),
    seenSystemHashes: new Map(),
    duplicatePrefixTokens: 0,
  };

  function record(entry = {}) {
    state.callCount += 1;
    const est = Math.max(0, Number(entry.estimatedInputTokens) || 0);
    state.totalEstimatedInputTokens += est;
    const observed = toNonNegSafeInt(entry.actualInputTokens);
    const cached = toNonNegSafeInt(entry.cachedInputTokens);
    if (cached !== null) {
      state.totalCachedInputTokens += cached;
      state.cachedCount += 1;
    }
    if (observed !== null) {
      state.totalActualInputTokens += observed;
      state.actualCount += 1;
    } else {
      state.unknownUsageCalls += 1;
    }
    const effective = observed ?? est;
    state.totalEffectiveInputTokens += effective;
    state.peakCallTokens = Math.max(state.peakCallTokens, requestPeak(entry,effective));
    if (entry.compacted) state.compactedCount += 1;
    if (entry.sharded) state.shardedCalls += 1;
    for (const name of Array.isArray(entry.truncated) ? entry.truncated : []) state.truncatedSections.add(String(name));
    recordPrefixReuse(state, entry.systemPrefixHash, Number(entry.systemPrefixTokens) || 0);
    return {
      purpose: entry.purpose || 'chat',
      estimatedInputTokens: est,
      actualInputTokens: observed,
      cachedInputTokens: cached,
      effectiveTokens: effective,
    };
  }

  return {
    record,
    seedFromReceipts(receipts = [], priorLedger = null) {
      const list = Array.isArray(receipts) ? receipts : [];
      const restoredCount = priorLedger && list.length >= (priorLedger.receiptCount ?? Infinity)
        ? restoreLedgerState(state, priorLedger)
        : null;
      const tail = restoredCount !== null ? list.slice(restoredCount) : list;
      if (restoredCount !== null && !priorLedger.requestPeaks && list.some(r=>r?.executor==='native' || r?.transport==='codex-app-server')) {
        state.peakCallTokens=list.slice(0,restoredCount).reduce((peak,r)=>Math.max(peak,requestPeak(r || {},r?.inputTokens ?? 0)),0);
      }
      for (const receipt of tail) applyPriorReceipt(state, receipt);
    },
    reserveInputBudget(estimatedTokens, maxTotalInputTokens) {
      const est = Math.max(0, Math.ceil(Number(estimatedTokens) || 0));
      const limit = Number(maxTotalInputTokens);
      if (Number.isFinite(limit) && limit > 0) {
        const used = state.totalEffectiveInputTokens;
        const reserved = state.reservedInputTokens;
        if (used + reserved + est > limit) {
          throw Object.assign(
            new Error(`Exceeded delivery input token budget (${used + reserved + est} > ${limit}).`),
            {
              code: 'token_budget_exceeded',
              usedTokens: used,
              reservedTokens: reserved,
              nextCallTokens: est,
              maxTotalInputTokens: limit,
            },
          );
        }
      }
      state.reservedInputTokens += est;
      return { amount: est, active: true };
    },
    settleReservation(reservation, entry = {}) {
      if (!reservation || !reservation.active) return null;
      reservation.active = false;
      state.reservedInputTokens = Math.max(0, state.reservedInputTokens - reservation.amount);
      return record({ ...entry, estimatedInputTokens: entry.estimatedInputTokens ?? reservation.amount });
    },
    releaseReservation(reservation, entry = null) {
      if (!reservation || !reservation.active) return null;
      reservation.active = false;
      state.reservedInputTokens = Math.max(0, state.reservedInputTokens - reservation.amount);
      const observed = toNonNegSafeInt(entry?.actualInputTokens);
      if (observed !== null) {
        return record({ ...entry, estimatedInputTokens: entry.estimatedInputTokens ?? reservation.amount, actualInputTokens: observed });
      }
      return null;
    },
    exportLedgerState(receiptCount = state.callCount) {
      return {
        receiptCount: Math.max(0, Number(receiptCount) || 0),
        callCount: state.callCount,
        totalEstimatedInputTokens: state.totalEstimatedInputTokens,
        totalActualInputTokens: state.totalActualInputTokens,
        totalCachedInputTokens: state.totalCachedInputTokens,
        cachedCount: state.cachedCount,
        actualCount: state.actualCount,
        unknownUsageCalls: state.unknownUsageCalls,
        totalEffectiveInputTokens: state.totalEffectiveInputTokens,
        requestPeaks: true,
        peakCallTokens: state.peakCallTokens,
      };
    },
    snapshot() {
      const denom = Math.max(1, state.totalEffectiveInputTokens || state.totalActualInputTokens || state.totalEstimatedInputTokens);
      const cacheHitRatio = state.cachedCount > 0 && state.totalActualInputTokens > 0
        ? Number(Math.min(1, state.totalCachedInputTokens / state.totalActualInputTokens).toFixed(3))
        : null;
      return {
        callCount: state.callCount,
        totalEstimatedInputTokens: state.totalEstimatedInputTokens,
        totalActualInputTokens: state.actualCount > 0 ? state.totalActualInputTokens : null,
        totalCachedInputTokens: state.cachedCount > 0 ? state.totalCachedInputTokens : null,
        cacheHitRatio,
        totalEffectiveInputTokens: state.totalEffectiveInputTokens,
        reservedInputTokens: state.reservedInputTokens,
        unknownUsageCalls: state.unknownUsageCalls,
        requestPeaks: true,
        peakCallTokens: state.peakCallTokens,
        compactedCount: state.compactedCount,
        shardedCalls: state.shardedCalls,
        truncatedSections: [...state.truncatedSections],
        duplicatePrefixRatio: Number(Math.min(1, state.duplicatePrefixTokens / denom).toFixed(3)),
      };
    },
  };
}

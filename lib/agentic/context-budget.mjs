/**
 * Unified token-budget estimator, slot-based prompt assembler, deterministic file sharding,
 * and context-governance telemetry for all agentic LLM calls.
 */

export const CONTEXT_BUDGETS = Object.freeze({
  meeting: 18_000,
  spec: 20_000,
  planning: 20_000,
  design_review: 20_000,
  coder_base: 10_000,
  coder_turn: 24_000,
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
    if (typeof msg?.content === 'string') total += estimateTokens(msg.content);
    else if (msg?.content != null) total += estimateTokens(msg.content);
    if (Array.isArray(msg?.tool_calls)) total += estimateTokens(msg.tool_calls);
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
    entry.text = clipTextHeadTail(entry.text, charsForTokens(entry.text, nextTarget), entry.id);
  }
  entry.tokens = estimateTokens(entry.text);
  entry.truncated = true;
  return Math.max(0, before - entry.tokens);
}

/**
 * Assemble prioritized prompt sections under a strict token ceiling.
 * Mandatory ('required') slots are never silently dropped; exceeding hard cap fails closed.
 * @param {{ budgetTokens: number, hardMaxTokens?: number, label?: string, slots: Array<{ id: string, priority?: 'required'|'high'|'medium'|'low', content: string, minTokens?: number }> }} options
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

function splitLargeFileEntry(file, maxTokens) {
  const lines = String(file.content ?? '').split('\n');
  const chunks = [];
  let start = 0;
  while (start < lines.length) {
    const chunkLines = [];
    let tokens = 24;
    let end = start;
    while (end < lines.length) {
      const numbered = `${end + 1}: ${lines[end]}`;
      const lineTokens = estimateTokens(numbered) + 1;
      if (chunkLines.length > 0 && tokens + lineTokens > maxTokens) break;
      const safeLine = lineTokens > maxTokens ? clipTextHeadTail(numbered, Math.max(256, maxTokens * 2), `${file.path}:L${end + 1}`) : numbered;
      chunkLines.push(safeLine);
      tokens += Math.min(lineTokens, maxTokens);
      end += 1;
    }
    chunks.push({
      path: file.path,
      startLine: start + 1,
      endLine: end,
      partial: lines.length > end || start > 0,
      content: chunkLines.join('\n'),
      estimatedTokens: tokens,
    });
    start = end;
  }
  return chunks;
}

/**
 * Partition candidate files into bounded shards so review calls never exceed per-call token budgets.
 * @param {Array<{ path: string, content: string, startLine?: number, endLine?: number }>} files
 * @param {{ maxShardTokens?: number, maxFilesPerShard?: number }} [options]
 */
export function planFileShards(files = [], { maxShardTokens = 14_000, maxFilesPerShard = 8 } = {}) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return [];
  const units = [];
  for (const file of list) {
    const est = estimateTokens(file.content || '') + 24;
    if (est <= maxShardTokens) {
      units.push({ ...file, estimatedTokens: est });
    } else {
      units.push(...splitLargeFileEntry(file, Math.max(2000, Math.floor(maxShardTokens * 0.85))));
    }
  }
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

/**
 * Track per-run context budget telemetry across all LLM invocations.
 */
export function createContextTelemetry() {
  const state = {
    callCount: 0,
    totalEstimatedInputTokens: 0,
    totalActualInputTokens: 0,
    actualCount: 0,
    peakCallTokens: 0,
    compactedCount: 0,
    shardedCalls: 0,
    truncatedSections: new Set(),
    seenSystemHashes: new Map(),
    duplicatePrefixTokens: 0,
  };

  return {
    record(entry = {}) {
      state.callCount += 1;
      const est = Math.max(0, Number(entry.estimatedInputTokens) || 0);
      state.totalEstimatedInputTokens += est;
      const actual = entry.actualInputTokens;
      const observed = Number.isSafeInteger(actual) && actual >= 0 ? actual : null;
      if (observed !== null) {
        state.totalActualInputTokens += observed;
        state.actualCount += 1;
      }
      const effective = observed ?? est;
      state.peakCallTokens = Math.max(state.peakCallTokens, effective);
      if (entry.compacted) state.compactedCount += 1;
      if (entry.sharded) state.shardedCalls += 1;
      for (const name of Array.isArray(entry.truncated) ? entry.truncated : []) state.truncatedSections.add(String(name));
      recordPrefixReuse(state, entry.systemPrefixHash, Number(entry.systemPrefixTokens) || 0);
      return { purpose: entry.purpose || 'chat', estimatedInputTokens: est, actualInputTokens: observed, effectiveTokens: effective };
    },
    snapshot() {
      const denom = Math.max(1, state.totalActualInputTokens || state.totalEstimatedInputTokens);
      return {
        callCount: state.callCount,
        totalEstimatedInputTokens: state.totalEstimatedInputTokens,
        totalActualInputTokens: state.actualCount > 0 ? state.totalActualInputTokens : null,
        peakCallTokens: state.peakCallTokens,
        compactedCount: state.compactedCount,
        shardedCalls: state.shardedCalls,
        truncatedSections: [...state.truncatedSections],
        duplicatePrefixRatio: Number(Math.min(1, state.duplicatePrefixTokens / denom).toFixed(3)),
      };
    },
  };
}

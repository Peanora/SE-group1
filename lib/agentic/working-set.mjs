import { estimateMessagesTokens, estimateTokens } from './context-budget.mjs';

export function contextOverflow(where, needed, budget) {
  return Object.assign(new Error(where + ' 的必要上下文约 ' + needed + ' token，超出 ' + budget +
    ' 的窗口。请拆分任务或缩小读取范围，未发送不完整的请求。'), {
    code: 'context_budget_exceeded', requiredTokens: needed, hardMaxTokens: budget,
  });
}

// Count provider-facing data, including function schemas. Actual billed input
// remains a separate value from the provider receipt.
export function measureWindow(before, messages, tools, budget, counters = {}) {
  const sent = estimateMessagesTokens(messages, tools);
  if (sent > budget) throw contextOverflow('Agent', sent, budget);
  return { messages, stats: { before, sent, budget, schema: estimateMessagesTokens([], tools),
    removed: Math.max(0, before - sent), duplicates: 0, invalidated: 0, ...counters } };
}

export function fitString(text, budget) {
  if (typeof text !== 'string' || estimateTokens(text) <= budget) return text;
  if (budget < 18) return '';
  let left = 0, right = Math.min(text.length, Math.ceil(budget / 0.28));
  while (left + 1 < right) {
    const mid = (left + right) >>> 1;
    if (estimateTokens(text.slice(0, mid)) <= budget - 10) left = mid;
    else right = mid;
  }
  if (/[\uD800-\uDBFF]/u.test(text[left - 1] ?? '')) left--;
  return text.slice(0, left) + '…[omitted]';
}

export function windowRecord(stats) {
  if (!stats || !Number.isSafeInteger(stats.sent)) return undefined;
  return Object.fromEntries(['before', 'sent', 'budget', 'schema', 'removed', 'duplicates', 'invalidated', 'olderGroups', 'overlapLines', 'duplicateFacts']
    .filter(k => Number.isSafeInteger(stats[k]) && stats[k] >= 0).map(k => [k, stats[k]]));
}

export function summarizeWindows(receipts = []) {
  const measured = receipts.filter(r => windowRecord(r?.contextWindow));
  const windows = measured.map(r => windowRecord(r.contextWindow));
  const reported = measured.map(r => r.inputTokens).filter(n => Number.isSafeInteger(n) && n >= 0);
  if (!windows.length) return undefined;
  const sum = key => windows.reduce((n, w) => n + (w[key] ?? 0), 0);
  return {
    ...(reported.length ? { reported: reported.length, peakReported: Math.max(...reported) } : {}),
    ...(sum('duplicateFacts') ? { duplicateFacts: sum('duplicateFacts') } : {}),
    ...(sum('overlapLines') ? { overlapLines: sum('overlapLines') } : {}),
    measured: windows.length, compacted: windows.filter(w => w.removed > 0).length,
    estimatedRemoved: sum('removed'), invalidated: sum('invalidated'), duplicates: sum('duplicates'),
    peakEstimate: Math.max(...windows.map(w => w.sent)),
  };
}

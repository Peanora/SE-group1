import { windowRecord } from '../working-set.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Receipts are separate from resumable code and test evidence. A crash after a
// billed reply must not make that reply disappear when a prior node is replayed.
// Index by call order, never by cost or by the (potentially repeated) purpose.
const filename = 'model-usage.jsonl';
const label = value => typeof value === 'string' && /^[A-Za-z0-9._:/-]{1,180}$/u.test(value) ? value : null;

function routeMetadata(receipt) {
  if (!['managed', 'native'].includes(receipt.executor)) return {};
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  return {
    executor: receipt.executor, targetId: label(receipt.targetId), nodeId: label(receipt.nodeId),
    transport: label(receipt.transport), snapshotCommit: label(receipt.snapshotCommit),
    commands: count(receipt.commands), failedCommands: count(receipt.failedCommands),
  };
}

function metadata(receipt) {
  const tokenCount = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  const estimatedInputTokens = tokenCount(receipt.estimatedInputTokens);
  const cachedInputTokens = tokenCount(receipt.cachedInputTokens);
  const inputTokens = tokenCount(receipt.inputTokens);
  const outputTokens = tokenCount(receipt.outputTokens);
  return {
    ...routeMetadata(receipt),
    contextWindow: windowRecord(receipt.contextWindow),
    role: label(receipt.role) || 'unknown', purpose: label(receipt.purpose), model: label(receipt.model),
    inputTokens, outputTokens,
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(estimatedInputTokens !== null ? { estimatedInputTokens } : {}),
    durationMs: tokenCount(receipt.durationMs), finishReason: label(receipt.finishReason),
    usageKnown: receipt.usageKnown !== false && inputTokens !== null && outputTokens !== null,
    error: receipt.error ? 'provider_error' : null,
  };
}

export function recordUsage(dir, index, receipt) {
  // One writer per run. Separate a possible torn tail from the next record.
  const entry = JSON.stringify({ index, receipt: metadata(receipt) });
  appendFileSync(path.join(dir, filename), '\n' + entry + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
}

function parseEntry(line) {
  try {
    const entry = JSON.parse(line);
    if (Number.isSafeInteger(entry?.index) && entry.receipt?.role && typeof entry.receipt.role === 'string') return entry;
  } catch { /* A partial last append is not a completed receipt. */ }
  return null;
}

export function recoverUsage(dir, resumeFrom) {
  if (!resumeFrom) return resumeFrom;
  let text;
  try { text = readFileSync(path.join(dir, filename), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return resumeFrom;
    throw error;
  }
  const priorReceipts = [...(resumeFrom.priorReceipts ?? [])];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = parseEntry(line);
    if (entry?.index === priorReceipts.length + 1) priorReceipts.push(metadata(entry.receipt));
  }
  return { ...resumeFrom, priorReceipts };
}

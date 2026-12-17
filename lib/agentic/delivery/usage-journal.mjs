import { windowRecord } from '../working-set.mjs';
import { toolReplyCodes } from '../../core/managed-reply.mjs';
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
    ...(receipt.dispatchId ? { dispatchId: label(receipt.dispatchId) } : {}),
    ...(receipt.unconfirmed === true ? { unconfirmed: true } : {}),
    contextWindow: windowRecord(receipt.contextWindow),
    role: label(receipt.role) || 'unknown', purpose: label(receipt.purpose), model: label(receipt.model),
    inputTokens, outputTokens,
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(estimatedInputTokens !== null ? { estimatedInputTokens } : {}),
    durationMs: tokenCount(receipt.durationMs), finishReason: label(receipt.finishReason),
    usageKnown: receipt.usageKnown !== false && inputTokens !== null && outputTokens !== null,
    error: toolReplyCodes.has(receipt.error) ? receipt.error : receipt.error ? 'provider_error' : null,
  };
}

export function recordStageInvocation(dir, intent) {
  // The journal contains no prompt, file or provider credentials. A torn
  // request without a matching receipt reserves one unknown-use slot.
  const entry = { intent: { dispatchId: label(intent.dispatchId), role: label(intent.role), purpose: label(intent.purpose),
    model: label(intent.model), at: new Date().toISOString() } };
  appendFileSync(path.join(dir, filename), '\n' + JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
}

export function recordUsage(dir, index, receipt) {
  // One writer per run. Separate a possible torn tail from the next record.
  const entry = JSON.stringify({ index, receipt: metadata(receipt) });
  appendFileSync(path.join(dir, filename), '\n' + entry + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
}

function parseEntry(line) {
  try {
    const entry = JSON.parse(line);
    if (entry?.intent?.dispatchId) return entry;
    if (Number.isSafeInteger(entry?.index) && entry.receipt?.role && typeof entry.receipt.role === 'string') return entry;
  } catch { /* A partial last append is not a completed receipt. */ }
  return null;
}

function readUsageJournal(dir) {
  try { return readFileSync(path.join(dir, filename), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function reconcileReceipts(text, resumeFrom) {
  const priorReceipts = [...(resumeFrom.priorReceipts ?? [])];
  const pending = new Map();
  const received = new Set(priorReceipts.map(r => r.dispatchId).filter(Boolean));
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = parseEntry(line);
    if (entry?.intent) pending.set(entry.intent.dispatchId, entry.intent);
    if (entry?.receipt?.dispatchId) {
      const id = entry.receipt.dispatchId;
      if (!received.has(id)) priorReceipts.push(metadata(entry.receipt));
      received.add(id);
    } else if (entry?.index === priorReceipts.length + 1) priorReceipts.push(metadata(entry.receipt));
  }
  for (const [id, intent] of pending) {
    if (!received.has(id)) priorReceipts.push(metadata({ ...intent, unconfirmed: true, usageKnown: false, error: 'interrupted' }));
  }
  return { ...resumeFrom, priorReceipts };
}

export function recoverUsage(dir, resumeFrom) {
  if (!resumeFrom) return resumeFrom;
  const text = readUsageJournal(dir);
  if (text === null) return resumeFrom;
  return reconcileReceipts(text, resumeFrom);
}

import { createHash } from 'node:crypto';
import { readPrompt } from '../delivery/prompt-archive.mjs';

const digest = messages => createHash('sha256').update(JSON.stringify(messages)).digest('hex');
const purposeOf = n => n === 1 ? 'independent_review' : 'independent_review_shard_' + n;
const selectionKeys = ['executor', 'targetId', 'model', 'reasoningEffort'];

function waitingForReview(frozen, last) {
  return frozen?.stage?.nodeId === 'e2e_test' && frozen.stage.execution?.allPassed === true
    && last?.nodeId === 'review' && Boolean(last.error) && last.usageKnown === false;
}

function interrupted(trace, frozen, last) {
  const ctx = trace?.inputContext;
  return trace?.status === 'failed' && ctx?.reviewMode === 'single_agent'
    && waitingForReview(frozen, last) && trace.attempt === frozen.attemptNumber
    && ctx.candidateCommit === frozen.candidate.candidateCommit && ctx.sourceHash === frozen.candidate.sourceHash;
}

function sameSelection(prior, next) {
  return prior?.executor === 'managed' && prior.targetId && prior.model && !prior.nodes && !next?.nodes
    && selectionKeys.every(k => prior[k] === (next ?? prior)[k]);
}

function validReceipt(receipt, selection, row) {
  return receipt?.executor === 'managed' && receipt.targetId === selection.targetId && receipt.model === selection.model
    && receipt.nodeId === 'review' && receipt.purpose === row.purpose && receipt.finishReason === 'stop'
    && !receipt.error && receipt.usageKnown && !receipt.commands && !receipt.failedCommands
    && receipt.inputTokens === row.inputTokens && receipt.outputTokens === row.outputTokens
    && receipt.durationMs === row.durationMs;
}

function readEntry(row, receipt, purpose, selection) {
  if (!row.fullPrompt || row.messageCount !== 2 || row.role !== 'review' || row.purpose !== purpose
      || row.model !== selection.model || row.error || !validReceipt(receipt, selection, row)) return null;
  // 'truncated' also describes the compact UI prompt. readPrompt verifies the
  // gzip digest and returns the full prompt. A clipped response is never used.
  const messages = [{ role: 'system', content: row.systemPrompt }, { role: 'user', content: row.userPrompt }];
  const content = row.responsePreview;
  if (typeof content !== 'string' || content.length >= 4000 || /\[redacted\]|已截断/iu.test(content)
      || JSON.stringify(messages).length !== row.totalChars) return null;
  const reply = JSON.parse(content);
  if (!['pass', 'fail'].includes(reply.verdict) || !Array.isArray(reply.issues)) return null;
  return { purpose, messageHash: digest(messages), content, callIndex: row.callIndex };
}

async function prefix(dir, trace, receipts, selection, count) {
  const refs = trace.promptIndex.slice(-count);
  if (refs.length !== count) return null;
  const result = [];
  for (const [i, ref] of refs.entries()) {
    const row = await readPrompt(dir, trace, ref.callIndex);
    const entry = readEntry(row, receipts[i], purposeOf(i + 1), selection);
    if (!entry) return null;
    result.push(entry);
  }
  return result;
}

// Only use this after verifying the entire execution checkpoint, including
// both independent scripts. No externally supplied answer or cross-run cache.
export async function resumeReview(dir, checkpoint, previous, selected) {
  try {
    const trace = checkpoint.priorNodeTraces?.review;
    const frozen = checkpoint.greenfieldSnapshot?.execution;
    const receipts = checkpoint.priorReceipts ?? [], last = receipts.at(-1);
    if (!sameSelection(previous, selected) || !interrupted(trace, frozen, last)) return null;
    const pending = /^independent_review_shard_(\d+)$/u.exec(last.purpose);
    const count = Number(pending?.[1]) - 1;
    if (!Number.isSafeInteger(count) || count < 1 || count >= receipts.length) return null;
    const entries = await prefix(dir, trace, receipts.slice(-count - 1, -1), previous, count);
    if (!entries) return null;
    const { candidateCommit, sourceHash } = frozen.candidate;
    const { httpHash, browserHash } = frozen.stage.scripts;
    return { candidateCommit, sourceHash, httpHash, browserHash, entries };
  } catch {
    // Corrupt, missing or ambiguous material requires a fresh review.
    return null;
  }
}

export function matchingPrefix(shards, context) {
  const prior = context.reviewPrefix;
  if (!prior || context.seat || !prior.entries.length || prior.entries.length >= shards.length) return [];
  if (prior.candidateCommit !== context.candidateCommit || prior.sourceHash !== context.sourceHash
      || prior.httpHash !== hashText(context.httpTestCode) || prior.browserHash !== hashText(context.browserTestCode)) return [];
  const exact = prior.entries.every((row, i) => row.purpose === purposeOf(i + 1)
    && shards[i].shardIndex === i + 1 && digest(shards[i].messages) === row.messageHash);
  return exact ? prior.entries : [];
}

function hashText(text) {
  return createHash('sha256').update(text ?? '').digest('hex');
}

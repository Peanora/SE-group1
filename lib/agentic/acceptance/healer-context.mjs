import { estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { fitString, measureWindow, contextOverflow } from '../working-set.mjs';

// Keep an interaction and its tool replies together. Within a batch prefer
// the failure and the documents for the assigned case over broad UI reads.
function batches(messages) {
  const groups = [];
  for (const message of messages.slice(2)) {
    if (message.role === 'assistant' || !groups.length) groups.push([]);
    groups.at(-1).push(message);
  }
  return groups;
}

function priority(message) {
  return /^FILE (?:README\.md|docs\/.*\.md) \(|^(?:Failure|Replay|Error|Invalid )/iu.test(message.content) ? 1 : 0;
}

function fitLatest(batch, budget) {
  const skeleton = batch.map(m => m.role === 'tool' ? { ...m, content: '' } : m);
  let remaining = budget - estimateMessagesTokens(skeleton);
  const replies = batch.flatMap((m, i) => m.role === 'tool' ? [{ i, rank: priority(m) }] : []);
  const minimum = replies.reduce((n, { i }) => n + Math.min(100, estimateTokens(batch[i].content)), 0);
  if (remaining < minimum) return null;
  for (const { i } of replies) {
    skeleton[i].content = fitString(batch[i].content, 100);
    remaining -= estimateTokens(skeleton[i].content);
  }
  const ranked = replies.toReversed().sort((a, b) => b.rank - a.rank);
  for (const [index, { i, rank }] of ranked.entries()) {
    const length = estimateTokens(skeleton[i].content);
    const share = rank ? remaining : Math.floor(remaining / (ranked.length - index));
    skeleton[i].content = fitString(batch[i].content, length + share);
    remaining -= estimateTokens(skeleton[i].content) - length;
  }
  return skeleton;
}

export function healerWindow(messages, tools, { limit = 48_000 } = {}) {
  const before = estimateMessagesTokens(messages, tools);
  const prefix = messages.slice(0, 2), groups = batches(messages);
  const fixed = estimateMessagesTokens(prefix, tools);
  const latest = groups.at(-1) ?? [];
  const base = latest.map(m => m.role === 'tool' ? { ...m, content: '' } : m);
  const budget = Math.min(limit, Math.max(16_000, fixed + estimateMessagesTokens(base) + 6200));
  if (before <= budget) return measureWindow(before, messages, tools, budget);
  if (fixed > budget) throw contextOverflow('浏览器修复所需的脚本与失败证据', fixed, budget);
  const kept = [];
  let room = budget - fixed;
  for (const group of groups.toReversed()) {
    const size = estimateMessagesTokens(group);
    if (size > room && kept.length) break;
    const retained = size <= room ? group : fitLatest(group, room);
    if (!retained) throw contextOverflow('浏览器修复与工具记录', fixed + size, budget);
    kept.unshift(retained);
    if (size > room) break;
    room -= size;
  }
  return measureWindow(before, prefix.concat(kept.flat()), tools, budget, { olderGroups: groups.length - kept.length });
}

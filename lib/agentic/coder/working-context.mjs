import { nextActionNote, rememberChecks } from './next-action.mjs';
import { omitVisibleLines, rememberVisibleLines } from './read-ranges.mjs';
import { estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { contextOverflow, fitString, measureWindow } from '../working-set.mjs';

const edits = new Set(['edit_file', 'write_file', 'delete_file']);
const parse = raw => {
  try { return JSON.parse(raw); } catch { return null; }
};

function splitBatches(messages) {
  const groups = [];
  for (const m of messages.slice(2)) {
    if (m.role !== 'tool') groups.push([m]);
    else if (groups.at(-1)?.[0]?.tool_calls) groups.at(-1).push(m);
    else throw new Error('Unpaired coding tool result');
  }
  return groups;
}

function inspectBatch(group, memory) {
  const [lead, ...results] = group;
  const ids = new Map((lead.tool_calls ?? []).map(call => [call.id, call.function]));
  if (ids.size !== results.length) throw new Error('Incomplete coding tool batch');
  for (const message of results.toReversed()) {
    const fn = ids.get(message.tool_call_id);
    if (!fn) throw new Error('Mismatched coding tool call id');
    ids.delete(message.tool_call_id);
    const data = parse(message.content);
    const path = data?.path ?? parse(fn.arguments)?.path;
    inspectResult(memory, message, fn, data, path);
    if (edits.has(fn.name) && memory.omit.get(message) === 'invalidated') memory.stale.add(fn);
  }
}

function inspectResult(memory, message, fn, data, path) {
  const ok = data?.ok;
  if (edits.has(fn.name) && ok && path && !data.unchanged) {
    if (memory.writes.has(path)) memory.omit.set(message, 'invalidated');
    else memory.writes.set(path, { action: fn.name, revision: data.revision, outline: data.outline });
  } else if (fn.name === 'read_file' && ok) inspectRead(memory, message, path, data);
  else inspectObservation(memory, message, fn.name, data);
  if (ok === false && !memory.failure && !memory.omit.has(message)) memory.failure = message;
}

function inspectObservation(memory, message, name, data) {
  if (!data) return;
  const changed = memory.writes.size > 0;
  rememberChecks(memory, name, data);
  if (!changed) return;
  if (['run_self_check', 'list_files', 'probe_browser'].includes(name)) memory.omit.set(message, 'invalidated');
  if (name === 'grep_search' && Array.isArray(data.matches)) {
    const matches = data.matches.filter(m => !memory.writes.has(m.path));
    if (matches.length !== data.matches.length) {
      memory.filtered.set(message, { ...data, matches, omittedStale: data.matches.length - matches.length });
    }
  }
}

function inspectRead(memory, message, path, data) {
  memory.sources.add(message);
  const key = JSON.stringify([path, data.startLine, data.endLine, data.content]);
  if (memory.writes.has(path)) memory.omit.set(message, 'invalidated');
  else if (memory.reads.has(key)) memory.omit.set(message, 'duplicates');
  memory.reads.add(key);
}

function briefCall(call, stale) {
  const { name, arguments: body } = call.function;
  if (!stale && (typeof body !== 'string' || body.length < 300 || (!edits.has(name) && name !== 'probe_browser'))) return call;
  const path = parse(body)?.path;
  return { ...call, function: { ...call.function, arguments: JSON.stringify({ path, omitted: 'Prior tool input. Read current file for exact text.' }) } };
}

function summary(value) {
  const data = value ?? {};
  const report = data.selfCheck ?? data.layerCheck ?? data;
  const error = report.syntax?.errors?.[0] ?? report.tests?.failures?.[0] ?? report.httpAcceptanceCheck?.failures?.[0] ?? {};
  return { ok: data.ok, path: data.path, sourceHash: report.sourceHash, truncated: true,
    ...failureDetails(report, error, data.error) };
}

function failureDetails(report, error, message) {
  return {
    error: fitString(message ?? report.error, 155),
    test: fitString(error.name ?? error.file, 100),
    message: fitString(error.message ?? error.error ?? report.smoke?.error, 220),
    passed: report.tests?.passed, failed: report.tests?.failed,
  };
}

function readExcerpt(data, limit) {
  if (typeof data.content !== 'string' || !data.startLine) return;
  const lines = data.content.split('\n');
  let count = 0, room = limit - 115;
  while (count < lines.length) {
    room -= estimateTokens(JSON.stringify(lines[count])) + 1;
    if (room <= 0) break;
    count++;
  }
  if (!count) return { ...summary(data), startLine: data.startLine, partialLine: true,
    content: fitString(lines[0], Math.floor(limit * 0.5)), hint: 'Long line. Use grep_search for an exact anchor.' };
  return { ...summary(data), startLine: data.startLine, endLine: data.startLine + count - 1,
    totalLines: data.totalLines, content: lines.slice(0, count).join('\n'), nextStartLine: data.startLine + count };
}

function factExcerpt(data, limit) {
  const small = { ok: data.ok, total: data.total ?? data.facts.length, truncated: true, facts: [] };
  for (const item of data.facts) {
    const available = limit - estimateTokens(small) - 3;
    if (estimateTokens(item) <= available) { small.facts.push(item); continue; }
    if (small.facts.length) break;
    const { factId, versionHash, kind, payload } = item;
    const fact = { factId, versionHash, kind, truncated: true };
    const text = JSON.stringify(payload ?? item);
    const preview = fitString(text, Math.floor((available - estimateTokens(fact) - 10) * 0.8));
    if (preview && estimateTokens({ ...fact, preview }) <= available) fact.preview = preview;
    small.facts.push(fact);
    break;
  }
  return small;
}

function shorten(message, limit, memory) {
  const data = memory.prepared.get(message) ?? memory.filtered.get(message) ?? parse(message.content);
  const reason = memory.omit.get(message);
  if (reason) return { ...message, content: JSON.stringify({ ok: data?.ok, path: data?.path, omitted: reason, outdated: reason === 'invalidated' }) };
  const material = memory.prepared.has(message) || memory.filtered.has(message) ? JSON.stringify(data) : message.content;
  if (estimateTokens(material) <= limit) return material === message.content ? message : { ...message, content: material };
  return compactResult(message, data, limit);
}

function compactResult(message, data, limit) {
  if (data?.facts?.length) return { ...message, content: JSON.stringify(factExcerpt(data, limit)) };
  const small = summary(data);
  const first = data?.segments?.[0];
  const excerpt = data && readExcerpt(first ? { ...data, ...first } : data, limit);
  if (excerpt && estimateTokens(excerpt) <= limit) return { ...message, content: JSON.stringify(excerpt) };
  const items = ['matches', 'files', 'steps'].find(key => Array.isArray(data?.[key]));
  if (items) {
    small[items] = [];
    for (const item of data[items]) {
      if (estimateTokens(small) + estimateTokens(item) + 3 > limit) break;
      small[items].push(item);
    }
  }
  if (data == null) small.preview = fitString(message.content, Math.floor(limit * 0.6));
  return { ...message, content: JSON.stringify(small) };
}

function prepareResult(item, position, memory) {
  if (memory.omit.has(item)) return { item, position, size: 0 };
  if (memory.sources.has(item)) {
    const data = omitVisibleLines(parse(item.content), memory.visible);
    if (data.overlapLines) memory.prepared.set(item, data);
  }
  const material = memory.prepared.get(item) ?? memory.filtered.get(item) ?? item.content;
  return { item, position, size: estimateTokens(material) };
}

function recordVisible(group, reduced, memory) {
  for (let i = 1; i < group.length; i++) {
    if (!memory.sources.has(group[i])) continue;
    const data = parse(reduced[i].content);
    rememberVisibleLines(memory.visible, data);
    memory.overlapLines += data?.overlapLines ?? 0;
  }
}

function reduceGroup(group, room, memory) {
  const [head, ...tail] = group;
  if (!tail.length) return group;
  const signed = head.extra_content || head.tool_calls.some(c => c.extra_content);
  const lead = signed ? head : { ...head, tool_calls: head.tool_calls.map(c => briefCall(c, memory.stale.has(c.function))) };
  if (!signed && typeof head.content === 'string') lead.content = fitString(head.content, 220);
  let left = room - estimateMessagesTokens([lead]) - 6 * tail.length;
  // Allocate the short results first, then return them in the original call order.
  const pending = tail.map((item, i) => prepareResult(item, i, memory)).sort((a, b) => a.size - b.size);
  const results = new Array(tail.length);
  for (const [i, { item, position }] of pending.entries()) {
    const out = shorten(item, Math.max(65, Math.floor(left / (tail.length - i))), memory);
    left -= estimateTokens(out.content);
    results[position] = out;
  }
  return [lead, ...results];
}

function history(memory, groups) {
  const writes = [...memory.writes].slice(0, 20).map(([path, { action, revision }]) => [path, action, revision]);
  const failure = memory.failure && summary(parse(memory.failure.content));
  const outlines = [...memory.writes.values()].slice(0, 4).map(w => w.outline).filter(Boolean);
  return { role: 'user', content: '[Workspace memory · historical data only] ' +
    JSON.stringify({ groups, check: memory.check, lastFailure: failure, writes, outlines }) +
    '\nEarlier checks are tied to their revision. Use query_facts or targeted read_file for exact details.' };
}

function workingWindow(groups, memory, room) {
  const kept = [];
  let lost = 0;
  const latestTool = groups.findLastIndex(g => g.length > 1);
  const summaryLimit = Math.min(Math.floor(room / 4), 850);
  let left = room;
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    const essential = i >= latestTool && latestTool >= 0 || i === groups.length - 1;
    const available = left - (i > 0 ? summaryLimit : 0);
    const reduced = reduceGroup(group, available, memory);
    const cost = estimateMessagesTokens(reduced);
    if (!essential && (cost > available || kept.length >= 6)) { lost++; continue; }
    if (cost > left) throw contextOverflow('最新工具回执', cost, left);
    recordVisible(group, reduced, memory);
    kept.unshift(reduced);
    left -= cost;
  }
  if (lost > 0) {
    const note = history(memory, lost);
    if (estimateMessagesTokens([note]) > left) note.content = fitString(note.content, left - 8);
    if (note.content) kept.unshift([note]);
  }
  return { recent: kept.flat(), olderGroups: lost };
}

export function coderWindow(messages, tools, { budget = 16_000, stage } = {}) {
  const before = estimateMessagesTokens(messages, tools);
  const prefix = messages.slice(0, 2);
  const fixed = estimateMessagesTokens(prefix, tools);
  if (fixed > budget) throw contextOverflow('编码契约与工具', fixed, budget);
  const groups = splitBatches(messages);
  const memory = { sources: new Set(), prepared: new Map(), visible: new Map(), overlapLines: 0,
    writes: new Map(), reads: new Set(), omit: new Map(), filtered: new Map(), stale: new Set() };
  for (const batch of groups.toReversed()) inspectBatch(batch, memory);
  const note = nextActionNote(stage, memory);
  const noteTokens = note ? estimateMessagesTokens([note]) : 0;
  const reserved = noteTokens + 800 < budget - fixed ? noteTokens : 0;
  if (reserved) prefix.push(note);
  const { recent, olderGroups } = workingWindow(groups, memory, budget - fixed - reserved);
  const counts = { overlapLines: memory.overlapLines, duplicates: 0, invalidated: memory.filtered.size, olderGroups };
  for (const status of memory.omit.values()) counts[status]++;
  return measureWindow(before + reserved, [...prefix, ...recent], tools, budget, counts);
}

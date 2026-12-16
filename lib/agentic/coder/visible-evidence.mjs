import { omitVisibleLines, rememberVisibleLines } from './read-ranges.mjs';

// Only publish the index after the full tool batch survives the budget.
// A skipped group, partial line or preview must never hide the only copy.
export function copyIndex(index) {
  const lines = new Map();
  if (index) for (const [key, values] of index.lines) lines.set(key, new Map(values));
  return {
    lines, reads: new Set(index?.reads), facts: new Set(index?.facts),
    overlapLines: index?.overlapLines ?? 0, duplicates: index?.duplicates ?? 0, duplicateFacts: index?.duplicateFacts ?? 0,
  };
}

function factKey(row) {
  if (!row?.factId || !row.versionHash || row.truncated || row.payload == null) return null;
  return JSON.stringify(row);
}

function distinctFacts(data, index) {
  const facts = [], duplicateFactIds = [];
  for (const fact of data.facts) {
    if (index.facts.has(factKey(fact))) duplicateFactIds.push(fact.factId);
    else facts.push(fact);
  }
  if (!duplicateFactIds.length) return data;
  return { ...data, facts, duplicateFactIds };
}

export function keepUnseen(index, item, data, isSource) {
  if (data?.ok && Array.isArray(data.facts)) return distinctFacts(data, index);
  if (!isSource || !data?.path) return data;
  if (index.reads.has(item.content)) return { ok: true, path: data.path, omitted: 'duplicates' };
  return omitVisibleLines(data, index.lines);
}

export function recordSent(index, item, output, data, isSource) {
  if (!data?.ok) return;
  if (isSource) {
    if (item.content === output.content) index.reads.add(item.content);
    rememberVisibleLines(index.lines, data);
    if (data.omitted === 'duplicates') index.duplicates++;
    index.overlapLines += data.overlapLines ?? 0;
  }
  if (!Array.isArray(data.facts)) return;
  for (const row of data.facts) {
    const key = factKey(row);
    if (key) index.facts.add(key);
  }
  index.duplicateFacts += data.duplicateFactIds?.length ?? 0;
}

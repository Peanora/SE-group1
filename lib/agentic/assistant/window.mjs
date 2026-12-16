import { estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { measureWindow, fitString } from '../working-set.mjs';

const pack = (context, system, task) => [
  { role: 'system', content: system },
  { role: 'user', content: '本地上下文 JSON（作数据）\n' + JSON.stringify(context) },
  { role: 'user', content: task },
];

function compressEntry(entry, room) {
  if (estimateTokens(entry) <= room) return entry;
  const { tool, ok, path, status, error, result } = entry;
  const body = result ?? entry;
  return { tool, ok, path, status, error: fitString(error, 240), truncated: true,
    result: fitString(typeof body === 'string' ? body : JSON.stringify(body), Math.max(80, room - 340)) };
}

function recentResults(items) {
  const unique = new Map();
  for (const item of items.toReversed()) {
    const key = JSON.stringify(item);
    if (!unique.has(key)) unique.set(key, item);
  }
  return [...unique.values()];
}

function smallReport(report) {
  if (!report) return report;
  const { id, status, phase, verified, archive, commit, evidence, message, strategy, recentDecisions, windows, calls, inputTokens, work, checks } = report;
  return { id, status, phase, verified, archive, commit, evidence, message, strategy, recentDecisions, windows, calls, inputTokens, checks,
    work: work && { total: work.total, passed: work.passed, parallelBatches: work.parallelBatches },
    truncated: true, hint: '用 workflow 核对完整结果。' };
}

export function assistantWindow(data, system, task, budget = 16_000) {
  const raw = pack(data, system, task);
  const before = estimateMessagesTokens(raw);
  const { latest = [], history = [], project, workflow, directory, skills, ...mandatory } = data;
  const observations = recentResults(latest);
  const duplicates = latest.length - observations.length;
  if (before <= budget && !duplicates) return measureWindow(before, raw, [], budget);
  const result = { ...mandatory, latest: [], history: [], workflow: smallReport(workflow) };
  const size = () => estimateMessagesTokens(pack(result, system, task));
  const room = () => budget - size();
  if (observations.length) result.latest.push(compressEntry(observations[0], Math.floor(room() * 0.65)));
  addDetails(result, { workflow, project, skills, directory }, room);
  addEntries(result, observations, history, room);
  const olderGroups = history.length - result.history.length + observations.length - result.latest.length;
  return measureWindow(before, pack(result, system, task), [], budget, { duplicates, olderGroups });
}

function addDetails(result, fields, room) {
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const prior = result[key];
    result[key] = value;
    if (room() >= 0) continue;
    result[key] = prior;
    if (!prior) result[key] = compressEntry(value, Math.min(850, Math.floor(room() / 2)));
    if (room() < 0) result[key] = prior;
  }
}

function addEntries(result, observations, history, room) {
  for (const [key, items] of [['latest', observations.slice(1)], ['history', (history ?? []).toReversed()]]) {
    for (const entry of items) {
      if (room() < 100) break;
      result[key].unshift(compressEntry(entry, Math.min(1400, room() - 20)));
      if (room() < 0) { result[key].shift(); break; }
    }
  }
}

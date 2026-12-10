import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ESTIMATE_HISTORY_FILENAME = 'estimate-deviation-history.json';

function historyFilePath(dataDir) {
  return path.join(dataDir, ESTIMATE_HISTORY_FILENAME);
}

/**
 * Read prior runs' estimate deviation summaries from an isolated data directory.
 * Returns an empty array when the file is missing or malformed; never fabricates entries.
 * @param {string|null|undefined} dataDir
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function readEstimateDeviationHistory(dataDir) {
  if (!dataDir || typeof dataDir !== 'string') return [];
  try {
    const raw = await readFile(historyFilePath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(item => item && typeof item === 'object');
  } catch {
    return [];
  }
}

/**
 * Append a completed run's deviation summary atomically for cross-run PIP calibration.
 * Skips persistence when the run produced zero measurable deviation samples.
 * @param {string|null|undefined} dataDir
 * @param {{ runId?: string, recordedAt?: string, summary?: { sampleCount?: number, perMetric?: Record<string, any> } }} entry
 * @param {{ maxEntries?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function appendEstimateDeviationHistory(dataDir, entry, options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 50;
  if (!dataDir || typeof dataDir !== 'string') return false;
  if (!entry || typeof entry !== 'object') return false;
  if (!Number.isFinite(entry.summary?.sampleCount) || entry.summary.sampleCount <= 0) return false;

  const existing = await readEstimateDeviationHistory(dataDir);
  const runId = String(entry.runId || '').trim();
  const filtered = runId
    ? existing.filter(item => String(item.runId || '').trim() !== runId)
    : existing;
  const record = {
    runId: runId || null,
    recordedAt: entry.recordedAt || new Date().toISOString(),
    summary: entry.summary,
  };
  const next = [...filtered, record].slice(-maxEntries);

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = historyFilePath(dataDir);
  const tempPath = `${target}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await rename(tempPath, target);
  return true;
}

/**
 * Format cross-run PIP calibration guidance for PM planning prompts.
 * Returns an empty string when there is no measured historical data.
 * @param {{ runCount?: number, perMetric?: Record<string, any> }|null|undefined} historySummary
 * @returns {string}
 */
export function formatCalibrationPromptSection(historySummary) {
  if (!historySummary || !Number.isFinite(historySummary.runCount) || historySummary.runCount <= 0) {
    return '';
  }
  const perMetric = historySummary.perMetric && typeof historySummary.perMetric === 'object'
    ? historySummary.perMetric
    : {};
  const lines = [];
  for (const [key, entry] of Object.entries(perMetric)) {
    if (entry?.status !== 'provided' || !Number.isFinite(entry.suggestedMultiplier)) continue;
    const meanPct = `${(entry.meanDeviation * 100).toFixed(1)}%`;
    const maePct = `${(entry.mae * 100).toFixed(1)}%`;
    lines.push(
      `- ${entry.label || key} (${key}): prior runs=${entry.runCount}, meanDeviation=${meanPct}, MAE=${maePct}, suggestedMultiplier=${entry.suggestedMultiplier}x`,
    );
  }
  if (!lines.length) return '';
  return [
    `## Historical Estimate Calibration (PIP Loop from ${historySummary.runCount} prior run(s))`,
    'Use these measured historical multipliers to calibrate three-point estimates for new tasks (do not copy blindly if scope differs):',
    ...lines,
  ].join('\n');
}

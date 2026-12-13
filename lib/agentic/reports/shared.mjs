export const round1 = value => Number(Number(value).toFixed(1));
export const round2 = value => Number(Number(value).toFixed(2));
export const escapeCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
export const asArray = value => (Array.isArray(value) ? value : []);

export function toNonNegNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

export function computeLatencyStats(cases = []) {
  const measured = asArray(cases).some(c => Array.isArray(c?.requestDurationsMs));
  const durations = asArray(cases)
    .flatMap(c => (measured ? asArray(c?.requestDurationsMs) : [Number(c?.durationMs)]))
    .filter(n => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (!durations.length) {
    return { count: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  }
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * 0.95) - 1));
  return {
    count: durations.length,
    avgMs: round2(sum / durations.length),
    p95Ms: round2(durations[p95Idx]),
    maxMs: round2(durations[durations.length - 1]),
  };
}

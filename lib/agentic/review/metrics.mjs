const duration = value => Number.isFinite(value) && value >= 0;
const rounded = value => Math.round(value * 100) / 100;

export function computeProcessReviewMetrics({ issues = [], seats = [], preparationMs, reworkMs,
  sloc = 0, history = [], majorRounds = 2, majorChangedLines = 50 } = {}) {
  const verified = issues.filter(issue => issue.evidenceStatus === 'verified');
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const knownEffort = verified.filter(issue => count(issue.reworkRounds) || count(issue.changedLines));
  const major = knownEffort.filter(issue => issue.reworkRounds >= majorRounds || issue.changedLines >= majorChangedLines).length;
  const minor = knownEffort.length - major;
  const Ep = duration(preparationMs) ? preparationMs : null;
  const Ea = seats.length && seats.every(seat => duration(seat.durationMs)) ? seats.reduce((sum, seat) => sum + seat.durationMs, 0) : null;
  const Er = duration(reworkMs) ? reworkMs : null;
  const density = sloc > 0 ? rounded(verified.length / (sloc / 1000)) : null;
  const baselines = history.filter(item => item.complete && Number.isFinite(item.defectDensity));
  const baseline = baselines.length ? rounded(baselines.reduce((sum, item) => sum + item.defectDensity, 0) / baselines.length) : null;
  return { Ep, Ea, Er, Ereview: [Ep, Ea, Er].every(duration) ? Ep + Ea + Er : null,
    effortUnit: 'Agent milliseconds (parallel seat durations summed; not human effort)',
    errMajor: major, errMinor: minor, unclassified: verified.length - knownEffort.length,
    classificationThresholds: { majorRounds, majorChangedLines }, defectDensity: density,
    historicalBaseline: baseline, baselineRuns: baselines.length,
    warning: baseline !== null && baseline > 0 && density !== null && density < baseline * 0.5
      ? '审查可能不够彻底；密度偏低仅作核对提示，不证明存在遗漏。' : null };
}

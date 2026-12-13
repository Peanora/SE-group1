// Separate quantitative user commitments from proposed local benchmarks.
// The controller may collect timings without making the values a release gate.
const percentile = /(?:p\s*95|95(?:th\s+percentile|\s*%|百分位))/iu;
const duration = /(\d+(?:\.\d+)?)\s*(ms\b|milliseconds?\b|毫秒|s\b|seconds?\b|秒)/iu;
const threshold = /p\s*95\s*(?:延迟|耗时|响应时间|响应时长|latency)?\s*(<=|≤|<|不超过|低于|小于|至多|under|below)\s*(\d+(?:\.\d+)?)\s*(ms\b|milliseconds?\b|毫秒|s\b|seconds?\b|秒)/iu;
const millis = (n, unit) => Number(n) * (/^(?:s|seconds?|秒)$/iu.test(unit) ? 1000 : 1);

export function requestedSampleSize(clause) {
  const match = /(\d+)\s*(?:次(?:独立)?(?:请求|调用|访问|采样|测量)|个(?:请求|样本)|requests?\b|samples?\b|measurements?\b)/iu.exec(clause);
  return match ? Number(match[1]) : 0;
}

export function parseLatencyTarget(clause) {
  const match = threshold.exec(clause);
  return match ? { ms: millis(match[2], match[3]), inclusive: ['<=', '≤', '不超过', '至多'].includes(match[1]) } : null;
}

function sourceThresholds(source) {
  return source.split(/[\n。；;]/u).flatMap(line => {
    if (!percentile.test(line)) return [];
    const match = duration.exec(line);
    return match ? [{ line: line.trim(), ms: millis(match[1], match[2]) }] : [];
  });
}

export function separateLatencyProposals(items, source) {
  const accepted = [], proposed = [];
  if (!source?.trim()) return { accepted: items, proposed };
  const explicit = sourceThresholds(source);
  for (const item of items) {
    const text = [item.testableClause, item.metric, item.requirement].join(' ');
    const amount = duration.exec(text);
    if (!percentile.test(text) || !amount) {
      accepted.push(item);
      continue;
    }
    const matches = explicit.filter(t => t.ms === millis(amount[1], amount[2]));
    const basis = matches.length === 1 ? matches[0] : explicit.length === 1 ? explicit[0] : null;
    if (basis) {
      // Preserve the operator and sample size from the source, even when the
      // planner supplied a stricter or looser number for the same target.
      accepted.push({ ...item, metric: basis.line, testableClause: basis.line });
    } else if (matches.length) {
      // Multiple routes can share a threshold. Do not merge their clauses.
      accepted.push(item);
    } else proposed.push(item);
  }
  return { accepted, proposed };
}

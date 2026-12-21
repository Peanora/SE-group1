import { createHash } from 'node:crypto';

const DEFAULT_MIN_SAMPLES = 5;
const MAX_CONCURRENCY = 64;
const MAX_TOTAL_REQUESTS = 5000;

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function validateRelativePath(rawPath) {
  const p = String(rawPath || '/').trim();
  if (!p.startsWith('/') || p.startsWith('//') || /^https?:/iu.test(p) || /[\s\0]/u.test(p)) {
    throw new Error(`性能测试仅允许针对受控运行时的相对路径，拒绝目标：${p}`);
  }
  return p;
}

function normalizeWorkload(scenarios) {
  const list = Array.isArray(scenarios) && scenarios.length
    ? scenarios
    : [{ name: 'root', method: 'GET', path: '/' }];
  return list.map((item, idx) => ({
    name: String(item.name || `step-${idx + 1}`),
    method: String(item.method || 'GET').toUpperCase(),
    path: validateRelativePath(item.path || '/'),
    headers: item.headers && typeof item.headers === 'object' ? item.headers : {},
    body: item.body ?? '',
    service: item.service ? String(item.service) : undefined,
    expectStatus: Array.isArray(item.expectStatus) ? item.expectStatus : null,
  }));
}

export function computeWorkloadDigest({ scenarios, requests, concurrency, warmup }) {
  return createHash('sha256')
    .update(JSON.stringify({ scenarios, requests, concurrency, warmup }))
    .digest('hex');
}

function classifyError(err) {
  const code = String(err?.code || '');
  if (code === 'output_limit' || code === 'queue_limit') {
    return { kind: 'runtime_rejected', code };
  }
  if (code === 'request_timeout' || err?.name === 'TimeoutError' || /timeout/iu.test(String(err?.message || ''))) {
    return { kind: 'timeout', code: code || 'timeout' };
  }
  return { kind: 'application_error', code: code || 'request_error' };
}

function isExpectedStatus(status, expected) {
  if (Array.isArray(expected) && expected.length) return expected.includes(status);
  return status >= 200 && status < 500;
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : null,
  };
}

function evaluateBaselineRegression(baseline, metrics, thresholds, workloadDigest, bottlenecks) {
  if (!baseline) return null;
  if (baseline.status !== 'pass' || baseline.workloadDigest !== workloadDigest || baseline.topology !== metrics.topology) {
    bottlenecks.push({ attribution: 'baseline_mismatch', detail: '基线运行未通过、负载摘要不一致或服务拓扑变化，基线对比不可比。' });
    return 'inconclusive';
  }
  const maxRegressionPct = Number(thresholds.maxRegressionPct ?? 25);
  if (baseline.p95Ms > 0 && metrics.p95Ms != null) {
    const pct = ((metrics.p95Ms - baseline.p95Ms) / baseline.p95Ms) * 100;
    if (pct > maxRegressionPct) {
      bottlenecks.push({
        attribution: 'baseline_regression',
        detail: `p95 时延较基线退化 ${pct.toFixed(1)}%（${baseline.p95Ms}ms -> ${metrics.p95Ms}ms，阈值 ${maxRegressionPct}%）。`,
      });
      return 'regression';
    }
  }
  return null;
}

function checkThresholdViolations(metrics, thresholds, serializedQueue, bottlenecks) {
  const errorRate = metrics.requests > 0 ? metrics.errors / metrics.requests : 1;
  if (thresholds.maxErrorRate != null && errorRate > thresholds.maxErrorRate) {
    bottlenecks.push({
      attribution: 'application_error',
      detail: `应用错误率 ${(errorRate * 100).toFixed(1)}% 超过阈值 ${(thresholds.maxErrorRate * 100).toFixed(1)}%。`,
    });
  }
  if (thresholds.maxP95Ms != null && metrics.p95Ms != null && metrics.p95Ms > thresholds.maxP95Ms) {
    bottlenecks.push({
      attribution: serializedQueue ? 'platform_queue' : 'application_latency',
      detail: `p95 时延 ${metrics.p95Ms}ms 超过阈值 ${thresholds.maxP95Ms}ms。`,
    });
  }
}

function evaluatePerfOutcome({ metrics, thresholds, baseline, workloadDigest, minSamples, serializedRuntime, concurrency }) {
  const bottlenecks = [];
  if (metrics.runtimeRejected > 0) {
    bottlenecks.push({ attribution: 'platform_budget', detail: `平台运行时拒绝了 ${metrics.runtimeRejected} 次请求（队列上限或输出协议预算耗尽），不能归因为应用缺陷。` });
    return { status: 'inconclusive', bottlenecks };
  }
  if (metrics.completed < minSamples || metrics.succeeded === 0) {
    const hasAppFail = metrics.applicationErrors > 0 || metrics.timeouts > 0;
    bottlenecks.push({
      attribution: hasAppFail ? 'application_error' : 'insufficient_samples',
      detail: metrics.succeeded === 0 ? '零成功请求，无法判定性能通过。' : `有效样本不足（${metrics.completed}/${minSamples}），无法得出可靠性能结论。`,
    });
    return { status: hasAppFail ? 'failed' : 'inconclusive', bottlenecks };
  }
  const serializedQueue = serializedRuntime && concurrency > 1;
  if (serializedQueue) {
    bottlenecks.push({ attribution: 'platform_queue', detail: `当前运行时按单请求串行调度，并发 ${concurrency} 的端到端时延包含平台排队等待。` });
  }
  checkThresholdViolations(metrics, thresholds, serializedQueue, bottlenecks);
  const regStatus = evaluateBaselineRegression(baseline, metrics, thresholds, workloadDigest, bottlenecks);
  if (regStatus) return { status: regStatus, bottlenecks };
  if (bottlenecks.some(b => b.attribution === 'application_error' || b.attribution === 'application_latency')) {
    return { status: 'failed', bottlenecks };
  }
  if (serializedQueue && thresholds.maxP95Ms != null && metrics.p95Ms > thresholds.maxP95Ms) {
    return { status: 'inconclusive', bottlenecks };
  }
  return { status: 'pass', bottlenecks };
}

async function runWarmupPhase(runtime, scenarios, warmupCount, signal) {
  for (let i = 0; i < warmupCount; i += 1) {
    signal?.throwIfAborted();
    const step = scenarios[i % scenarios.length];
    try {
      await runtime.request({ method: step.method, path: step.path, headers: step.headers, body: step.body }, step.service ? { service: step.service } : undefined);
    } catch {
      /* warmup errors are observed during measured phase */
    }
  }
}

function createPerfCollector() {
  const state = {
    endToEndSamples: [], queueWaitSamples: [], serviceSamples: [],
    statusHistogram: {}, perEndpoint: new Map(),
    completed: 0, succeeded: 0, errors: 0, timeouts: 0, runtimeRejected: 0, applicationErrors: 0,
  };
  return {
    state,
    recordSuccess(step, res, elapsed) {
      state.completed += 1;
      state.endToEndSamples.push(elapsed);
      if (Number.isFinite(res?.timing?.queueWaitMs)) state.queueWaitSamples.push(res.timing.queueWaitMs);
      if (Number.isFinite(res?.timing?.serviceMs)) state.serviceSamples.push(res.timing.serviceMs);
      const codeKey = String(res?.status ?? 'unknown');
      state.statusHistogram[codeKey] = (state.statusHistogram[codeKey] || 0) + 1;
      if (isExpectedStatus(res?.status, step.expectStatus)) state.succeeded += 1;
      else { state.errors += 1; state.applicationErrors += 1; }
      const list = state.perEndpoint.get(step.name) || [];
      list.push(elapsed);
      state.perEndpoint.set(step.name, list);
    },
    recordFailure(err, elapsed) {
      const classified = classifyError(err);
      state.errors += 1;
      if (classified.kind === 'runtime_rejected') state.runtimeRejected += 1;
      else if (classified.kind === 'timeout') state.timeouts += 1;
      else state.applicationErrors += 1;
      const key = `err:${classified.code}`;
      state.statusHistogram[key] = (state.statusHistogram[key] || 0) + 1;
      state.endToEndSamples.push(elapsed);
    },
  };
}

export async function runPerfHarness(options = {}) {
  const {
    runtime, scenarios, thresholds = {}, baseline = null, candidateCommitSha = '',
    topology = 'single-http', serializedRuntime = false, now = () => performance.now(), signal,
  } = options;
  if (!runtime || typeof runtime.request !== 'function') {
    throw new Error('性能测试需要受控运行时实例（含 request 方法）。');
  }
  const normalizedScenarios = normalizeWorkload(scenarios);
  const totalRequests = clampInt(options.requests, 40, 1, MAX_TOTAL_REQUESTS);
  const workers = clampInt(options.concurrency, 4, 1, MAX_CONCURRENCY);
  const warmupCount = clampInt(options.warmup, 4, 0, 200);
  const requiredMinSamples = clampInt(options.minSamples, DEFAULT_MIN_SAMPLES, 1, totalRequests);
  const workloadDigest = computeWorkloadDigest({ scenarios: normalizedScenarios, requests: totalRequests, concurrency: workers, warmup: warmupCount });

  await runWarmupPhase(runtime, normalizedScenarios, warmupCount, signal);
  const collector = createPerfCollector();
  let nextIndex = 0;
  const suiteStarted = now();

  async function workerLoop() {
    while (nextIndex < totalRequests && !signal?.aborted) {
      const step = normalizedScenarios[(nextIndex++) % normalizedScenarios.length];
      const started = now();
      try {
        const res = await runtime.request(
          { method: step.method, path: step.path, headers: step.headers, body: step.body },
          step.service ? { service: step.service } : undefined,
        );
        collector.recordSuccess(step, res, Math.max(0, now() - started));
      } catch (err) {
        collector.recordFailure(err, Math.max(0, now() - started));
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workers, totalRequests) }, () => workerLoop()));
  const { state } = collector;
  const totalDurationMs = Math.max(1, now() - suiteStarted);
  const latency = summarizeLatencies(state.endToEndSamples);
  const metrics = {
    requests: totalRequests, completed: state.completed, succeeded: state.succeeded,
    errors: state.errors, timeouts: state.timeouts, runtimeRejected: state.runtimeRejected,
    applicationErrors: state.applicationErrors, topology, ...latency,
    rps: Number(((state.completed / totalDurationMs) * 1000).toFixed(2)),
  };
  const { status, bottlenecks } = evaluatePerfOutcome({
    metrics, thresholds, baseline, workloadDigest, minSamples: requiredMinSamples, serializedRuntime, concurrency: workers,
  });
  return {
    status, workloadDigest, candidateCommitSha: String(candidateCommitSha || ''),
    baselineCommitSha: baseline?.candidateCommitSha || null, topology, concurrency: workers,
    warmup: warmupCount, durationMs: Number(totalDurationMs.toFixed(2)), ...metrics,
    endToEndLatency: latency,
    queueWait: state.queueWaitSamples.length ? summarizeLatencies(state.queueWaitSamples) : null,
    serviceLatency: state.serviceSamples.length ? summarizeLatencies(state.serviceSamples) : null,
    statusHistogram: state.statusHistogram,
    endpoints: Object.fromEntries([...state.perEndpoint.entries()].map(([name, vals]) => [name, summarizeLatencies(vals)])),
    bottlenecks,
  };
}

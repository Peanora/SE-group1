import { createStepEvidenceRecord } from '../../core/contracts.mjs';

const HEALTH_PATH_RE = /^\/(?:api\/)?(?:healthz?|readyz?|livez?)\/?$/iu;

export function isHealthOnlyPath(routePath) {
  return HEALTH_PATH_RE.test(String(routePath || '').trim().split(/[?#]/u)[0]);
}

function normalizeBodyText(raw) {
  if (raw == null) return '';
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

export function containsEntityValue(value, marker) {
  if (value == null) return false;
  if (typeof value !== 'object') return String(value) === String(marker);
  return Object.values(value).some(v => containsEntityValue(v, marker));
}

function bodyHasMarker(bodyText, marker) {
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return bodyText.includes(String(marker)); }
  return containsEntityValue(parsed, marker);
}

function extractBodyMatchError(bodyText, spec) {
  if (spec.expectContains != null && !bodyHasMarker(bodyText, spec.expectContains)) {
    return `响应内容缺少预期实体特征「${spec.expectContains}」`;
  }
  if (spec.expectNotContains != null && bodyHasMarker(bodyText, spec.expectNotContains)) {
    return `响应内容仍包含已应移除的实体特征「${spec.expectNotContains}」`;
  }
  return null;
}

function matchesExpectedStatus(actual, expected) {
  if (Array.isArray(expected)) return expected.includes(actual);
  if (Number.isInteger(expected)) return actual === expected;
  return actual >= 200 && actual < 300;
}

function buildStepFromRequest(stepIndex, phase, req, res, durationMs) {
  const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
  const hasAuth = Boolean(
    req.hasAuth
    || Object.keys(headers).some(k => /^(?:authorization|cookie|x-session-token|x-auth-token)$/iu.test(k)),
  );
  return createStepEvidenceRecord({
    stepIndex,
    phase,
    method: req.method || 'GET',
    pathTemplate: (req.path || '/').split('?')[0],
    principalAlias: req.principalAlias ?? null,
    hasAuth,
    status: res?.status ?? null,
    durationMs,
  });
}

async function runSingleReadback(runtime, readback, stepIndex, requestLog, statuses) {
  const startedAt = Date.now();
  const res = await runtime.request({
    method: readback.method || 'GET',
    path: readback.path,
    headers: readback.headers,
  });
  const durationMs = Date.now() - startedAt;
  const step = buildStepFromRequest(stepIndex, 'readback', readback, res, durationMs);
  requestLog.push(step);
  if (res.status) statuses[res.status] = (statuses[res.status] ?? 0) + 1;
  const bodyText = normalizeBodyText(res.body);
  if (!matchesExpectedStatus(res.status, readback.expectedStatus ?? 200)) {
    return {
      ok: false,
      persisted: false,
      error: `回读 ${step.method} ${step.path} 返回 HTTP ${res.status}，预期 ${readback.expectedStatus ?? 200}`,
    };
  }
  const contentError = extractBodyMatchError(bodyText, readback);
  if (contentError) {
    return { ok: false, persisted: false, error: `回读校验失败（未实际落库或未生效）：${contentError}` };
  }
  const verified = Boolean(readback.expectContains || readback.expectNotContains);
  return { ok: verified, persisted: verified, error: verified ? null : '回读缺少实体内容断言' };
}

function buildBusinessCaseResult(item, { passed, durationMs, requestLog, statuses, persisted, error }) {
  return {
    id: item.id || null,
    name: item.name || `${item.method || 'GET'} ${item.path || '/'}`,
    reqIds: Array.isArray(item.reqIds) ? item.reqIds : [],
    nfrIds: Array.isArray(item.nfrIds) ? item.nfrIds : [],
    matrixIds: Array.isArray(item.matrixIds) ? item.matrixIds : [],
    evidencePurpose: 'business',
    isReadinessProbe: false,
    passed,
    skipped: false,
    durationMs,
    recordedRequests: requestLog.length,
    requestLog,
    observations: {
      statuses,
      persisted,
      readbackVerified: Boolean(item.readback && persisted),
    },
    ...(error ? { error } : {}),
  };
}

function expectedTransition(item) {
  const statuses = [item.expectedStatus].flat();
  if (!item.readback || statuses.some(status => status >= 300)) return null;
  if (item.method === 'DELETE') return 'remove';
  if (['POST', 'PUT', 'PATCH'].includes(item.method) && item.readback.expectContains) return 'write';
  return null;
}

async function verifyInitialState(runtime, item, requestLog, statuses, repeatedWrite) {
  const transition = expectedTransition(item);
  if (!transition) return null;
  const read = item.readback;
  const start = Date.now();
  const response = await runtime.request({ method: 'GET', path: read.path, headers: read.headers });
  requestLog.push(buildStepFromRequest(0, 'setup', read, response, Date.now() - start));
  statuses[response.status] = 1;
  if (transition === 'write' && response.status === 404) return null;
  if (!matchesExpectedStatus(response.status, read.expectedStatus)) return '无法确认写入前的实体状态';
  const body = normalizeBodyText(response.body);
  if (transition === 'remove' && !bodyHasMarker(body, read.expectNotContains)) return '删除前未读到目标记录，无法证明删除生效';
  if (transition === 'write' && !repeatedWrite && bodyHasMarker(body, read.expectContains)) {
    return { reasonCode: 'ambiguous_write_baseline', message: '写入前已有目标值，需为新增或更新选择可区分的测试数据' };
  }
  return null;
}

async function executeOneBusinessCase(runtime, item, repeatedWrite) {
  const startedAt = Date.now();
  const requestLog = [];
  const statuses = {};
  const problem = await verifyInitialState(runtime, item, requestLog, statuses, repeatedWrite);
  if (problem) return {
    ...buildBusinessCaseResult(item, {
      passed: false, durationMs: Date.now() - startedAt, requestLog, statuses, persisted: null, error: problem.message ?? problem,
    }),
    ...(problem.reasonCode ? { reasonCode: problem.reasonCode } : {}),
  };
  const actionReq = {
    method: item.method || 'GET',
    path: item.path || '/',
    headers: item.headers,
    body: item.body,
    principalAlias: item.principalAlias ?? null,
    hasAuth: item.hasAuth,
  };
  const actionStartedAt = Date.now();
  const res = await runtime.request({
    method: actionReq.method,
    path: actionReq.path,
    headers: actionReq.headers,
    ...(actionReq.body !== undefined ? { body: actionReq.body } : {}),
  });
  const actionDuration = Date.now() - actionStartedAt;
  const actionStep = buildStepFromRequest(requestLog.length, 'action', actionReq, res, actionDuration);
  requestLog.push(actionStep);
  if (res.status) statuses[res.status] = (statuses[res.status] ?? 0) + 1;

  if (!matchesExpectedStatus(res.status, item.expectedStatus)) {
    const error = `${actionStep.method} ${actionStep.path} 返回 HTTP ${res.status}，预期 ${JSON.stringify(item.expectedStatus ?? '2xx')}`;
    return buildBusinessCaseResult(item, {
      passed: false,
      durationMs: Date.now() - startedAt,
      requestLog,
      statuses,
      persisted: false,
      error,
    });
  }

  const bodyError = extractBodyMatchError(normalizeBodyText(res.body), item);
  if (bodyError) {
    return buildBusinessCaseResult(item, {
      passed: false,
      durationMs: Date.now() - startedAt,
      requestLog,
      statuses,
      persisted: false,
      error: bodyError,
    });
  }

  if (item.readback) {
    const rb = await runSingleReadback(runtime, item.readback, requestLog.length, requestLog, statuses);
    return buildBusinessCaseResult(item, {
      passed: rb.ok,
      durationMs: Date.now() - startedAt,
      requestLog,
      statuses,
      persisted: rb.persisted,
      error: rb.error,
    });
  }

  return buildBusinessCaseResult(item, {
    passed: true,
    durationMs: Date.now() - startedAt,
    requestLog,
    statuses,
    persisted: null,
    error: null,
  });
}

function writeIdentity(item) {
  if (expectedTransition(item) !== 'write') return null;
  return JSON.stringify([item.method, item.path, item.headers, item.body, item.readback]);
}

async function executeWithBaseline(runtime, item, state) {
  // An idempotent repeat may see its own previous value. Only a successful
  // identical write and readback in this run can establish that baseline.
  const key = writeIdentity(item);
  const repeat = Boolean(key && state.lastProvenWrite === key);
  if (item.method !== 'GET') state.lastProvenWrite = null;
  const result = await executeOneBusinessCase(runtime, item, repeat);
  if (key && result.passed) state.lastProvenWrite = key;
  return result;
}

/**
 * Run frozen multi-stack HTTP business cases (action + entity readback) against
 * an already-started runtime, separate from /healthz readiness probing.
 */
export async function runMultiStackBusinessCases({ runtime, businessCases = [] }) {
  const cases = [];
  const failures = [];
  const state = { lastProvenWrite: null };
  for (const item of Array.isArray(businessCases) ? businessCases : []) {
    if (!item?.path || isHealthOnlyPath(item.path)) continue;
    try {
      const result = await executeWithBaseline(runtime, item, state);
      cases.push(result);
      if (!result.passed) failures.push({ name: result.name, message: result.error || 'Business check failed' });
    } catch (err) {
      const message = err?.message || 'Business request failed';
      cases.push(buildBusinessCaseResult(item, {
        passed: false,
        durationMs: 0,
        requestLog: [],
        statuses: {},
        persisted: false,
        error: message,
      }));
      failures.push({ name: item.name || item.path, message });
    }
  }
  const passed = cases.filter(c => c.passed).length;
  const failed = cases.length - passed;
  return {
    ok: cases.length > 0 && failed === 0,
    passed,
    failed,
    cases,
    failures,
  };
}

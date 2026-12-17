import { startRuntimeForProfile } from '../../runtime/runtime-router.mjs';
import { readProjectFiles } from '../../runtime/project-files.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { runMultiStackBusinessCases } from './http-business-runner.mjs';
import { normalizeBusinessCases, validateBusinessContract } from './http-business-contract.mjs';

// Run the same checks on a candidate and on the files unpacked from its ZIP.
function buildReadinessCase(healthPath, status, ok, durationMs) {
  return {
    name: `服务端就绪探活 (${healthPath})`,
    evidencePurpose: 'readiness',
    isReadinessProbe: true,
    passed: ok,
    skipped: false,
    durationMs,
    recordedRequests: status == null ? 0 : 1,
    requestLog: status == null ? [] : [{ stepIndex: 0, phase: 'setup', method: 'GET', path: healthPath, hasAuth: false, status, durationMs }],
    observations: { statuses: status == null ? {} : { [status]: 1 } },
  };
}

function buildUnavailableHttpSuite(readinessCase, healthPath, status, notRun) {
  return {
    ok: false, readinessOk: false, businessVerified: 0, skipped: false, passed: 0, failed: 1, notRun,
    cases: [readinessCase],
    failures: [{ name: 'healthcheck', message: `服务不可用：${healthPath} 返回 HTTP ${status}` }],
    latencyStats: null,
  };
}

function finalizeHttpProcessResult({ readinessCase, biz, problem }) {
  const missingBusiness = Boolean(problem);
  const failures = [...biz.failures];
  if (missingBusiness) {
    failures.push({ name: 'business-evidence-missing', message: problem });
  }
  return {
    ok: !missingBusiness && biz.ok,
    readinessOk: true,
    businessVerified: biz.passed,
    businessVerificationMissing: missingBusiness,
    skipped: false,
    passed: 1 + biz.passed,
    failed: biz.failed + (missingBusiness ? 1 : 0),
    notRun: 0,
    cases: [readinessCase, ...biz.cases],
    failures,
    latencyStats: null,
  };
}

async function verifyRunningService({ runtime, healthPath, contract, cases, startedAt }) {
  const res = await runtime.request({ method: 'GET', path: healthPath });
  const readinessOk = res.status >= 200 && res.status < 300;
  const readinessCase = buildReadinessCase(healthPath, res.status, readinessOk, Date.now() - startedAt);
  if (!readinessOk) return buildUnavailableHttpSuite(readinessCase, healthPath, res.status, cases.length);
  const problem = validateBusinessContract(contract);
  const biz = !problem
    ? await runMultiStackBusinessCases({ runtime, businessCases: cases })
    : { ok: false, passed: 0, failed: 0, cases: [], failures: [] };
  return finalizeHttpProcessResult({ readinessCase, biz, problem });
}

export async function closeVerificationRuntime(runtime) {
  if (!runtime || typeof runtime.stop !== 'function') return { terminationConfirmed: false };
  try {
    // In-process adapters may resolve without a receipt. A rejected promise
    // or an explicit negative receipt must never be upgraded to success.
    const result = await runtime.stop();
    return {
      terminationConfirmed: result !== false && result?.terminationConfirmed !== false,
      sourceUnchanged: result?.sourceUnchanged !== false,
    };
  } catch {
    return { terminationConfirmed: false };
  }
}

export async function checkedSourceHash(workspace, policy, sourceHash) {
  try {
    const files = await readProjectFiles(workspace, policy);
    return computeSourceHash(files, policy) === sourceHash;
  } catch {
    // A missing, invalid or unreadable tree cannot be tied to the candidate.
    return false;
  }
}

function unavailableResult(healthPath, startedAt, notRun, err) {
  return {
    ok: false, readinessOk: false, runtimeFailure: true, businessVerified: 0, skipped: false, passed: 0, failed: 1, notRun,
    cases: [buildReadinessCase(healthPath, null, false, Date.now() - startedAt)],
    failures: [{ name: 'healthcheck', message: err?.message || 'HTTP runtime failed' }],
    latencyStats: null,
  };
}

export async function runHttpProcessVerification({ workspace, stackProfile, contract, startRuntime, signal }) {
  let runtime;
  let result;
  let receipt;
  const startedAt = Date.now();
  const healthPath = stackProfile.commands?.healthcheckPath || '/healthz';
  const cases = normalizeBusinessCases(contract?.businessCases);
  try {
    const start = startRuntime ?? startRuntimeForProfile;
    runtime = await start({ workspace, profile: stackProfile, signal });
    result = await verifyRunningService({ runtime, healthPath, contract, cases, startedAt });
  } catch (err) {
    result = unavailableResult(healthPath, startedAt, cases.length, err);
  } finally {
    receipt = await closeVerificationRuntime(runtime);
  }
  const ok = result.ok && receipt.terminationConfirmed && receipt.sourceUnchanged !== false;
  return { ...result, ...receipt, ok };
}

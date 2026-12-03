import { createHash } from 'node:crypto';
import { runBrowserScenarios, browserScenarioPolicyHash } from './browser-scenarios.mjs';
import { runHttpScenarios } from './http-scenarios.mjs';
import { validateProjectFiles } from './project-files.mjs';
import { normalizeVerificationArtifact, verifyArtifact } from './verification-artifacts.mjs';
import { canonicalJSON, compileManifest, createVerificationControl, inspectVerificationProposal, normalizeVerificationBinding } from './verification-contract.mjs';
import { createWindowsSandbox } from './windows-sandbox.mjs';

export const LIGHTWEIGHT_ACCEPTANCE_FORMAT = `Return JSON {requirements, http, browser, artifacts}. Each requirement is {id, criterion, evidence:["http"|"browser"|"artifact"]}. Derive the criteria from the original request, and use the candidate only to locate interfaces. Use Edge for visible interaction and layout, HTTP for API behavior, and artifact checks for repository requirements. Each required channel must assert an observable result for that requirement. A default HTTP 200 or browser navigation/action alone does not establish business behavior.
http: an array of independent {id,sessions,steps} scenario groups. A step is {id,type,dependsOn,requirementIds} plus request:{id,method,path,session?,body?,assertions,captures?} for type "request", requests:[request,request] and expectedStatuses:[number,number] for "concurrent", or no extra fields for "restart". HTTP assertions are {id,op,path?,value?}, with op status, statusIn, jsonEquals, jsonExists, jsonLength, or textIncludes. JSON paths use $.field and [index]. Captures are {name,path} and can be referenced by {$var:name} in values or \${name} in a path after the captured step is depended on.
browser: an array of independent {id,sessions,steps} scenario groups. Each step has {id,session,requirementIds,op} plus path for goto (with optional expectedPath for redirects), or testId naming a data-testid. click takes no value, fill/select/text/value take string value, visible takes boolean value, count takes numeric value, fitsViewport takes no value, containsItem takes itemTestId and string value, itemOrder takes itemTestId and string values, drag takes targetTestId and optional sourceText and expect:"stay". Start each session with goto, perform real interactions before assertions of changed results, and make expected results independent of the candidate's claimed behavior. Each group is run on desktop and mobile Edge.
artifacts: [{id,requirementId,artifact}], with artifact {kind:"readme",path:"README.md"}, {kind:"layout",paths,readme:"README.md"}, {kind:"delivery",paths}, or {kind:"node-tests",paths} for named tests/*.test.mjs. Candidate tests are supplementary evidence only. Use [] for unused channels. Use any number of scenario groups. Keep steps below the per-group runner capacity (HTTP 40, Edge 60); keep dependencies in their group and explicitly repeat setup in a fresh group if needed. Preserve every business assertion. If an earlier validation reports capacity, reorganize into more groups without deleting any assertion.`;

const policy = createHash('sha256').update(LIGHTWEIGHT_ACCEPTANCE_FORMAT).digest('hex');
const channels = ['http', 'browser', 'artifact'];
const browserObservations = new Set(['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport']);
const validationBinding = { projectId: 'lightweight', runId: 'validation', specRevision: '0'.repeat(64), planRevision: '0'.repeat(64) };
const hash = value => createHash('sha256').update(value).digest('hex');
const stableId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(id) && !['constructor', 'prototype'].includes(id);
const record = value => value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const requireKeys = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const baseBinding = ({ projectId, runId, specRevision, planRevision }) => normalizeVerificationBinding({ projectId, runId, specRevision, planRevision });
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
function invalid(key, message) {
  throw Object.assign(new Error(message), { code: 'invalid_acceptance_plan', key });
}

function manifestInput(group, kind, binding) {
  const requirements = [...new Set(group.steps.flatMap(step => step.requirementIds))];
  const { id, sessions, steps, limits } = group;
  const proposal = { version: 1, id, name: id, sessions: [], steps: [] };
  if (kind === 'http') Object.assign(proposal, { sessions, steps, ...(limits ? { limits } : {}) });
  else {
    // The legacy compiler requires HTTP shape even when only the Edge runner is used.
    // This marker is never executed, never returned as evidence, and grants no coverage.
    proposal.steps = [{ id: 'edge_binding', type: 'request', dependsOn: [], requirementIds: requirements,
      request: { id: 'bind_snapshot', method: 'GET', path: '/', assertions: [{ id: 'edge_binding_status', op: 'status', value: 200 }] } }];
    proposal.browser = { version: 1, sessions, steps, ...(limits ? { limits } : {}) };
  }
  return { proposal, requirements, binding };
}

function hasHttpAssertion(step) {
  if (step.type === 'concurrent') return true;
  return step.request?.assertions?.some(check => check.op !== 'status' && check.op !== 'statusIn'
    || check.op === 'status' && check.value !== 200
    || check.op === 'statusIn' && check.value.every(value => value !== 200)) === true;
}
function hasBrowserAssertion(step) {
  return browserObservations.has(step.op) || step.op === 'createWithDelayedLoad' || step.op === 'drag' && Boolean(step.sourceText)
    || step.op === 'goto' && Boolean(step.expectedPath && step.expectedPath !== step.path);
}

/** Validate the post-coding plan and freeze the exact assertions reused on later candidates. */
export function validateLightweightAcceptancePlan(raw) {
  if (!requireKeys(raw, ['requirements', 'http', 'browser', 'artifacts']) || !Array.isArray(raw.requirements)
    || !raw.requirements.length || !Array.isArray(raw.http) || !Array.isArray(raw.browser) || !Array.isArray(raw.artifacts)) {
    invalid('plan-shape', '验收需要 requirements、http、browser 和 artifacts 数组，以及至少一项需求。');
  }
  const requirements = new Map();
  const covered = new Map();
  for (const item of raw.requirements) {
    if (!requireKeys(item, ['id', 'criterion', 'evidence']) || !stableId(item.id) || requirements.has(item.id)
      || typeof item.criterion !== 'string' || !item.criterion.trim() || item.criterion.length > 2000
      || !Array.isArray(item.evidence) || !item.evidence.length || new Set(item.evidence).size !== item.evidence.length
      || !item.evidence.every(channel => channels.includes(channel))) invalid('requirement-shape', '需求需要唯一编号、原始需求中的验收目标及有效证据渠道。');
    requirements.set(item.id, { id: item.id, criterion: item.criterion, evidence: [...item.evidence] });
    covered.set(item.id, new Set());
  }
  if (!raw.http.length && !raw.browser.length) invalid('missing-business-scenario', '候选源码需要至少一组独立业务场景。');
  const groupIds = new Set();
  function normalizeGroup(group, channel, index) {
    const { id = `${channel}-${index + 1}`, sessions, steps, limits } = group ?? {};
    if (!requireKeys(group, ['id', 'sessions', 'steps', 'limits']) || !stableId(id) || groupIds.has(id)
      || !Array.isArray(sessions) || !Array.isArray(steps) || !steps.length) invalid(`${channel}-group`, `${channel} 分组需要唯一编号、会话和非空步骤。`);
    groupIds.add(id);
    if (steps.some(step => !record(step) || !Array.isArray(step.requirementIds) || !step.requirementIds.length
      || step.requirementIds.some(id => !requirements.has(id)) || channel === 'http' && step.type === 'artifact')) {
      invalid(`${channel}/${id}/step`, `${id} 的步骤须关联已定义的需求。仓库和项目测试放在 artifacts。`);
    }
    let manifest;
    try { manifest = inspectVerificationProposal(manifestInput({ id, sessions, steps, limits }, channel, validationBinding)); }
    catch (error) {
      const limit = channel === 'http' ? 40 : 60;
      const feedback = steps.length > limit ? `此执行组有 ${steps.length} 步，单组支持 ${limit} 步。请按独立场景增加分组，保留所有断言及必要前置操作。` : error.message;
      invalid(`${channel}/${id}/syntax`, `${id}：${String(feedback).slice(0, 400)}`);
    }
    const checked = channel === 'http' ? manifest : manifest.browser;
    const hasAssertion = channel === 'http' ? hasHttpAssertion : hasBrowserAssertion;
    const asserting = checked.steps.filter(hasAssertion);
    if (!asserting.length) invalid(`${channel}/${id}/no-assertion`, `${id} 缺少可观测的业务结果断言。`);
    for (const step of asserting) for (const requirement of step.requirementIds) covered.get(requirement).add(channel);
    return { id, sessions: checked.sessions, steps: checked.steps, limits: checked.limits };
  }
  const http = raw.http.map((group, index) => normalizeGroup(group, 'http', index));
  const browser = raw.browser.map((group, index) => normalizeGroup(group, 'browser', index));
  const artifacts = raw.artifacts.map(item => {
    if (!requireKeys(item, ['id', 'requirementId', 'artifact']) || !stableId(item.id) || groupIds.has(item.id)
      || !requirements.has(item.requirementId)) invalid('artifact-shape', '项目证据需要唯一编号及已定义的需求。');
    let artifact;
    try { artifact = normalizeVerificationArtifact(item.artifact); }
    catch (error) { invalid(`artifact/${item.id}/syntax`, error.message); }
    groupIds.add(item.id);
    covered.get(item.requirementId).add('artifact');
    return { id: item.id, requirementId: item.requirementId, artifact };
  });
  for (const [id, item] of requirements) for (const channel of item.evidence) {
    if (!covered.get(id).has(channel)) invalid(`coverage/${id}/${channel}`, `需求 ${id} 缺少 ${channel} 的可观测结果断言。`);
  }
  const plan = freeze({ requirements: [...requirements.values()], http, browser, artifacts });
  return { plan, planHash: hash(canonicalJSON(plan)) };
}

function failure(owner, code, key, message, evidence = null) {
  return { owner, code, key, message, evidence };
}
const checkedStepId = check => check.stepId ?? check.id.replace(/^BROWSER-(?:DESKTOP|MOBILE)-/u, '');
function unobservedBrowserStep(check, group) {
  if (typeof check.actual !== 'string' || check.actual.length > 4096) return null;
  const step = group.steps.find(item => item.id === checkedStepId(check));
  if (!step) return null;
  let trace;
  try { trace = JSON.parse(check.actual); } catch { return null; }
  if (!record(trace) || trace.operation !== step.op || trace.testId !== (step.testId ?? null) || trace.observed !== null) return null;
  const sameOriginNavigation = step.op === 'goto' && trace.expected === (step.expectedPath ?? step.path);
  return { retryable: (browserObservations.has(step.op) || sameOriginNavigation) && trace.currentGuardSatisfied === true
    && record(trace.guardFailures) && Object.keys(trace.guardFailures).length === 0 };
}

function runnerFailure(report, group, channel) {
  const key = `${channel}/${group.id}`;
  if (report.status === 'reconciliation_required') return failure('environment', 'stop_unconfirmed', 'stop_unconfirmed', '受控进程的停止尚待核对。', report.processes);
  if (report.status === 'timed_out') return failure('budget', 'acceptance_group_timeout', `${key}/timeout`, '验收执行组耗尽时限。', report.checks);
  if (report.status === 'cancelled') return failure('operator', 'cancelled', 'cancelled', '验收已取消。');
  const startup = report.startupDiagnostic ?? report.processes.find(process => process.startupDiagnostic)?.startupDiagnostic;
  if (startup) return failure('development', startup.code, `${channel}/startup/${startup.code}`, '候选应用初始化失败。', startup);
  const failed = report.checks.filter(check => !check.passed);
  const infrastructure = failed.find(check => ['SYS_SNAPSHOT', 'BROWSER-SNAPSHOT', 'BROWSER-ENGINE'].includes(check.id));
  if (report.status === 'error' || infrastructure) return failure('environment', 'runner_unavailable', `${channel}/runner_unavailable`, report.error, infrastructure ?? report.processes);
  const attempted = failed.filter(item => !String(item.actual).includes('未执行') && (channel === 'http' ? item.stepId
    : /^BROWSER-(?:DESKTOP|MOBILE)-/u.test(item.id) && group.steps.some(step => step.id === checkedStepId(item))));
  const unobserved = new Map(channel === 'browser' ? attempted.map(item => [item, unobservedBrowserStep(item, group)]).filter(([, trace]) => trace) : []);
  const check = attempted.find(item => !unobserved.has(item));
  if (check) {
    const stableStep = checkedStepId(check);
    const position = group.steps.findIndex(step => step.id === stableStep);
    const precedingOperations = channel === 'browser' && position > 0
      ? group.steps.slice(0, position).filter(step => step.session === group.steps[position].session
        && ['goto', 'fill', 'select', 'click', 'drag'].includes(step.op)).slice(-5)
        .map(step => ({ id: step.id, op: step.op, ...(step.testId ? { testId: step.testId } : {}),
          ...(step.op === 'fill' ? { filledBlank: step.value === '' } : {}) })) : [];
    return failure('development', 'business_assertion_failed', `${key}/${stableStep}`, '候选未满足独立业务断言。',
      precedingOperations.length ? { ...check, precedingOperations } : check);
  }
  const incomplete = attempted.find(item => unobserved.get(item)?.retryable);
  if (incomplete) return failure('environment', 'browser_observation_timeout', `${key}/${checkedStepId(incomplete)}/observation`,
    '浏览器未取得该步骤的实际观测结果。', incomplete);
  return failure('environment', 'runner_incomplete', `${channel}/runner_incomplete`, report.error, failed[0] ?? report.processes);
}

/** Recover actionable observations from confirmed groups, including runs stopped by a later local timeout. */
export function acceptanceRepairFeedback(acceptance, raw) {
  if (acceptance?.terminationConfirmed !== true || !Array.isArray(acceptance.groups)
    || !/^[a-f0-9]{64}$/u.test(acceptance.sourceHash ?? '') || !/^[a-f0-9]{40}$/u.test(acceptance.binding?.candidateCommit ?? '')
    || ['cancelled', 'reconciliation_required'].includes(acceptance.status)
    || acceptance.failure?.owner === 'budget' && acceptance.failure.code !== 'acceptance_group_timeout') return null;

  const plan = raw?.plan ?? raw;
  const findings = new Map();
  for (const { id, channel, report, failure: prior } of acceptance.groups) {
    if (prior?.owner !== 'development' || report?.terminationConfirmed !== true
      || !['failed', 'error'].includes(report.status)
      || acceptance.sourceHash !== report.sourceHash || report.binding?.candidateCommit !== acceptance.binding.candidateCommit
      || !Array.isArray(report.checks) || !Array.isArray(report.processes)) continue;
    const groups = channel === 'http' ? plan?.http : channel === 'browser' ? plan?.browser : channel === 'artifact' ? plan?.artifacts : null;
    const group = Array.isArray(groups) ? groups.find(item => item.id === id) : null;
    if (!group) continue;

    let observed;
    if (channel === 'artifact') {
      const check = report.checks.find(item => item.id === id && item.passed === false);
      if (report.status !== 'failed' || prior.code !== 'artifact_check_failed' || !check) continue;
      observed = failure('development', 'artifact_check_failed', `artifact/${id}`, '仓库产物或项目测试未通过独立检查。', check);
    } else if (Array.isArray(group.steps)) {
      observed = runnerFailure(report, group, channel);
      if (observed.code === 'business_assertion_failed' && !group.steps.some(step => step.id === checkedStepId(observed.evidence))) continue;
    }
    if (observed?.owner === 'development' && observed.code === prior.code && observed.key === prior.key && !findings.has(observed.key)) {
      findings.set(observed.key, observed);
      if (findings.size === 4) break;
    }
  }
  const [first, ...related] = findings.values();
  return first ? { ...first, related } : null;
}

function attachRequirements(report, group, channel) {
  const byId = new Map(group.steps.map(step => [step.id, step]));
  const requests = new Map();
  if (channel === 'http') for (const step of group.steps) for (const request of step.requests ?? (step.request ? [step.request] : [])) {
    for (const assertion of request.assertions) requests.set(assertion.id, { method: request.method, path: request.path, assertion });
  }
  return { ...report, checks: report.checks.map(check => {
    const stepId = checkedStepId(check);
    const step = byId.get(stepId);
    return step ? { ...check, requirementIds: step.requirementIds, ...(requests.has(check.id) ? { request: requests.get(check.id) } : {}) } : check;
  }) };
}

/** Invoke only the platform-owned HTTP, Edge and project runners on a fixed snapshot. */
export async function runLightweightAcceptance({ plan: raw, files, rootDir, binding, signal, executable, timeoutMs, onGroup = async () => {} } = {}) {
  const { plan, planHash } = validateLightweightAcceptancePlan(raw);
  const version = baseBinding(binding);
  if (!['taskId', 'attemptId'].every(key => /^[A-Za-z0-9_-]{1,128}$/u.test(binding[key]))
    || !/^[a-f0-9]{40}$/u.test(binding.candidateCommit)) invalid('candidate-binding', '独立验收要求固定的 Git 候选提交及任务、尝试编号。');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new RangeError('Invalid acceptance deadline');
  const candidate = { ...version, taskId: binding.taskId, attemptId: binding.attemptId, candidateCommit: binding.candidateCommit };
  const snapshot = validateProjectFiles(files);
  const sourceHash = hash(JSON.stringify(snapshot));
  const deadline = Date.now() + timeoutMs;
  const timed = AbortSignal.timeout(timeoutMs);
  const checking = signal ? AbortSignal.any([signal, timed]) : timed;
  const result = { status: 'passed', binding: candidate, sourceHash, planHash, groups: [], failure: null, terminationConfirmed: true };
  const remember = async (channel, id, report, found, observationRetry) => {
    const group = { channel, id, report, failure: found, ...(observationRetry ? { observationRetry } : {}) };
    result.groups.push(group);
    const laterLocalTimeout = ['acceptance_group_timeout', 'browser_observation_timeout'].includes(found?.code) && result.failure?.owner === 'development';
    const laterBusinessFailure = result.failure?.code === 'browser_observation_timeout' && found?.owner === 'development';
    if (found && !laterLocalTimeout && (!result.failure || laterBusinessFailure || ['budget', 'operator', 'environment'].includes(found.owner))) result.failure = found;
    if (report.status === 'reconciliation_required' || report.terminationConfirmed === false) result.terminationConfirmed = false;
    await onGroup(group);
  };
  async function execute(channel, group) {
    const control = createVerificationControl();
    const input = manifestInput(group, channel, version);
    const approval = control.approve(input);
    const manifest = compileManifest({ ...input, approval });
    // This control is local to a single already-created candidate and carries a manifest capability only.
    control.beginCoding(approval);
    const runGroup = async () => {
      const options = { manifest, files: snapshot, rootDir, executable, signal: checking,
        timeoutMs: Math.max(1, Math.min(deadline - Date.now(), group.limits.timeoutMs)) };
      const rawReport = channel === 'http'
        ? await runHttpScenarios({ ...options, binding: candidate })
        : await runBrowserScenarios({ ...options, binding: { ...candidate, sourceHash, manifestHash: manifest.manifestHash,
          browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: policy } });
      const report = attachRequirements(rawReport, group, channel);
      // A setup failure with no process is distinct from a process with unknown termination.
      const stopUnknown = report.status === 'reconciliation_required' || report.processes.some(process => process.terminationConfirmed !== true);
      report.terminationConfirmed = !stopUnknown;
      const bound = report.sourceHash === sourceHash && report.manifestHash === manifest.manifestHash && report.binding?.candidateCommit === candidate.candidateCommit;
      const issue = report.status !== 'passed' ? runnerFailure(report, group, channel)
        : !bound ? failure('acceptance', 'evidence_binding_mismatch', `${channel}/${group.id}/evidence-binding`, '验收证据与候选提交不符。') : null;
      return { report, bound, issue };
    };
    const first = await runGroup();
    if (first.issue?.code !== 'browser_observation_timeout' || !first.bound || !first.report.terminationConfirmed
      || checking.aborted || deadline - Date.now() < group.limits.timeoutMs) {
      await remember(channel, group.id, first.report, first.issue);
      return;
    }
    const retry = await runGroup();
    await remember(channel, group.id, retry.report, retry.issue, { firstReport: first.report, firstFailure: first.issue });
  }
  async function executeArtifact(group) {
    const timeout = Math.max(1, Math.min(deadline - Date.now(), 60000));
    const proof = await verifyArtifact({ artifact: group.artifact, files: snapshot, workspace: rootDir, signal: checking,
      timeoutMs: timeout, sandbox: group.artifact.kind === 'node-tests' ? createWindowsSandbox({ executable }) : undefined });
    const terminationConfirmed = proof.process?.terminationConfirmed !== false;
    const report = { status: !terminationConfirmed ? 'reconciliation_required' : proof.passed ? 'passed' : 'failed',
      binding: candidate, sourceHash, terminationConfirmed, checks: [{ id: group.id, requirementIds: [group.requirementId],
        expected: group.artifact, ...proof }], processes: proof.process ? [proof.process] : [] };
    const unavailable = proof.actual?.reason === 'test_environment_unavailable';
    const issue = !terminationConfirmed ? failure('environment', 'stop_unconfirmed', 'stop_unconfirmed', '受控测试进程停止尚待核对。', proof.process)
      : proof.passed ? null : failure(unavailable ? 'environment' : 'development', unavailable ? 'runner_unavailable' : 'artifact_check_failed',
        `artifact/${group.id}`, '仓库产物或项目测试未通过独立检查。', report.checks[0]);
    await remember('artifact', group.id, report, issue);
  }
  const pending = [...plan.http.map(group => ['http', group]), ...plan.browser.map(group => ['browser', group]),
    ...plan.artifacts.map(group => ['artifact', group])];
  for (const [channel, group] of pending) {
    if (checking.aborted || Date.now() >= deadline || !result.terminationConfirmed) break;
    if (channel === 'artifact') await executeArtifact(group);
    else await execute(channel, group);
    if (['budget', 'operator'].includes(result.failure?.owner)) break;
  }
  if (result.terminationConfirmed && (timed.aborted || Date.now() >= deadline)) result.failure = failure('budget', 'acceptance_timeout', 'acceptance_timeout', '本次运行耗尽独立验收时限。');
  if (result.terminationConfirmed && signal?.aborted && !timed.aborted) result.failure = failure('operator', 'cancelled', 'cancelled', '验收已取消。');
  result.status = !result.terminationConfirmed ? 'reconciliation_required' : result.failure?.owner === 'budget' ? 'timed_out'
    : result.failure?.owner === 'operator' ? 'cancelled' : result.failure ? 'failed' : 'passed';
  result.pendingGroups = pending.slice(result.groups.length).map(([channel, { id }]) => ({ channel, id }));
  return result;
}

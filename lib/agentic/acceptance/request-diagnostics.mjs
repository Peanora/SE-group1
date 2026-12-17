import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { createStepEvidenceRecord } from '../../core/contracts.mjs';

const LOGIN_ROUTE_RE = /\/(?:auth\/)?(?:login|signin|session)\b/iu;
const ENV_ERROR_RE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|runner crashed|bridge is not configured|spawn\s|socket hang up|listen EADDRINUSE/iu;
const EXPECT_200_GOT_401_RE = /(?:401\s*(?:!==|!=|to equal|expected)\s*200|actual:\s*401[\s\S]*expected:\s*200|expected\s+200.*(?:401)|received\s+401)/iu;
const NEGATIVE_AUTH_NAME_RE = /匿名|未登录|错误密码|无效凭据|未授权|anonymous|unauthenticated|wrong password|invalid credential|unauthorized/iu;

const hashValue = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, 12);

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit);
    } else if (value && typeof value.type === 'string') {
      walkAst(value, visit);
    }
  }
}

function literalString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function getPropertyNode(objExpr, names) {
  if (objExpr?.type !== 'ObjectExpression') return null;
  for (const prop of objExpr.properties || []) {
    if (prop.type !== 'Property') continue;
    const key = prop.key?.type === 'Identifier' ? prop.key.name : literalString(prop.key);
    if (key && names.includes(key.toLowerCase())) return prop.value;
  }
  return null;
}

function extractLoginAttempt(callNode) {
  const args = callNode.arguments || [];
  const route = literalString(args[0]);
  if (!route || !LOGIN_ROUTE_RE.test(route)) return null;
  const opts = args[1];
  const bodyNode = getPropertyNode(opts, ['body']);
  const principal = literalString(getPropertyNode(bodyNode, ['username', 'email', 'account', 'user', 'phone']));
  const credential = literalString(getPropertyNode(bodyNode, ['password', 'passcode', 'secret', 'pin']));
  if (!principal || !credential) return null;
  return {
    principal: principal.trim().toLowerCase(),
    credentialDigest: hashValue(credential),
    line: callNode.loc?.start?.line ?? null,
  };
}

function isNegativeLoginTestName(name) {
  return NEGATIVE_AUTH_NAME_RE.test(String(name || ''));
}

function collectTestBlocks(tree) {
  const blocks = [];
  walkAst(tree, node => {
    if (node.type !== 'CallExpression') return;
    const calleeName = node.callee?.type === 'Identifier' ? node.callee.name : null;
    if (calleeName !== 'test' && calleeName !== 'it') return;
    const title = literalString(node.arguments?.[0]) || '';
    const fn = node.arguments?.find(a => a?.type === 'ArrowFunctionExpression' || a?.type === 'FunctionExpression');
    if (fn) blocks.push({ title, fn });
  });
  return blocks;
}

/**
 * Detect contradictory positive login credentials for the same principal across
 * a generated HTTP acceptance script without ever exposing secret values.
 */
export function inspectAuthSetupContradictions(scriptCode) {
  if (typeof scriptCode !== 'string' || !scriptCode.trim()) {
    return { ok: true, contradictions: [] };
  }
  let tree;
  try {
    tree = parse(scriptCode, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch {
    return { ok: true, contradictions: [] };
  }
  const byPrincipal = new Map();
  const blocks = collectTestBlocks(tree);
  const targets = blocks.length ? blocks : [{ title: '', fn: tree }];

  for (const { title, fn } of targets) {
    if (isNegativeLoginTestName(title)) continue;
    walkAst(fn, node => {
      if (node.type !== 'CallExpression') return;
      const attempt = extractLoginAttempt(node);
      if (!attempt) return;
      const bucket = byPrincipal.get(attempt.principal) ?? { digests: new Set(), lines: [] };
      bucket.digests.add(attempt.credentialDigest);
      if (attempt.line != null) bucket.lines.push(attempt.line);
      byPrincipal.set(attempt.principal, bucket);
    });
  }

  const contradictions = [];
  for (const [principal, bucket] of byPrincipal.entries()) {
    if (bucket.digests.size > 1) {
      contradictions.push({
        principal,
        lines: [...new Set(bucket.lines)].sort((a, b) => a - b),
        distinctCredentialCount: bucket.digests.size,
        message: `同一预置身份「${principal}」在多个正向测试中使用了 ${bucket.digests.size} 套互相矛盾的登录凭据（行号：${bucket.lines.join(', ')}），应统一由受控初始化别名提供。`,
      });
    }
  }
  return { ok: contradictions.length === 0, contradictions };
}

function normalizeSingleStep(raw, idx) {
  const step = raw && typeof raw === 'object' ? raw : {};
  const pathStr = String(step.path || '/');
  return createStepEvidenceRecord({
    stepIndex: Number.isInteger(step.stepIndex) ? step.stepIndex : idx,
    phase: step.phase || (LOGIN_ROUTE_RE.test(pathStr) ? 'setup' : 'action'),
    method: step.method || 'GET',
    pathTemplate: pathStr,
    principalAlias: step.principalAlias ?? null,
    hasAuth: Boolean(step.hasAuth),
    authConfirmed: step.authConfirmed,
    status: step.status ?? null,
    durationMs: step.durationMs ?? 0,
  });
}

function normalizeSteps(requestLog) {
  return (Array.isArray(requestLog) ? requestLog : []).map(normalizeSingleStep);
}

function matchesRoute(declared, step) {
  if (!Array.isArray(declared)) return false;
  return declared.some(route => {
    const parts = String(route).trim().split(/\s+/u);
    const path = parts.pop().split('?')[0].replace(/\/$/u, '');
    if (parts.length && parts[0].toUpperCase() !== step.method) return false;
    const actual = step.path.replace(/\/$/u, '').split('/');
    const expected = path.split('/');
    return expected.length === actual.length && expected.every((p, idx) =>
      p === actual[idx] || (/^(?::\w+|\{[\w-]+\})$/u.test(p) && actual[idx]));
  });
}

function priorSessionConfirmed(steps, lastStep) {
  if (typeof lastStep.authConfirmed === 'boolean') return lastStep.authConfirmed;
  // Older evidence can only correlate a named login within this same case.
  return Boolean(lastStep.principalAlias) && steps.slice(0, -1).some(s =>
    s.phase === 'setup' && LOGIN_ROUTE_RE.test(s.path) && s.status >= 200 && s.status < 300
    && s.principalAlias === lastStep.principalAlias);
}

function classifyAnonymousRequest({ steps, lastStep, hadPriorAuthWrite, protectedRoutes, publicRoutes, requirements }) {
  if (matchesRoute(publicRoutes, lastStep)) return {
    ownership: 'application', reasonCode: 'public_route_rejected', businessActionReached: true,
    summary: '契约允许匿名访问，目标接口却要求身份。请复查该方法与路径的权限设置。',
  };
  const protectedRoute = matchesRoute(protectedRoutes, lastStep);
  const sameResource = steps.slice(0, -1).some(s => s.path === lastStep.path && s.hasAuth && s.status >= 200 && s.status < 300);
  if (!protectedRoute && !sameResource && /公开|允许匿名|无需登录|public|anonymous/iu.test(requirements || '')) {
    return { ownership: 'needs_triage', reasonCode: 'unknown_route_access', businessActionReached: true,
      summary: '需求含公开接口，本次请求缺少明确的访问契约，先确认目标路径是否要求登录。' };
  }
  if (protectedRoute || lastStep.phase === 'readback' || hadPriorAuthWrite) {
    return {
      ownership: 'verification',
      reasonCode: lastStep.phase === 'readback' || hadPriorAuthWrite ? 'missing_auth_on_readback' : 'missing_auth_on_request',
      businessActionReached: hadPriorAuthWrite,
      summary: '请求未携带身份信息且收到 401，先检查测试准备和身份传递。',
    };
  }
  return null;
}

function classifyAuth401Failure(context) {
  const { lastStep, steps } = context;
  if (lastStep.phase === 'setup') {
    return {
      ownership: 'verification',
      reasonCode: 'auth_setup_failed',
      businessActionReached: false,
      summary: `用例在登录准备阶段（步骤 ${lastStep.stepIndex}，${lastStep.method} ${lastStep.path} → 401）即失败，未进入业务操作，先核对测试账号与预置数据。`,
    };
  }
  if (!lastStep.hasAuth) return classifyAnonymousRequest(context);
  if (!priorSessionConfirmed(steps, lastStep)) {
    return {
      ownership: 'needs_triage', reasonCode: 'auth_unconfirmed', businessActionReached: true,
      summary: '请求携带了身份字段，但没有本用例中相同会话的成功记录，先确认凭据、过期和角色。',
    };
  }
  return {
    ownership: 'application', reasonCode: 'authenticated_request_rejected', businessActionReached: true,
    summary: '相同会话在本用例先前成功，随后被目标接口以 401 拒绝，需复核会话和权限处理。',
  };
}

function classifyBusinessResponse({ lastStep, reasonCode }) {
  if (lastStep.phase === 'setup' && reasonCode === 'ambiguous_write_baseline') return {
    ownership: 'verification', reasonCode, businessActionReached: false,
    summary: '回读标记在写入前就存在，应更换测试数据后对相同候选复验。',
  };
  return {
    ownership: 'application', reasonCode: 'business_contract_failed', businessActionReached: lastStep.phase !== 'setup',
    summary: '有响应的业务请求未满足冻结的状态码或实体回读断言。',
  };
}

function classifyStepFailure(context) {
  const { steps, lastStep, failureText, caseName } = context;
  if (lastStep.status == null && ENV_ERROR_RE.test(failureText)) {
    return {
      ownership: 'environment',
      reasonCode: 'runtime_unavailable',
      businessActionReached: steps.some(s => s.phase === 'action' && s.status != null),
      summary: '运行环境或受控桥接启动异常，需先恢复运行环境而非修改业务源码。',
    };
  }
  if (!steps.length || steps.every(s => s.status == null)) {
    return {
      ownership: 'needs_triage',
      reasonCode: 'no_business_request',
      businessActionReached: false,
      summary: '未观测到已完成的业务 HTTP 请求，不能直接归因为业务实现缺陷。',
    };
  }
  if (ENV_ERROR_RE.test(failureText)) return {
    ownership: 'needs_triage', reasonCode: 'conflicting_transport_evidence', businessActionReached: true,
    summary: '实际收到 HTTP 响应，但断言文本描述了连接失败。先核对失败请求与测试断言。',
  };
  const expects200On401 = lastStep.status === 401 && (EXPECT_200_GOT_401_RE.test(failureText) || !NEGATIVE_AUTH_NAME_RE.test(caseName));
  if (expects200On401) {
    const authClass = classifyAuth401Failure(context);
    if (authClass) return authClass;
  }
  if (context.businessCase) return classifyBusinessResponse(context);
  const businessActionReached = steps.some(s => s.phase === 'action' && !LOGIN_ROUTE_RE.test(s.path));
  return {
    ownership: businessActionReached ? 'needs_triage' : 'verification',
    reasonCode: businessActionReached ? 'unclassified_business_failure' : 'setup_incomplete',
    businessActionReached,
    summary: businessActionReached
      ? `步骤 ${lastStep.stepIndex}（${lastStep.method} ${lastStep.path} → ${lastStep.status}）未满足断言，需结合契约与实现确认归属。`
      : '业务请求尚未发出前用例已中止，先核对前置准备步骤。',
  };
}

function buildFailureText(testCase, failure) {
  return [failure?.message, failure?.stack, testCase?.error].filter(Boolean).join(' ');
}

function hasPriorAuthenticatedWrite(steps) {
  return steps.slice(0, -1).some(s => s.phase === 'action' && s.hasAuth && s.status >= 200 && s.status < 300);
}

/**
 * Diagnose a failed HTTP acceptance test case down to the exact failing step,
 * auth presence, and fault ownership without mutating passing negative tests.
 */
function failureContext(testCase, failure, options) {
  return {
    failureText: buildFailureText(testCase, failure),
    protectedRoutes: options.protectedRoutes, publicRoutes: options.publicRoutes,
    requirements: options.requirements, businessCase: testCase?.evidencePurpose === 'business', reasonCode: testCase?.reasonCode,
  };
}

function classifyCapacityFailure(invariant) {
  return {
    ownership: invariant.status === 'failed' ? 'application' : 'verification',
    reasonCode: invariant.status === 'failed' ? 'capacity_invariant_failed' : 'capacity_evidence_missing',
    businessActionReached: true,
    summary: invariant.reason,
  };
}

function diagnosticName(testCase, failure) {
  return String(testCase?.name ?? failure?.name ?? 'unknown');
}

export function diagnoseFailedHttpCase(testCase, failure = null, options = {}) {
  const caseName = diagnosticName(testCase, failure);
  const steps = normalizeSteps(testCase?.requestLog);
  if (testCase?.passed === true && !failure) {
    return {
      caseName, passed: true, ownership: null, reasonCode: 'passed',
      businessActionReached: true, failingStepIndex: null, failingStep: null, steps, summary: '用例已通过。',
    };
  }
  const lastStep = steps.at(-1) ?? null;
  const fallbackStep = createStepEvidenceRecord({ stepIndex: 0, phase: 'setup', status: null });
  const classified = testCase?.capacityFailure ? classifyCapacityFailure(testCase.capacityFailure) : classifyStepFailure({
    steps,
    lastStep: lastStep || fallbackStep,
    ...failureContext(testCase, failure, options),
    caseName,
    hadPriorAuthWrite: hasPriorAuthenticatedWrite(steps),
  });
  return {
    caseName,
    passed: false,
    ...classified,
    failingStepIndex: lastStep ? lastStep.stepIndex : null,
    failingStep: lastStep,
    steps,
  };
}

/**
 * Diagnose all failed cases in an HTTP suite plus any static auth-setup
 * contradictions in the test script.
 */
export function diagnoseHttpSuiteFailures(httpSuite, { scriptCode = '', ...access } = {}) {
  const authCheck = inspectAuthSetupContradictions(scriptCode);
  const cases = Array.isArray(httpSuite?.cases) ? httpSuite.cases : [];
  const failures = Array.isArray(httpSuite?.failures) ? httpSuite.failures : [];
  const caseDiagnostics = [];
  if (httpSuite?.runtimeFailure) return {
    authContradictions: [], caseDiagnostics: [{
      caseName: 'healthcheck', ownership: 'environment', reasonCode: 'runtime_unavailable',
      businessActionReached: false, failingStepIndex: null, failingStep: null, steps: [],
      summary: '受控服务未能启动或连接，尚未执行 HTTP 业务用例。',
    }],
  };

  for (const failure of failures) {
    const matchedCase = cases.find(c => c.name === failure.name) ?? null;
    caseDiagnostics.push(diagnoseFailedHttpCase(matchedCase, failure, access));
  }
  for (const testCase of cases) {
    if (testCase.passed || testCase.skipped) continue;
    if (caseDiagnostics.some(d => d.caseName === testCase.name)) continue;
    caseDiagnostics.push(diagnoseFailedHttpCase(testCase, null, access));
  }

  return {
    authContradictions: authCheck.contradictions,
    caseDiagnostics,
  };
}

/**
 * Evaluate R5 concurrency, deduction, and persistence invariants for
 * "two members racing for the last seat".
 */
function checkBalanceDeduction(input, balancesAfter) {
  const initial = input.initialBalances ?? { memberA: 3, memberB: 3 };
  const actors = input.requestActors ?? Object.keys(initial);
  if (actors.length !== 2 || new Set(actors).size !== 2) return '缺少两个独立参与者';
  const winner = actors[(input.statuses ?? []).findIndex(isAccepted)];
  if (!actors.includes(winner)) return '预约归属与成功请求不一致';
  for (const actor of actors) {
    if (!Number.isFinite(initial[actor]) || !Number.isFinite(balancesAfter?.[actor])) return '缺少双方余额';
    if (initial[actor] - balancesAfter[actor] !== (actor === winner ? 1 : 0)) {
      return '扣次错误：应仅扣成功者 1 次，拒绝方不扣次';
    }
  }
  return null;
}

const isAccepted = code => code >= 200 && code < 300;

function checkOutcomeCounts(input, state) {
  const { statuses = [], initialBookingCount = 0 } = input;
  const { seatsAfter, activeBookings, winnerAlias } = state;
  const violations = [];
  const okCount = statuses.filter(isAccepted).length;
  const rejectCount = statuses.filter(code => [400, 409, 422].includes(code)).length;
  if (statuses.length !== 2 || okCount !== 1 || rejectCount !== 1) violations.push(`并发抢最后一席应恰好 1 成功 1 业务拒绝，实际状态码：${statuses.join(', ')}`);
  if (seatsAfter !== 0) violations.push(`剩余名额应为 0，实际为 ${seatsAfter}`);
  if (activeBookings !== (initialBookingCount ?? 0) + 1) violations.push(`有效预约应恰好增加 1 条，实际为 ${activeBookings}`);
  const actors = input.requestActors ?? Object.keys(input.initialBalances ?? { memberA: 3, memberB: 3 });
  if (winnerAlias && winnerAlias !== actors[statuses.findIndex(isAccepted)]) violations.push('预约归属与成功请求不一致');
  return violations;
}

export function evaluateConcurrencyInvariant(input = {}) {
  if (!input.concurrentWrites) {
    return { ok: false, status: 'unverified_concurrency', violations: ['未观测到时间重叠的并发写请求，串行请求无法证明防超卖'] };
  }
  const violations = checkOutcomeCounts(input, input);
  if (input.requireBalances !== false) {
    const error = checkBalanceDeduction(input, input.balancesAfter);
    if (error) violations.push(error);
  }
  if (input.requireRestartPersistence !== false && !(Number(input.restartReads) > 0)) {
    violations.push('缺少同库重启后的持久化回读确认');
  }
  if (input.afterRestart) {
    const after = input.afterRestart;
    violations.push(...checkOutcomeCounts(input, after).map(message => '重启后' + message));
    if (input.requireBalances !== false && checkBalanceDeduction(input, after.balancesAfter)) violations.push('重启后扣次或归属不一致');
  }
  return { ok: violations.length === 0, status: violations.length === 0 ? 'verified' : 'business_failed', violations };
}

/**
 * Deterministic frontend occlusion check for primary action buttons under
 * desktop or narrow (e.g. 390px) viewports.
 */
export function evaluateNarrowScreenOcclusion({
  viewportWidth = 390,
  targetSelector = '',
  centerHitMatchesTarget = true,
  blockingElement = null,
  clickablePoints = 81,
  totalSamplePoints = 81,
  minHitRatio = 0.6,
} = {}) {
  const ratio = totalSamplePoints > 0 ? clickablePoints / totalSamplePoints : 0;
  const occluded = !centerHitMatchesTarget || ratio < minHitRatio;
  return {
    ok: !occluded,
    viewportWidth,
    targetSelector,
    hitRatio: Number(ratio.toFixed(3)),
    blockingElement: occluded ? (blockingElement || 'unknown_overlay') : null,
    reason: occluded
      ? `视口 ${viewportWidth}px 下控件「${targetSelector}」被遮挡（可点击采样 ${clickablePoints}/${totalSamplePoints}，命中元素：${blockingElement || 'unknown_overlay'}）`
      : '',
  };
}

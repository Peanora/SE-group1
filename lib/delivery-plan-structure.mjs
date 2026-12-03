import { createHash } from 'node:crypto';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const ASSERTION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
const RESERVED_ASSERTION = /^(?:SYS_|CAP_|GROUP_|RESTART_|ARTIFACT_)/u;
const RECORD = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'invalid_acceptance_plan', key: 'model-identifier-structure' });
}

function identifierScope(kind, pattern = ID) {
  const originalIds = new Map();
  const canonicalIds = new Set();
  return {
    declare(id) {
      if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 2048 || /[\x00-\x1f\x7f]/u.test(id)
        || RESERVED.has(id) || (kind === 'assertion' && RESERVED_ASSERTION.test(id))) {
        invalid(`${kind} 编号必须是有界、非保留的文本。`);
      }
      const canonical = pattern.test(id) ? id
        : `${kind}-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
      if (originalIds.has(id) || canonicalIds.has(canonical)) invalid(`${kind} 编号重复或转换后冲突。`);
      originalIds.set(id, canonical);
      canonicalIds.add(canonical);
      return canonical;
    },
    reference(id) {
      if (!originalIds.has(id)) invalid(`${kind} 引用没有匹配的组内编号。`);
      return originalIds.get(id);
    },
  };
}

function normalizeGroup(group, channel) {
  if (!Array.isArray(group.sessions) || !Array.isArray(group.steps) || !group.steps.every(RECORD)) {
    invalid('验收分组需要会话数组和步骤数组。');
  }
  const sessions = identifierScope('session');
  group.sessions = group.sessions.map(id => sessions.declare(id));
  const steps = identifierScope('step');
  for (const step of group.steps) step.id = steps.declare(step.id);
  const assertions = identifierScope('assertion', ASSERTION_ID);

  for (const step of group.steps) {
    if (channel === 'browser') {
      step.session = sessions.reference(step.session);
      continue;
    }
    if (Array.isArray(step.dependsOn)) step.dependsOn = step.dependsOn.map(id => steps.reference(id));
    const requests = step.type === 'request' ? [step.request] : step.type === 'concurrent' ? step.requests : [];
    if (!Array.isArray(requests) || !requests.every(RECORD)) invalid('接口步骤缺少可核对的请求。');
    const requestIds = identifierScope('request');
    for (const request of requests) {
      request.id = requestIds.declare(request.id);
      if (Object.hasOwn(request, 'session')) request.session = sessions.reference(request.session);
      if (!Array.isArray(request.assertions) || !request.assertions.every(RECORD)) invalid('接口请求缺少可核对的断言。');
      for (const assertion of request.assertions) assertion.id = assertions.declare(assertion.id);
    }
  }
}

/** Normalize only internal model-proposed identifiers, before the regular acceptance validator. */
export function normalizeModelAcceptancePlan(raw) {
  let plan;
  try { plan = copyBrowserScenarioData(raw, 16 * 1024 * 1024, { maxNodes: 250000 }); }
  catch { invalid('模型验收清单需要可安全读取的 JSON 数据。'); }
  if (!RECORD(plan) || ![plan.http, plan.browser, plan.artifacts].every(items => Array.isArray(items) && items.every(RECORD))) {
    invalid('模型验收清单需要 HTTP、浏览器及项目证据数组。');
  }
  const groups = identifierScope('group');
  for (const channel of ['http', 'browser']) {
    for (const [index, group] of plan[channel].entries()) {
      group.id = groups.declare(Object.hasOwn(group, 'id') ? group.id : `${channel}-${index + 1}`);
      normalizeGroup(group, channel);
    }
  }
  for (const artifact of plan.artifacts) artifact.id = groups.declare(artifact.id);
  return plan;
}

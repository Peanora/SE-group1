import { inspectVerificationProposal } from './verification-contract.mjs';
import { httpCollectionReadConflict } from './verification-http-read-conflicts.mjs';
import { missingHttpCountDependencies } from './verification-http-count-dependencies.mjs';
import { missingHttpStateDependencies } from './verification-http-state-dependencies.mjs';

export const isHttpGeneration = stage => stage === 'http' || stage === 'http-supplement';
const invalidStage = (message, field) => Object.assign(new Error(message), { code: 'invalid_staged_http', field });

function requests(step) {
  if (step?.type === 'request') return [step.request];
  if (step?.type === 'concurrent' && Array.isArray(step.requests)) return step.requests;
  return [];
}

// Only canonical UTF-8 for non-ASCII query value text can become a raw DSL
// literal. Keep ASCII syntax and path escapes outside this recovery.
function rawUnicodeQuery(path) {
  const queryStart = path.indexOf('?');
  if (queryStart < 0 || path.slice(0, queryStart).includes('%')) return path;
  const parts = path.slice(queryStart + 1).split('&').map(parameter => {
    const split = parameter.indexOf('=');
    if (split < 0) return parameter;
    return parameter.slice(0, split + 1) + parameter.slice(split + 1).replace(/(?:%[0-9a-f]{2})+/giu, encoded => {
      try {
        const decoded = decodeURIComponent(encoded);
        if (/[^\u0000-\u007f]/u.test(decoded) && !/[\u0000-\u007f\s\p{Cc}\p{Cf}]/u.test(decoded) && encodeURIComponent(decoded) === encoded.toUpperCase()) return decoded;
      } catch { /* Keep invalid UTF-8 for strict rejection below. */ }
      return encoded;
    });
  });
  const candidate = path.slice(0, queryStart + 1) + parts.join('&');
  if (candidate === path) return path;
  try {
    const wire = value => new URL(value, 'http://verification.invalid').href.replace(/%[0-9a-f]{2}/giu, encoded => encoded.toUpperCase());
    return wire(candidate) === wire(path) ? candidate : path;
  } catch { return path; }
}

function normalizeAssertionIdentifiers(proposal) {
  const assertions = proposal.steps.flatMap(step => requests(step).flatMap(request => Array.isArray(request?.assertions) ? request.assertions : []));
  const original = new Set(assertions.map(assertion => assertion?.id)), seen = new Set();
  let number = 0;
  for (const assertion of assertions) {
    if (typeof assertion?.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(assertion.id) || /^(?:SYS_|CAP_|GROUP_|RESTART_|ARTIFACT_)/u.test(assertion.id)) continue;
    if (seen.has(assertion.id)) {
      let identifier;
      do identifier = 'staged-assertion-' + ++number;
      while (original.has(identifier));
      assertion.id = identifier;
    }
    seen.add(assertion.id);
  }
}

function bodyVariables(value) {
  if (Array.isArray(value)) return value.flatMap(bodyVariables);
  if (!value || typeof value !== 'object') return [];
  return Object.hasOwn(value, '$var') ? [value.$var] : Object.values(value).flatMap(bodyVariables);
}

// The execution order is already explicit. Complete a missing edge only when
// its referenced value has a preceding producer, then let the DSL validate the
// entire graph, including any ambiguous captures and invalid explicit edges.
function completeCaptureDependencies(steps, existingCount) {
  const captures = new Map(), ancestors = new Map();
  for (const [index, step] of steps.entries()) {
    if (!Array.isArray(step?.dependsOn)) continue;
    const dependencies = new Set(step.dependsOn.flatMap(dependency => [dependency, ...(ancestors.get(dependency) ?? [])]));
    const items = requests(step);
    if (index >= existingCount) for (const request of items) {
      if (!request || typeof request.path !== 'string' || !Array.isArray(request.assertions)) continue;
      const references = [...request.path.matchAll(/\$\{([A-Za-z][A-Za-z0-9_]{0,31})\}/gu)].map(match => match[1]);
      references.push(...bodyVariables(request.body), ...request.assertions.flatMap(assertion => bodyVariables(assertion?.value)));
      for (const name of references) {
        const producer = captures.get(name);
        if (!producer || dependencies.has(producer)) continue;
        step.dependsOn.push(producer);
        dependencies.add(producer);
        for (const dependency of ancestors.get(producer) ?? []) dependencies.add(dependency);
      }
    }
    ancestors.set(step.id, dependencies);
    if (step.type === 'request' && Array.isArray(step.request?.captures)) {
      for (const capture of step.request.captures) if (typeof capture?.name === 'string') captures.set(capture.name, step.id);
    }
  }
}

function routeMatches({ method, path }, request) {
  if (request?.method !== method || typeof request.path !== 'string') return false;
  const contractParts = path.split('/'), requestedParts = request.path.split('?')[0].split('/');
  return contractParts.length === requestedParts.length && contractParts.every((part, index) =>
    part.startsWith(':') ? requestedParts[index].length > 0 : part === requestedParts[index]);
}

export function stagedHttpObligations(requirements, { routes, views } = {}) {
  const known = new Set(requirements), relevant = [];
  for (const [group, entries] of [['route', routes], ['page', views]]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.path !== 'string' || !Array.isArray(entry.requirementIds)) continue;
      const requirementIds = entry.requirementIds.filter(id => known.has(id));
      if (requirementIds.length) relevant.push({ group, method: group === 'page' ? 'GET' : entry.method, path: entry.path, requirementIds });
    }
  }
  return relevant;
}

export function missingStagedHttpRequirements(proposal, requirements, engineeringContract) {
  const obligations = stagedHttpObligations(requirements, engineeringContract), mapped = new Map(), exercised = new Set();
  for (const definition of obligations) for (const id of definition.requirementIds) {
    if (!mapped.has(id)) mapped.set(id, []);
    mapped.get(id).push(definition);
  }
  for (const step of proposal.steps) {
    const exercisedRequests = requests(step);
    if (!exercisedRequests.length) continue;
    for (const id of step.requirementIds) {
      const eligible = mapped.get(id);
      if (!eligible || eligible.some(definition => exercisedRequests.some(request => routeMatches(definition, request)))) exercised.add(id);
    }
  }
  return requirements.filter(id => !exercised.has(id));
}

function guaranteesSuccess(request) {
  const statusSets = request.assertions.flatMap(({ op, value }) => op === 'status' ? [[value]] : op === 'statusIn' ? [value] : []);
  if (!statusSets.length) return false;
  const statuses = statusSets.reduce((allowed, next) => allowed.filter(value => next.includes(value)));
  return statuses.length > 0 && statuses.every(status => status >= 200 && status < 300 && status !== 202);
}

// Check only captured identities whose successful mutation explicitly requires an
// existing record. Leave other workflows, including deliberate negative tests, alone.
export function httpRemovedRecordIssue(steps, engineeringContract) {
  const routes = engineeringContract?.routes ?? [];
  const capturedCollections = new Map(), deleted = new Map();
  for (const step of steps) {
    if (step.type !== 'request') continue;
    const request = step.request;
    if (!guaranteesSuccess(request)) continue;
    const pathname = request.path.split('?')[0];
    if (request.method === 'POST' && routes.some(route => routeMatches(route, request) && !route.path.includes(':'))) {
      for (const capture of request.captures ?? []) capturedCollections.set(capture.name, pathname);
    }
    const target = [...pathname.matchAll(/\/\$\{([A-Za-z][A-Za-z0-9_]{0,31})\}(?=\/|$)/gu)]
      .find(match => capturedCollections.get(match[1]) === pathname.slice(0, match.index));
    if (!target) continue;
    const identity = target[1] + '\0' + (request.session ?? '');
    if (request.method === 'DELETE' && !request.path.includes('?') && target.index + target[0].length === pathname.length
      && routes.some(route => routeMatches(route, request) && route.path.endsWith('/:parameter'))) {
      deleted.set(identity, step.id);
    }
    const previous = deleted.get(identity);
    if (previous && ['PUT', 'PATCH'].includes(request.method) && routes.some(route => routeMatches(route, request)
      && route.errors?.some(error => error.status === 404 && /(?:记录|任务|卡片|条目|实体)[^。；]{0,8}不存在|(?:record|task|card|item|entity)[^.]{0,16}(?:not found|does not exist)/iu.test(error.reason)))) {
      return `${step.id} 要求更新已由 ${previous} 删除的同一条记录成功。请在删除前更新、为更新创建另一条记录，或明确断言删除后更新返回不存在。`;
    }
  }
  return null;
}

/** Preserve requests, assertion expectations and order while completing declared capture use. */
export function inspectStagedHttp(raw, { requirements, binding, previous, engineeringContract }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.steps)
    || (previous ? Object.keys(raw).length !== 2 || !Array.isArray(raw.sessions) || raw.sessions.some(value => typeof value !== 'string')
      || new Set(raw.sessions).size !== raw.sessions.length || raw.steps.length === 0 : Object.hasOwn(raw, 'browser') || Object.hasOwn(raw, 'taskScopes'))) {
    throw invalidStage(previous ? '接口补充清单只能提交会话列表和新增步骤。' : '接口清单须包含步骤，浏览器步骤和逐任务分组在后续阶段准备。',
      previous ? 'sessions / steps' : 'steps');
  }
  if (!previous && raw.limits != null && (typeof raw.limits !== 'object' || Array.isArray(raw.limits)
    || Object.keys(raw.limits).some(key => !['timeoutMs', 'requestTimeoutMs'].includes(key)))) {
    throw invalidStage('接口清单的 limits 写入了不允许的设置。请省略 limits，或只保留 timeoutMs 和 requestTimeoutMs。', 'limits');
  }
  const proposal = previous ? structuredClone({
    ...previous, sessions: [...new Set([...previous.sessions, ...raw.sessions])], steps: [...previous.steps, ...raw.steps],
  }) : structuredClone(raw);
  const known = new Set(requirements), declared = new Set();
  const sourceSteps = previous?.steps.length ?? 0;
  for (const [index, step] of proposal.steps.entries()) {
    const original = index < sourceSteps;
    const position = original ? index : index - sourceSteps;
    const section = original ? '原接口清单' : '接口清单';
    const stepPath = `${original ? 'previousHttp.' : ''}steps[${position}]`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      throw invalidStage(`${section}第 ${position + 1} 个步骤须为对象。`, stepPath);
    }
    if (step.type === 'artifact') throw invalidStage('独立项目证据由服务按已确认的验收约定加入，接口生成阶段不得提交。', stepPath + '.type');
    const ids = step.requirementIds;
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !known.has(id))) {
      const restart = step.type === 'restart' ? '重启步骤应关联其后续读取所验证的需求。' : '';
      throw invalidStage(`${section}第 ${position + 1} 个步骤须关联至少一条已确认需求，编号须唯一。${restart}`, stepPath + '.requirementIds');
    }
    for (const id of ids) {
      declared.add(id);
    }
    for (const [requestIndex, request] of requests(step).entries()) {
      if (typeof request?.path !== 'string') continue;
      const field = stepPath + (step.type === 'request' ? '.request.path' : `.requests[${requestIndex}].path`);
      if (request.path.includes('%')) request.path = rawUnicodeQuery(request.path);
      if (request.path.includes('%')) {
        throw invalidStage(`${field} 包含不允许的百分号编码。查询关键词请直接写 Unicode 原文，如 ?q=架构；不要编码路径、分隔符或捕获变量。`, field);
      }
      const queryAt = request.path.indexOf('?');
      const query = queryAt < 0 ? '' : request.path.slice(queryAt + 1);
      const valueWithColon = query.split('&').map(parameter => /^([A-Za-z][A-Za-z0-9_-]{0,63})=[^&]*:/u.exec(parameter)).find(Boolean);
      if (valueWithColon) {
        throw invalidStage(`${field} 的查询参数 ${valueWithColon[1]} 含不可用的冒号。按确认接口使用无需编码的字面值。只约定排序行为、尚无字面值时，可使用同一已声明的排序参数和不含冒号的值，如 due_date_asc，并保留排序方向、前置数据和实际次序断言。不要发明额外参数或使用 %3A。`, field);
      }
      if (request.path.includes(':')) throw invalidStage(`${field} 包含不可用的冒号。仅使用已确认的同源相对路径。动态路径段用前置步骤捕获的变量，不写 :参数名 或协议。`, field);
    }
  }
  normalizeAssertionIdentifiers(proposal);
  completeCaptureDependencies(proposal.steps, previous?.steps.length ?? 0);
  const scope = requirements.filter(id => declared.has(id));
  const inspected = inspectVerificationProposal({ proposal, requirements: scope, binding });
  const removedRecord = httpRemovedRecordIssue(inspected.steps, engineeringContract);
  if (removedRecord) throw invalidStage(removedRecord, 'steps');
  const readConflict = httpCollectionReadConflict(inspected.steps, engineeringContract);
  if (readConflict) throw invalidStage(readConflict, 'steps');
  const dependency = missingHttpCountDependencies(inspected.steps, engineeringContract)[0];
  if (dependency) throw invalidStage(`${dependency.readerId} 断言 ${dependency.expectedCount} 条记录，但独立执行的数据依赖不完整。请让 ${dependency.dependencyStepId} 实际依赖 ${dependency.missingDependencyIds.join('、')}，保留所有预期。`, 'steps');
  const stateDependency = missingHttpStateDependencies(inspected.steps, engineeringContract)[0];
  if (stateDependency) throw invalidStage(`${stateDependency.readerId} 检查重启后的状态。请让重启步骤 ${stateDependency.dependencyStepId} 依赖已批准的状态写入 ${stateDependency.missingDependencyIds.join('、')}，保留原请求和预期。`, 'steps');
  const missing = missingStagedHttpRequirements(inspected, requirements, engineeringContract);
  if (missing.length === requirements.length) throw invalidStage('接口清单没有在已确认的关联路由或网页上提供实际请求断言。', 'steps');
  if (previous && missing.length >= missingStagedHttpRequirements(previous, requirements, engineeringContract).length) {
    throw invalidStage('接口补充清单仍缺少原先未覆盖的请求断言。请按已确认的关联路由或网页补齐缺项。', 'steps');
  }
  return { proposal, inspected, missing };
}

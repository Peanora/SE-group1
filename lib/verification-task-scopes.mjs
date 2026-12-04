import { createHash } from 'node:crypto';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { validateTaskWriteConflicts } from './task-write-validation.mjs';
import { verificationArtifactPaths } from './verification-artifacts.mjs';
import { browserDragRequirementIds, taskNeedsDragResult, verifiedDragResultId, verifiedItemOrderResultId } from './verification-obligations.mjs';

const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_contract' }); };
const need = (value, message) => { if (!value) fail(message); };
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const identifier = (value, max = 64) => typeof value === 'string' && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value) && !forbidden.has(value);
const sortedJSON = value => JSON.stringify(order(value));
const order = value => Array.isArray(value) ? value.map(order) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, order(value[key])])) : value;
const hash = value => createHash('sha256').update(sortedJSON(value)).digest('hex');
const snapshot = raw => { try { return copyBrowserScenarioData(raw); } catch { fail('逐任务验收只接受有界纯JSON数据。'); } };
function ids(value, label, { max = 100, nonempty = true, length = 64 } = {}) {
  need(Array.isArray(value) && (!nonempty || value.length > 0) && value.length <= max && new Set(value).size === value.length && value.every(item => identifier(item, length)), `${label}必须是唯一的有界编号数组。`);
  return value;
}

/** Data validation only: this module never grants approval or a compiled brand. */
export function inspectVerificationTasks(rawTasks, requirements) {
  const tasks = snapshot(rawTasks);
  need(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 1000, '逐任务验收必须提供完整的当前任务集合。');
  const known = new Set(requirements), seen = new Set(), covered = new Set();
  for (const task of tasks) {
    need(task && typeof task === 'object' && !Array.isArray(task) && identifier(task.id, 128) && !seen.has(task.id), '开发任务编号无效或重复。'); seen.add(task.id);
    ids(task.requirementIds, '任务需求'); need(task.requirementIds.every(id => known.has(id)), '开发任务引用未知需求。'); task.requirementIds.forEach(id => covered.add(id));
    ids(task.dependsOn, '任务依赖', { max: 1000, nonempty: false, length: 128 });
    need(Array.isArray(task.writePaths) && task.writePaths.length > 0 && task.writePaths.length <= 60, '逐任务验收要求每个任务有精确的非空writePaths。');
  }
  need([...known].every(id => covered.has(id)), '当前任务集合没有覆盖全部批准需求。');
  try { validateTaskWriteConflicts(tasks); } catch { fail('开发任务的依赖或可写文件范围无效、冲突或无序。'); }
  return { tasks, taskSetHash: hash(tasks) };
}

/** Bind every task to independently selected observations in the approved parent. */
export function normalizeVerificationTaskScopes({ taskScopes, tasks, steps, browser, requirements }) {
  const data = snapshot(taskScopes), taskSet = inspectVerificationTasks(tasks, requirements);
  need(Array.isArray(data) && data.length === taskSet.tasks.length, '验收分组必须逐一匹配全部当前开发任务。');
  need(browser && Array.isArray(browser.steps), '逐任务验收必须包含联合HTTP与浏览器定义。');
  const http = new Map(steps.map(step => [step.id, step])), web = new Map(browser.steps.map(step => [step.id, step]));
  const artifactsByRequirement = new Map();
  for (const step of steps.filter(item => item.type === 'artifact')) {
    const requirement = step.requirementIds[0];
    if (!artifactsByRequirement.has(requirement)) artifactsByRequirement.set(requirement, []);
    artifactsByRequirement.get(requirement).push(step.id);
  }
  const dragRequirements = new Set(browserDragRequirementIds(browser));
  const layoutRequirements = new Set(browser.steps.filter(step => step.op === 'fitsViewport' && step.requirementIds.length === 1)
    .flatMap(step => step.requirementIds));
  const orderRequirements = new Set(browser.steps.filter(step => step.op === 'itemOrder' && step.requirementIds.length === 1)
    .flatMap(step => step.requirementIds).filter(id => verifiedItemOrderResultId(browser, id)));
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const scopes = new Map();
  for (const scope of data) {
    need(scope && typeof scope === 'object' && !Array.isArray(scope) && Object.keys(scope).length === 3 && ['taskId', 'httpStepIds', 'browserStepIds'].every(key => Object.hasOwn(scope, key)), '验收分组字段无效。');
    need(identifier(scope.taskId, 128) && !scopes.has(scope.taskId), '验收分组任务编号无效或重复。');
    ids(scope.httpStepIds, 'HTTP分组步骤', { max: 40 }); ids(scope.browserStepIds, '浏览器分组步骤', { max: browser.groups ? browser.steps.length : 60 });
    need(scope.httpStepIds.every(id => http.has(id)) && scope.browserStepIds.every(id => web.has(id)), '验收分组引用未知步骤。');
    scopes.set(scope.taskId, scope);
  }
  const normalized = taskSet.tasks.map(task => {
    const scope = scopes.get(task.id); need(scope, '验收分组缺少当前任务或包含其它任务。');
    const selectedHttp = scope.httpStepIds.map(id => http.get(id));
    const httpCoverage = new Set(selectedHttp.filter(step => ['request', 'concurrent'].includes(step.type)).flatMap(step => step.requirementIds));
    const browserCoverage = new Set(scope.browserStepIds.flatMap(id => ['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport', 'createWithDelayedLoad'].includes(web.get(id).op) ? web.get(id).requirementIds : []));
    const selectedArtifacts = selectedHttp.filter(step => step.type === 'artifact');
    if (selectedArtifacts.length) {
      const pending = [task.id], seen = new Set(), availablePaths = new Set();
      while (pending.length) {
        const id = pending.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        const owner = byTaskId.get(id);
        for (const file of owner.writePaths) availablePaths.add(file);
        pending.push(...owner.dependsOn);
      }
      need(selectedArtifacts.every(step => task.requirementIds.includes(step.requirementIds[0])
        && verificationArtifactPaths(step.artifact).every(file => availablePaths.has(file))), '独立项目证据只能核对任务自身和已声明前置任务的已批准文件。');
    }
    need(task.requirementIds.every(id => artifactsByRequirement.has(id) ? artifactsByRequirement.get(id).every(step => scope.httpStepIds.includes(step))
      : httpCoverage.has(id) && browserCoverage.has(id)), '每任务的运行需求必须由直接选择的HTTP和浏览器断言覆盖，并核对各项目证据需求的完整证据。');
    need(httpCoverage.size > 0 && browserCoverage.size > 0, '逐任务验收必须包含实际HTTP检查和浏览器结果断言。');
    need(task.requirementIds.every(id => !dragRequirements.has(id) || !taskNeedsDragResult(task, taskSet.tasks, id)
      || scope.browserStepIds.includes(verifiedDragResultId(browser, id))),
      '对应拖拽需求的任务分组必须选择可以核对拖拽后状态的结果断言。');
    need(task.requirementIds.every(id => !orderRequirements.has(id) || scope.browserStepIds.includes(verifiedItemOrderResultId(browser, id))),
      '对应排序需求的任务分组必须选择核对真实操作后条目顺序改变的结果断言。');
    const scopedLayout = new Set(scope.browserStepIds.map(id => web.get(id)).filter(step => step.op === 'fitsViewport').flatMap(step => step.requirementIds));
    need(task.requirementIds.every(id => !layoutRequirements.has(id) || scopedLayout.has(id)),
      '对应响应式需求的任务分组必须选择实际视口适配断言。');
    return { taskId: task.id, httpStepIds: steps.filter(step => scope.httpStepIds.includes(step.id)).map(step => step.id), browserStepIds: browser.steps.filter(step => scope.browserStepIds.includes(step.id)).map(step => step.id) };
  });
  return { taskScopes: normalized, taskSetHash: taskSet.taskSetHash };
}

/** Derive only unchanged parent steps; the caller must separately own authority. */
export function deriveVerificationTaskScope({ manifest, taskId, tasks }) {
  need(identifier(taskId, 128), '派生任务编号无效。');
  const taskSet = inspectVerificationTasks(tasks, manifest.requirements);
  need(taskSet.taskSetHash === manifest.taskSetHash, '完整开发任务集合与批准版本不同。');
  const task = taskSet.tasks.find(item => item.id === taskId), scope = manifest.taskScopes?.find(item => item.taskId === taskId);
  need(task && scope, '批准清单没有该开发任务的验收分组。');
  const httpById = new Map(manifest.steps.map(step => [step.id, step])), selected = new Set();
  const include = id => { if (selected.has(id)) return; const step = httpById.get(id); need(step, '派生HTTP步骤失去父归属。'); selected.add(id); step.dependsOn.forEach(include); };
  scope.httpStepIds.forEach(include);
  const steps = manifest.steps.filter(step => selected.has(step.id));
  const lastBySession = new Map();
  manifest.browser.steps.forEach((step, index) => { if (scope.browserStepIds.includes(step.id) && step.op !== 'createWithDelayedLoad') lastBySession.set(step.session, index); });
  const browserSteps = manifest.browser.steps.filter((step, index) => step.op === 'createWithDelayedLoad' ? scope.browserStepIds.includes(step.id) : lastBySession.has(step.session) && index <= lastBySession.get(step.session));
  const usedSessions = new Set(browserSteps.map(step => step.session));
  const browser = { ...manifest.browser, sessions: manifest.browser.sessions.filter(session => usedSessions.has(session)), steps: browserSteps };
  if (browser.groups) browser.groups = browser.groups.map(group => ({ ...group, sessions: group.sessions.filter(session => usedSessions.has(session)) }))
    .filter(group => group.sessions.length > 0);
  const required = [...new Set([...steps, ...browserSteps].flatMap(step => step.requirementIds))].sort();
  return { steps, browser, requirements: required,
    checks: manifest.checks.filter(check => check.stepId === null || selected.has(check.stepId)),
    executionScope: { kind: 'task', parentHash: manifest.manifestHash, taskId, taskDefinitionHash: hash(task) } };
}

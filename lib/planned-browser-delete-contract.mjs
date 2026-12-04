import { compileBrowserDeleteDefect } from './verification-browser-delete-repair.mjs';
import { taskRequiresDeleteConfirmation } from './verification-task-scope-inference.mjs';

const itemRoles = new Set(['listitem', 'row', 'article']);
const promptPaths = task => (task.writePaths ?? task.suggestedFiles ?? []).filter(file => /^public\/.+\.(?:html|[cm]?js)$/u.test(file));
const outputs = task => [...(task.outputs ?? []), ...(task.acceptance ?? [])];
const pageOf = step => step?.expectedPath ?? step?.path;
const queryName = /(?:^|-)(?:filter|search|keyword)(?:-|$)/u;
const equalRouteRequirements = (step, route) => step.requirementIds?.some(id => route.requirementIds?.includes(id));

function browserOwner(tasks, click, route) {
  const possible = tasks.filter(task => promptPaths(task).length && equalRouteRequirements(task, route));
  const named = possible.filter(task => outputs(task).some(item => typeof item === 'string' && item.includes(click.testId)));
  const owners = named.length ? named : possible.filter(task => outputs(task).some(item => typeof item === 'string'
    && /(?:可删除|删除后|删除控件|delete[s]? (?:a |the )?(?:task|card))/iu.test(item)));
  return owners.length === 1 && !taskRequiresDeleteConfirmation({ outputs: outputs(owners[0]) }) ? owners[0] : null;
}

function usesOwnerBrowserFiles(tasks, owner, task) {
  const shared = promptPaths(owner);
  if (!promptPaths(task).some(file => shared.includes(file))) return false;
  const graph = new Map(tasks.map(item => [item.id, item]));
  const seen = new Set();
  const pending = [...(task.dependsOn ?? [])];
  while (pending.length) {
    const id = pending.pop();
    if (id === owner.id) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(graph.get(id)?.dependsOn ?? []));
  }
  return false;
}

function simpleBeforeCount(prior, session, click, path, afterCount) {
  if (session.some(step => ['fill', 'select'].includes(step.op) && queryName.test(step.testId))) return null;
  const before = session.findLast(step => step.op === 'count' && step.testId === click.itemTestId);
  if (before?.value !== afterCount + 1) return null;
  if (pageOf(session.slice(0, session.indexOf(before)).findLast(step => step.op === 'goto')) !== path) return null;
  const intervening = prior.slice(prior.indexOf(before) + 1);
  if (intervening.some(step => step.session !== click.session || ['fill', 'select', 'click', 'createWithDelayedLoad'].includes(step.op)
    || step.op === 'drag' && step.testId !== click.itemTestId || step.op === 'goto' && pageOf(step) !== path)) return null;
  const prepared = session.findLastIndex(step => step.op === 'containsItem' && step.itemTestId === click.itemTestId && step.value === click.sourceText);
  return prepared >= 0 && pageOf(session.slice(0, prepared).findLast(step => step.op === 'goto')) === path ? before : null;
}

function reconstructedBeforeCount(browser, prior, click, result, taskData, owner) {
  if (result.op !== 'count' || browser.steps.length !== prior.length + 2) return null;
  // Reuse the preapproval card trace for a long scenario with view changes. The
  // replay supplies evidence only when it proves the exact already approved action.
  const reconstructed = compileBrowserDeleteDefect({ browser: { ...browser, steps: prior },
    task: { ...taskData, dependencyExecution: true }, engineeringContract: taskData.engineeringContract });
  if (!reconstructed || reconstructed.browser.steps.length !== browser.steps.length) return null;
  const [action, readback] = reconstructed.browser.steps.slice(-2), [proof] = reconstructed.corrections;
  if (proof.taskId !== owner.id || action.session !== click.session || action.testId !== click.testId
    || action.itemTestId !== click.itemTestId || action.sourceText !== click.sourceText || readback.value !== result.value) return null;
  return prior.find(step => step.id === proof.priorCountStepId) ?? null;
}

/** Give the assigned implementation and its downstream writers only the approved card interaction. */
export function approvedParentCardDeletion(parent, taskData, taskId) {
  const { browser } = parent, { engineeringContract, tasks } = taskData;
  const steps = browser.steps;
  const clicks = steps.filter(step => step.op === 'click' && step.testId === 'task-delete-button');
  if (clicks.length !== 1) return null;
  const [click] = clicks, index = steps.indexOf(click), result = steps[index + 1];
  if (!click.itemTestId || !click.sourceText || result?.session !== click.session) return null;

  const prior = steps.slice(0, index), session = prior.filter(step => step.session === click.session);
  const path = pageOf(session.findLast(step => step.op === 'goto'));
  const view = engineeringContract?.views?.find(view => view.path === path);
  const hasRole = (id, roles) => view?.selectors?.some(selector => selector.testId === id && roles.has(selector.role));
  if (!hasRole(click.itemTestId, itemRoles) || !view.selectors.some(item => item.testId === click.testId && item.role === 'button')) return null;
  const numericText = result.op === 'text' && /^(?:total-count|stats-total)$/u.test(result.testId)
    && /^\d+$/u.test(result.value) && view.selectors.some(item => item.testId === result.testId && ['status', 'output'].includes(item.role));
  const itemCount = result.op === 'count' && result.testId === click.itemTestId;
  if (!numericText && !itemCount) return null;
  const afterCount = numericText ? Number(result.value) : result.value;
  if (!Number.isSafeInteger(afterCount) || afterCount < 0) return null;

  const route = engineeringContract?.routes?.find(route => route.method === 'DELETE' && /^\/api\/tasks\/(?::[^/]+|\{[^/]+\})$/u.test(route.path));
  if (!route || !equalRouteRequirements(click, route) || !equalRouteRequirements(result, route)) return null;
  if (!parent.steps.some(step => step.request?.method === 'DELETE' && /^\/api\/tasks\/[^/?]+$/u.test(step.request.path)
    && equalRouteRequirements(step, route) && step.request.assertions.some(assertion =>
      assertion.op === 'status' && assertion.value >= 200 && assertion.value < 300))) return null;
  const owner = browserOwner(tasks, click, route), task = tasks.find(item => item.id === taskId);
  if (!owner || !task || owner !== task && !usesOwnerBrowserFiles(tasks, owner, task)) return null;
  const requirements = (taskData.requirements ?? []).filter(item => route.requirementIds.includes(item.id));
  if (taskRequiresDeleteConfirmation({ outputs: requirements.map(item => item.text) })) return null;

  const before = simpleBeforeCount(prior, session, click, path, afterCount)
    ?? reconstructedBeforeCount(browser, prior, click, result, taskData, owner);
  if (before?.value !== afterCount + 1) return null;
  const responsibility = owner === task ? 'implement' : 'preserve';
  return { path, itemTestId: click.itemTestId, testId: click.testId, deleteStepId: click.id, resultStepId: result.id,
    beforeStepId: before.id, beforeCount: before.value, afterCount, ownerTaskId: owner.id, responsibility,
    interaction: responsibility === 'implement'
      ? '完整批准清单对同一卡片只点击一次删除，紧接着核对任务数量减少一。当前任务负责落实这次真实删除。'
      : '本任务可修改上游删除功能所用的界面文件。保留同一卡片点击一次即删除的原交互以及删除后的数量更新。' };
}

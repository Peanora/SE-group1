import { approvedDragOwner, verifiedDragResultId } from './verification-obligations.mjs';
import { browserTaskScopePrefixIssues, planVerificationTaskScopes } from './verification-task-scope-inference.mjs';

const stateChangingOps = new Set(['goto', 'fill', 'select', 'click', 'drag', 'createWithDelayedLoad']);
const resultRoles = new Set(['status', 'output']);
const insertableObservations = new Set(['text', 'value', 'count', 'containsItem', 'fitsViewport', 'visible']);

export function browserScopeRepairTargets(browser, missing, blocked, stepLimit) {
  if (!missing.length || missing.length !== blocked.length || missing.length > 8) return null;
  const positions = new Map(browser.steps.map((step, index) => [step.id, { step, index }]));
  const anchors = new Map();
  for (const gap of missing) {
    if (gap.modality !== 'browser') return null;
    const issues = blocked.filter(issue => issue.taskId === gap.taskId && issue.requirementId === gap.requirementId);
    if (issues.length !== 1 || issues[0].sourceStepId) return null;
    const [issue] = issues;
    const anchor = positions.get(issue.stepId), check = positions.get(issue.checkId);
    if (!anchor || !check || check.index < anchor.index || check.step.session !== anchor.step.session
      || !insertableObservations.has(check.step.op) || !check.step.requirementIds.includes(gap.requirementId)) return null;
    const { id: beforeStepId, session } = anchor.step;
    if (!browser.steps.slice(0, anchor.index).some(step => step.session === session && step.op === 'goto')) return null;
    if (!anchors.has(beforeStepId)) anchors.set(beforeStepId, { beforeStepId, session, requirementIds: [] });
    const target = anchors.get(beforeStepId);
    if (!target.requirementIds.includes(gap.requirementId)) target.requirementIds.push(gap.requirementId);
  }
  const targets = [...anchors.values()];
  return browser.steps.length + targets.length <= stepLimit ? targets : null;
}

function isIndependentResult(step, session, view, requirementId) {
  return step.session === session && ['text', 'value'].includes(step.op)
    && step.requirementIds.includes(requirementId)
    && view.selectors.some(selector => selector.testId === step.testId && resultRoles.has(selector.role));
}

/**
 * Correct a secondary requirement tag placed on a drag and its membership check.
 * The actual drag proof and the separate result of the affected feature both stay.
 * This runs only on a draft that failed scope inference, never an approved manifest.
 */
export function compileBrowserScopeDefect({ proposal, options, scoped }) {
  const { browser, taskScopes } = proposal;
  const { dragRequirements, tasks, engineeringContract } = options;
  if (taskScopes !== undefined || !browser?.steps || !dragRequirements?.length
    || scoped?.taskScopes !== null || !scoped.missing?.length
    || scoped.blockedPrefixes?.length !== scoped.missing.length) return null;
  const [issue] = scoped.blockedPrefixes;
  const { checkId, requirementId, ownerTaskId } = issue;
  const affectedTasks = new Set(scoped.blockedPrefixes.map(blocked => blocked.taskId));
  if (!ownerTaskId || dragRequirements.includes(requirementId)
    || affectedTasks.size !== scoped.missing.length
    || scoped.missing.some(gap => gap.modality !== 'browser' || gap.requirementId !== requirementId || !affectedTasks.has(gap.taskId))
    || scoped.blockedPrefixes.some(blocked => blocked.checkId !== checkId || blocked.requirementId !== requirementId
      || blocked.ownerTaskId !== ownerTaskId || !scoped.missing.some(gap => gap.taskId === blocked.taskId))) return null;

  const { steps } = browser;
  const membershipIndex = steps.findIndex(step => step.id === checkId);
  const membership = steps[membershipIndex];
  if (membership?.op !== 'containsItem' || verifiedDragResultId(browser, requirementId) !== checkId) return null;
  const prefix = steps.slice(0, membershipIndex);
  const dragIndex = prefix.findLastIndex(step => stateChangingOps.has(step.op));
  const drag = prefix[dragIndex];
  if (drag?.op !== 'drag' || drag.expect === 'stay' || drag.session !== membership.session
    || drag.testId !== membership.itemTestId || drag.targetTestId !== membership.testId
    || drag.sourceText !== membership.value || !drag.requirementIds.includes(requirementId)) return null;
  const primary = drag.requirementIds.filter(id => dragRequirements.includes(id) && membership.requirementIds.includes(id));
  if (primary.length !== 1 || approvedDragOwner(tasks, primary[0])?.id !== ownerTaskId) return null;

  const byId = new Map(steps.map((step, index) => [step.id, { step, index }]));
  const blockers = scoped.blockedPrefixes.map(blocked => byId.get(blocked.stepId));
  if (blockers.some(blocked => !blocked || blocked.index > dragIndex || blocked.step.op !== 'drag'
    || blocked.step.session !== drag.session || !blocked.step.requirementIds.includes(primary[0]))) return null;
  const goto = prefix.findLast(step => step.session === drag.session && step.op === 'goto');
  const page = (goto?.expectedPath ?? goto?.path)?.split('?')[0];
  const view = engineeringContract?.views?.find(item => item.path === page && item.requirementIds.includes(requirementId));
  if (!view) return null;
  const tail = steps.slice(membershipIndex + 1);
  const nextTransition = tail.findIndex(step => stateChangingOps.has(step.op));
  const result = (nextTransition === -1 ? tail : tail.slice(0, nextTransition)).find(step =>
    isIndependentResult(step, drag.session, view, requirementId) && ![drag.testId, drag.targetTestId].includes(step.testId));
  if (!result) return null;

  const repairedBrowser = { ...browser, steps: steps.map(step => step !== drag && step !== membership ? step : {
    ...step, requirementIds: step.requirementIds.filter(id => id !== requirementId),
  }) };
  const repairedProposal = { ...proposal, browser: repairedBrowser };
  let repaired;
  try { repaired = planVerificationTaskScopes({ ...options, proposal: repairedProposal }); }
  catch (error) { if (error.code === 'invalid_contract') return null; throw error; }
  if (!repaired.taskScopes || browserTaskScopePrefixIssues({ ...options, browser: repairedBrowser, taskScopes: repaired.taskScopes }).length) return null;

  const repairedScopes = new Map(repaired.taskScopes.map(scope => [scope.taskId, scope.browserStepIds]));
  const verifiedEarlier = scoped.blockedPrefixes.every(blocked => repairedScopes.get(blocked.taskId)?.some(id => {
    const witness = byId.get(id);
    return witness.index < byId.get(blocked.stepId).index
      && isIndependentResult(witness.step, drag.session, view, requirementId);
  }));
  if (!verifiedEarlier) return null;

  return { proposal: repairedProposal, scoped: repaired, corrections: [{
    kind: 'browser_drag_coverage', requirementId, primaryRequirementId: primary[0], ownerTaskId,
    dragStepId: drag.id, membershipStepId: membership.id, observationStepId: result.id,
  }] };
}

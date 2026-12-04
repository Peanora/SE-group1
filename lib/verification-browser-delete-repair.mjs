import { missingApprovedBrowserDeletes, taskRequiresDeleteConfirmation } from './verification-task-scope-inference.mjs';

const observations = new Set(['text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport', 'visible']);
const queryControls = /(?:^|[-_])(?:search|filter)(?:$|[-_])/iu;
const sortControls = /(?:^|[-_])sort(?:$|[-_])/iu;
const themeControls = /(?:^|[-_])theme[-_]toggle(?:$|[-_])/iu;
const themeResults = /(?:^|[-_])theme[-_](?:state|status)(?:$|[-_])/iu;
const itemRoles = new Set(['listitem', 'row', 'article']);
const isSamePageReload = (step, page) => step?.op === 'goto' && step.path === page && (step.expectedPath ?? page) === page;
const exactItemRead = (step, itemTestId) => step?.op === 'containsItem' && step.itemTestId === itemTestId;

function isApprovedThemeChange(toggle, result, selectors, engineeringContract) {
  return toggle?.op === 'click' && toggle.itemTestId === undefined && themeControls.test(toggle.testId) && selectors.get(toggle.testId) === 'button'
    && result?.op === 'text' && selectors.get(result.testId) === 'status' && themeResults.test(result.testId)
    && engineeringContract.routes?.some(route => route.method === 'PUT' && route.path === '/api/settings'
      && route.requirementIds.some(id => toggle.requirementIds.includes(id) && result.requirementIds.includes(id)));
}

function confirmedThemeReload(steps, page, selectors, engineeringContract) {
  for (let index = 1; index < steps.length - 6; index++) {
    const [first, count, item, toggle, result, second, persisted] = steps.slice(index, index + 7);
    if (!isSamePageReload(first, page) || !isSamePageReload(second, page)
      || count.op !== 'count' || !itemRoles.has(selectors.get(count.testId)) || count.value < 2
      || !exactItemRead(item, count.testId) || !isApprovedThemeChange(toggle, result, selectors, engineeringContract)
      || persisted.op !== 'text' || persisted.testId !== result.testId || persisted.value !== result.value) continue;
    const priorNavigation = steps.slice(0, index).findLast(step => step.op === 'goto');
    const priorTheme = steps.slice(0, index).findLast(step => step.op === 'text' && step.testId === result.testId);
    if (!isSamePageReload(priorNavigation, page) || !priorTheme || priorTheme.value === result.value) continue;
    return { steps: [...steps.slice(0, index), toggle, result, {
      ...first, requirementIds: [...new Set([...first.requirementIds, ...second.requirementIds])],
    }, count, item, persisted, ...steps.slice(index + 7)], keptReloadId: first.id, mergedReloadId: second.id };
  }
  return null;
}

function isQueryChange(step, selectors) {
  if (!step.testId) return false;
  const role = selectors.get(step.testId);
  return queryControls.test(step.testId) && (step.op === 'select' && role === 'combobox' || step.op === 'fill' && role === 'textbox');
}

function preservesCardTotal(steps, witness, options) {
  const { page, itemTestId, entity, selectors, editApproved, engineeringContract, expectedLabels } = options;
  const filters = new Map();
  const knownCards = new Set(steps.slice(0, witness).filter(step => exactItemRead(step, itemTestId)).map(step => step.value));
  if (knownCards.size !== steps[witness].value) return false;
  const editControl = `${entity}-edit-button`;
  for (let index = witness + 1; index < steps.length; index++) {
    const step = steps[index];
    if (exactItemRead(step, itemTestId)) knownCards.add(step.value);
    if (observations.has(step.op) || isSamePageReload(step, page)) continue;
    if (isQueryChange(step, selectors)) { filters.set(step.testId, step.value); continue; }
    if (isApprovedThemeChange(step, steps[index + 1], selectors, engineeringContract)) continue;
    if (step.op === 'select' && sortControls.test(step.testId) && selectors.get(step.testId) === 'combobox') continue;
    if (step.op === 'drag' && step.testId === itemTestId && step.sourceText && knownCards.has(step.sourceText)
      && exactItemRead(steps[index + 1], itemTestId) && steps[index + 1].testId === step.targetTestId
      && steps[index + 1].value === step.sourceText) continue;
    if (editApproved && step.op === 'click' && step.testId === editControl && step.itemTestId === itemTestId
      && selectors.get(editControl) === 'button' && knownCards.has(step.sourceText)) {
      const [fill, save, result] = steps.slice(index + 1, index + 4);
      if (fill?.op === 'fill' && fill.testId === `${entity}-title-input` && selectors.get(fill.testId) === 'textbox' && fill.value.trim()
        && save?.op === 'click' && [`${entity}-save-button`, `${entity}-submit-button`].includes(save.testId)
        && selectors.get(save.testId) === 'button' && !save.itemTestId
        && exactItemRead(result, itemTestId) && result.value === fill.value && !knownCards.has(result.value)) {
        knownCards.delete(step.sourceText);
        knownCards.add(result.value);
        index += 3;
        continue;
      }
    }
    return false;
  }
  return knownCards.size === steps[witness].value && expectedLabels.every(label => knownCards.has(label))
    && [...filters.values()].every(value => value === '');
}

/** Repair the specifically evidenced gap in a draft, without modifying the model receipt or any original assertion. */
export function compileBrowserDeleteDefect({ browser, task, engineeringContract, stepLimit = 60 }) {
  if (!Number.isSafeInteger(stepLimit) || stepLimit > 60 || browser?.sessions?.length !== 1
    || !browser.steps?.length || browser.steps.length > stepLimit) return null;
  const [session] = browser.sessions;
  const missing = missingApprovedBrowserDeletes(browser, task, engineeringContract);
  if (missing.length !== 1) return null;
  const [action] = missing;
  const { page, testId, itemTestId, requirementIds, ownerTaskId } = action;
  const owner = task.tasks.find(item => item.id === ownerTaskId);
  const entity = /^([a-z][a-z0-9-]*)-(?:card|item|row)$/u.exec(itemTestId)?.[1];
  const view = engineeringContract.views?.find(item => item.path === page);
  if (!owner || taskRequiresDeleteConfirmation(owner) || !entity || !view || !requirementIds.length
    || !browser.steps.every(step => step.session === session)) return null;
  const selectors = new Map(view.selectors.map(selector => [selector.testId, selector.role]));
  const editApproved = engineeringContract.routes?.some(route => ['PATCH', 'PUT'].includes(route.method) && route.path === action.path);
  let steps = browser.steps, coalesced = null;
  if (steps.length + 2 > stepLimit) {
    if (steps.length + 1 !== stepLimit) return null;
    coalesced = confirmedThemeReload(steps, page, selectors, engineeringContract);
    if (!coalesced) return null;
    ({ steps } = coalesced);
  }

  const orderIndex = steps.findLastIndex(step => step.op === 'itemOrder' && step.itemTestId === itemTestId);
  if (orderIndex < 0 || !steps.slice(orderIndex + 1).every(step => observations.has(step.op))) return null;
  const order = steps[orderIndex];
  if (!Array.isArray(order.values) || order.values.length < 2 || !['list', 'region'].includes(selectors.get(order.testId))) return null;
  if (!isSamePageReload(steps.slice(0, orderIndex).findLast(step => step.op === 'goto'), page)) return null;
  const witness = steps.findIndex((step, index) => step.op === 'count' && step.testId === itemTestId && step.value >= order.values.length
    && index < orderIndex && !steps.slice(0, index).some(prior => isQueryChange(prior, selectors))
    && isSamePageReload(steps.slice(0, index).findLast(prior => prior.op === 'goto'), page)
    && preservesCardTotal(steps, index, { page, itemTestId, entity, selectors, editApproved, engineeringContract, expectedLabels: order.values }));
  if (witness < 0) return null;
  const clickId = 'repair-delete-card', countId = 'repair-delete-count';
  if (steps.some(step => step.id === clickId || step.id === countId)) return null;
  const sourceText = order.values.at(-1);
  const expectedRemaining = steps[witness].value - 1;
  const repaired = { ...browser, steps: [...steps,
    { id: clickId, session, requirementIds, op: 'click', testId, itemTestId, sourceText },
    { id: countId, session, requirementIds, op: 'count', testId: itemTestId, value: expectedRemaining },
  ] };
  return { browser: repaired, corrections: [{ kind: 'browser_delete', taskId: ownerTaskId, clickStepId: clickId, countStepId: countId,
    priorCountStepId: steps[witness].id, sourceCheckStepId: order.id,
    ...(coalesced ? { keptReloadId: coalesced.keptReloadId, mergedReloadId: coalesced.mergedReloadId } : {}),
  }] };
}

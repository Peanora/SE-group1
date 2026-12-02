import { copyBrowserScenarioData, normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { missingVerifiedDrags } from './verification-obligations.mjs';

const limitAliases = [['totalMs', 'timeoutMs'], ['actionMs', 'actionTimeoutMs']];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function inspectShape(raw) {
  let proposal;
  try { proposal = copyBrowserScenarioData(raw); }
  catch (error) {
    if (error.code !== 'invalid_browser_scenario') throw error;
    return null;
  }
  if (!object(proposal) || proposal.version !== 1 || !Array.isArray(proposal.sessions) || !Array.isArray(proposal.steps)) return null;

  const missingIds = [];
  proposal.steps.forEach((step, index) => {
    if (object(step) && !Object.hasOwn(step, 'id')) missingIds.push(index);
  });
  const aliases = object(proposal.limits) ? limitAliases.filter(([alias]) => Object.hasOwn(proposal.limits, alias)) : [];
  return { proposal, missingIds, aliases };
}

export function diagnoseBrowserScenarioShape(raw) {
  const shape = inspectShape(raw);
  if (!shape || !shape.missingIds.length && !shape.aliases.length) return null;

  const { proposal, missingIds, aliases } = shape;
  const message = [];
  const field = missingIds.length ? `steps[${missingIds[0]}].id` : 'limits';
  if (missingIds.length) message.push(`浏览器清单有 ${missingIds.length} 个步骤缺少必填的唯一 id，第一处是 ${field}。`);
  for (const [alias, canonical] of aliases) {
    if (Object.hasOwn(proposal.limits, canonical)) {
      message.push(`浏览器清单的 limits 同时提供了 ${alias} 和 ${canonical}，请核对后只保留 ${canonical}。`);
    } else {
      message.push(`浏览器清单的 limits 不支持 ${alias}，应使用 ${canonical}。`);
    }
  }
  return { field, message: message.join('') };
}

export function repairBrowserScenarioShape(raw) {
  const shape = inspectShape(raw);
  if (!shape) return null;

  const { proposal, missingIds, aliases } = shape;
  const renames = aliases.filter(([, canonical]) => !Object.hasOwn(proposal.limits, canonical));
  if (!missingIds.length && !renames.length) return null;

  const ids = new Set(proposal.steps.map(step => step?.id));
  let number = 1;
  for (const index of missingIds) {
    while (ids.has(`step-${number}`)) number++;
    proposal.steps[index].id = `step-${number++}`;
  }
  for (const [alias, canonical] of renames) {
    proposal.limits[canonical] = proposal.limits[alias];
    delete proposal.limits[alias];
  }
  return proposal;
}

// Find the same named card in a consecutive read-back on the approved page.
// The result targets remain distinct and both are exercised on the real page.
function dragTargetGaps(browser, { views }, dragRequirements) {
  const missing = new Set(missingVerifiedDrags(browser, dragRequirements)), pages = new Map(), gaps = [];
  for (const [index, action] of browser.steps.entries()) {
    if (action.op === 'goto') pages.set(action.session, (action.expectedPath ?? action.path).split('?')[0]);
    const requirementIds = action.requirementIds.filter(id => missing.has(id));
    if (action.op !== 'drag' || action.expect === 'stay' || !action.sourceText || !requirementIds.length) continue;
    const view = views?.find(item => item.path === pages.get(action.session));
    const selector = id => view?.selectors.find(item => item.testId === id)?.role;
    if (!['region', 'list'].includes(selector(action.targetTestId))) continue;
    for (const result of browser.steps.slice(index + 1)) {
      if (result.session !== action.session) continue;
      if (['goto', 'drag', 'click', 'fill', 'select', 'createWithDelayedLoad'].includes(result.op)) break;
      if (result.op !== 'containsItem' || result.testId === action.targetTestId || selector(result.testId) !== 'list'
        || result.itemTestId !== action.testId || result.value !== action.sourceText) continue;
      const covered = requirementIds.filter(id => result.requirementIds.includes(id) && view.requirementIds.includes(id));
      if (!covered.length) continue;
      gaps.push({ action, result, requirementIds: covered });
      covered.forEach(id => missing.delete(id));
      break;
    }
  }
  return gaps;
}

export function describeBrowserDragTargetGaps(browser, engineering, dragRequirements) {
  return dragTargetGaps(browser, engineering, dragRequirements).map(({ action, result }) =>
    `步骤 ${action.id} 把卡片放到 ${action.targetTestId}，但 ${result.id} 在 ${result.testId} 核对卡片。请在换列后对实际目标 ${action.targetTestId} 使用 containsItem、相同 itemTestId 和精确标题，并保留有效前置与刷新检查。`);
}

export function repairBrowserDragTargetProof(browser, engineering, dragRequirements, stepLimit) {
  const gaps = dragTargetGaps(browser, engineering, dragRequirements);
  const additions = new Map(), ids = new Set(browser.steps.map(step => step.id));
  let number = 1;
  for (const { action, result, requirementIds } of gaps.slice(0, Math.max(0, stepLimit - browser.steps.length))) {
    while (ids.has(`drag-target-${number}`)) number++;
    additions.set(result.id, { ...result, id: `drag-target-${number++}`, testId: action.targetTestId, requirementIds });
  }
  if (!additions.size) return browser;
  const steps = browser.steps.flatMap(step => additions.has(step.id) ? [step, additions.get(step.id)] : [step]);
  return normalizeBrowserScenario({ ...browser, steps }, [...new Set(steps.flatMap(step => step.requirementIds))]);
}

import { copyBrowserScenarioData, normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { missingVerifiedDrags } from './verification-obligations.mjs';

const limitAliases = [['totalMs', 'timeoutMs'], ['actionMs', 'actionTimeoutMs']];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const interruptsReadback = new Set(['goto', 'drag', 'click', 'fill', 'select', 'createWithDelayedLoad']);
const observedTargetRoles = new Set(['region', 'list']);
const observableSourceRoles = new Set(['listitem', 'row', 'article']);
const browserPage = step => (step.expectedPath ?? step.path).split('?')[0];
const persistentReadback = /(?:刷新|重访|重新打开|\b(?:reload|refresh|revisit)\b)[^。！？.!?\n]{0,60}(?:仍(?:处于|然|为|保持|在)|继续保持|保持不变|(?:状态|结果|数据)(?:应|须|必须)?(?:保持|保留|持久化)|\b(?:still|remain\w*|persist\w*|retain\w*)\b)/iu;
const negatedReadback = /不再|无需|不需|不应|不得|\b(?:not|no longer|without)\b/iu;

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
  if (!shape) return null;

  const { proposal, missingIds, aliases } = shape;
  const sameContainer = proposal.steps.findIndex(step => ['containsItem', 'itemOrder'].includes(step?.op) && step.testId === step.itemTestId);
  if (sameContainer !== -1) return { field: `steps[${sameContainer}].itemTestId`, message: '列表容器testId与条目itemTestId必须不同。条目必须使用工程声明的listitem/row/article；逐条操作还需独立button/link。工程缺少这些选择器时须先修订工程计划，不能拿列表容器代替条目或删除按钮。' };
  const repeatedOrder = proposal.steps.findIndex(step => step?.op === 'itemOrder' && Array.isArray(step.values) && new Set(step.values).size !== step.values.length);
  if (repeatedOrder !== -1) return { field: `steps[${repeatedOrder}].values`, message: 'itemOrder的values必须是2至20个不同的精确标题，不能包含重复物品。顺序保持用至少三个不同物品删除中间项后核对剩余两项；重复物品的新增另用实际条目count核对，不与排序用例混用。删除定位的sourceText必须唯一，不能指向两个同名条目。保留原需求的独立代码Review，不以重复标题替代可靠定位。' };
  if (proposal.steps.some(step => object(step) && Object.hasOwn(step, 'dependsOn'))) {
    return { field: 'steps.dependsOn', message: '浏览器步骤按 steps 数组顺序执行，不支持 dependsOn 字段。删除浏览器步骤中的 dependsOn，保留原数组次序、实际操作、断言和期望值。HTTP 步骤仍须保留其真实 dependsOn。' };
  }
  const emptyText = proposal.steps.findIndex(step => step?.op === 'text' && typeof step.value === 'string' && step.value !== '' && !step.value.trim());
  if (!missingIds.length && !aliases.length && emptyText === -1) return null;
  const message = [];
  const field = missingIds.length ? `steps[${missingIds[0]}].id` : aliases.length ? 'limits' : `steps[${emptyText}].value`;
  if (missingIds.length) message.push(`浏览器清单有 ${missingIds.length} 个步骤缺少必填的唯一 id，第一处是 ${field}。`);
  if (emptyText !== -1) message.push(`浏览器步骤 ${emptyText + 1} 的 text 断言不能仅为空白。允许精确空字符串验证空结果；其他期望须为实际可观察文本。`);
  for (const [alias, canonical] of aliases) {
    if (Object.hasOwn(proposal.limits, canonical)) {
      message.push(`浏览器清单的 limits 同时提供了 ${alias} 和 ${canonical}，请核对后只保留 ${canonical}。`);
    } else {
      message.push(`浏览器清单的 limits 不支持 ${alias}，应使用 ${canonical}。`);
    }
  }
  return { field, message: message.join('') };
}

export function repairBrowserScenarioShape(raw, engineeringContract) {
  const shape = inspectShape(raw);
  if (!shape) return null;

  const { proposal, missingIds, aliases } = shape;
  const renames = aliases.filter(([, canonical]) => !Object.hasOwn(proposal.limits, canonical));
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
  const views = new Map((engineeringContract?.views ?? []).map(view => [view.path, view.selectors]));
  const pages = new Map();
  let controls = 0;
  for (const step of proposal.steps) {
    if (step?.op === 'goto' && typeof (step.expectedPath ?? step.path) === 'string') {
      pages.set(step.session, browserPage(step));
    } else if (step?.op === 'fill' && typeof step.value === 'string'
      && views.get(pages.get(step.session))?.some(selector => selector.testId === step.testId && selector.role === 'combobox')) {
      // The approved browser contract defines comboboxes as native selects.
      // Keep the exact option value, scenario identity, and all assertions.
      step.op = 'select';
      controls++;
    }
  }
  return missingIds.length || renames.length || controls ? proposal : null;
}

export function repairJointBrowserScenarioShape(proposal, engineeringContract) {
  const browser = repairBrowserScenarioShape(proposal?.browser, engineeringContract);
  return browser ? { ...proposal, browser } : proposal;
}

// Find the same named card in a consecutive read-back on the approved page.
// The result targets remain distinct and both are exercised on the real page.
function dragTargetGaps(browser, { views }, dragRequirements) {
  const missing = new Set(missingVerifiedDrags(browser, dragRequirements)), pages = new Map(), gaps = [];
  for (const [index, action] of browser.steps.entries()) {
    if (action.op === 'goto') pages.set(action.session, browserPage(action));
    const requirementIds = action.requirementIds.filter(id => missing.has(id));
    if (action.op !== 'drag' || action.expect === 'stay' || !action.sourceText || !requirementIds.length) continue;
    const view = views?.find(item => item.path === pages.get(action.session));
    const selector = id => view?.selectors.find(item => item.testId === id)?.role;
    if (!observedTargetRoles.has(selector(action.targetTestId))) continue;
    for (const result of browser.steps.slice(index + 1)) {
      if (result.session !== action.session) continue;
      if (interruptsReadback.has(result.op)) break;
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

function witnessedDragSource(steps, index, action, view) {
  for (let i = index - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.session !== action.session) continue;
    if ((step.op === 'goto' && browserPage(step) !== view.path)
      || (['click', 'drag'].includes(step.op) && step.sourceText === action.sourceText)) break;
    if (step.op === 'containsItem' && step.itemTestId === action.testId && step.value === action.sourceText
      && step.testId !== action.targetTestId && view.selectors.some(selector =>
        selector.testId === step.testId && observedTargetRoles.has(selector.role))) return step;
  }
  return null;
}

function missingNamedReadbacks(browser, { views }, requirements, dragRequirements, stepLimit) {
  const missing = new Set(dragRequirements), pages = new Map(), feedback = [];
  for (const [index, action] of browser.steps.entries()) {
    if (action.op === 'goto') pages.set(action.session, browserPage(action));
    if (action.op !== 'drag' || action.expect === 'stay' || !action.sourceText) continue;
    const view = views?.find(item => item.path === pages.get(action.session));
    const covered = action.requirementIds.filter(id => missing.has(id) && view?.requirementIds.includes(id));
    if (!covered.length || !view.selectors.some(selector => selector.testId === action.testId && observableSourceRoles.has(selector.role))
      || !view.selectors.some(selector => selector.testId === action.targetTestId && observedTargetRoles.has(selector.role))) continue;
    const witness = witnessedDragSource(browser.steps, index, action, view);
    if (!witness) continue;
    const persists = requirements.some(item => covered.includes(item.id) && typeof item.text === 'string'
      && item.text.split(/[。！？.!?\n]/u).some(phrase => persistentReadback.test(phrase) && !negatedReadback.test(phrase)));
    const size = persists ? 4 : 2;
    const lack = Number.isSafeInteger(stepLimit) ? Math.max(0, browser.steps.length + size - 1 - stepLimit) : 0;
    const observation = `containsItem {testId:${JSON.stringify(action.targetTestId)},itemTestId:${JSON.stringify(action.testId)},value:${JSON.stringify(action.sourceText)}}`;
    feedback.push(`同会话 ${action.session} 在页面 ${view.path} 的 ${witness.id} 已安排实际核对这张卡片。换列步骤 ${action.id} 缺少 ${covered.join('、')} 的同目标读回。`
      + `为完整验证预留 ${size} 步。保留实际 drag，紧接 ${observation}`
      + (persists ? `，再 goto ${view.path} 并对同一目标执行相同 containsItem，核对刷新后的持久状态。` : '。')
      + (lack ? `当前已用 ${browser.steps.length}/${stepLimit} 步，须先为读回腾出至少 ${lack} 步。保留有效的独立业务断言及前置，精简未产生额外证据的重复准备。` : ''));
    covered.forEach(id => missing.delete(id));
  }
  return feedback;
}

export function describeBrowserDragTargetGaps(browser, engineering, dragRequirements, { requirements = [], stepLimit } = {}) {
  const gaps = dragTargetGaps(browser, engineering, dragRequirements);
  const mismatched = new Set(gaps.flatMap(({ requirementIds }) => requirementIds));
  const readbacksMissing = missingVerifiedDrags(browser, dragRequirements).filter(id => !mismatched.has(id));
  return [...gaps.map(({ action, result }) =>
    `步骤 ${action.id} 把卡片放到 ${action.targetTestId}，但 ${result.id} 在 ${result.testId} 核对卡片。请在换列后对实际目标 ${action.targetTestId} 使用 containsItem、相同 itemTestId 和精确标题，并保留有效前置与刷新检查。`),
    ...missingNamedReadbacks(browser, engineering, requirements, readbacksMissing, stepLimit)];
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

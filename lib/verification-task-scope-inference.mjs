import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { inspectVerificationTasks, normalizeVerificationTaskScopes } from './verification-task-scopes.mjs';
import { browserDragRequirementIds, missingViewportProofs, verifiedDragResultId, verifiedItemOrderResultId } from './verification-obligations.mjs';
import { missingStagedHttpRequirements } from './staged-http-verification.mjs';
import { browserLayoutRoles } from './engineering-browser-readiness.mjs';

const browserResultOps = new Set(['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport', 'createWithDelayedLoad']);
const repeatedDragRoles = new Set(['listitem', 'row']);
const dragItemRoles = new Set(['listitem', 'row', 'article', 'button']);
const statusColumn = /(?:^|[-_])col(?:umn)?(?:[-_]|$)/iu;
const titleInput = /(?:^|[-_])(?:title|name)(?:[-_]|$)/iu;
const pathname = path => path?.split('?')[0];
const hasAssertions = request => Array.isArray(request?.assertions) && request.assertions.length > 0;
const hasHttpResult = step => step?.type === 'request' && hasAssertions(step.request)
  || step?.type === 'concurrent' && Array.isArray(step.requests) && step.requests.length === 2 && step.requests.every(hasAssertions);

function approvedView(page, views) {
  if (!page) return null;
  const exact = views.find(view => view.path === page);
  if (exact) return exact;
  const actual = page.split('/');
  const matching = views.filter(view => {
    const expected = view.path.split('/');
    return actual.length === expected.length && expected.every((part, index) => part === actual[index]
      || part.startsWith(':') && actual[index].length > 0);
  });
  return matching.length === 1 ? matching[0] : null;
}

function htmlPaths(page) {
  if (!page) return [];
  if (page === '/') return ['public/index.html'];
  if (page.endsWith('.html')) return [`public${page}`];
  const base = `public${page.replace(/\/$/u, '')}`;
  return [`${base}.html`, `${base}/index.html`];
}

function declaredViews(engineeringContract) {
  const views = engineeringContract?.views;
  return Array.isArray(views) ? views.filter(view => typeof view?.path === 'string' && Array.isArray(view.selectors)) : [];
}

function browserDataIsShared(engineeringContract) {
  const roles = engineeringContract?.roleDefinitions;
  if (!Array.isArray(roles) || roles.length !== 1 || typeof roles[0]?.text !== 'string') return false;
  const text = roles[0].text;
  return /单一使用者|单用户|单人使用|single[- ]user|sole user/iu.test(text)
    && /无[^。；\n]{0,26}登录|无需登录|不需要登录|no (?:login|authentication|sign-in)/iu.test(text);
}

const boardStatusNames = [/(?:^|[-_])(?:todo|to[-_]do|pending)(?=$|[-_])/iu,
  /(?:^|[-_])(?:doing|in[-_]?progress)(?=$|[-_])/iu, /(?:^|[-_])(?:done|completed)(?=$|[-_])/iu];
const viewControls = /(?:^|[-_])(?:sort|filter|search|keyword)(?=$|[-_])/iu;
const browserWriteOps = new Set(['click', 'fill', 'select', 'drag', 'createWithDelayedLoad']);
const browserLabel = value => value.replace(/[\u200b\u00ad]/gu, '').trim().replace(/\s+/gu, ' ');
const cardKey = (selector, value) => JSON.stringify([selector, browserLabel(value)]);

function boardStatus(view, testId) {
  if (!statusColumn.test(testId ?? '') || !view?.selectors.some(item => item.testId === testId && ['list', 'region'].includes(item.role))) return -1;
  return boardStatusNames.findIndex(name => name.test(testId));
}

function boardSequenceIssue({ step, session, selector, view, bySession }) {
  const status = boardStatus(view, step.testId);
  if (browserWriteOps.has(step.op)) {
    session.presentColumns.clear();
    const viewOnly = viewControls.test(step.testId ?? '') && (step.op === 'select' && selector?.role === 'combobox'
      || step.op === 'fill' && selector?.role === 'textbox');
    if (viewOnly) return null;
    const targetStatus = step.op === 'drag' && boardStatus(view, step.targetTestId);
    const labelledDrop = step.op === 'drag' && typeof step.sourceText === 'string' && targetStatus >= 0;
    for (const other of bySession.values()) {
      other.presentColumns.clear();
      if (other !== session || !labelledDrop) other.boardMoves.clear();
    }
    if (labelledDrop) session.boardMoves.set(cardKey(step.testId, step.sourceText), {
      targetStatus, targetTestId: step.targetTestId, dragId: step.id, observedAt: step.id,
    });
    return null;
  }
  if (status < 0) return null;
  if (step.op === 'count' && step.value === 0 && session.presentColumns.has(step.testId)) {
    return `${session.presentColumns.get(step.testId)} 已定位状态列 ${step.testId}，之后没有改变页面的操作。count 计算的是选择器匹配数量。验收该列没有任务时，请核对卡片而不是把列容器计为零。`;
  }
  if (step.op !== 'containsItem' && step.op !== 'itemOrder') return null;
  session.presentColumns.set(step.testId, step.id);
  const labels = step.op === 'containsItem' ? [step.value] : step.values;
  for (const label of labels) {
    const move = session.boardMoves.get(cardKey(step.itemTestId, label));
    if (!move) continue;
    if (status === move.targetStatus) {
      if (step.testId === move.targetTestId) move.observedAt = step.id;
    } else if (move.observedAt) {
      return `${move.dragId} 将卡片「${label}」拖入 ${move.targetTestId}，${move.observedAt} 已确认归属。${step.id} 又要求它出现在 ${step.testId}，中间没有改变该卡片的状态。请按任务依赖顺序验收。拖拽早于排序时，为排序保留至少两张仍在同一列的卡片，用另一张做拖拽。`;
    }
  }
  return null;
}

/** List only fixed diagnostics about normalized steps and the approved engineering view. */
export function browserEngineeringIssues(browser, engineeringContract) {
  const views = declaredViews(engineeringContract), issues = [], bySession = new Map();
  if (!views.length) return issues;
  const sharedCounts = browserDataIsShared(engineeringContract) ? new Map() : null;
  for (const step of browser?.steps ?? []) {
    if (issues.length >= 8) break;
    if (!bySession.has(step.session)) bySession.set(step.session, { view: null, page: null, counts: new Map(), labels: new Set(),
      lastDrop: null, hasActions: false, boardMoves: new Map(), presentColumns: new Map() });
    const session = bySession.get(step.session);
    if (step.op === 'goto') {
      const previousView = session.view;
      session.page = step.expectedPath ?? step.path;
      session.view = approvedView(pathname(session.page), views);
      session.counts.clear();
      session.presentColumns.clear();
      if (session.view !== previousView) session.boardMoves.clear();
      else for (const move of session.boardMoves.values()) move.observedAt = null;
      if (!session.view) issues.push({ stepId: step.id, requirementIds: step.requirementIds, message: '导航没有到达确认的页面。' });
      continue;
    }
    const independent = step.op === 'createWithDelayedLoad';
    const view = independent ? approvedView(pathname(step.path), views) : session.view;
    const targets = independent ? [step.inputTestId, step.submitTestId, step.listTestId, step.countTestId]
      : step.op === 'drag' ? [step.testId, step.targetTestId]
        : ['containsItem', 'itemOrder'].includes(step.op) ? [step.testId, step.itemTestId] : [step.testId];
    const selector = view?.selectors.find(item => item.testId === step.testId);
    const add = message => issues.push({ stepId: step.id, requirementIds: step.requirementIds, message });
    if (!view || targets.some(id => !view.selectors.some(item => item.testId === id))) {
      add(view ? `只可使用当前页面 ${view.path} 声明的选择器。请核对 ${targets.filter(id => !view.selectors.some(item => item.testId === id)).join('、')}。`
        : '步骤没有确认的当前页面，请先导航到该控件所属的确认页面。');
    } else if (step.op === 'fill' && selector.role === 'combobox') {
      add(`原生下拉控件 ${selector.testId} 请使用 select，并提供选项的 value。`);
    } else if (step.op === 'select' && selector.role !== 'combobox') {
      add(`select 需要当前页面的 combobox，${selector.testId} 的角色不是 combobox。`);
    } else if (step.op === 'text' && (selector.role === 'list' || selector.role === 'region')
      && (statusColumn.test(selector.testId) || session.lastDrop?.targetTestId === selector.testId)
      && (session.labels.has(step.value) || session.lastDrop?.targetTestId === selector.testId
        && !step.value.includes(session.lastDrop.sourceText))) {
      add(`整列 ${selector.testId} 的精确全文包含状态标题和其它卡片内容。需要验证指定卡片在该列时，请用 containsItem 与卡片标题。`);
    } else if (step.op === 'fitsViewport' && !browserLayoutRoles.has(selector.role)) {
      add(`fitsViewport 需要当前页面的布局区域，${selector.testId} 不是已声明的布局区域。`);
    } else if (step.op === 'drag' && !dragItemRoles.has(selector.role)) {
      add(`拖拽源 ${selector.testId} 是清单、容器或其它非卡片控件，请使用已声明的可拖拽条目。`);
    } else if (step.op === 'drag' && step.sourceText === undefined && repeatedDragRoles.has(selector.role) && session.counts.get(step.testId) !== 1) {
      add(`拖拽 ${selector.testId} 使用可能匹配多项的选择器。请在 sourceText 写入唯一卡片的精确可见文本，或先用 count 确认当前恰有一项。`);
    }
    const conflict = boardSequenceIssue({ step, session, selector, view, bySession });
    if (conflict) add(conflict);
    if (step.op === 'count') {
      session.counts.set(step.testId, step.value);
      if (sharedCounts && repeatedDragRoles.has(selector?.role)) {
        const key = JSON.stringify([session.page, step.testId]);
        const other = sharedCounts.get(key);
        if (step.value === 0 && !session.hasActions && other && other.session !== step.session) {
          add(`同一视口的浏览器会话共享应用数据。此前 ${other.id} 在同页面观察到 ${other.value} 个条目，当前会话尚未进行清理操作，不能直接断言为零。`);
        }
        if (step.value > 0) sharedCounts.set(key, step);
      }
    } else if (['click', 'fill', 'select', 'drag'].includes(step.op)) {
      session.counts.clear();
      session.hasActions = true;
      sharedCounts?.clear();
      if (step.op === 'fill' && selector?.role === 'textbox' && titleInput.test(step.testId) && step.value.trim()) session.labels.add(step.value.trim());
      if (step.op === 'drag' && typeof step.sourceText === 'string') session.labels.add(step.sourceText);
      session.lastDrop = step.op === 'drag' && typeof step.sourceText === 'string' ? step : null;
    }
  }
  return issues;
}

export function browserStageShapeIssue(raw, stepLimit) {
  if (!Array.isArray(raw?.steps)) return null;
  if (raw.steps.length > stepLimit) return { field: 'steps', message: `浏览器清单有 ${raw.steps.length} 步，超过 ${stepLimit} 步。请合并真实观测结果并保留所有必需断言。` };
  const index = raw.steps.findIndex(step => step?.op === 'text' && typeof step.value === 'string' && !step.value.trim());
  if (index >= 0) return { field: `steps[${index}].value`, message: `浏览器步骤 steps[${index}].value 是空文本。text 必须断言非空的精确文本，例如空列真实标题。核对集合为空可用 count:0，并仍须保留拖拽目标列前后状态断言。` };
  return null;
}

export function browserTaskTargets(task, engineeringContract) {
  const views = declaredViews(engineeringContract);
  if (task?.dependencyExecution !== true || !Array.isArray(task.tasks) || !views.length) return [];
  const tasks = task.tasks.filter(item => typeof item?.id === 'string' && Array.isArray(item.writePaths)
    && Array.isArray(item.dependsOn) && Array.isArray(item.requirementIds));
  const byTaskId = new Map(tasks.map(item => [item.id, item]));
  const known = new Set(tasks.flatMap(item => item.writePaths));
  return tasks.flatMap(item => {
    const { files, readyRequirements } = taskAvailability(item, byTaskId);
    const unavailablePages = views.map(view => view.path).filter(path => {
      const possible = htmlPaths(path).filter(file => known.has(file));
      return possible.length && possible.every(file => !files.has(file));
    });
    const requirements = item.requirementIds.flatMap(id => {
      const pages = views.filter(view => view.requirementIds?.includes(id) && !unavailablePages.includes(view.path)).map(view => view.path);
      return pages.length ? [{ id, pages }] : [];
    });
    return requirements.length ? [{
      taskId: item.id, requirements, readyRequirementIds: [...readyRequirements],
      ...(unavailablePages.length ? { unavailablePages } : {}),
    }] : [];
  });
}

function browserStepPrefixes(browser) {
  const bySession = new Map(), prefixes = new Map();
  for (const step of browser?.steps ?? []) {
    if (step.op === 'createWithDelayedLoad') {
      prefixes.set(step.id, [step]);
      continue;
    }
    if (!bySession.has(step.session)) bySession.set(step.session, []);
    const prior = bySession.get(step.session);
    prior.push(step);
    prefixes.set(step.id, [...prior]);
  }
  return prefixes;
}

function firstUnavailableStep(prefix, readyRequirements) {
  return prefix.find(step => !step.requirementIds.some(id => readyRequirements.has(id)));
}

/** Check the exact session prefixes that a frozen task scope would execute. */
export function browserTaskScopePrefixIssues({ browser, tasks, taskScopes, requirements }) {
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const prefixes = browserStepPrefixes(browser), issues = [];
  for (const scope of taskScopes ?? []) {
    const task = byTaskId.get(scope.taskId);
    if (!task) continue;
    const { readyRequirements } = taskAvailability(task, byTaskId);
    for (const checkId of scope.browserStepIds) {
      const step = firstUnavailableStep(prefixes.get(checkId) ?? [], readyRequirements);
      if (step) issues.push({ taskId: task.id, checkId, stepId: step.id, requirementIds: step.requirementIds });
    }
  }
  return issues;
}

export function browserScopeObligations(context) {
  const views = Array.isArray(context.engineeringContract?.views) ? context.engineeringContract.views : [];
  const sortRequirements = context.requirements.filter(requirement => /排序|\bsort(?:ing)?\b/iu.test(requirement.text.split('\n', 1)[0])
    && views.some(view => view.requirementIds?.includes(requirement.id))).map(requirement => requirement.id);
  return { dragRequirements: context.dragRequirements ?? [], viewportRequirements: missingViewportProofs(null, context.requirements), sortRequirements };
}

export function missingVerifiedItemOrders(browser, context) {
  return browserScopeObligations(context).sortRequirements.filter(id => !verifiedItemOrderResultId(browser, id));
}

function browserCandidates(browser, engineeringContract, knownFiles, { dragRequirements, viewportRequirements, sortRequirements = [] }) {
  const steps = browser?.steps ?? [], bySession = new Map(), candidates = [], prefixes = browserStepPrefixes(browser);
  const drag = new Map([...(dragRequirements ?? browserDragRequirementIds(browser))].map(id => [id, verifiedDragResultId(browser, id)]));
  const layout = new Set(viewportRequirements ?? steps.filter(step => step.op === 'fitsViewport').flatMap(step => step.requirementIds));
  const sort = new Map(sortRequirements.map(id => [id, verifiedItemOrderResultId(browser, id)]));
  for (const step of steps) {
    if (!bySession.has(step.session)) bySession.set(step.session, { page: null, prefix: new Set() });
    const session = bySession.get(step.session);
    if (step.op === 'goto') {
      session.page = pathname(step.expectedPath ?? step.path);
      session.prefix.add(pathname(step.path));
      session.prefix.add(session.page);
    }
    if (!browserResultOps.has(step.op)) continue;
    const isolated = step.op === 'createWithDelayedLoad';
    const page = isolated ? pathname(step.path) : session.page;
    const view = engineeringContract ? approvedView(page, engineeringContract.views) : null;
    const testIds = isolated ? [step.inputTestId, step.submitTestId, step.listTestId, step.countTestId]
      : ['containsItem', 'itemOrder'].includes(step.op) ? [step.testId, step.itemTestId] : [step.testId];
    if (engineeringContract && (!view || !testIds.every(id => view.selectors.some(selector =>
      selector.testId === id && (step.op !== 'fitsViewport' || browserLayoutRoles.has(selector.role)))))) continue;
    const requirementIds = step.requirementIds.filter(id => (!drag.has(id) || drag.get(id) === step.id)
      && (!sort.has(id) || sort.get(id) === step.id)
      && (step.op !== 'fitsViewport' || viewportRequirements === undefined || layout.has(id))
      && (!layout.has(id) || step.op === 'fitsViewport') && (!view || view.requirementIds.includes(id)));
    if (!requirementIds.length) continue;
    const pageFiles = [...(isolated ? [page] : session.prefix)].map(path => htmlPaths(path).filter(file => knownFiles.has(file))).filter(paths => paths.length);
    candidates.push({ id: step.id, requirementIds, pageFiles, prefix: prefixes.get(step.id) });
  }
  return candidates;
}

function taskAvailability(task, byTaskId) {
  const pending = [task.id], seen = new Set(), files = new Set(), readyRequirements = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const owner = byTaskId.get(id);
    for (const path of owner?.writePaths ?? []) files.add(path);
    for (const requirement of owner?.requirementIds ?? []) readyRequirements.add(requirement);
    pending.push(...(owner?.dependsOn ?? []));
  }
  return { files, readyRequirements, taskIds: seen };
}

function approvedRouteOwners(tasks, engineeringContract) {
  const routes = (engineeringContract?.routes ?? []).filter(route => typeof route?.method === 'string' && typeof route.path === 'string');
  const bySignature = new Map(routes.map(route => [`${route.method} ${route.path}`, { method: route.method, path: route.path, taskIds: [] }]));
  for (const task of tasks) {
    const sourceFiles = new Set(task.writePaths.filter(path => /^src\/.+\.[cm]?js$/u.test(path)));
    for (const output of task.outputs ?? []) {
      if (typeof output !== 'string') continue;
      // Require a route declaration tied to a permitted executable source file.
      // Mentions in test plans, query enhancements or other prose imply no ownership.
      const declaration = /^`?(src\/[A-Za-z0-9_./-]+)`?\s*[:：]?\s*(?:提供|实现|新增|增加|provides?|implements?|introduces?|adds?)\s*/iu.exec(output);
      if (!declaration || !sourceFiles.has(declaration[1])) continue;
      const parts = output.slice(declaration[0].length).trim().replace(/[。.]$/u, '').split(/\s*(?:[、,，&与和及]|\band\b)\s*/u);
      const methods = parts.map(part => /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)[\t ]+`?(\/[A-Za-z0-9_./:{}-]*)`?$/u.exec(part));
      if (methods.some(method => !method)) continue;
      for (const [, method, path] of methods) {
        const normalized = path.replace(/:[A-Za-z][A-Za-z0-9_]*|\{[A-Za-z][A-Za-z0-9_]*\}/gu, ':parameter');
        const owner = bySignature.get(`${method} ${normalized}`);
        if (owner && !owner.taskIds.includes(task.id)) owner.taskIds.push(task.id);
      }
    }
  }
  return [...bySignature.values()];
}

function httpClosure(step, steps, byId, routeOwners, knownFiles) {
  const visited = new Set(), pending = [step.id];
  while (pending.length) {
    const id = pending.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    pending.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return steps.filter(current => visited.has(current.id)).map(current => {
    const requests = current.type === 'request' ? [current.request] : current.type === 'concurrent' ? current.requests : [];
    const paths = requests.map(request => {
      const page = pathname(request.path), route = approvedView(page, routeOwners.filter(route => route.method === request.method));
      return { route, files: htmlPaths(page).filter(file => knownFiles.has(file)) };
    });
    return { stepId: current.id, requirementIds: current.requirementIds, paths };
  });
}

function httpCandidates(steps, engineeringContract, knownFiles, routeOwners) {
  const byId = new Map(steps.map(step => [step.id, step]));
  return steps.filter(hasHttpResult).flatMap(step => {
    const requirementIds = step.requirementIds.filter(id => !engineeringContract
      || !missingStagedHttpRequirements({ steps: [step] }, [id], engineeringContract).length);
    return requirementIds.length ? [{ id: step.id, requirementIds, closure: httpClosure(step, steps, byId, routeOwners, knownFiles) }] : [];
  });
}

function unavailableHttpDependency(closure, { files, readyRequirements, taskIds }) {
  for (const { stepId, requirementIds, paths } of closure) {
    const unknownRoute = paths.find(({ route }) => route?.taskIds.length && !route.taskIds.some(id => taskIds.has(id)))?.route;
    if (unknownRoute) return { stepId, requirementIds, method: unknownRoute.method, path: unknownRoute.path, ownerTaskIds: unknownRoute.taskIds };
    const unknownFiles = paths.find(entry => entry.files.length && !entry.files.some(file => files.has(file)))?.files;
    if (unknownFiles) return { stepId, requirementIds, unavailableFiles: unknownFiles };
    if (!requirementIds.some(id => readyRequirements.has(id))) return { stepId, requirementIds };
  }
  return null;
}

const accessible = (candidate, files) => candidate.pageFiles.every(paths => paths.some(file => files.has(file)));
const proofFor = (checks, id) => checks.find(candidate => candidate.requirementIds.includes(id))?.id;

export function missingHttpTaskChecks({ steps, tasks, requirements, engineeringContract, artifactIds = [] }) {
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const knownFiles = new Set(taskSet.tasks.flatMap(task => task.writePaths));
  const candidates = httpCandidates(steps, engineeringContract, knownFiles, approvedRouteOwners(taskSet.tasks, engineeringContract));
  const artifacts = new Set(artifactIds);
  return taskSet.tasks.flatMap(task => {
    const availability = taskAvailability(task, byTaskId);
    return task.requirementIds.filter(id => !artifacts.has(id)).flatMap(requirementId => {
      const relevant = candidates.filter(candidate => candidate.requirementIds.includes(requirementId));
      if (relevant.some(candidate => !unavailableHttpDependency(candidate.closure, availability))) return [];
      const blocked = relevant[0];
      return [{ taskId: task.id, requirementId, ...(blocked ? { checkId: blocked.id, ...unavailableHttpDependency(blocked.closure, availability) } : {}) }];
    });
  });
}

/** Check the exact transitive dependencies that a frozen HTTP task scope would execute. */
export function httpTaskScopeClosureIssues({ steps, tasks, taskScopes, requirements, engineeringContract }) {
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task])), byStepId = new Map(steps.map(step => [step.id, step]));
  const knownFiles = new Set(taskSet.tasks.flatMap(task => task.writePaths)), owners = approvedRouteOwners(taskSet.tasks, engineeringContract);
  const issues = [];
  for (const scope of taskScopes ?? []) {
    const task = byTaskId.get(scope.taskId);
    if (!task) continue;
    const availability = taskAvailability(task, byTaskId);
    for (const checkId of scope.httpStepIds) {
      const step = byStepId.get(checkId);
      if (!step || step.type === 'artifact') continue;
      const blocked = unavailableHttpDependency(httpClosure(step, steps, byStepId, owners, knownFiles), availability);
      if (blocked) issues.push({ taskId: task.id, checkId, ...blocked });
    }
  }
  return issues;
}

/** Infer structural coverage from inspected steps. Scope inference does not witness behavior. */
export function planVerificationTaskScopes({ proposal, tasks, requirements, engineeringContract, dragRequirements, viewportRequirements, sortRequirements }) {
  const definition = copyBrowserScenarioData(proposal);
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const steps = definition.steps ?? [], browser = definition.browser;
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const knownFiles = new Set(taskSet.tasks.flatMap(task => task.writePaths));
  const http = httpCandidates(steps, engineeringContract, knownFiles, approvedRouteOwners(taskSet.tasks, engineeringContract));
  const web = browserCandidates(browser, engineeringContract, knownFiles, { dragRequirements, viewportRequirements, sortRequirements });
  const artifacts = new Map();
  for (const step of steps.filter(item => item.type === 'artifact')) {
    for (const requirementId of step.requirementIds) {
      if (!artifacts.has(requirementId)) artifacts.set(requirementId, []);
      artifacts.get(requirementId).push(step.id);
    }
  }
  const missing = [], blockedPrefixes = [], blockedHttpClosures = [];
  function select(task, lookup, modality) {
    const stepIds = new Set();
    for (const requirementId of task.requirementIds) {
      if (artifacts.has(requirementId)) continue;
      const selected = lookup(requirementId);
      if (selected === undefined) missing.push({ taskId: task.id, requirementId, modality });
      else stepIds.add(selected);
    }
    return [...stepIds];
  }
  const scopes = taskSet.tasks.map(task => {
    const availability = taskAvailability(task, byTaskId), { files, readyRequirements } = availability;
    const eligibleHttp = http.filter(candidate => !unavailableHttpDependency(candidate.closure, availability));
    const onAvailablePages = web.filter(candidate => accessible(candidate, files));
    const eligible = onAvailablePages.filter(candidate => !firstUnavailableStep(candidate.prefix, readyRequirements));
    const httpStepIds = select(task, id => {
      const found = proofFor(eligibleHttp, id);
      if (found) return found;
      const blocked = http.find(candidate => candidate.requirementIds.includes(id));
      if (blocked) blockedHttpClosures.push({ taskId: task.id, requirementId: id, checkId: blocked.id,
        ...unavailableHttpDependency(blocked.closure, availability) });
      return undefined;
    }, 'http');
    const browserStepIds = select(task, id => {
      const found = proofFor(eligible, id);
      if (found) return found;
      const blocked = onAvailablePages.find(candidate => candidate.requirementIds.includes(id));
      const step = blocked && firstUnavailableStep(blocked.prefix, readyRequirements);
      if (step) blockedPrefixes.push({ taskId: task.id, requirementId: id, checkId: blocked.id, stepId: step.id, requirementIds: step.requirementIds });
      return undefined;
    }, 'browser');
    const repositoryProofs = task.requirementIds.flatMap(id => artifacts.get(id) ?? []);
    if (repositoryProofs.length) {
      // Artifact-only integration still runs the joint application smoke and the full final manifest.
      if (!httpStepIds.length && eligibleHttp.length) httpStepIds.push(eligibleHttp[0].id);
      if (!browserStepIds.length && eligible.length) browserStepIds.push(eligible[0].id);
      httpStepIds.push(...repositoryProofs);
    }
    return { taskId: task.id, httpStepIds, browserStepIds };
  });
  if (missing.length) return { taskScopes: null, missing, ...(blockedPrefixes.length ? { blockedPrefixes } : {}),
    ...(blockedHttpClosures.length ? { blockedHttpClosures } : {}) };
  const { taskScopes } = normalizeVerificationTaskScopes({ taskScopes: scopes, tasks: taskSet.tasks, steps, browser, requirements });
  return { taskScopes, missing };
}

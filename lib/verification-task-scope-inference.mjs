import { BROWSER_SCENARIO_MAX_GROUPS, browserScenarioGroups, copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { inspectVerificationTasks, normalizeVerificationTaskScopes } from './verification-task-scopes.mjs';
import { approvedDragOwner, browserDragRequirementIds, missingViewportProofs, taskNeedsDragResult, verifiedDragResultId, verifiedItemOrderResultId } from './verification-obligations.mjs';
import { missingStagedHttpRequirements } from './staged-http-verification.mjs';
import { browserLayoutRoles } from './engineering-browser-readiness.mjs';
import { requiresViewportProof } from './viewport-requirements.mjs';
import { hasApplicationWrites, isRepositoryOnlyTask } from './automatic-plan-readiness.mjs';

const browserResultOps = new Set(['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport', 'createWithDelayedLoad']);
const featureResultRoles = new Set(['list', 'status', 'output']);
const repeatedDragRoles = new Set(['listitem', 'row']);
const dragItemRoles = new Set(['listitem', 'row', 'article', 'button']);
const scopedClickItemRoles = new Set(['listitem', 'row', 'article']);
const scopedClickControlRoles = new Set(['button', 'link']);
const statusColumn = /(?:^|[-_])col(?:umn)?(?:[-_]|$)/iu;
const boardRoot = /^(?:task[-_])?board(?:[-_](?:region|root|container|grid|area))?$/iu;
const titleInput = /(?:^|[-_])(?:title|name)(?:[-_]|$)/iu;
const pathname = path => path?.split('?')[0];
const isBrowserNavigation = step => step.op === 'goto' || step.op === 'relaunchBrowser';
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
    && /无[^。；\n]{0,26}登录|无需登录|不需要登录|未定义多用户、登录与权限隔离|no (?:login|authentication|sign-in)/iu.test(text);
}

const boardStatusNames = [/(?:^|[-_])(?:todo|to[-_]do|pending)(?=$|[-_])/iu,
  /(?:^|[-_])(?:doing|in[-_]?progress)(?=$|[-_])/iu, /(?:^|[-_])(?:done|completed)(?=$|[-_])/iu];
const viewControls = /(?:^|[-_])(?:sort|filter|search|keyword)(?=$|[-_])/iu;
const browserWriteOps = new Set(['click', 'fill', 'select', 'drag', 'createWithDelayedLoad']);
const browserLabel = value => value.replace(/[\u200b\u00ad]/gu, '').trim().replace(/\s+/gu, ' ');
const cardKey = (selector, value) => JSON.stringify([selector, browserLabel(value)]);
const deleteConfirmationClause = /确认删除|删除[^。；]{0,8}确认|confirm(?:ed|ation)?[- ]*(?:before[- ]*)?(?:delet|remov)/iu;
export const taskRequiresDeleteConfirmation = task => Array.isArray(task?.outputs)
  && task.outputs.some(output => typeof output === 'string' && deleteConfirmationClause.test(output));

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

const overdueCount = /(?:^|[-_])(?:overdue|past[-_]due)(?=$|[-_])/iu;
const totalCount = /(?:^|[-_])total(?=$|[-_])/iu;
const taskField = /^task[-_]/iu;
const dueDateField = /(?:^|[-_])(?:due|deadline)(?=$|[-_])/iu;
const submitTask = /(?:^|[-_])(?:submit|save|add|create)(?=$|[-_])/iu;
const otherTaskField = /(?:^|[-_])(?:description|priority)(?=$|[-_])/iu;

function isoCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function boardOverdueTracker(requirements) {
  const texts = (requirements ?? []).filter(item => typeof item.text === 'string');
  if (texts.some(item => /冻结时钟|固定时钟|frozen clock|fixed clock/iu.test(item.text))) return () => null;
  const overdueIds = new Set(texts.filter(item => item.text.split(/[。；;\n]/u).some(line => /逾期|overdue/iu.test(line)
    && /已过截止|超过截止|截止[^，,.]{0,10}已过|past[^,.]{0,12}(?:deadline|due date)/iu.test(line)
    && /尚未完成|未完成|not (?:yet )?(?:done|complete)/iu.test(line))).map(item => item.id));
  if (!overdueIds.size) return () => null;
  // A full UTC day separates the fixture date from today's date in every viewport timezone.
  const before = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  let previousView, previousSession, canOpenEmpty, fromEmpty, knownTotal, reload, draft, submitted;
  const cards = new Map();
  const reset = () => { cards.clear(); canOpenEmpty = false; fromEmpty = false; knownTotal = null; reload = null; draft = {}; submitted = null; };
  reset();
  return (step, view, selector) => {
    if (previousSession !== step.session || previousView !== view) reset();
    previousSession = step.session;
    previousView = view;
    if (!view) return null;
    if (isBrowserNavigation(step)) {
      // Reuse a population across reload only after checking both its size and a known card again.
      if (fromEmpty && knownTotal === cards.size) { reload = { total: knownTotal, witnessed: false }; knownTotal = null; draft = {}; submitted = null; }
      else reset();
      canOpenEmpty = true;
      return null;
    }
    if (step.op === 'text' && ['status', 'output'].includes(selector?.role) && step.requirementIds.some(id => overdueIds.has(id))
      && /^(?:0|[1-9]\d{0,3})$/u.test(step.value)) {
      const expected = Number(step.value);
      const isOverdue = overdueCount.test(step.testId);
      if (!isOverdue && totalCount.test(step.testId)) {
        if (expected === 0 && (canOpenEmpty || fromEmpty && !cards.size && !submitted)) { reset(); fromEmpty = true; knownTotal = 0; }
        else if (fromEmpty && expected === cards.size && (!reload || reload.total === expected && reload.witnessed)) {
          knownTotal = expected;
          reload = null;
        } else reset();
      } else if (isOverdue && knownTotal === cards.size) {
        const overdue = [...cards.values()].filter(card => card.status !== 2 && card.date < before);
        if (overdue.length > expected) {
          const witnesses = overdue.slice(0, 4).map(card => `${card.proofId}（${card.date}）`).join('、');
          return `${witnesses} 已确认创建并显示未完成卡片，截止日期均早于当前日期。${step.id} 预期逾期数为 ${expected}，同一看板至少有 ${overdue.length} 项逾期任务。请重新核对所有已创建卡片的日期与状态。`;
        }
      }
      return null;
    }
    if (browserWriteOps.has(step.op)) canOpenEmpty = false;
    if (!fromEmpty) return null;
    if (step.op === 'containsItem' && (submitted || reload)) {
      const status = boardStatus(view, step.testId);
      const item = view.selectors.find(candidate => candidate.testId === step.itemTestId);
      if (status >= 0 && repeatedDragRoles.has(item?.role)) {
        const label = browserLabel(step.value);
        if (submitted && label === submitted.title) {
          cards.set(label, { date: submitted.date, status, proofId: step.id });
          submitted = null;
        } else if (reload && cards.get(label)?.status === status) reload.witnessed = true;
      }
    } else if (browserWriteOps.has(step.op)) {
      if (submitted || reload || !taskField.test(step.testId ?? '')) { reset(); return null; }
      if (step.op === 'fill' && selector?.role === 'textbox' && titleInput.test(step.testId)) draft.title = browserLabel(step.value);
      else if (step.op === 'fill' && selector?.role === 'textbox' && dueDateField.test(step.testId)) draft.date = step.value;
      else if (step.op === 'click' && selector?.role === 'button' && submitTask.test(step.testId) && draft.title
        && !cards.has(draft.title) && isoCalendarDate(draft.date)) { submitted = draft; draft = {}; knownTotal = null; }
      else if (!((step.op === 'fill' && selector?.role === 'textbox' || step.op === 'select' && selector?.role === 'combobox')
        && otherTaskField.test(step.testId))) reset();
    }
    return null;
  };
}

function boardDueOrderTracker(requirements) {
  const texts = (requirements ?? []).filter(item => typeof item.text === 'string');
  const matching = pattern => new Set(texts.filter(item => pattern.test(item.text)).map(item => item.id));
  const sortIds = matching(/截止日期[^。；\n]{0,12}排序|sort[^.\n]{0,16}(?:due date|deadline)|(?:due date|deadline)[^.\n]{0,16}sort/iu);
  if (!sortIds.size) return () => null;
  const themeIds = matching(/主题[^。；\n]{0,12}切换|切换[^。；\n]{0,12}主题|toggle[^.\n]{0,16}theme/iu);
  const invalidIds = matching(/(?:标题为空|空标题|截止日期格式非法|invalid date|empty title)[^。；\n]{0,60}(?:阻止|拒绝|不允许|prevent|reject|block)/iu);
  const persistent = texts.some(item => /任务|task/iu.test(item.text) && /刷新|重新打开|reload/iu.test(item.text) && /保持|不丢失|persist/iu.test(item.text));
  const cards = new Map();
  let currentView, currentSession, draft = {}, editing = null, awaiting = null, direction, lastTotal;
  const reset = () => { cards.clear(); draft = {}; editing = null; awaiting = null; direction = null; lastTotal = null; return null; };
  const applies = (step, ids) => step.requirementIds.some(id => ids.has(id));
  return (step, view, selector) => {
    if (currentSession !== step.session || currentView !== view) reset();
    currentSession = step.session;
    currentView = view;
    if (!view) return null;
    if (isBrowserNavigation(step)) {
      if (!persistent || awaiting || editing || Object.keys(draft).length) return reset();
      direction = null;
      return null;
    }
    const status = boardStatus(view, step.testId);
    if (step.op === 'containsItem' && awaiting && status >= 0 && awaiting.itemTestId === step.itemTestId
      && browserLabel(step.value) === awaiting.title) {
      if (awaiting.kind === 'save') {
        if (awaiting.previousTitle) cards.delete(awaiting.previousTitle);
        cards.set(awaiting.title, { date: awaiting.date, dateStepId: awaiting.dateStepId, itemTestId: awaiting.itemTestId });
        awaiting = null;
      } else if (awaiting.kind === 'drag' && awaiting.target === step.testId) awaiting = null;
      return null;
    }
    if (step.op === 'text' && ['status', 'output'].includes(selector?.role) && /^stats[-_]total$/iu.test(step.testId)
      && /^(?:0|[1-9]\d{0,3})$/u.test(step.value)) {
      const count = Number(step.value);
      if (awaiting?.kind === 'invalid') {
        if (count !== lastTotal) return reset();
        awaiting = null;
      }
      lastTotal = count;
      return null;
    }
    if (step.op === 'itemOrder' && direction && !awaiting && status >= 0 && applies(step, sortIds)) {
      const rows = step.values.map(label => ({ label, card: cards.get(browserLabel(label)) }));
      if (rows.some(row => row.card?.itemTestId !== step.itemTestId)) return null;
      const wrongIndex = rows.findIndex((row, index) => index > 0 && (direction.value === 'asc'
        ? rows[index - 1].card.date > row.card.date : rows[index - 1].card.date < row.card.date));
      if (wrongIndex >= 0) {
        const [before, after] = rows.slice(wrongIndex - 1, wrongIndex + 1).map(({ label, card }) => `「${label}」${card.date}（${card.dateStepId}）`);
        return `${direction.id} 选择了截止日期${direction.value === 'asc' ? '升序' : '降序'}。${step.id} 把 ${before} 排在 ${after} 之前，与已保存日期的排序方向矛盾。请按实际日期核对列表顺序。`;
      }
      return null;
    }
    if (!browserWriteOps.has(step.op)) return null;
    if (awaiting) return reset();
    direction = null;
    if (step.op === 'select' && step.testId === 'sort-direction' && selector?.role === 'combobox' && ['asc', 'desc'].includes(step.value) && applies(step, sortIds)) {
      direction = step;
    } else if (step.op === 'click' && step.testId === 'theme-toggle' && selector?.role === 'button' && applies(step, themeIds)) {
      if (editing || Object.keys(draft).length) return reset();
    } else if (step.op === 'drag' && typeof step.sourceText === 'string' && boardStatus(view, step.targetTestId) >= 0
      && cards.get(browserLabel(step.sourceText))?.itemTestId === step.testId) {
      awaiting = { kind: 'drag', title: browserLabel(step.sourceText), target: step.targetTestId, itemTestId: step.testId };
    } else if (step.op === 'click' && step.testId === 'task-edit-button' && selector?.role === 'button' && typeof step.sourceText === 'string'
      && cards.get(browserLabel(step.sourceText))?.itemTestId === step.itemTestId) {
      editing = browserLabel(step.sourceText);
      draft = {};
    } else if (step.op === 'fill' && step.testId === 'task-title-input' && selector?.role === 'textbox') {
      draft.title = browserLabel(step.value);
    } else if (step.op === 'fill' && step.testId === 'task-due-input' && selector?.role === 'textbox') {
      draft.date = step.value;
      draft.dateStepId = step.id;
    } else if (step.op === 'click' && step.testId === 'task-save-button' && selector?.role === 'button') {
      const item = view.selectors.find(candidate => candidate.testId === 'task-card' && scopedClickItemRoles.has(candidate.role));
      if (item && draft.title && !cards.has(draft.title) && isoCalendarDate(draft.date)) {
        awaiting = { ...draft, kind: 'save', previousTitle: editing, itemTestId: item.testId };
      } else if (!editing && lastTotal === cards.size && applies(step, invalidIds)
        && (draft.title === '' || (draft.date !== undefined && !isoCalendarDate(draft.date)))) awaiting = { kind: 'invalid' };
      else return reset();
      editing = null;
      draft = {};
    } else if (!(step.op === 'fill' && step.testId === 'task-description-input' && selector?.role === 'textbox'
      || step.op === 'select' && step.testId === 'task-priority-select' && selector?.role === 'combobox')) return reset();
    return null;
  };
}

const namedBoard = view => view?.selectors.some(item => item.testId === 'board-root' && ['main', 'region'].includes(item.role))
  && view.selectors.some(item => item.testId === 'task-card' && scopedClickItemRoles.has(item.role))
  && ['column-todo', 'column-doing', 'column-done'].every(id => boardStatus(view, id) >= 0);
const numericObservation = step => /^(?:0|[1-9]\d{0,3})$/u.test(String(step.value)) ? Number(step.value) : null;

function boardKeywordSearchIssues(browser, views, requirements) {
  const contractViews = views.filter(view => namedBoard(view) && view.selectors.some(item => item.testId === 'search-input' && item.role === 'textbox'));
  const ids = (requirements ?? []).filter(item => typeof item.text === 'string' && /关键词搜索|keyword search|search by keyword/iu.test(item.text)
    && /匹配|match/iu.test(item.text) && contractViews.some(view => view.requirementIds?.includes(item.id))).map(item => item.id);
  if (!ids.length) return [];
  const states = new Map(), passed = new Set();
  for (const step of browser?.steps ?? []) {
    if (isBrowserNavigation(step)) {
      states.set(step.session, { view: approvedView(pathname(step.expectedPath ?? step.path), contractViews), labels: new Set(), total: 0, query: null });
      continue;
    }
    const state = states.get(step.session);
    if (!state?.view) continue;
    if (step.op === 'fill' && step.testId === 'search-input' && step.value.trim() && ids.some(id => step.requirementIds.includes(id))) {
      state.query = { ids: step.requirementIds, before: Math.max(state.total, state.labels.size), match: false, count: null };
      continue;
    }
    if (browserWriteOps.has(step.op)) {
      state.query = null;
      if (!(step.op === 'select' && step.testId === 'sort-direction')) { state.total = 0; state.labels.clear(); }
      continue;
    }
    const count = step.op === 'count' && step.testId === 'task-card' ? numericObservation(step) : null;
    const member = step.op === 'containsItem' && step.itemTestId === 'task-card' && boardStatus(state.view, step.testId) >= 0;
    if (!state.query) {
      if (count !== null) state.total = count;
      if (member) state.labels.add(browserLabel(step.value));
      if (step.op === 'itemOrder' && step.itemTestId === 'task-card' && boardStatus(state.view, step.testId) >= 0) {
        step.values.forEach(label => state.labels.add(browserLabel(label)));
      }
      continue;
    }
    if (!step.requirementIds.some(id => state.query.ids.includes(id) && ids.includes(id))) continue;
    if (member) state.query.match = true;
    if (count !== null) state.query.count = count;
    if (state.query.match && state.query.count > 0 && state.query.count < state.query.before) {
      state.query.ids.forEach(id => passed.add(id));
    }
  }
  return ids.filter(id => !passed.has(id)).map(id => ({ requirementIds: [id],
    stepId: browser.steps.findLast(step => step.requirementIds.includes(id))?.id ?? browser.steps[0].id,
    message: `${id} 需要实际关键词搜索。先用可见卡片或卡片总数确认多条记录，填写 search-input，再核对至少一张匹配卡片和减少后的 task-card 数量。只排序或使用优先级筛选不能证明关键词搜索。` }));
}

function boardDeleteConfirmationIssues(browser, views, engineeringContract, tasks) {
  const required = new Set((tasks ?? []).filter(taskRequiresDeleteConfirmation).map(task => task.id));
  if (!required.size) return [];
  const routes = approvedRouteOwners(tasks, engineeringContract), actions = browserScopedRoutes(browser, engineeringContract, routes, tasks);
  const approvedDeletes = [...approvedScopedActions(views.filter(namedBoard), routes).values()].flat()
    .filter(action => action.method === 'DELETE' && required.has(action.ownerTaskId));
  if (!approvedDeletes.length) return [];
  const states = new Map(), passed = new Set(), incomplete = new Map();
  for (const step of browser.steps) {
    if (isBrowserNavigation(step)) {
      states.set(step.session, { view: approvedView(pathname(step.expectedPath ?? step.path), views), count: null, opened: null });
      continue;
    }
    const state = states.get(step.session);
    if (!state?.view) continue;
    const deletion = actions.get(step.id), opened = state.opened;
    if (step.op === 'click') {
      const confirm = opened && opened.retained && !opened.confirmed && (step.testId === opened.step.testId
        && step.itemTestId === opened.step.itemTestId && step.sourceText === opened.step.sourceText
        || /^(?:confirm-delete|delete-confirm)(?:-button)?$/u.test(step.testId)
        && state.view.selectors.some(item => item.testId === step.testId && item.role === 'button'));
      if (confirm) opened.confirmed = true;
      else if (deletion && approvedDeletes.some(action => action.ownerTaskId === deletion.ownerTaskId && action.page === deletion.page)) {
        state.opened = { deletion, step, before: state.count, retained: false, confirmed: false };
        incomplete.set(deletion.ownerTaskId, step.id);
      } else state.opened = null;
      state.count = null;
      continue;
    }
    if (browserWriteOps.has(step.op)) { state.count = null; state.opened = null; continue; }
    if (opened && step.op === 'containsItem' && step.itemTestId === opened.step.itemTestId
      && browserLabel(step.value) === browserLabel(opened.step.sourceText) && boardStatus(state.view, step.testId) >= 0) {
      if (!opened.confirmed) opened.retained = true;
      else state.opened = null;
    }
    const count = step.op === 'count' && step.testId === 'task-card' || step.op === 'text' && step.testId === 'stats-total'
      && state.view.selectors.some(item => item.testId === step.testId && ['status', 'output'].includes(item.role)) ? numericObservation(step) : null;
    if (count !== null) {
      state.count = count;
      if (opened?.confirmed && (opened.before === null ? count === 0 : count === opened.before - 1)) passed.add(opened.deletion.ownerTaskId);
      else if (opened && !opened.confirmed) opened.before = count;
    }
  }
  return [...new Set(approvedDeletes.map(action => action.ownerTaskId))].filter(id => !passed.has(id)).map(taskId => {
    const action = approvedDeletes.find(item => item.ownerTaskId === taskId);
    return { stepId: incomplete.get(taskId) ?? browser.steps.findLast(step => step.requirementIds.some(id => action.requirementIds.includes(id)))?.id ?? browser.steps[0].id,
      requirementIds: action.requirementIds,
      message: `${taskId} 要求实际删除确认。先按卡片点击删除，核对该卡片仍在，再点击确认并用实际任务数量的变化核对移除。没有独立确认选择器时，用相同的卡片和删除控件完成第二次确认。` };
  });
}

/** List only fixed diagnostics about normalized steps and the approved engineering view. */
export function browserEngineeringIssues(browser, engineeringContract, requirements, tasks) {
  const views = declaredViews(engineeringContract), issues = [];
  if (!views.length || !browser?.steps?.length) return issues;
  // Delayed-load checks exercise a real REST collection in a separate context.
  // A page URL or repeated row cannot stand in for its API or numeric counter.
  for (const step of browser.steps.filter(item => item.op === 'createWithDelayedLoad')) {
    const view = views.find(item => item.path === step.path);
    const routes = engineeringContract.routes ?? [];
    const collection = ['GET', 'POST'].every(method => routes.some(route => route.method === method && route.path === step.loadPath));
    const counter = view?.selectors.find(item => item.testId === step.countTestId);
    if (!collection || !counter || ['listitem', 'row', 'article', 'list', 'table', 'grid'].includes(counter.role)) issues.push({
      stepId: step.id, requirementIds: step.requirementIds,
      message: 'createWithDelayedLoad 仅用于工程明确声明同路径 GET/POST 的 REST 集合以及独立数字总数控件。不能用页面地址或重复条目代替；不能发明计数选择器。纯前端列表请保留普通 fill/click 新增，再用 count、containsItem 和 itemOrder 核对实际条目、追加位置及顺序，不使用延迟加载检查。',
    });
  }
  if (issues.length) return issues.slice(0, 8);
  // A known duplicate fixture cannot be clicked by an otherwise unique label.
  const fixtureState = new Map();
  for (const step of browser.steps) {
    if (['goto', 'relaunchBrowser'].includes(step.op)) fixtureState.set(step.session, { page: (step.expectedPath ?? step.path).split('?')[0], names: new Map() });
    const state = fixtureState.get(step.session), view = views.find(view => view.path === state?.page);
    if (!state || !view || view.selectors.filter(selector => selector.role === 'textbox').length !== 1) continue;
    if (step.op === 'fill') state.pending = view.selectors.some(selector => selector.testId === step.testId && selector.role === 'textbox') ? step.value.trim() : null;
    if (step.op !== 'click') continue;
    if (step.itemTestId && step.sourceText) {
      const count = state.names.get(step.sourceText) ?? 0;
      if (count > 1 && !(Number.isSafeInteger(step.itemIndex) && step.expectedItemCount === count && step.itemIndex < count)) issues.push({ stepId: step.id, requirementIds: step.requirementIds,
        message: '同会话已新增多个同名条目。必须显式提供从0开始的itemIndex及精确expectedItemCount来定位该同名条目；使用真实count和删除后的剩余标题、数量验证只删除一条。实测同名数量不同会拒绝点击。不能让编码禁止重复物品来迎合清单。' });
      if (/(?:^|[-_])(?:delete|remove)(?:$|[-_])/iu.test(step.testId)) state.names.set(step.sourceText, Math.max(0, count - 1));
    } else if (state.pending && /(?:^|[-_])(?:add|create)(?:$|[-_])/iu.test(step.testId)) {
      state.names.set(state.pending, (state.names.get(state.pending) ?? 0) + 1);state.pending = null;
    }
  }
  if (issues.length) return issues.slice(0, 8);
  const sharesState = browserDataIsShared(engineeringContract);
  for (const group of browserScenarioGroups(browser)) {
    issues.push(...browserGroupEngineeringIssues(group.steps, views, sharesState, requirements, 8 - issues.length));
    if (issues.length >= 8) return issues.slice(0, 8);
  }
  issues.push(...boardKeywordSearchIssues(browser, views, requirements), ...boardDeleteConfirmationIssues(browser, views, engineeringContract, tasks));
  return issues.slice(0, 8);
}

function browserGroupEngineeringIssues(steps, views, sharesState, requirements, limit) {
  const issues = [], bySession = new Map(), sharedCounts = sharesState ? new Map() : null;
  const overdueIssueFor = boardOverdueTracker(requirements), dueOrderIssueFor = boardDueOrderTracker(requirements);
  for (const step of steps) {
    if (issues.length >= limit) break;
    if (!bySession.has(step.session)) bySession.set(step.session, { view: null, page: null, counts: new Map(), labels: new Set(),
      lastDrop: null, hasActions: false, boardMoves: new Map(), presentColumns: new Map() });
    const session = bySession.get(step.session);
    if (isBrowserNavigation(step)) {
      const previousView = session.view;
      session.page = step.expectedPath ?? step.path;
      session.view = approvedView(pathname(session.page), views);
      session.counts.clear();
      session.presentColumns.clear();
      if (session.view !== previousView) session.boardMoves.clear();
      else for (const move of session.boardMoves.values()) move.observedAt = null;
      overdueIssueFor(step, session.view);
      dueOrderIssueFor(step, session.view);
      if (!session.view) issues.push({ stepId: step.id, requirementIds: step.requirementIds, message: '导航没有到达确认的页面。' });
      continue;
    }
    const independent = step.op === 'createWithDelayedLoad';
    const view = independent ? approvedView(pathname(step.path), views) : session.view;
    const scopedClick = step.op === 'click' && step.itemTestId !== undefined;
    const targets = independent ? [step.inputTestId, step.submitTestId, step.listTestId, step.countTestId]
      : step.op === 'drag' ? [step.testId, step.targetTestId]
        : scopedClick || ['containsItem', 'itemOrder'].includes(step.op) ? [step.testId, step.itemTestId] : [step.testId];
    const selector = view?.selectors.find(item => item.testId === step.testId);
    const add = message => issues.push({ stepId: step.id, requirementIds: step.requirementIds, message });
    if (!view || targets.some(id => !view.selectors.some(item => item.testId === id))) {
      add(view ? `只可使用当前页面 ${view.path} 声明的选择器。请核对 ${targets.filter(id => !view.selectors.some(item => item.testId === id)).join('、')}。`
        : '步骤没有确认的当前页面，请先导航到该控件所属的确认页面。');
    } else if (scopedClick && (!scopedClickControlRoles.has(selector.role)
      || !scopedClickItemRoles.has(view.selectors.find(item => item.testId === step.itemTestId).role))) {
      add(`按卡片点击需要同页面已声明的 button/link 控件 ${step.testId} 和 listitem/row/article 条目 ${step.itemTestId}，并用 sourceText 指认唯一可见卡片。`);
    } else if (step.op === 'fill' && selector.role === 'combobox') {
      add(`原生下拉控件 ${selector.testId} 请使用 select，并提供选项的 value。`);
    } else if (step.op === 'select' && selector.role !== 'combobox') {
      add(`select 需要当前页面的 combobox，${selector.testId} 的角色不是 combobox。`);
    } else if (step.op === 'text' && ['textbox', 'spinbutton', 'combobox'].includes(selector.role)) {
      add(`text 不能读取表单控件 ${selector.testId} 的标签或当前输入值。核对输入值请用 value；核对标签文字须使用当前工程已声明的独立可读标签或包含区选择器，不能假设标签是输入框的 textContent。缺少该选择器时应修订工程计划，不能让编码 Agent 改写原生输入框来凑断言。`);
    } else if (step.op === 'text' && ['listitem', 'row', 'article'].includes(selector.role)
      && view.selectors.some(item => ['button', 'link'].includes(item.role))) {
      add('条目整行的 text 包含内部按钮文字，不能严格等于物品标题。请用 containsItem 在已声明列表内按精确标题核对条目，并保留实际 count 数量、itemOrder 顺序和逐条删除；不要让编码修改按钮文字来迎合错误断言。');
    } else if (step.op === 'text' && (selector.role === 'list' || selector.role === 'region')
      && (statusColumn.test(selector.testId) || session.lastDrop?.targetTestId === selector.testId)
      && (session.labels.has(step.value) || session.lastDrop?.targetTestId === selector.testId
        && !step.value.includes(session.lastDrop.sourceText))) {
      add(`整列 ${selector.testId} 的精确全文包含状态标题和其它卡片内容。需要验证指定卡片在该列时，请用 containsItem 与卡片标题。`);
    } else if (step.op === 'fitsViewport' && !browserLayoutRoles.has(selector.role)) {
      const alternatives = view.selectors.filter(item => browserLayoutRoles.has(item.role)).map(item => item.testId);
      add(alternatives.length ? `fitsViewport 需要当前页面 ${view.path} 的布局区域。${selector.testId} 不合适，可用 ${alternatives.join('、')}。`
        : `fitsViewport 需要当前页面 ${view.path} 声明布局区域。${selector.testId} 的角色是 ${selector.role}，当前计划缺少该页面的布局选择器。`);
    } else if (step.op === 'itemOrder' && (selector.role === 'main' || selector.role === 'region' && boardRoot.test(selector.testId))
      && new Set(view.selectors.map(item => boardStatus(view, item.testId)).filter(status => status >= 0)).size === 3) {
      add(`排序 ${step.id} 不能在包含三个固定状态列的整个 ${selector.testId} 上核对顺序。请按任务依赖保留换列操作，在同一已声明状态列选至少两个不同排序键的实际条目，在真实排序动作前后观察该列。`);
    } else if (step.op === 'drag' && !dragItemRoles.has(selector.role)) {
      add(`拖拽源 ${selector.testId} 是清单、容器或其它非卡片控件，请使用已声明的可拖拽条目。`);
    } else if (step.op === 'drag' && step.sourceText === undefined && repeatedDragRoles.has(selector.role) && session.counts.get(step.testId) !== 1) {
      add(`拖拽 ${selector.testId} 使用可能匹配多项的选择器。请在 sourceText 写入唯一卡片的精确可见文本，或先用 count 确认当前恰有一项。`);
    }
    const conflict = boardSequenceIssue({ step, session, selector, view, bySession });
    if (conflict) add(conflict);
    const overdue = overdueIssueFor(step, view, selector);
    if (overdue) add(overdue);
    const dueOrder = dueOrderIssueFor(step, view, selector);
    if (dueOrder) add(dueOrder);
    if (step.op === 'count') {
      session.counts.set(step.testId, step.value);
      if (sharedCounts && repeatedDragRoles.has(selector?.role)) {
        const key = JSON.stringify([session.page, step.testId]);
        const other = sharedCounts.get(key);
        if (step.value === 0 && !session.hasActions && other && other.session !== step.session) {
          add(`同一组、同一视口的浏览器会话共享应用数据。此前 ${other.id} 在同页面观察到 ${other.value} 个条目，当前会话尚未进行清理操作，不能直接断言为零。`);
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
  if (Array.isArray(raw.groups)) {
    if (raw.groups.length < 1 || raw.groups.length > BROWSER_SCENARIO_MAX_GROUPS)
      return { field: 'groups', message: `浏览器清单须包含一至 ${BROWSER_SCENARIO_MAX_GROUPS} 个独立场景。` };
    for (const [index, group] of raw.groups.entries()) {
      if (!Array.isArray(group?.sessions)) continue;
      const count = raw.steps.filter(step => group.sessions.includes(step?.session)).length;
      if (count > stepLimit) return { field: `groups[${index}]`, message: `浏览器场景 groups[${index}] 有 ${count} 步，超过 ${stepLimit} 步。请精简操作并保留必需断言。` };
    }
  } else if (raw.steps.length > stepLimit) {
    return { field: 'steps', message: `浏览器清单有 ${raw.steps.length} 步，超过 ${stepLimit} 步。请合并真实观测结果并保留所有必需断言。` };
  }
  const mistypedRequirements = raw.steps.findIndex(step => step && typeof step.requirementIds === 'string');
  if (mistypedRequirements !== -1) return { field: `steps[${mistypedRequirements}].requirementIds`,
    message: `浏览器步骤 steps[${mistypedRequirements}].requirementIds 必须是编号数组，单个需求也要用数组。` };
  const shortOrder = raw.steps.findIndex(step => step?.op === 'itemOrder' && Array.isArray(step.values) && step.values.length < 2);
  if (shortOrder !== -1) return { field: `steps[${shortOrder}].values`,
    message: `浏览器步骤 steps[${shortOrder}].values 至少需要两张实际可见卡片。删除和拖拽之后须保留同列两张截止日期不同的未删除卡片。不得以单卡或只改变数量冒充排序。` };
  const index = raw.steps.findIndex(step => step?.op === 'text' && typeof step.value === 'string' && step.value !== '' && !step.value.trim());
  if (index >= 0) return { field: `steps[${index}].value`, message: `浏览器步骤 steps[${index}].value 仅包含空白。text 允许精确空字符串验证空结果，其他期望须为实际可观察文本。核对集合为空可用 count:0，并仍须保留拖拽目标列前后状态断言。` };
  return null;
}

export function browserTaskTargets(task, engineeringContract) {
  const views = declaredViews(engineeringContract);
  if (task?.dependencyExecution !== true || !Array.isArray(task.tasks) || !views.length) return [];
  const tasks = task.tasks.filter(item => typeof item?.id === 'string' && Array.isArray(item.writePaths)
    && Array.isArray(item.dependsOn) && Array.isArray(item.requirementIds));
  const byTaskId = new Map(tasks.map(item => [item.id, item]));
  const known = new Set(tasks.flatMap(item => item.writePaths));
  const routes = approvedRouteOwners(tasks, engineeringContract);
  const actions = approvedScopedActions(views, routes), results = approvedResultSelectors(views, routes, tasks);
  return tasks.flatMap(item => {
    const { files, readyRequirements, taskIds } = taskAvailability(item, byTaskId);
    const unavailablePages = views.map(view => view.path).filter(path => {
      const possible = htmlPaths(path).filter(file => known.has(file));
      return possible.length && possible.every(file => !files.has(file));
    });
    const requirements = item.requirementIds.flatMap(id => {
      const pages = views.filter(view => view.requirementIds?.includes(id) && !unavailablePages.includes(view.path)).map(view => view.path);
      return pages.length ? [{ id, pages }] : [];
    });
    const unavailableScopedActions = [...actions.values()].flat().filter(action => !taskIds.has(action.ownerTaskId)
      && action.requirementIds.some(id => readyRequirements.has(id))).map(({ requirementIds: _requirementIds, ...action }) => action);
    const unavailableResultSelectors = [...results.values()].flat().filter(result =>
      !taskIds.has(result.ownerTaskId) && !unavailablePages.includes(result.page));
    return requirements.length ? [{
      taskId: item.id, requirements, readyRequirementIds: [...readyRequirements],
      ...(unavailablePages.length ? { unavailablePages } : {}),
      ...(unavailableScopedActions.length ? { unavailableScopedActions } : {}),
      ...(unavailableResultSelectors.length ? { unavailableResultSelectors } : {}),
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

function sharedBrowserSeeds(browser, engineeringContract) {
  const dependencies = new Map();
  if (!browser?.steps?.length || !browserDataIsShared(engineeringContract)) return dependencies;
  const views = declaredViews(engineeringContract);
  for (const group of browserScenarioGroups(browser)) collectBrowserSeeds(group.steps, views, dependencies);
  return dependencies;
}

function collectBrowserSeeds(steps, views, dependencies) {
  const sessions = new Map(), written = new Map();
  for (const step of steps) {
    if (isBrowserNavigation(step)) {
      sessions.set(step.session, { view: approvedView(pathname(step.expectedPath ?? step.path), views), title: null, submitted: null });
      continue;
    }
    const session = sessions.get(step.session), view = session?.view;
    if (!view) continue;
    const selector = view.selectors.find(item => item.testId === step.testId);
    if (step.op === 'click' && step.testId === 'task-save-button' && selector?.role === 'button') {
      session.submitted = session.title;
      session.title = null;
    } else if (browserWriteOps.has(step.op)) {
      session.submitted = null;
      if (step.op === 'fill' && step.testId === 'task-title-input' && selector?.role === 'textbox') session.title = browserLabel(step.value);
      else if (step.testId !== 'task-description-input' && step.testId !== 'task-due-input' && step.testId !== 'task-priority-select') session.title = null;
    }
    const itemTestId = step.op === 'drag' ? step.testId : step.itemTestId;
    const item = view.selectors.find(candidate => candidate.testId === itemTestId);
    if (!scopedClickItemRoles.has(item?.role)) continue;
    const labels = step.op === 'itemOrder' ? step.values : step.op === 'containsItem' ? [step.value]
      : ['drag', 'click'].includes(step.op) && typeof step.sourceText === 'string' ? [step.sourceText] : [];
    for (const value of labels) {
      const label = browserLabel(value), key = JSON.stringify([view.path, itemTestId, label]);
      if (step.op === 'containsItem' && session.submitted === label && boardStatus(view, step.testId) >= 0) {
        written.set(key, { stepId: step.id, session: step.session });
        session.submitted = null;
        continue;
      }
      const source = written.get(key);
      if (!source || source.session === step.session) continue;
      const prior = dependencies.get(step.id) ?? [];
      prior.push({ sourceStepId: source.stepId, sourceSession: source.session, consumerSession: step.session });
      dependencies.set(step.id, prior);
    }
  }
}

function missingSharedBrowserSeeds(checkIds, prefixes, dependencies) {
  const included = new Set(checkIds.flatMap(id => (prefixes.get(id) ?? []).map(step => step.id)));
  const missing = [];
  for (const checkId of checkIds) for (const step of prefixes.get(checkId) ?? []) {
    for (const source of dependencies.get(step.id) ?? []) {
      if (!included.has(source.sourceStepId)) missing.push({ checkId, stepId: step.id, requirementIds: step.requirementIds, ...source });
    }
  }
  return missing;
}

function approvedScopedActions(views, routeOwners) {
  return new Map(views.map(view => [view.path, view.selectors.flatMap(control => {
    const operation = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-(edit|delete)-(button|link)$/u.exec(control.testId);
    if (!operation || operation[3] !== control.role) return [];
    const [, entity, verb] = operation, methods = verb === 'delete' ? ['DELETE'] : ['PUT', 'PATCH'];
    const routes = routeOwners.filter(route => route.path === `/api/${entity}s/:parameter` && methods.includes(route.method));
    if (routes.length !== 1 || routes[0].taskIds.length !== 1 || routes[0].expectedStatus !== '2xx') return [];
    const [{ method, path, requirementIds, taskIds: [ownerTaskId] }] = routes;
    if (!requirementIds.some(id => view.requirementIds?.includes(id))) return [];
    return view.selectors.filter(item => scopedClickItemRoles.has(item.role)
      && ['card', 'row', 'item'].some(suffix => item.testId === `${entity}-${suffix}`))
      .map(item => ({ page: view.path, testId: control.testId, itemTestId: item.testId, method, path, ownerTaskId, requirementIds }));
  })]));
}

// The confirmed panel and read route must name the same feature. Assign its
// result selectors only when the controlled client module and a required
// page/route capability agree on one task.
function approvedResultSelectors(views, routes, tasks) {
  return new Map(views.map(view => {
    const groups = view.selectors.flatMap(panel => {
      const feature = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-panel$/u.exec(panel.testId)?.[1];
      if (!feature || panel.role !== 'region') return [];
      const reads = routes.filter(route => route.method === 'GET' && route.path === `/api/${feature}` && route.expectedStatus === '2xx');
      const modules = tasks.filter(task => task.writePaths.some(file => /^public\/[^\s]+\.[cm]?js$/u.test(file)
        && file.split('/').at(-1).replace(/\.[cm]?js$/u, '') === feature));
      if (reads.length !== 1 || modules.length !== 1) return [];
      const [route] = reads, [owner] = modules;
      if (route.taskIds.some(taskId => taskId !== owner.id) || !route.requirementIds.some(id =>
        view.requirementIds?.includes(id) && owner.requirementIds.includes(id)
        && !tasks.some(task => task.id !== owner.id && task.requirementIds.includes(id)))) return [];
      return [{ feature, panelTestId: panel.testId, ownerTaskId: owner.id }];
    });
    const results = view.selectors.flatMap(selector => {
      const matching = groups.filter(group => selector.testId === group.panelTestId
        || featureResultRoles.has(selector.role) && selector.testId.startsWith(`${group.feature}-`));
      return matching.length === 1 ? [{ page: view.path, testId: selector.testId, ownerTaskId: matching[0].ownerTaskId }] : [];
    });
    return [view.path, results];
  }));
}

function browserScopedRoutes(browser, engineeringContract, routeOwners, tasks) {
  const views = declaredViews(engineeringContract), approved = approvedScopedActions(views, routeOwners);
  const results = approvedResultSelectors(views, routeOwners, tasks);
  const sessions = new Map(), actions = new Map();
  for (const step of browser?.steps ?? []) {
    if (isBrowserNavigation(step)) sessions.set(step.session, approvedView(pathname(step.expectedPath ?? step.path), views));
    const page = sessions.get(step.session)?.path;
    if (browserResultOps.has(step.op) && step.testId) {
      const result = results.get(page)?.find(item => item.testId === step.testId);
      if (result) actions.set(step.id, { ownerTaskId: result.ownerTaskId, resultTestId: result.testId });
    }
    if (step.op === 'drag') {
      const owners = new Set(step.requirementIds.map(id => approvedDragOwner(tasks, id)?.id).filter(Boolean));
      if (owners.size === 1) actions.set(step.id, { ownerTaskId: [...owners][0] });
    }
    if (step.op !== 'click' || typeof step.sourceText !== 'string' || !step.itemTestId) continue;
    const candidates = approved.get(page) ?? [];
    const action = candidates.find(item => item.testId === step.testId && item.itemTestId === step.itemTestId
      && item.requirementIds.some(id => step.requirementIds.includes(id)));
    if (action) actions.set(step.id, action);
  }
  return actions;
}

export function missingApprovedBrowserDeletes(browser, task, engineeringContract) {
  if (!browser || task?.dependencyExecution !== true) return [];
  const views = declaredViews(engineeringContract);
  const routes = approvedRouteOwners(task.tasks, engineeringContract);
  const declared = [...approvedScopedActions(views, routes).values()].flat().filter(action => action.method === 'DELETE');
  // A task can name the confirmed button in prose without a standalone route declaration.
  for (const view of views) for (const control of view.selectors) {
    const match = /^([a-z][a-z0-9-]*)-delete-button$/u.exec(control.testId);
    if (control.role !== 'button' || !match) continue;
    const [, entity] = match;
    const path = `/api/${entity}s/:parameter`;
    const route = engineeringContract.routes?.find(item => item.method === 'DELETE' && item.path === path);
    const item = view.selectors.find(selector => scopedClickItemRoles.has(selector.role)
      && ['item', 'row', 'card'].some(name => selector.testId === `${entity}-${name}`));
    if (!route || !item) continue;
    const requirementIds = route.requirementIds.filter(id => view.requirementIds.includes(id));
    const owners = task.tasks.filter(candidate => candidate.requirementIds.some(id => requirementIds.includes(id))
      && candidate.outputs?.some(output => typeof output === 'string' && output.includes(control.testId)));
    if (owners.length === 1) declared.push({ page: view.path, testId: control.testId, itemTestId: item.testId,
      method: 'DELETE', path, ownerTaskId: owners[0].id, requirementIds });
  }
  const missing = new Map(declared.map(action => [JSON.stringify([action.page, action.testId, action.itemTestId]), action]));
  const pages = new Map();
  for (const step of browser.steps) {
    if (isBrowserNavigation(step)) pages.set(step.session, pathname(step.expectedPath ?? step.path));
    if (step.op !== 'click' || !step.sourceText || !step.itemTestId) continue;
    const key = JSON.stringify([pages.get(step.session), step.testId, step.itemTestId]);
    if (missing.get(key)?.requirementIds.some(id => step.requirementIds.includes(id))) missing.delete(key);
  }
  return [...missing.values()];
}

function unavailableBrowserStep(prefix, { readyRequirements, taskIds }, scopedRoutes) {
  for (const step of prefix) {
    const action = scopedRoutes.get(step.id), { id: stepId, requirementIds } = step;
    if (action && !taskIds.has(action.ownerTaskId)) {
      if (action.resultTestId) return { stepId, requirementIds, ownerTaskId: action.ownerTaskId, resultTestId: action.resultTestId };
      return { stepId, requirementIds, method: action.method, path: action.path, ownerTaskId: action.ownerTaskId };
    }
    if (!requirementIds.some(id => readyRequirements.has(id))) return { stepId, requirementIds };
  }
  return null;
}

/** Check the exact session prefixes that a frozen task scope would execute. */
export function browserTaskScopePrefixIssues({ browser, tasks, taskScopes, requirements, engineeringContract }) {
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const prefixes = browserStepPrefixes(browser), issues = [];
  const seeds = sharedBrowserSeeds(browser, engineeringContract);
  const scopedRoutes = browserScopedRoutes(browser, engineeringContract, approvedRouteOwners(taskSet.tasks, engineeringContract), taskSet.tasks);
  for (const scope of taskScopes ?? []) {
    const task = byTaskId.get(scope.taskId);
    if (!task) continue;
    const availability = taskAvailability(task, byTaskId);
    for (const checkId of scope.browserStepIds) {
      const step = unavailableBrowserStep(prefixes.get(checkId) ?? [], availability, scopedRoutes);
      if (step) issues.push({ taskId: task.id, checkId, ...step });
    }
    issues.push(...missingSharedBrowserSeeds(scope.browserStepIds, prefixes, seeds).map(issue => ({ taskId: task.id, ...issue })));
  }
  return issues;
}

export function browserScopeObligations(context) {
  const views = Array.isArray(context.engineeringContract?.views) ? context.engineeringContract.views : [];
  const sortRequirements = context.requirements.filter(requirement => /排序|\bsort(?:ing)?\b/iu.test(requirement.text.split('\n', 1)[0])
    && views.some(view => view.requirementIds?.includes(requirement.id))).map(requirement => requirement.id);
  const screenAdaptation = context.requirements.filter(requirement => requiresViewportProof(requirement)
    && views.some(view => view.requirementIds?.includes(requirement.id))).map(requirement => requirement.id);
  const viewportRequirements = [...new Set([...missingViewportProofs(null, context.requirements), ...screenAdaptation])];
  return { dragRequirements: context.dragRequirements ?? [], viewportRequirements, sortRequirements };
}

export function missingVerifiedItemOrders(browser, context) {
  return browserScopeObligations(context).sortRequirements.filter(id => !verifiedItemOrderResultId(browser, id));
}

export function browserOrderRepairEvidence(browser, context) {
  const { sortRequirements } = browserScopeObligations(context);
  return sortRequirements.map(id => {
    const results = browser.steps.filter(step => step.op === 'itemOrder' && step.requirementIds.includes(id));
    const complete = verifiedItemOrderResultId(browser, id);
    if (complete) {
      const after = results.find(check => check.id === complete);
      const before = results.slice(0, results.indexOf(after)).findLast(check =>
        check.session === after.session && check.testId === after.testId && check.itemTestId === after.itemTestId);
      return `${id} 已有可核对的两次排序结果 ${before.id}、${after.id}，同一容器 ${after.testId}。返工必须保留这组结果、中间的真实操作，以及两条记录的真实创建、日期和状态依赖。可按真实任务顺序移动整组。`;
    }
    if (!results.length) return `${id} 当前没有任何 itemOrder。为同一列保留两张日期不同的记录，先断言次序，实际切换排序，再核对同一组记录换序。`;
    if (results.length === 1) return `${id} 当前只有 ${results[0].id} 的一次 itemOrder。对同一会话和容器 ${results[0].testId} 补齐另一侧的次序，确保中间执行一次真实排序操作。`;
    return `${id} 的 ${results.slice(0, 3).map(step => step.id).join('、')} 未构成有效排序对照。核对同会话、同容器、同一组不同日期的条目和中间的实际排序操作。`;
  });
}

function browserCandidates(browser, engineeringContract, knownFiles, { viewportRequirements, sortRequirements = [], includeAdditionalObservations = false }) {
  const steps = browser?.steps ?? [], bySession = new Map(), candidates = [], prefixes = browserStepPrefixes(browser);
  const layout = new Set(viewportRequirements ?? steps.filter(step => step.op === 'fitsViewport').flatMap(step => step.requirementIds));
  const sort = new Map(sortRequirements.map(id => [id, verifiedItemOrderResultId(browser, id)]));
  for (const step of steps) {
    if (!bySession.has(step.session)) bySession.set(step.session, { page: null, prefix: new Set() });
    const session = bySession.get(step.session);
    if (isBrowserNavigation(step)) {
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
    const requirementIds = step.requirementIds.filter(id => (!view || view.requirementIds.includes(id)) && (includeAdditionalObservations
      || (!sort.has(id) || sort.get(id) === step.id) && (step.op !== 'fitsViewport' || viewportRequirements === undefined || layout.has(id))
        && (!layout.has(id) || step.op === 'fitsViewport')));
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
  const routes = (Array.isArray(engineeringContract?.routes) ? engineeringContract.routes : [])
    .filter(route => typeof route?.method === 'string' && typeof route.path === 'string');
  const bySignature = new Map(routes.map(route => [`${route.method} ${route.path}`, {
    method: route.method, path: route.path, requirementIds: route.requirementIds ?? [], taskIds: [], expectedStatus: declaredFailureStatus(route.response) ?? '2xx',
  }]));
  for (const task of tasks) {
    const sourceFiles = new Set(task.writePaths.filter(path => /^src\/.+\.[cm]?js$/u.test(path)));
    for (const output of task.outputs ?? []) {
      if (typeof output !== 'string') continue;
      // Only standalone route outputs in tasks that write executable source.
      // Query enhancements, test instructions and other prose do not claim routes.
      const declaration = /^`?(src\/[A-Za-z0-9_./-]+)`?\s*[:：]?\s*(?:提供|实现|新增|增加|provides?|implements?|introduces?|adds?)\s*/iu.exec(output);
      if (declaration ? !sourceFiles.has(declaration[1]) : !sourceFiles.size) continue;
      const routesOutput = output.slice(declaration?.[0].length ?? 0).trim().replace(/[。.]$/u, '')
        .replace(/(?:统计)?接口$/u, '').trimEnd();
      const parts = routesOutput.split(/\s*(?:[、,，&与和及]|\band\b)\s*/u);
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

export function httpTaskOwnedRouteTargets(task, engineeringContract) {
  if (task?.dependencyExecution !== true || !Array.isArray(task.tasks)) return [];
  const tasks = task.tasks.filter(item => typeof item?.id === 'string' && Array.isArray(item.writePaths) && Array.isArray(item.outputs));
  return approvedRouteOwners(tasks, engineeringContract).flatMap(({ method, path, expectedStatus, requirementIds, taskIds }) =>
    taskIds.map(taskId => ({ taskId, method, path, expectedStatus, requirementIds })));
}

export function httpFocusPriorityRequirementIds(task, engineeringContract) {
  if (task?.dependencyExecution !== true || !Array.isArray(task.tasks)) return [];
  const foundation = task.tasks.find(item => Array.isArray(item?.dependsOn) && item.dependsOn.length === 0);
  return [...new Set([...(Array.isArray(foundation?.requirementIds) ? foundation.requirementIds : []),
    ...httpTaskOwnedRouteTargets(task, engineeringContract).flatMap(route => route.requirementIds.slice(0, 1))])];
}

function declaredFailureStatus(response) {
  if (typeof response !== 'string') return null;
  const match = /^(?:(?:始终|仅|只)(?:返回|响应)|(?:always|only) (?:returns?|responds? with))\s*(?:HTTP\s*)?([45]\d\d)[。.。]?$/iu.exec(response.trim());
  return match ? Number(match[1]) : null;
}

function httpRequests(step) {
  return step.type === 'request' ? [step.request] : step.type === 'concurrent' ? step.requests : [];
}

function requestRoute(request, routeOwners) {
  return approvedView(pathname(request.path), routeOwners.filter(route => route.method === request.method));
}

function guaranteesStatus(request, step, expectedStatus) {
  const constraints = request.assertions.flatMap(assertion => assertion.op === 'status' ? [[assertion.value]]
    : assertion.op === 'statusIn' ? [assertion.value] : []);
  if (step.type === 'concurrent') constraints.push(step.expectedStatuses);
  if (!constraints.length) return false;
  const possible = constraints.reduce((left, right) => left.filter(status => right.includes(status)));
  return possible.length > 0 && possible.every(status => expectedStatus === '2xx' ? status >= 200 && status < 300 : status === expectedStatus);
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
    const paths = httpRequests(current).map(request => ({ route: requestRoute(request, routeOwners),
      files: htmlPaths(pathname(request.path)).filter(file => knownFiles.has(file)) }));
    return { stepId: current.id, requirementIds: current.requirementIds, paths };
  });
}

function httpCandidates(steps, engineeringContract, knownFiles, routeOwners) {
  const byId = new Map(steps.map(step => [step.id, step]));
  return steps.filter(hasHttpResult).flatMap(step => {
    const requirementIds = step.requirementIds.filter(id => !engineeringContract
      || !missingStagedHttpRequirements({ steps: [step] }, [id], engineeringContract).length);
    if (!requirementIds.length) return [];
    const routes = httpRequests(step).map(request => {
      const route = requestRoute(request, routeOwners);
      return route && route.requirementIds.some(id => requirementIds.includes(id)) && guaranteesStatus(request, step, route.expectedStatus) ? route : null;
    }).filter(Boolean);
    return [{ id: step.id, requirementIds, routes, closure: httpClosure(step, steps, byId, routeOwners, knownFiles) }];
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
const ownedRoutes = (task, routes) => routes.filter(route => route.taskIds.includes(task.id));

function ownedRouteGap(task, route, candidates, availability) {
  const { method, path, expectedStatus } = route;
  const relevant = candidates.filter(candidate => candidate.routes.includes(route));
  const blocker = relevant.find(candidate => unavailableHttpDependency(candidate.closure, availability));
  return { kind: 'owned_route_status_missing', taskId: task.id,
    requirementId: route.requirementIds.find(id => task.requirementIds.includes(id)) ?? task.requirementIds[0], method, path, expectedStatus,
    ...(blocker ? { dependency: { checkId: blocker.id, ...unavailableHttpDependency(blocker.closure, availability) } } : {}) };
}

export function missingHttpTaskChecks({ steps, tasks, requirements, engineeringContract, artifactIds = [] }) {
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const knownFiles = new Set(taskSet.tasks.flatMap(task => task.writePaths));
  const owners = approvedRouteOwners(taskSet.tasks, engineeringContract), candidates = httpCandidates(steps, engineeringContract, knownFiles, owners);
  const artifacts = new Set(artifactIds);
  return taskSet.tasks.flatMap(task => {
    const availability = taskAvailability(task, byTaskId);
    const eligible = candidates.filter(candidate => !unavailableHttpDependency(candidate.closure, availability));
    const gaps = task.requirementIds.filter(id => !artifacts.has(id)).flatMap(requirementId => {
      const relevant = candidates.filter(candidate => candidate.requirementIds.includes(requirementId));
      if (proofFor(eligible, requirementId)) return [];
      const blocked = relevant[0];
      return [{ taskId: task.id, requirementId, ...(blocked ? { checkId: blocked.id, ...unavailableHttpDependency(blocked.closure, availability) } : {}) }];
    });
    return [...gaps, ...ownedRoutes(task, owners).filter(route => !eligible.some(candidate => candidate.routes.includes(route)))
      .map(route => ownedRouteGap(task, route, candidates, availability))];
  });
}

/** Check the exact transitive dependencies that a frozen HTTP task scope would execute. */
export function httpTaskScopeClosureIssues({ steps, tasks, taskScopes, requirements, engineeringContract }) {
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task])), byStepId = new Map(steps.map(step => [step.id, step]));
  const knownFiles = new Set(taskSet.tasks.flatMap(task => task.writePaths)), owners = approvedRouteOwners(taskSet.tasks, engineeringContract);
  const candidates = httpCandidates(steps, engineeringContract, knownFiles, owners);
  const issues = [];
  for (const scope of taskScopes ?? []) {
    const task = byTaskId.get(scope.taskId);
    if (!task) continue;
    const availability = taskAvailability(task, byTaskId);
    const selected = candidates.filter(candidate => scope.httpStepIds.includes(candidate.id));
    for (const checkId of scope.httpStepIds) {
      const step = byStepId.get(checkId);
      if (!step || step.type === 'artifact') continue;
      const blocked = unavailableHttpDependency(httpClosure(step, steps, byStepId, owners, knownFiles), availability);
      if (blocked) issues.push({ taskId: task.id, checkId, ...blocked });
    }
    for (const route of ownedRoutes(task, owners)) {
      if (!selected.some(candidate => candidate.routes.includes(route) && !unavailableHttpDependency(candidate.closure, availability))) {
        issues.push(ownedRouteGap(task, route, candidates, availability));
      }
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
  const routeOwners = approvedRouteOwners(taskSet.tasks, engineeringContract);
  const scopedRoutes = browserScopedRoutes(browser, engineeringContract, routeOwners, taskSet.tasks);
  const prefixes = browserStepPrefixes(browser), seeds = sharedBrowserSeeds(browser, engineeringContract);
  const http = httpCandidates(steps, engineeringContract, knownFiles, routeOwners);
  const definedViewportRequirements = (browser?.steps ?? []).filter(step => step.op === 'fitsViewport'
    && step.requirementIds.length === 1).flatMap(step => step.requirementIds);
  const requiredViewport = [...new Set([...(viewportRequirements ?? []), ...definedViewportRequirements])];
  const web = browserCandidates(browser, engineeringContract, knownFiles, {
    viewportRequirements: requiredViewport.length || viewportRequirements !== undefined ? requiredViewport : undefined, sortRequirements,
  });
  const applicationWriters = taskSet.tasks.filter(hasApplicationWrites);
  const applicationCompletion = applicationWriters.find(task => {
    const dependencies = taskAvailability(task, byTaskId).taskIds;
    const canEditView = task.writePaths.some(file => /^public\/.+\.(?:html|js|mjs)$/u.test(file));
    return (applicationWriters.length === 1 || canEditView) && applicationWriters.every(writer => dependencies.has(writer.id))
      && taskSet.tasks.some(integration => isRepositoryOnlyTask(integration)
        && taskAvailability(integration, byTaskId).taskIds.has(task.id));
  });
  const inferredDrag = browserDragRequirementIds(browser);
  const drag = new Map((dragRequirements ?? inferredDrag).map(id => [id, verifiedDragResultId(browser, id)]));
  const additionalDrag = inferredDrag.filter(id => !drag.has(id))
    .map(id => [id, verifiedDragResultId(browser, id)]).filter(([, checkId]) => checkId);
  const artifacts = new Map();
  for (const step of steps.filter(item => item.type === 'artifact')) {
    for (const requirementId of step.requirementIds) {
      if (!artifacts.has(requirementId)) artifacts.set(requirementId, []);
      artifacts.get(requirementId).push(step.id);
    }
  }
  const missing = [], blockedPrefixes = [], blockedHttpClosures = [];
  const browserContexts = new Map();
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
  function includeBrowserSeeds(task, browserStepIds, eligible) {
    for (;;) {
      const needed = missingSharedBrowserSeeds(browserStepIds, prefixes, seeds);
      const extra = [...new Set(needed.map(issue => issue.sourceStepId).filter(id => eligible.some(candidate => candidate.id === id)))];
      if (extra.length) { browserStepIds.push(...extra); continue; }
      for (const issue of needed) {
        const requirementId = web.find(candidate => candidate.id === issue.checkId)?.requirementIds.find(id => task.requirementIds.includes(id))
          ?? task.requirementIds[0];
        if (missing.some(gap => gap.taskId === task.id && gap.requirementId === requirementId && gap.modality === 'browser')) continue;
        missing.push({ taskId: task.id, requirementId, modality: 'browser' });
        blockedPrefixes.push({ taskId: task.id, requirementId, ...issue });
      }
      break;
    }
  }
  const scopes = taskSet.tasks.map(task => {
    const availability = taskAvailability(task, byTaskId), { files } = availability;
    const eligibleHttp = http.filter(candidate => !unavailableHttpDependency(candidate.closure, availability));
    const onAvailablePages = web.filter(candidate => accessible(candidate, files));
    const eligible = onAvailablePages.filter(candidate => !unavailableBrowserStep(candidate.prefix, availability, scopedRoutes));
    browserContexts.set(task.id, { availability, eligible });
    const httpStepIds = select(task, id => {
      const found = proofFor(eligibleHttp, id);
      if (found) return found;
      const blocked = http.find(candidate => candidate.requirementIds.includes(id));
      if (blocked) blockedHttpClosures.push({ taskId: task.id, requirementId: id, checkId: blocked.id,
        ...unavailableHttpDependency(blocked.closure, availability) });
      return undefined;
    }, 'http');
    for (const route of ownedRoutes(task, routeOwners)) {
      const check = eligibleHttp.find(candidate => candidate.routes.includes(route));
      if (check) {
        if (!httpStepIds.includes(check.id)) httpStepIds.push(check.id);
      } else {
        const gap = ownedRouteGap(task, route, http, availability);
        blockedHttpClosures.push(gap);
        missing.push({ taskId: task.id, requirementId: gap.requirementId, modality: 'http' });
      }
    }
    const browserStepIds = select(task, id => {
      const needsDrag = drag.has(id) && taskNeedsDragResult(task, taskSet.tasks, id);
      const matches = candidate => candidate.requirementIds.includes(id) && (!needsDrag || candidate.id === drag.get(id));
      const found = eligible.find(matches)?.id;
      if (found) return found;
      const blocked = onAvailablePages.find(matches);
      const step = blocked && unavailableBrowserStep(blocked.prefix, availability, scopedRoutes);
      if (step) blockedPrefixes.push({ taskId: task.id, requirementId: id, checkId: blocked.id, ...step });
      return undefined;
    }, 'browser');
    // Multi-purpose scenarios can also verify an actual drag while observing a
    // downstream result. Keep that proof alongside its direct business check.
    for (const [id, checkId] of additionalDrag) {
      if (!task.requirementIds.includes(id) || !taskNeedsDragResult(task, taskSet.tasks, id)) continue;
      if (browserStepIds.includes(checkId)) continue;
      if (eligible.some(candidate => candidate.id === checkId)) browserStepIds.push(checkId);
      else {
        missing.push({ taskId: task.id, requirementId: id, modality: 'browser' });
        const step = unavailableBrowserStep(prefixes.get(checkId) ?? [], availability, scopedRoutes);
        if (step) blockedPrefixes.push({ taskId: task.id, requirementId: id, checkId, ...step });
      }
    }
    const repositoryProofs = task.requirementIds.flatMap(id => artifacts.get(id) ?? []);
    if (repositoryProofs.length) {
      // Artifact-only integration still runs the joint application smoke and the full final manifest.
      if (!httpStepIds.length && eligibleHttp.length) httpStepIds.push(eligibleHttp[0].id);
      if (!browserStepIds.length && eligible.length) browserStepIds.push(eligible[0].id);
      httpStepIds.push(...repositoryProofs);
    }
    let seedCandidates = eligible;
    if (task === applicationCompletion && engineeringContract) {
      // The downstream documentation/test task cannot repair any runtime behavior.
      // Verify the full available behavior at the last task still able to fix it.
      const owned = candidate => candidate.requirementIds.some(id => task.requirementIds.includes(id));
      const observations = browserCandidates(browser, engineeringContract, knownFiles, { includeAdditionalObservations: true });
      seedCandidates = observations.filter(candidate => accessible(candidate, files)
        && !unavailableBrowserStep(candidate.prefix, availability, scopedRoutes));
      if (applicationWriters.length === 1) {
        for (const candidate of eligibleHttp.filter(owned)) if (!httpStepIds.includes(candidate.id)) httpStepIds.push(candidate.id);
      }
      for (const candidate of seedCandidates.filter(owned)) if (!browserStepIds.includes(candidate.id)) browserStepIds.push(candidate.id);
    }
    includeBrowserSeeds(task, browserStepIds, seedCandidates);
    return { taskId: task.id, httpStepIds, browserStepIds };
  });
  if (!missing.length && engineeringContract) {
    const taskByRequirement = new Map(), browserScopeByTask = new Map(scopes.map(scope => [scope.taskId, scope.browserStepIds]));
    const webById = new Map(web.map(candidate => [candidate.id, candidate]));
    for (const task of taskSet.tasks) for (const id of task.requirementIds) {
      taskByRequirement.set(id, taskByRequirement.has(id) ? null : task.id);
    }
    const promoted = new Set(), considered = new Set();
    for (const consumer of scopes) for (const checkId of consumer.browserStepIds) {
      for (const step of (prefixes.get(checkId) ?? []).slice(0, -1)) {
        const candidate = webById.get(step.id);
        if (!candidate || considered.has(step.id)) continue;
        const selector = scopedRoutes.get(step.id);
        const ownership = taskByRequirement.get(step.requirementIds[0]);
        const owner = selector?.resultTestId ? selector.ownerTaskId
          : ownership && step.requirementIds.every(id => taskByRequirement.get(id) === ownership) ? ownership : null;
        if (!owner || owner === consumer.taskId || !browserContexts.get(consumer.taskId).availability.taskIds.has(owner)) continue;
        const requirementId = candidate.requirementIds.find(id => byTaskId.get(owner).requirementIds.includes(id));
        if (!requirementId) continue;
        considered.add(step.id);
        const browserStepIds = browserScopeByTask.get(owner);
        if (browserStepIds.includes(step.id)) continue;
        const { availability, eligible } = browserContexts.get(owner);
        if (eligible.includes(candidate)) {
          // A dependent task repeats this assertion before reaching its own
          // result. Make the producing task prove it before releasing the code.
          browserStepIds.push(step.id);
          promoted.add(owner);
          continue;
        }
        const blocked = unavailableBrowserStep(candidate.prefix, availability, scopedRoutes);
        if (blocked) {
          missing.push({ taskId: owner, requirementId, modality: 'browser' });
          blockedPrefixes.push({ taskId: owner, requirementId, checkId: step.id, ...blocked });
        }
      }
    }
    for (const owner of promoted) includeBrowserSeeds(byTaskId.get(owner), browserScopeByTask.get(owner), browserContexts.get(owner).eligible);
  }
  if (missing.length) return { taskScopes: null, missing, ...(blockedPrefixes.length ? { blockedPrefixes } : {}),
    ...(blockedHttpClosures.length ? { blockedHttpClosures } : {}) };
  const { taskScopes } = normalizeVerificationTaskScopes({ taskScopes: scopes, tasks: taskSet.tasks, steps, browser, requirements });
  return { taskScopes, missing };
}

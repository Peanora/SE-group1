import { normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { repairBrowserScenarioShape } from './browser-scenario-repair.mjs';
import { missingObservableBrowserRequirements } from './verification-browser-coverage.mjs';
import { createVerificationModel, verificationModelPolicy } from './verification-model.mjs';
import { verifiedDragResultId } from './verification-obligations.mjs';
import { browserScopeObligations } from './verification-task-scope-inference.mjs';

export function describeUnverifiedInferredDrag(browser, approvedDragRequirements = []) {
  const approved = new Set(approvedDragRequirements);
  const steps = browser.steps.filter(step => step.op === 'drag' && step.expect !== 'stay' && step.requirementIds.length === 1
    && !approved.has(step.requirementIds[0]) && !verifiedDragResultId(browser, step.requirementIds[0])).slice(0, 3);
  if (!steps.length) return null;
  const labels = steps.map(step => `${step.id}（${step.requirementIds[0]}）`).join('、');
  return `步骤 ${labels} 被解释为换列，但缺少可验证的换列结果。请对照已批准的需求。仅当该需求明确要求同列拖放保留卡片时，使用 expect:"stay" 和精确 sourceText，保留真实拖拽并核对同一卡片仍在原列及适用的数量断言。若需求要求移动，保留默认拖拽并核对目标列中出现同一卡片。保留其他步骤、已批准的换列要求和依赖。`;
}

function proposalAdvice(proposal, request) {
  if (!proposal) return null;
  try {
    const browser = normalizeBrowserScenario(repairBrowserScenarioShape(proposal) ?? proposal, request.requirements.map(({ id }) => id));
    return describeUnverifiedInferredDrag(browser, request.dragRequirements);
  } catch { return null; }
}

function zeroOrderCapacityAdvice(proposal, request) {
  if (request.browserRepairBaseline || !Array.isArray(proposal?.steps) || proposal.steps.length !== verificationModelPolicy.browserStepLimit
    || proposal.steps.some(step => step?.op === 'itemOrder')) return null;
  let browser;
  try { browser = normalizeBrowserScenario(proposal, request.requirements.map(({ id }) => id)); }
  catch { return null; }
  const tasks = request.task.tasks ?? [], { routes, views } = request.engineeringContract;
  if (!Array.isArray(tasks) || !Array.isArray(routes) || !Array.isArray(views)) return null;
  const latestPage = new Map();
  const pages = browser.steps.map(step => {
    if (step.op === 'goto') latestPage.set(step.session, step.expectedPath ?? step.path);
    return latestPage.get(step.session);
  });
  for (const id of browserScopeObligations(request).sortRequirements) {
    const owners = tasks.filter(task => task.requirementIds.includes(id));
    if (owners.length !== 1) continue;
    const earlier = new Set(), pending = [...owners[0].dependsOn];
    while (pending.length) {
      const dependency = pending.pop();
      const task = tasks.find(item => item.id === dependency);
      if (!task || earlier.has(task)) continue;
      earlier.add(task);
      pending.push(...task.dependsOn);
    }
    const values = new Set(routes.filter(route => route.method === 'GET' && route.requirementIds.includes(id))
      .flatMap(route => typeof route.request === 'string'
        ? [...route.request.matchAll(/(?:^|[^A-Za-z0-9_/-])((?:due(?:[-_]?date)?|deadline)[-_](?:asc|desc))(?=$|[^A-Za-z0-9_/-])/gu)].map(match => match[1]) : []));
    const asc = [...values].filter(value => value.endsWith('asc'));
    const desc = [...values].filter(value => value.endsWith('desc'));
    if (asc.length !== 1 || desc.length !== 1 || asc[0].slice(0, -3) !== desc[0].slice(0, -4)) continue;
    for (const view of views.filter(item => item.requirementIds.includes(id))) {
      const sorts = view.selectors.filter(item => item.role === 'combobox' && /(?:^|[-_])sort(?:$|[-_])/iu.test(item.testId));
      if (sorts.length !== 1) continue;
      const { testId: sort } = sorts[0];
      for (const [index, move] of browser.steps.entries()) {
        const ownsMove = [...earlier].some(task => move.requirementIds.some(req => task.requirementIds.includes(req)));
        if (move.op !== 'drag' || move.expect === 'stay' || !move.sourceText || pages[index] !== view.path || !ownsMove
          || !view.selectors.some(item => item.testId === move.targetTestId && ['list', 'region', 'grid'].includes(item.role))) continue;
        const onPage = (step, index) => pages[index] === view.path && step.session === move.session;
        const prefix = browser.steps.slice(0, index).filter(onPage);
        const retained = (step, offset) => step.op === 'containsItem' && !prefix.slice(offset + 1).some(action =>
          action.sourceText === step.value && (action.op === 'drag' && action.expect !== 'stay'
            || action.op === 'click' && action.itemTestId === step.itemTestId && /(?:^|[-_])(?:edit|delete|remove)(?:$|[-_])/iu.test(action.testId)));
        const origin = prefix.findLast((step, offset) => retained(step, offset) && step.value === move.sourceText && step.testId !== move.targetTestId
          && view.selectors.some(item => item.testId === step.testId && ['list', 'region', 'grid'].includes(item.role))
          && view.selectors.some(item => item.testId === step.itemTestId && ['listitem', 'row', 'article'].includes(item.role)));
        if (!origin) continue;
        const sibling = prefix.findLast((step, offset) => retained(step, offset) && step.testId === origin.testId
          && step.itemTestId === origin.itemTestId && step.value !== origin.value);
        const readback = browser.steps.findLast((step, offset) => offset > index && onPage(step, offset) && step.op === 'containsItem'
          && step.testId === move.targetTestId && step.itemTestId === origin.itemTestId && step.value === move.sourceText);
        if (!sibling || !readback) continue;
        return `${id} 尚无可执行的次序证据。旧稿 ${origin.id} 与 ${sibling.id} 在 ${view.path} 的 ${origin.testId} 核对同类条目，随后前置任务步骤 ${move.id} 安排移走其中一条，不能把移动前的条目当作排序数据。先保留 ${readback.id} 和所有前置移动、刷新及相关结果，排序阶段再确保该列仍有至少两条不同截止日期的可见 ${origin.itemTestId}。复用前置真实记录，必要时在准备阶段保留另一条，或在完成原持久化核对后按已批准的状态转换恢复该列条目。\n`
          + `预留完整的四步结果链，放在前置验收之后，同页同会话使用实际 ${sort}：select ${asc[0]} → itemOrder(${origin.testId}, ${origin.itemTestId}) 按日期升序 → select ${desc[0]} → itemOrder 在同一容器按日期降序。两次列出同一批全部可见标题，核对真实换序；复位干扰的筛选条件或确保筛选后同列仍有两条。不得提前使用查询控件。合并确已被结果覆盖的单纯可见性检查与重复准备，保留其它实际业务断言、异常及持久化结果，整份清单仍不超过 ${verificationModelPolicy.browserStepLimit} 步。`;
      }
    }
  }
  return null;
}

function browserCapacityAdvice(proposal, request) {
  const count = proposal?.steps?.length, limit = verificationModelPolicy.browserStepLimit;
  if (!Array.isArray(proposal?.steps) || count < limit) return null;
  const missing = missingObservableBrowserRequirements({ browser: proposal }, request.engineeringContract.views);
  const uncovered = missing.length ? `上一稿还缺这些编号的可观察结果断言：${missing.join('、')}。` : '';
  const steps = proposal.steps;
  const stepId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
  let sortSetup = '';
  let unchangedOrder = '';
  for (const [index, order] of steps.entries()) {
    if (order?.op !== 'itemOrder' || !stepId.test(order.id ?? '') || !Array.isArray(order.values) || !Array.isArray(order.requirementIds)) continue;
    const later = steps.slice(index + 1).find(step => step?.op === 'itemOrder' && step.session === order.session
      && step.testId === order.testId && step.itemTestId === order.itemTestId);
    if (stepId.test(later?.id ?? '') && Array.isArray(later.values) && later.values.length === order.values.length
      && later.values.every((value, index) => value === order.values[index])) {
      unchangedOrder = `顺序断言 ${order.id} 和 ${later.id} 完全相同。让同一列两条测试记录以明确的逆序预置，例如按先晚日期后早日期的录入顺序展示。真实操作后核对同一组标题按日期升序。先做前置任务拖拽与统计，然后排序还留在同一列的记录。`;
    }
    const titles = steps.slice(0, index).filter(step => step?.op === 'fill' && step.session === order.session
      && stepId.test(step.id ?? '') && typeof step.value === 'string' && order.values.includes(step.value) && Array.isArray(step.requirementIds));
    const dedicated = titles.filter(step => step.requirementIds.some(id => order.requirementIds.includes(id)));
    const reused = titles.filter(step => !step.requirementIds.some(id => order.requirementIds.includes(id)));
    if (dedicated.length < 2 || !reused.length) continue;
    const omitted = [...new Set(dedicated.map(step => step.id))].slice(0, 3).join('、');
    sortSetup = `顺序断言 ${order.id} 已使用之前创建的条目，又有 ${omitted} 等多组排序专用准备。保留已有条目，排序只再准备一条不同日期的记录。移除多建条目的整组录入与保存，相应重算计数及排序前后同一组标题。`;
    break;
  }
  return `上一稿有 ${count} 步。本次先列各任务不可缺的实际结果，再编排不超过 ${limit} 步的完整流程。不能因修补一个阶段而删掉已经成立的独立证据。${uncovered}`
    + `${sortSetup}${unchangedOrder}在同一会话复用已创建和编辑的真实业务数据。保留同一列表排序前后的两次 itemOrder 和中间真实操作。合并已由可操作结果证明的单纯可见性检查。把搜索和优先级筛选放在同一数据场景，先分别观察，再联合观察和复位，复位后只做一次必要结果检查。合用同一次刷新核对多个真实状态。保留独立异常及必要前置。后续任务专属检查放在上游结果之后或独立会话。边界中的无效录入应通过表单提示和卡片数核对，不能让早期任务依赖后续才交付的统计取值。逐项核对已批准需求的实际结果。`;
}

export function suggestBrowserSortFixturePatch(baseline, today) {
  const steps = baseline.steps;
  for (const [index, before] of steps.entries()) {
    if (before.op !== 'itemOrder' || before.values.length !== 2) continue;
    const after = steps.slice(index + 1).find(step => step.op === 'itemOrder' && step.session === before.session
      && step.testId === before.testId && step.itemTestId === before.itemTestId);
    if (!after || after.values.length !== 2 || !after.values.every(value => before.values.includes(value))) continue;
    const fixtureFor = title => {
      const setupIndex = steps.slice(0, index).findLastIndex(step => step.session === before.session && step.op === 'fill' && step.value === title);
      if (setupIndex < 0) return null;
      const following = steps.slice(setupIndex + 1, index).filter(step => step.session === before.session);
      const save = following.findIndex(step => step.op === 'click');
      if (save < 0) return null;
      const date = following.slice(0, save).find(step => step.op === 'fill' && /date|due|日期/iu.test(step.testId)
        && /^\d{4}-\d{2}-\d{2}$/u.test(step.value));
      return date ? { setupIndex, date, title } : null;
    };
    const cards = before.values.map(fixtureFor);
    if (cards.some(card => !card)) continue;
    const [older, newer] = cards.sort((left, right) => left.setupIndex - right.setupIndex);
    if (older.date.value >= today || newer.date.value <= today || after.values[0] !== older.title) continue;
    const moved = steps.slice(0, index).findLast(step => step.op === 'drag' && step.session === before.session
      && step.expect !== 'stay' && typeof step.sourceText === 'string' && !before.values.includes(step.sourceText));
    const other = moved && fixtureFor(moved.sourceText);
    if (!other || other.date.value <= today || other.date.testId !== older.date.testId || newer.date.testId !== older.date.testId) continue;
    const followingDay = new Date(Date.parse(newer.date.value) + 86_400_000);
    if (!Number.isFinite(followingDay.getTime())) continue;
    const later = followingDay.toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(later)) continue;
    const replacements = [
      { id: other.date.id, changes: { value: older.date.value } },
      { id: older.date.id, changes: { value: later } },
      { id: before.id, changes: { values: [older.title, newer.title] } },
      { id: after.id, changes: { values: [newer.title, older.title] } },
    ];
    return { replacements: replacements.filter(({ id, changes }) => Object.entries(changes)
      .some(([field, value]) => JSON.stringify(steps.find(step => step.id === id)[field]) !== JSON.stringify(value))) };
  }
  return null;
}

export function createVerificationRepairRoutingModel(options, readPriorBrowser) {
  const model = createVerificationModel(options);
  return async request => {
    if (request?.browserRepairTargets || request?.generationStage !== 'browser'
      || request.task?.dependencyExecution !== true || typeof request.onReceipt !== 'function') {
      return model(request);
    }
    const previous = request.repair?.proposal;
    let feedback = request.retryFeedback;
    if (request.repair && typeof feedback === 'string' && feedback.trim()) {
      const zeroOrder = zeroOrderCapacityAdvice(previous, request);
      const previousAdvice = proposalAdvice(previous, request) ?? browserCapacityAdvice(previous, request);
      for (const advice of [zeroOrder, previousAdvice]) {
        if (advice && Buffer.byteLength(`${feedback}\n${advice}`) <= verificationModelPolicy.retryFeedbackBytes) feedback += `\n${advice}`;
      }
      if (request.browserRepairBaseline) {
        const suggested = suggestBrowserSortFixturePatch(request.browserRepairBaseline, new Date().toISOString().slice(0, 10));
        if (suggested) {
          const hint = '\n平台已用基线的录入顺序、真实日期和换列步骤推导出一份具体改动。保留原步骤次序、测试标题、真实操作、初始逾期项数量与各断言。'
            + '先核对这四项改动能让同列排序真实变更。确认符合需求时直接返回下面的补丁 JSON，省略其它步骤和未变化字段。\n'
            + JSON.stringify(suggested);
          if (Buffer.byteLength(feedback + hint) <= verificationModelPolicy.retryFeedbackBytes) feedback += hint;
        }
      }
      if (readPriorBrowser && !request.browserRepairBaseline && /超过 .*步|尚未交付|逐任务验收/u.test(feedback)) {
        const historical = await readPriorBrowser(request.binding);
        if (historical) {
          const reference = '\n以以下同需求、同任务图的旧冻结浏览器定义为本次最小修订的起点。它已经满足任务前缀和步数的结构校验。运行结论须按当前定义重新取得。保留它已核对的会话、数据准备和各项断言，针对现诊断和当前验收场景做最小修订。'
            + '请按上游增删改及刷新读回 → 拖拽和统计 → 搜索筛选和排序 → 界面设置和视口依次编排。带统计的看板可仅用三条记录完成：一条逾期记录拖到已完成列后检验统计，另外两条仍在原列用于真实排序。让先录入的两条排序记录之一较晚到期、另一条较早到期，使已约定的初始录入顺序和升序不同。真实排序前后保持同一组标题。只保留已确认验收要求所需的动作。输出前计数和检查每一前缀。\n'
            + JSON.stringify(historical);
          if (Buffer.byteLength(feedback + reference) <= verificationModelPolicy.retryFeedbackBytes) feedback += reference;
        }
      }
    }
    const result = await model(feedback === request.retryFeedback ? request : { ...request, retryFeedback: feedback });
    // The native adapter has structurally checked the browser draft and saved its original receipt.
    // The controller can now send this specific failure to its regular, receipt-bound repair Agent.
    const advice = proposalAdvice(result.proposal, request);
    if (advice) throw Object.assign(new Error(advice), { code: 'invalid_model_response' });
    return result;
  };
}

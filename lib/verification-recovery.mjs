import { createHash } from 'node:crypto';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { HttpError } from './documents.mjs';
import { guardModelContent } from './model-content-guard.mjs';
import { inspectVerificationProposal, HTTP_LIMITS } from './verification-contract.mjs';
import { DEPENDENCY_SCOPE_COVERAGE_ERROR, describeBrowserTaskPrefixIssue, describeHttpTaskGaps, describeMissingBrowserDelete, inspectVerificationPlanning, matchesVerificationPlanningContext, runtimeVerificationRequirements } from './verification-planning-service.mjs';
import { verificationModelPolicy } from './verification-model.mjs';
import { describeUnverifiedInferredDrag } from './verification-model-repair-routing.mjs';
import { browserEngineeringIssues, browserOrderRepairEvidence, browserScopeObligations, browserStageShapeIssue, missingApprovedBrowserDeletes, missingVerifiedItemOrders, planVerificationTaskScopes } from './verification-task-scope-inference.mjs';
import { compileBrowserScopeDefect } from './verification-browser-scope-repair.mjs';
import { missingVerifiedDrags, missingViewportProofs } from './verification-obligations.mjs';
import { inspectStagedHttp, isHttpGeneration } from './staged-http-verification.mjs';
import { decodeStrictHttp } from './strict-http-wire.mjs';
import { normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { draftWithBehaviorCoverage } from './verification-behavior-witnesses.mjs';
import { decodeBrowserVerificationPatch } from './browser-verification-patch.mjs';
import { describeBrowserDragTargetGaps, diagnoseBrowserScenarioShape, repairBrowserDragTargetProof, repairBrowserScenarioShape } from './browser-scenario-repair.mjs';
import { missingObservableBrowserRequirements } from './verification-browser-coverage.mjs';
import { repeatedCounterSteps } from '../public/verification-draft.js';

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const editableFailure = row => row.origin === 'model' && row.status === 'failed' && row.active === 0 && row.finish_reason === 'stop'
  && row.receipt_state === 'saved' && ['invalid_model_response', 'invalid_proposal'].includes(row.error);
const stagedFailure = (row, generation) => (isHttpGeneration(generation?.stage) || generation?.stage === 'browser')
  && row.origin === 'model' && row.status === 'failed' && !row.active && row.receipt_state === 'saved'
  && (['invalid_model_response', 'invalid_proposal', 'abnormal_finish'].includes(row.error)
    || generation.stage === 'browser' && row.error === DEPENDENCY_SCOPE_COVERAGE_ERROR);
const samePath = (left, right) => path.relative(left, right) === '';

const dependencyError = '变量必须来自已依赖的前序捕获。';
const coverageError = '清单没有结构性覆盖全部需求。';
const requests = step => step.type === 'request' ? [step.request] : step.type === 'concurrent' ? step.requests : [];
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function relocateBrowserLimits(draft) {
  if (!Object.hasOwn(draft, 'browserLimits')) return false;
  if (!plainObject(draft.browserLimits) || !plainObject(draft.browser)) return false;
  if (!Object.hasOwn(draft.browser, 'limits')) draft.browser.limits = draft.browserLimits;
  else if (!plainObject(draft.browser.limits)) return false;
  delete draft.browserLimits;
  return true;
}

function referencedValues(value) {
  if (!value || typeof value !== 'object') return [];
  if (Object.hasOwn(value, '$var')) return [value.$var];
  return Object.values(value).flatMap(referencedValues);
}

function completeDependencies(draft) {
  const capturingSteps = new Map(), ancestors = new Map(), additions = [];
  for (const step of draft.steps) {
    const inherited = new Set(step.dependsOn.flatMap(id => [id, ...ancestors.get(id)]));
    for (const request of requests(step)) {
      const pathVariables = [...request.path.matchAll(/\$\{([A-Za-z][A-Za-z0-9_]{0,31})\}/gu)].map(match => match[1]);
      const values = request.assertions.filter(item => item.op === 'jsonEquals').flatMap(item => referencedValues(item.value));
      for (const variable of [...pathVariables, ...referencedValues(request.body), ...values]) {
        const source = capturingSteps.get(variable);
        if (!source) return null;
        if (inherited.has(source)) continue;
        step.dependsOn.push(source);
        inherited.add(source);
        for (const id of ancestors.get(source)) inherited.add(id);
        additions.push({ stepId: step.id, dependencyId: source });
      }
    }
    for (const request of requests(step)) for (const capture of request.captures ?? []) capturingSteps.set(capture.name, step.id);
    ancestors.set(step.id, inherited);
  }
  return additions;
}

function addPublicPageChecks(draft, context) {
  const covered = new Set(draft.steps.flatMap(step => step.requirementIds));
  const missing = context.requirements.map(item => item.id).filter(id => !covered.has(id));
  const contract = context.engineeringContract;
  if (!missing.length || !Array.isArray(contract?.views) || !contract.views.length || !Array.isArray(contract.routes) || !Array.isArray(draft.browser?.steps)) return [];
  if (missing.some(id => contract.routes.some(route => Array.isArray(route.requirementIds) && route.requirementIds.includes(id)))) return [];
  if (missing.some(id => !contract.views.some(view => Array.isArray(view.requirementIds) && view.requirementIds.includes(id)))) return [];

  // Require an actual positive browser assertion on a declared view selector for every missing UI-only requirement.
  // This adds HTTP reachability evidence while keeping all existing browser checks intact.
  const activeViews = new Map(), evidencedByReq = new Map();
  for (const step of draft.browser.steps) {
    if (!step || !Array.isArray(step.requirementIds)) return [];
    if (step.op === 'goto') {
      const targetView = contract.views.find(view => view.path === step.path);
      if (targetView && (!Object.hasOwn(step, 'expectedPath') || step.expectedPath === step.path)) {
        activeViews.set(step.session, { view: targetView, gotoReqs: new Set(step.requirementIds) });
      } else {
        activeViews.delete(step.session);
      }
      continue;
    }
    if (!['visible', 'text', 'value', 'count'].includes(step.op) || step.value === false) continue;
    const active = activeViews.get(step.session);
    if (active && active.view.selectors?.some(selector => selector.testId === step.testId)) {
      for (const id of [...step.requirementIds, ...active.gotoReqs]) {
        if (active.view.requirementIds?.includes(id) && !evidencedByReq.has(id)) evidencedByReq.set(id, active.view);
      }
      continue;
    }
    const matchedView = contract.views.find(view => view.selectors?.some(selector => selector.testId === step.testId));
    if (matchedView) {
      for (const id of step.requirementIds) {
        if (matchedView.requirementIds?.includes(id) && !evidencedByReq.has(id)) evidencedByReq.set(id, matchedView);
      }
    }
  }
  if (missing.some(id => !evidencedByReq.has(id))) return [];

  const byPath = new Map();
  for (const id of missing) {
    const viewPath = evidencedByReq.get(id).path;
    if (!byPath.has(viewPath)) byPath.set(viewPath, []);
    byPath.get(viewPath).push(id);
  }
  if (draft.steps.length + byPath.size > HTTP_LIMITS.steps) return [];

  const ids = new Set(draft.steps.flatMap(step => [step.id, ...requests(step).flatMap(request => [request.id, ...request.assertions.map(item => item.id)])]));
  let number = 1;
  for (const [viewPath, requirementIds] of byPath) {
    let prefix = `entry-page-check-${number}`;
    while ([prefix, `${prefix}-get`, `${prefix}-ok`].some(id => ids.has(id))) prefix = `entry-page-check-${++number}`;
    ids.add(prefix); ids.add(`${prefix}-get`); ids.add(`${prefix}-ok`);
    const assertion = viewPath === '/'
      ? { id: `${prefix}-ok`, op: 'status', value: 200 }
      : { id: `${prefix}-ok`, op: 'statusIn', value: [200, 302] };
    draft.steps.push({ id: prefix, type: 'request', dependsOn: [], requirementIds,
      request: { id: `${prefix}-get`, method: 'GET', path: viewPath, assertions: [assertion] } });
  }
  return missing;
}

function splitRepeatedListCounters(draft, context) {
  const steps = draft.browser.steps;
  const views = context.engineeringContract?.views ?? [];
  const used = new Set(views.flatMap(view => view.selectors.map(selector => selector.testId)));
  const stepIds = new Set(steps.map(step => step.id));
  for (const step of steps) for (const key of ['testId', 'inputTestId', 'submitTestId', 'listTestId', 'countTestId']) used.add(step[key]);
  const changed = [], normalActions = [];
  for (const step of repeatedCounterSteps(draft)) {
    const view = views.find(item => item.path === step.path);
    if (!view?.selectors.some(selector => selector.testId === step.countTestId && selector.role === 'listitem')) continue;
    const listItem = step.countTestId;
    const position = steps.indexOf(step);
    const next = steps.slice(position + 1).find(check => check.session === step.session);
    const previous = steps.slice(0, position).findLast(check => check.session === step.session);
    let counter = 'taskflow-visible-total', index = 1;
    while (used.has(counter)) counter = `taskflow-visible-total-${++index}`;
    step.countTestId = counter;
    used.add(counter);
    changed.push(step.id);
    if (step.expectedCount === 1 && previous?.op === 'count' && previous.testId === listItem && previous.value === 0 && next?.testId === listItem
      && (next.op === 'visible' && next.value === true || next.op === 'count' && next.value === 1)) {
      let number = 1;
      while (stepIds.has(`replay-entry-${number}-fill`) || stepIds.has(`replay-entry-${number}-click`)) number++;
      const added = [{ id: `replay-entry-${number}-fill`, op: 'fill', testId: step.inputTestId, value: step.value },
        { id: `replay-entry-${number}-click`, op: 'click', testId: step.submitTestId }];
      for (const action of added) stepIds.add(action.id);
      steps.splice(position + 1, 0, ...added.map(action => ({ ...action, session: step.session, requirementIds: [...step.requirementIds] })));
      normalActions.push(step.id);
    }
  }
  return { changed, normalActions };
}

/** Repair ordering and optional grouping. Acceptance checks and their expectations stay intact. */
export function suggestVerificationDraft(proposal, context) {
  proposal = draftWithBehaviorCoverage(proposal, context.behaviorRequirements);
  const input = { requirements: context.requirements.map(item => item.id), binding: context.binding, tasks: context.task.tasks };
  const inspect = draft => {
    try { return { valid: inspectVerificationProposal({ ...input, proposal: draft }) }; }
    catch (error) { return { error }; }
  };
  let checked = inspect(proposal);
  if (checked.error && checked.error.code !== 'invalid_contract') return null;
  const draft = structuredClone(proposal);
  let additions = [], entryPageRequirements = [];
  const relocatedBrowserLimits = relocateBrowserLimits(draft);
  if (relocatedBrowserLimits) checked = inspect(draft);
  if (checked.error?.message === dependencyError) {
    additions = completeDependencies(draft);
    if (!additions?.length) return null;
    checked = inspect(draft);
  }
  if (checked.error?.message === coverageError) {
    entryPageRequirements = addPublicPageChecks(draft, context);
    if (entryPageRequirements.length) checked = inspect(draft);
  }
  const wholeProject = Boolean(checked.error && Object.hasOwn(draft, 'taskScopes'));
  if (wholeProject) {
    delete draft.taskScopes;
    checked = inspect(draft);
  }
  if (!checked.valid?.browser) return null;
  const counters = splitRepeatedListCounters(draft, context);
  if (counters.changed.length) checked = inspect(draft);
  if (!checked.valid?.browser || !relocatedBrowserLimits && !additions.length && !wholeProject && !entryPageRequirements.length && !counters.changed.length) return null;
  const summary = [relocatedBrowserLimits ? '已将顶层 browserLimits 归位至 browser.limits。' : '',
    additions.length ? `已补齐 ${additions.length} 条测试步骤依赖。` : '',
    entryPageRequirements.length ? '已补上页面可达性检查，原浏览器页面操作检查继续验证具体功能。' : '',
    counters.changed.length ? '已分开列表条目和总数显示的检查目标，保留创建操作和预期总数。' : '',
    counters.normalActions.length ? '已在后续普通检查的浏览器中补上同样的创建操作。' : '',
    wholeProject ? '原逐任务分组未通过校验，草案改为整项目验收。' : '',
    '接口、浏览器检查及预期结果全部保留。'].join('');
  return { draft, summary, additions, relocatedBrowserLimits, wholeProject, manifestHash: checked.valid.manifestHash };
}

function diagnose(proposal, { context }) {
  proposal = draftWithBehaviorCoverage(proposal, context.behaviorRequirements);
  const requirements = context.requirements.map(item => item.id);
  const coverage = new Set(Array.isArray(proposal.steps) ? proposal.steps.flatMap(item => Array.isArray(item?.requirementIds) ? item.requirementIds : []) : []);
  const missing = context.requirements.filter(item => !coverage.has(item.id)).map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() }));
  const httpSteps = Array.isArray(proposal.steps) ? proposal.steps.length : 0;
  try {
    const result = inspectVerificationProposal({ proposal, requirements, binding: context.binding, tasks: context.task.tasks });
    return { message: result.browser ? '' : '这份草案需要补充浏览器步骤，才能用于开始开发。', missing, httpSteps };
  } catch (error) {
    const message = ['invalid_contract', 'behavior_coverage_missing'].includes(error.code) ? error.message : '草案结构不符合验收规则。';
    return { message, missing, httpSteps, maxHttpSteps: HTTP_LIMITS.steps };
  }
}

function diagnoseStaged(receipt, { context, generation }, previous, failureCode) {
  const subject = generation.stage === 'browser' ? '浏览器清单' : generation.stage === 'http-supplement' ? '接口补充清单' : '接口清单';
  const summary = (message, detail = {}) => ({ message, missing: [], canLoad: false, ...detail });
  if (receipt.finishReason === 'length') return summary(`测试模型返回的${subject}被截断，清单未完整返回。`);
  if (receipt.finishReason !== (generation.slotCount ? 'tool_calls' : 'stop')) {
    return summary(`测试模型未按要求完整提交${subject}。`);
  }
  let candidate;
  try {
    candidate = generation.browserRepairBaseline ? decodeBrowserVerificationPatch(receipt.content, generation.browserRepairBaseline,
      generation.browserRepairTargets ? { targets: generation.browserRepairTargets } : undefined)
      : generation.slotCount ? decodeStrictHttp(receipt.content, generation.stage === 'http-supplement', generation.slotCount)
      : JSON.parse(receipt.content);
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('invalid definition');
  } catch {
    return summary(generation.browserRepairBaseline ? '清单修复的回执未提交可核对的具体修改，原步骤和断言已保留。'
      : `测试模型返回的${subject}格式无效，无法读取完整的清单对象。`);
  }
  const requirements = context.requirements.map(item => item.id);
  try {
    if (generation.stage === 'browser') {
      const { behaviorMappings: _behaviorMappings, ...browserCandidate } = candidate;
      const shape = browserStageShapeIssue(browserCandidate, verificationModelPolicy.browserStepLimit);
      if (shape) return summary(shape.message, { field: shape.field });
      const original = normalizeBrowserScenario(repairBrowserScenarioShape(browserCandidate, context.engineeringContract) ?? browserCandidate, requirements);
      const dragTargets = describeBrowserDragTargetGaps(original, context.engineeringContract, context.dragRequirements,
        { requirements: context.requirements, stepLimit: verificationModelPolicy.browserStepLimit });
      let browser = repairBrowserDragTargetProof(original, context.engineeringContract, context.dragRequirements, verificationModelPolicy.browserStepLimit);
      let scopeCorrections = [];
      const browserIssues = browserEngineeringIssues(browser, context.engineeringContract, context.requirements, context.task.tasks);
      if (browserIssues.length) {
        const ids = new Set(browserIssues.flatMap(issue => issue.requirementIds));
        return summary(browserIssues.map(issue => `${issue.stepId}：${issue.message}`).join(' '), {
          field: 'steps', missing: context.requirements.filter(item => ids.has(item.id))
            .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })),
        });
      }
      const missingOrders = missingVerifiedItemOrders(browser, context);
      if (missingOrders.length) return summary(['浏览器排序需要同一会话、同一列表中的两次 itemOrder。真实排序操作前后应出现相同卡片、顺序不同。单项存在或数量断言无法证明顺序。', ...browserOrderRepairEvidence(browser, context)].join(' '), {
        field: 'steps', missing: context.requirements.filter(item => missingOrders.includes(item.id))
          .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })),
      });
      if (context.task.dependencyExecution === true && previous) {
        const options = { tasks: context.task.tasks, requirements, engineeringContract: context.engineeringContract, ...browserScopeObligations(context) };
        const proposal = { ...previous, steps: [...previous.steps, ...(context.artifactSteps ?? [])], browser };
        const dragNote = [DEPENDENCY_SCOPE_COVERAGE_ERROR, 'invalid_model_response'].includes(failureCode)
          ? describeUnverifiedInferredDrag(browser, options.dragRequirements) : null;
        let scoped;
        try {
          scoped = planVerificationTaskScopes({ proposal, ...options });
          const fixed = compileBrowserScopeDefect({ proposal, options, scoped });
          if (fixed) {
            scoped = fixed.scoped;
            browser = fixed.proposal.browser;
            scopeCorrections = fixed.corrections;
          }
        } catch (error) {
          if (error.code !== 'invalid_contract') throw error;
          const dragScopeFailure = error.message === '对应拖拽需求的任务分组必须选择可以核对拖拽后状态的结果断言。';
          return summary(dragScopeFailure && dragNote ? dragNote : `逐任务分组未通过校验。${error.message}`, { field: 'taskScopes' });
        }
        const { missing: gaps, blockedPrefixes = [] } = scoped;
        const missingIds = new Set(gaps.map(item => item.requirementId));
        if (missingIds.size) {
          const locations = gaps.slice(0, 8).map(({ taskId, requirementId, modality }) =>
            [taskId, '的', requirementId, modality === 'http' ? 'HTTP' : '浏览器', '断言'].join(' '));
          const incomplete = '逐任务验收缺少直接检查，无法生成任务分组。缺少 ' + locations.join('、') + (gaps.length > locations.length ? '等检查。' : '。');
          return summary([incomplete, ...dragTargets, ...blockedPrefixes.slice(0, 3).map(describeBrowserTaskPrefixIssue)].join(' '), {
            field: 'taskScopes', missing: context.requirements.filter(item => missingIds.has(item.id))
              .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })),
          });
        }
        if (failureCode === DEPENDENCY_SCOPE_COVERAGE_ERROR && dragNote) {
          return summary(`当前规则可重算逐任务分组。历史分组曾将单独标注的拖拽一并视为换列义务。${dragNote}`, { field: 'taskScopes' });
        }
      }
      const missingDrag = missingVerifiedDrags(browser, context.dragRequirements);
      if (missingDrag.length) return summary(['浏览器验收需要真实拖拽和目标列结果。可用精确卡片标题执行 drag，随后以相同卡片、列和标题做 containsItem 断言。', ...dragTargets].join(' '), {
        field: 'steps', missing: context.requirements.filter(item => missingDrag.includes(item.id))
          .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })),
      });
      const missingViewport = missingViewportProofs(browser, context.requirements);
      if (missingViewport.length) return summary('浏览器验收缺少桌面和窄屏的实际视口适配断言。', {
        field: 'steps', missing: context.requirements.filter(item => missingViewport.includes(item.id))
          .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })),
      });
      const missing = missingObservableBrowserRequirements({ browser }, context.engineeringContract.views);
      if (missing.length) return summary('浏览器清单缺少能验证页面操作结果的断言。', {
        field: 'steps', missing: context.requirements.filter(item => missing.includes(item.id))
          .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })),
      });
      const scopeNote = scopeCorrections.map(({ dragStepId, membershipStepId, observationStepId, requirementId }) =>
        `已用原回执复核 ${dragStepId}、${membershipStepId} 的断言归属。${requirementId} 的独立结果 ${observationStepId} 及前置断言均可保留。`).join(' ');
      const missingDeletes = missingApprovedBrowserDeletes(browser, context.task, context.engineeringContract);
      if (missingDeletes.length) {
        const ids = new Set(missingDeletes.flatMap(item => item.requirementIds));
        return summary([scopeNote, ...missingDeletes.map(describeMissingBrowserDelete)].filter(Boolean).join(' '), {
          field: 'steps', missing: context.requirements.filter(item => ids.has(item.id))
            .map(item => ({ id: item.id, title: item.text.split('\n')[0].slice(0, 200).toWellFormed() })), scopeCorrections,
        });
      }
      if (scopeNote) return summary(`${scopeNote} 逐任务分组已通过只读复核。原提案保留供核对。`, { field: 'taskScopes', scopeCorrections });
    } else {
      if (generation.stage === 'http-supplement' && !previous) return summary('原接口清单无法核对，无法定位这次补充的具体错误。');
      const staged = inspectStagedHttp(candidate, { requirements: runtimeVerificationRequirements(context).map(item => item.id), binding: context.binding, previous, engineeringContract: context.engineeringContract });
      if (staged.proposal.steps.length + (context.artifactSteps?.length ?? 0) > HTTP_LIMITS.steps) {
        return summary('运行时清单超出剩余步数。须为同一批准清单的独立项目证据保留固定步骤。', { field: 'steps' });
      }
      if (!staged.missing.length) {
        const gaps = describeHttpTaskGaps(staged.proposal.steps, context);
        if (gaps) return summary(gaps, { field: 'steps' });
      }
    }
  } catch (error) {
    if (error.code === 'invalid_staged_http') return summary(error.message, { field: error.field });
    if (['invalid_contract', 'invalid_browser_scenario'].includes(error.code)) {
      const shape = generation.stage === 'browser' ? diagnoseBrowserScenarioShape(candidate) : null;
      return summary(`${subject}未通过校验。${shape?.message ?? ''}${error.message}`, shape ? { field: shape.field } : {});
    }
  }
  const shape = generation.stage === 'browser' ? diagnoseBrowserScenarioShape(candidate) : null;
  if (shape) return summary(shape.message, { field: shape.field });
  return summary(`回执未能保存为合格的${subject}。已保留本次记录，供核对或重试。`);
}

async function trustedFile(filename) {
  const entry = await lstat(filename);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || !samePath(await realpath(filename), filename)) throw new Error('unverified file');
  return entry;
}

export function createVerificationRecovery({ root, getPlanning }) {
  async function read({ projectId, runId, proposalId }, { editable = false } = {}) {
    if (!ID.test(proposalId) || !ID.test(projectId) || !ID.test(runId)) throw new HttpError(400, '验收清单编号无效。');
    const database = path.join(root, 'verification.sqlite');
    let row, snapshot, previous;
    try {
      await trustedFile(database);
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        row = db.prepare('SELECT * FROM proposals WHERE project_id=? AND run_id=? AND id=?').get(projectId, runId, proposalId);
        if (row) snapshot = JSON.parse(row.snapshot);
        if (snapshot?.generation?.stage === 'http-supplement' || snapshot?.generation?.stage === 'browser' && snapshot.context.task.dependencyExecution === true) {
          const source = db.prepare("SELECT proposal FROM proposals WHERE project_id=? AND run_id=? AND id=? AND json_extract(snapshot,'$.binding.contextHash')=? AND origin='model' AND status='draft' AND active=0")
            .get(projectId, runId, snapshot.generation.httpSourceId ?? '', snapshot.binding.contextHash);
          if (source?.proposal) previous = JSON.parse(source.proposal);
        }
      }
      finally { db.close(); }
    } catch { throw new HttpError(409, '当前服务无法读取验收历史。'); }
    if (!row) throw new HttpError(404, '未找到这次验收清单。');
    const savedDraft = row.status === 'draft' && !row.active && row.proposal ? JSON.parse(row.proposal) : null;
    const staged = stagedFailure(row, snapshot.generation);
    if (editable && snapshot.generation?.stage && !savedDraft) throw new HttpError(409, '阶段清单失败记录仅供查看。请重试生成，或导入完整的联合验收清单。');
    if (!staged && !editableFailure(row) && !repeatedCounterSteps(savedDraft).length) throw new HttpError(409, '这次记录没有可读取的清单诊断。');
    let current;
    if (!staged) {
      try { current = inspectVerificationPlanning(await getPlanning(projectId, runId), projectId, runId); } catch { /* Historical diagnostics are still readable. */ }
    }
    const canEditVersion = row.context_key === snapshot.key && matchesVerificationPlanningContext(current, snapshot);
    if (editable && !canEditVersion) throw new HttpError(409, '这次草案属于旧计划。请切回当前已确认计划。');
    if (savedDraft) {
      const suggestion = suggestVerificationDraft(savedDraft, snapshot.context);
      return { proposalId, diagnostic: { message: suggestion?.summary ?? '这份清单可以正常确认。', missing: [], canLoad: false,
        ...(canEditVersion && suggestion ? { suggestedRepair: suggestion.summary } : {}) }, ...(editable ? { draft: savedDraft } : {}) };
    }
    let receipt;
    try {
      const filename = path.join(root, 'receipts', `${proposalId}.json`), stat = await trustedFile(filename);
      if (stat.size !== row.receipt_bytes || stat.size > 2 * 1024 * 1024) throw new Error('receipt size');
      const bytes = await readFile(filename);
      if (bytes.length !== stat.size || createHash('sha256').update(bytes).digest('hex') !== row.receipt_hash) throw new Error('receipt integrity');
      receipt = JSON.parse(bytes.toString('utf8'));
    } catch { throw new HttpError(409, '保存的模型响应缺失或完整性核对失败。'); }
    if (receipt?.finishReason !== row.finish_reason || typeof receipt.content !== 'string' || Buffer.byteLength(receipt.content) > HTTP_LIMITS.proposalBytes
      || guardModelContent(receipt.content, process.env.LLM_API_KEY || '', HTTP_LIMITS.proposalBytes).credentialResponse) {
      throw new HttpError(409, '这次模型响应无法安全用于修订。');
    }
    if (staged) return { proposalId, diagnostic: diagnoseStaged(receipt, snapshot, previous, row.error) };
    let candidate;
    try {
      candidate = JSON.parse(receipt.content.trim().replace(/^```(?:json)?\s*\n/iu, '').replace(/\n```$/u, ''), (key, value) => {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('unsupported field');
        return value;
      });
    } catch { /* Show a format error without returning raw model output. */ }
    if (!candidate || Array.isArray(candidate) || typeof candidate !== 'object') {
      if (editable) throw new HttpError(409, '模型响应中没有可载入的清单对象。可以导入已有验收清单。');
      return { proposalId, diagnostic: { message: '模型响应中没有可编辑的清单对象。可以导入已有验收清单。', missing: [], canLoad: false } };
    }
    const diagnostic = diagnose(candidate, snapshot);
    const suggestion = suggestVerificationDraft(candidate, snapshot.context);
    diagnostic.message ||= '现有规则可以读取这份草案。载入后仍需保存并审阅。';
    return { proposalId, diagnostic: { ...diagnostic, canLoad: canEditVersion,
      ...(canEditVersion && suggestion ? { suggestedRepair: suggestion.summary } : {}) }, ...(editable ? { draft: candidate } : {}) };
  }

  async function save(identity, body, { checkAccess, importDefinition, list }) {
    const { draft } = await read(identity, { editable: true });
    const current = inspectVerificationPlanning(await getPlanning(identity.projectId, identity.runId), identity.projectId, identity.runId);
    let { proposal, feedback } = body;
    if (!Object.hasOwn(body, 'proposal')) {
      const suggestion = suggestVerificationDraft(draft, current.context);
      if (!suggestion) throw new HttpError(409, '这份失败草案需要补充或修改检查内容后保存。');
      proposal = suggestion.draft;
      feedback = `修复模型提案 ${identity.proposalId}。${suggestion.summary}`;
      checkAccess();
      const state = await list({ projectId: identity.projectId, runId: identity.runId });
      if (state.capabilities.contractRevision !== body.contractRevision) throw new HttpError(409, '验收规则已变化，请刷新后再修复。');
      const existing = state.proposals.find(item => item.current && item.origin === 'manual' && item.manifestHash === suggestion.manifestHash && ['draft', 'approved'].includes(item.status));
      if (existing?.status === 'draft') { checkAccess(); return { proposal: existing }; }
      if (existing) throw new HttpError(409, '修复后的清单已经认可，请查看当前验收清单。');
    }
    proposal = draftWithBehaviorCoverage(proposal, current.context.behaviorRequirements);
    const diagnostic = diagnose(proposal ?? {}, current);
    if (diagnostic.message) {
      const missing = diagnostic.missing.map(item => item.id).join('、');
      throw new HttpError(400, `${diagnostic.message}${missing ? ` 缺少接口检查：${missing}。` : ''}`);
    }
    checkAccess();
    return importDefinition({ projectId: identity.projectId, runId: identity.runId, contractRevision: body.contractRevision, proposal, feedback });
  }

  return { read, save };
}

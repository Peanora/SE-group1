import { summarizeTaskChanges, unavailableDependencies } from './task-plan-view.js';
import { createEngineeringRouteRoles } from './engineering-route-roles.js';
import { specificationMeetingBundle } from './specification-meeting.js';
import { suggestQuestionOptions, ensureChoiceStyles } from './planning-issue.js';

const escape = (value = '') => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const copy = (value) => structuredClone(value);
const short = (value) => value ? String(value).slice(0, 10) : '尚未生成';
const planExecutionMode = run => run.dependencyExecution === true ? 'dependency' : 'overall';
const executionModeLabels = { dependency: '按任务依赖开发', overall: '整体开发并联合验收' };
const lines = (value) => String(value).split('\n').map((line) => line.trim()).filter(Boolean);
const date = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
const actionNames = { use_platform_defaults: '采用平台默认方案', use_local_engineering: '改用本地工程规则', clarify_spec: '补充需求并整理规格', supplement_spec: '补充规格信息', approve_spec: '确认规格', reject_spec: '退回规格', revise_spec: '修订规格', approve_plan: '确认计划', reject_plan: '退回计划', revise_plan: '修订计划', revise_route_roles: '修订接口权限', revise_route_contracts: '修订接口约定' };

export function canEditPlanTasks(run) {
  return Boolean(run?.workflowVersion === 2 && !run.sourceSuperseded && run.planRevision && run.tasks?.length
    && (run.status === 'awaiting_review' || run.status === 'succeeded' && run.approvals?.plan?.revision === run.planRevision));
}

// This editor owns its inputs. Polling updates status without replacing live drafts or focus.
export function createPlanningReview({ container, getState, submit, refresh, showArtifact, toast, addFeature = () => {}, onPlanDraft = () => {}, inspectIssue = () => {}, onPlanRevised = () => {} }) {
  ensureChoiceStyles();
  const drafts = new Map();
  const reviewModes = new Map();
  let viewKey = '';
  let currentDraft = null;
  let pending = false;
  const routeRoles = createEngineeringRouteRoles({ getState, submit: ({ action, ...payload }) => submit(action, payload), refresh, toast, onChange: () => syncControls() });
  const $ = (selector) => container.querySelector(selector);
  const $$ = (selector) => [...container.querySelectorAll(selector)];
  const storageKey = (run, kind) => `taskflow-review:${run.id}:${kind}`;

  function persist(draft) {
    try { sessionStorage.setItem(draft.key, JSON.stringify(draft)); } catch { /* In-memory drafts remain available if browser storage is full. */ }
  }
  function clearDraft(draft) {
    drafts.delete(draft.key);
    try { sessionStorage.removeItem(draft.key); } catch { /* Browser storage can be unavailable. */ }
  }
  function getDraft(run, kind) {
    const key = storageKey(run, kind);
    let draft = drafts.get(key);
    if (!draft) {
      try { draft = JSON.parse(sessionStorage.getItem(key)); } catch { /* Use the current saved version. */ }
    }
    const revision = kind === 'spec' ? run.specRevision : run.planRevision;
    if (!draft || draft.key !== key || !draft.dirty && !draft.feedback && draft.revision !== revision) {
      draft = {
        key, kind, revision,
        specRevision: run.specRevision, spec: copy(run.spec), tasks: copy(run.tasks || []),
        answers: Object.fromEntries((run.specQuestions || []).map((q) => [q.id, q.answer || ''])),
        feedback: '', dirty: false, error: '', opened: [],
      };
    }
    drafts.set(key, draft);
    return draft;
  }
  function field(label, name, value, { multiline = false, rows = 2, help = '', max = 10000, placeholder = '' } = {}) {
    const id = `review-${name.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const ph = placeholder ? ` placeholder="${escape(placeholder)}"` : '';
    return `<label class="review-field" for="${escape(id)}"><span>${escape(label)}</span>${multiline
      ? `<textarea id="${escape(id)}" data-review-field="${escape(name)}" rows="${rows}" maxlength="${max}"${ph}>${escape(value)}</textarea>`
      : `<input id="${escape(id)}" data-review-field="${escape(name)}" type="text" maxlength="${max}" value="${escape(value)}"${ph}>`}${help ? `<small>${escape(help)}</small>` : ''}</label>`;
  }
  function renderQuestionItem(q, index, draft, { rows = 2, blocking = false, showSuggest = true } = {}) {
    const labelText = `${q.id}　${q.question}${q.inherited ? '（继承自上一版，可修改）' : blocking ? '（必须回答）' : ''}`;
    const name = `answer.${q.id}`;
    const id = `review-${name.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const currentValue = draft.answers[q.id] || '';
    const trimmed = currentValue.trim();
    const options = suggestQuestionOptions(q.question, q.options ?? q.choices ?? null);
    const pills = options.map((opt) => `<button type="button" class="planning-issue-choice" data-review-choice-answer="${escape(q.id)}" data-review-choice-value="${escape(opt.value)}" aria-pressed="${String(trimmed === opt.value)}"><span>${escape(opt.label)}</span>${opt.recommended ? '<span class="planning-issue-choice-rec">推荐</span>' : ''}</button>`).join('');
    return `<div class="review-question"><div class="review-field"><label for="${escape(id)}"><span>${escape(labelText)}</span></label><div class="planning-issue-shortcuts" data-review-choice-group="${escape(q.id)}" role="group" aria-label="${escape(q.question)} 快捷选项">${pills}</div><textarea id="${escape(id)}" data-review-field="${escape(name)}" rows="${rows}" maxlength="4000" placeholder="点选上方快捷选项，或在此输入自定义说明…">${escape(currentValue)}</textarea></div>${showSuggest ? `<button type="button" class="text-button" data-suggest-answer="${index}">填入推荐回答</button>` : ''}</div>`;
  }
  function list(items) { return (items || []).length ? `<ul>${items.map((item) => `<li>${escape(item)}</li>`).join('')}</ul>` : '<p>无</p>'; }
  function specEditor(run, draft) {
    const spec = draft.spec;
    const formatList = requirement => Array.isArray(requirement.formatAcceptance) ? requirement.formatAcceptance.join('\n') : '';
    const inheritedNote = run.inheritedFrom ? `<p class="review-help">已从上一版运行继承 ${run.inheritedFrom.answerCount} 条已保存回答；新版需求正文优先。带“继承自上一版”的问题已预填，可直接核对或修改。</p>` : '';
    const hasQuestions = (run.specQuestions || []).length > 0;
    const fillAllButton = hasQuestions ? '<button type="button" class="planning-issue-choice" data-suggest-all-answers>一键填入全部推荐</button>' : '';
    if (run.spec?.clarificationRequired) {
      return `${inheritedNote}<p class="review-help">你已提供项目想法，但具体范围还不明确。可直接点选快捷选项，或补充自定义说明；不确定的项目可选择“首版暂不包含”。回答会保留，原始需求不会被覆盖。</p><section class="review-questions"><div class="review-section-heading"><h4>需要补充的信息</h4><span id="review-question-count"></span>${fillAllButton}</div>${(run.specQuestions || []).map((q, index) => renderQuestionItem(q, index, draft, { rows: 3, blocking: true, showSuggest: false })).join('')}<p class="review-help" id="review-suggestion-note" hidden>推荐回答来自本地规则，只是一项建议。请核对并修改，再自行保存和确认。</p></section><p class="review-help">“保存修订”会保存回答。“根据回答整理规格”会新增一次模型请求，整理后需要确认规格。</p>`;
    }
    return `${inheritedNote}<div class="review-form-grid">${field('规格标题', 'spec.title', spec.title, { max: 200 })}${field('需求摘要', 'spec.summary', spec.summary, { multiline: true, rows: 3, max: 10000 })}</div>
      <section class="review-stack"><strong>${spec.platformDefaults ? '平台默认方案（无需填写）' : '旧版技术配置（请采用平台默认方案）'}</strong><p>${escape(spec.platformDefaults?.description || '当前仅支持平台统一的网页方案；采用后会重新生成规格版本并保留回答。')}</p><details><summary>查看技术配置</summary><p>前端：${escape(spec.stack?.frontend || '待确定')}；服务端：${escape(spec.stack?.backend || '待确定')}；存储：${escape(spec.stack?.storage || '待确定')}</p></details></section>
      <details class="review-context" data-review-details="context"><summary>目标、角色与其他规格内容（只读）</summary><div class="review-context-grid"><div><h4>项目目标</h4>${list(spec.goals)}<h4>用户角色</h4>${list(spec.roles)}</div><div><h4>约束</h4>${list(spec.constraints)}<h4>假设</h4>${list(spec.assumptions)}<h4>验收场景</h4>${list(spec.acceptanceScenarios)}</div></div></details>
      <div class="review-section-heading"><h4>需求与验收</h4><span>${spec.requirements?.length || 0} 项；原文引用保留</span></div>
      <div class="review-item-list">${(spec.requirements || []).map((requirement, index) => `<details class="review-item" data-review-details="requirement-${index}" ${index === 0 ? 'open' : ''}><summary><span>${escape(requirement.id)}</span><strong>${escape(requirement.title)}</strong></summary><div class="review-item-body">${field('需求标题', `requirement.${index}.title`, requirement.title, { max: 200 })}${field('需求描述', `requirement.${index}.description`, requirement.description, { multiline: true, rows: 3 })}${field('验收条件', `requirement.${index}.acceptance`, (requirement.acceptance || []).join('\n'), { multiline: true, rows: 3, help: '每行一条可检查的条件。' })}${run.specReview?.required ? field('格式验收', `requirement.${index}.formatAcceptance`, formatList(requirement), { multiline: true, rows: 2, help: '每行一项，填写需要核对的字段、状态值或界面反馈。' }) : ''}<div class="review-source"><strong>原文引用（只读）</strong><blockquote>${escape(requirement.sourceQuote)}</blockquote></div></div></details>`).join('')}</div>
      <section class="review-questions" aria-labelledby="review-questions-title"><div class="review-section-heading"><h4 id="review-questions-title">待确认问题</h4><span id="review-question-count"></span>${fillAllButton}</div><p class="review-help">可直接点选快捷选项或在下方微调，再点击“保存修订”。保存回答后，仍需单独确认规格。</p>${hasQuestions ? run.specQuestions.map((q, index) => renderQuestionItem(q, index, draft, { rows: 2, blocking: q.blocking, showSuggest: true })).join('') : '<p class="review-help">本版没有待确认问题。</p>'}<p class="review-help" id="review-suggestion-note" hidden>推荐回答来自本地规则，只是一项建议。请核对并修改，再自行保存和确认。</p></section>`;
  }
  function planEditor(run, draft) {
    const selectedIndex = Math.max(0, draft.tasks.findIndex(task => task.id === draft.selectedTask));
    draft.selectedTask = draft.tasks[selectedIndex]?.id;
    const choices = (items, index, property, selected, unavailable = new Set()) => items.map(item => {
      const blocked = unavailable.has(item.id) && !selected.includes(item.id);
      return `<label class="review-choice"><input type="checkbox" data-review-choice="${property}" data-task-index="${index}" value="${escape(item.id)}" ${selected.includes(item.id) ? 'checked' : ''} ${blocked ? 'disabled' : ''}><span>${escape(item.id)} ${escape(item.title)}${blocked ? '（自身或下游，不可作为前置）' : ''}</span></label>`;
    }).join('');
    const executionMode = draft.executionMode ?? planExecutionMode(run);
    const executionChoices = run.engineeringPlan && run.tasks.length > 1
      ? `<fieldset class="review-choices"><legend>开发执行方式</legend>${Object.entries(executionModeLabels).map(([mode, label]) =>
        `<label class="review-choice"><input type="radio" name="plan-execution-mode" data-review-field="executionMode" value="${mode}" ${mode === executionMode ? 'checked' : ''}><span>${label}</span></label>`).join('')}
        <small>整体开发适合需要在同一候选中实现和验证多个模块的计划。保存后须重新确认计划和验收清单。</small></fieldset>` : '';
    return `<div class="review-plan-basis"><strong>修改开发计划</strong><span>依据规格第 ${escape(run.specVersion || 1)} 版 / ${escape(short(run.specRevision))}</span><p>选择任务，修改内容或勾选依赖，再核对改动预览。保存后重新检查，仍需单独确认；新增业务功能请先更新需求。</p><button type="button" class="text-button" data-review-add-feature>新增功能并重新规划</button></div>
      ${executionChoices}
      <nav class="review-task-picker" aria-label="选择要修改的任务">${draft.tasks.map(task => `<button type="button" data-edit-task="${escape(task.id)}" aria-pressed="${task.id === draft.selectedTask}"><span>${escape(task.id)}</span><strong>${escape(task.title)}</strong></button>`).join('')}</nav>
      <section id="review-plan-preview" class="review-plan-preview" aria-label="任务修改预览" aria-live="polite"></section>
      <div class="review-item-list">${draft.tasks.map((task, index) => index !== selectedIndex ? '' : `<details class="review-item" data-review-details="task-${index}" open>
        <summary><span>${escape(task.id)}</span><strong>${escape(task.title)}</strong><small data-task-change="${escape(task.id)}">${(task.dependsOn || []).length} 项依赖</small></summary>
        <div class="review-item-body"><div class="review-form-grid">${field('功能板块', `module.${index}.group`, task.workflowModule?.group ?? '', { max: 40 })}${field('模块名称', `module.${index}.name`, task.workflowModule?.name ?? '', { max: 60 })}</div>${field('任务标题', `task.${index}.title`, task.title, { max: 300 })}${field('任务描述', `task.${index}.description`, task.description, { multiline: true, rows: 3 })}${field('验收条件', `task.${index}.acceptance`, (task.acceptance || []).join('\n'), { multiline: true, rows: 3, help: '每行一条可检查的条件。' })}
        ${field('可写文件（每行一个）', `task.${index}.writePaths`, (task.writePaths ?? []).join('\n'), { multiline: true, rows: 3, help: '填写精确项目相对路径，如 public/js/login.js。保存后需要重新确认计划。' })}
        <div class="review-form-grid"><fieldset class="review-choices"><legend>前置任务（勾选后才可开始本任务）</legend>${choices(draft.tasks, index, 'dependsOn', task.dependsOn || [], unavailableDependencies(draft.tasks, task.id))}<small>不能选择自身或其下游任务，避免形成循环。</small></fieldset>
        <fieldset class="review-choices"><legend>关联需求</legend>${choices(run.spec?.requirements || [], index, 'requirementIds', task.requirementIds || [])}<small>每条规格需求至少应关联一项开发任务。</small></fieldset></div>
        <div class="review-source"><strong>需求原文参考</strong>${(run.spec?.requirements || []).map(requirement => `<details><summary>${escape(requirement.id)} ${escape(requirement.title)}</summary><blockquote>${escape(requirement.sourceQuote)}</blockquote></details>`).join('') || '<p>无</p>'}</div></div></details>`).join('')}</div>`;
  }
  function planSummary(run, draft) {
    const summary = summarizeTaskChanges(run.tasks || [], draft.tasks, { includeWritePaths: true });
    const covered = new Set(draft.tasks.flatMap(task => task.requirementIds || []));
    for (const requirement of run.spec?.requirements || []) if (!covered.has(requirement.id)) summary.errors.push(`需求 ${requirement.id} ${requirement.title} 尚未关联开发任务。`);
    return summary;
  }
  function syncPlanPreview(run, draft) {
    const preview = $('#review-plan-preview');
    if (!preview || draft.kind !== 'plan') return;
    const expanded = new Set([...preview.querySelectorAll('[data-change-task]')].filter(element => element.open).map(element => element.dataset.changeTask));
    const summary = planSummary(run, draft);
    const display = value => escape(Array.isArray(value) ? value.join('\n') || '无' : value || '无');
    const modeChange = draft.executionMode && draft.executionMode !== planExecutionMode(run)
      ? `<p>开发执行方式由「${executionModeLabels[planExecutionMode(run)]}」改为「${executionModeLabels[draft.executionMode]}」。</p>` : '';
    preview.innerHTML = `<h4>任务修改预览</h4><p>${summary.changed.length ? `${summary.changed.length} 项任务有改动，${summary.downstreamIds.length} 项下游任务需一起核对。草稿尚未保存。` : '还没有任务改动。可从上方选择任务，或在开发任务图中点击“修改此任务”。'}</p>
      ${modeChange}
      ${summary.errors.length ? `<div class="inline-error"><strong>保存前请处理</strong><ul>${summary.errors.map(message => `<li>${escape(message)}</li>`).join('')}</ul></div>` : ''}
      ${summary.changed.map(task => `<details class="review-change" data-change-task="${escape(task.id)}" ${expanded.has(task.id) ? 'open' : ''}><summary>${escape(task.id)} ${escape(task.title)}：${task.fields.map(field => escape(field.label)).join('、')}</summary>${task.fields.map(field => `<div class="review-change-row"><strong>${escape(field.label)}</strong><div><span>修改前</span><pre>${display(field.before)}</pre></div><div><span>修改后</span><pre>${display(field.after)}</pre></div></div>`).join('')}</details>`).join('')}
      ${summary.downstreamIds.length ? `<p>依赖关系中的下游：${summary.downstreamIds.map(id => escape(id)).join('、')}。这是计划依赖提示，代码与数据的影响仍需检查。</p>` : ''}`;
    const changed = new Set(summary.changed.map(task => task.id));
    $$('[data-task-change]').forEach(element => {
      const task = draft.tasks.find(task => task.id === element.dataset.taskChange);
      element.textContent = changed.has(task.id) ? '有未保存改动' : `${task.dependsOn?.length || 0} 项依赖`;
    });
  }
  function approval(label, record, expected) {
    const valid = record && record.revision === expected;
    return `<div><strong>${escape(label)}</strong>${record ? `<p>${valid ? '已确认本版' : '历史确认，当前版本需重新确认'} / ${escape(short(record.revision))}</p><p>${escape(date(record.at))}${record.specRevision ? ` / 依据规格 ${escape(short(record.specRevision))}` : ''}</p>${record.feedback ? `<blockquote>${escape(record.feedback)}</blockquote>` : ''}` : '<p>尚未确认当前版本</p>'}</div>`;
  }
  function history(run) {
    const snapshots = ['spec', 'plan'].flatMap((kind) => (run.revisionHistory?.[kind] || []).map((item) => ({ ...item, kind })));
    const decisions = run.decisions || [];
    const supplementary = (run.clarificationHistory || []).length ? `<details class="review-history"><summary>已补充的需求信息</summary>${run.clarificationHistory.map(round => `<p>${round.kind === 'inherited' ? '继承自上一版运行' : escape(date(round.at))}</p>${round.answers.map(q => `<p><strong>${escape(q.question)}</strong></p><blockquote>${escape(q.answer)}</blockquote>`).join('')}`).join('')}</details>` : '';
    return `${supplementary}<details class="review-history" data-review-details="history"><summary>确认依据与修订历史 <span>${snapshots.length} 次历史修订 / ${decisions.length} 条操作</span></summary><div class="review-approval-grid">${approval('规格确认', run.approvals?.spec, run.specRevision)}${approval('计划确认', run.approvals?.plan, run.planRevision)}</div><div class="review-history-list">${decisions.length ? [...decisions].reverse().map((item) => `<div><strong>${escape(actionNames[item.action] || '审阅操作')}</strong><time>${escape(date(item.at))}</time><p>版本 ${escape(short(item.revision))}${item.specRevision ? ` / 依据规格 ${escape(short(item.specRevision))}` : ''}</p>${item.feedback ? `<blockquote>${escape(item.feedback)}</blockquote>` : ''}</div>`).join('') : '<p class="review-help">尚无审阅操作记录。</p>'}</div>${snapshots.length ? `<h4>已替换版本</h4>${snapshots.map((item, index) => `<details class="review-snapshot" data-review-details="snapshot-${index}"><summary>${item.kind === 'spec' ? '规格' : '计划'}第 ${escape(item.version || '—')} 版 / ${escape(short(item.revision))} / ${escape(date(item.at))}</summary>${item.kind === 'spec' ? `<p>${escape(item.spec?.title || '')}</p><p>${escape(item.spec?.summary || '')}</p>${list((item.spec?.requirements || []).map((r) => `${r.id} ${r.title}：${r.description}`))}${list((item.specQuestions || []).map((q) => `${q.question}：${q.answer || '未答复'}`))}` : list((item.tasks || []).map((task) => `${task.id} ${task.title}：${task.description}`))}</details>`).join('')}` : ''}</details>`;
  }
  function rejected(run, kind, revision) { return (run.decisions || []).some((item) => item.action === `reject_${kind}` && item.revision === revision); }
  function isSpecRevisionFromPlan(run, kind) { return run.workflowVersion === 2 && run.status === 'awaiting_review' && kind === 'spec'; }
  function isConfirmedPlanEdit(run, kind) { return kind === 'plan' && run.status === 'succeeded' && getState().taskEditorOpen && canEditPlanTasks(run); }
  function syncControls() {
    const { run, busy } = getState();
    if (!run || !currentDraft) return;
    const draft = currentDraft;
    const legacy = run.workflowVersion !== 2;
    const revisingSpec = isSpecRevisionFromPlan(run, draft.kind);
    const revisingPlan = isConfirmedPlanEdit(run, draft.kind);
    const savingOnly = revisingSpec || revisingPlan;
    const waiting = legacy ? run.status === 'awaiting_review' : savingOnly || run.status === `awaiting_${draft.kind === 'spec' ? 'spec' : 'review'}`;
    const revision = draft.kind === 'spec' ? run.specRevision : run.planRevision;
    const stale = !legacy && (draft.revision !== revision || draft.kind === 'plan' && draft.specRevision !== run.specRevision);
    const unanswered = (run.specQuestions || []).filter((q) => !String(q.answer || '').trim()).length;
    const meetingRequired = draft.kind === 'spec' && run.specReview?.required && !run.spec?.clarificationRequired;
    const meetingBlocked = meetingRequired && !specificationMeetingBundle(run);
    const blocked = !legacy && rejected(run, draft.kind, revision);
    const lock = busy || pending;
    $$('input, textarea, [data-suggest-answer], [data-review-choice-answer], [data-suggest-all-answers]').forEach((element) => { element.disabled = lock || !waiting; });
    $$('[data-review-choice-group]').forEach((group) => {
      const id = group.dataset.reviewChoiceGroup;
      const currentValue = String(draft.answers?.[id] || '').trim();
      group.querySelectorAll('[data-review-choice-answer]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(currentValue === btn.dataset.reviewChoiceValue));
      });
    });
    const unavailable = new Map();
    $$('[data-review-choice="dependsOn"]').forEach(element => {
      const index = Number(element.dataset.taskIndex);
      if (!unavailable.has(index)) unavailable.set(index, unavailableDependencies(draft.tasks, draft.tasks[index].id));
      element.disabled ||= !element.checked && unavailable.get(index).has(element.value);
    });
    $$('[data-edit-task], [data-review-add-feature]').forEach(button => { button.disabled = lock || !waiting; });
    $$('[data-platform-defaults]').forEach(button => { button.disabled = lock; });
    $$('[data-review-mode]').forEach((button) => { button.disabled = lock; });
    $$('[data-review-action]').forEach((button) => {
      const action = button.dataset.reviewAction;
      button.disabled = lock || !waiting || stale || (savingOnly && action !== 'save') || (action === 'approve' && !legacy && (run.spec?.clarificationRequired ? (run.specQuestions || []).some(q => !String(draft.answers[q.id] || '').trim()) : draft.dirty || blocked || draft.kind === 'spec' && unanswered > 0)) || (action === 'save' && !draft.dirty);
      if (action === 'approve' && meetingBlocked) button.disabled = true;
    });
    const status = $('#review-draft-status');
    if (status) status.textContent = stale ? `保存版本已变化。当前草稿基于 ${short(draft.revision)}，仍保留原文；请载入最新版本后重新核对。` : draft.dirty ? '有未保存的修订。先保存，再确认新版本。' : blocked ? '本版已退回。请修改并保存为新版本后再确认。' : run.spec?.clarificationRequired ? '请补充所需信息，可先保存回答，再根据回答整理规格。' : draft.kind === 'spec' && unanswered ? `还有 ${unanswered} 个问题未答复；填写并保存后才能确认。` : meetingBlocked ? '请先完成当前规格的多 Agent 评审，再联合确认。' : '正在审阅已保存的版本。';
    const reset = $('#review-load-current');
    if (reset) { reset.hidden = !stale; reset.disabled = lock; }
    const count = $('#review-question-count');
    if (count) count.textContent = `${(run.specQuestions || []).length} 项 / ${unanswered} 项未保存答复`;
    const error = $('#review-action-error');
    if (error) { error.textContent = draft.error || ''; error.hidden = !draft.error; }
    const issue = $('[data-review-issue]');
    if (issue) { issue.hidden = !draft.error || !run.planningIssue; issue.disabled = lock; }
    const approve = $('[data-review-action="approve"]');
    if (approve) approve.textContent = lock ? '正在处理…' : legacy ? '确认并导出' : draft.kind === 'spec' ? run.spec?.clarificationRequired ? '根据回答整理规格' : '确认规格并继续' : '确认计划并导出';
    if (approve && meetingRequired && !lock) approve.textContent = '确认规格与阶段清单并继续';
    if (approve && draft.kind === 'plan' && routeRoles.hasDirty()) approve.disabled = true;
    syncPlanPreview(run, draft);
    routeRoles.render();
  }
  function render() {
    const { run } = getState();
    if (run?.sourceSuperseded) {
      routeRoles.mount(null);
      container.hidden = false; currentDraft = null;
      const key = `historical:${run.id}:${run.specRevision}:${run.planRevision}`;
      if (viewKey !== key) { viewKey = key; container.innerHTML = `<div class="review-intro"><div><h3 id="review-heading">历史需求输入：确认记录只读</h3><p>已应用新的项目需求。这里的规格、计划与确认保留为历史，请重新编排并确认新版本。</p></div></div>${run.workflowVersion === 2 ? history(run) : ''}`; }
      return;
    }
    const legacy = run && run.workflowVersion !== 2;
    const visible = run && (legacy ? run.status === 'awaiting_review' : !!run.specRevision);
    container.hidden = !visible;
    if (!visible) { viewKey = ''; currentDraft = null; routeRoles.mount(null); return; }
    const localMode = run.status === 'awaiting_review' && run.workflowVersion === 2 ? reviewModes.get(run.id) || 'plan' : '';
    const kind = legacy ? 'legacy' : run.status === 'awaiting_spec' || !run.planRevision || localMode === 'spec' ? 'spec' : 'plan';
    const draft = getDraft(run, kind);
    currentDraft = draft;
    const revisingPlan = isConfirmedPlanEdit(run, kind);
    const signature = `${run.id}:${kind}:${localMode}:${run.status}:${run.specRevision}:${run.planRevision}:${run.decisions?.length || 0}:${revisingPlan}:${Boolean(run.specReview?.required)}`;
    if (signature === viewKey) { syncControls(); return; }
    viewKey = signature;
    const focused = container.contains(document.activeElement) ? document.activeElement : null;
    const routeFocus = routeRoles.captureFocus();
    const focusName = focused?.dataset.reviewField;
    const selection = focusName ? [focused.selectionStart, focused.selectionEnd] : null;
    const revisingSpec = isSpecRevisionFromPlan(run, kind);
    const savingOnly = revisingSpec || revisingPlan;
    const active = legacy ? true : savingOnly || run.status === (kind === 'spec' ? 'awaiting_spec' : 'awaiting_review');
    const revision = kind === 'spec' ? run.specRevision : run.planRevision;
    const version = kind === 'spec' ? run.specVersion : run.planVersion;
    const failedSpec = run.status === 'failed' && run.stages?.some(s => s.id === 'spec' && s.status === 'failed');
    container.innerHTML = `<div class="review-intro"><span class="review-check" aria-hidden="true">${failedSpec ? '!' : active ? '?' : '✓'}</span><div><h3 id="review-heading">${revisingPlan ? '修订已确认的任务' : failedSpec ? '规格整理未完成，回答已保留' : legacy ? '旧版记录：开发计划等待审阅' : revisingSpec ? '修订已确认规格' : active ? kind === 'spec' ? run.spec?.clarificationRequired ? '需要补充需求信息' : '先确认规格，再生成开发计划' : '开发计划已生成，请确认后导出' : '本次运行的确认与修订记录'}</h3><p>${revisingPlan ? '保存后需要重新确认新计划和验收清单。' : legacy ? '这条记录沿用旧版流程；本次确认仅用于导出规划文档。' : revisingSpec ? '保存新规格会使现有规格确认和开发计划失效。你需要重新确认规格，再生成并确认计划。' : active ? run.spec?.clarificationRequired ? '这不是执行故障。模型还无法确定具体功能，请回答下方问题后继续。' : '修改与确认分开记录，每次确认只对所显示的保存版本有效。' : '这里保留真实确认依据。开发任务仍需后续编码与验收。'}</p></div><button type="button" class="text-button" data-review-document="${kind === 'spec' ? 'spec.md' : 'task.md'}">${kind === 'spec' ? '查看规格文档' : '查看任务文档'}</button></div>
      ${run.workflowVersion === 2 && !run.spec?.platformDefaults && ['awaiting_spec','awaiting_review','failed'].includes(run.status) && run.stages?.find(s => s.id === 'spec')?.status === 'succeeded' ? '<div class="review-plan-basis"><p>当前统一按浏览器网页应用规划，无需填写技术方案。旧规格需要免费采用默认方案，并重新确认。</p><button type="button" class="button button-primary" data-platform-defaults>采用默认方案并重新确认</button></div>' : ''}
      ${localMode ? `<div class="review-plan-basis"><button type="button" class="text-button" data-review-mode="${revisingSpec ? 'plan' : 'spec'}">${revisingSpec ? '返回计划审阅' : '返回规格修订'}</button><p>${revisingSpec ? '尚未保存的规格草稿不会改变已确认规格。返回计划审阅时，两份草稿都会保留。' : '发现规格问题可返回修订。切换视图会保留尚未保存的计划和规格草稿。'}</p></div>` : ''}
      ${legacy ? '' : `<ol class="review-steps"><li class="${run.approvals?.spec?.revision === run.specRevision ? 'confirmed' : kind === 'spec' ? 'current' : ''}"><span>1</span><div><strong>确认规格</strong><small>第 ${escape(run.specVersion || 1)} 版 / ${escape(short(run.specRevision))}</small></div></li><li class="${run.approvals?.plan?.revision === run.planRevision && run.planRevision ? 'confirmed' : kind === 'plan' && active ? 'current' : ''}"><span>2</span><div><strong>确认开发计划</strong><small>${run.planRevision ? `第 ${escape(run.planVersion || 1)} 版 / ${escape(short(run.planRevision))}` : '规格确认后生成'}</small></div></li></ol><p class="review-version">${kind === 'spec' ? '规格' : '计划'}第 ${escape(version || 1)} 版 / ${escape(short(revision))}${run.sourceRevision ? ` / 需求快照 ${escape(short(run.sourceRevision))}` : ''}</p>`}
      ${active ? `${legacy ? '' : `<div class="review-editor">${kind === 'spec' ? specEditor(run, draft) : planEditor(run, draft)}</div>${kind === 'plan' && !revisingPlan ? '<div data-engineering-roles-host></div>' : ''}`}<div class="review-feedback-area">${field(savingOnly ? '修订说明（选填）' : '审阅意见（退回修改时必填）', 'feedback', draft.feedback, { multiline: true, rows: 2, max: 4000 })}</div><p id="review-action-error" class="inline-error" role="alert" hidden></p><button type="button" class="button button-outline" data-review-issue hidden>查看问题</button><div class="review-bottom"><div><p id="review-draft-status" class="review-help" aria-live="polite"></p><button type="button" id="review-load-current" class="text-button" hidden>放弃本地草稿，载入最新版本</button></div><div class="review-actions">${legacy ? '' : `${savingOnly ? '' : '<button type="button" class="button button-outline" data-review-action="reject">退回修改</button>'}<button type="button" class="button ${savingOnly ? 'button-primary' : 'button-outline'}" data-review-action="save">保存修订</button>`}${savingOnly ? '' : '<button type="button" class="button button-primary" id="approve-button" data-review-action="approve">确认</button>'}</div></div>` : ''}
      ${legacy ? '' : history(run)}`;
    $$('[data-review-details]').forEach((details) => {
      if (draft.opened.includes(details.dataset.reviewDetails)) details.open = true;
      details.addEventListener('toggle', () => {
        const opened = new Set(draft.opened);
        if (details.open) opened.add(details.dataset.reviewDetails); else opened.delete(details.dataset.reviewDetails);
        draft.opened = [...opened]; persist(draft);
      });
    });
    syncControls();
    routeRoles.mount($('[data-engineering-roles-host]'));
    syncControls();
    routeRoles.restoreFocus(routeFocus);
    if (focusName) {
      const input = $$('[data-review-field]').find((element) => element.dataset.reviewField === focusName);
      if (input && !input.disabled) { input.focus({ preventScroll: true }); input.setSelectionRange(...selection); }
    }
  }
  container.addEventListener('input', (event) => {
    const choice = event.target.dataset.reviewChoice;
    if (choice && currentDraft?.kind === 'plan' && !event.target.disabled) {
      const draft = currentDraft, index = Number(event.target.dataset.taskIndex), task = draft.tasks[index];
      if (!task || !['dependsOn', 'requirementIds'].includes(choice)) return;
      task[choice] = $$('[data-review-choice]').filter(element => element.dataset.reviewChoice === choice && Number(element.dataset.taskIndex) === index && element.checked).map(element => element.value);
      draft.dirty = true; draft.error = ''; persist(draft); syncControls(); onPlanDraft(); return;
    }
    const name = event.target.dataset.reviewField;
    if (!name || !currentDraft) return;
    const draft = currentDraft;
    const value = event.target.value;
    const [group, key, property] = name.split('.');
    if (group === 'feedback') draft.feedback = value;
    else {
      draft.dirty = true;
      if (group === 'spec') draft.spec[key] = value;
      if (group === 'stack') { draft.spec.stack ||= {}; draft.spec.stack[key] = value; }
      if (group === 'requirement') {
        const requirement = draft.spec.requirements[Number(key)];
        if (property === 'formatAcceptance') {
          const entries = lines(value);
          if (entries.length) requirement.formatAcceptance = entries;
          else delete requirement.formatAcceptance;
        } else requirement[property] = property === 'acceptance' ? lines(value) : value;
      }
      if (group === 'task') {
        const task = draft.tasks[Number(key)];
        task[property] = ['acceptance', 'dependsOn', 'requirementIds', 'writePaths'].includes(property) ? lines(value) : value;
        if (property === 'writePaths' && getState().run?.engineeringPlan) task.suggestedFiles = [...task.writePaths];
      }
      if (group === 'module') {
        const task = draft.tasks[Number(key)];
        task.workflowModule = { group: '', name: '', ...task.workflowModule, [property]: value };
        if (!task.workflowModule.group && !task.workflowModule.name && !getState().run?.tasks?.find(item => item.id === task.id)?.workflowModule) delete task.workflowModule;
      }
      if (group === 'answer') draft.answers[key] = value;
      if (group === 'executionMode') draft.executionMode = value;
    }
    persist(draft); syncControls();
    if (draft.kind === 'plan') onPlanDraft();
  });
  function suggestion(question, draft) {
    if (/负责人|交付时间|排期|工期/.test(question)) return null;
    const selections = {
      frontend: ['原生 HTML / CSS / JavaScript（桌面与手机浏览器）', /前端|界面形式|支持的终端/],
      backend: ['Node.js 22.21 及以上版本，原生 HTTP 服务', /后端|服务边界|实现语言/],
      storage: ['SQLite（本地持久化数据库）', /数据库|存储|数据保存|备份/],
    };
    const relevant = Object.keys(selections).filter((key) => selections[key][1].test(question));
    if (!relevant.length && /技术选型|技术栈/.test(question)) relevant.push(...Object.keys(selections));
    if (relevant.length) {
      draft.spec.stack ||= {};
      for (const key of relevant) {
        if (!draft.spec.stack[key]?.trim() || /待确认|未确定|未指定|TBD/i.test(draft.spec.stack[key])) {
          draft.spec.stack[key] = selections[key][0];
          const input = $$('[data-review-field]').find((element) => element.dataset.reviewField === `stack.${key}`);
          if (input) input.value = selections[key][0];
        }
      }
      return `建议：${relevant.map((key) => `${({ frontend: '前端', backend: '服务端', storage: '数据存储' })[key]}采用${draft.spec.stack[key]}`).join('；')}。首版在本地运行；上线部署、容量与备份安排需在实施前由团队落实。`;
    }
    if (/验收|预期输出|异常场景/.test(question)) return '建议：以各项需求中已列出的验收条件为基线，实施时记录有效输入、无效输入、权限和持久化场景的实际结果。具体业务示例由团队在编码前核对补充。';
    if (/通知|找回密码/.test(question)) return '建议：首版暂不包含邮件通知和自助找回密码，后续需求另行评估并记录。';
    if (/外部协作|外部成员/.test(question)) return '建议：首版仅允许项目内已授权成员参与，暂不开放外部协作者。';
    return '建议：首版仅实现原文明确范围；本项暂不扩展，后续变更另行评审。';
  }
  async function act(action, draft = currentDraft) {
    const { run, busy } = getState();
    if (!run || run.sourceSuperseded || !draft || busy || pending) return;
    const legacy = run.workflowVersion !== 2;
    const revisingSpec = isSpecRevisionFromPlan(run, draft.kind);
    const revisingPlan = isConfirmedPlanEdit(run, draft.kind);
    if ((revisingSpec || revisingPlan) && action !== 'save') return;
    draft.error = '';
    if (action === 'reject' && !draft.feedback.trim()) {
      draft.error = '请在审阅意见中说明需要修改的位置和原因。'; persist(draft); syncControls(); $('[data-review-field="feedback"]')?.focus(); return;
    }
    if (action === 'save' && draft.kind === 'spec' && run.mode !== 'model' && !run.spec?.clarificationRequired) {
      const invalid = !draft.spec.title?.trim() || !draft.spec.summary?.trim() || (draft.spec.requirements || []).some((r) => !r.title.trim() || !r.description.trim() || !r.acceptance.length);
      if (invalid) { draft.error = '请填写规格标题、摘要，以及每项需求的标题、描述和验收条件。'; persist(draft); syncControls(); return; }
    }
    if (action === 'save' && draft.kind === 'plan' && draft.tasks.some((task) => !task.title.trim() || !task.description.trim() || !task.acceptance.length)) {
      draft.error = '请填写每项任务的标题、描述和至少一条验收条件。'; persist(draft); syncControls(); return;
    }
    if (action === 'save' && draft.kind === 'plan') {
      const summary = planSummary(run, draft);
      if (summary.errors.length) { draft.error = summary.errors.join(' '); persist(draft); syncControls(); return; }
    }
    let apiAction;
    let payload = { feedback: draft.feedback };
    if (legacy) apiAction = 'approve';
    else {
      apiAction = `${action === 'save' ? 'revise' : action === 'reject' ? 'reject' : 'approve'}_${draft.kind}`;
      payload.revision = draft.revision;
      if (action === 'approve' && draft.kind === 'spec' && run.spec?.clarificationRequired) { apiAction = 'clarify_spec'; payload.answers = draft.answers; }
      if (apiAction === 'approve_spec' && run.specReview?.required) payload.meetingRevision = specificationMeetingBundle(run);
      if (draft.kind === 'plan') payload.specRevision = draft.specRevision;
      if (action === 'save') payload = { ...payload, ...(draft.kind === 'spec' ? { spec: draft.spec, answers: draft.answers } : { tasks: draft.tasks }) };
      if (action === 'save' && draft.kind === 'plan') {
        if (draft.executionMode) payload.executionMode = draft.executionMode;
        else if (draft.dependencyExecution === true) payload.dependencyExecution = true;
        if (run.engineeringPlan && planSummary(run, draft).changed.some(task => task.fields.some(field => field.key === 'writePaths'))) payload.confirmWritePaths = true;
      }
    }
    pending = true; syncControls();
    try {
      const savedRun = await submit(apiAction, payload);
      if (action === 'save' || action === 'approve') clearDraft(draft);
      if (revisingSpec && action === 'save') reviewModes.delete(run.id);
      if (action === 'save' && (revisingPlan || draft.graphEdited || draft.dependencyExecution || draft.executionMode)) onPlanRevised();
      viewKey = ''; render();
      toast(apiAction === 'clarify_spec' ? '回答已保存，正在根据补充信息整理规格' : action === 'save' ? '修订已保存，请核对新版本后单独确认' : action === 'reject' ? '已退回，请修改并保存为新版本' : legacy || draft.kind === 'plan' ? '已确认计划，正在导出规划文档' : '已确认规格，正在生成开发计划');
      return savedRun;
    } catch (error) {
      draft.error = error.message || '操作未保存，请稍后重试。'; persist(draft);
      try { await refresh(); } catch { /* Keep the actionable error and the original draft. */ }
    } finally { pending = false; syncControls(); }
  }
  function selectMode(mode) {
    const { run, busy } = getState();
    if (pending || busy || run?.workflowVersion !== 2 || run.status !== 'awaiting_review' || run.sourceSuperseded) return;
    reviewModes.set(run.id, mode);
    if (currentDraft) persist(currentDraft);
    render();
  }
  container.addEventListener('click', (event) => {
    const issue = event.target.closest('[data-review-issue]');
    if (issue && !issue.disabled) { inspectIssue(); return; }
    const taskButton = event.target.closest('[data-edit-task]');
    if (taskButton && !taskButton.disabled) { openTask(taskButton.dataset.editTask); return; }
    const featureButton = event.target.closest('[data-review-add-feature]');
    if (featureButton && !featureButton.disabled) { addFeature(); return; }
    const defaults = event.target.closest('[data-platform-defaults]');
    if (defaults) {
      const {run,busy}=getState(); if (pending || busy || !run || run.sourceSuperseded) return;
      pending=true; defaults.disabled=true;
      submit('use_platform_defaults',{revision:run.specRevision,spec:currentDraft?.spec ?? run.spec,answers:currentDraft?.answers ?? {}})
        .then(()=>{if(currentDraft)clearDraft(currentDraft);viewKey='';render();toast('已免费采用默认网页方案，请重新确认规格');})
        .catch(error=>{if(currentDraft){currentDraft.error=error.message;persist(currentDraft);}viewKey='';render();})
        .finally(()=>{pending=false;syncControls();});
      return;
    }
    const modeButton = event.target.closest('[data-review-mode]');
    if (modeButton) {
      if (modeButton.disabled) return;
      selectMode(modeButton.dataset.reviewMode);
      $('#review-heading')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const button = event.target.closest('[data-review-action]');
    if (button && !button.disabled) { act(button.dataset.reviewAction); return; }
    const documentButton = event.target.closest('[data-review-document]');
    if (documentButton) { showArtifact(documentButton.dataset.reviewDocument); return; }
    if (event.target.closest('#review-load-current') && currentDraft && !pending) { clearDraft(currentDraft); viewKey = ''; render(); onPlanDraft(); return; }
    const choiceBtn = event.target.closest('[data-review-choice-answer]');
    if (choiceBtn && !choiceBtn.disabled && currentDraft) {
      const qId = choiceBtn.dataset.reviewChoiceAnswer;
      const value = choiceBtn.dataset.reviewChoiceValue || '';
      const input = $$('[data-review-field]').find((element) => element.dataset.reviewField === `answer.${qId}`);
      if (!input) return;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const note = $('#review-suggestion-note');
      if (note) note.hidden = false;
      return;
    }
    const suggestAll = event.target.closest('[data-suggest-all-answers]');
    if (suggestAll && !suggestAll.disabled && currentDraft) {
      const questions = getState().run?.specQuestions || [];
      let filled = 0;
      for (const q of questions) {
        const input = $$('[data-review-field]').find((element) => element.dataset.reviewField === `answer.${q.id}`);
        if (!input || input.value.trim()) continue;
        const options = suggestQuestionOptions(q.question, q.options ?? q.choices ?? null);
        const recommended = options.find((opt) => opt.recommended) ?? options[0];
        const answer = recommended?.value || suggestion(q.question, currentDraft);
        if (!answer) continue;
        input.value = answer;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        filled += 1;
      }
      const note = $('#review-suggestion-note');
      if (note && filled > 0) note.hidden = false;
      if (filled > 0) toast(`已为 ${filled} 项未答问题填入推荐选项，可继续微调后保存修订`);
      else toast('所有问题均已填写回答');
      return;
    }
    const suggest = event.target.closest('[data-suggest-answer]');
    if (suggest && !suggest.disabled && currentDraft) {
      const q = getState().run.specQuestions[Number(suggest.dataset.suggestAnswer)];
      const input = $$('[data-review-field]').find((element) => element.dataset.reviewField === `answer.${q.id}`);
      if (!input || input.value.trim()) return;
      const answer = suggestion(q.question, currentDraft);
      if (!answer) { currentDraft.error = '负责人、优先级、交付时间和业务依赖需要项目团队确认。请填写已确认的安排。'; persist(currentDraft); syncControls(); input.focus(); return; }
      input.value = answer; input.dispatchEvent(new Event('input', { bubbles: true }));
      const note = $('#review-suggestion-note');
      if (note) note.hidden = false;
      input.focus();
    }
  });
  function openTask(id) {
    const { run, busy } = getState();
    if (busy || pending || !canEditPlanTasks(run)) return false;
    const index = run.tasks.findIndex(task => task.id === id);
    if (index < 0) return false;
    const draft = getDraft(run, 'plan'); draft.selectedTask = id; persist(draft);
    reviewModes.set(run.id, 'plan'); viewKey = ''; render();
    const details = $(`[data-review-details="task-${index}"]`);
    if (!details) return false;
    details.open = true;
    details.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    $(`[data-review-field="task.${index}.title"]`)?.focus({ preventScroll: true });
    return true;
  }
  function openRequirement(id) {
    const { run, busy } = getState();
    if (busy || pending || run?.status !== 'awaiting_spec' || run.sourceSuperseded) return false;
    const index = run.spec?.requirements?.findIndex(requirement => requirement.id === id) ?? -1;
    if (index < 0) return false;
    render();
    const details = $(`[data-review-details="requirement-${index}"]`);
    if (!details || container.hidden) return false;
    details.open = true;
    details.scrollIntoView({ block: 'start' });
    $(`[data-review-field="requirement.${index}.acceptance"]`)?.focus({ preventScroll: true });
    return true;
  }
  function taskDraft() {
    const { run } = getState();
    if (!canEditPlanTasks(run)) return null;
    const draft = getDraft(run, 'plan');
    if (!draft.dirty || draft.revision !== run.planRevision || draft.specRevision !== run.specRevision) return null;
    const summary = planSummary(run, draft);
    return { tasks: draft.tasks, changedIds: summary.changed.map(task => task.id), downstreamIds: summary.downstreamIds,
      graphEdited: draft.graphEdited === true, error: draft.error };
  }

  function editableGraphDraft() {
    const { run, busy } = getState();
    if (busy || pending || !canEditPlanTasks(run)) throw new Error('当前计划暂不可修改。');
    const draft = getDraft(run, 'plan');
    if (draft.revision !== run.planRevision || draft.specRevision !== run.specRevision) throw new Error('计划已换版，请核对并载入最新版本。');
    return draft;
  }

  function changeDependency(source, target, remove = false) {
    const draft = editableGraphDraft();
    const task = draft.tasks.find(item => item.id === target);
    if (!task || !draft.tasks.some(item => item.id === source) || source === target) throw new Error('请选择两个不同的任务。');
    if (!remove && unavailableDependencies(draft.tasks, target).has(source)) throw new Error('这条连线会形成循环。');
    const includes = task.dependsOn.includes(source);
    if (remove ? !includes : includes) return;
    task.dependsOn = remove ? task.dependsOn.filter(id => id !== source) : [...task.dependsOn, source];
    draft.graphEdited = true;
    draft.dirty = true; draft.error = ''; persist(draft);
    viewKey = ''; render(); onPlanDraft();
  }

  async function saveTaskGraph(dependencyExecution) {
    const draft = editableGraphDraft();
    if (dependencyExecution) delete draft.executionMode;
    draft.dependencyExecution = dependencyExecution; draft.graphEdited = true;
    draft.dirty = true; draft.error = ''; persist(draft);
    onPlanDraft();
    await act('save', draft);
    onPlanDraft();
  }
  return { render, selectMode, openTask, openRequirement, taskDraft, changeDependency, saveTaskGraph };
}

const STYLE = `
.planning-issue-shortcuts{display:flex;flex-wrap:wrap;gap:7px;margin:6px 0 8px}
.planning-issue-choice{display:inline-flex;align-items:center;gap:5px;min-height:32px;padding:4px 11px;border:1px solid #d7dce5;border-radius:999px;background:#fff;color:#1f2937;font:500 12.5px/1.35 inherit;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease,box-shadow 140ms ease}
.planning-issue-choice:hover:not(:disabled){border-color:#94a3b8;background:#f8fafc}
.planning-issue-choice[aria-pressed="true"]{border-color:#14171f;background:#14171f;color:#fff;box-shadow:0 1px 3px rgba(15,23,42,.15)}
.planning-issue-choice:disabled{opacity:.5;cursor:not-allowed}
.planning-issue-choice-rec{font-size:10.5px;padding:1px 5px;border-radius:999px;background:#eef2ff;color:#4338ca;font-weight:600}
.planning-issue-choice[aria-pressed="true"] .planning-issue-choice-rec{background:rgba(255,255,255,.18);color:#fff}
.planning-issue-custom-hint{margin:0;font-size:11.5px;color:#64748b}
`;

export function ensureChoiceStyles() {
  if (typeof document === 'undefined' || document.getElementById('planning-issue-choices-style')) return;
  const style = document.createElement('style');
  style.id = 'planning-issue-choices-style';
  style.textContent = STYLE;
  document.head.append(style);
}

/**
 * Generates direct clickable choices for clarification questions so users can
 * click an option instead of typing every answer from scratch.
 */
export function suggestQuestionOptions(question = '', explicitOptions = null) {
  if (Array.isArray(explicitOptions) && explicitOptions.length > 0) {
    const normalized = explicitOptions
      .map(item => (typeof item === 'string'
        ? { label: item.trim(), value: item.trim(), recommended: false }
        : { label: String(item?.label || item?.value || '').trim(), value: String(item?.value || item?.label || '').trim(), recommended: Boolean(item?.recommended) }))
      .filter(item => item.label && item.value);
    if (normalized.length > 0) {
      if (!normalized.some(item => item.recommended)) normalized[0].recommended = true;
      return normalized;
    }
  }

  const text = String(question || '').trim();
  const paren = text.match(/[（(](?:例如|比如|如)?([^）)]{2,48})[）)]/u);
  if (paren) {
    const raw = paren[1].replace(/[等。；;]+$/u, '').trim();
    // Either/or parenthetical (e.g. "例如关闭浏览器即失效，或固定7天") -> separate mutually-exclusive pills.
    if (/[，,]?\s*或\s*/u.test(raw)) {
      const alternatives = raw.split(/[，,]?\s*或\s*/u).map(s => s.trim()).filter(Boolean);
      if (alternatives.length >= 2 && alternatives.length <= 4) {
        return [
          ...alternatives.map((choice, idx) => ({
            label: choice,
            value: `采用「${choice}」方案。`,
            recommended: idx === 0,
          })),
          { label: '由平台按常规实践决定', value: '由平台按常见工程实践决定。', recommended: false },
        ];
      }
    }
    const parts = raw.split(/[、,，/／或]/u).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 6) {
      const joined = parts.join('、');
      return [
        { label: `采用：${joined}`, value: `采用「${joined}」作为可选值。`, recommended: true },
        { label: '由平台按常见实践精简定义', value: '由平台按该领域的常见简洁方案统一定义。', recommended: false },
        { label: '首版暂不细化，后续补充', value: '首版仅保留基础文本字段，后续迭代再细化。', recommended: false },
      ];
    }
  }

  // "是否需要 A，还是 B？" either-or phrasing
  const eitherOr = text.match(/是否(?:需要|支持|提供|包含)([^，,？?]{2,26})[，,]\s*还是([^？?]{2,28})[？?]?/u);
  if (eitherOr) {
    const optA = eitherOr[1].trim();
    const optB = eitherOr[2].trim();
    return [
      { label: optB, value: `${optB}，暂不扩展额外范围。`, recommended: true },
      { label: `首版需要${optA}`, value: `首版需要${optA}，按简洁可验证方案实现。`, recommended: false },
      { label: '由平台按常规实践决定', value: '由平台按常见工程实践决定首版范围。', recommended: false },
    ];
  }

  if (/是否允许|能否允许|允许[^？?]{1,24}[吗？?]/u.test(text)) {
    return [
      { label: '首版暂不允许', value: '首版暂不允许，仅限项目内部已登录成员使用。', recommended: true },
      { label: '首版允许（基础权限）', value: '首版允许，按基础角色权限控制访问范围。', recommended: false },
      { label: '由平台按常规实践决定', value: '由平台按常见安全实践决定。', recommended: false },
    ];
  }

  if (/是否需要|要不要|需不需要|是否支持|能否支持|是否包含/u.test(text)) {
    return [
      { label: '首版暂不需要', value: '首版暂不包含该功能，聚焦核心主流程。', recommended: true },
      { label: '首版需要（基础可用）', value: '首版需要包含该功能，按简洁可验证的基础方案实现。', recommended: false },
      { label: '由平台按常规实践决定', value: '由平台按常见实践决定首版范围。', recommended: false },
    ];
  }

  if (/权限|角色|谁可以|审核|审批/u.test(text)) {
    return [
      { label: '管理员与普通成员两级权限', value: '区分管理员与普通成员两级权限，敏感操作仅管理员可执行。', recommended: true },
      { label: '所有已登录成员均可操作', value: '所有已登录成员均具有同等操作权限。', recommended: false },
      { label: '由平台按常规实践决定', value: '由平台按常见安全权限实践决定。', recommended: false },
    ];
  }

  return [
    { label: '按简洁通用方案实现', value: '按简洁、通用的首版默认方案实现。', recommended: true },
    { label: '首版暂不包含', value: '首版暂不包含该项，后续版本再补充。', recommended: false },
    { label: '由平台决定', value: '由平台按常见工程实践决定。', recommended: false },
  ];
}

export function createPlanningIssue({ container, getState, submit }) {
  ensureChoiceStyles();
  const heading = container.querySelector('h3');
  const message = container.querySelector('[data-issue-message]');
  const draft = container.querySelector('[data-issue-draft]');
  const draftTitle = draft.querySelector('[data-issue-draft-title]');
  const draftDescription = draft.querySelector('[data-issue-draft-description]');
  const draftQuote = draft.querySelector('[data-issue-draft-quote]');
  const explanation = container.querySelector('[data-issue-explanation]');
  const previous = container.querySelector('[data-issue-previous]');
  const form = container.querySelector('form');
  const fields = form.querySelector('[data-issue-fields]');
  const retry = container.querySelector('[data-issue-retry]');
  const recover = container.querySelector('[data-issue-recover]');
  const fillDefaults = form.querySelector('[data-issue-fill-defaults]');
  const save = form.querySelector('[data-issue-save]');
  const proceed = form.querySelector('[data-issue-continue]');
  const status = container.querySelector('[data-issue-status]');
  const drafts = new Map();
  const automaticAttempts = new Set();
  let openedRun = '', rendered = '', pending = '', submittedIssue = '', localMessage = '', explainFailed = false;

  function key(run = getState().run) {
    return run?.id && run.planningIssue?.id ? `${run.id}:${run.planningIssue.id}` : '';
  }

  function syncDraftAndChoiceStates() {
    drafts.set(key(), collectAnswers());
    if (drafts.size > 30) drafts.delete(drafts.keys().next().value);
    for (const group of fields.querySelectorAll('[data-issue-choice-group]')) {
      const id = group.dataset.issueChoiceGroup;
      const input = fields.querySelector(`textarea[data-issue-answer="${CSS.escape(id)}"]`);
      const currentValue = input?.value.trim() ?? '';
      for (const btn of group.querySelectorAll('[data-issue-choice]')) {
        btn.setAttribute('aria-pressed', String(currentValue === btn.dataset.issueChoiceValue));
      }
    }
  }

  function questionsFor(run, issue) {
    if (issue.kind !== 'specification_meeting') return issue.qa;
    const review = run.specReview;
    const round = review?.rounds?.find(entry => entry.id === review.currentRoundId);
    const currentIssues = new Map(round?.binding?.specRevision === run.specRevision
      ? (round.issues ?? []).map(entry => [entry.id, entry]) : []);
    return issue.qa.map(question => {
      const entry = currentIssues.get(question.id);
      if (!entry) return question;
      return {
        ...question,
        prompt: question.prompt ?? entry.question,
        options: question.options ?? entry.options,
        impact: question.impact ?? entry.impact,
        requirementIds: question.requirementIds ?? entry.requirementIds,
        roles: question.roles ?? entry.roles?.map(role => round.seats?.[role] ?? role),
      };
    });
  }

  function renderChoiceGroup({ id, prompt, options, impact, requirementIds, roles }, savedAnswer) {
    const group = document.createElement('fieldset');
    group.className = 'planning-issue-choices';
    const legend = document.createElement('legend');
    legend.textContent = prompt;
    group.append(legend);
    const context = [requirementIds?.join('、'), roles?.join('、')].filter(Boolean).join(' · ');
    if (context) {
      const meta = document.createElement('p');
      meta.className = 'planning-issue-choice-context';
      meta.id = `planning-choice-context-${id}`;
      meta.textContent = context;
      group.setAttribute('aria-describedby', meta.id);
      group.append(meta);
    }
    for (const option of options) {
      const label = document.createElement('label');
      label.className = 'planning-issue-option';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = `planning-choice-${id}`;
      input.dataset.issueAnswer = id;
      input.value = option;
      input.checked = option === savedAnswer;
      const text = document.createElement('span');
      text.textContent = option;
      label.append(input, text);
      group.append(label);
    }
    if (typeof impact === 'string' && impact.trim()) {
      const details = document.createElement('details');
      details.className = 'planning-issue-impact';
      const summary = document.createElement('summary');
      summary.textContent = '查看影响';
      const content = document.createElement('p');
      content.textContent = impact;
      details.append(summary, content);
      group.append(details);
    }
    return group;
  }

  function renderQuestions(qa, answers, kind) {
    fields.replaceChildren(...qa.map(row => {
      const { id, question, previousAnswer, prompt, options, choices } = row;
      const item = document.createElement('li');
      if (kind === 'specification_meeting' && typeof prompt === 'string' && prompt.trim()
        && Array.isArray(options) && options.length >= 2 && options.every(option => typeof option === 'string' && option.trim())) {
        item.append(renderChoiceGroup(row, answers[id]));
        return item;
      }
      const field = document.createElement('div');
      const label = document.createElement('label');
      const input = document.createElement('textarea');
      field.className = 'review-field';
      input.id = `planning-answer-${id}`;
      label.htmlFor = input.id;
      label.textContent = question;
      input.dataset.issueAnswer = id;
      input.rows = kind === 'specification_meeting' ? 3 : 2;
      input.maxLength = 4000;
      input.value = answers[id] ?? '';
      field.append(label);
      if (kind !== 'specification_meeting') {
        input.placeholder = '点选上方选项，或在此输入自定义说明…';
        const suggested = suggestQuestionOptions(question, options ?? choices ?? null);
        const choiceBar = document.createElement('div');
        choiceBar.className = 'planning-issue-shortcuts';
        choiceBar.dataset.issueChoiceGroup = id;
        choiceBar.setAttribute('role', 'group');
        choiceBar.setAttribute('aria-label', `${question} 快捷选项`);

        const currentVal = (answers[id] ?? '').trim();
        for (const opt of suggested) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'planning-issue-choice';
          btn.dataset.issueChoice = id;
          btn.dataset.issueChoiceValue = opt.value;
          if (opt.recommended) btn.dataset.issueRecommended = 'true';
          btn.setAttribute('aria-pressed', String(currentVal === opt.value));
          btn.textContent = opt.label;
          if (opt.recommended) {
            const badge = document.createElement('span');
            badge.className = 'planning-issue-choice-rec';
            badge.textContent = '推荐';
            btn.append(badge);
          }
          choiceBar.append(btn);
        }
        field.append(choiceBar);
      }
      field.append(input);
      item.append(field);
      if (previousAnswer) {
        const prior = document.createElement('p');
        prior.id = `planning-prior-${id}`;
        prior.className = 'planning-issue-previous-answer';
        prior.textContent = `上次回答「${previousAnswer}」。请写出具体选择，也可以说明首版暂不包含或由系统决定。`;
        input.setAttribute('aria-describedby', prior.id);
        item.append(prior);
      }
      return item;
    }));
  }

  function answerFields() {
    return [...fields.querySelectorAll('[data-issue-answer]')];
  }

  function collectAnswers(inputs = answerFields()) {
    return Object.fromEntries(inputs.filter(input => input.type !== 'radio' || input.checked)
      .map(input => [input.dataset.issueAnswer, input.value]));
  }

  function render() {
    const { run, busy, canEdit, allowModelExplanation = true } = getState();
    const issue = run?.planningIssue;
    const visible = Array.isArray(issue?.qa) && run.id === openedRun && !run.sourceSuperseded;
    container.hidden = !visible;
    if (!visible) return false;

    const current = key(run);
    const questions = questionsFor(run, issue);
    const signature = JSON.stringify([current, issue.kind, questions]);
    if (rendered !== signature) {
      rendered = signature;
      localMessage = '';
      explainFailed = false;
      renderQuestions(questions, drafts.get(current) ?? issue.answers ?? {}, issue.kind);
    }
    const locked = busy || Boolean(pending) || !canEdit;
    const inputs = answerFields();
    const answered = Object.values(collectAnswers(inputs)).filter(value => value.trim()).length;
    const answerAction = inputs.some(input => input.type === 'radio') ? '选择' : '填写';
    heading.textContent = `查看问题 · ${issue.title}`;
    message.textContent = issue.message;
    const requirement = issue.draftRequirement;
    draft.hidden = !requirement;
    if (requirement) {
      draftTitle.textContent = `模型草案第 ${requirement.index} 条 · ${requirement.title}`;
      draftDescription.textContent = requirement.description;
      draftQuote.textContent = requirement.sourceQuote;
      draftQuote.closest('p').hidden = !requirement.sourceQuote;
    }
    explanation.textContent = issue.explanation?.explanation ?? '';
    explanation.hidden = !explanation.textContent;
    previous.textContent = issue.qa.length > 1 ? issue.answer ?? '' : '';
    previous.closest('details').hidden = !previous.textContent;
    form.hidden = !inputs.length;
    for (const input of inputs) input.disabled = locked || !issue.canSave;
    const shortcuts = fields.querySelectorAll('[data-issue-choice]');
    for (const btn of shortcuts) btn.disabled = locked || !issue.canSave;
    if (fillDefaults) {
      fillDefaults.hidden = !canEdit || !shortcuts.length;
      fillDefaults.disabled = locked || !issue.canSave;
    }
    save.hidden = proceed.hidden = !canEdit;
    save.disabled = locked || !issue.canSave || answered === 0;
    proceed.disabled = locked || !issue.canContinue || answered !== questions.length;
    retry.hidden = !canEdit || !allowModelExplanation || !issue.allowQuestions || !(issue.explanationError || explainFailed);
    retry.disabled = locked || !issue.canExplain;
    recover.hidden = !canEdit || !(issue.canRebuild || issue.canRetrySpec);
    recover.disabled = locked;

    const willExplain = canEdit && allowModelExplanation && issue.autoExplain && !automaticAttempts.has(current);
    status.textContent = pending === 'explain' || willExplain ? '正在请模型生成需要确认的问题…'
      : ['continue', 'retrySpec'].includes(pending) ? '正在用已保存的信息重新整理规格…'
        : pending === 'save' ? '正在保存回答…'
          : localMessage || issue.explanationError || (issue.pending ? '前次请求仍待核对。'
            : inputs.length ? `已${answerAction} ${answered} / ${questions.length} 项。提交后会自动核对是否还需要补充。`
              : '');
    if (submittedIssue && submittedIssue !== current) {
      submittedIssue = '';
      if (container.getClientRects().length) {
        heading.scrollIntoView({ block: 'nearest' });
        heading.focus({ preventScroll: true });
      }
    }
    if (!locked && willExplain) {
      automaticAttempts.add(current);
      if (automaticAttempts.size > 30) automaticAttempts.delete(automaticAttempts.values().next().value);
      queueMicrotask(() => {
        const latest = getState();
        if (key(latest.run) === current && latest.run.id === openedRun && !latest.busy && latest.canEdit && latest.allowModelExplanation !== false) void act('explain', true);
        else automaticAttempts.delete(current);
      });
    }
    return true;
  }

  async function act(action, automatic = false) {
    const { run, busy, canEdit, allowModelExplanation = true } = getState();
    const current = key(run), issue = run?.planningIssue;
    if (!current || busy || !canEdit || pending || action === 'explain' && !allowModelExplanation) return;
    const payload = { issueId: issue.id };
    if (action === 'explain') payload.automatic = automatic;
    else {
      payload.answers = collectAnswers();
      payload.continue = action === 'continue';
    }
    localMessage = '';
    explainFailed = false;
    pending = action;
    if (action === 'continue') submittedIssue = current;
    render();
    try {
      if (action === 'retrySpec') await submit('retry', { stageId: 'spec' });
      else await submit(action === 'explain' ? 'explain_planning_issue' : 'answer_planning_issue', payload);
      if (action === 'continue') drafts.delete(current);
      if (key() === current && action === 'save') localMessage = '回答已保存。';
    } catch (error) {
      if (action === 'continue') submittedIssue = '';
      if (key() === current) {
        localMessage = error.message || '操作未完成。';
        explainFailed = action === 'explain';
      }
    } finally {
      pending = '';
      render();
    }
  }

  fields.addEventListener('click', event => {
    const btn = event.target.closest('[data-issue-choice]');
    if (!btn || btn.disabled) return;
    event.preventDefault();
    const id = btn.dataset.issueChoice;
    const input = fields.querySelector(`textarea[data-issue-answer="${CSS.escape(id)}"]`);
    if (!input || input.disabled) return;
    input.value = btn.dataset.issueChoiceValue || '';
    syncDraftAndChoiceStates();
    localMessage = '';
    render();
  });

  if (fillDefaults) {
    fillDefaults.addEventListener('click', () => {
      if (fillDefaults.disabled) return;
      for (const group of fields.querySelectorAll('[data-issue-choice-group]')) {
        const id = group.dataset.issueChoiceGroup;
        const input = fields.querySelector(`textarea[data-issue-answer="${CSS.escape(id)}"]`);
        const rec = group.querySelector('[data-issue-recommended="true"]') || group.querySelector('[data-issue-choice]');
        if (input && !input.disabled && rec && !input.value.trim()) {
          input.value = rec.dataset.issueChoiceValue || '';
        }
      }
      syncDraftAndChoiceStates();
      localMessage = '已为未填问题填入推荐选项，可直接提交或点击任意选项调整。';
      render();
    });
  }

  fields.addEventListener('input', () => {
    syncDraftAndChoiceStates();
    localMessage = '';
    render();
  });
  retry.addEventListener('click', () => { void act('explain'); });
  recover.addEventListener('click', () => { void act(getState().run?.planningIssue?.canRebuild ? 'continue' : 'retrySpec'); });
  save.addEventListener('click', () => { void act('save'); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!proceed.disabled) void act('continue');
  });
  return {
    render,
    open({ focus = true } = {}) {
      if (openedRun !== getState().run?.id) submittedIssue = '';
      openedRun = getState().run?.id ?? '';
      if (!render()) return false;
      if (focus) {
        heading.scrollIntoView({ block: 'nearest' });
        heading.focus({ preventScroll: true });
      }
      return true;
    },
  };
}

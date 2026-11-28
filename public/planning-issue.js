export function createPlanningIssue({ container, getState, submit }) {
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
  const save = form.querySelector('[data-issue-save]');
  const proceed = form.querySelector('[data-issue-continue]');
  const status = container.querySelector('[data-issue-status]');
  const drafts = new Map();
  const automaticAttempts = new Set();
  let openedRun = '', rendered = '', pending = '', submittedIssue = '', localMessage = '', explainFailed = false;

  function key(run = getState().run) {
    return run?.id && run.planningIssue?.id ? `${run.id}:${run.planningIssue.id}` : '';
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
      const { id, question, previousAnswer, prompt, options } = row;
      const item = document.createElement('li');
      if (kind === 'specification_meeting' && typeof prompt === 'string' && prompt.trim()
        && Array.isArray(options) && options.length >= 2 && options.every(option => typeof option === 'string' && option.trim())) {
        item.append(renderChoiceGroup(row, answers[id]));
        return item;
      }
      const label = document.createElement('label');
      const title = document.createElement('span');
      const input = document.createElement('textarea');
      label.className = 'review-field';
      title.textContent = question;
      input.dataset.issueAnswer = id;
      input.rows = 3;
      input.maxLength = 4000;
      input.value = answers[id] ?? '';
      label.append(title, input);
      item.append(label);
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

  fields.addEventListener('input', () => {
    drafts.set(key(), collectAnswers());
    if (drafts.size > 30) drafts.delete(drafts.keys().next().value);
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

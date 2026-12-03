const stages = [
  { id: 'source', title: '需求输入', idle: '等待导入', active: '正在读取需求', done: '已导入' },
  { id: 'coding', title: '编写代码', idle: '等待开发', active: '正在编写代码', done: '候选已生成', usage: 'development' },
  { id: 'testing', title: '测试与审查', idle: '等待代码候选', active: '正在独立验收', done: '验收通过', usage: 'verification' },
  { id: 'delivery', title: '交付', idle: '等待验收通过', active: '正在准备源码包', done: '可下载源码' },
];

const workflowStages = [
  stages[0],
  { id: 'design', title: '设计与任务', idle: '等待需求', active: '正在编写设计与任务', done: '设计与任务已固定', usage: 'design' },
  stages[1],
  { id: 'testing', title: '独立测试', idle: '等待代码候选', active: '正在运行独立测试', done: '测试通过', usage: 'verification' },
  { id: 'review', title: '代码审查', idle: '等待测试通过', active: '正在独立审查', done: '审查通过', usage: 'review' },
  { ...stages[3], idle: '等待审查通过' },
];

const diagnosticSource = { tests: '独立测试', review: '代码审查', workflow: '运行' };
const verdictLabels = { passed: '通过', succeeded: '通过', failed: '未通过', blocked: '有阻塞', running: '进行中', stopped: '已停止' };

export function candidateDiagnostic(automatic) {
  if (!['failed', 'interrupted', 'reconciliation_required'].includes(automatic?.status) || !Array.isArray(automatic.diagnostics)) return '';
  return automatic.diagnostics.find(item => typeof item?.message === 'string' && item.message.trim())?.message.trim().slice(0, 360) ?? '';
}

export function candidateWorkflowEvidence(automatic) {
  const design = automatic.design;
  const tasks = Array.isArray(design?.tasks) ? design.tasks.filter(task => typeof task?.title === 'string').slice(0, 3) : [];
  const diagnostics = Array.isArray(automatic.diagnostics) ? automatic.diagnostics.filter(item => typeof item?.message === 'string' && item.message.trim()).slice(0, 3) : [];
  const attempts = Array.isArray(automatic.attempts) ? automatic.attempts : [];
  const recentAttempts = attempts.slice(-3);
  const evidence = [];
  if (design?.summary) evidence.push(['设计摘要', design.summary]);
  if (tasks.length) {
    const extra = design.tasks.length - tasks.length;
    evidence.push(['开发任务', `${tasks.map(task => task.title).join('、')}${extra > 0 ? `等 ${design.tasks.length} 项` : ''}`]);
  }
  for (const [index, attempt] of recentAttempts.entries()) {
    const summary = [['自检', attempt.self], ['测试', attempt.tests], ['审查', attempt.review]]
      .map(([label, result]) => [label, verdictLabels[typeof result === 'string' ? result : result?.status]])
      .filter(([, verdict]) => verdict).map(([label, verdict]) => `${label}${verdict}`);
    if (attempt.candidateCommit) summary.unshift(attempt.candidateCommit.slice(0, 12));
    if (summary.length) evidence.push([`候选记录 ${attempts.length - recentAttempts.length + index + 1}`, summary.join(' · ')]);
  }
  for (const [index, item] of diagnostics.entries()) {
    const candidate = item.candidateCommit ? `（${item.candidateCommit.slice(0, 12)}）` : '';
    evidence.push([`${diagnosticSource[item.source] ?? '运行'}问题 ${index + 1}`, `${item.message.trim().slice(0, 360)}${candidate}`]);
  }
  return { evidence, latestCandidate: attempts.at(-1)?.candidateCommit };
}

export function candidateUsage(stage) {
  if (!stage) return '';
  const calls = stage.totalModelCalls ?? (Number.isSafeInteger(stage.confirmedCalls)
    ? `已确认 ${stage.confirmedCalls}，总计未知` : '总计未知');
  const tokens = key => Number.isSafeInteger(stage.usage?.[key]) ? stage.usage[key]
    : Number.isSafeInteger(stage.observedUsage?.[key]) ? `已知 ${stage.observedUsage[key]}，总计未知` : '未知';
  return `调用 ${calls} 次 · 输入 ${tokens('inputTokens')} / 输出 ${tokens('outputTokens')} token`;
}

export function candidateDeliverySteps({ run, automatic, historical }) {
  const definitions = (automatic?.protocol ?? run?.automaticDelivery?.protocol) === 'workflow' ? workflowStages : stages;
  const delivered = automatic?.status === 'completed' && (historical || automatic.downloadAvailable === true);
  const activeId = delivered ? 'delivery' : automatic?.stage;
  const activeIndex = definitions.findIndex(stage => stage.id === activeId);
  return definitions.map((stage, index) => {
    const current = index === activeIndex;
    let state = 'idle', text = stage.idle;
    if (index < activeIndex || delivered) {
      state = 'done';
      text = stage.id === 'delivery' && historical ? '已交付' : stage.done;
    } else if (current) {
      const progress = {
        queued: ['waiting', '等待启动'],
        running: ['working', stage.active],
        stop_requested: ['waiting', '等待停止'],
        stopped: ['waiting', '已停止'],
        failed: ['failed', '未通过'],
        interrupted: ['failed', '已中断'],
        reconciliation_required: ['waiting', '状态待核对'],
        completed: ['waiting', '源码暂不可下载'],
      }[automatic.status];
      if (progress) [state, text] = progress;
    }
    const usage = candidateUsage(automatic?.usageByStage?.[stage.usage]);
    const detail = [stage.id === 'source' ? run?.sourceSnapshot?.filename : '',
      current && automatic.status !== 'completed' ? candidateDiagnostic(automatic) || automatic.message : '', usage].filter(Boolean).join(' · ');
    return { id: stage.id, title: stage.title, state, text, detail, hasUsage: Boolean(usage) };
  });
}

export function currentCandidateStep(steps, automatic) {
  return steps.find(step => step.id === automatic?.stage) ?? steps.find(step => step.state !== 'done') ?? steps.at(-1);
}

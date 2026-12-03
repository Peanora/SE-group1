const stages = [
  { id: 'source', title: '需求输入', idle: '等待导入', active: '正在读取需求', done: '已导入' },
  { id: 'coding', title: '编写代码', idle: '等待开发', active: '正在编写代码', done: '候选已生成', usage: 'development' },
  { id: 'testing', title: '测试与审查', idle: '等待代码候选', active: '正在独立验收', done: '验收通过', usage: 'verification' },
  { id: 'delivery', title: '交付', idle: '等待验收通过', active: '正在准备源码包', done: '可下载源码' },
];

export function candidateUsage(stage) {
  if (!stage) return '';
  const calls = stage.totalModelCalls ?? (Number.isSafeInteger(stage.confirmedCalls)
    ? `已确认 ${stage.confirmedCalls}，总计未知` : '总计未知');
  const tokens = key => Number.isSafeInteger(stage.usage?.[key]) ? stage.usage[key]
    : Number.isSafeInteger(stage.observedUsage?.[key]) ? `已知 ${stage.observedUsage[key]}，总计未知` : '未知';
  return `调用 ${calls} 次 · 输入 ${tokens('inputTokens')} / 输出 ${tokens('outputTokens')} token`;
}

export function candidateDeliverySteps({ run, automatic, historical }) {
  const delivered = automatic?.status === 'completed' && (historical || automatic.downloadAvailable === true);
  const activeId = delivered ? 'delivery' : automatic?.stage;
  const activeIndex = stages.findIndex(stage => stage.id === activeId);
  return stages.map((stage, index) => {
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
      current && automatic.status !== 'completed' ? automatic.message : '', usage].filter(Boolean).join(' · ');
    return { id: stage.id, title: stage.title, state, text, detail, hasUsage: Boolean(usage) };
  });
}

export function currentCandidateStep(steps, automatic) {
  return steps.find(step => step.id === automatic?.stage) ?? steps.find(step => step.state !== 'done') ?? steps.at(-1);
}

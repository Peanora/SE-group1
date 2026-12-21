import type { StageCard, StageGoal, StagePolicy, StageRule } from '../contracts';
import type { AppProfile, RunRecord } from '../types';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';

type Props = { value?: StagePolicy; change: (policy?: StagePolicy) => void; previous?: RunRecord | null };
export const supportsStages = (profile?: AppProfile) => {
  if (!profile) return true;
  return profile.archetypeId === 'web-fullstack' && profile.stackId === 'node-zero-dep-web'
    && (profile.effectiveRuntimeMode ?? profile.runtimeMode) !== 'docker';
};
export const defaultPolicy: StagePolicy = { enabled: true, activeSupervision: true, version: 1, maxDevelopers: 2, startWhen: 'quick', stages: [], failFast: false };
export const rules = { contract: '依赖已锁定约定', quick: '上一版快检通过', verified: '上一版独立验收通过', custom: '按任务分别指定' };
const priorities = ['优先', '常规', '稍后'];

export function stageWarning(policy?: StagePolicy) {
  if (!policy) return '';
  const seen = new Set<string>();
  for (const stage of policy.stages) {
    if (!stage.goal.trim()) return '请填写各阶段的可验收目标，或移除空白阶段。';
    for (const task of stage.tasks) {
      if (!task.title.trim() || seen.has(task.title.trim())) return '每张任务卡需要一个不重复的标题。';
      if (task.after && !seen.has(task.after)) return '任务顺序或标题已变化，请重新选择前置任务。';
      seen.add(task.title.trim());
    }
  }
  if (seen.size > 80) return '任务卡超过 80 张，请合并有关联的工作。';
  return '';
}

function RulePicker({ value, change, custom = false, label }: {
  value: StageGoal['startWhen']; change: (rule: StageGoal['startWhen']) => void; custom?: boolean; label: string;
}) {
  return <select aria-label={label} value={value} onChange={e => change(e.target.value as StageGoal['startWhen'])}>
    {Object.entries(rules).filter(([key]) => custom || key !== 'custom').map(([key, name]) =>
      <option key={key} value={key}>{name}</option>)}
  </select>;
}

function Card({ card, update, remove, before, gate, position }: {
  card: StageCard; update: (patch: Partial<StageCard>) => void; remove: () => void;
  before: string[]; gate: boolean; position: string;
}) {
  return <div className="ms-card">
    <div className="ms-row">
      <input aria-label={position + ' 任务标题'} placeholder="写清本卡要完成的结果" value={card.title} maxLength={180}
        onChange={e => update({ title: e.target.value })} />
      <button type="button" aria-label={'移除 ' + position} onClick={remove}><Trash2 size={14}/></button>
    </div>
    <div className="ms-grid">
      <input aria-label={position + ' 负责人'} placeholder="负责人可留空" value={card.owner ?? ''} maxLength={48}
        onChange={e => update({ owner: e.target.value })}/>
      <select aria-label={position + ' 优先级'} value={card.priority} onChange={e => update({ priority: Number(e.target.value) })}>
        {priorities.map((p, i) => <option key={p} value={i + 1}>{p}</option>)}
      </select>
      {before.length > 0 && <select aria-label={position + ' 前置任务'} value={card.after ?? ''} onChange={e => update({ after: e.target.value })}>
        <option value="">无指定前置任务</option>
        {before.map((title, i) => <option value={title} key={i}>等待 {title}</option>)}
      </select>}
      {gate && <RulePicker label={position + ' 启动条件'} value={card.startWhen} change={rule => update({ startWhen: rule as StageRule })}/>}
    </div>
  </div>;
}

export function StageEditor({ value, change, previous }: Props) {
  const stages = value?.stages ?? [];
  const revision = previous?.status === 'paused' ? previous.coordination?.scopeChange : undefined;
  const origin = revision?.base && previous ? { runId: previous.id, changeId: revision.id,
    commit: revision.base.commit, digest: revision.base.digest } : undefined;
  const update = (patch: Partial<StagePolicy>) => change({ ...(value ?? defaultPolicy), ...patch });
  const set = (index: number, patch: Partial<StageGoal>) =>
    update({ stages: stages.map((s, i) => i === index ? { ...s, ...patch } : s) });
  const move = (i: number, to: number) => {
    const next = [...stages];
    [next[i], next[to]] = [next[to], next[i]];
    update({ stages: next });
  };
  const error = stageWarning(value);
  return <section className="ms ms-editor" aria-label="主管调度设置">
    <label className="ms-toggle">
      <input type="checkbox" checked={!!value} onChange={e => change(e.target.checked ? { ...defaultPolicy } : undefined)}/>
      <strong>主管动态调度</strong><span className="ms-chip">分阶段验收</span>
    </label>
    {value && <>
      <p>主管拆分任务、分配开发人员、处理阻塞和返工。每个阶段独立验收，复盘与修复会使用本次研发额度。</p>
      {origin && revision && <div className="ms-card">
        <label className="ms-toggle"><input type="checkbox" checked={!!value.origin}
          onChange={e => update({ origin: e.target.checked ? origin : undefined })}/>
          沿用 {revision.base?.version} 源码并加入范围变更 · {origin.commit.slice(0, 10)}
        </label>
        <p>{revision.note}</p>
        <small>勾选后追加到本轮需求，冲突处采用本次变更。单独确认需求、用量，重新验收，不继承通过记录。</small>
      </div>}
      {!!value.origin && !origin && <button type="button" onClick={() => update({ origin: undefined })}>清除原阶段引用</button>}
      <div className="ms-grid">
        <label>同时开发人数
          <select value={value.maxDevelopers} onChange={e => update({ maxDevelopers: Number(e.target.value) })}>
            {[1, 2, 3].map(n => <option key={n} value={n}>{n} 人</option>)}
          </select>
        </label>
        <label>默认启动条件
          <RulePicker label="默认启动条件" value={value.startWhen} custom change={startWhen => update({ startWhen })}/>
        </label>
      </div>
      <label className="ms-toggle"><input type="checkbox" checked={!!value.allowMvpOverlap}
        onChange={e => update({ allowMvpOverlap: e.target.checked })}/>
        允许 V0 快检通过后提前开发 V1
      </label>
      <small>{value.allowMvpOverlap ? '仅提前派发符合启动条件的任务。高风险任务和下一版晋级仍需等待独立验收。' :
        '默认等 V0 独立验收通过后启动 V1。'}</small>
      <label className="ms-toggle"><input type="checkbox" disabled={value.failFast} checked={!value.failFast && !!value.activeSupervision}
        onChange={e => update({ activeSupervision: e.target.checked })}/>
        允许主管在人员空闲时调配任务，并在阶段交接时复盘
      </label>
      <label className="ms-toggle"><input type="checkbox" checked={value.failFast} onChange={e => update({ failFast: e.target.checked })}/>
        首错即停，保留现场并停止自动修复
      </label>
      {!value.failFast && <small>工具请求格式错误且整批未执行时，先由原执行人纠正。重复失败由主管保存草稿并重新派单。</small>}
      {!stages.length && <p>暂未指定里程碑。主管会根据当前需求安排阶段和负责人。</p>}
      {stages.map((s, i) => <div key={i} className="ms-editor-stage">
        <div className="ms-row">
          <strong>V{i} {i === 0 ? '最小闭环' : '阶段目标'}</strong>
          <button type="button" aria-label={'上移 V' + i} disabled={!i} onClick={() => move(i, i - 1)}><ArrowUp size={14}/></button>
          <button type="button" aria-label={'下移 V' + i} disabled={i === stages.length - 1} onClick={() => move(i, i + 1)}><ArrowDown size={14}/></button>
          <button type="button" aria-label={'移除 V' + i} onClick={() => update({ stages: stages.filter((_, j) => j !== i) })}><Trash2 size={14}/></button>
        </div>
        <textarea rows={2} maxLength={600} aria-label={'V' + i + ' 目标'} value={s.goal} placeholder="本期结束时用户能完成什么？"
          onChange={e => set(i, { goal: e.target.value })}/>
        <div className="ms-grid">
          <input maxLength={48} aria-label={'V' + i + ' 默认负责人'} value={s.owner ?? ''} placeholder="默认由主管分配" onChange={e => set(i, { owner: e.target.value })}/>
          {i === 0 || (i === 1 && !value.allowMvpOverlap) ? <small>{i ? '等待 V0 独立验收' : '先建立可运行基线'}</small> :
            <RulePicker value={s.startWhen} label={'V' + i + ' 启动条件'} custom change={startWhen => set(i, { startWhen })}/>}
        </div>
        {s.tasks.map((t, j) => <Card key={j} position={'V' + i + ' 任务 ' + (j + 1)} card={t} gate={(i >= 2 || (i === 1 && !!value.allowMvpOverlap)) && s.startWhen === 'custom'}
          before={[...stages.slice(0, i).flatMap(s => s.tasks), ...s.tasks.slice(0, j)].map(item => item.title.trim()).filter(Boolean)}
          update={patch => set(i, { tasks: s.tasks.map((v, k) => k === j ? { ...v, ...patch } : v) })}
          remove={() => set(i, { tasks: s.tasks.filter((_, k) => k !== j) })}/>)}
        <button type="button" onClick={() => set(i, { tasks: [...s.tasks, { title: '', priority: 2, startWhen: 'quick' }] })}><Plus size={14}/> 添加任务卡</button>
      </div>)}
      <button type="button" disabled={stages.length >= 16} onClick={() => update({ stages: [...stages, { goal: '', startWhen: value.startWhen, tasks: [] }] })}>
        <Plus size={14}/> 添加阶段
      </button>
      <p>依赖约定的任务可在已验版本上起草，快检通过后才试合并。最终截图、统计和交接等任务在会话中设为依赖正式交付。</p>
      {error && <p role="alert" className="ms-error">{error}</p>}
    </>}
  </section>;
}

import { useEffect, useState } from 'react';
import { ArrowRight, GitBranch, MessageSquare, ShieldCheck, Users } from 'lucide-react';
import type { RunRecord } from '../types';
import type { StageTaskView, StageRef, StageIssue, StageCheck, StageCommand, StageCoordination, StageView } from '../contracts';
import { studioApi } from '../api';
import { useRunContext } from '../RunContext';
import { rules } from './StageEditor';
import { planChangeImpact } from '../../../lib/core/stage-impact.mjs';

const labels: Record<string, string> = {
  preparing: '依据约定起草',
  running: '执行中', pending: '待派发', active: '已接单', held: '已暂停', pausing: '交接中', question: '等待答复',
  failed: '失败', cancelled: '已撤销', revoked: '已交回', ready: '待合并', integrated: '已试合并', developing: '开发中',
  checking: '快检中', frozen: '已冻结', checked: '快检通过', testing: '独立验收中', passed: '阶段通过', blocked: '等待处理',
  repairing: '修复中', rejected: '未通过', stopped: '已停止', paused: '已暂停', completed: '阶段结束',
  open: '新缺陷', assigned: '待接单', needs_review: '待核查', rechecking: '复验中', resolved: '已复验',
  environment: '运行环境', fixture: '测试夹具', business: '业务行为', integration: '集成', contract: '约定',
  interrupted: '执行中断', revoking: '撤回中',
  assessing: '主管研判中', committing: '保存分支中',
  merged: '已合入',
};
const label = (key: string) => labels[key] ?? key;
const short = (id?: string) => id?.slice(0, 10) || '—';
const time = (stamp?: string) => stamp ? new Date(stamp).toLocaleTimeString('zh-CN', { hour12: false }) : '—';
const errorText = (e: unknown) => e instanceof Error ? e.message : '操作未完成，请刷新后重试。';

type Tools = {
  send: (commands: StageCommand[]) => Promise<void>;
  show: (digest: string) => void;
  active: boolean; busy: boolean; stages: StageView[];
};

function State({ status }: { status: string }) {
  return <span className="ms-chip" data-state={status}>{label(status)}</span>;
}
function RefLink({ item, title, show }: { item?: StageRef; title: string; show: Tools['show'] }) {
  return <div className="ms-ref">
    <small>{title}</small>
    {item ? <button type="button" title={item.branch + ' · ' + item.commit} onClick={() => show(item.digest)}>
      {item.version} <code>{short(item.commit)}</code>
    </button> : <span>暂无</span>}
  </div>;
}

function Evidence({ title, value, show }: { title: string; value?: StageCheck; show: Tools['show'] }) {
  if (!value) return null;
  const passed = value.checks.filter(c => c.passed).length;
  return <details className="ms-evidence">
    <summary>{title}　{passed}/{value.checks.length} 通过 · {value.version} · {time(value.finishedAt)}</summary>
    <button type="button" onClick={() => show(value.digest)}>查看源码 {short(value.commit)}</button>
    {value.suiteHash && <small title={value.suiteHash}> 用例 {short(value.suiteHash)}</small>}
    {value.error && <pre className="ms-error">{value.error}</pre>}
    {value.reproduction && <details>
      <summary>原版独立复现 · {value.reproduction.confirmed ? '复现相同失败' : '结果不一致，待核查'} · {short(value.reproduction.commit)}</summary>
      <p>{value.reproduction.error}</p>
      {value.reproduction.checks.map((c, i) => <p key={i}>{c.passed ? '通过' : '失败'} · {c.name} {c.detail}</p>)}
    </details>}
    <ul>{value.checks.map((item, i) => <li key={i} className={item.passed ? '' : 'ms-error'}>
      {item.skipped ? '未测' : item.passed ? '通过' : '失败'} · {item.stage} {item.name}
      {item.detail && <div>{item.detail}</div>}
      {item.steps?.map((s, k) => <code key={k}>{[s.method, s.path, s.status].filter(Boolean).join(' ')}</code>)}
    </li>)}</ul>
    {!!value.deferred?.length && <p>本次未覆盖　{value.deferred.join('、')}</p>}
  </details>;
}

function TaskRow({ row, stage, tools }: { row: StageTaskView; stage: StageView; tools: Tools }) {
  const [owner, setOwner] = useState(row.owner);
  const [priority, setPriority] = useState(row.priority);
  const [note, setNote] = useState('');
  const [title, setTitle] = useState('');
  const [path, setPath] = useState(row.writePaths[0]);
  const downstream = row.id.startsWith('FIX-') ? [] :
    planChangeImpact(tools.stages, row.id).affected.filter((id: string) => id !== row.id);
  const actionable = tools.active && !row.blocker && ['held', 'running', 'pending'].includes(row.status);
  const status = stage.status === 'passed' && row.status === 'integrated' ? 'merged' : row.status;
  const post = (kind: StageCommand['kind']) => tools.send([{
    kind, taskId: row.id, expectedLease: row.lease, expectedAttempt: row.attempts,
    expectedTaskRevision: row.controlRevision ?? 0, note: note.trim(),
    ...(['assign', 'insert'].includes(kind) ? { owner: owner.trim(), priority } : {}),
    ...(kind === 'insert' ? { title: title.trim(), path } : {}),
  }]);
  return <details className="ms-task">
    <summary><span className="ms-task-head"><strong>{row.title}</strong><span>{row.owner} · P{row.priority}</span><State status={status}/></span></summary>
    <p>{row.id} · {stage.index ? rules[row.startWhen] : '建立可运行基线'} · {row.reason}</p>
    {!!row.corrections && <small>工具请求纠正 {row.corrections} 次 · 被拒收的批次未执行</small>}
    {row.recovery && <p>主管重新派单　{row.recovery.previous} → {row.recovery.owner}
      {row.recovery.cause ? ' · ' + row.recovery.cause : ''}
      {row.recovery.callIndex ? ' · 第 ' + row.recovery.callIndex + ' 项参数' : ''}
      {row.recovery.line ? ' · 第 ' + row.recovery.line + ' 行第 ' + row.recovery.column + ' 列' : ''}</p>}
    {row.requiresRecheck && <p className="ms-error">受本次范围变更影响，原结果须重验。</p>}
    {row.reused && <small>复用此前的源码 · 以本轮复验为准</small>}
    <div className="ms-meta">
      <span>需求　{row.requirementIds.join('、')}</span>
      <span>依赖　{row.dependsOn.join('、') || '无'}</span>
      <span>可写　{row.writePaths.join('、')}</span>
      {!!row.reads?.length && <span>读取　{row.reads.join('、')}</span>}
      {!!row.sharedEntities?.length && <span>更新状态　{row.sharedEntities.join('、')}</span>}
      {!!row.consumes?.length && <span>依赖状态　{row.consumes.join('、')}</span>}
      {row.preparation && <span>先行草稿　{row.preparation.base.version} · 依据 {row.preparation.parent} 的约定</span>}
      {!!row.acceptance?.length && <span>验收　{row.acceptance.join(' / ')}</span>}
      {!!row.touchedPaths.length && <span>已改　{row.touchedPaths.join('、')}</span>}
      {row.lease && <span>执行编号　{row.lease}</span>}
    </div>
    <div className="ms-row">
      {row.draft && <button type="button" onClick={() => tools.show(row.draft!.digest)}>旧稿 · {time(row.draft.at)}</button>}
      {row.branch && <button type="button" onClick={() => tools.show(row.branch!.digest)}><GitBranch size={14}/>{row.branch.branch} · {short(row.branch.commit)}</button>}
    </div>
    {row.draft?.summary && <p>{row.draft.summary}</p>}
    {actionable && <fieldset disabled={tools.busy}>
      <legend>调整任务</legend>
      <div className="ms-grid">
        <input aria-label={row.id + ' 执行人'} value={owner} onChange={e => setOwner(e.target.value)} maxLength={48}/>
        <select aria-label={row.id + ' 优先级'} value={priority} onChange={e => setPriority(Number(e.target.value))}>
          <option value={1}>优先</option><option value={2}>常规</option><option value={3}>稍后</option>
        </select>
      </div>
      <input aria-label={row.id + ' 交接说明'} placeholder="交接说明" value={note} maxLength={1200} onChange={e => setNote(e.target.value)}/>
      <p>下游依赖　{downstream.join('、') || '无'}。{row.lease && (owner !== row.owner || note) ? '先暂停旧派单并保留草稿，再从当前基线接手。' : '不会清除已通过的成果。'}</p>
      <div className="ms-row">
        <button type="button" onClick={() => void post('assign')} disabled={!owner.trim() || (owner === row.owner && priority === row.priority && !note.trim())}>提交调整</button>
        <button type="button" onClick={() => void post(row.status === 'held' ? 'resume' : 'hold')}>{row.status === 'held' ? '解除暂停' : '暂停这项'}</button>
      </div>
      {row.status === 'pending' && !row.parentId && !row.attempts && !row.id.startsWith('FIX-') &&
        <details><summary>在本卡之前插入一项工作</summary>
          <p>只在本卡的写入范围内细分。使用上方的执行人、优先级和交接说明，本卡等待新增工作完成。</p>
          <input aria-label="插入任务标题" maxLength={180} placeholder="补充任务标题" value={title} onChange={e => setTitle(e.target.value)}/>
          <select aria-label="选择可写文件" value={path} onChange={e => setPath(e.target.value)}>
            {row.writePaths.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
          <button type="button" disabled={!title.trim() || !owner.trim() || !note.trim() || !path}
            onClick={() => void post('insert')}>确认插入前置任务</button>
        </details>}
    </fieldset>}
  </details>;
}

function IssueRow({ issue, tools, selected, toggle }: {
  issue: StageIssue; tools: Tools; selected: boolean; toggle: () => void;
}) {
  const { impact } = issue;
  return <div className="ms-issue" data-resolved={!!issue.after}>
    <label className="ms-toggle">
      {!issue.after && tools.active && <input type="checkbox" checked={selected} onChange={toggle}/>}
      <strong>{issue.id} · {issue.version} · {label(impact.kind)}</strong><State status={issue.status}/>
    </label>
    <pre>{issue.error}</pre>
    <p>交给 {issue.assignedTo ?? impact.owner} · 依据 {impact.reasons.join('、')}</p>
    <p>召回 {impact.recalled.join('、') || '无'}　继续 {impact.continues.join('、') || '无'}</p>
    {issue.comments.map(c => <p key={c.time}>处理意见　{c.note}</p>)}
    <Evidence title="原始失败" value={issue.before} show={tools.show}/>
    <Evidence title="修复复验" value={issue.after} show={tools.show}/>
  </div>;
}
function VersionFiles({ run, digest, close }: { run: RunRecord; digest: string; close: () => void }) {
  const [current, setCurrent] = useState('');
  const [data, setData] = useState<{ path: string; content: string }[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    studioApi.stageEvidence(run.projectId, run.id, digest).then(result => {
      if (!live || result.digest !== digest) return;
      setData(result.files);
      setCurrent(result.files[0]?.path ?? '');
    }, e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [run.id, run.projectId, digest]);
  return <div className="ms-files" aria-label="版本源码">
    <div className="ms-row"><strong>只读快照 {short(digest)}</strong><button type="button" onClick={close}>关闭</button></div>
    {error ? <p className="ms-error">{error}</p> : !data ? <p>读取中…</p> : data.length ? <>
      <select aria-label="查看文件" value={current} onChange={e => setCurrent(e.target.value)}>
        {data.map(f => <option key={f.path}>{f.path}</option>)}
      </select>
      <pre>{data.find(f => f.path === current)?.content}</pre>
    </> : <p>空白基线</p>}
  </div>;
}

function Phase({ stage, tools }: { stage: StageView; tools: Tools }) {
  const merged = stage.tasks.filter(r => r.status === 'integrated').length;
  return <details className="ms-phase" open={['preparing', 'developing', 'repairing', 'blocked', 'testing'].includes(stage.status)}>
    <summary>
      <span className="ms-row"><strong>{stage.id}　{stage.goal}</strong><State status={stage.status}/></span>
      <small>{merged}/{stage.tasks.length} 已合入 · {stage.index ? rules[stage.startWhen] : '最小闭环'}</small>
      {stage.requiresRecheck && <strong className="ms-error">新范围待重验</strong>}
    </summary>
    <details><summary>查看接口与状态约定 · {short(stage.contractHash)}</summary><pre>{stage.contract}</pre></details>
    {stage.base && <div className="ms-row">
      <RefLink title="分支基线" item={stage.base} show={tools.show}/><ArrowRight size={14}/>
      <RefLink title={stage.candidate ? '固定候选' : '试合并'} item={stage.candidate ?? stage.work} show={tools.show}/>
    </div>}
    {stage.repair && <TaskRow key={[stage.repair.id, stage.repair.owner, stage.repair.controlRevision].join('/')} row={stage.repair} stage={stage} tools={tools}/>}
    {stage.tasks.map(t => <TaskRow row={t} key={[t.id, t.owner, t.priority, t.controlRevision].join('/')} stage={stage} tools={tools}/>)}
    <Evidence title="集成快检" value={stage.quick} show={tools.show}/>
    <Evidence title="独立验收" value={stage.qa} show={tools.show}/>
  </details>;
}

function Exceptions({ view, tools }: { view: StageCoordination; tools: Tools }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const targets = view.issues.filter(i => selected.includes(i.id) && i.status !== 'resolved'
    && view.stages[i.stageIndex]?.status !== 'passed');
  const act = (kind: 'feedback' | 'retry_check') => tools.send(targets.map(i => ({ kind, note, issueId: i.id })));
  return <>
    {view.questions.map(q => <div className="ms-card" key={q.id}>
      <strong><MessageSquare size={14}/> {q.owner} · {q.taskId}</strong><p>{q.text}</p>
      {q.answer ? <p>{q.answeredBy || '用户'} 答复　{q.sourceId ?? ''} {q.answer}</p> : tools.active && <>
        <textarea aria-label={'答复 ' + q.id} maxLength={1200} value={answers[q.id] ?? ''}
          onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })}/>
        <button type="button" disabled={tools.busy || !answers[q.id]?.trim()}
          onClick={() => void tools.send([{ kind: 'answer', questionId: q.id, note: answers[q.id] }])}>答复并交回</button>
      </>}
    </div>)}
    {!!view.issues.length && <h4>失败项与交接</h4>}
    {view.issues.map(issue => <IssueRow key={issue.id} issue={issue} tools={tools} selected={selected.includes(issue.id)}
      toggle={() => setSelected(s => s.includes(issue.id) ? s.filter(i => i !== issue.id) : [...s, issue.id])}/>)}
    {tools.active && targets.length > 0 && <div className="ms-card">
      <textarea aria-label="选中失败项的处理意见" maxLength={1200} placeholder="说明复现条件、修正方向或重新检查的理由"
        value={note} onChange={e => setNote(e.target.value)}/>
      <div className="ms-row">
        <button type="button" disabled={tools.busy || !note.trim() || targets.some(i => ['fixture','environment','contract'].includes(i.impact.kind))}
          onClick={() => void act('feedback')}>交回修复 · {targets.length}</button>
        {targets.every(i => i.status === 'needs_review') && <button type="button" disabled={tools.busy || !note.trim()}
          onClick={() => void act('retry_check')}>按原用例复查</button>}
      </div>
    </div>}
  </>;
}
function ScopeChange({ view, tools }: { view: StageCoordination; tools: Tools }) {
  const [taskId, select] = useState('');
  const [note, update] = useState('');
  const tasks = view.stages.flatMap(s => s.tasks);
  const pending = view.scopeChange;
  const preview = pending ?? (tasks.some(t => t.id === taskId) ? planChangeImpact(view.stages, taskId) : undefined);
  return <details open={!!pending} className="ms-card">
    <summary>{pending ? '已暂停原范围，等待新审批' : '预览需求变更的影响'}</summary>
    {pending ? <p>{pending.note}</p> : <>
      <label>最早需要修改的任务
        <select value={taskId} onChange={e => select(e.target.value)}>
          <option value="">选择任务</option>
          {view.stages.map(s => <optgroup key={s.id} label={s.id + ' ' + s.goal}>
            {s.tasks.map(t => <option key={t.id} value={t.id}>{t.id} · {t.title}</option>)}
          </optgroup>)}
        </select>
      </label>
      <textarea aria-label="范围变更" maxLength={1200} value={note} placeholder="说明新的业务约定和预期结果" onChange={e => update(e.target.value)}/>
    </>}
    {preview && <>
      <p>需调整 {preview.affected.length} 项　{preview.affected.join('、')}。需重验 {preview.recheck.join('、')}。</p>
      <p>可保留的基线　{preview.base?.version ?? '没有更早的已验版本'}。其他草稿保留在原执行记录内。</p>
      <ul>{preview.reasons.map(item => <li key={item.taskId}>{item.taskId} · {item.reason}</li>)}</ul>
      <p>保存后停止新增派单，等待在途工作交回。新需求另开一轮，重新确认需求和用量。</p>
      {pending ? <>
        <p>{pending.base ? '新建标准项目运行时，在分阶段交付中选择沿用该版源码和变更。' : '请更新原需求并重新确认新一轮开发。'}</p>
        <button type="button" disabled={tools.busy || view.status !== 'paused'} onClick={() =>
          void tools.send([{ kind: 'withdraw_change', changeId: pending.id }])}>撤回变更并保留原计划</button>
      </> : <button type="button" disabled={!note.trim() || tools.busy}
        onClick={() => void tools.send([{ kind: 'scope', taskId, note: note.trim() }])}>保存变更并暂停原计划</button>}
    </>}
  </details>;
}

export function StageBoard({ run, compact = false }: { run: RunRecord; compact?: boolean }) {
  const { refreshCurrentRun } = useRunContext();
  const [digest, show] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const view = run.coordination;
  if (!view) return null;
  const active = ['running', 'paused', 'interrupted_recoverable'].includes(run.status)
    && ['running', 'paused'].includes(view.status);
  const developing = view.stages.findLast(s => ['preparing', 'developing'].includes(s.status));
  const inFlight = view.leases.filter(l => l.status === 'active');
  const send = async (commands: StageCommand[]) => {
    if (busy || !active) return;
    setBusy(true);
    setNotice('');
    try {
      let paused = false;
      for (const c of commands) {
        const ack = await studioApi.stageCommand(run.projectId, run.id, view.planRevision,
          { ...c, sessionId: view.sessionId, expectedRevision: view.scheduleRevision });
        paused ||= ack.requiresResume;
      }
      setNotice(paused ? '意见已保存。确认继续运行后，主管会先处理这些指令。' : '指令已提交，以下方执行记录为准。');
      await refreshCurrentRun();
    } catch (e) { setNotice(errorText(e)); }
    finally { setBusy(false); }
  };
  const tools = { active: active && !view.scopeChange, busy, stages: view.stages, show, send };
  return <details className={'ms ms-board' + (compact ? ' ms-compact' : '')} open={!compact}>
    <summary>
      <span className="ms-row"><strong><Users size={16}/> 主管调度</strong><State status={view.status}/>
        <span>{view.stages.filter(s => s.status === 'passed').length} / {view.stages.length} 阶段</span>
      </span>
      <small>{view.events.at(-1)?.text}</small>
    </summary>
    <div className="ms-board-body">
      {view.activity && <div className="ms-meta" aria-label="实际调度记录">
        <span>同时在途开发最多 {view.activity.peak} 人</span>
        <span>{view.activity.concurrentQa.length ? '与后续开发重叠的验收　' + view.activity.concurrentQa.join('、') : '尚无跨阶段交叠'}</span>
        <span>原执行人纠正 {view.activity.corrections} 次 · 主管重派 {view.activity.reassignments} 次</span>
      </div>}
      <div className="ms-refs">
        <RefLink title={view.scopeChange ? '原计划最近通过' : '最近通过'} item={view.stable} show={show}/>
        <RefLink title="正在检查" item={view.candidate} show={show}/>
        <RefLink title={'开发草稿 ' + (developing?.id || '')} item={developing?.work} show={show}/>
      </div>
      <small>计划 {short(view.planRevision)} · 结构版本 {view.scheduleRevision}
        {view.appliedCommands != null && <> · 已生效指令 {view.appliedCommands} 条</>} · {run.stagePolicy?.failFast ? '首错即停' : '允许定向修复'} · 阶段通过后仍需全量验收</small>
      {view.origin && <p>起始源码 {short(view.origin.commit)} · 原运行 {view.origin.runId}</p>}
      {view.firstError && <pre className="ms-error">首错　{view.firstError}</pre>}
      {view.pauseReason && <p>{view.pauseReason}</p>}
      {notice && <p role="status">{notice}</p>}
      {view.lastCommand?.error && <p role="alert" className="ms-error">{view.lastCommand.error}</p>}
      {digest && <VersionFiles key={digest} run={run} digest={digest} close={() => show('')}/>}
      {!!inFlight.length && <div className="ms-current">
        {inFlight.map(l => <div key={l.id}><strong>{l.owner}</strong>　{l.taskId ?? l.base.version} · {time(l.startedAt)} 开始</div>)}
      </div>}
      <Exceptions view={view} tools={tools}/>
      {active && <ScopeChange view={view} tools={tools}/>}
      {view.stages.map(s => <Phase stage={s} tools={tools} key={s.id}/>)}
      {!!run.stageHistory?.length && <details>
        <summary>回退前的记录 · {run.stageHistory.length} 轮</summary>
        {run.stageHistory.map(old => <details key={old.sessionId} className="ms-card">
          <summary>原计划 {short(old.planRevision)} · {label(old.status)} · {old.stable?.version ?? '尚无通过版本'}</summary>
          <Exceptions view={old} tools={{ ...tools, active: false }}/>
          {old.stages.map(stage => <Phase stage={stage} key={stage.id} tools={{ ...tools, stages: old.stages, active: false }}/>)}
        </details>)}
      </details>}
      <details className="ms-feed">
        <summary>派单与交接记录 · {view.leases.length} 次派单</summary>
        {view.leases.slice().reverse().map(l => <p key={l.id}>
          {l.id} · {l.owner} · {l.taskId || l.base.version} · {label(l.status)} · {time(l.startedAt)} — {time(l.endedAt)}
          {l.error && <span className="ms-error"> {l.error}</span>}
        </p>)}
        <h4>最近 {view.events.length} 条调度事件</h4>
        {view.events.slice().reverse().map(e => <p key={e.sequence}><time>{time(e.at)}</time>　{e.text}</p>)}
      </details>
      {view.status === 'completed' && <p><ShieldCheck size={14}/> 阶段验证已收齐。正式交付状态请查看发布记录。</p>}
    </div>
  </details>;
}

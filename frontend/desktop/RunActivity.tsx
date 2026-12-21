import { useEffect, useState } from 'react';
import { ArrowUp, Bot, Check, ChevronRight, FileCode2, Terminal, X } from 'lucide-react';
import type { AutomaticDeliveryStatus, NodeTrace, RunRecord } from '../studio/types';
import { desktop, formatTokens, labels, reason, stages, stageLabel, stageState, type NativeSession } from './bridge';

export function StageStrip({ run, active, runStatus, traces, onOpen }: {
  run: RunRecord;
  active: string;
  runStatus: string;
  traces: Record<string, NodeTrace>;
  onOpen: (id: string) => void;
}) {
  const nodes = run.workflowGraph?.nodes?.filter(n => n.enabled).map(n => [n.id, n.title]) ??
    stages.filter(([id]) => traces[id]?.status !== 'skipped');
  const state = (id: string) => stageState(id, active, runStatus, traces[id]?.status);
  return (
    <div className="stageStrip" aria-label="工作流进度">
      {nodes.map(([id, name]) => {
        const status = state(id);
        const title = name + ' · ' + (labels[status] ?? status);
        return (
          <button type="button" key={id} title={title} aria-label={title}
            className={'stageSegment ' + status} onClick={() => onOpen(id)}><span /></button>
        );
      })}
    </div>
  );
}

const roles: Record<string, string> = {
  spec: '需求', engineering: '设计', coding: '编码', verification: '验证', review: '审查',
};

export function Elapsed({ since, title = '当前步骤用时' }: { since?: string | null; title?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (!since || !Number.isFinite(Date.parse(since))) return null;
  const seconds = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return <time title={title}>{Math.floor(seconds / 60)}分{String(seconds % 60).padStart(2, '0')}秒</time>;
}

const quantity = (n?: number | null) => n == null ? '未知' : n.toLocaleString('zh-CN');

export function RunStats({ run, automatic }: { run: RunRecord; automatic?: AutomaticDeliveryStatus | null }) {
  const usage = automatic?.usage ?? run.automaticDelivery?.usage;
  const running = (automatic?.status ?? run.status) === 'running';
  if (!usage?.calls && running) return <span className="runStats">等待本步用量回执</span>;
  if (!usage) return null;
  const known = usage.inputTokens != null && usage.outputTokens != null && usage.unknownUsageCalls !== usage.calls;
  const rows = Object.entries(usage.byRole ?? {});
  return (
    <details className="runStats">
      <summary title="查看本轮调用与用量">
        {running && '已记录 '}{usage.calls} 次调用
        {known && ' · ' + formatTokens((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)) + ' tokens'}
        {Boolean(usage.unknownUsageCalls) && (known ? ' · 部分未知' : ' · 用量未知')}
      </summary>
      <div className="usageTable">
        <table>
          <thead><tr><th>角色</th><th>调用</th><th>输入</th><th>输出</th></tr></thead>
          <tbody>
            {rows.map(([role, stats]) => (
              <tr key={role}><th>{roles[role] ?? role}</th><td>{stats.calls}</td>
                <td>{quantity(stats.inputTokens)}</td><td>{quantity(stats.outputTokens)}</td></tr>
            ))}
          </tbody>
          <tfoot><tr><th>合计</th><td>{usage.calls}</td>
            <td>{quantity(usage.inputTokens)}</td><td>{quantity(usage.outputTokens)}</td></tr></tfoot>
        </table>
        {usage.cachedInputTokens != null && <small>输入中含 {quantity(usage.cachedInputTokens)} 个缓存 token。</small>}
        {Boolean(usage.unknownUsageCalls) && <small>有 {usage.unknownUsageCalls} 次调用缺少用量，合计仅统计已知部分。</small>}
        {running && <small>当前步骤结束后会更新用量。</small>}
        {usage.byRoute?.map((route, i) => <small key={i} className="routeUsage">
          {route.label} · {route.executor === 'native' ? '原生' : '托管'} · {route.model} × {route.calls}
          {route.commands != null && ' · 命令 ' + route.commands + ' 条，失败 ' + route.failedCommands + ' 条'}
        </small>)}
        {!!usage.nativeTurns && <small>含 {usage.nativeTurns} 个原生回合，内部请求数不可见。</small>}
      </div>
    </details>
  );
}

type Steer = (session: NativeSession, text: string) => Promise<void>;

function NativeTask({ session, onSteer }: { session: NativeSession; onSteer: Steer }) {
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    setError('');
    try {
      await onSteer(session, text.trim());
      setText('');
      setExpanded(false);
    } catch (err) { setError(reason(err)); }
    finally { setBusy(false); }
  };
  return (
    <div className="nativeTask">
      <div className="taskHeader">
        <Bot /><b title={session.taskId}>{session.readOnly ? stageLabel(session.nodeId ?? '') : session.provider || 'Codex'}</b>
        <span>{session.readOnly ? '只读快照' : '工作区副本'}</span>
        {session.provider !== 'Antigravity' && session.provider !== 'OpenCode' && <button disabled={!session.canSteer || busy} onClick={() => setExpanded(!expanded)}>
          {expanded ? <X /> : <ChevronRight />}{expanded ? '收起' : session.canSteer ? '追加指令' : '正在连接'}
        </button>}
      </div>
      <div className="taskEvents">
        <span><Terminal />执行了 {session.commands} 条命令</span>
        {session.readOnly ? <span>{session.model}</span> : <span><FileCode2 />编辑了 {session.files.length} 个文件</span>}
        {!!session.failedCommands && <span>{session.failedCommands} 条命令失败</span>}
      </div>
      {session.files.length > 0 && <details>
        <summary>查看变更路径</summary>
        {session.files.map(file => <code key={file}>{file}</code>)}
      </details>}
      {expanded && (
        <div className="steer">
          <textarea rows={2} maxLength={4000} disabled={busy} autoFocus value={text} onChange={e => setText(e.target.value)}
            aria-label="给当前任务追加指令" placeholder="只补充给当前任务，不改变权限范围…"
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) { e.preventDefault(); void send(); }
            }} />
          <button disabled={!text.trim() || busy} title="发送追加指令" onClick={() => void send()}><ArrowUp /></button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

type Activity = { current: { phase: string; startedAt: string; count: number; model?: string; executor?: string } | null; sessions: NativeSession[] };

export function ModelActivity({ projectId, runId, onSteer }: { projectId: string; runId: string; onSteer: Steer }) {
  const [{ current, sessions }, setActivity] = useState<Activity>({ current: null, sessions: [] });
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const result = await desktop<Activity>('modelActivity', { projectId, runId });
        if (active) { setActivity(result); setError(''); }
      } catch (err) {
        if (active) { setActivity({ current: null, sessions: [] }); setError(reason(err)); }
      }
      if (active) timer = window.setTimeout(poll, 1200);
    };
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [projectId, runId]);
  return (
    <>
      {current && <div className="runMeta modelActivity">
        {current.model && <span>{current.executor === 'native' ? '原生' : '托管'} · {current.model}</span>}
        <span>{current.phase}{current.count > 1 && ' · ' + current.count + ' 个请求并行'}</span>
        <span>{current.count > 1 ? '最长已等待 ' : '已运行 '}
          <Elapsed since={current.startedAt} title="当前模型请求用时" />
        </span>
      </div>}
      {sessions.map(session => <NativeTask key={session.id} session={session} onSteer={onSteer} />)}
      {error && <p className="alert">{error}</p>}
    </>
  );
}

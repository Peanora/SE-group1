import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Clock3,
  FileCode2,
  GitBranch,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Search,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { formatDuration } from './api';
import type { AutomaticDeliveryStatus, RunRecord, SseEventFrame } from './types';
import type { AgentTurn } from '../desktop/assistant/session';
import './styles/collab-panels.css';

export type MatrixCardStatus = 'running' | 'waiting' | 'passed' | 'failed' | 'pending';

export interface MatrixAgentCard {
  id: string;
  agentName: string;
  roleBadge: string;
  stageTag: string;
  title: string;
  status: MatrixCardStatus;
  statusText: string;
  branch?: string;
  model?: string;
  files: string[];
  steps: Array<{ text: string; done?: boolean; active?: boolean }>;
  detail?: string;
  durationMs?: number | null;
  targetStageId?: string;
  targetTaskId?: string;
  needsAttention: boolean;
}

function classifyStatus(raw?: string): MatrixCardStatus {
  const s = String(raw || '').toLowerCase();
  if (['running', 'active', 'developing', 'checking', 'testing', 'preparing', 'repairing', 'in_progress', 'queued'].includes(s)) return 'running';
  if (['awaiting_human', 'awaiting_prd_approval', 'awaiting_approval', 'waiting', 'waiting_human', 'paused', 'blocked', 'held', 'question', 'approval'].includes(s)) return 'waiting';
  if (['passed', 'completed', 'succeeded', 'done', 'merged', 'integrated', 'checked'].includes(s)) return 'passed';
  if (['failed', 'error', 'rejected', 'stopped', 'interrupted', 'conflict'].includes(s)) return 'failed';
  return 'pending';
}

const STATUS_LABEL: Record<MatrixCardStatus, string> = {
  running: '执行中',
  waiting: '待确认',
  passed: '已完成',
  failed: '异常阻塞',
  pending: '排队中',
};

function buildCardsFromRun(run: RunRecord, ad: AutomaticDeliveryStatus | null, sseEvents: SseEventFrame[]): MatrixAgentCard[] {
  const cards: MatrixAgentCard[] = [];
  const traces = ad?.nodeTraces ?? run.nodeTraces ?? {};
  const taskStatuses = ad?.taskStatuses ?? run.taskStatuses ?? {};
  const workers = run.parallelIntegration?.workers ?? [];

  // 1. Staged coordination tasks (highest fidelity for MVP -> branched stages)
  if (run.coordination?.stages?.length) {
    for (const stage of run.coordination.stages) {
      for (const task of stage.tasks) {
        const st = classifyStatus(task.status);
        const files = task.touchedPaths?.length ? task.touchedPaths : task.writePaths || [];
        const steps: MatrixAgentCard['steps'] = [];
        if (task.preparation) steps.push({ text: `从 ${task.preparation.base.version} 切出草稿`, done: true });
        if (task.branch) steps.push({ text: `分支提交 ${task.branch.commit.slice(0, 7)}`, done: true });
        if (task.integrated) steps.push({ text: `已试合并到 ${task.integrated.version}`, done: true });
        if (task.blocker) steps.push({ text: `阻塞：${task.blocker}`, active: true });
        else if (st === 'running') steps.push({ text: task.reason || '正在隔离工作副本中开发…', active: true });
        else if (steps.length === 0) steps.push({ text: task.reason || '等待依赖满足后派发' });

        cards.push({
          id: `stage-${stage.id}-${task.id}`,
          agentName: task.owner || '开发席',
          roleBadge: `${stage.id} · P${task.priority}`,
          stageTag: stage.goal.slice(0, 18),
          title: `${task.id} · ${task.title}`,
          status: st,
          statusText: task.status,
          branch: task.branch?.branch || `stage/${stage.id.toLowerCase()}/${task.id.toLowerCase()}`,
          files: files.slice(0, 6),
          steps,
          detail: task.recovery ? `主管重派：${task.recovery.previous} → ${task.recovery.owner}` : task.reason,
          targetStageId: 'coding',
          targetTaskId: task.id,
          needsAttention: st === 'waiting' || st === 'failed' || Boolean(task.blocker),
        });
      }
    }
  } else if (run.tasks?.length) {
    // 2. Standard / brownfield parallel task cards
    for (const task of run.tasks) {
      const ts = taskStatuses[task.id];
      const worker = workers.find(w => w.taskId === task.id);
      const st = classifyStatus(worker?.status || ts?.status);
      const files = worker?.changedFiles || worker?.filesModified || ts?.writtenFiles || task.writePaths || [];
      const steps: MatrixAgentCard['steps'] = [];
      if (files.length) steps.push({ text: `写入范围：${files.slice(0, 3).join('、')}`, done: st === 'passed' });
      if (ts?.commitSha || worker?.commitSha) {
        steps.push({ text: `提交 ${(ts?.commitSha || worker?.commitSha || '').slice(0, 7)}`, done: true });
      }
      if (worker?.error) steps.push({ text: worker.error, active: true });
      else if (st === 'running') steps.push({ text: ts?.reason || '正在隔离工作区实现并自测…', active: true });

      cards.push({
        id: `task-${task.id}`,
        agentName: ts?.owner || task.owner || '开发 Agent',
        roleBadge: task.phase || `Layer ${ts?.layer ?? 0}`,
        stageTag: run.executionMode === 'brownfield' ? '存量 Worktree' : '沙盒开发',
        title: `${task.id} · ${task.title}`,
        status: st,
        statusText: STATUS_LABEL[st],
        branch: worker?.branchName || run.gitBranch || undefined,
        files: files.slice(0, 6),
        steps: steps.length ? steps : [{ text: task.description?.slice(0, 90) || '等待调度执行' }],
        detail: ts?.reason,
        durationMs: ts?.durationMs ?? null,
        targetStageId: 'coding',
        targetTaskId: task.id,
        needsAttention: st === 'failed' || st === 'waiting',
      });
    }
  }

  // 3. Key lifecycle agent seats (meeting / api_test / e2e_test / review / release)
  const stageMeta: Array<[string, string, string]> = [
    ['meeting', '需求三方会议席', '需求与共识'],
    ['spec', '架构规格 Agent', '设计规格'],
    ['api_test', '独立接口测试 Agent', 'HTTP 实测'],
    ['e2e_test', '桌面浏览器 QA Agent', 'Playwright E2E'],
    ['review', '独立代码审查 Agent', '缺陷审查'],
    ['release', '交付复验 Agent', '冷启动解包复验'],
  ];
  for (const [nodeId, agentName, stageTag] of stageMeta) {
    const tr = traces[nodeId];
    if (!tr) continue;
    const st = classifyStatus(tr.status);
    const liveLogs = sseEvents.filter(e => e.runId === run.id && e.nodeId === nodeId && e.message).slice(-3);
    const steps: MatrixAgentCard['steps'] = (tr.logs ?? []).slice(-3).map((l, idx, arr) => ({
      text: l.message,
      done: st === 'passed' || idx < arr.length - 1,
      active: st === 'running' && idx === arr.length - 1,
    }));
    for (const ev of liveLogs) {
      if (ev.message && !steps.some(s => s.text === ev.message)) {
        steps.push({ text: ev.message, active: st === 'running' });
      }
    }
    if (tr.testSuite) {
      steps.push({ text: `用例通过 ${tr.testSuite.passed} / 失败 ${tr.testSuite.failed}`, done: tr.testSuite.failed === 0 });
    }
    if (tr.reviewSeats) {
      steps.push({ text: `结论 ${tr.reviewSeats.verdict} · 阻塞 ${tr.reviewSeats.openBlockingIssues}`, done: tr.reviewSeats.openBlockingIssues === 0 });
    }

    cards.push({
      id: `node-${nodeId}`,
      agentName,
      roleBadge: nodeId,
      stageTag,
      title: tr.title || stageTag,
      status: st,
      statusText: STATUS_LABEL[st],
      files: [],
      steps: steps.length ? steps.slice(-4) : [{ text: tr.summary || '等待进入该阶段' }],
      detail: tr.summary,
      durationMs: tr.durationMs ?? null,
      targetStageId: nodeId,
      needsAttention: st === 'failed' || st === 'waiting',
    });
  }

  return cards;
}

function buildCardsFromTurns(turns: AgentTurn[]): MatrixAgentCard[] {
  const latest = [...turns].reverse().find(t => t.status === 'running' || t.workersLog.length > 0 || (t.routes?.length ?? 0) > 0);
  if (!latest) return [];
  const cards: MatrixAgentCard[] = [];
  for (const w of latest.workersLog) {
    const st = classifyStatus(w.status);
    cards.push({
      id: `worker-${latest.id}-${w.id}`,
      agentName: w.name,
      roleBadge: `深度 L${w.depth}`,
      stageTag: '通用会话协作者',
      title: w.goal.slice(0, 64),
      status: st,
      statusText: STATUS_LABEL[st],
      files: w.files.map(f => f.path).slice(0, 6),
      steps: [
        { text: `调用额度：${w.used ?? 0} / ${w.allowance}`, done: st === 'passed' },
        ...(w.verdict ? [{ text: `${w.verdict.accept ? '复核通过' : '退回修改'}：${w.verdict.reason}`, done: w.verdict.accept }] : []),
        ...(w.reads?.length ? [{ text: `已读文件：${w.reads.slice(0, 3).join('、')}`, done: true }] : []),
      ],
      detail: w.answer?.slice(0, 140),
      needsAttention: st === 'failed' || st === 'waiting',
    });
  }
  if (!cards.length && latest.routes?.length) {
    for (const r of latest.routes) {
      const st = classifyStatus(r.status);
      cards.push({
        id: `route-${latest.id}-${r.id}`,
        agentName: r.role || (r.kind === 'development' ? '研发工作流' : '主控协作者'),
        roleBadge: r.wave !== undefined ? `波次 W${r.wave + 1}` : r.kind,
        stageTag: '路由任务',
        title: r.goal,
        status: st,
        statusText: STATUS_LABEL[st],
        model: r.model,
        files: (r.files || []).slice(0, 6),
        steps: [{ text: r.detail || r.reason || '按依赖队列调度执行', active: st === 'running', done: st === 'passed' }],
        needsAttention: st === 'failed' || st === 'waiting',
      });
    }
  }
  return cards;
}

export function AgentMatrixView({
  run,
  automatic,
  sseEvents = [],
  turns = [],
  compact = false,
  onSelectStage,
  onSelectTask,
  onInspectFile,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  sseEvents?: SseEventFrame[];
  turns?: AgentTurn[];
  compact?: boolean;
  onSelectStage?: (stageId: string) => void;
  onSelectTask?: (taskId: string) => void;
  onInspectFile?: (path: string) => void;
}) {
  const [filter, setFilter] = useState<'all' | MatrixCardStatus>('all');
  const [layout, setLayout] = useState<'2x2' | '3x2' | '1col'>(compact ? '1col' : '2x2');
  const [query, setQuery] = useState('');
  const [focusedId, setFocusedId] = useState<string | null>(null);

  const cards = useMemo(() => {
    const runCards = run ? buildCardsFromRun(run, automatic, sseEvents) : [];
    const turnCards = turns.length ? buildCardsFromTurns(turns) : [];
    const merged = [...turnCards, ...runCards];
    const order: Record<MatrixCardStatus, number> = { waiting: 0, failed: 1, running: 2, pending: 3, passed: 4 };
    return merged.sort((a, b) => order[a.status] - order[b.status]);
  }, [run, automatic, sseEvents, turns]);

  const counts = useMemo(() => ({
    all: cards.length,
    running: cards.filter(c => c.status === 'running').length,
    waiting: cards.filter(c => c.status === 'waiting').length,
    failed: cards.filter(c => c.status === 'failed').length,
    passed: cards.filter(c => c.status === 'passed').length,
  }), [cards]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return cards.filter(c => {
      if (filter !== 'all' && c.status !== filter) return false;
      if (!q) return true;
      return `${c.agentName} ${c.title} ${c.branch || ''} ${c.roleBadge} ${c.files.join(' ')}`.toLowerCase().includes(q);
    });
  }, [cards, filter, query]);

  const focusedCard = focusedId ? cards.find(c => c.id === focusedId) || null : null;

  return (
    <section className={`cb-matrix${compact ? ' is-compact' : ''}`} data-testid="agent-matrix-view">
      <header className="cb-matrix-head">
        <div className="cb-matrix-title">
          <Activity size={16} />
          <h3>并行执行监控矩阵</h3>
          <span className="cb-pill">{counts.all} 席位</span>
          {counts.running > 0 && <span className="cb-pill is-running">执行中 {counts.running}</span>}
          {counts.waiting > 0 && <span className="cb-pill is-warn">待确认 {counts.waiting}</span>}
          {counts.failed > 0 && <span className="cb-pill is-fail">异常 {counts.failed}</span>}
        </div>
        <div className="cb-matrix-controls">
          <label className="cb-search">
            <Search size={13} />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="筛选角色、任务、分支或文件…"
              aria-label="筛选监控卡片"
            />
          </label>
          <div className="cb-seg" role="group" aria-label="网格布局">
            <button type="button" className={layout === '1col' ? 'is-active' : ''} onClick={() => setLayout('1col')}>1列</button>
            <button type="button" className={layout === '2x2' ? 'is-active' : ''} onClick={() => setLayout('2x2')}>2×2</button>
            {!compact && (
              <button type="button" className={layout === '3x2' ? 'is-active' : ''} onClick={() => setLayout('3x2')}>3×2</button>
            )}
          </div>
        </div>
      </header>

      <div className="cb-filter-bar" role="tablist" aria-label="按状态筛选 Agent">
        {(
          [
            ['all', `全部 ${counts.all}`],
            ['running', `执行中 ${counts.running}`],
            ['waiting', `待介入 ${counts.waiting}`],
            ['failed', `异常 ${counts.failed}`],
            ['passed', `已完成 ${counts.passed}`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={filter === key}
            className={`cb-filter-chip${filter === key ? ' is-active' : ''}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {focusedCard ? (
        <div className="cb-matrix-focus-card">
          <div className="cb-card-top">
            <div className="cb-card-agent">
              <i className={`cb-dot is-${focusedCard.status}`} />
              <strong>{focusedCard.agentName}</strong>
              <span className="cb-tag">{focusedCard.roleBadge}</span>
              <span className="cb-tag is-subtle">{focusedCard.stageTag}</span>
            </div>
            <button type="button" className="cb-btn" onClick={() => setFocusedId(null)}>
              <Minimize2 size={13} /> 返回矩阵
            </button>
          </div>
          <h4>{focusedCard.title}</h4>
          {focusedCard.branch && (
            <div className="cb-branch-line mono"><GitBranch size={12} /> {focusedCard.branch}</div>
          )}
          {focusedCard.detail && <p className="cb-card-detail">{focusedCard.detail}</p>}
          <ul className="cb-step-list">
            {focusedCard.steps.map((s, idx) => (
              <li key={idx} className={s.done ? 'is-done' : s.active ? 'is-active' : ''}>
                {s.done ? <CheckCircle2 size={13} /> : s.active ? <Sparkles size={13} /> : <Clock3 size={13} />}
                <span>{s.text}</span>
              </li>
            ))}
          </ul>
          {focusedCard.files.length > 0 && (
            <div className="cb-file-chips">
              {focusedCard.files.map(fp => (
                <button key={fp} type="button" className="cb-file-chip" onClick={() => onInspectFile?.(fp)}>
                  <FileCode2 size={12} /> {fp}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : visible.length === 0 ? (
        <div className="cb-empty">
          <LayoutGrid size={26} />
          <strong>暂无可监控的活跃 Agent 席位</strong>
          <p>启动研发工作流或在对话中派发协作者后，各并行分支与角色席位会实时平铺在这里。</p>
        </div>
      ) : (
        <div className={`cb-matrix-grid is-${layout}`}>
          {visible.map(card => (
            <article key={card.id} className={`cb-agent-card is-${card.status}`}>
              <div className="cb-card-top">
                <div className="cb-card-agent">
                  <i className={`cb-dot is-${card.status}`} />
                  <Bot size={14} />
                  <strong>{card.agentName}</strong>
                  <span className="cb-tag">{card.roleBadge}</span>
                </div>
                <div className="cb-card-right">
                  {card.durationMs != null && <span className="cb-mono">{formatDuration(card.durationMs)}</span>}
                  <button type="button" className="cb-icon-btn" title="放大聚焦" onClick={() => setFocusedId(card.id)}>
                    <Maximize2 size={13} />
                  </button>
                </div>
              </div>

              <div className="cb-card-title" title={card.title}>{card.title}</div>

              {card.branch && (
                <div className="cb-branch-line mono">
                  <GitBranch size={11} />
                  <span>{card.branch}</span>
                </div>
              )}

              <ul className="cb-step-list">
                {card.steps.slice(0, 3).map((s, idx) => (
                  <li key={idx} className={s.done ? 'is-done' : s.active ? 'is-active' : ''}>
                    {s.done ? <CheckCircle2 size={12} /> : s.active ? <Wrench size={12} /> : <Clock3 size={12} />}
                    <span>{s.text}</span>
                  </li>
                ))}
              </ul>

              {card.files.length > 0 && (
                <div className="cb-file-chips">
                  {card.files.slice(0, 3).map(fp => (
                    <button key={fp} type="button" className="cb-file-chip" onClick={() => onInspectFile?.(fp)}>
                      <FileCode2 size={11} /> {fp}
                    </button>
                  ))}
                  {card.files.length > 3 && <span className="cb-mono">+{card.files.length - 3}</span>}
                </div>
              )}

              <footer className="cb-card-foot">
                <span className={`cb-state-pill is-${card.status}`}>
                  {card.needsAttention && <AlertTriangle size={11} />}
                  {card.statusText}
                </span>
                <div className="cb-card-actions">
                  {card.targetTaskId && onSelectTask && (
                    <button type="button" className="cb-link-btn" onClick={() => onSelectTask(card.targetTaskId!)}>
                      定位任务 <ArrowUpRight size={12} />
                    </button>
                  )}
                  {card.targetStageId && onSelectStage && (
                    <button type="button" className="cb-link-btn" onClick={() => onSelectStage(card.targetStageId!)}>
                      {card.needsAttention ? '处理问题' : '查看详情'} <ArrowUpRight size={12} />
                    </button>
                  )}
                </div>
              </footer>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

import { useState } from 'react';
import { ArrowRight, Check, ChevronDown, ChevronRight, CircleAlert, GitBranch, Loader2, Play, RotateCcw } from 'lucide-react';
import { formatDuration } from '../api';
import { currentStage, stepsForRun, stageName, stateName } from '../ExecutionFlowChart';
import type { AutomaticDeliveryStatus, LayerCommitRecord, NodeTrace, PlanTask, RunRecord, TaskExecutionStatus } from '../types';
import { baselineState, flowReturns, incrementOrder } from './flow-model';
import { computeTopologicalRanks } from './layout';

type Props = {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  onStageSelect: (id: string) => void;
  onSelectTask: (id: string) => void;
  onShowPlan: () => void;
  onStart: () => void;
};

const standardLanes = [
  { title: '需求与设计', ids: ['intake', 'meeting', 'prd', 'spec'] },
  { title: '规划与开发', ids: ['planning', 'design_review', 'coding'] },
  { title: '独立验收与交付', ids: ['api_test', 'e2e_test', 'review', 'release'] },
];

function groupSteps(ids: string[]) {
  if (standardLanes.flatMap(lane => lane.ids).join('|') === ids.join('|')) return standardLanes;
  // Custom workflows can insert repository checkpoints and move steps across
  // the normal sections. Keep execution order when wrapping a four-cell row.
  const rows: typeof standardLanes = [];
  let cells = 0;
  for (const id of ids) {
    const width = id === 'coding' ? 2 : 1;
    if (!rows.length || cells + width > 4) {
      rows.push({ title: '自定义流程', ids: [] });
      cells = 0;
    }
    rows[rows.length - 1].ids.push(id);
    cells += width;
  }
  return rows;
}
const titles: Record<string, string> = {
  coding: '开发与自测', api_test: '接口集成测试', e2e_test: '端到端测试', review: '独立代码审查', release: '交付包复验',
};
const purpose: Record<string, string> = {
  intake: '锁定原文快照', meeting: '产品、架构、测试', prd: '功能范围与验收标准', spec: '模块、数据与接口',
  planning: '任务依赖与排期', design_review: '风险与测试计划', coding: '增量开发与单元测试',
  api_test: 'HTTP 与 SQLite', e2e_test: 'Playwright 浏览器', review: '代码与验证证据', release: 'ZIP 冷启动与复验',
};
const levels: Record<string, string> = { coding: 'L1', api_test: 'L2', e2e_test: 'L3', release: 'L4' };
const seats: Record<string, string> = { product_manager: '产品', architect: '架构', qa_engineer: '测试' };

function Evidence({ id, node, run, ad }: { id: string; node?: NodeTrace; run: RunRecord | null; ad: AutomaticDeliveryStatus | null }) {
  const suite = node?.testSuite;
  const spec = ad?.spec ?? run?.spec;
  const review = node?.reviewSeats;
  const proposal = node?.meetingAudit?.proposals ?? [];
  const prd = baselineState(run, ad).prd;
  const rv = ad?.releaseVerification;
  const repository = (run?.executionMode ?? run?.workflowGraph?.executionMode) === 'brownfield';
  if (repository && id === 'release') return <small>候选分支与追踪矩阵</small>;
  if (repository && id === 'api_test') return <small>目标仓库自带测试</small>;
  if (repository && id === 'e2e_test') return <small>存量仓库不支持浏览器验收</small>;
  if (id === 'meeting' && proposal.length) return <span className="flow-seats" aria-label="并行提案">
    {proposal.map(p => <span key={p.seatId} data-seat={p.seatId} title={p.title + ' · ' + (p.proposals?.length ?? 0) + ' 项提案'}>{seats[p.seatId] ?? p.title} <b>{p.proposals?.length ?? 0}</b></span>)}
  </span>;
  let detail = '';
  if (id === 'intake' && run?.sourceRevision) detail = '原文版本 ' + run.sourceRevision.slice(0, 8);
  if (id === 'meeting' && node?.meetingAudit?.mode === 'source') detail = '按原文登记条款';
  if (id === 'prd' && prd) detail = (prd.inScope?.length ?? 0) + ' 项功能 · ' + (prd.acceptanceCriteria?.length ?? 0) + ' 条验收';
  if (id === 'spec' && spec) detail = (spec.requirements?.length ?? 0) + ' 项设计条款 · ' + (spec.apiRoutes?.length ?? 0) + ' 个接口';
  if (id === 'planning' && run?.tasks?.length) detail = run.tasks.length + ' 项开发任务';
  if (id === 'design_review' && node?.artifacts?.some(f => f.name === 'test-plan.md')) detail = '评审报告与测试计划';
  if (review && id === 'review') detail = review.openBlockingIssues + ' 项阻塞' + (review.reportArtifact ? ' · 已提交报告' : '');
  if (id === 'release' && rv) detail = rv.status === 'checks_passed' ? 'ZIP 冷启动与复验通过' : 'ZIP 复验未通过';
  if (suite && !suite.skipped) detail = suite.passed + ' 通过 · ' + suite.failed + ' 失败' + (suite.notRun ? ' · ' + suite.notRun + ' 未执行' : '');
  return <small>{detail || purpose[id] || node?.summary || '自定义步骤'}</small>;
}

function IncrementSketch({ tasks, commits, statuses }: {
  tasks: PlanTask[]; commits: LayerCommitRecord[]; statuses: Record<string, TaskExecutionStatus>;
}) {
  const { layers, maxLayerWidth, sortedRanks } = computeTopologicalRanks(tasks);
  if (maxLayerWidth > 3 || sortedRanks.length > 8 || tasks.length > 12) {
    const count = tasks.filter(t => statuses[t.id]?.status === 'passed').length;
    return <progress value={count} max={tasks.length} aria-label="已完成的开发任务" />;
  }
  const positions = new Map<string, { x: number; y: number }>();
  const width = Math.max(150, layers.size * 25);
  const height = Math.max(30, maxLayerWidth * 24);
  sortedRanks.forEach((rank, column) => {
    const layer = layers.get(rank)!;
    layer.forEach((task, i) => positions.set(task.id, {
      x: layers.size === 1 ? width / 2 : 12 + (width - 24) * column / (layers.size - 1),
      y: height * (i + 0.5) / layer.length,
    }));
  });
  return <svg className="flow-sketch" role="img" aria-label="任务依赖，数字为实际提交顺序" viewBox={'0 0 ' + width + ' ' + height}>
    <title>连线表示任务依赖，数字表示单 Dev 的提交顺序</title>
    {tasks.flatMap(task => (task.dependsOn ?? []).map(dep => {
      const from = positions.get(dep);
      const to = positions.get(task.id)!;
      if (!from) return null;
      const half = (from.x + to.x) / 2;
      return <path key={task.id + dep} d={['M', from.x, from.y, 'C', half, from.y, half, to.y, to.x, to.y].join(' ')} />;
    }))}
    {tasks.map(t => {
      const { x, y } = positions.get(t.id)!;
      const index = commits.findIndex(c => c.taskIds.includes(t.id));
      return <g key={t.id} className={'is-' + statuses[t.id]?.status}>
        <title>{t.id + ' ' + t.title}</title>
        <circle cx={x} cy={y} r={9} />
        {index >= 0 && <text x={x} y={y} dy=".35em" textAnchor="middle">{index + 1}</text>}
      </g>;
    })}
  </svg>;
}

function Increments({ tasks, run, ad, select, showPlan }: {
  tasks: PlanTask[]; run: RunRecord; ad: AutomaticDeliveryStatus | null;
  select: Props['onSelectTask']; showPlan: () => void;
}) {
  const commits = ad?.layerCommits ?? run.layerCommits ?? [];
  const status = ad?.taskStatuses ?? run.taskStatuses ?? {};
  const ordered = incrementOrder(tasks, commits);
  return <div className="flow-increments">
    <header><b>开发增量</b><small>按提交顺序展示计划标题，未提交任务排在后面。独立验收在下一阶段执行。</small>
      <button type="button" className="tf-link" onClick={showPlan}><GitBranch size={14} />依赖图</button></header>
    <ol>{ordered.map(t => {
      const info = status[t.id];
      return <li key={t.id}><button type="button" onClick={() => select(t.id)}>
        <code>{t.id}</code><strong>{t.title}</strong>
        <span>{info?.commitSha?.slice(0, 7) ?? '—'}</span>
        <span className={'tf-state is-' + info?.status}>{info?.status === 'passed' ? '开发通过' : stateName[info?.status ?? 'pending'] ?? '待执行'}</span>
        <ChevronRight size={15} /></button></li>;
    })}</ol>
  </div>;
}

export function ExecutionMap({ run, automatic, onStageSelect, onSelectTask, onShowPlan, onStart }: Props) {
  const [expanded, setExpanded] = useState(false);
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const traces = ad?.nodeTraces ?? run?.nodeTraces ?? {};
  const baseline = baselineState(run, ad);
  const tasks = run?.tasks ?? [];
  const taskStatuses = ad?.taskStatuses ?? run?.taskStatuses ?? {};
  const passed = tasks.filter(task => taskStatuses[task.id]?.status === 'passed').length;
  const steps = stepsForRun(run, ad);
  const lanes = groupSteps(steps.map(s => s.id));
  const completed = steps.filter(s => s.status === 'passed').length;
  const returns = flowReturns(run, ad);
  const current = run ? currentStage(run, ad) : '';
  const brownfield = (run?.executionMode ?? run?.workflowGraph?.executionMode) === 'brownfield';
  const active = steps.filter(s => s.id !== 'prd' && s.status !== 'skipped').length;
  function block(id: string) {
    const { icon: Icon, label, status: nodeStatus } = steps.find(s => s.id === id)!;
    const trace = traces[id];
    const status = id === 'prd' ? baseline.status : nodeStatus;
    const isDev = id === 'coding';
    const statusLabel = id === 'prd' ? baseline.label : stateName[status] ?? status;
    const name = brownfield ? label : (titles[id] ?? label);
    const level = !brownfield && levels[id];
    const caption = id === 'meeting' && trace?.meetingAudit?.proposals?.length ? '并行提案' :
      id === 'prd' ? 'SRS 文档' : isDev ? (brownfield ? '仓库变更' : '单 Dev · 增量开发') :
      id === 'api_test' && !brownfield ? 'HTTP + SQLite' : id === 'e2e_test' && !brownfield ? 'Playwright' :
      id === 'review' ? 'Review' : id === 'release' && !brownfield ? 'ZIP' : '';
    return <div key={id} className={'flow-block flow-' + id + ' is-' + status} data-active={current === id || undefined}>
      <button type="button" className="flow-step" data-flow-step={id} data-status={status} disabled={!run}
        onClick={() => onStageSelect(id)}>
        <span className="flow-title"><Icon size={17} /><b>{name}</b>{level && <em>{level}</em>}</span>
        <span className="flow-markers">
          <span className={'tf-state is-' + status}>
            {status === 'passed' && <Check size={12} />}{status === 'failed' && <CircleAlert size={12} />}
            {status === 'running' && <Loader2 className="st-spin" size={12} />}{statusLabel}
          </span>
          {trace?.durationMs != null && <time>{formatDuration(trace.durationMs)}</time>}
          {caption && <span>{caption}</span>}
        </span>
        {status === 'skipped' ? <small>本轮未执行</small> : <Evidence id={id} node={trace} run={run} ad={ad} />}
      </button>
      {isDev && tasks.length > 0 && <button type="button" className="flow-expand" data-testid="toggle-increments"
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <IncrementSketch tasks={tasks} commits={ad?.layerCommits ?? run?.layerCommits ?? []} statuses={taskStatuses} />
        {expanded ? '收起增量' : '展开增量'} {passed}/{tasks.length}<ChevronDown size={14} />
      </button>}
    </div>;
  }

  return <div className="flow-scroll" data-testid="execution-map">
    <div className="flow-board">
      <header className="flow-intro">
        <h2>{!run ? '标准流程预览' : brownfield ? '存量项目流程' : (ad?.workflowTemplate ?? run.workflowTemplate) === 'fast' ? '快速流程' : '项目执行流程'}</h2>
        {run ? <span>{completed} / {active} 步通过</span> : <button type="button" className="st-btn st-btn-primary st-btn-sm" onClick={onStart}><Play size={14} />启动工作流</button>}
        {run && <small>点击节点查看记录</small>}
      </header>
      {lanes.map(({ title, ids }, i) => <section key={ids[0]} className="flow-lane" aria-label={title}>
        <div className="flow-lane-head"><span aria-hidden="true">{String(i + 1).padStart(2, '0')}</span><h3>{title}</h3>
          {ids.includes('coding') && tasks.length > 0 && <button type="button" className="tf-link" onClick={onShowPlan}><GitBranch size={14} />开发依赖</button>}
        </div>
        <div className="flow-row">{ids.map(block)}</div>
        {ids.includes('coding') && expanded && run && tasks.length > 0 && <Increments tasks={tasks} run={run} ad={ad} select={onSelectTask} showPlan={onShowPlan} />}
      </section>)}
      {!!returns.length && <section className="flow-returns" aria-label="返工与重试">
        <h3><RotateCcw size={15} /> 返工与重试</h3>
        {returns.map(({ from, to, label }, i) => <div data-return-path="" key={i}>
          <small>{label}</small>
          {from && <><button type="button" onClick={() => onStageSelect(from)}>{stageName(from)}</button><ArrowRight size={14} /></>}
          <button type="button" onClick={() => onStageSelect(to)}>{stageName(to)}</button>
        </div>)}
      </section>}
    </div>
  </div>;
}

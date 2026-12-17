import { useMemo, useState } from 'react';
import {
  Bot,
  Check,
  Circle,
  CircleAlert,
  CircleDashed,
  Clock3,
  FileCode2,
  GitBranch,
  Layers,
  LoaderCircle,
  Sparkles,
  Users,
} from 'lucide-react';
import type { AutomaticDeliveryStatus, NodeTrace, RunRecord } from '../studio/types';
import { labels, stageLabel, stageState, stages } from './bridge';
import type { AgentTurn } from './assistant/session';

export type GraphNode = {
  id: string;
  title: string;
  subtitle?: string;
  status: string;
  deps: string[];
  badge?: string;
  detail?: string;
  files?: string[];
  kind?: 'stage' | 'route' | 'task' | 'worker' | 'step' | 'preview';
  stageId?: string;
};

const NODE_W = 148;
const NODE_H = 60;
const COL_GAP = 160;
const ROW_GAP = 90;
const PAD_X = 16;
const PAD_Y = 20;

function normalizeStatus(status?: string): string {
  if (!status) return 'pending';
  if (['completed', 'passed', 'succeeded'].includes(status)) return 'passed';
  if (['running', 'active', 'in_progress'].includes(status)) return 'running';
  if (['failed', 'error', 'declined'].includes(status)) return 'failed';
  if (status.startsWith('awaiting_') || status === 'question' || status === 'approval' || status === 'waiting')
    return 'awaiting';
  if (status === 'skipped') return 'skipped';
  return 'pending';
}

function layoutDag(nodes: GraphNode[]) {
  if (!nodes.length) return { width: 320, height: 140, points: new Map<string, { x: number; y: number }>(), edges: [] as { from: string; to: string; path: string; active: boolean }[] };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();

  function rank(id: string): number {
    const cached = levels.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const node = byId.get(id);
    const validDeps = (node?.deps ?? []).filter((d) => d !== id && byId.has(d));
    const level = validDeps.length ? 1 + Math.max(...validDeps.map(rank)) : 0;
    visiting.delete(id);
    levels.set(id, level);
    return level;
  }

  const rows = new Map<number, GraphNode[]>();
  for (const n of nodes) {
    const r = rank(n.id);
    rows.set(r, [...(rows.get(r) ?? []), n]);
  }

  const maxCols = Math.max(1, ...Array.from(rows.values(), (row) => row.length));
  const width = Math.max(300, maxCols * COL_GAP + PAD_X * 2);
  const points = new Map<string, { x: number; y: number }>();

  for (const [level, list] of rows) {
    list.forEach((n, i) => {
      const x = width / 2 + COL_GAP * (i - (list.length - 1) / 2);
      const y = PAD_Y + NODE_H / 2 + level * ROW_GAP;
      points.set(n.id, { x, y });
    });
  }

  const edges: { from: string; to: string; path: string; active: boolean }[] = [];
  for (const n of nodes) {
    const b = points.get(n.id);
    if (!b) continue;
    n.deps.forEach((depId, idx) => {
      const a = points.get(depId);
      if (!a || depId === n.id) return;
      const y1 = a.y + NODE_H / 2;
      const y2 = b.y - NODE_H / 2;
      const midY = (y1 + y2) / 2;
      const span = b.y - a.y;
      const path =
        span > ROW_GAP * 1.15 && Math.abs(a.x - b.x) < 8
          ? `M ${a.x} ${y1} C ${a.x + (idx % 2 ? -64 : 64)} ${y1 + 28}, ${b.x + (idx % 2 ? -64 : 64)} ${y2 - 28}, ${b.x} ${y2}`
          : `M ${a.x} ${y1} C ${a.x} ${midY}, ${b.x} ${midY}, ${b.x} ${y2}`;
      const fromState = normalizeStatus(byId.get(depId)?.status);
      const toState = normalizeStatus(n.status);
      const active = toState === 'running' || (fromState === 'passed' && toState === 'passed');
      edges.push({ from: depId, to: n.id, path, active });
    });
  }

  const height = Math.max(160, rows.size * ROW_GAP + PAD_Y * 2 - (ROW_GAP - NODE_H));
  return { width, height, points, edges };
}

function StatusIcon({ state }: { state: string }) {
  const norm = normalizeStatus(state);
  if (norm === 'passed') return <Check />;
  if (norm === 'failed') return <CircleAlert />;
  if (norm === 'running') return <LoaderCircle className="spin" />;
  if (norm === 'awaiting') return <Clock3 />;
  if (norm === 'skipped') return <CircleDashed />;
  return <Circle />;
}

export function buildOrchestrationGraph({
  run,
  automatic,
  turns,
  repository,
  short,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  turns: AgentTurn[];
  repository: boolean;
  short: boolean;
}): {
  mode: 'agent-routes' | 'run-tasks' | 'run-stages' | 'agent-steps' | 'preview';
  heading: string;
  caption: string;
  nodes: GraphNode[];
} {
  // 1. Check latest pure-chat turn with explicit orchestrated routes or dev work tasks
  const latestTurn = [...turns].reverse().find((t) => (t.routes?.length ?? 0) > 0 || (t.workflow?.report?.work?.tasks?.length ?? 0) > 0);
  if (latestTurn?.routes?.length) {
    const nodes: GraphNode[] = latestTurn.routes.map((r) => ({
      id: r.id,
      title: r.id,
      subtitle: r.goal,
      status: r.status,
      deps: r.after ?? [],
      badge: r.kind === 'development' ? '研发流程' : r.kind === 'worker' ? r.role || '协作者' : '主控',
      detail: [r.goal, r.detail, r.model ? `模型：${r.model}` : ''].filter(Boolean).join('\n'),
      files: r.files,
      kind: 'route',
    }));
    return {
      mode: 'agent-routes',
      heading: '智能体任务编排图',
      caption: `${nodes.filter((n) => normalizeStatus(n.status) === 'passed').length} / ${nodes.length} 任务完成`,
      nodes,
    };
  }

  // 2. Check formal run parallel tasks (WBS / DAG)
  if (run?.tasks?.length) {
    const taskMap = run.taskStatuses ?? automatic?.taskStatuses ?? {};
    const nodes: GraphNode[] = run.tasks.map((t) => {
      const deps =
        (t as { dependsOn?: string[]; dependencies?: string[]; after?: string[] }).dependsOn ??
        (t as { dependencies?: string[] }).dependencies ??
        (t as { after?: string[] }).after ??
        [];
      const st = taskMap[t.id]?.status ?? (run.status === 'completed' ? 'passed' : 'pending');
      return {
        id: t.id,
        title: t.title || t.id,
        subtitle: t.description,
        status: st,
        deps,
        badge: t.writePaths?.length ? `${t.writePaths.length} 文件` : '开发任务',
        detail: t.description,
        files: t.writePaths,
        kind: 'task',
        stageId: 'coding',
      };
    });
    return {
      mode: 'run-tasks',
      heading: '研发任务依赖图',
      caption: `${nodes.filter((n) => normalizeStatus(n.status) === 'passed').length} / ${nodes.length} 子任务通过`,
      nodes,
    };
  }

  // 3. Check chat-linked development work tasks
  const devWork = latestTurn?.workflow?.report?.work;
  if (devWork?.tasks?.length) {
    const nodes: GraphNode[] = devWork.tasks.map((t) => ({
      id: t.id,
      title: t.title || t.id,
      subtitle: t.batch ? `并行批次 ${t.batch}` : '研发子任务',
      status: t.status || 'pending',
      deps: t.after ?? [],
      badge: t.commit ? t.commit.slice(0, 7) : '任务',
      kind: 'task',
    }));
    return {
      mode: 'run-tasks',
      heading: '研发分工编排图',
      caption: `${devWork.passed} / ${devWork.total} 项通过`,
      nodes,
    };
  }

  // 4. Formal run stage pipeline graph
  if (run) {
    const traces = run.nodeTraces ?? automatic?.nodeTraces ?? {};
    const active = run.pendingHumanNodeId ?? automatic?.phase ?? run.currentNodeId ?? '';
    const activeStatus = automatic?.status ?? run.automaticDelivery?.status ?? run.status;
    const enabled = run.workflowGraph?.nodes?.filter((n) => n.enabled);
    const list: { id: string; title: string; dependsOn?: string[] }[] = enabled?.length
      ? enabled.map((n) => ({ id: n.id, title: n.title, dependsOn: n.dependsOn }))
      : stages.map(([id, title]) => ({ id, title }));
    const idSet = new Set(list.map((item) => item.id));

    const nodes: GraphNode[] = list.map((item, idx) => {
      const explicitDeps = (item.dependsOn ?? []).filter((src) => idSet.has(src));
      const deps = explicitDeps.length ? explicitDeps : idx > 0 ? [list[idx - 1].id] : [];
      const trace: NodeTrace | undefined = traces[item.id];
      const st = stageState(
        item.id,
        active,
        activeStatus,
        trace?.status ?? run.stages?.find((s) => s.id === item.id)?.status,
      );
      return {
        id: item.id,
        title: item.title,
        subtitle: trace?.agentRole || stageLabel(item.id),
        status: st,
        deps,
        badge: labels[st] ?? st,
        detail: trace?.summary,
        kind: 'stage',
        stageId: item.id,
      };
    });
    return {
      mode: 'run-stages',
      heading: '工作流阶段编排',
      caption: `${nodes.filter((n) => normalizeStatus(n.status) === 'passed').length} / ${nodes.length} 阶段通过`,
      nodes,
    };
  }

  // 5. Latest pure-chat turn steps & workers (even without explicit route tool)
  const activeTurn = turns.at(-1);
  if (activeTurn && (activeTurn.steps.length > 0 || activeTurn.workersLog.length > 0)) {
    const nodes: GraphNode[] = [];
    const rootId = 'goal';
    nodes.push({
      id: rootId,
      title: '对话目标',
      subtitle: activeTurn.goal.slice(0, 32),
      status: 'passed',
      deps: [],
      badge: '输入',
      detail: activeTurn.goal,
      kind: 'step',
    });

    if (activeTurn.workersLog.length > 0) {
      const workerIds: string[] = [];
      for (const w of activeTurn.workersLog) {
        const wid = 'w-' + w.id;
        workerIds.push(wid);
        nodes.push({
          id: wid,
          title: w.name,
          subtitle: w.goal.slice(0, 32),
          status: w.status,
          deps: [rootId],
          badge: `${w.used ?? 0}/${w.allowance} 次`,
          detail: w.verdict?.reason || w.answer || w.goal,
          files: w.files.map((f) => f.path),
          kind: 'worker',
        });
      }
      nodes.push({
        id: 'summary',
        title: activeTurn.files.length ? `汇总交付 (${activeTurn.files.length} 文件)` : '汇总回复',
        subtitle: labels[activeTurn.status] ?? activeTurn.status,
        status: activeTurn.status,
        deps: workerIds,
        badge: '主控',
        files: activeTurn.files.map((f) => f.path),
        kind: 'step',
      });
    } else {
      let prev = rootId;
      activeTurn.steps.slice(-6).forEach((s) => {
        nodes.push({
          id: s.id,
          title: s.title,
          subtitle: s.detail.slice(0, 34),
          status: s.status,
          deps: [prev],
          badge: s.agent || 'Agent',
          detail: s.detail,
          kind: 'step',
        });
        prev = s.id;
      });
    }

    return {
      mode: 'agent-steps',
      heading: '本轮执行轨迹图',
      caption: `${activeTurn.steps.length} 步 · ${activeTurn.calls.length}/${activeTurn.limit} 次调用`,
      nodes,
    };
  }

  // 6. Clean preview harness architecture when idle
  const previewNodes: GraphNode[] = repository
    ? [
        { id: 'intake', title: '理解仓库上下文', subtitle: '只读扫描结构与代码', status: 'pending', deps: [], badge: '对话入口', kind: 'preview' },
        { id: 'plan', title: '拆解并行任务', subtitle: '规划改动范围与检查点', status: 'pending', deps: ['intake'], badge: '规划', kind: 'preview' },
        { id: 'code', title: '独立副本开发', subtitle: 'Worktree 隔离修改', status: 'pending', deps: ['plan'], badge: '编码', kind: 'preview' },
        { id: 'verify', title: '测试与独立审查', subtitle: '自动运行测试与审校', status: 'pending', deps: ['plan'], badge: '验收', kind: 'preview' },
        { id: 'release', title: '候选分支交付', subtitle: '输出 Diff 与验证报告', status: 'pending', deps: ['code', 'verify'], badge: '交付', kind: 'preview' },
      ]
    : short
      ? [
          { id: 'intake', title: '对话理解需求', subtitle: '自然语言直接描述目标', status: 'pending', deps: [], badge: '对话', kind: 'preview' },
          { id: 'spec', title: '规格与快速开发', subtitle: '生成结构与核心实现', status: 'pending', deps: ['intake'], badge: '构建', kind: 'preview' },
          { id: 'test', title: '自动验证与审查', subtitle: '接口测试与浏览器实测', status: 'pending', deps: ['spec'], badge: '验收', kind: 'preview' },
          { id: 'release', title: '交付成品包', subtitle: '文件预览与一键导出', status: 'pending', deps: ['test'], badge: '交付', kind: 'preview' },
        ]
      : [
          { id: 'intake', title: '对话理解目标', subtitle: '文件、资料或软件需求', status: 'pending', deps: [], badge: 'HANSER', kind: 'preview' },
          { id: 'plan', title: '需求澄清与规划', subtitle: '拆解任务与验收口径', status: 'pending', deps: ['intake'], badge: '编排', kind: 'preview' },
          { id: 'exec', title: '多 Agent 并行执行', subtitle: '分析 / 编码 / 计算协作', status: 'pending', deps: ['plan'], badge: '执行', kind: 'preview' },
          { id: 'check', title: '独立验收与复核', subtitle: '测试、实测与证据留痕', status: 'pending', deps: ['plan'], badge: '复核', kind: 'preview' },
          { id: 'release', title: '成果交付与预览', subtitle: '文件直览与版本追踪', status: 'pending', deps: ['exec', 'check'], badge: '交付', kind: 'preview' },
        ];

  return {
    mode: 'preview',
    heading: 'HANSER 编排蓝图',
    caption: '发一条消息即可自动编排任务',
    nodes: previewNodes,
  };
}

export function TaskGraph({
  run,
  automatic,
  turns,
  repository,
  short,
  onSelectStage,
  onOpenFile,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  turns: AgentTurn[];
  repository: boolean;
  short: boolean;
  onSelectStage?: (stageId: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const graph = useMemo(
    () => buildOrchestrationGraph({ run, automatic, turns, repository, short }),
    [run, automatic, turns, repository, short],
  );
  const { width, height, points, edges } = useMemo(() => layoutDag(graph.nodes), [graph.nodes]);
  const [selectedId, setSelectedId] = useState<string>('');
  const selected = graph.nodes.find((n) => n.id === selectedId);

  return (
    <div className="tgWrap">
      <div className="tgHeader">
        <div className="tgTitle">
          {graph.mode === 'agent-routes' ? (
            <Sparkles />
          ) : graph.mode === 'run-tasks' ? (
            <GitBranch />
          ) : graph.mode === 'agent-steps' ? (
            <Users />
          ) : (
            <Layers />
          )}
          <strong>{graph.heading}</strong>
        </div>
        <span className="tgCaption">{graph.caption}</span>
      </div>

      <div className="tgViewport" aria-label="编排任务图">
        <div className="tgCanvas" style={{ width, height }}>
          <svg className="tgSvg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
            <defs>
              <marker id="tgArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 1 1.5 L 8.5 5 L 1 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
            </defs>
            {edges.map((edge) => {
              const highlight = selectedId && (edge.from === selectedId || edge.to === selectedId);
              return (
                <path
                  key={`${edge.from}->${edge.to}`}
                  d={edge.path}
                  className={
                    'tgEdge' +
                    (edge.active ? ' isActive' : '') +
                    (highlight ? ' isHighlight' : '')
                  }
                  markerEnd="url(#tgArrow)"
                />
              );
            })}
          </svg>

          {graph.nodes.map((node) => {
            const pt = points.get(node.id);
            if (!pt) return null;
            const norm = normalizeStatus(node.status);
            const isSelected = selectedId === node.id;
            return (
              <button
                key={node.id}
                type="button"
                className={`tgNode state-${norm}${isSelected ? ' isSelected' : ''}`}
                style={{ left: pt.x - NODE_W / 2, top: pt.y - NODE_H / 2, width: NODE_W, height: NODE_H }}
                onClick={() => {
                  if (node.kind === 'stage' && node.stageId && onSelectStage) {
                    onSelectStage(node.stageId);
                  } else {
                    setSelectedId((cur) => (cur === node.id ? '' : node.id));
                  }
                }}
                title={`${node.title}${node.subtitle ? ' · ' + node.subtitle : ''}`}
              >
                <span className="tgNodeHead">
                  <i className={`tgNodeIcon state-${norm}`}>
                    <StatusIcon state={node.status} />
                  </i>
                  <span className="tgNodeLabel">{node.title}</span>
                </span>
                <span className="tgNodeMeta">
                  <small>{node.subtitle || labels[node.status] || node.status}</small>
                  {node.badge && <em className="tgBadge">{node.badge}</em>}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {selected && (
        <div className="tgInspector">
          <div className="tgInspectorHead">
            <Bot />
            <strong>{selected.title}</strong>
            <span className={`tgStatusPill state-${normalizeStatus(selected.status)}`}>
              {labels[selected.status] ?? selected.status}
            </span>
          </div>
          {selected.detail && <p className="tgInspectorDetail">{selected.detail}</p>}
          {selected.deps.length > 0 && (
            <small className="tgInspectorDeps">前置依赖：{selected.deps.join('、')}</small>
          )}
          {selected.files && selected.files.length > 0 && (
            <div className="tgInspectorFiles">
              {selected.files.map((f) => (
                <button
                  key={f}
                  type="button"
                  className="tgFileChip"
                  onClick={() => onOpenFile?.(f)}
                >
                  <FileCode2 />
                  <span>{f}</span>
                </button>
              ))}
            </div>
          )}
          {selected.stageId && onSelectStage && (
            <button type="button" className="minor tgOpenStage" onClick={() => onSelectStage(selected.stageId!)}>
              查看阶段完整日志
            </button>
          )}
        </div>
      )}
    </div>
  );
}

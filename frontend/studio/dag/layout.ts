import {
  BookOpenCheck,
  CodeXml,
  Database,
  FileInput,
  FileText,
  FlaskConical,
  GitBranch,
  Globe2,
  Layers,
  LayoutGrid,
  ListChecks,
  MessagesSquare,
  PackageCheck,
  Palette,
  SearchCheck,
  Server,
  ShieldCheck,
  TestTube2,
} from 'lucide-react';
import { stepsForRun, stateName } from '../ExecutionFlowChart';
import { baselineState, flowReturns } from './flow-model';
import type {
  AutomaticDeliveryStatus,
  LayerCommitRecord,
  NodeTrace,
  PlanSchedule,
  PlanTask,
  RunRecord,
  TaskCpmMetrics,
  TaskExecutionStatus,
} from '../types';
import {
  BAND_HEAD_H,
  BAND_PAD_BOTTOM,
  BAND_PAD_X,
  NODE_HEIGHT,
  NODE_WIDTH,
  type BandSpec,
  type DagReturnEdgeSpec,
  type GraphItem,
  type LayoutMode,
  type LayoutResult,
  type ResolvedLayout,
  type SeatProposalBadge,
  type TaskStatusKind,
} from './types';

const STAGE_ICON_META: Record<string, { icon: typeof Layers; tone: string; phase: string; purpose: string; owner: string; level?: string }> = {
  intake: { icon: FileInput, tone: 'slate', phase: '需求录入', purpose: '锁定需求原文与版本快照', owner: '产品席' },
  meeting: { icon: MessagesSquare, tone: 'indigo', phase: '三席讨论', purpose: '产品 / 架构 / 测试并发提案与收敛', owner: '多角色会议' },
  prd: { icon: BookOpenCheck, tone: 'violet', phase: 'SRS 基线', purpose: '功能范围、优先级与验收标准基线', owner: 'PRD 门禁' },
  spec: { icon: FileText, tone: 'sky', phase: '详细设计', purpose: '逻辑模块、数据模型与 API 契约设计', owner: '规格师' },
  planning: { icon: GitBranch, tone: 'indigo', phase: 'PM 排期', purpose: '架构方案、任务 DAG 拆解与 CPM 排期', owner: 'PM 编排' },
  design_review: { icon: ListChecks, tone: 'amber', phase: '设计评审', purpose: '检查清单、测试计划与风险台账核查', owner: '设计审查' },
  coding: { icon: CodeXml, tone: 'sky', phase: '增量开发', purpose: '按分层依赖逐项编码、自测与提交', owner: '编码 Agent', level: 'L1' },
  api_test: { icon: TestTube2, tone: 'teal', phase: '接口验收', purpose: '独立生成并执行 HTTP 与 SQLite 集成测试', owner: '独立测试 Agent', level: 'L2' },
  e2e_test: { icon: Globe2, tone: 'emerald', phase: '端到端验收', purpose: 'Playwright 真实 Edge 桌面端交互验收', owner: '独立测试 Agent', level: 'L3' },
  review: { icon: SearchCheck, tone: 'amber', phase: '独立审查', purpose: '核对源码、脚本与证据输出审查结论', owner: '独立代码审查' },
  release: { icon: PackageCheck, tone: 'emerald', phase: '封存交付', purpose: 'SHA-256 ZIP 封存、干净目录冷启复验与签发', owner: '交付复验器', level: 'L4' },
};

const SEAT_SHORT: Record<string, string> = {
  product_manager: '产品',
  architect: '架构',
  qa_engineer: '测试',
};

export function pickItemRoleMeta(item: GraphItem): { icon: typeof Layers; tone: string } {
  if (item.kind === 'collapsed_stage') return { icon: Layers, tone: 'indigo' };
  if (item.kind === 'stage') {
    const meta = STAGE_ICON_META[item.stageId || item.id];
    if (meta) return { icon: meta.icon, tone: meta.tone };
    return { icon: ShieldCheck, tone: 'amber' };
  }
  const text = `${item.phase || ''} ${item.title || ''} ${item.owner || ''}`.toLowerCase();
  if (/数据|存储|sqlite|db|schema|model|持久/.test(text)) return { icon: Database, tone: 'amber' };
  if (/接口|api|后端|服务|路由|server|http/.test(text)) return { icon: Server, tone: 'indigo' };
  if (/测试|验收|集成|联调|test|qa|verify/.test(text)) return { icon: FlaskConical, tone: 'emerald' };
  if (/样式|主题|视觉|动画|css|theme|style/.test(text)) return { icon: Palette, tone: 'violet' };
  if (/前端|页面|视图|看板|交互|ui|组件/.test(text)) return { icon: LayoutGrid, tone: 'sky' };
  return { icon: Layers, tone: 'slate' };
}

function normalizeStageStatus(raw: string): TaskStatusKind {
  if (raw === 'passed') return 'passed';
  if (raw === 'running') return 'running';
  if (raw === 'failed' || raw === 'blocked') return 'failed';
  if (raw === 'awaiting_approval' || raw === 'awaiting_human' || raw === 'waiting_human' || raw === 'paused') return 'waiting';
  if (raw === 'skipped') return 'skipped';
  return 'planned';
}

function buildStageMetricText(
  id: string,
  trace: NodeTrace | undefined,
  run: RunRecord | null,
  ad: AutomaticDeliveryStatus | null,
  brownfield: boolean,
): string {
  const suite = trace?.testSuite;
  const spec = ad?.spec ?? run?.spec;
  const review = trace?.reviewSeats;
  const prd = baselineState(run, ad).prd;
  const rv = ad?.releaseVerification;

  if (brownfield && id === 'release') return '候选分支与追踪矩阵';
  if (brownfield && id === 'api_test' && !suite) return '目标仓库自带测试';
  if (brownfield && id === 'e2e_test') return '存量模式不执行浏览器验收';
  if (suite && !suite.skipped) {
    return `${suite.passed} 通过 · ${suite.failed} 失败${suite.notRun ? ` · ${suite.notRun} 未执行` : ''}`;
  }
  if (id === 'intake' && run?.sourceRevision) return `原文快照 ${run.sourceRevision.slice(0, 8)}`;
  if (id === 'meeting' && trace?.meetingAudit?.mode === 'source') return '按原文直接登记条款';
  if (id === 'prd' && prd) return `${prd.inScope?.length ?? 0} 项功能 · ${prd.acceptanceCriteria?.length ?? 0} 条验收`;
  if (id === 'spec' && spec) return `${spec.requirements?.length ?? 0} 条规格 · ${spec.apiRoutes?.length ?? 0} 个接口`;
  if (id === 'planning' && run?.tasks?.length) return `拆解 ${run.tasks.length} 项开发任务`;
  if (id === 'design_review' && trace?.artifacts?.some(f => f.name === 'test-plan.md')) return '已产出评审报告与测试计划';
  if (review && id === 'review') return `${review.openBlockingIssues} 项阻塞${review.reportArtifact ? ' · 已提交报告' : ''}`;
  if (id === 'release' && rv) return rv.status === 'checks_passed' ? 'ZIP 冷启动与复验通过' : 'ZIP 复验未通过';
  if (trace?.status === 'skipped') return '本轮未执行';
  return trace?.summary || STAGE_ICON_META[id]?.purpose || '流程步骤';
}

export function computeTopologicalRanks<T extends { id: string; dependsOn?: string[] }>(items: T[]) {
  const byId = new Map(items.map(t => [t.id, t]));
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of items) {
    inDegree.set(t.id, 0);
    children.set(t.id, []);
  }
  for (const t of items) {
    for (const dep of new Set(t.dependsOn ?? [])) {
      if (!byId.has(dep) || dep === t.id) continue;
      inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      children.get(dep)!.push(t.id);
    }
  }
  const rank = new Map<string, number>();
  const queue = items.filter(t => (inDegree.get(t.id) ?? 0) === 0).map(t => t.id);
  for (const id of queue) rank.set(id, 0);
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i];
    const r = rank.get(id) ?? 0;
    for (const next of children.get(id) ?? []) {
      rank.set(next, Math.max(rank.get(next) ?? 0, r + 1));
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  for (const t of items) {
    if (!rank.has(t.id)) rank.set(t.id, 0);
  }
  const layers = new Map<number, T[]>();
  for (const t of items) {
    const r = rank.get(t.id) ?? 0;
    if (!layers.has(r)) layers.set(r, []);
    layers.get(r)!.push(t);
  }
  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const maxLayerWidth = Math.max(1, ...sortedRanks.map(r => layers.get(r)!.length));
  return { rank, layers, sortedRanks, maxLayerWidth };
}

function resolveTaskLayers(
  taskItems: GraphItem[],
  scheduleLayers?: { layer: number; taskIds: string[] }[] | null,
) {
  const byId = new Map(taskItems.map(t => [t.id, t]));
  const rank = new Map<string, number>();
  const layers = new Map<number, GraphItem[]>();

  if (Array.isArray(scheduleLayers) && scheduleLayers.length > 0) {
    const seen = new Set<string>();
    for (const entry of scheduleLayers) {
      const bucket: GraphItem[] = [];
      for (const tid of entry.taskIds ?? []) {
        const item = byId.get(tid);
        if (!item || seen.has(tid)) continue;
        seen.add(tid);
        rank.set(tid, entry.layer);
        bucket.push(item);
      }
      if (bucket.length) layers.set(entry.layer, bucket);
    }
    const leftovers = taskItems.filter(t => !seen.has(t.id));
    if (leftovers.length) {
      const nextLayer = layers.size ? Math.max(...layers.keys()) + 1 : 0;
      for (const item of leftovers) rank.set(item.id, nextLayer);
      layers.set(nextLayer, leftovers);
    }
  } else {
    const topo = computeTopologicalRanks(taskItems);
    for (const [id, r] of topo.rank.entries()) rank.set(id, r);
    for (const [r, arr] of topo.layers.entries()) layers.set(r, [...arr]);
  }

  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const slotIndex = new Map<string, number>();
  sortedRanks.forEach((r, idx) => {
    const bucket = layers.get(r)!;
    if (idx === 0) {
      bucket.sort((a, b) => (a.commitSeq ?? 9999) - (b.commitSeq ?? 9999) || a.id.localeCompare(b.id));
    } else {
      bucket.sort((a, b) => {
        const score = (item: GraphItem) => {
          const parents = item.dependsOn.map(d => slotIndex.get(d)).filter((v): v is number => v !== undefined);
          if (!parents.length) return Number.MAX_SAFE_INTEGER;
          return parents.reduce((s, v) => s + v, 0) / parents.length;
        };
        const diff = score(a) - score(b);
        if (Math.abs(diff) > 0.01) return diff;
        return (a.commitSeq ?? 9999) - (b.commitSeq ?? 9999) || a.id.localeCompare(b.id);
      });
    }
    bucket.forEach((item, pos) => slotIndex.set(item.id, pos));
  });

  const maxLayerWidth = Math.max(1, ...sortedRanks.map(r => layers.get(r)!.length));
  return { rank, layers, sortedRanks, maxLayerWidth };
}

/**
 * Build the unified Full-Lifecycle True DAG:
 * All real pipeline stages (from workflowGraph / standard 10-stage SE flow) seamlessly linked
 * with the expanded coding sub-task DAG and real rework return paths.
 */
export function buildFullLifecycleGraph({
  run,
  automatic,
  tasks,
  schedule,
  taskStatuses,
  layerCommits,
  expandTasks,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  tasks: PlanTask[];
  schedule: PlanSchedule | null;
  taskStatuses: Record<string, TaskExecutionStatus>;
  layerCommits: LayerCommitRecord[];
  expandTasks: boolean;
}): {
  items: GraphItem[];
  taskItems: GraphItem[];
  returnEdges: DagReturnEdgeSpec[];
  orderedStageIds: string[];
  codingExpanded: boolean;
} {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const traces = ad?.nodeTraces ?? run?.nodeTraces ?? {};
  const baseline = baselineState(run, ad);
  const brownfield = (run?.executionMode ?? run?.workflowGraph?.executionMode) === 'brownfield';
  const steps = stepsForRun(run, ad, true);
  const wfNodeMap = new Map((run?.workflowGraph?.nodes ?? []).map(n => [n.id, n]));
  const schedTaskMap = new Map((schedule?.tasks ?? []).map(t => [t.id, t]));

  const commitMetaByTask = new Map<string, { seq: number; sha: string; durationMs?: number; batched: boolean }>();
  layerCommits.forEach((commit, idx) => {
    const batched = (commit.taskIds?.length ?? 0) > 1;
    for (const tid of commit.taskIds ?? []) {
      if (!commitMetaByTask.has(tid)) {
        commitMetaByTask.set(tid, { seq: idx + 1, sha: commit.commitSha, durationMs: commit.durationMs, batched });
      }
    }
  });

  const taskItems: GraphItem[] = tasks.map(t => {
    const sc = schedTaskMap.get(t.id);
    const liveTask = taskStatuses[t.id];
    const commitMeta = commitMetaByTask.get(t.id);
    const cpm: TaskCpmMetrics | undefined = t.cpm ?? (sc
      ? {
        expectedHours: sc.expectedHours, stdDevHours: sc.stdDevHours, es: sc.es, ef: sc.ef,
        ls: sc.ls, lf: sc.lf, totalFloat: sc.totalFloat, freeFloat: sc.freeFloat,
        isCritical: sc.isCritical, layer: sc.layer,
      }
      : undefined);
    const liveStatus: TaskStatusKind = liveTask
      ? (liveTask.status === 'passed' ? 'passed' : liveTask.status === 'running' ? 'running' : liveTask.status === 'failed' ? 'failed' : 'planned')
      : 'planned';
    const liveLabel = liveTask
      ? (liveTask.status === 'passed' ? '开发通过' : liveTask.status === 'running' ? '编码中' : liveTask.status === 'failed' ? '失败' : '待执行')
      : '待执行';
    const est = t.estimate ?? sc?.estimate;
    return {
      id: t.id,
      title: t.workflowModule?.name || t.title,
      description: liveTask?.reason || t.description,
      phase: t.phase || t.workflowModule?.group || '工程任务',
      owner: liveTask?.owner || t.owner || '全栈',
      dependsOn: [...(t.dependsOn ?? [])],
      requirementIds: [...(t.requirementIds ?? [])],
      acceptance: t.acceptance,
      writePaths: t.writePaths ?? t.suggestedFiles,
      kind: 'task',
      status: liveStatus,
      statusLabel: liveLabel,
      commitSeq: commitMeta?.seq ?? null,
      commitSha: liveTask?.commitSha ?? commitMeta?.sha ?? null,
      isBatchedCommit: commitMeta?.batched ?? false,
      durationMs: liveTask?.durationMs ?? commitMeta?.durationMs ?? null,
      modelCalls: liveTask?.modelCalls ?? null,
      codingRounds: liveTask?.codingRounds ?? null,
      changedLoc: liveTask?.changedLoc ?? null,
      writtenFiles: liveTask?.writtenFiles ?? [],
      layerIndex: liveTask?.layer ?? cpm?.layer ?? null,
      sourceTask: t,
      estimate: est,
      cpm,
      isCritical: Boolean(cpm?.isCritical),
      isFallbackEstimate: !est || est.hoursSource === 'fallback',
    };
  });

  const codingExpanded = expandTasks && taskItems.length > 0;
  const codingIdx = steps.findIndex(s => s.id === 'coding');
  const preCodingId = codingIdx > 0 ? steps[codingIdx - 1].id : null;

  // Identify entry tasks (no intra-task dependencies) and terminal tasks (no intra-task dependents)
  const taskIdSet = new Set(taskItems.map(t => t.id));
  const referencedByTasks = new Set<string>();
  for (const t of taskItems) {
    for (const d of t.dependsOn) if (taskIdSet.has(d) && d !== t.id) referencedByTasks.add(d);
  }
  const entryTaskIds = taskItems.filter(t => !t.dependsOn.some(d => taskIdSet.has(d) && d !== t.id)).map(t => t.id);
  const terminalTaskIds = taskItems.filter(t => !referencedByTasks.has(t.id)).map(t => t.id);
  const resolvedTerminalIds = terminalTaskIds.length ? terminalTaskIds : (taskItems.length ? [taskItems[taskItems.length - 1].id] : []);

  const items: GraphItem[] = [];
  const stageIds = steps.map(s => s.id);
  const stageIdSet = new Set(stageIds);

  steps.forEach((step, idx) => {
    if (step.id === 'coding' && codingExpanded) {
      for (const task of taskItems) {
        const intraDeps = task.dependsOn.filter(d => taskIdSet.has(d) && d !== task.id);
        const deps = intraDeps.length ? intraDeps : (preCodingId ? [preCodingId] : []);
        items.push({ ...task, dependsOn: deps });
      }
      return;
    }

    const trace = traces[step.id];
    const meta = STAGE_ICON_META[step.id];
    const wfNode = wfNodeMap.get(step.id);
    const rawStatus = step.id === 'prd' ? baseline.status : step.status;
    const status = normalizeStageStatus(rawStatus);
    const statusLabel = step.id === 'prd' ? baseline.label : (stateName[rawStatus] || rawStatus);
    const proposals = trace?.meetingAudit?.proposals ?? [];
    const seats: SeatProposalBadge[] | undefined = step.id === 'meeting' && proposals.length
      ? proposals.map(p => ({ seatId: p.seatId, label: SEAT_SHORT[p.seatId] ?? p.title, count: p.proposalCount ?? p.proposals?.length ?? 0 }))
      : undefined;

    // Resolve dependencies: respect custom workflowGraph deps when present, else linear pipeline order
    let deps: string[] = [];
    if (step.id === 'prd') {
      deps = stageIdSet.has('meeting') ? ['meeting'] : (idx > 0 ? [steps[idx - 1].id] : []);
    } else if (wfNode?.dependsOn?.length) {
      deps = wfNode.dependsOn.flatMap(dep => {
        if (dep === 'meeting' && stageIdSet.has('prd') && step.id !== 'prd') return ['prd'];
        if (dep === 'coding' && codingExpanded) return resolvedTerminalIds;
        return stageIdSet.has(dep) ? [dep] : [];
      });
    } else if (idx > 0) {
      const prevId = steps[idx - 1].id;
      deps = prevId === 'coding' && codingExpanded ? resolvedTerminalIds : [prevId];
    }

    const metricText = buildStageMetricText(step.id, trace, run, ad, brownfield);
    const artifactNames = [
      ...(trace?.artifacts?.map(a => a.name) ?? []),
      ...(step.id === 'prd' ? ['prd.md', 'srs.json'].filter(name => run?.artifacts?.some(a => a.name === name)) : []),
    ];

    items.push({
      id: step.id,
      stageId: step.id,
      title: step.label,
      description: meta?.purpose || wfNode?.title || '工作流节点',
      phase: meta?.phase || (wfNode?.requireHumanApproval ? '人工门禁' : '自定义步骤'),
      owner: meta?.owner || wfNode?.assignedRole || '平台引擎',
      dependsOn: [...new Set(deps)],
      requirementIds: [],
      kind: 'stage',
      status,
      statusLabel,
      levelBadge: !brownfield ? meta?.level : undefined,
      metricText,
      seats,
      nodeTrace: trace,
      artifactNames: [...new Set(artifactNames)],
      durationMs: trace?.durationMs ?? null,
    });
  });

  // Real recorded return paths (PRD revision, review -> coding rework, manual stage retry)
  const rawReturns = flowReturns(run, ad);
  const codingReturnTarget = codingExpanded ? (entryTaskIds[0] ?? 'coding') : 'coding';
  const itemIds = new Set(items.map(i => i.id));
  const returnEdges: DagReturnEdgeSpec[] = rawReturns
    .map((ret, idx) => {
      const source = ret.from === 'coding' ? (resolvedTerminalIds[0] ?? 'coding') : ret.from;
      const target = ret.to === 'coding' ? codingReturnTarget : ret.to;
      if (!source || !target || !itemIds.has(source) || !itemIds.has(target) || source === target) return null;
      return { id: `return-${idx}-${source}-${target}`, source, target, label: ret.label };
    })
    .filter((x): x is DagReturnEdgeSpec => Boolean(x));

  return { items, taskItems, returnEdges, orderedStageIds: stageIds, codingExpanded };
}

const PRE_DESIGN_IDS = new Set(['intake', 'meeting', 'prd', 'spec']);
const PLAN_REVIEW_IDS = new Set(['planning', 'design_review']);
const VERIFY_RELEASE_IDS = new Set(['api_test', 'e2e_test', 'review', 'release']);

type SwimlaneGroup = {
  id: string;
  title: string;
  subtitle?: string;
  items: GraphItem[];
  parallel: boolean;
  isCodingZone: boolean;
};

function buildSwimlaneGroups({
  items,
  taskItems,
  scheduleLayers,
  codingExpanded,
  isParallelExecution,
  isBatchedRun,
}: {
  items: GraphItem[];
  taskItems: GraphItem[];
  scheduleLayers?: { layer: number; taskIds: string[] }[] | null;
  codingExpanded: boolean;
  isParallelExecution: boolean;
  isBatchedRun: boolean;
}): SwimlaneGroup[] {
  const groups: SwimlaneGroup[] = [];
  const placed = new Set<string>();

  const stageItems = items.filter(i => i.kind === 'stage');
  const preDesign = stageItems.filter(i => PRE_DESIGN_IDS.has(i.id));
  const planReview = stageItems.filter(i => PLAN_REVIEW_IDS.has(i.id));
  const verifyRelease = stageItems.filter(i => VERIFY_RELEASE_IDS.has(i.id));
  const codingStage = stageItems.filter(i => i.id === 'coding');
  const customStages = stageItems.filter(i => !PRE_DESIGN_IDS.has(i.id) && !PLAN_REVIEW_IDS.has(i.id) && !VERIFY_RELEASE_IDS.has(i.id) && i.id !== 'coding');

  if (preDesign.length) {
    groups.push({ id: 'stage-band-design', title: '需求与设计', subtitle: '原文冻结 · 三席会议 · 规格设计', items: preDesign, parallel: false, isCodingZone: false });
    preDesign.forEach(i => placed.add(i.id));
  }
  if (planReview.length) {
    groups.push({ id: 'stage-band-planning', title: '规划与评审', subtitle: '架构拆解 · 排期与风险检查', items: planReview, parallel: false, isCodingZone: false });
    planReview.forEach(i => placed.add(i.id));
  }

  if (codingExpanded && taskItems.length > 0) {
    const taskLookup = new Map(items.filter(i => i.kind === 'task').map(i => [i.id, i]));
    const { layers, sortedRanks, maxLayerWidth } = resolveTaskLayers(taskItems, scheduleLayers);
    const isLinearChain = maxLayerWidth === 1 && sortedRanks.length <= 4;

    if (isLinearChain) {
      const orderedTasks = sortedRanks.flatMap(r => layers.get(r)!).map(t => taskLookup.get(t.id)!).filter(Boolean);
      groups.push({
        id: 'stage-band-coding-chain',
        title: '开发实现 · 增量任务',
        subtitle: isBatchedRun ? '整包集成提交' : '单 Dev 按依赖逐项提交',
        items: orderedTasks,
        parallel: false,
        isCodingZone: true,
      });
      orderedTasks.forEach(i => placed.add(i.id));
    } else {
      sortedRanks.forEach((r, idx) => {
        const layerItems = (layers.get(r) ?? []).map(t => taskLookup.get(t.id)!).filter(Boolean);
        if (!layerItems.length) return;
        const distinctPhases = [...new Set(layerItems.map(t => t.phase || '').filter(p => p && p !== '工程任务'))];
        const phaseLabel = distinctPhases.length === 1 ? distinctPhases[0] : (idx === 0 ? '基础底座' : idx === sortedRanks.length - 1 ? '集成收敛' : '模块实现');
        const multi = layerItems.length > 1;
        groups.push({
          id: `stage-band-coding-${r}`,
          title: `开发 L${r} · ${phaseLabel}`,
          subtitle: isBatchedRun ? '整包提交' : multi ? (isParallelExecution ? `${layerItems.length} 项并行 Worktree` : `同层 ${layerItems.length} 项 · 单 Dev 逐项`) : '单任务层',
          items: layerItems,
          parallel: multi && isParallelExecution,
          isCodingZone: true,
        });
        layerItems.forEach(i => placed.add(i.id));
      });
    }
  } else if (codingStage.length) {
    groups.push({ id: 'stage-band-coding', title: '开发与自测', subtitle: taskItems.length ? `已折叠 ${taskItems.length} 项子任务` : '增量编码与单元测试', items: codingStage, parallel: false, isCodingZone: true });
    codingStage.forEach(i => placed.add(i.id));
  }

  if (customStages.length) {
    groups.push({ id: 'stage-band-custom', title: '自定义流程节点', subtitle: '用户编排的门禁或任务', items: customStages, parallel: false, isCodingZone: false });
    customStages.forEach(i => placed.add(i.id));
  }

  if (verifyRelease.length) {
    groups.push({ id: 'stage-band-verify', title: '独立验收与交付', subtitle: '接口 · 浏览器 · 独立审查 · ZIP 复验', items: verifyRelease, parallel: false, isCodingZone: false });
    verifyRelease.forEach(i => placed.add(i.id));
  }

  const remaining = items.filter(i => !placed.has(i.id));
  if (remaining.length) {
    groups.push({ id: 'stage-band-extra', title: '其他节点', items: remaining, parallel: false, isCodingZone: false });
  }

  return groups;
}

export function computeLifecycleLayout({
  items,
  taskItems,
  mode,
  scheduleLayers,
  codingExpanded,
  isParallelExecution,
  isBatchedRun,
  maxCols = 4,
}: {
  items: GraphItem[];
  taskItems: GraphItem[];
  mode: LayoutMode;
  scheduleLayers?: { layer: number; taskIds: string[] }[] | null;
  codingExpanded: boolean;
  isParallelExecution: boolean;
  isBatchedRun: boolean;
  maxCols?: number;
}): LayoutResult {
  const groups = buildSwimlaneGroups({ items, taskItems, scheduleLayers, codingExpanded, isParallelExecution, isBatchedRun });
  const resolvedMode: ResolvedLayout = mode === 'horizontal' ? 'lr' : 'tb';
  const effectiveMaxCols = Math.max(1, Math.floor(maxCols || 4));

  const positions = new Map<string, { x: number; y: number }>();
  const gridCoord = new Map<string, { row: number; col: number }>();
  const ranks = new Map<string, number>();
  const bandSpecs: BandSpec[] = [];

  if (resolvedMode === 'tb') {
    const colGap = 32;
    const subRowGap = 20;
    const rowGap = 40;
    let cursorY = 0;
    let visualRowCursor = 0;

    groups.forEach((group, rowIdx) => {
      const cols = Math.max(1, Math.min(effectiveMaxCols, group.items.length));
      const subRows = Math.max(1, Math.ceil(group.items.length / cols));
      const bandTopY = cursorY;

      group.items.forEach((item, idx) => {
        const subRow = Math.floor(idx / cols);
        const subCol = idx % cols;
        positions.set(item.id, {
          x: BAND_PAD_X + subCol * (NODE_WIDTH + colGap),
          y: bandTopY + BAND_HEAD_H + subRow * (NODE_HEIGHT + subRowGap),
        });
        gridCoord.set(item.id, { row: visualRowCursor + subRow, col: subCol });
        ranks.set(item.id, rowIdx);
      });

      const innerH = subRows * NODE_HEIGHT + (subRows - 1) * subRowGap;
      cursorY += BAND_HEAD_H + innerH + BAND_PAD_BOTTOM + rowGap;
      visualRowCursor += subRows;

      bandSpecs.push({
        id: group.id,
        index: rowIdx + 1,
        title: group.title,
        subtitle: group.subtitle,
        itemIds: group.items.map(i => i.id),
        parallel: group.parallel,
        isCodingZone: group.isCodingZone,
      });
    });
  } else {
    const colGap = 56;
    const rowGap = 22;
    const colPitch = NODE_WIDTH + BAND_PAD_X * 2 + colGap;

    groups.forEach((group, colIdx) => {
      const x = colIdx * colPitch + BAND_PAD_X;
      group.items.forEach((item, rowIdx) => {
        positions.set(item.id, { x, y: BAND_HEAD_H + rowIdx * (NODE_HEIGHT + rowGap) });
        gridCoord.set(item.id, { row: rowIdx, col: colIdx });
        ranks.set(item.id, colIdx);
      });
      bandSpecs.push({
        id: group.id,
        index: colIdx + 1,
        title: group.title,
        subtitle: group.subtitle,
        itemIds: group.items.map(i => i.id),
        parallel: group.parallel,
        isCodingZone: group.isCodingZone,
      });
    });
  }

  const parallelCount = groups.filter(g => g.parallel).reduce((s, g) => s + g.items.length, 0);
  return { resolvedMode, positions, bandSpecs, ranks, gridCoord, parallelCount, stageCount: bandSpecs.length };
}

export function collectLineage(items: GraphItem[], rootId: string) {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const t of items) {
    parents.set(t.id, [...t.dependsOn]);
    children.set(t.id, []);
  }
  for (const t of items) {
    for (const d of t.dependsOn) {
      if (children.has(d)) children.get(d)!.push(t.id);
    }
  }
  const walk = (map: Map<string, string[]>) => {
    const set = new Set<string>([rootId]);
    const q = [rootId];
    for (let i = 0; i < q.length; i += 1) {
      for (const next of map.get(q[i]) ?? []) {
        if (!set.has(next)) { set.add(next); q.push(next); }
      }
    }
    return set;
  };
  return { upstream: walk(parents), downstream: walk(children) };
}

export function loadSavedPositions(storageKey: string): Record<string, { x: number; y: number }> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function deriveClientSchedule(tasks: PlanTask[]): PlanSchedule | null {
  if (!tasks.length) return null;
  const round2 = (n: number) => Number(n.toFixed(2));
  const nodes = tasks.map(t => {
    const est = t.estimate ?? { optimisticHours: 2, mostLikelyHours: 3, pessimisticHours: 5, hoursSource: 'fallback' };
    const expectedHours = t.cpm?.expectedHours ?? round2((est.optimisticHours + 4 * est.mostLikelyHours + est.pessimisticHours) / 6);
    const stdDevHours = t.cpm?.stdDevHours ?? round2((est.pessimisticHours - est.optimisticHours) / 6);
    return {
      id: t.id, title: t.workflowModule?.name || t.title, phase: t.phase || t.workflowModule?.group || '工程任务',
      owner: t.owner || '全栈', dependsOn: [...(t.dependsOn ?? [])], estimate: est, expectedHours, stdDevHours,
      variance: Number((stdDevHours * stdDevHours).toFixed(4)), layer: t.cpm?.layer ?? 0,
      es: t.cpm?.es ?? 0, ef: t.cpm?.ef ?? expectedHours, ls: t.cpm?.ls ?? 0, lf: t.cpm?.lf ?? expectedHours,
      totalFloat: t.cpm?.totalFloat ?? 0, freeFloat: t.cpm?.freeFloat ?? 0, isCritical: t.cpm?.isCritical ?? false,
    };
  });
  const hasCpm = tasks.every(t => Boolean(t.cpm));
  if (!hasCpm) {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const inDeg = new Map(nodes.map(n => [n.id, 0]));
    const succ = new Map<string, string[]>(nodes.map(n => [n.id, []]));
    for (const n of nodes) {
      for (const d of n.dependsOn) {
        if (byId.has(d) && d !== n.id) {
          inDeg.set(n.id, (inDeg.get(n.id) ?? 0) + 1);
          succ.get(d)!.push(n.id);
        }
      }
    }
    const q = nodes.filter(n => (inDeg.get(n.id) ?? 0) === 0).map(n => n.id);
    const topo: string[] = [];
    for (let i = 0; i < q.length; i += 1) {
      const id = q[i];
      topo.push(id);
      for (const nx of succ.get(id) ?? []) {
        const r = (inDeg.get(nx) ?? 1) - 1;
        inDeg.set(nx, r);
        if (r === 0) q.push(nx);
      }
    }
    let total = 0;
    for (const id of topo) {
      const n = byId.get(id)!;
      const validDeps = n.dependsOn.filter(d => byId.has(d) && d !== id);
      n.layer = validDeps.length ? Math.max(...validDeps.map(d => byId.get(d)!.layer)) + 1 : 0;
      n.es = validDeps.length ? round2(Math.max(...validDeps.map(d => byId.get(d)!.ef))) : 0;
      n.ef = round2(n.es + n.expectedHours);
      if (n.ef > total) total = n.ef;
    }
    for (let i = topo.length - 1; i >= 0; i -= 1) {
      const n = byId.get(topo[i])!;
      const kids = succ.get(n.id) ?? [];
      n.lf = kids.length ? round2(Math.min(...kids.map(k => byId.get(k)!.ls))) : total;
      n.ls = round2(n.lf - n.expectedHours);
      n.totalFloat = Math.abs(n.ls - n.es) < 1e-6 ? 0 : round2(Math.max(0, n.ls - n.es));
      const nextEs = kids.length ? Math.min(...kids.map(k => byId.get(k)!.es)) : total;
      n.freeFloat = Math.abs(nextEs - n.ef) < 1e-6 ? 0 : round2(Math.max(0, nextEs - n.ef));
      n.isCritical = n.totalFloat === 0;
    }
  }
  const layerMap = new Map<number, string[]>();
  for (const n of nodes) {
    if (!layerMap.has(n.layer)) layerMap.set(n.layer, []);
    layerMap.get(n.layer)!.push(n.id);
  }
  const layers = [...layerMap.entries()].sort((a, b) => a[0] - b[0]).map(([layer, taskIds]) => ({ layer, taskIds }));
  const totalExpectedHours = round2(Math.max(0, ...nodes.map(n => n.ef)));
  const totalStoryPoints = nodes.reduce((s, n) => s + (n.estimate.storyPoints ?? 0), 0);
  const criticalTaskIds = nodes.filter(n => n.isCritical).map(n => n.id);
  const critSet = new Set(criticalTaskIds);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const criticalEdges: string[] = [];
  for (const n of nodes) {
    if (!n.isCritical) continue;
    for (const dep of n.dependsOn) {
      const p = byId.get(dep);
      if (p && critSet.has(dep) && Math.abs(n.es - p.ef) < 1e-6) criticalEdges.push(`${dep}->${n.id}`);
    }
  }
  const critVar = nodes.filter(n => n.isCritical).reduce((s, n) => s + (n.variance ?? 0), 0);
  return {
    tasks: nodes,
    layers,
    totalExpectedHours,
    totalStoryPoints,
    criticalPaths: criticalTaskIds.length ? [criticalTaskIds] : [],
    criticalTaskIds,
    criticalEdges,
    criticalPathStdDev: round2(Math.sqrt(critVar)),
  };
}

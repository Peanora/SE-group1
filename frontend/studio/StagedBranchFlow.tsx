import { GitBranch, GitMerge, Layers, ShieldCheck, Sparkles, Users } from 'lucide-react';
import type { AutomaticDeliveryStatus, PlanTask, RunRecord } from './types';
import type { StageView } from './contracts';

export type BranchTone = 'passed' | 'running' | 'warn' | 'fail' | 'pending' | 'skipped';

export interface StageBranchTaskItem {
  id: string;
  title: string;
  owner: string;
  branch?: string;
  tone: BranchTone;
  statusText: string;
}

export interface StageLaneCard {
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  isMvp: boolean;
  tone: BranchTone;
  statusLabel: string;
  branchRef?: string;
  quickLabel?: string;
  qaLabel?: string;
  tasks: StageBranchTaskItem[];
}

function toTone(status?: string): BranchTone {
  if (!status) return 'pending';
  if (['passed', 'completed', 'succeeded', 'merged', 'integrated', 'checked'].includes(status)) return 'passed';
  if (['running', 'developing', 'checking', 'testing', 'preparing', 'active', 'repairing', 'committing', 'queued'].includes(status)) return 'running';
  if (['failed', 'rejected', 'stopped', 'interrupted', 'cancelled'].includes(status)) return 'fail';
  if (['blocked', 'paused', 'held', 'question', 'awaiting_approval', 'awaiting_human', 'awaiting_prd_approval'].includes(status)) return 'warn';
  if (status === 'skipped') return 'skipped';
  return 'pending';
}

const STAGE_STATUS_TEXT: Record<string, string> = {
  preparing: '起草中',
  developing: '分支开发中',
  checking: '快检中',
  checked: '快检通过',
  testing: '独立验收中',
  passed: '阶段已合入',
  blocked: '待主管处理',
  repairing: '定向修复中',
  failed: '未通过',
  pending: '待切分支',
  running: '执行中',
  integrated: '已试合并',
  merged: '已合入',
};

function mapCoordinationStages(stages: StageView[]): StageLaneCard[] {
  return stages.slice(0, 4).map((stage, idx) => {
    const isMvp = idx === 0;
    const tone = toTone(stage.status);
    const branchRef = stage.candidate?.branch || stage.work?.branch || stage.base?.branch || `stage/${stage.id.toLowerCase()}`;
    const quickPassed = stage.quick ? stage.quick.checks.filter(c => c.passed).length : 0;
    const qaPassed = stage.qa ? stage.qa.checks.filter(c => c.passed).length : 0;
    return {
      id: stage.id,
      badge: isMvp ? `${stage.id} · MVP 基线` : `${stage.id} · 分支迭代`,
      title: stage.goal || (isMvp ? '建立可运行最小闭环' : `阶段 ${idx} 功能分支`),
      subtitle: isMvp
        ? '先产出可运行骨架与核心闭环，冻结基线后再切分支'
        : `${stage.tasks.filter(t => ['integrated', 'merged', 'passed'].includes(t.status)).length}/${stage.tasks.length} 分支已合入`,
      isMvp,
      tone,
      statusLabel: STAGE_STATUS_TEXT[stage.status] || stage.status,
      branchRef,
      quickLabel: stage.quick ? `快检 ${quickPassed}/${stage.quick.checks.length}` : undefined,
      qaLabel: stage.qa ? `独立 QA ${qaPassed}/${stage.qa.checks.length}` : undefined,
      tasks: stage.tasks.slice(0, 4).map(t => ({
        id: t.id,
        title: t.title,
        owner: t.owner || '开发席',
        branch: t.branch?.branch || `codex/task/${t.id.toLowerCase()}`,
        tone: toTone(t.status),
        statusText: STAGE_STATUS_TEXT[t.status] || t.status,
      })),
    };
  });
}

function buildSyntheticLanes(run: RunRecord, ad: AutomaticDeliveryStatus | null): StageLaneCard[] {
  const tasks = run.tasks ?? [];
  const taskStatuses = ad?.taskStatuses ?? run.taskStatuses ?? {};
  const codingTone = toTone((ad?.nodeTraces ?? run.nodeTraces)?.coding?.status);
  const layers = run.schedule?.layers ?? [];
  const byId = new Map<string, PlanTask>(tasks.map(t => [t.id, t]));
  const workers = run.parallelIntegration?.workers ?? [];

  if (layers.length >= 2) {
    return layers.slice(0, 3).map((layer, idx) => {
      const layerTasks = layer.taskIds.map(id => byId.get(id)).filter((t): t is PlanTask => Boolean(t));
      const statuses = layerTasks.map(t => toTone(taskStatuses[t.id]?.status));
      const tone: BranchTone = statuses.includes('fail')
        ? 'fail'
        : statuses.includes('running')
          ? 'running'
          : statuses.length > 0 && statuses.every(s => s === 'passed')
            ? 'passed'
            : idx === 0
              ? codingTone
              : 'pending';
      const isMvp = idx === 0;
      const isIntegration = idx === layers.length - 1 && layers.length > 2;
      return {
        id: `V${idx}`,
        badge: isMvp ? 'V0 · MVP 骨架基线' : isIntegration ? `V${idx} · 集成收口` : `V${idx} · 并行分支层`,
        title: isMvp
          ? (layerTasks[0]?.title || '最小可运行 MVP 基线')
          : isIntegration
            ? '分支合并、契约核对与全量自测'
            : `${layerTasks.length} 条隔离分支并行开发`,
        subtitle: isMvp
          ? '先打通可启动骨架，作为后续分支的统一父提交'
          : isIntegration
            ? (run.parallelIntegration?.integrationBranch || '合并并行分支并验证跨模块契约')
            : '按文件边界切出独立工作副本并行编写，互不覆盖',
        isMvp,
        tone,
        statusLabel: tone === 'passed' ? '已完成' : tone === 'running' ? '进行中' : tone === 'fail' ? '受阻' : '待执行',
        branchRef: isMvp ? (run.gitBranch || 'mvp/v0-baseline') : `stage/v${idx}-parallel`,
        tasks: layerTasks.slice(0, 4).map(t => {
          const st = taskStatuses[t.id]?.status || (tone === 'passed' ? 'passed' : 'pending');
          const worker = workers.find(w => w.taskId === t.id);
          return {
            id: t.id,
            title: t.title,
            owner: taskStatuses[t.id]?.owner || t.owner || '开发 Agent',
            branch: worker?.branchName || `branch/${t.id.toLowerCase()}`,
            tone: toTone(st),
            statusText: STAGE_STATUS_TEXT[st] || st,
          };
        }),
      };
    });
  }

  // Fallback blueprint showing the real MVP -> Feature Branches -> Integration flow even before tasks exist
  const mvpTasks = tasks.slice(0, 1);
  const featureTasks = tasks.slice(1, 5);
  return [
    {
      id: 'V0',
      badge: 'V0 · MVP 最小闭环',
      title: mvpTasks[0]?.title || '先做可运行的最小 MVP 基线',
      subtitle: '冻结首版可运行骨架、数据模型与契约，再切出并行工作分支',
      isMvp: true,
      tone: codingTone,
      statusLabel: codingTone === 'passed' ? '基线已冻结' : codingTone === 'running' ? '构建中' : '待启动',
      branchRef: run.gitBranch || 'mvp/v0-baseline',
      tasks: mvpTasks.map(t => ({
        id: t.id,
        title: t.title,
        owner: t.owner || '主开发席',
        branch: `mvp/${t.id.toLowerCase()}`,
        tone: toTone(taskStatuses[t.id]?.status),
        statusText: taskStatuses[t.id]?.status || '待执行',
      })),
    },
    {
      id: 'V1',
      badge: 'V1 · 切分支并行迭代',
      title: featureTasks.length ? `${featureTasks.length} 条功能分支按阶段推进` : '从 MVP 切出独立分支按阶段开发',
      subtitle: '各 Agent 在隔离分支/Worktree 并行开发 → 阶段快检与独立 QA 交叠 → 合并进候选分支',
      isMvp: false,
      tone: codingTone === 'passed' ? 'passed' : featureTasks.some(t => toTone(taskStatuses[t.id]?.status) === 'running') ? 'running' : 'pending',
      statusLabel: codingTone === 'passed' ? '已合入候选' : '阶段分支并行',
      branchRef: run.parallelIntegration?.integrationBranch || 'codex/integrate/v1',
      tasks: featureTasks.map(t => ({
        id: t.id,
        title: t.title,
        owner: taskStatuses[t.id]?.owner || t.owner || '并行席',
        branch: `codex/task/${t.id.toLowerCase()}`,
        tone: toTone(taskStatuses[t.id]?.status),
        statusText: taskStatuses[t.id]?.status || '待派发',
      })),
    },
  ];
}

export function deriveStagedLanes(run: RunRecord, ad: AutomaticDeliveryStatus | null): {
  lanes: StageLaneCard[];
  isRealStaged: boolean;
  peakParallel: number | null;
  concurrentQa: string[];
} {
  const coord = run.coordination;
  if (coord?.stages?.length) {
    return {
      lanes: mapCoordinationStages(coord.stages),
      isRealStaged: true,
      peakParallel: coord.activity?.peak ?? null,
      concurrentQa: coord.activity?.concurrentQa ?? [],
    };
  }
  const lanes = buildSyntheticLanes(run, ad);
  const maxWidth = Math.max(1, ...lanes.map(l => l.tasks.length));
  return {
    lanes,
    isRealStaged: false,
    peakParallel: run.parallelIntegration?.workerCount ?? (maxWidth > 1 ? maxWidth : null),
    concurrentQa: [],
  };
}

export function StagedBranchRail({
  run,
  ad,
  codingTone,
  cacheHitPct,
  onOpenStage,
  onOpenTaskDag,
  onOpenLogs,
  onOpenMatrix,
}: {
  run: RunRecord;
  ad: AutomaticDeliveryStatus | null;
  codingTone: BranchTone;
  cacheHitPct: string | null;
  onOpenStage: (stageId: string) => void;
  onOpenTaskDag: (taskId?: string) => void;
  onOpenLogs: (stageId?: string) => void;
  onOpenMatrix?: () => void;
}) {
  const { lanes, isRealStaged, peakParallel, concurrentQa } = deriveStagedLanes(run, ad);
  const hasMultipleLanes = lanes.length > 1;

  return (
    <article
      className={`fl-node fl-ceramic fl-node-staged is-${codingTone}`}
      data-testid="fluid-node-coding"
      onClick={() => onOpenStage('coding')}
    >
      <div className="fl-node-top">
        <span className="fl-node-kicker is-indigo">
          <i className={`fl-dot-live is-${codingTone}`} /> 03 · MVP → 切分支分阶段并行开发
        </span>
        <div className="fl-staged-meta-pills">
          {isRealStaged && <span className="fl-status-badge is-running">主管分阶段调度</span>}
          {peakParallel != null && peakParallel > 1 && (
            <span className="fl-mono-tag">并行峰值 {peakParallel} 席</span>
          )}
          {cacheHitPct && <span className="fl-mono-tag is-passed">缓存 {cacheHitPct}</span>}
        </div>
      </div>

      <div className="fl-staged-track" data-testid="fluid-staged-branch-track">
        {lanes.map((lane, idx) => (
          <div key={lane.id} className="fl-stage-lane-wrap">
            {idx > 0 && (
              <div className="fl-stage-connector" aria-hidden="true">
                <span className="fl-connector-line" />
                <GitBranch size={12} />
                <span className="fl-connector-label">切分支</span>
                <span className="fl-connector-line" />
              </div>
            )}
            <div className={`fl-stage-card is-${lane.tone}${lane.isMvp ? ' is-mvp' : ''}`}>
              <div className="fl-stage-card-head">
                <span className="fl-stage-badge">
                  {lane.isMvp ? <Sparkles size={11} /> : <GitMerge size={11} />}
                  {lane.badge}
                </span>
                <span className={`fl-status-badge is-${lane.tone}`}>{lane.statusLabel}</span>
              </div>
              <strong className="fl-stage-title">{lane.title}</strong>
              <p className="fl-stage-sub">{lane.subtitle}</p>
              {lane.branchRef && (
                <div className="fl-stage-branch-pill mono">
                  <GitBranch size={10} />
                  <span>{lane.branchRef}</span>
                </div>
              )}

              {lane.tasks.length > 0 && (
                <div className="fl-stage-branches">
                  {lane.tasks.map(task => (
                    <button
                      key={task.id}
                      type="button"
                      className={`fl-branch-chip is-${task.tone}`}
                      title={`${task.id} · ${task.title}（${task.owner} · ${task.branch || ''}）`}
                      onClick={e => {
                        e.stopPropagation();
                        onOpenTaskDag(task.id);
                      }}
                    >
                      <i />
                      <span className="fl-branch-chip-title">{task.title}</span>
                      <small>{task.owner}</small>
                    </button>
                  ))}
                </div>
              )}

              {(lane.quickLabel || lane.qaLabel) && (
                <div className="fl-stage-checks">
                  {lane.quickLabel && <span><ShieldCheck size={10} /> {lane.quickLabel}</span>}
                  {lane.qaLabel && <span><Layers size={10} /> {lane.qaLabel}</span>}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      {concurrentQa.length > 0 && (
        <div className="fl-overlap-strip">
          <Layers size={11} />
          <span>验收与下期开发交叠版本：{concurrentQa.join('、')}</span>
        </div>
      )}

      <div className="fl-node-foot">
        <div className="fl-chip-row">
          <button type="button" className="fl-file-chip is-strong" onClick={e => { e.stopPropagation(); onOpenTaskDag(); }}>
            task.md · DAG
          </button>
          {onOpenMatrix && (
            <button type="button" className="fl-file-chip" onClick={e => { e.stopPropagation(); onOpenMatrix(); }}>
              <Users size={11} /> 并行监控矩阵
            </button>
          )}
          <button type="button" className="fl-file-chip" onClick={e => { e.stopPropagation(); onOpenLogs('coding'); }}>
            执行日志
          </button>
        </div>
        <span className="fl-enter-link is-indigo">
          {hasMultipleLanes ? `${lanes.length} 阶段分支 →` : '进入详情 →'}
        </span>
      </div>
    </article>
  );
}

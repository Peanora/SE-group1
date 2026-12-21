import { memo } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  Handle,
  Position,
  type EdgeProps,
  type NodeProps,
} from '@xyflow/react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  GripVertical,
  Loader2,
  SkipForward,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { formatDuration } from '../api';
import { pickItemRoleMeta } from './layout';
import { type DagEdge, type DagNode, type StageBandNode } from './types';

export const StageBand = memo(function StageBand({ data }: NodeProps<StageBandNode>) {
  const allDone = data.totalCount > 0 && data.doneCount === data.totalCount;
  return (
    <div
      className={[
        'dag-band',
        data.parallel ? 'is-parallel' : '',
        data.isCodingZone ? 'is-coding-zone' : '',
        allDone ? 'is-done' : '',
        data.collapsed ? 'is-collapsed' : '',
      ].filter(Boolean).join(' ')}
      style={{ width: data.bandWidth, height: data.bandHeight }}
    >
      <div className="dag-band-head">
        <span className="dag-band-num">{String(data.index).padStart(2, '0')}</span>
        <strong className="dag-band-title">{data.title}</strong>
        {data.subtitle && <span className="dag-band-sub">{data.subtitle}</span>}
        <div className="dag-band-actions">
          {data.parallel && (
            <span className="dag-parallel-badge"><Sparkles size={10} /> {data.totalCount} 项并行</span>
          )}
          <span className={`dag-band-progress${allDone ? ' is-done' : ''}`}>
            {data.doneCount}/{data.totalCount}
          </span>
          <button
            type="button"
            className="dag-band-toggle nodrag nopan"
            onClick={e => { e.stopPropagation(); data.onToggleCollapse(data.bandId); }}
            title={data.collapsed ? '展开该阶段' : '折叠该阶段'}
          >
            {data.collapsed ? <><ChevronRight size={12} /> 展开</> : <><ChevronDown size={12} /> 折叠</>}
          </button>
        </div>
      </div>
    </div>
  );
});

export const DagTaskNode = memo(function DagTaskNode({ data }: NodeProps<DagNode>) {
  const { item, perspective, selected, dimmed, compact, activeHandles, onSelect, onExpandStage } = data;
  const phase = item.phase || '工程任务';
  const reqs = item.requirementIds ?? [];
  const roleMeta = pickItemRoleMeta(item);
  const RoleIcon = roleMeta.icon;
  const showCritical = Boolean(item.isCritical && (perspective === 'schedule' || item.kind === 'task'));
  const fileCount = item.writtenFiles?.length || item.writePaths?.length || 0;
  const pillIconSize = compact ? 15 : 11;

  return (
    <div
      className={[
        'dag-node',
        `dag-kind-${item.kind}`,
        `dag-status-${item.status}`,
        showCritical && perspective === 'schedule' ? 'is-critical' : '',
        selected ? 'is-selected' : '',
        dimmed ? 'is-dimmed' : '',
        compact ? 'is-compact' : '',
      ].filter(Boolean).join(' ')}
      data-task={item.id}
      data-flow-step={item.stageId || undefined}
      data-critical={item.isCritical ? 'true' : undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(item.id); } }}
    >
      <Handle id="t-top" type="target" position={Position.Top} className={`dag-handle${activeHandles.top ? '' : ' is-ghost'}`} />
      <Handle id="t-left" type="target" position={Position.Left} className={`dag-handle${activeHandles.left ? '' : ' is-ghost'}`} />

      {/* Rich Original Header: Grip + Colored Role Icon + Dual-line Meta + Status Pill */}
      <div className="dag-node-header">
        <span className="dag-drag-grip" title="按住拖拽节点"><GripVertical size={13} /></span>
        <span className={`dag-role-ico dag-tone-${roleMeta.tone}`}>
          <RoleIcon size={14} />
        </span>
        <div className="dag-header-meta">
          <div className="dag-id-row">
            {item.commitSeq != null && (
              <span className="dag-seq-badge" title={`实际提交顺序第 ${item.commitSeq} 步`}>#{item.commitSeq}</span>
            )}
            <span className="dag-node-id">{item.id}</span>
            {item.levelBadge && <span className="dag-level-chip">{item.levelBadge}</span>}
          </div>
          <span className="dag-node-phase">{phase}</span>
        </div>
        <span className={`dag-pill dag-pill-${item.status}`}>
          {item.status === 'passed' && <CheckCircle2 size={pillIconSize} />}
          {item.status === 'running' && <Loader2 size={pillIconSize} className="st-spin" />}
          {item.status === 'failed' && <XCircle size={pillIconSize} />}
          {item.status === 'waiting' && <Clock size={pillIconSize} />}
          {item.status === 'skipped' && <SkipForward size={Math.max(10, pillIconSize - 1)} />}
          {item.status === 'planned' && <Circle size={Math.max(9, pillIconSize - 2)} />}
          {item.statusLabel}
        </span>
      </div>

      {/* Rich Body: Title + Seats / Description + Real/CPM Metrics Row (Semantic-Zoom Compact hides verbose details <70%) */}
      <div className="dag-node-body">
        <div className="dag-node-title" title={item.title}>{item.title}</div>

        {item.seats && item.seats.length > 0 ? (
          <div className="dag-seat-row" aria-label="三席并发提案">
            {item.seats.map(s => (
              <span key={s.seatId} className="dag-seat-chip" data-seat={s.seatId}>
                {s.label} <b>{s.count}</b>
              </span>
            ))}
          </div>
        ) : !compact && (item.metricText || item.description) ? (
          <div className="dag-node-desc" title={item.metricText || item.description}>
            {item.metricText || item.description}
          </div>
        ) : null}

        {!compact && item.kind === 'task' && (
          perspective === 'schedule' && item.cpm ? (
            <div className="dag-cpm-row">
              <span>{item.estimate?.storyPoints ? `${item.estimate.storyPoints} SP · ` : ''}{item.cpm.expectedHours}h</span>
              <span>ES–EF {item.cpm.es}–{item.cpm.ef}h</span>
              <span className={item.isCritical ? 'dag-tf-crit' : 'dag-tf-ok'}>
                {item.isCritical ? 'CP · TF 0' : `TF ${item.cpm.totalFloat}h`}
              </span>
            </div>
          ) : (
            <div className="dag-cpm-row">
              <span>
                {item.durationMs != null
                  ? `耗时 ${formatDuration(item.durationMs)}`
                  : item.status === 'passed'
                    ? '已完成'
                    : item.status === 'running'
                      ? '执行中'
                      : item.status === 'failed'
                        ? '已失败'
                        : '待执行'}
              </span>
              <span>
                {item.changedLoc != null
                  ? `改动 ${item.changedLoc} 行`
                  : item.modelCalls
                    ? `${item.modelCalls} 次调用`
                    : (item.owner || '全栈')}
              </span>
            </div>
          )
        )}
      </div>

      {/* Rich Footer (always kept for collapsed expand link, trimmed in semantic-zoom compact mode) */}
      {(!compact || item.kind === 'collapsed_stage') && <div className="dag-node-foot">
        {item.kind === 'collapsed_stage' && item.collapsedStageId && onExpandStage ? (
          <>
            <span className="dag-foot-meta">已折叠 {item.collapsedCount ?? 0} 个节点</span>
            <button
              type="button"
              className="dag-expand-link nodrag nopan"
              onClick={e => { e.stopPropagation(); onExpandStage(item.collapsedStageId!); }}
            >
              点击展开 →
            </button>
          </>
        ) : item.kind === 'stage' ? (
          <>
            <span className="dag-foot-meta">{item.owner || '工作流引擎'}</span>
            <span className="dag-foot-checks">
              {item.durationMs != null
                ? formatDuration(item.durationMs)
                : item.artifactNames?.length
                  ? `${item.artifactNames.length} 份产物`
                  : '查看阶段详情'}
            </span>
          </>
        ) : (
          <>
            <div className="dag-foot-reqs">
              {reqs.slice(0, 2).map(r => <code key={r}>{r}</code>)}
              {reqs.length > 2 && <span className="dag-req-more">+{reqs.length - 2}</span>}
              {reqs.length === 0 && <span className="dag-foot-meta">{item.owner || '全栈'}</span>}
            </div>
            <span className="dag-foot-checks">
              {item.commitSha
                ? `${item.commitSha.slice(0, 7)} · ${fileCount} 文件`
                : fileCount > 0
                  ? `${fileCount} 文件`
                  : (item.owner || '待派发')}
            </span>
          </>
        )}
      </div>}

      <Handle id="s-right" type="source" position={Position.Right} className={`dag-handle${activeHandles.right ? '' : ' is-ghost'}`} />
      <Handle id="s-bottom" type="source" position={Position.Bottom} className={`dag-handle${activeHandles.bottom ? '' : ' is-ghost'}`} />
    </div>
  );
});

export const DagSmartEdge = memo(function DagSmartEdge(props: EdgeProps<DagEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data } = props;
  const routeKind = data?.routeKind ?? 'bezier';
  const span = data?.rankSpan ?? 1;
  const dir = data?.arcDir ?? 1;
  const laneOffset = data?.laneOffset ?? 0;

  let edgePath: string;
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;

  if (routeKind === 'return') {
    const swing = 96 + laneOffset * 34;
    const outerX = Math.max(sourceX, targetX) + swing;
    edgePath = `M ${sourceX} ${sourceY} C ${outerX} ${sourceY}, ${outerX} ${targetY}, ${targetX} ${targetY}`;
    labelX = outerX - 18;
    labelY = (sourceY + targetY) / 2;
  } else if (routeKind === 'smoothstep') {
    [edgePath, labelX, labelY] = getSmoothStepPath({
      sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 16, offset: 24,
    });
  } else if (routeKind === 'skip-h') {
    const channel = (68 + Math.min(span - 1, 4) * 20 + laneOffset * 14) * dir;
    const midY = (dir < 0 ? Math.min(sourceY, targetY) : Math.max(sourceY, targetY)) + channel;
    const c1x = sourceX + Math.min(48, Math.abs(targetX - sourceX) * 0.22);
    const c2x = targetX - Math.min(48, Math.abs(targetX - sourceX) * 0.22);
    edgePath = `M ${sourceX} ${sourceY} C ${c1x} ${sourceY}, ${c1x} ${midY}, ${(sourceX + targetX) / 2} ${midY} S ${c2x} ${targetY}, ${targetX} ${targetY}`;
    labelY = midY;
  } else if (routeKind === 'skip-v') {
    const channel = (84 + Math.min(span - 1, 4) * 22 + laneOffset * 14) * dir;
    const midX = (dir < 0 ? Math.min(sourceX, targetX) : Math.max(sourceX, targetX)) + channel;
    const c1y = sourceY + Math.min(48, Math.abs(targetY - sourceY) * 0.22);
    const c2y = targetY - Math.min(48, Math.abs(targetY - sourceY) * 0.22);
    edgePath = `M ${sourceX} ${sourceY} C ${sourceX} ${c1y}, ${midX} ${c1y}, ${midX} ${(sourceY + targetY) / 2} S ${targetX} ${c2y}, ${targetX} ${targetY}`;
    labelX = midX;
  } else {
    [edgePath, labelX, labelY] = getBezierPath({
      sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.32,
    });
  }

  return (
    <>
      <BaseEdge path={edgePath} markerEnd={markerEnd} style={style} />
      {data?.labelText && (
        <EdgeLabelRenderer>
          <div
            data-return-path={data.isReturn ? '' : undefined}
            className={`dag-edge-pill dag-edge-pill-${data.labelTone || 'amber'}`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {data.labelText}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

export const nodeTypes = { stageBand: StageBand, dagTask: DagTaskNode };
export const edgeTypes = { dagEdge: DagSmartEdge };

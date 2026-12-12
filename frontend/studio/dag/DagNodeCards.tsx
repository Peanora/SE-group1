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
  GripVertical,
  Loader2,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { pickItemRoleMeta } from './layout';
import { KIND_LABELS, type DagEdge, type DagNode, type StageBandNode } from './types';

export const StageBand = memo(function StageBand({ data }: NodeProps<StageBandNode>) {
  const allDone = data.totalCount > 0 && data.doneCount === data.totalCount;
  return (
    <div
      className={`dag-band${data.parallel ? ' is-parallel' : ''}${data.isGateStage ? ' is-gate' : ''}${data.collapsed ? ' is-collapsed' : ''}`}
      style={{ width: data.bandWidth, height: data.bandHeight }}
    >
      <div className="dag-band-head">
        <span className="dag-band-num">{String(data.index).padStart(2, '0')}</span>
        <strong className="dag-band-title">{data.title}</strong>
        <div className="dag-band-actions">
          {data.parallel && (
            <span className="dag-parallel-badge"><Sparkles size={10} /> {data.totalCount} 路并行</span>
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
  const { item, selected, dimmed, httpSummary, browserSummary, activeHandles, onSelect, onExpandStage } = data;
  const phase = item.phase || '工程任务';
  const reqs = item.requirementIds ?? [];
  const roleMeta = pickItemRoleMeta(item);
  const RoleIcon = roleMeta.icon;

  return (
    <div
      className={`dag-node dag-kind-${item.kind} dag-status-${item.status}${item.isCritical ? ' is-critical' : ''}${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`}
      data-task={item.id}
      data-critical={item.isCritical ? 'true' : undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(item.id); } }}
    >
      <Handle id="t-top" type="target" position={Position.Top} className={`dag-handle${activeHandles.top ? '' : ' is-ghost'}`} />
      <Handle id="t-left" type="target" position={Position.Left} className={`dag-handle${activeHandles.left ? '' : ' is-ghost'}`} />

      <div className="dag-node-header">
        <span className="dag-drag-grip" title="按住拖拽节点"><GripVertical size={13} /></span>
        <span className={`dag-role-ico dag-tone-${roleMeta.tone}`}>
          <RoleIcon size={14} />
        </span>
        <div className="dag-header-meta">
          <span className="dag-node-id">{item.id}</span>
          <span className="dag-node-phase">{phase}</span>
        </div>
        <span className={`dag-pill dag-pill-${item.status}`}>
          {item.status === 'passed' && <CheckCircle2 size={11} />}
          {item.status === 'running' && <Loader2 size={11} className="st-spin" />}
          {item.status === 'failed' && <XCircle size={11} />}
          {item.status === 'planned' && <Circle size={10} />}
          {item.statusLabel}
        </span>
      </div>

      <div className="dag-node-body">
        <div className="dag-node-title">{item.title}</div>
        {item.description && <div className="dag-node-desc">{item.description}</div>}
        {item.kind === 'task' && item.cpm && (
          <div className="dag-cpm-row">
            <span>{item.estimate?.storyPoints ? item.estimate.storyPoints + ' SP · ' : ''}预计 {item.cpm.expectedHours}h</span>
            <span>ES–EF {item.cpm.es}–{item.cpm.ef}h</span>
            <span className={item.isCritical ? 'dag-tf-crit' : 'dag-tf-ok'}>
              {item.isCritical ? 'CP · TF 0' : `TF ${item.cpm.totalFloat}h`}
            </span>
          </div>
        )}
      </div>

      <div className="dag-node-foot">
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
        ) : item.kind !== 'task' ? (
          <>
            <span className={`dag-kind-tag dag-kind-tag-${item.kind}`}>{KIND_LABELS[item.kind]}</span>
            <span className="dag-foot-checks">{item.metricText || item.owner || ''}</span>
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
                ? `${item.commitSha.slice(0, 7)} · ${item.writtenFiles?.length ?? 0} 文件`
                : (httpSummary || browserSummary ? [httpSummary, browserSummary].filter(Boolean).join(' · ') : (item.owner || '待派发'))}
            </span>
          </>
        )}
      </div>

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

  let edgePath: string;
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;

  if (routeKind === 'step') {
    [edgePath, labelX, labelY] = getSmoothStepPath({
      sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 18, offset: 28,
    });
  } else if (routeKind === 'loop') {
    const outerX = Math.min(sourceX, targetX) - 72;
    edgePath = `M ${sourceX} ${sourceY} C ${outerX} ${sourceY}, ${outerX} ${targetY}, ${targetX} ${targetY}`;
    labelX = outerX + 18;
    labelY = (sourceY + targetY) / 2;
  } else if (routeKind === 'skip-h' && Math.abs(targetY - sourceY) < 32) {
    const arch = Math.min(185, 118 + (span - 1) * 24) * dir;
    const midY = (sourceY + targetY) / 2 + arch;
    const c1x = sourceX + (targetX - sourceX) * 0.22;
    const c2x = sourceX + (targetX - sourceX) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${c1x} ${midY}, ${c2x} ${midY}, ${targetX} ${targetY}`;
    labelY = midY - arch * 0.25;
  } else if (routeKind === 'skip-v' && Math.abs(targetX - sourceX) < 32) {
    const arch = Math.min(220, 170 + (span - 1) * 26) * dir;
    const midX = (sourceX + targetX) / 2 + arch;
    const c1y = sourceY + (targetY - sourceY) * 0.22;
    const c2y = sourceY + (targetY - sourceY) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${midX} ${c1y}, ${midX} ${c2y}, ${targetX} ${targetY}`;
    labelX = midX - arch * 0.25;
  } else {
    [edgePath, labelX, labelY] = getBezierPath({
      sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.36,
    });
  }

  return (
    <>
      <BaseEdge path={edgePath} markerEnd={markerEnd} style={style} />
      {data?.labelText && (
        <EdgeLabelRenderer>
          <div
            className={`dag-edge-pill dag-edge-pill-${data.labelTone || 'indigo'}`}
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

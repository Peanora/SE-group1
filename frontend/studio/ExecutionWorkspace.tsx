import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  PackageCheck,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { formatDuration, studioApi } from './api';
import { canDownload } from './delivery';
import { summarizeCoverage } from './coverage';
import { currentStage, stageName } from './ExecutionFlowChart';
import { NodeInspector } from './NodeInspector';
import { DiagnosticActionCard } from './DiagnosticActionCard';
import { DeliverySummaryPanel } from './DeliverySummaryPanel';
import { ArchiveManifestCard, BrownfieldDiffCard, IterateCard, PreviewBanner, RunUsageArchive } from './DeliveryArtifactsCard';
import type { ConfirmOptions } from './ConfirmModal';
import type {
  AutomaticDeliveryStatus,
  CheckpointRecord,
  ProjectDetail,
  RunRecord,
  SseEventFrame,
  StudioViewId,
} from './types';

function resolveRunBannerMeta(run: RunRecord, ad: AutomaticDeliveryStatus | null) {
  const status = ad?.status ?? run.status ?? 'idle';
  const downloadReady = canDownload(ad);
  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isPaused = status === 'paused' || status === 'interrupted_recoverable';
  const isAwaitingHuman = status === 'awaiting_human';
  const isAwaitingPrd = status === 'awaiting_prd_approval';
  const isPassed = status === 'completed' || status === 'succeeded';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(status);
  const canRelease = isPassed && downloadReady;
  const here = stageName(currentStage(run, ad));
  const failed = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {}).filter(n => n.status === 'failed');
  const failureLabel = failed.length > 1 ? `${failed.map(n => stageName(n.nodeId)).join('、')}未通过` : `${here}未通过`;
  const remaining = canRelease ? summarizeCoverage(run.rtm ?? ad?.rtm).gaps.length : 0;

  let headline = '等待执行';
  if (canRelease) headline = remaining ? '核心验收通过，可下载' : '验收通过，可以交付';
  else if (isAwaitingPrd) headline = '请确认需求范围';
  else if (isAwaitingHuman) headline = `请审核${here}`;
  else if (isPaused) headline = `已暂停在${here}`;
  else if (isRunning) headline = `${here}进行中`;
  else if (isFailed) headline = failureLabel;
  else if (isPassed) headline = '本轮已结束';

  const state = canRelease ? 'passed' : isFailed ? 'failed' : (isAwaitingPrd || isAwaitingHuman) ? 'waiting' : isRunning ? 'running' : 'idle';
  return { status, downloadReady, isRunning, isPaused, isAwaitingHuman, isFailed, canRelease, remaining, headline, state };
}

function HumanGateCard({
  nodeId,
  busy,
  onDecision,
}: {
  nodeId: string;
  busy: boolean;
  onDecision: (nodeId: string, action: 'approve' | 'revise' | 'reject', feedback?: string) => Promise<void>;
}) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => setFeedback(''), [nodeId]);
  return (
    <section className="st-card st-human-gate-card" data-testid="generic-human-gate">
      <header className="st-card-head"><h3>确认{stageName(nodeId)}结果</h3></header>
      <p className="st-hero-desc">你可以批准进入下一节点，或输入修订意见退回重跑该节点，也可驳回终止。</p>
      <textarea
        className="st-textarea"
        rows={2}
        placeholder="可选：批准备注，或退回修订时的具体意见…"
        value={feedback}
        onChange={e => setFeedback(e.target.value)}
      />
      <div className="tf-inline-row tf-mt-10">
        <button type="button" className="st-btn st-btn-primary st-btn-sm" disabled={busy} onClick={() => void onDecision(nodeId, 'approve', feedback)}>
          批准继续下一节点
        </button>
        <button type="button" className="st-btn st-btn-ghost st-btn-sm" disabled={busy || !feedback.trim()} onClick={() => void onDecision(nodeId, 'revise', feedback)}>
          提交意见重跑本节点
        </button>
        <button type="button" className="st-btn st-btn-danger-ghost st-btn-sm" disabled={busy} onClick={() => void onDecision(nodeId, 'reject', feedback)}>
          驳回并停止
        </button>
      </div>
    </section>
  );
}

function RunCommandHeader({
  run,
  ad,
  meta,
  busy,
  sseConnected,
  checkpoints,
  onPauseRun,
  onResumeRun,
  onRollbackCheckpoint,
  onRetryArchive,
  onTogglePreview,
  onConfirm,
}: {
  run: RunRecord;
  ad: AutomaticDeliveryStatus | null;
  meta: ReturnType<typeof resolveRunBannerMeta>;
  busy: boolean;
  sseConnected: boolean;
  checkpoints: CheckpointRecord[];
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onRollbackCheckpoint?: (checkpointId: string) => Promise<void>;
  onRetryArchive: () => void;
  onTogglePreview: (start: boolean) => void;
  onConfirm?: (opts: ConfirmOptions) => Promise<boolean>;
}) {
  const [checkpointId, setCheckpointId] = useState('');
  const selectedCheckpoint = checkpoints.find(c => c.id === checkpointId) ?? checkpoints[0];
  const StatusIcon = meta.canRelease ? CheckCircle2 : meta.isFailed ? XCircle : meta.state === 'waiting' ? AlertCircle : meta.isRunning ? Loader2 : Clock;
  const info = run.executionMode === 'brownfield' ? '已有仓库' : ad?.workflowTemplate === 'fast' ? '快速流程' : '标准流程';
  const activeTasks = Object.values(ad?.taskStatuses ?? run.taskStatuses ?? {});
  const doneTasks = activeTasks.filter(t => t.status === 'passed').length;
  const tracesList = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {}).filter(n => n.status !== 'skipped');
  const passedStages = tracesList.filter(n => n.status === 'passed').length;
  const progressPct = Math.round((passedStages / Math.max(tracesList.length, 1)) * 100);
  const canRetryZip = Boolean(ad?.canRetryArchiveVerification);
  const previewAvailable = Boolean(meta.downloadReady && ad?.engine === 'agentic' && ad?.previewAvailable !== false);
  const previewActive = Boolean(ad?.preview?.active && ad?.preview?.url);
  const previewUrl = ad?.preview?.url ?? null;

  const triggerRollback = async () => {
    if (!selectedCheckpoint || !onRollbackCheckpoint) return;
    if (onConfirm) {
      const ok = await onConfirm({
        title: '回滚检查点',
        message: `将工作副本回滚至 ${selectedCheckpoint.gitTag}？当前内容会保留恢复引用。`,
        confirmLabel: '确认回滚',
        tone: 'danger',
      });
      if (!ok) return;
    }
    await onRollbackCheckpoint(selectedCheckpoint.id);
  };

  return (
    <section className={`tf-run-head is-${meta.state}`}>
      <div className="tf-run-main">
        <span className="tf-run-medallion" aria-hidden="true">
          <StatusIcon size={21} className={meta.isRunning ? 'st-spin' : ''} strokeWidth={2} />
        </span>
        <div className="tf-run-main-text">
          <div className="tf-run-title-row">
            <h2>{meta.headline}</h2>
            {tracesList.length > 0 && (
              <span className="tf-run-progress-pill">
                <i style={{ width: `${progressPct}%` }} />
                <b>{passedStages}/{tracesList.length} 阶段</b>
              </span>
            )}
          </div>
          <div className="tf-meta">
            <span>{info} {run.workflowVersionTag}</span>
            {activeTasks.length > 0 && <span>任务 {doneTasks} / {activeTasks.length}</span>}
            {ad?.durationMs ? <span>{formatDuration(ad.durationMs)}</span> : null}
            {ad?.usage?.calls ? <span>{ad.usage.calls} 次调用</span> : null}
            {!!meta.remaining && <span className="tf-gap-note">还有 {meta.remaining} 项需求待核对</span>}
            {sseConnected && <span className="tf-live" data-testid="sse-live-pill">实时更新</span>}
          </div>
        </div>
      </div>
      <div className="st-hero-actions">
        {meta.isRunning && onPauseRun && (
          <button type="button" className="st-btn st-btn-ghost" data-testid="run-pause-btn" onClick={onPauseRun} disabled={busy}>
            <Pause size={13} /> 暂停
          </button>
        )}
        {meta.isPaused && onResumeRun && (
          <button type="button" className="st-btn st-btn-primary" data-testid="run-resume-btn" onClick={onResumeRun} disabled={busy}>
            <Play size={13} /> 从断点恢复
          </button>
        )}
        {selectedCheckpoint && run.worktreePath && onRollbackCheckpoint && !meta.isRunning && (
          <>
            <select className="tf-checkpoint" aria-label="选择要回滚的检查点" value={selectedCheckpoint.id} onChange={e => setCheckpointId(e.target.value)}>
              {checkpoints.map(c => <option key={c.id} value={c.id}>{c.gitTag}</option>)}
            </select>
            <button type="button" className="st-btn st-btn-ghost" data-testid="run-rollback-btn" onClick={() => void triggerRollback()} disabled={busy}>
              <RotateCcw size={13} /> 回滚
            </button>
          </>
        )}
        {canRetryZip && (
          <button type="button" className="st-btn st-btn-primary" onClick={onRetryArchive} disabled={busy}>
            <RefreshCw size={14} /> 重新复验 ZIP（不调模型）
          </button>
        )}
        {previewAvailable && !previewActive && (
          <button type="button" className="st-btn st-btn-primary" data-testid="agentic-preview-start" onClick={() => onTogglePreview(true)} disabled={busy}>
            <Play size={14} /> 在线预览应用
          </button>
        )}
        {previewAvailable && previewActive && previewUrl && (
          <>
            <a className="st-btn st-btn-primary" href={previewUrl} target="_blank" rel="noopener noreferrer" data-testid="agentic-preview-link">
              <ExternalLink size={14} /> 打开预览页面
            </a>
            <button type="button" className="st-btn st-btn-ghost" data-testid="agentic-preview-stop" onClick={() => onTogglePreview(false)} disabled={busy}>
              <Square size={13} /> 停止预览
            </button>
          </>
        )}
      </div>
      {meta.isRunning && ad?.message && <p role="status" className="tf-run-message">{safeTrace(ad.message)}</p>}
    </section>
  );
}

export function ExecutionView({
  view, pinnedStage, onStageSelect, onRetryNode, project, run, automatic, busy,
  sseConnected = false, sseEvents = [], prdDraft, onPrdDraftChange, onConfirm,
  onStartDelivery, onPauseRun, onResumeRun, onHumanDecision, onRollbackCheckpoint,
  onMergeBranch, onRetryArchive, onTogglePreview, onIterate, onPrdDecision, onToast,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  sseConnected?: boolean;
  sseEvents?: SseEventFrame[];
  prdDraft?: string;
  onPrdDraftChange?: (value: string) => void;
  onConfirm?: (opts: ConfirmOptions) => Promise<boolean>;
  onStartDelivery: () => void;
  view: StudioViewId;
  pinnedStage: string;
  onStageSelect: (id: string) => void;
  onRetryNode: (nodeId: string, feedback: string) => Promise<void>;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onHumanDecision?: (nodeId: string, action: 'approve' | 'revise' | 'reject', feedback?: string) => Promise<void>;
  onRollbackCheckpoint?: (checkpointId: string) => Promise<void>;
  onMergeBranch?: () => Promise<void>;
  onRetryArchive: () => void;
  onTogglePreview: (start: boolean) => void;
  onIterate: (feedback: string) => void;
  onPrdDecision: (action: 'approve' | 'revise', text?: string) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const status = ad?.status ?? run?.status ?? 'idle';
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);

  useEffect(() => {
    if (!run) { setCheckpoints([]); return; }
    let cancelled = false;
    studioApi.listCheckpoints(project.id, run.id)
      .then(res => { if (!cancelled) setCheckpoints(res.checkpoints || []); })
      .catch(() => { if (!cancelled) setCheckpoints([]); });
    return () => { cancelled = true; };
  }, [project.id, run?.id, status]);

  if (!run) {
    return (
      <div className="st-empty">
        <PackageCheck size={28} strokeWidth={1.5} />
        <h3>{view === 'meeting' ? '还没有需求会议' : view === 'prd' ? '还没有需求规格' : '准备开始第一轮交付'}</h3>
        <p>选择标准流程，产品、架构和测试三方会按需求提出建议。你可以确认范围，也可以带着修改意见重新讨论。</p>
        <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动工作流</button>
      </div>
    );
  }

  const meta = resolveRunBannerMeta(run, ad);
  const previewActive = Boolean(meta.downloadReady && ad?.engine === 'agentic' && ad?.previewAvailable !== false && ad?.preview?.active && ad?.preview?.url);
  const previewUrl = ad?.preview?.url ?? null;
  const canIterate = Boolean(meta.downloadReady && ad?.engine === 'agentic' && ad?.canIterate !== false);
  const detailOnly = meta.canRelease && run.executionMode !== 'brownfield'
    && (view === 'meeting' || view === 'prd' || view === 'testing' || (view === 'execution' && !!pinnedStage && pinnedStage !== 'release'));

  return (
    <div className="st-scroll-pane tf-execution">
      {(!detailOnly || previewActive) && (
        <RunCommandHeader
          run={run}
          ad={ad}
          meta={meta}
          busy={busy}
          sseConnected={sseConnected}
          checkpoints={checkpoints}
          onPauseRun={onPauseRun}
          onResumeRun={onResumeRun}
          onRollbackCheckpoint={onRollbackCheckpoint}
          onRetryArchive={onRetryArchive}
          onTogglePreview={onTogglePreview}
          onConfirm={onConfirm}
        />
      )}

      {(!detailOnly || view === 'testing') && (
        <DiagnosticActionCard
          run={run}
          automatic={ad}
          busy={busy}
          onRetryNode={onRetryNode}
          onInspectStage={onStageSelect}
        />
      )}

      {meta.isAwaitingHuman && run.pendingHumanNodeId && onHumanDecision && (
        <HumanGateCard nodeId={run.pendingHumanNodeId} busy={busy} onDecision={onHumanDecision} />
      )}

      {view === 'delivery' && <DeliverySummaryPanel run={run} automatic={ad} />}

      <NodeInspector
        run={run}
        automatic={ad}
        view={view}
        pinnedStage={pinnedStage}
        onStageSelect={onStageSelect}
        busy={busy}
        prdDraft={prdDraft}
        onPrdDraftChange={onPrdDraftChange}
        onPrdDecision={onPrdDecision}
        onRetryNode={onRetryNode}
      />

      <BrownfieldDiffCard run={run} busy={busy} onMergeBranch={onMergeBranch} />

      {previewActive && previewUrl && (
        <PreviewBanner previewUrl={previewUrl} busy={busy} onStop={() => onTogglePreview(false)} />
      )}

      {!detailOnly && <RunUsageArchive run={run} ad={ad} sseEvents={sseEvents} onToast={onToast} />}
      {!detailOnly && canIterate && <IterateCard busy={busy} onIterate={onIterate} />}
      {!detailOnly && meta.downloadReady && ad?.engine === 'agentic' && (
        <ArchiveManifestCard projectId={project.id} runId={run.id} busy={busy} />
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { StageBoard } from './stages/StageBoard';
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
import { deriveDiagnostics, DiagnosticActionCard } from './DiagnosticActionCard';
import { DeliverySummaryPanel } from './DeliverySummaryPanel';
import { UniversalDeliveryCard } from './UniversalDeliveryCard';
import { VisualQaGallery } from './VisualQaGallery';
import { TestReportPanel, type ReportRetry } from './panels/TestReportPanel';
import { ArchiveManifestCard, BrownfieldDiffCard, IterateCard, PreviewBanner, RunUsageArchive } from './DeliveryArtifactsCard';
import { analyzeRunDiagnosis, stagePhrase, type RunDiagnosisModel } from './failure-diagnosis';
import { resolveActiveGateChallengeId } from './useStudioActions';
import type { ConfirmOptions } from './ConfirmModal';
import type {
  AutomaticDeliveryStatus,
  CheckpointRecord,
  HumanDecisionAction,
  ProjectDetail,
  RunRecord,
  SseEventFrame,
  StudioViewId,
} from './types';

export function resolveNodeDisplayName(
  nodeId: string,
  run?: RunRecord | null,
  ad?: AutomaticDeliveryStatus | null,
): string {
  const builtin = stageName(nodeId);
  if (builtin !== nodeId) return builtin;
  const graphTitle = run?.workflowGraph?.nodes?.find(n => n.id === nodeId)?.title?.trim();
  const traceTitle = (ad?.nodeTraces ?? run?.nodeTraces)?.[nodeId]?.title?.trim();
  return graphTitle || traceTitle || nodeId;
}

export function resolveHumanGateDraftKey(
  run: RunRecord | null | undefined,
  ad: AutomaticDeliveryStatus | null | undefined,
  nodeId: string,
): string {
  const runId = run?.id ?? '';
  const challengeId = resolveActiveGateChallengeId(run, nodeId);
  if (challengeId) return `${runId}:${nodeId}:challenge:${challengeId}`;
  const trace = (ad?.nodeTraces ?? run?.nodeTraces)?.[nodeId];
  const attempt = trace?.attempt ?? run?.pendingGateChallenge?.attemptNumber ?? 1;
  return `${runId}:${nodeId}:attempt:${attempt}`;
}

export interface HumanGateReviewItem {
  label: string;
  detail: string;
  targetStageId?: string;
}

export interface HumanGateContextModel {
  nodeId: string;
  nodeLabel: string;
  isCustomHumanGate: boolean;
  challengeId?: string;
  draftKey: string;
  upstreamLabels: string[];
  nextNodeId: string | null;
  nextNodeLabel: string | null;
  versionTag: string | null;
  heading: string;
  description: string;
  placeholder: string;
  approveLabel: string;
  reviseLabel: string;
  reviewItems: HumanGateReviewItem[];
}

function summarizeSourceExcerpt(rawText: string, maxChars = 420): string {
  const compact = rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!compact) return '';
  return compact.length > maxChars ? `${compact.slice(0, maxChars).trimEnd()}…` : compact;
}

export function buildHumanGateContext({
  nodeId,
  project,
  run,
  ad,
}: {
  nodeId: string;
  project?: ProjectDetail | null;
  run: RunRecord;
  ad?: AutomaticDeliveryStatus | null;
}): HumanGateContextModel {
  const nodeConfig = run.workflowGraph?.nodes?.find(n => n.id === nodeId) ?? null;
  const traces = ad?.nodeTraces ?? run.nodeTraces ?? {};
  const trace = traces[nodeId] ?? null;
  const inputCtx = trace?.inputContext && typeof trace.inputContext === 'object' ? trace.inputContext : null;
  const isCustomHumanGate = Boolean(nodeConfig?.kind === 'human_gate' || trace?.mode === 'human_gate');
  const nodeLabel = resolveNodeDisplayName(nodeId, run, ad);
  const challengeId = resolveActiveGateChallengeId(run, nodeId);
  const draftKey = resolveHumanGateDraftKey(run, ad, nodeId);

  const dependsOn = nodeConfig?.dependsOn?.length
    ? nodeConfig.dependsOn
    : (Array.isArray(inputCtx?.dependsOn) ? inputCtx.dependsOn.filter(Boolean).map(String) : []);
  const nextFromCtx = typeof inputCtx?.nextNodeId === 'string' && inputCtx.nextNodeId.trim() ? inputCtx.nextNodeId.trim() : null;
  const nextFromGraph = run.workflowGraph?.nodes?.find(n => n.enabled !== false && n.dependsOn?.includes(nodeId))?.id ?? null;
  const nextNodeId = nextFromCtx || nextFromGraph;
  const nextNodeLabel = nextNodeId ? resolveNodeDisplayName(nextNodeId, run, ad) : null;
  const upstreamLabels = dependsOn.map(id => resolveNodeDisplayName(id, run, ad));
  const versionTag = run.pendingGateChallenge?.workflowVersionTag || run.workflowVersionTag || null;
  const previousNote = typeof inputCtx?.note === 'string' && inputCtx.note.trim() ? inputCtx.note.trim() : null;

  const reviewItems: HumanGateReviewItem[] = [];
  if (previousNote) {
    reviewItems.push({ label: '上次修订意见', detail: previousNote });
  }

  if (isCustomHumanGate) {
    for (const depId of dependsOn) {
      const depLabel = resolveNodeDisplayName(depId, run, ad);
      const depTrace = traces[depId];
      const depTargetStage = stageName(depId) !== depId ? depId : undefined;
      if (depTrace?.summary) {
        reviewItems.push({ label: `前置阶段（${depLabel}）`, detail: safeTrace(depTrace.summary), targetStageId: depTargetStage });
      }
      if (depId === 'intake') {
        const rawSource = String(project?.source?.content ?? project?.source?.text ?? '');
        const excerpt = summarizeSourceExcerpt(rawSource);
        if (excerpt) {
          const fileSuffix = project?.source?.filename ? `（${project.source.filename}）` : '';
          reviewItems.push({ label: `待审原始需求${fileSuffix}`, detail: excerpt, targetStageId: depTargetStage });
        }
      } else if (depId === 'spec' && run.spec?.summary) {
        reviewItems.push({ label: `设计规格摘要（${run.spec.title || depLabel}）`, detail: safeTrace(run.spec.summary), targetStageId: depTargetStage });
      } else if (depTrace?.reviewSeats?.verdict) {
        reviewItems.push({
          label: `${depLabel}结论`,
          detail: `结论：${depTrace.reviewSeats.verdict}，阻塞项 ${depTrace.reviewSeats.openBlockingIssues} 个`,
          targetStageId: depTargetStage,
        });
      } else if (depTrace?.testSuite) {
        reviewItems.push({
          label: `${depLabel}结果`,
          detail: `通过 ${depTrace.testSuite.passed} / 失败 ${depTrace.testSuite.failed}`,
          targetStageId: depTargetStage,
        });
      }
      const depArtifacts = (run.artifacts ?? []).filter(a => !a.versionOf && (a.nodeId === depId || (!a.nodeId && a.stageId === depId)));
      if (depArtifacts.length > 0) {
        reviewItems.push({ label: `${depLabel}产出文件`, detail: depArtifacts.map(a => a.title || a.name).join('、'), targetStageId: depTargetStage });
      }
    }
    if (reviewItems.length === 0 && trace?.summary) {
      reviewItems.push({ label: '当前审批说明', detail: safeTrace(trace.summary) });
    }
  } else {
    if (trace?.summary) {
      reviewItems.push({ label: `${nodeLabel}摘要`, detail: safeTrace(trace.summary) });
    }
    if (trace?.testSuite) {
      reviewItems.push({ label: '测试结果', detail: `通过 ${trace.testSuite.passed} / 失败 ${trace.testSuite.failed}` });
    }
    if (trace?.reviewSeats?.verdict) {
      reviewItems.push({ label: '审查结论', detail: `结论：${trace.reviewSeats.verdict}，阻塞项 ${trace.reviewSeats.openBlockingIssues} 个` });
    }
    const nodeArtifacts = (run.artifacts ?? []).filter(a => !a.versionOf && (a.nodeId === nodeId || (!a.nodeId && a.stageId === nodeId)));
    if (nodeArtifacts.length > 0) {
      reviewItems.push({ label: '本阶段产出', detail: nodeArtifacts.map(a => a.title || a.name).join('、') });
    }
  }

  return {
    nodeId,
    nodeLabel,
    isCustomHumanGate,
    challengeId,
    draftKey,
    upstreamLabels,
    nextNodeId,
    nextNodeLabel,
    versionTag,
    heading: isCustomHumanGate ? `人工审批：${nodeLabel}` : `确认${nodeLabel}结果`,
    description: isCustomHumanGate
      ? (nextNodeLabel
        ? `请核对以下内容。批准后进入「${nextNodeLabel}」。如需修改，请写明修订意见。`
        : '请核对以下内容。如需修改，请写明修订意见。')
      : '你可以批准进入下一节点，或输入修订意见退回重跑该节点，也可驳回终止。',
    placeholder: isCustomHumanGate
      ? '可选：审批备注，或退回修订时的具体意见…'
      : '可选：批准备注，或退回修订时的具体意见…',
    approveLabel: isCustomHumanGate && nextNodeLabel ? `批准并进入${nextNodeLabel}` : '批准继续下一节点',
    reviseLabel: isCustomHumanGate ? '提交修订意见' : '提交意见重跑本节点',
    reviewItems,
  };
}

function resolveRunBannerMeta(
  run: RunRecord,
  ad: AutomaticDeliveryStatus | null,
  diagnosis: RunDiagnosisModel,
  hasDiagnosisCard: boolean,
) {
  const status = ad?.status ?? run.status ?? 'idle';
  const downloadReady = canDownload(ad);
  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isPaused = status === 'paused' || status === 'interrupted_recoverable';
  const isAwaitingHuman = status === 'awaiting_human';
  const isAwaitingPrd = status === 'awaiting_prd_approval';
  const isPassed = status === 'completed' || status === 'succeeded';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(status);
  const canRelease = isPassed && downloadReady;
  const here = resolveNodeDisplayName(currentStage(run, ad), run, ad);
  const stageText = stagePhrase(diagnosis.primaryStageId);
  const failureLabel = diagnosis.reason.kind === 'operator_cancelled'
    ? `${stageText}已停止`
    : diagnosis.reason.tone === 'halt'
      ? `${stageText}已中断`
      : `${stageText}未通过`;
  const remaining = canRelease ? summarizeCoverage(run.rtm ?? ad?.rtm).gaps.length : 0;

  let headline = '等待执行';
  if (canRelease) headline = remaining ? '核心验收通过，可下载' : '验收通过，可以交付';
  else if (isAwaitingPrd) headline = '请确认需求范围';
  else if (isAwaitingHuman) headline = `请审核${here}`;
  else if (isPaused) headline = `已暂停在${here}`;
  else if (isRunning) headline = `${here}进行中`;
  else if (isFailed) headline = failureLabel;
  else if (isPassed) headline = '本轮已结束';

  const failState = hasDiagnosisCard
    ? (diagnosis.reason.tone === 'halt' ? 'halted-warn' : 'halted')
    : 'failed';
  const state = canRelease ? 'passed' : isFailed ? failState : (isAwaitingPrd || isAwaitingHuman) ? 'waiting' : isRunning ? 'running' : 'idle';
  return { status, downloadReady, isRunning, isPaused, isAwaitingHuman, isFailed, canRelease, remaining, headline, state };
}

export function HumanGateCard({
  nodeId,
  project,
  run,
  ad,
  busy,
  onStageSelect,
  onDecision,
}: {
  nodeId: string;
  project?: ProjectDetail | null;
  run: RunRecord;
  ad?: AutomaticDeliveryStatus | null;
  busy: boolean;
  onStageSelect?: (id: string) => void;
  onDecision: (nodeId: string, action: HumanDecisionAction, feedback?: string, challengeId?: string | null) => Promise<void>;
}) {
  const gate = buildHumanGateContext({ nodeId, project, run, ad });
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    setFeedback('');
    setError('');
  }, [gate.draftKey]);

  const submit = async (action: HumanDecisionAction) => {
    setError('');
    try {
      await onDecision(nodeId, action, feedback, gate.challengeId ?? null);
      setFeedback('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '人工决策提交失败');
    }
  };

  return (
    <section
      className="st-card st-human-gate-card"
      data-testid="generic-human-gate"
      data-node-id={nodeId}
      data-challenge-id={gate.challengeId ?? ''}
    >
      <header className="st-card-head">
        <h3>{gate.heading}</h3>
        {(gate.upstreamLabels.length > 0 || gate.versionTag) && (
          <div className="tf-meta" data-testid="human-gate-meta">
            {gate.upstreamLabels.length > 0 && <span>前置：{gate.upstreamLabels.join('、')}</span>}
            {gate.versionTag && <span>版本 {gate.versionTag}</span>}
          </div>
        )}
      </header>
      <p className="st-hero-desc">{gate.description}</p>
      {gate.reviewItems.length > 0 && (
        <div className="st-meeting-audit" data-testid="human-gate-review-content">
          {gate.reviewItems.map((item, idx) => (
            <div key={`${item.label}-${idx}`} className="st-sse-row">
              <strong className="st-sse-type">{item.label}</strong>
              <span>{item.detail}</span>
              {item.targetStageId && onStageSelect && idx === gate.reviewItems.findIndex(row => row.targetStageId === item.targetStageId) && (
                <button
                  type="button"
                  className="tf-link"
                  onClick={() => onStageSelect(item.targetStageId!)}
                >
                  查看阶段
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <textarea
        className="st-textarea"
        aria-label="审批意见"
        data-testid="human-gate-feedback"
        rows={2}
        placeholder={gate.placeholder}
        value={feedback}
        onChange={e => { setFeedback(e.target.value); setError(''); }}
      />
      {error && <p className="st-error-inline" role="alert" data-testid="human-gate-error">{error}</p>}
      <div className="tf-inline-row tf-mt-10">
        <button type="button" className="st-btn st-btn-primary st-btn-sm" data-testid="human-gate-approve" disabled={busy} onClick={() => void submit('approve')}>
          {gate.approveLabel}
        </button>
        <button type="button" className="st-btn st-btn-ghost st-btn-sm" data-testid="human-gate-revise" disabled={busy || !feedback.trim()} onClick={() => void submit('revise')}>
          {gate.reviseLabel}
        </button>
        <button type="button" className="st-btn st-btn-danger-ghost st-btn-sm" data-testid="human-gate-reject" disabled={busy} onClick={() => void submit('reject')}>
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
  hideArchiveRetry = false,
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
  hideArchiveRetry?: boolean;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onRollbackCheckpoint?: (checkpointId: string) => Promise<void>;
  onRetryArchive: () => void;
  onTogglePreview: (start: boolean) => void;
  onConfirm?: (opts: ConfirmOptions) => Promise<boolean>;
}) {
  const [checkpointId, setCheckpointId] = useState('');
  const selectedCheckpoint = checkpoints.find(c => c.id === checkpointId) ?? checkpoints[0];
  const StatusIcon = meta.canRelease
    ? CheckCircle2
    : meta.state === 'halted-warn'
      ? AlertCircle
      : meta.isFailed
        ? XCircle
        : meta.state === 'waiting'
          ? AlertCircle
          : meta.isRunning
            ? Loader2
            : Clock;
  const info = run.executionMode === 'brownfield' ? '已有仓库' : ad?.workflowTemplate === 'fast' ? '快速流程' : '标准流程';
  const activeTasks = Object.values(ad?.taskStatuses ?? run.taskStatuses ?? {});
  const doneTasks = activeTasks.filter(t => t.status === 'passed').length;
  const tracesList = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {}).filter(n => n.status !== 'skipped');
  const passedStages = tracesList.filter(n => n.status === 'passed').length;
  const progressPct = Math.round((passedStages / Math.max(tracesList.length, 1)) * 100);
  const canRetryZip = Boolean(ad?.canRetryArchiveVerification) && !hideArchiveRetry;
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
                <b>已通过 {passedStages}/{tracesList.length}</b>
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
          <button
            type="button"
            className="st-btn st-btn-ghost"
            data-testid="run-pause-btn"
            onClick={onPauseRun}
            disabled={busy || Boolean(run.pauseRequested)}
          >
            <Pause size={13} /> {run.pauseRequested ? '暂停中…' : '暂停'}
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
  view, pinnedStage, preferredInspectorTab = null, onStageSelect, onRetryNode, project, run, automatic, busy,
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
  preferredInspectorTab?: 'logs' | 'artifacts' | 'context' | 'evidence' | 'discussion' | null;
  onStageSelect: (id: string) => void;
  onRetryNode: ReportRetry;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onHumanDecision?: (nodeId: string, action: HumanDecisionAction, feedback?: string, challengeId?: string | null) => Promise<void>;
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

  const diagnostics = deriveDiagnostics(run, ad);
  const diagnosis = analyzeRunDiagnosis(run, ad, diagnostics);
  const canRelease = (status === 'completed' || status === 'succeeded') && canDownload(ad);
  const detailOnly = canRelease && run.executionMode !== 'brownfield'
    && (view === 'meeting' || view === 'prd' || view === 'testing' || (view === 'execution' && !!pinnedStage && pinnedStage !== 'release'));
  const showDiagnosis = diagnosis.isTerminalIssue && (!detailOnly || view === 'testing');
  const meta = resolveRunBannerMeta(run, ad, diagnosis, showDiagnosis);
  const previewActive = Boolean(meta.downloadReady && ad?.engine === 'agentic' && ad?.previewAvailable !== false && ad?.preview?.active && ad?.preview?.url);
  const previewUrl = ad?.preview?.url ?? null;
  const canIterate = Boolean(meta.downloadReady && ad?.engine === 'agentic' && ad?.canIterate !== false);
  const primaryRetryNodeId = showDiagnosis && diagnosis.primaryAction.kind === 'retry_node'
    ? diagnosis.primaryAction.nodeId
    : null;

  const runPanels = (
    <>
      {view === 'testing' && run.coordination && <StageBoard run={run} key={run.id}/>}
      {view === 'testing' && (
        <TestReportPanel run={run} automatic={ad} busy={busy} onConfirm={onConfirm} onRetryNode={onRetryNode} />
      )}
      {(view === 'testing' || view === 'delivery') && (
        <VisualQaGallery projectId={project.id} runId={run.id} />
      )}
      {(!detailOnly || previewActive) && (
        <RunCommandHeader
          run={run}
          ad={ad}
          meta={meta}
          busy={busy}
          sseConnected={sseConnected}
          checkpoints={checkpoints}
          hideArchiveRetry={showDiagnosis && diagnosis.primaryAction.kind === 'retry_archive'}
          onPauseRun={onPauseRun}
          onResumeRun={onResumeRun}
          onRollbackCheckpoint={onRollbackCheckpoint}
          onRetryArchive={onRetryArchive}
          onTogglePreview={onTogglePreview}
          onConfirm={onConfirm}
        />
      )}

      {showDiagnosis && (
        <DiagnosticActionCard
          run={run}
          automatic={ad}
          busy={busy}
          onRetryNode={onRetryNode}
          onRetryArchive={onRetryArchive}
          onInspectStage={onStageSelect}
        />
      )}

      {meta.isAwaitingHuman && run.pendingHumanNodeId && onHumanDecision && (
        <HumanGateCard
          key={resolveHumanGateDraftKey(run, ad, run.pendingHumanNodeId)}
          nodeId={run.pendingHumanNodeId}
          project={project}
          run={run}
          ad={ad}
          busy={busy}
          onStageSelect={onStageSelect}
          onDecision={onHumanDecision}
        />
      )}

      {view === 'delivery' && <DeliverySummaryPanel run={run} automatic={ad} />}
    </>
  );

  return (
    <div className="st-scroll-pane tf-execution">
      {view !== 'testing' && runPanels}
      <NodeInspector
        afterProgress={view === 'testing' ? runPanels : null}
        run={run}
        automatic={ad}
        view={view}
        pinnedStage={pinnedStage}
        preferredInspectorTab={preferredInspectorTab}
        onStageSelect={onStageSelect}
        busy={busy}
        prdDraft={prdDraft}
        onPrdDraftChange={onPrdDraftChange}
        onPrdDecision={onPrdDecision}
        onRetryNode={onRetryNode}
        suppressPrimaryRetryNodeId={primaryRetryNodeId}
        suppressDuplicateErrorSummary={showDiagnosis}
      />

      <BrownfieldDiffCard run={run} busy={busy} onMergeBranch={onMergeBranch} />
      <UniversalDeliveryCard projectId={project.id} run={run} />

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

import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { StageBoard } from './stages/StageBoard';
import { useEffect, useState, type ReactNode } from 'react';
import { ArrowRight, ChevronRight, FileText, History, MessagesSquare, Network, NotebookTabs, RefreshCw, TestTube2 } from 'lucide-react';
import { formatDuration } from './api';
import { currentStage, ExecutionFlowChart, stepsForRun, preferredStage, stageNameForRun, stateName } from './ExecutionFlowChart';
import { normalizeTrackStateClass } from './execution-track';
import { RequirementsBaseline } from './RequirementsBaseline';
import { baselineState } from './dag/flow-model';
import { MeetingRoom } from './MeetingRoom';
import { PresentationSpecPanel } from './DesignPreview';
import { ExperienceEvidenceSection, ReleaseEvidence, ReviewEvidence, TestEvidence } from './NodeEvidence';
import { NodeReceiptDetails } from './NodeReceiptDetails';
import { ContextPane, Documents, NodeLogs } from './NodeRecords';
import { isRetryableNodeForRun, isStaleTestSuite } from './failure-diagnosis';
import { useArtifactContent } from './useArtifactContent';
import { useNodeTrace } from './useNodeTrace';
import type { AutomaticDeliveryStatus, NodeTrace, RunArtifact, RunRecord, StudioViewId } from './types';

type Tab = 'logs' | 'artifacts' | 'context' | 'evidence' | 'discussion';
type Props = {
  afterProgress?: ReactNode;
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  view: StudioViewId;
  pinnedStage: string;
  preferredInspectorTab?: Tab | null;
  onStageSelect: (id: string) => void;
  busy: boolean;
  prdDraft?: string;
  onPrdDraftChange?: (value: string) => void;
  onRetryNode: (nodeId: string, feedback: string) => Promise<void>;
  onPrdDecision?: (action: 'approve' | 'revise', text?: string) => Promise<void>;
  suppressPrimaryRetryNodeId?: string | null;
  suppressDuplicateErrorSummary?: boolean;
};

function makeTabs(node: NodeTrace, files: RunArtifact[], repository: boolean, staleTestSuite: boolean) {
  const items: { id: Tab; icon: typeof FileText; label: string }[] = [];
  if (node.nodeId === 'meeting' && node.meetingAudit) items.push({ id: 'discussion', icon: MessagesSquare, label: '讨论与结论' });
  const preferLogsFirst = staleTestSuite && Boolean(node.logs?.length);
  if (preferLogsFirst) items.push({ id: 'logs', icon: History, label: '执行日志' });
  if (node.testSuite || node.reviewSeats || node.evidenceManifest || node.experienceEvaluation || (node.nodeId === 'release' && !repository)) {
    const evidenceLabel = node.reviewSeats
      ? '审查结论'
      : node.testSuite
        ? (staleTestSuite ? '上轮用例（历史）' : '测试用例')
        : (node.evidenceManifest || node.experienceEvaluation)
          ? '体验证据'
          : '交付凭据';
    items.push({ id: 'evidence', icon: TestTube2, label: evidenceLabel });
  }
  if (files.length) items.push({ id: 'artifacts', icon: NotebookTabs, label: '节点文件' });
  if (!preferLogsFirst && (node.status === 'running' || node.status === 'failed' || !items.length)) {
    items.push({ id: 'logs', icon: History, label: '执行日志' });
  }
  items.push({ id: 'context', icon: Network, label: '交接与提示词' });
  if (!items.some(i => i.id === 'logs')) items.push({ id: 'logs', icon: History, label: '执行日志' });
  return items;
}

function Retry({ node, busy, onRetryNode, run }: Pick<Props, 'onRetryNode' | 'busy' | 'run'> & { node: NodeTrace }) {
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState('');
  const archiveOnly = node.nodeId === 'release' && run.executionMode !== 'brownfield';
  const steps = stepsForRun(run, run.automaticDelivery ?? null).filter(s => s.id !== 'prd');
  const current = steps.findIndex(s => s.id === node.nodeId);
  const descendants = current < 0 ? [] : steps.slice(current + 1).filter(s => s.status !== 'skipped');
  return <div className="tf-retry">
    <button type="button" data-testid="retry-node-open" className="st-btn st-btn-ghost st-btn-sm"
      aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}><RefreshCw size={14} />从此节点重试</button>
    {open && <form className="tf-retry-content" onKeyDown={e => { if (e.key === 'Escape') setOpen(false); }} onSubmit={e => {
      e.preventDefault();
      void onRetryNode(node.nodeId, comment.trim()).then(() => setOpen(false)).catch(() => {});
    }}>
      <h3>从“{steps[current]?.label || stageNameForRun(node.nodeId, run, run.automaticDelivery ?? null)}”继续</h3>
      {archiveOnly ? <p>保留已通过审查的候选与测试，重新执行打包和复验。此操作不调用模型。</p>
        : <p>保留此前通过的步骤，重新计算所选步骤{descendants.length ? '及后续结果' : ''}。历史日志保留，重试可能产生模型费用。</p>}
      {descendants.length > 0 && <small>影响范围　{descendants.map(s => s.label).join('、')}</small>}
      {!archiveOnly && <textarea aria-label="重试说明" value={comment} onChange={e => setComment(e.target.value)} maxLength={4000} rows={2} placeholder="补充修复要求（可选）" />}
      <div className="st-btn-row">
        <button type="button" className="st-btn st-btn-ghost" onClick={() => setOpen(false)}>取消</button>
        <button type="submit" disabled={busy} data-testid="retry-node-confirm" className="st-btn st-btn-primary">{archiveOnly ? '重新打包并复验' : '确认重试并授权用量'}</button>
      </div>
    </form>}
  </div>;
}

function filesForNode(node: NodeTrace, run: RunRecord) {
  const files = run.artifacts || [];
  const refs = new Set(node.artifacts?.map(a => a.name));
  const linked = files.filter(f => refs.has(f.name) || f.nodeId === node.nodeId || (!f.nodeId && f.stageId === node.nodeId));
  return node.nodeId === 'spec' ? linked.sort((a, b) => Number(b.name === 'spec.md') - Number(a.name === 'spec.md')) : linked;
}

export function NodeInspector({
  run, automatic, busy, prdDraft, onPrdDraftChange, onPrdDecision, view, pinnedStage, preferredInspectorTab = null, onStageSelect, onRetryNode,
  suppressPrimaryRetryNodeId = null, suppressDuplicateErrorSummary = false, afterProgress,
}: Props) {
  const ad = automatic ?? run.automaticDelivery ?? null;
  const traces = ad?.nodeTraces ?? run.nodeTraces ?? {};
  const status = ad?.status ?? run.status;
  const waiting = status === 'awaiting_prd_approval';
  const approval = ad?.prdApproval ?? run.prdApproval;
  const current = currentStage(run, ad);
  const baseline = baselineState(run, ad);
  const [localComment, setLocalComment] = useState('');
  const comment = onPrdDraftChange ? (prdDraft ?? '') : localComment;
  const setComment = onPrdDraftChange ?? setLocalComment;
  const [tab, setTab] = useState<Tab | null>(preferredInspectorTab);
  const [chosen, chooseFile] = useState('');
  const [archiveStep, selectArchive] = useState('');
  const preferred = preferredStage(view, current, traces);
  const selected = pinnedStage || preferred;
  const steps = stepsForRun(run, ad);
  const activeStep = steps.find(s => s.id === selected);
  const resolvedTitle = activeStep?.label || stageNameForRun(selected, run, ad);
  const currentLabel = steps.find(s => s.id === current)?.label || stageNameForRun(current, run, ad);
  const rawTrace = traces[selected] ?? {
    nodeId: selected,
    title: resolvedTitle,
    agentRole: activeStep?.kind === 'human_gate' ? '人工审批门禁' : '',
    mode: activeStep?.kind === 'human_gate' ? 'human_gate' : '',
    attempt: 0,
    status: 'pending',
  };
  const traceVersionKey = `${run.updatedAt ?? ''}:${rawTrace.attempt ?? 0}:${rawTrace.status ?? ''}`;
  const hydrated = useNodeTrace(run.projectId, run.id, selected, rawTrace, traceVersionKey, Boolean(traces[selected]));
  const trace = hydrated.trace ?? rawTrace;
  const node: NodeTrace = {
    ...trace,
    title: trace.title?.trim() || resolvedTitle,
    status: activeStep?.status || trace.status,
  };
  const statusClass = normalizeTrackStateClass(node.status);
  const staleTestSuite = isStaleTestSuite(node);
  const files = filesForNode(node, run);
  const tabs = makeTabs(node, files, (run.executionMode ?? run.workflowGraph?.executionMode) === 'brownfield', staleTestSuite);
  const active = tabs.find(t => t.id === tab)?.id ?? tabs[0].id;
  const callBudgetExhausted = Boolean(suppressDuplicateErrorSummary && /Exceeded delivery call budget/iu.test(ad?.error ?? ''));
  const suppressInspectorRetry = Boolean(
    suppressDuplicateErrorSummary && (!pinnedStage || selected === suppressPrimaryRetryNodeId),
  );
  const allowRetry = !callBudgetExhausted
    && !suppressInspectorRetry
    && isRetryableNodeForRun(selected, run, ad);
  const rawRunError = safeTrace(ad?.error ?? '').trim();
  const nodeSummaryText = safeTrace(node.summary ?? '').trim();
  const isDuplicateErrorSummary = Boolean(
    suppressDuplicateErrorSummary
    && node.status === 'failed'
    && rawRunError
    && nodeSummaryText
    && (nodeSummaryText === rawRunError || rawRunError.includes(nodeSummaryText) || nodeSummaryText.includes(rawRunError)),
  );
  const isHistoricalPriorReview = Boolean(
    selected === 'review'
    && node.reviewSeats?.routing === 'reverify_same_candidate'
    && (traces.e2e_test?.status === 'failed' || traces.api_test?.status === 'failed'),
  );
  const select = (id: string) => {
    if (id !== 'prd' && !steps.some(s => s.id === id)) return;
    selectArchive('');
    onStageSelect(id);
    chooseFile('');
    setTab(null);
  };
  useEffect(() => {
    setTab(preferredInspectorTab ?? null);
    chooseFile('');
    selectArchive(step => step === selected ? step : '');
  }, [selected, view, approval?.round, preferredInspectorTab]);
  const openDocument = (name: string) => {
    chooseFile(name);
    setTab('artifacts');
  };
  const prdArtifact = files.find(f => f.name === 'prd.md') ?? null;
  const scriptArtifact = node.testSuite?.scriptArtifact ? (files.find(f => f.name === node.testSuite?.scriptArtifact) ?? null) : null;
  const logArtifact = node.testSuite?.logArtifact ? (files.find(f => f.name === node.testSuite?.logArtifact) ?? null) : null;
  const prdBody = useArtifactContent(run.projectId, run.id, prdArtifact, active === 'discussion' && Boolean(prdArtifact));
  const scriptBody = useArtifactContent(run.projectId, run.id, scriptArtifact, active === 'evidence' && Boolean(scriptArtifact));
  const logBody = useArtifactContent(
    run.projectId,
    run.id,
    logArtifact,
    active === 'evidence' && Boolean(logArtifact) && !node.testSuite?.rawLog,
  );
  const hydratedSuite = node.testSuite && !node.testSuite.rawLog && logBody.content
    ? { ...node.testSuite, rawLog: logBody.content }
    : node.testSuite;
  const progress = <ExecutionFlowChart steps={steps} selected={selected} onSelect={select} baseline={baseline} />;
  const inspector = <section className="tf-inspector" data-testid="whitebox-node-inspector">
    {!afterProgress && progress}
    {selected === 'prd' ? <RequirementsBaseline key={baseline.hash || baseline.round} run={run} ad={ad} baseline={baseline} select={select} /> :
    <div className="tf-inspector-body" key={selected}>
      {selected === 'coding' && run.coordination && <StageBoard run={run} key={run.id} compact/>}
      <div className="tf-heading-line tf-node-title">
        <div><h2>{resolvedTitle}</h2>
          <span className={'tf-state is-' + statusClass}>{stateName[node.status] || node.status}</span>
          {activeStep?.kind === 'human_gate' && <small>人工审批门禁</small>}
          {selected === 'meeting' && node.meetingAudit && <small>第 {approval?.round ?? node.meetingAudit.round ?? 1} 轮</small>}
          {selected !== 'meeting' && node.attempt > 1 && <small>第 {node.attempt} 轮</small>}
          {node.durationMs != null && <small>{archiveStep === selected && active === 'evidence' ? '初验用时 ' : ''}{formatDuration(node.durationMs)}</small>}
        </div>
        {selected !== current && <button type="button" className="tf-link" onClick={() => onStageSelect('')}>回到{currentLabel}<ArrowRight size={13} /></button>}
      </div>
      {isDuplicateErrorSummary ? (
        staleTestSuite && (
          <p className="tf-node-summary">
            本轮尚无新测试结果。上方可查看处理建议，下方保留此前的用例和日志。
          </p>
        )
      ) : (
        node.summary && !(active === 'evidence' && (node.testSuite || node.reviewSeats) && node.status === 'passed') && (selected !== 'meeting' || !node.meetingAudit) && node.status !== 'pending' &&
          <p className="tf-node-summary">{safeTrace(node.summary)}</p>
      )}
      {node.evidence && !['pending', 'running'].includes(node.status) && <NodeReceiptDetails receipt={node.evidence} />}
      {allowRetry && <Retry key={run.id + selected} run={run} node={node} busy={busy} onRetryNode={onRetryNode} />}
      <div className="tf-tabs" aria-label="节点资料">
        {tabs.map(({ id, label, icon: Icon }) => <button type="button" key={id}
          data-testid={'inspector-tab-' + id} aria-pressed={active === id} onClick={() => setTab(id)}>
          <Icon size={15} />{label}
        </button>)}
      </div>
      <div className="tf-tab-content">
        {active === 'discussion' && node.meetingAudit && <MeetingRoom key={approval?.prdHash ?? node.meetingAudit.round}
          prdContent={prdBody.content || undefined} comment={comment} setComment={setComment}
          audit={node.meetingAudit} approval={approval} busy={busy} waiting={waiting} onDecision={onPrdDecision} openDocument={openDocument} />}
        {active === 'logs' && <NodeLogs node={node} />}
        {active === 'context' && <ContextPane key={run.id + selected} run={run} node={node} traces={traces} select={select} />}
        {active === 'artifacts' && <>
          {selected === 'spec' && <PresentationSpecPanel spec={(ad?.spec ?? run.spec)?.presentationSpec} />}
          <Documents run={run} files={files} chosen={chosen} onChoose={chooseFile} />
        </>}
        {active === 'evidence' && <div data-testid="inspector-evidence-pane">
          {hydratedSuite && <TestEvidence key={selected} ad={ad} archive={archiveStep === selected} chooseArchive={value => selectArchive(value ? selected : '')}
            suite={hydratedSuite} script={scriptBody.content || undefined}
            historicalNotice={staleTestSuite ? { sourceRound: node.testSuiteAttempt, running: node.status === 'running' } : null}
            openDocument={openDocument} />}
          {node.reviewSeats && <ReviewEvidence review={node.reviewSeats} isHistoricalPriorRound={isHistoricalPriorReview} openDocument={openDocument} />}
          {(node.evidenceManifest || node.experienceEvaluation || node.impactAnalysis) && (
            <ExperienceEvidenceSection
              presentationSpec={(ad?.spec ?? run.spec)?.presentationSpec}
              manifest={node.evidenceManifest}
              evaluation={node.experienceEvaluation}
              impact={node.impactAnalysis}
            />
          )}
          {selected === 'release' && <ReleaseEvidence run={run} ad={ad} openDocument={openDocument} select={id => {
            select(id);
            if (id === 'api_test' || id === 'e2e_test') selectArchive(id);
          }} />}
        </div>}
        {node.status === 'pending' && selected !== current && <button type="button" className="tf-link" onClick={() => select(current)}>
          查看当前进度 <ChevronRight size={15} />
        </button>}
      </div>
    </div>}
  </section>;
  if (!afterProgress) return inspector;
  return <>
    <div className="tf-inspector tf-progress-panel">{progress}</div>
    {afterProgress}
    {inspector}
  </>;
}

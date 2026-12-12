import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock,
  Code2,
  Download,
  FileCode2,
  FileText,
  FlaskConical,
  GitBranch,
  Globe,
  Loader2,
  MessageSquareText,
  PackageCheck,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  Terminal,
  Users,
  XCircle,
} from 'lucide-react';
import { formatDuration, formatTime, renderMarkdownHtml } from './api';
import type { AutomaticDeliveryStatus, NodeTrace, RunArtifact, RunRecord } from './types';

const ORDERED_NODE_IDS = [
  'intake',
  'meeting',
  'spec',
  'planning',
  'design_review',
  'coding',
  'api_test',
  'e2e_test',
  'review',
  'release',
] as const;

const NODE_META: Record<string, { label: string; short: string; icon: typeof FileText }> = {
  intake: { label: '需求录入', short: '需求', icon: FileText },
  meeting: { label: '多角色需求会议', short: '会议', icon: Users },
  spec: { label: '设计规格', short: '规格', icon: FileText },
  planning: { label: 'PM 任务编排', short: '编排', icon: GitBranch },
  design_review: { label: '前置设计评审', short: '设评', icon: ShieldCheck },
  coding: { label: '编码与单元自测', short: '编码', icon: Code2 },
  api_test: { label: '自动化接口测试', short: '接口测', icon: Terminal },
  e2e_test: { label: '端到端集成验收', short: 'E2E', icon: Globe },
  review: { label: '四席并行审查', short: '并审', icon: ShieldCheck },
  release: { label: 'ZIP 封存复验', short: '交付', icon: PackageCheck },
};

const MODE_LABELS: Record<string, string> = {
  multi_agent_parallel: '多 Agent 并行',
  single_agent: '单 Agent',
  platform_gate: '平台受控门禁',
};

type InspectorTab = 'logs' | 'artifacts' | 'context' | 'evidence';

function NodeStatusIcon({ status }: { status: string }) {
  if (status === 'passed') return <CheckCircle2 size={13} />;
  if (status === 'running') return <Loader2 size={13} className="st-spin" />;
  if (status === 'awaiting_approval') return <Clock size={13} />;
  if (status === 'failed') return <XCircle size={13} />;
  return <Circle size={11} />;
}

export function NodeInspector({
  projectId,
  run,
  automatic,
  downloadUrl,
  busy,
  onRetryArchive,
  onPrdDecision,
}: {
  projectId: string;
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  downloadUrl: string | null;
  busy: boolean;
  onRetryArchive: () => void;
  onPrdDecision?: (action: 'approve' | 'revise', text?: string) => Promise<void>;
}) {
  const traces = useMemo<Record<string, NodeTrace>>(() => {
    const raw = automatic?.nodeTraces ?? run.nodeTraces ?? {};
    return raw && typeof raw === 'object' ? raw : {};
  }, [automatic?.nodeTraces, run.nodeTraces]);

  const artifactsMap = useMemo(() => {
    const map = new Map<string, RunArtifact>();
    for (const art of run.artifacts ?? []) {
      map.set(art.name, art);
    }
    return map;
  }, [run.artifacts]);

  const effectiveStatus = automatic?.status ?? run.automaticDelivery?.status ?? run.status;
  const isAwaitingPrd = effectiveStatus === 'awaiting_prd_approval';
  const prdApproval = automatic?.prdApproval ?? run.automaticDelivery?.prdApproval ?? run.prdApproval ?? null;

  const defaultNodeId = useMemo(() => {
    if (isAwaitingPrd) return 'meeting';
    const awaiting = ORDERED_NODE_IDS.find(id => traces[id]?.status === 'awaiting_approval');
    if (awaiting) return awaiting;
    const failed = ORDERED_NODE_IDS.find(id => traces[id]?.status === 'failed');
    if (failed) return failed;
    const running = ORDERED_NODE_IDS.find(id => traces[id]?.status === 'running');
    if (running) return running;
    const lastPassed = [...ORDERED_NODE_IDS].reverse().find(id => traces[id]?.status === 'passed');
    return lastPassed || 'meeting';
  }, [traces, isAwaitingPrd]);

  const [selectedNodeId, setSelectedNodeId] = useState<string>(defaultNodeId);
  const [activeTab, setActiveTab] = useState<InspectorTab>(isAwaitingPrd ? 'artifacts' : 'logs');
  const [previewArtifactName, setPreviewArtifactName] = useState<string>(isAwaitingPrd ? 'prd.md' : '');
  const [prdComment, setPrdComment] = useState<string>('');
  const [prdError, setPrdError] = useState<string>('');

  useEffect(() => {
    if (isAwaitingPrd) {
      setSelectedNodeId('meeting');
      setActiveTab('artifacts');
      if (artifactsMap.has('prd.md')) {
        setPreviewArtifactName('prd.md');
      }
      setPrdError('');
    }
  }, [isAwaitingPrd, prdApproval?.round, artifactsMap]);

  const handlePrdAction = async (action: 'approve' | 'revise') => {
    if (!onPrdDecision || busy) return;
    const text = prdComment.trim();
    if (action === 'revise' && !text) {
      setPrdError('请先填写具体修订意见，再提交重开需求讨论会。');
      return;
    }
    setPrdError('');
    try {
      await onPrdDecision(action, text || undefined);
      setPrdComment('');
    } catch (err) {
      setPrdError(err instanceof Error ? err.message : '操作失败');
    }
  };

  const activeNode: NodeTrace = traces[selectedNodeId] ?? {
    nodeId: selectedNodeId,
    title: NODE_META[selectedNodeId]?.label ?? selectedNodeId,
    agentRole: '待执行',
    mode: 'single_agent',
    status: 'pending',
    attempt: 0,
    summary: '该节点尚未执行。',
    logs: [],
    artifacts: [],
    promptsSent: [],
  };

  const nodeArtifacts = useMemo(() => {
    const refs = activeNode.artifacts ?? [];
    if (refs.length) {
      return refs
        .map(ref => artifactsMap.get(ref.name) ?? { name: ref.name, title: ref.title, kind: ref.kind, content: '' })
        .filter(Boolean);
    }
    return (run.artifacts ?? []).filter(a => a.nodeId === selectedNodeId || a.stageId === selectedNodeId);
  }, [activeNode.artifacts, artifactsMap, run.artifacts, selectedNodeId]);

  const activeArtifact = useMemo(() => {
    if (previewArtifactName && artifactsMap.has(previewArtifactName)) {
      return artifactsMap.get(previewArtifactName)!;
    }
    return nodeArtifacts[0] ?? null;
  }, [previewArtifactName, artifactsMap, nodeArtifacts]);

  const handleSelectNode = (id: string) => {
    setSelectedNodeId(id);
    setPreviewArtifactName('');
    const node = traces[id];
    if (node?.reviewSeats || node?.testSuite) {
      setActiveTab('evidence');
    } else if (node?.artifacts?.length) {
      setActiveTab('artifacts');
    } else {
      setActiveTab('logs');
    }
  };

  const attempts = automatic?.attempts ?? run.automaticDelivery?.attempts ?? [];
  const recoveries = attempts.filter(a => a.status === 'coding_partial_recovery').length;
  const reworkRounds = Math.max(0, attempts.length - recoveries - 1);
  const routing = automatic?.complexityAssessment ?? run.automaticDelivery?.complexityAssessment ?? run.complexityAssessment ?? null;
  const executionTrack = automatic?.executionTrack ?? run.automaticDelivery?.executionTrack ?? run.executionTrack ?? routing?.selectedTier ?? null;
  const codingMode = automatic?.actualCodingMode ?? run.automaticDelivery?.actualCodingMode ?? run.actualCodingMode
    ?? automatic?.codingMode ?? run.automaticDelivery?.codingMode ?? run.codingMode ?? routing?.codingMode ?? null;
  const budgetLimits = automatic?.budgetLimits ?? run.automaticDelivery?.budgetLimits ?? run.budgetLimits ?? routing?.budget ?? null;
  const usedCalls = automatic?.usage?.calls ?? run.automaticDelivery?.usage?.calls ?? 0;

  return (
    <section className="st-card st-flow-card" data-testid="whitebox-node-inspector" aria-label="全流程节点白盒检视器">
      <header className="st-card-head">
        <div>
          <h3>10 节点白盒研发流水线（点击任意节点检视日志 / 产出 / 上下文提示词 / 测试与审查报告）</h3>
          <p className="st-flow-sub">
            {codingMode === 'vertical_slices'
              ? '需求基线 → 共享概要与任务拆分 → 逐片设计、编码、测试与评审 → API 分批回归 → 逐条业务场景 → 一致性评审 → ZIP 复验'
              : executionTrack === 'complex'
              ? '复杂轨道 · 三席会议 → 规格 → PM DAG/CPM → 前置设评 → 多 Dev 并行(Worktree) → 接口测 → E2E → 四席并审 → ZIP 复验'
              : executionTrack === 'simple'
                ? '简单轨道 · 三席会议 → 规格 → 轻量规划 → 单 Dev 直连编码 → 接口测 → E2E → 四席并审 → ZIP 复验'
                : '需求会议 → 设计规格 → PM DAG/CPM → 前置设计评审(测试计划+RMMM) → 编码单测 → 接口测 → E2E → 四席并审 → ZIP 复验'}
          </p>
        </div>
        <div className="st-flow-badges">
          {executionTrack && (
            <span
              className={`st-flow-pill ${executionTrack === 'complex' ? 'st-pill-complex' : 'st-pill-simple'}`}
              data-testid="run-track-badge"
            >
              {codingMode === 'vertical_slices' ? '单 Dev 增量开发' : executionTrack === 'complex' ? '多 Dev 并行复杂流' : '单 Dev 精简流'}
              {routing ? ` · ${routing.score}/100` : ''}
            </span>
          )}
          {routing?.mode === 'manual_override' && (
            <span className="st-flow-pill st-pill-warn" data-testid="run-track-override-badge">
              人工覆盖（评估为{routing.assessedTier === 'complex' ? '复杂' : '简单'}）
            </span>
          )}
          {budgetLimits?.maxTotalCalls && (
            <span className="st-flow-pill" data-testid="run-budget-pill">
              调用 {usedCalls} / {budgetLimits.maxTotalCalls}
            </span>
          )}
          {recoveries > 0 && <span className="st-flow-pill">局部恢复 {recoveries} 次</span>}
          {reworkRounds > 0 && <span className="st-flow-pill st-pill-warn">返工 {reworkRounds} 轮</span>}
          {activeNode.mode && <span className="st-flow-pill">{MODE_LABELS[activeNode.mode] || activeNode.mode}</span>}
        </div>
      </header>

      <div className="st-ni-strip" role="tablist" aria-label="流水线节点列表">
        {ORDERED_NODE_IDS.map((id, index) => {
          const meta = NODE_META[id];
          const trace = traces[id];
          const st = trace?.status ?? 'pending';
          const Icon = meta.icon;
          const isSelected = selectedNodeId === id;
          return (
            <div key={id} className="st-ni-step">
              <button
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid={`pipeline-node-${id}`}
                className={`st-ni-node st-fnode-${st === 'pending' ? 'idle' : st}${isSelected ? ' is-selected' : ''}`}
                onClick={() => handleSelectNode(id)}
              >
                <div className="st-fnode-top">
                  <span className="st-fnode-ic"><Icon size={13} /></span>
                  <span className="st-fnode-st"><NodeStatusIcon status={st} /></span>
                </div>
                <div className="st-fnode-title">{meta.label}</div>
                <div className="st-fnode-metric">
                  {st === 'awaiting_approval'
                    ? '待人工确认'
                    : id === 'coding' && codingMode
                      ? (codingMode === 'vertical_slices' ? '单 Dev 增量切片' : codingMode === 'multi_dev_parallel' ? '多 Dev 并行' : '单 Dev 直连')
                      : trace?.mode === 'multi_agent_parallel'
                        ? (id === 'review' ? '四席并发' : '三席并发')
                        : trace?.durationMs != null
                          ? formatDuration(trace.durationMs)
                          : (st === 'skipped' ? '已跳过' : '待执行')}
                </div>
              </button>
              {index < ORDERED_NODE_IDS.length - 1 && (
                <span className="st-ni-arrow" aria-hidden="true"><ArrowRight size={13} /></span>
              )}
            </div>
          );
        })}
      </div>

      {/* Inline Human-in-the-Loop PRD Approval Gate */}
      {isAwaitingPrd && onPrdDecision && (
        <div className="st-prd-gate" data-testid="prd-approval-gate" role="region" aria-label="PRD 人工确认门禁">
          <div className="st-prd-gate-head">
            <div>
              <div className="st-ni-title-row">
                <strong>PRD 人工确认门禁（第 {prdApproval?.round ?? 1} 轮）</strong>
                <span className="st-ni-badge st-st-awaiting_approval">等待 Product Owner 确认</span>
                <span className="st-ni-badge">
                  已修订 {prdApproval?.revisionCount ?? 0} / {prdApproval?.maxRevisions ?? 3} 轮
                </span>
                {prdApproval?.prdHash && (
                  <span className="st-mono-muted">PRD SHA-256: {prdApproval.prdHash.slice(0, 12)}</span>
                )}
              </div>
              <p className="st-ni-summary">
                请核对下方 <code>prd.md</code>（含 NABCD、Persona、Scenario、优先级矩阵、NFR 与验收标准）及会议纪要；确认无误后批准进入设计规格，或填写具体修订意见重开需求讨论会。
              </p>
            </div>
            <div className="st-btn-row">
              {artifactsMap.has('prd.md') && (
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-ghost"
                  onClick={() => {
                    setSelectedNodeId('meeting');
                    setActiveTab('artifacts');
                    setPreviewArtifactName('prd.md');
                  }}
                >
                  查看 prd.md
                </button>
              )}
              {artifactsMap.has('meeting-minutes.md') && (
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-ghost"
                  onClick={() => {
                    setSelectedNodeId('meeting');
                    setActiveTab('artifacts');
                    setPreviewArtifactName('meeting-minutes.md');
                  }}
                >
                  查看会议纪要
                </button>
              )}
            </div>
          </div>

          <textarea
            className="st-iterate-input"
            data-testid="prd-approval-feedback"
            rows={3}
            maxLength={4000}
            value={prdComment}
            onChange={e => {
              setPrdComment(e.target.value);
              if (prdError) setPrdError('');
            }}
            placeholder="批准时可选填审批备注；若需重开讨论会修订 PRD，请在此填写具体修订意见（必填）…"
            disabled={busy}
          />
          {prdError && <p className="st-error-inline" role="alert" data-testid="prd-approval-error">{prdError}</p>}

          <div className="st-prd-gate-actions">
            <button
              type="button"
              className="st-btn st-btn-emerald"
              data-testid="prd-approve-btn"
              disabled={busy}
              onClick={() => void handlePrdAction('approve')}
            >
              <CheckCircle2 size={14} /> 批准进入设计规格
            </button>
            <button
              type="button"
              className="st-btn st-btn-ghost"
              data-testid="prd-revise-btn"
              disabled={busy || (prdApproval?.revisionCount ?? 0) >= (prdApproval?.maxRevisions ?? 3)}
              onClick={() => void handlePrdAction('revise')}
            >
              <RotateCcw size={14} />
              {(prdApproval?.revisionCount ?? 0) >= (prdApproval?.maxRevisions ?? 3)
                ? '已达 3 轮修订上限'
                : '提交修订意见重开讨论会'}
            </button>
          </div>

          {(prdApproval?.history?.length ?? 0) > 0 && (
            <details className="st-prd-history">
              <summary>历史审阅与修订记录（{prdApproval!.history!.length} 条）</summary>
              <ul>
                {prdApproval!.history!.map((item, idx) => (
                  <li key={`${item.at}-${idx}`}>
                    <code>第 {item.round} 轮</code>{' '}
                    <strong>{item.action === 'approve' ? '批准' : '驳回修订'}</strong>
                    {' · '}{item.actor || 'Product Owner'}（{formatTime(item.at)}）：
                    {item.feedback || item.note || '无附加说明'}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {!isAwaitingPrd && prdApproval?.status === 'approved' && selectedNodeId === 'meeting' && (
        <div className="st-prd-approved-strip" data-testid="prd-approved-badge">
          <CheckCircle2 size={14} />
          <span>
            已通过人工 PRD 确认（第 {prdApproval.round} 轮 · 确认人：{prdApproval.approvedBy || 'Product Owner'} · {formatTime(prdApproval.approvedAt || undefined)}
            {prdApproval.prdHash ? ` · SHA-256 ${prdApproval.prdHash.slice(0, 12)}` : ''}
            {prdApproval.note ? ` · 备注：${prdApproval.note}` : ''}）
          </span>
        </div>
      )}

      {/* Complexity Assessment & Dual-Track Routing Breakdown Card on Intake */}
      {selectedNodeId === 'intake' && routing && (
        <section
          className={`st-complexity-card ${routing.selectedTier === 'complex' ? 'is-complex' : 'is-simple'}`}
          data-testid="intake-complexity-card"
          aria-label="前置复杂度评估与双轨路由决策"
          style={{ margin: '10px 0 12px' }}
        >
          <div className="st-complexity-head">
            <div className="st-complexity-badges">
              <span className={`st-track-badge ${routing.selectedTier === 'complex' ? 'is-complex' : 'is-simple'}`}>
                {routing.label}
              </span>
              <span className="st-complexity-score">
                评分 {routing.score} / 100（阈值 {routing.threshold}）
              </span>
              <span className="st-ni-badge">
                {routing.mode === 'manual_override'
                  ? `人工覆盖（原评估：${routing.assessedTier === 'complex' ? '复杂' : '简单'}）`
                  : routing.mode === 'auto_confirmed'
                    ? '自动评估 · 已确认'
                    : '自动判别'}
              </span>
              {budgetLimits && (
                <span className="st-ni-badge">
                  实际生效预算：{budgetLimits.maxTotalCalls} 次调用 / {budgetLimits.maxCoderTurnsPerAttempt} Turn / {budgetLimits.maxCodeAttempts} 轮
                </span>
              )}
            </div>
          </div>

          <div className="st-signal-grid">
            {routing.signals.map(sig => (
              <div key={sig.key} className={`st-signal-item${sig.matched ? ' is-hit' : ''}`}>
                <span>{sig.label}</span>
                <strong>{sig.score}/{sig.maxScore}</strong>
                {sig.evidence.length > 0 && <small>{sig.evidence.join('；')}</small>}
              </div>
            ))}
          </div>

          {routing.reasons.length > 0 && (
            <div className="st-complexity-note">
              判定依据：{routing.reasons.join(' ')}
            </div>
          )}

          {routing.downgradedWarning && (
            <div
              className="st-callout"
              role="alert"
              style={{ marginTop: 6, borderColor: '#f59e0b', background: 'rgba(245, 158, 11, 0.12)', color: '#b45309' }}
            >
              ⚠ 风险提示：评估为复杂任务，但本次运行被人工指定为简单轨道（单 Dev · 80 次调用上限）。
            </div>
          )}
        </section>
      )}

      {/* Structured Cross-Critique & Fail-Closed Evidence Guard Highlight Card */}
      {selectedNodeId === 'meeting' && activeNode.meetingAudit && (
        <section className="st-meeting-audit" data-testid="meeting-critique-audit-card" aria-label="三席交叉质疑与证据校验">
          <div className="st-meeting-audit-head">
            <div className="st-ni-title-row">
              <strong>三席交叉质疑 &amp; Fail-Closed 证据校验</strong>
              <span className="st-ni-badge st-st-passed">
                {activeNode.meetingAudit.enableCrossCritique === false ? '交叉质疑已按流程关闭' : `第 2 轮交叉质疑 ${activeNode.meetingAudit.critiques?.length ?? 0} 条`}
              </span>
              {activeNode.meetingAudit.baseline?.baselineId && (
                <span className="st-ni-badge">
                  基线 {activeNode.meetingAudit.baseline.baselineId} · SHA {activeNode.meetingAudit.baseline.sha256.slice(0, 10)}
                </span>
              )}
            </div>
          </div>

          {activeNode.meetingAudit.evidenceAudit && (
            <div className="st-ni-metrics-strip" style={{ marginTop: 8 }}>
              <div className="st-ni-metric-card">
                <span>原文分段 (SRC)</span>
                <strong>{activeNode.meetingAudit.evidenceAudit.totalSegments} 段</strong>
              </div>
              <div className="st-ni-metric-card">
                <span>有效溯源引用</span>
                <strong>{activeNode.meetingAudit.evidenceAudit.validCitations} 条</strong>
              </div>
              <div className="st-ni-metric-card">
                <span>拦截伪造引用</span>
                <strong style={{ color: activeNode.meetingAudit.evidenceAudit.invalidCitationsRemoved > 0 ? '#b45309' : '#15803d' }}>
                  {activeNode.meetingAudit.evidenceAudit.invalidCitationsRemoved} 条
                </strong>
              </div>
            </div>
          )}

          {(activeNode.meetingAudit.critiques?.length ?? 0) > 0 && (
            <div className="st-critique-list">
              {activeNode.meetingAudit.critiques!.map((c, idx) => (
                <div key={idx} className="st-critique-item">
                  <div className="st-critique-head">
                    <code>{c.fromSeat} → {c.targetSeat}</code>
                    <strong>{c.topic}</strong>
                    {c.severity && <span className="st-ni-badge">{c.severity}</span>}
                  </div>
                  <p className="st-critique-body"><strong>质疑：</strong>{c.challenge}</p>
                  {c.resolution && <p className="st-critique-res"><strong>收敛裁决：</strong>{c.resolution}</p>}
                </div>
              ))}
            </div>
          )}

          {(activeNode.meetingAudit.evidenceAudit?.warnings?.length ?? 0) > 0 && (
            <div className="st-critique-warnings">
              <strong>Fail-Closed 审计告警：</strong>
              <ul>
                {activeNode.meetingAudit.evidenceAudit!.warnings!.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {/* Selected Node Summary Header */}
      <div className="st-ni-panel" data-testid="node-inspector-panel">
        <div className="st-ni-panel-head">
          <div>
            <div className="st-ni-title-row">
              <strong>{activeNode.title}</strong>
              <span className={`st-ni-badge st-st-${activeNode.status}`}>{activeNode.status}</span>
              <span className="st-ni-badge">{MODE_LABELS[activeNode.mode] || activeNode.mode}</span>
              <span className="st-ni-role">{activeNode.agentRole}</span>
            </div>
            <p className="st-ni-summary">{activeNode.summary || '等待执行…'}</p>
          </div>
          <div className="st-ni-tabs" role="tablist">
            <button
              type="button"
              className={`st-ni-tab${activeTab === 'logs' ? ' is-active' : ''}`}
              data-testid="inspector-tab-logs"
              onClick={() => setActiveTab('logs')}
            >
              <ScrollText size={13} /> 详细日志 ({activeNode.logs?.length ?? 0})
            </button>
            <button
              type="button"
              className={`st-ni-tab${activeTab === 'artifacts' ? ' is-active' : ''}`}
              data-testid="inspector-tab-artifacts"
              onClick={() => setActiveTab('artifacts')}
            >
              <FileCode2 size={13} /> 节点产出 ({nodeArtifacts.length})
            </button>
            <button
              type="button"
              className={`st-ni-tab${activeTab === 'context' ? ' is-active' : ''}`}
              data-testid="inspector-tab-context"
              onClick={() => setActiveTab('context')}
            >
              <MessageSquareText size={13} /> 上下文与下发提示词 ({activeNode.promptsSent?.length ?? 0})
            </button>
            <button
              type="button"
              className={`st-ni-tab${activeTab === 'evidence' ? ' is-active' : ''}`}
              data-testid="inspector-tab-evidence"
              onClick={() => setActiveTab('evidence')}
            >
              <FlaskConical size={13} /> 测试样例与审查报告
            </button>
          </div>
        </div>

        {/* TAB 1: Detailed Node Logs */}
        {activeTab === 'logs' && (
          <div className="st-ni-body" data-testid="inspector-logs-pane">
            {!(activeNode.logs?.length) ? (
              <p className="st-muted-empty">该节点暂无执行日志。</p>
            ) : (
              <ol className="st-ni-log-list">
                {activeNode.logs.map((entry, idx) => (
                  <li key={`${entry.time}-${idx}`} className={`st-ni-log st-lvl-${entry.level}`}>
                    <div className="st-ni-log-row">
                      <span className="st-tl-time">{formatTime(entry.time)}</span>
                      <span className="st-ni-cat">{entry.category}</span>
                      <span className="st-ni-msg">{entry.message}</span>
                    </div>
                    {entry.detail && (
                      <pre className="st-ni-code-block">{entry.detail}</pre>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {/* TAB 2: Node Artifacts */}
        {activeTab === 'artifacts' && (
          <div className="st-ni-body" data-testid="inspector-artifacts-pane">
            {nodeArtifacts.length === 0 ? (
              <p className="st-muted-empty">该节点尚未生成独立文件产物。</p>
            ) : (
              <div className="st-ni-artifact-layout">
                <div className="st-ni-artifact-list">
                  {nodeArtifacts.map(art => (
                    <div key={art.name} className={`st-ni-art-item${activeArtifact?.name === art.name ? ' is-active' : ''}`}>
                      <button
                        type="button"
                        className="st-ni-art-btn"
                        onClick={() => setPreviewArtifactName(art.name)}
                      >
                        <strong>{art.name}</strong>
                        <span>{art.title || art.kind || '产物'}</span>
                      </button>
                      <a
                        className="st-icon-btn"
                        href={`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(art.name)}?download=1`}
                        download={art.name}
                        title="下载产物"
                      >
                        <Download size={13} />
                      </a>
                    </div>
                  ))}
                </div>
                {activeArtifact && (
                  <div className="st-ni-art-viewer">
                    <div className="st-ni-art-viewer-head">
                      <code>{activeArtifact.name}</code>
                      {activeArtifact.sha256 && <span className="st-mono-muted">SHA-256: {activeArtifact.sha256.slice(0, 12)}</span>}
                    </div>
                    {activeArtifact.kind === 'image' || activeArtifact.name.endsWith('.png') ? (
                      <div className="st-ni-image-wrap">
                        <img
                          src={
                            activeArtifact.content?.startsWith('data:image/')
                              ? activeArtifact.content
                              : `data:image/png;base64,${activeArtifact.content || ''}`
                          }
                          alt={activeArtifact.title || activeArtifact.name}
                          style={{ maxWidth: '100%', borderRadius: 6, border: '1px solid var(--line, #e2e8f0)' }}
                        />
                      </div>
                    ) : activeArtifact.name.endsWith('.md') ? (
                      <div
                        className="st-md-body st-ni-md"
                        dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(activeArtifact.content || '') }}
                      />
                    ) : (
                      <pre className="st-ni-code-block st-ni-code-tall">{activeArtifact.content || '（空文件）'}</pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: Context Engineering & Prompts Sent + Handoff to Next Node */}
        {activeTab === 'context' && (
          <div className="st-ni-body" data-testid="inspector-context-pane">
            <div className="st-ni-context-grid">
              <div className="st-ni-box">
                <h4>1. 上游交接输入（Input Context）</h4>
                {activeNode.inputContext ? (
                  <pre className="st-ni-code-block">{JSON.stringify(activeNode.inputContext, null, 2)}</pre>
                ) : (
                  <p className="st-muted-empty">无上游输入上下文（起始节点或尚未执行）。</p>
                )}
              </div>

              <div className="st-ni-box">
                <h4>2. 交给下一节点的上下文与提示词（Handoff → {activeNode.handoffToNext?.toNode || '—'}）</h4>
                {activeNode.handoffToNext ? (
                  <div className="st-ni-handoff">
                    <p><strong>交接摘要：</strong>{activeNode.handoffToNext.summary}</p>
                    {activeNode.handoffToNext.keyDecisions && activeNode.handoffToNext.keyDecisions.length > 0 && (
                      <ul>
                        {activeNode.handoffToNext.keyDecisions.map((d, i) => <li key={i}>{d}</li>)}
                      </ul>
                    )}
                    {activeNode.handoffToNext.nextPromptPreview && (
                      <details>
                        <summary>下发给「{activeNode.handoffToNext.toNode}」的上下文/提示词正文</summary>
                        <pre className="st-ni-code-block">{activeNode.handoffToNext.nextPromptPreview}</pre>
                      </details>
                    )}
                  </div>
                ) : (
                  <p className="st-muted-empty">节点执行完成后将生成结构化下游交接包。</p>
                )}
              </div>
            </div>

            <div className="st-ni-box" style={{ marginTop: 12 }}>
              <h4>3. 本节点实际发送给模型的提示词记录（Prompts Sent · {activeNode.promptsSent?.length ?? 0} 次）</h4>
              {!(activeNode.promptsSent?.length) ? (
                <p className="st-muted-empty">本节点未直接发起模型调用（属于平台确定性门禁或尚未执行）。</p>
              ) : (
                activeNode.promptsSent.map(p => (
                  <details key={`${p.callIndex}-${p.purpose}`} className="st-ni-prompt-card">
                    <summary>
                      <strong>#{p.callIndex} · {p.purpose}</strong>
                      <span>（角色：{p.role}{p.model ? ` · ${p.model}` : ''}{p.durationMs != null ? ` · ${p.durationMs}ms` : ''}）</span>
                    </summary>
                    <div className="st-ni-prompt-cols">
                      <div>
                        <div className="st-ni-sublabel">System Prompt</div>
                        <pre className="st-ni-code-block">{p.systemPrompt || '（无）'}</pre>
                      </div>
                      <div>
                        <div className="st-ni-sublabel">User Prompt（含上游结构化上下文）</div>
                        <pre className="st-ni-code-block">{p.userPrompt || '（无）'}</pre>
                      </div>
                    </div>
                    {p.responsePreview && (
                      <div style={{ marginTop: 8 }}>
                        <div className="st-ni-sublabel">模型原始输出预览</div>
                        <pre className="st-ni-code-block">{p.responsePreview}</pre>
                      </div>
                    )}
                  </details>
                ))
              )}
            </div>
          </div>
        )}

        {/* TAB 4: Test Cases + Raw Logs + 3-Seat Parallel Review Report */}
        {activeTab === 'evidence' && (
          <div className="st-ni-body" data-testid="inspector-evidence-pane">
            {activeNode.testSuite && (
              <div className="st-ni-box">
                <div className="st-ni-title-row" style={{ marginBottom: 8 }}>
                  <h4>测试样例执行明细（{activeNode.testSuite.passed} 通过 / {activeNode.testSuite.failed} 失败）</h4>
                  {activeNode.testSuite.scriptArtifact && (
                    <button
                      type="button"
                      className="st-btn st-btn-sm st-btn-ghost"
                      onClick={() => {
                        setPreviewArtifactName(activeNode.testSuite!.scriptArtifact!);
                        setActiveTab('artifacts');
                      }}
                    >
                      查看测试脚本源码（{activeNode.testSuite.scriptArtifact}）
                    </button>
                  )}
                </div>
                {(activeNode.testSuite.cases?.length ?? 0) > 0 && (
                  <ul className="st-flow-cases">
                    {activeNode.testSuite.cases!.map((c, idx) => (
                      <li key={idx} className={c.passed ? 'is-pass' : 'is-fail'}>
                        {c.passed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                        <span>{c.name}</span>
                        {c.durationMs != null && <span className="st-mono-muted">{c.durationMs}ms</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {activeNode.testSuite.failures?.[0] && (
                  <div role="status" className="st-ni-box">
                    <h4>首次失败 · {activeNode.testSuite.failures[0].name}</h4>
                    <pre className="st-ni-code-block">{activeNode.testSuite.failures[0].message}</pre>
                    {!!activeNode.testSuite.failures[0].observations?.length && (
                      <details>
                        <summary>查看操作和请求时间线</summary>
                        <pre className="st-ni-code-block">{JSON.stringify(activeNode.testSuite.failures[0].observations, null, 2)}</pre>
                      </details>
                    )}
                  </div>
                )}
                {activeNode.testSuite.rawLog && (
                  <details>
                    <summary>原始测试执行日志</summary>
                    <pre className="st-ni-code-block">{activeNode.testSuite.rawLog}</pre>
                  </details>
                )}
              </div>
            )}

            {activeNode.reviewSeats && (
              <div className="st-ni-box">
                <div className="st-ni-title-row" style={{ marginBottom: 10 }}>
                  <h4>
                    审查机制：{activeNode.reviewSeats.mode === 'multi_agent_parallel' ? '真·三席独立多 Agent 并行审查' : '单 Agent 审查'}
                  </h4>
                  <span className={`st-ni-badge st-st-${activeNode.reviewSeats.verdict === 'pass' ? 'passed' : 'failed'}`}>
                    {activeNode.reviewSeats.verdict} → {activeNode.reviewSeats.routing}
                  </span>
                </div>

                {activeNode.reviewSeats.metrics && (
                  <div className="st-ni-metrics-strip" data-testid="review-metrics-strip">
                    <div className="st-ni-metric-card">
                      <span>规模 WPS</span>
                      <strong>{activeNode.reviewSeats.metrics.sloc} SLOC</strong>
                    </div>
                    <div className="st-ni-metric-card">
                      <span>主要缺陷 Err_major</span>
                      <strong>{activeNode.reviewSeats.metrics.errMajor}</strong>
                    </div>
                    <div className="st-ni-metric-card">
                      <span>轻微项 Err_minor</span>
                      <strong>{activeNode.reviewSeats.metrics.errMinor}</strong>
                    </div>
                    <div className="st-ni-metric-card">
                      <span>缺陷密度 DD</span>
                      <strong>{activeNode.reviewSeats.metrics.defectDensity} / KLOC</strong>
                    </div>
                  </div>
                )}

                <div className="st-ni-seats-grid">
                  {activeNode.reviewSeats.seats.map(seat => (
                    <div key={seat.seatId} className={`st-ni-seat-card st-st-${seat.verdict === 'pass' ? 'passed' : 'failed'}`}>
                      <div className="st-ni-seat-head">
                        <strong>{seat.title}</strong>
                        <span className="st-ni-badge">{seat.verdict} · 阻塞 {seat.blockingCount}</span>
                      </div>
                      <p>{seat.summary || '已完成审计。'}</p>
                      {(seat.checklist?.length ?? 0) > 0 && (
                        <ul className="st-ni-checklist" data-testid={`seat-checklist-${seat.seatId}`}>
                          {seat.checklist!.map((chk, idx) => (
                            <li key={idx} className={`st-chk-${chk.status}`}>
                              <code>[{chk.status.toUpperCase()}]</code> {chk.item}
                            </li>
                          ))}
                        </ul>
                      )}
                      {(seat.issues?.length ?? 0) > 0 && (
                        <ul>
                          {seat.issues!.map((iss, idx) => (
                            <li key={idx}>
                              <code>[{iss.sev || iss.severity}/{iss.category}]</code> {iss.title}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>

                {(activeNode.reviewSeats.bugTracker?.length ?? 0) > 0 && (
                  <div className="st-ni-bug-table-wrap" data-testid="review-bug-lifecycle">
                    <div className="st-ni-sublabel" style={{ marginBottom: 6 }}>跨轮次 Bug 生命周期追踪（Open → Resolved → Closed）</div>
                    <table className="st-manifest-table">
                      <thead>
                        <tr><th>Bug ID</th><th>严重度</th><th>问题</th><th>根因</th><th>状态</th></tr>
                      </thead>
                      <tbody>
                        {activeNode.reviewSeats.bugTracker!.map(bug => (
                          <tr key={bug.key}>
                            <td><code>{bug.bugId}</code></td>
                            <td><code>{bug.sev}</code></td>
                            <td>{bug.title}</td>
                            <td>{bug.rootCause || '—'}</td>
                            <td>
                              <span className={`st-ni-badge st-st-${bug.status === 'closed' ? 'passed' : bug.status === 'resolved' ? 'running' : 'failed'}`}>
                                {bug.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeNode.reviewSeats.reportArtifact && artifactsMap.has(activeNode.reviewSeats.reportArtifact) && (
                  <div style={{ marginTop: 12 }}>
                    <div className="st-ni-title-row" style={{ marginBottom: 6 }}>
                      <strong>正式审查报告：{activeNode.reviewSeats.reportArtifact}</strong>
                      <a
                        className="st-btn st-btn-sm st-btn-ghost"
                        href={`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(activeNode.reviewSeats.reportArtifact)}?download=1`}
                        download={activeNode.reviewSeats.reportArtifact}
                      >
                        <Download size={12} /> 下载报告
                      </a>
                    </div>
                    <div
                      className="st-md-body st-ni-md"
                      dangerouslySetInnerHTML={{
                        __html: renderMarkdownHtml(artifactsMap.get(activeNode.reviewSeats.reportArtifact)!.content),
                      }}
                    />
                  </div>
                )}
              </div>
            )}

            {selectedNodeId === 'release' && (
              <div className="st-ni-box">
                <div className="st-ni-title-row">
                  <h4>交付与干净目录冷启复验</h4>
                  {downloadUrl && (
                    <a className="st-btn st-btn-sm st-btn-emerald" href={downloadUrl}>
                      <Download size={13} /> 下载正式源码 ZIP
                    </a>
                  )}
                  {automatic?.canRetryArchiveVerification && (
                    <button type="button" className="st-btn st-btn-sm st-btn-primary" onClick={onRetryArchive} disabled={busy}>
                      重新复验 ZIP（0 模型调用）
                    </button>
                  )}
                </div>
                <p style={{ marginTop: 6 }}>{activeNode.summary || '等待验收通过后封存。'}</p>
              </div>
            )}

            {!activeNode.testSuite && !activeNode.reviewSeats && selectedNodeId !== 'release' && (
              <p className="st-muted-empty">请点击「编码与单元自测」「自动化接口测试」「端到端集成验收」查看测试样例与日志，或点击「三席并行审查」查看独立 Review 报告。</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

import { useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  FileText,
  Globe,
  Loader2,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react';
import { formatDuration, formatTime, renderMarkdownHtml } from './api';
import type { AutomaticDeliveryStatus, ProjectDetail, RunRecord } from './types';

const ROLE_LABELS: Record<string, string> = {
  spec: '需求规格 Agent',
  engineering: 'PM 架构编排 Agent',
  coding: '编码自检 Agent',
  verification: '独立测试 Agent',
  review: '代码审查 Agent',
};

const STAGE_LABELS: Record<string, string> = {
  intake: '需求录入',
  spec: '设计规格',
  architecture: '架构设计',
  tasks: '任务编排',
  review: '计划核对',
  export: '编码与交付',
};

export function RequirementsSpecView({
  project,
  run,
  busy,
  onSaveSource,
  onStartDelivery,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  busy: boolean;
  onSaveSource: (content: string) => Promise<void>;
  onStartDelivery: () => void;
}) {
  const sourceText = project.source?.content ?? project.source?.text ?? '';
  const sourceName = project.source?.filename || 'requirements.md';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(sourceText);
  const [saving, setSaving] = useState(false);
  const [specTab, setSpecTab] = useState<'doc' | 'clauses'>('doc');

  const specArtifact = run?.artifacts?.find(a => a.name === 'spec.md');
  const clauses = run?.spec?.requirements ?? [];

  const handleSave = async () => {
    if (!draft.trim()) return;
    setSaving(true);
    try {
      await onSaveSource(draft);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="st-split-view">
      <section className="st-pane">
        <header className="st-pane-head">
          <div className="st-pane-title">
            <FileText size={15} />
            <h2>需求原文</h2>
            <span className="st-meta-pill">{sourceName} · {sourceText.length} 字</span>
          </div>
          {!editing ? (
            <button
              type="button"
              className="st-btn st-btn-sm st-btn-ghost"
              disabled={busy}
              onClick={() => { setDraft(sourceText); setEditing(true); }}
            >
              <Edit3 size={13} /> 编辑需求
            </button>
          ) : (
            <div className="st-btn-row">
              <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => setEditing(false)} disabled={saving}>取消</button>
              <button type="button" className="st-btn st-btn-sm st-btn-primary" onClick={() => void handleSave()} disabled={saving || !draft.trim()}>
                {saving ? '保存中…' : '保存新版本'}
              </button>
            </div>
          )}
        </header>
        <div className="st-pane-body">
          {editing ? (
            <textarea
              className="st-source-editor"
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder="输入更新后的项目需求…"
            />
          ) : (
            <pre className="st-source-pre">{sourceText || '（暂无需求正文）'}</pre>
          )}
        </div>
      </section>

      <section className="st-pane">
        <header className="st-pane-head">
          <div className="st-pane-title">
            <ShieldCheck size={15} />
            <h2>设计规格</h2>
            {clauses.length > 0 && <span className="st-meta-pill">{clauses.length} 条需求</span>}
          </div>
          <div className="st-btn-row">
            {clauses.length > 0 && (
              <div className="st-segmented st-segmented-sm">
                <button type="button" aria-selected={specTab === 'doc'} onClick={() => setSpecTab('doc')}>文档</button>
                <button type="button" aria-selected={specTab === 'clauses'} onClick={() => setSpecTab('clauses')}>条款</button>
              </div>
            )}
            {specArtifact && run && (
              <a
                className="st-btn st-btn-sm st-btn-ghost"
                data-artifact="spec.md"
                href={`/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(run.id)}/artifacts/spec.md?download=1`}
                download="spec.md"
              >
                <Download size={13} /> spec.md
              </a>
            )}
          </div>
        </header>
        <div className="st-pane-body">
          {!specArtifact && !clauses.length ? (
            <div className="st-empty-pane">
              <p>当前运行还没有设计规格。</p>
              <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery} disabled={busy}>
                生成规格并启动交付
              </button>
            </div>
          ) : specTab === 'clauses' && clauses.length > 0 ? (
            <div className="st-clause-list">
              {clauses.map(req => (
                <div key={req.id} className="st-clause-card">
                  <div className="st-clause-head">
                    <code>{req.id}</code>
                    <strong>{req.title}</strong>
                  </div>
                  <p>{req.description}</p>
                </div>
              ))}
            </div>
          ) : (
            <article
              className="st-md artifact-content"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(specArtifact?.content || '') }}
            />
          )}
        </div>
      </section>
    </div>
  );
}

export function ExecutionView({
  project,
  run,
  automatic,
  busy,
  onStartDelivery,
  onStopDelivery,
  onRetryArchive,
  onToast,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  onStartDelivery: () => void;
  onStopDelivery: () => void;
  onRetryArchive: () => void;
  onToast: (msg: string) => void;
}) {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const status = ad?.status ?? run?.status ?? 'idle';
  const attempts = ad?.attempts ?? [];
  const lastAttempt = attempts.at(-1);
  const rv = ad?.releaseVerification;
  const usage = ad?.usage;
  const downloadReady = Boolean(ad?.downloadReady || (status === 'completed' && ad?.delivery?.sha256));
  const downloadUrl = downloadReady && run
    ? `/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(run.id)}/automatic-delivery/download`
    : null;
  const canStop = Boolean(ad?.canRequestStop);
  const canRetryZip = Boolean(ad?.canRetryArchiveVerification);

  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isPassed = status === 'completed' || status === 'succeeded';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(status);

  const httpInfo = rv?.http ?? lastAttempt?.http;
  const browserInfo = rv?.browserSuite ?? lastAttempt?.browser;
  const reviewInfo = lastAttempt?.review;

  const copyText = (val: string) => {
    void navigator.clipboard?.writeText(val);
    onToast('已复制到剪贴板');
  };

  if (!run) {
    return (
      <div className="st-empty">
        <PackageCheck size={28} strokeWidth={1.5} />
        <h3>尚未开始交付运行</h3>
        <p>确认一次模型用量后，系统将自动完成设计规格、PM 任务编排、编码自检、独立验收与源码 ZIP 复验。</p>
        <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动自动交付</button>
      </div>
    );
  }

  return (
    <div className="st-scroll-pane">
      <section className={`st-hero-banner st-hero-${isPassed ? 'passed' : isFailed ? 'failed' : isRunning ? 'running' : 'idle'}`}>
        <div className="st-hero-left">
          <div className="st-hero-icon">
            {isPassed && <CheckCircle2 size={22} />}
            {isFailed && <XCircle size={22} />}
            {isRunning && <Loader2 size={22} className="st-spin" />}
            {!isPassed && !isFailed && !isRunning && <Clock size={22} />}
          </div>
          <div>
            <div className="st-hero-kicker">
              <span>{ad?.workflowTemplate === 'fast' ? '轻量快速工作流' : '完整 SE 工作流'}</span>
              {ad?.durationMs ? <span>· 耗时 {formatDuration(ad.durationMs)}</span> : null}
              {usage?.calls ? <span>· 模型调用 {usage.calls} 次</span> : null}
            </div>
            <h3>
              {isPassed ? '全部独立验收与冷启复验已通过'
                : isRunning ? (ad?.message || '正在推进自动交付…')
                  : isFailed ? (ad?.phase === 'verifying_archive' ? '干净目录 ZIP 复验未通过' : '自动交付未通过')
                    : '等待执行'}
            </h3>
            {(ad?.error || (!isRunning && ad?.message)) && (
              <p className="st-hero-desc">{ad?.error || ad?.message}</p>
            )}
          </div>
        </div>
        <div className="st-hero-actions">
          {canStop && (
            <button type="button" className="st-btn st-btn-danger-ghost" onClick={onStopDelivery} disabled={busy}>
              <Square size={13} /> 停止运行
            </button>
          )}
          {canRetryZip && (
            <button type="button" className="st-btn st-btn-primary" onClick={onRetryArchive} disabled={busy}>
              <RefreshCw size={14} /> 重新复验 ZIP（不调模型）
            </button>
          )}
          {downloadUrl && (
            <a className="st-btn st-btn-primary" href={downloadUrl}>
              <Download size={14} /> 下载正式源码 ZIP
            </a>
          )}
        </div>
      </section>

      <div className="st-metrics-grid">
        <div className="st-metric-card">
          <div className="st-metric-label"><Terminal size={14} /> HTTP 接口 & 持久化</div>
          <div className="st-metric-value">
            {httpInfo ? `${httpInfo.passed} / ${httpInfo.passed + (httpInfo.failed || 0)}` : '—'}
          </div>
          <div className={`st-metric-sub ${httpInfo ? (httpInfo.failed ? 'text-fail' : 'text-pass') : ''}`}>
            {httpInfo ? (httpInfo.failed ? `${httpInfo.failed} 项失败` : '全部通过（含重启持久化）') : '等待独立测试'}
          </div>
        </div>

        <div className="st-metric-card">
          <div className="st-metric-label"><Globe size={14} /> Edge 双视口验证</div>
          <div className="st-metric-value">
            {browserInfo ? `${browserInfo.passed} / ${browserInfo.passed + (browserInfo.failed || 0)}` : '—'}
          </div>
          <div className={`st-metric-sub ${browserInfo ? (browserInfo.failed ? 'text-fail' : 'text-pass') : ''}`}>
            {browserInfo ? (browserInfo.failed ? `${browserInfo.failed} 项失败` : '桌面 1280px & 窄屏 390px 通过') : '等待浏览器测试'}
          </div>
        </div>

        <div className="st-metric-card">
          <div className="st-metric-label"><ShieldCheck size={14} /> 独立代码审查</div>
          <div className="st-metric-value">
            {reviewInfo ? (reviewInfo.verdict === 'pass' ? '通过' : `${reviewInfo.openBlockingIssues} 阻塞`) : '—'}
          </div>
          <div className={`st-metric-sub ${reviewInfo ? (reviewInfo.verdict === 'pass' ? 'text-pass' : 'text-fail') : ''}`}>
            {reviewInfo ? `开放阻塞 ${reviewInfo.openBlockingIssues} · 建议 ${reviewInfo.advisoryCount}` : '等待代码审查'}
          </div>
        </div>

        <div className="st-metric-card">
          <div className="st-metric-label"><PackageCheck size={14} /> 空目录 ZIP 复验</div>
          <div className="st-metric-value">
            {rv ? (rv.status === 'checks_passed' ? '通过' : '未通过') : '—'}
          </div>
          <div className={`st-metric-sub ${rv ? (rv.status === 'checks_passed' ? 'text-pass' : 'text-fail') : ''}`}>
            {rv?.coldStart?.httpStatus ? `npm start HTTP ${rv.coldStart.httpStatus} · 端口已闭` : (rv ? '点击右上角可零费用重试' : '待封存复验')}
          </div>
        </div>
      </div>

      <div className="st-two-col">
        <section className="st-card">
          <header className="st-card-head">
            <h3>模型用量与版本追溯</h3>
          </header>
          <div className="st-kv-list">
            {[
              ['需求快照', run.sourceRevision],
              ['设计规格', run.specRevision ?? ad?.specRevision],
              ['任务编排', run.planRevision ?? ad?.planRevision],
              ['候选提交', ad?.delivery?.candidateCommit ?? lastAttempt?.candidateCommit],
              ['交付 ZIP SHA-256', ad?.delivery?.sha256],
            ].filter(([, v]) => Boolean(v)).map(([label, value]) => (
              <div key={String(label)} className="st-kv-row">
                <span>{label}</span>
                <button type="button" className="st-hash-btn" onClick={() => copyText(String(value))} title={String(value)}>
                  <code>{String(value).slice(0, 12)}</code>
                  <Copy size={12} />
                </button>
              </div>
            ))}
          </div>

          {usage?.byRole && Object.keys(usage.byRole).length > 0 && (
            <div className="st-role-table">
              <h4>按角色调用统计（总计 {usage.calls} 次，未知用量 {usage.unknownUsageCalls ?? 0} 次）</h4>
              {Object.entries(usage.byRole).map(([role, info]) => (
                <div key={role} className="st-kv-row">
                  <span>{ROLE_LABELS[role] || role}</span>
                  <span className="st-mono-muted">
                    {info.calls} 次{info.durationMs ? ` · ${formatDuration(info.durationMs)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="st-card">
          <header className="st-card-head">
            <h3>交付产物与审查结论</h3>
          </header>
          {reviewInfo?.summary && (
            <p className="st-review-summary">{reviewInfo.summary}</p>
          )}
          {(run.artifacts ?? []).length > 0 && (
            <div className="st-artifact-chips">
              {(run.artifacts ?? []).map(art => (
                <a
                  key={art.name}
                  className="st-artifact-link"
                  href={`/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(art.name)}?download=1`}
                  download={art.name}
                >
                  <FileText size={13} />
                  <span>{art.name}</span>
                  <Download size={12} />
                </a>
              ))}
            </div>
          )}
          {attempts.length > 0 && (
            <div className="st-attempt-list">
              <h4>迭代轮次记录</h4>
              {attempts.map((att, idx) => (
                <div key={att.attemptId} className="st-attempt-row">
                  <div className="st-attempt-head">
                    <strong>第 {idx + 1} 轮</strong>
                    {att.candidateCommit && <code>{att.candidateCommit.slice(0, 8)}</code>}
                    <span className={`dag-pill dag-pill-${att.routing === 'accepted' ? 'passed' : 'failed'}`}>
                      {att.routing === 'accepted' ? '验收通过' : (att.routing || att.status)}
                    </span>
                  </div>
                  <div className="st-attempt-meta">
                    编码 {att.turns ?? 0} 步 · HTTP {att.http?.passed ?? 0}/{(att.http?.passed ?? 0) + (att.http?.failed ?? 0)} · Edge {att.browser?.passed ?? 0}/{(att.browser?.passed ?? 0) + (att.browser?.failed ?? 0)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export function TraceView({
  run,
  automatic,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
}) {
  const [onlyIssues, setOnlyIssues] = useState(false);
  const events = run?.events ?? [];
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const attempts = ad?.attempts ?? [];

  const filteredEvents = useMemo(() => (
    onlyIssues ? events.filter(e => e.level === 'error' || e.level === 'warn') : events
  ), [events, onlyIssues]);

  if (!run) {
    return (
      <div className="st-empty">
        <Activity size={28} strokeWidth={1.5} />
        <h3>暂无运行观测记录</h3>
        <p>每次运行的阶段耗时、模型调用、测试结果与返工轨迹都会沉淀在这里，支持事后复盘。</p>
      </div>
    );
  }

  return (
    <div id="studio-trace-host" className="st-scroll-pane">
      <div className="st-metrics-grid">
        <div className="st-metric-card">
          <div className="st-metric-label">总耗时</div>
          <div className="st-metric-value">{formatDuration(ad?.durationMs)}</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">模型调用</div>
          <div className="st-metric-value">{ad?.usage?.calls ?? 0} 次</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">编码迭代轮次</div>
          <div className="st-metric-value">{attempts.length} 轮</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">产出产物</div>
          <div className="st-metric-value">{run.artifacts?.length ?? 0} 份</div>
        </div>
      </div>

      <section className="st-card">
        <header className="st-card-head">
          <h3>全流程观测时间线（{filteredEvents.length} 条）</h3>
          <label className="st-inline-check">
            <input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} />
            <span>仅看异常与警告</span>
          </label>
        </header>

        {filteredEvents.length === 0 ? (
          <p className="st-muted-empty">暂无匹配的观测事件。</p>
        ) : (
          <ol className="st-timeline">
            {filteredEvents.map((ev, idx) => (
              <li key={`${ev.sequence ?? idx}-${ev.time}`} className={`st-timeline-item st-lvl-${ev.level || 'info'}`}>
                <span className="st-tl-dot" aria-hidden="true">
                  {ev.level === 'error' ? <AlertCircle size={12} /> : null}
                </span>
                <span className="st-tl-time">{formatTime(ev.time)}</span>
                {ev.stageId && <span className="st-tl-stage">{STAGE_LABELS[ev.stageId] || ev.stageId}</span>}
                <span className="st-tl-msg">{ev.message}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

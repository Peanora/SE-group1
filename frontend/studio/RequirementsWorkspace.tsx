import { useMemo, useState } from 'react';
import { Download, Edit3, FileDiff, FileText, Plus, ShieldCheck, X } from 'lucide-react';
import { renderMarkdownHtml } from './api';
import { useArtifactContent } from './useArtifactContent';
import { useNodeTrace } from './useNodeTrace';
import { EvidenceStatusBadge } from './EvidenceComparison';
import { RequirementImpactRadar } from './RequirementImpactRadar';
import {
  formatEvidenceSummaryParts,
  mapSegmentsToPrdItems,
  resolveItemEvidence,
  summarizeEvidenceAudit,
} from './meeting-evidence';
import type { ProjectDetail, RunRecord } from './types';

function computeLineDiff(beforeText: string, afterText: string): { kind: 'same' | 'add' | 'del'; text: string }[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  const m = a.length;
  const n = b.length;
  if (m * n > 120_000) {
    return [...a.map(text => ({ kind: 'del' as const, text })), ...b.map(text => ({ kind: 'add' as const, text }))];
  }
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: { kind: 'same' | 'add' | 'del'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { rows.push({ kind: 'same', text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { rows.push({ kind: 'del', text: a[i] }); i += 1; }
    else { rows.push({ kind: 'add', text: b[j] }); j += 1; }
  }
  while (i < m) { rows.push({ kind: 'del', text: a[i] }); i += 1; }
  while (j < n) { rows.push({ kind: 'add', text: b[j] }); j += 1; }
  return rows;
}

function parseSourceBlocks(text: string): { heading: string; lines: string[] }[] {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } = { heading: '', lines: [] };
  const flush = () => { if (current.heading || current.lines.length) blocks.push(current); };
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line) continue;
    const mdHeading = /^#{1,4}\s+(.+)$/.exec(line);
    const shortSection = !mdHeading && line.length <= 16 && !/[。！？，,.；;:：]$/.test(line)
      && /^(功能需求|界面要求|工程要求|非功能要求|验收标准|补充需求|核心功能|数据要求|业务规则)/.test(line);
    if (mdHeading || shortSection) {
      flush();
      current = { heading: mdHeading ? mdHeading[1].trim() : line, lines: [] };
    } else {
      current.lines.push(line.replace(/^[-*]\s+/, ''));
    }
  }
  flush();
  return blocks;
}

function SourceDiffModal({
  open,
  versionNum,
  sourceText,
  draft,
  run,
  saving,
  onDraftChange,
  onClose,
  onSave,
}: {
  open: boolean;
  versionNum: number;
  sourceText: string;
  draft: string;
  run: RunRecord | null;
  saving: boolean;
  onDraftChange: (val: string) => void;
  onClose: () => void;
  onSave: () => Promise<void>;
}) {
  const [onlyChanges, setOnlyChanges] = useState(true);
  const diffRows = useMemo(() => (open ? computeLineDiff(sourceText, draft) : []), [open, sourceText, draft]);
  const addedCount = diffRows.filter(r => r.kind === 'add').length;
  const removedCount = diffRows.filter(r => r.kind === 'del').length;
  const visibleDiffRows = useMemo(() => {
    if (!onlyChanges) return diffRows;
    const keep = new Set<number>();
    diffRows.forEach((row, idx) => {
      if (row.kind !== 'same') {
        for (let k = Math.max(0, idx - 2); k <= Math.min(diffRows.length - 1, idx + 2); k += 1) keep.add(k);
      }
    });
    return diffRows.filter((_r, idx) => keep.has(idx));
  }, [diffRows, onlyChanges]);

  if (!open) return null;
  return (
    <div className="st-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div className="st-modal st-modal-xl" role="dialog" aria-modal="true" aria-labelledby="diff-modal-title">
        <div className="st-modal-head">
          <div className="st-modal-title">
            <FileDiff size={17} />
            <h2 id="diff-modal-title">修订需求并核对改动（v{versionNum} → v{versionNum + 1}）</h2>
          </div>
          <button type="button" className="st-icon-btn" onClick={onClose} disabled={saving} aria-label="关闭"><X size={16} /></button>
        </div>
        <div className="st-diff-modal-grid">
          <div className="st-diff-col">
            <div className="st-diff-col-head">编辑需求正文</div>
            <textarea className="st-diff-editor" value={draft} onChange={e => onDraftChange(e.target.value)} />
          </div>
          <div className="st-diff-col">
            <div className="st-diff-col-head">
              <span>实时变更对比</span>
              <div className="st-btn-row">
                <label className="st-inline-check">
                  <input type="checkbox" checked={onlyChanges} onChange={e => setOnlyChanges(e.target.checked)} />
                  <span>仅看改动</span>
                </label>
                <span className="st-diff-counts">
                  <em className="is-add">+{addedCount}</em>
                  <em className="is-del">-{removedCount}</em>
                </span>
              </div>
            </div>
            <div className="st-diff-viewer">
              {addedCount === 0 && removedCount === 0 ? (
                <div className="st-diff-empty">尚未修改任何内容</div>
              ) : (
                visibleDiffRows.map((row, idx) => (
                  <div key={idx} className={`st-diff-line is-${row.kind}`}>
                    <span className="st-diff-sign">{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</span>
                    <span>{row.text || ' '}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
        <RequirementImpactRadar beforeText={sourceText} afterText={draft} run={run} />
        <div className="st-modal-foot st-diff-foot">
          <span className="st-diff-hint">发布后将生成需求 v{versionNum + 1}；旧运行记录保持只读。</span>
          <div className="st-btn-row">
            <button type="button" className="st-btn st-btn-ghost" onClick={onClose} disabled={saving}>取消</button>
            <button
              type="button"
              className="st-btn st-btn-primary"
              disabled={saving || (addedCount === 0 && removedCount === 0) || !draft.trim()}
              onClick={() => void onSave()}
            >
              {saving ? '发布中…' : `确认并发布 v${versionNum + 1}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SpecPane({
  project,
  run,
  busy,
  onMeeting,
  onBaseline,
  onStartDelivery,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  busy: boolean;
  onMeeting: () => void;
  onBaseline: () => void;
  onStartDelivery: () => void;
}) {
  const [specTab, setSpecTab] = useState<'doc' | 'clauses'>('doc');
  const specArtifact = run?.artifacts?.find(a => a.name === 'spec.md');
  const specBody = useArtifactContent(project.id, run?.id, specArtifact, specTab === 'doc' && Boolean(specArtifact));
  const clauses = run?.spec?.requirements ?? [];
  const meetingTrace = useNodeTrace(
    project.id,
    run?.id,
    'meeting',
    run?.nodeTraces?.meeting ?? null,
    `${run?.updatedAt ?? ''}:${run?.nodeTraces?.meeting?.attempt ?? 0}`,
    Boolean(run?.nodeTraces?.meeting?.traceCompacted),
  );
  const meetingAudit = meetingTrace.trace?.meetingAudit ?? null;
  const prdById = useMemo(
    () => new Map((meetingAudit?.prd?.inScope ?? []).map(item => [item.id, item])),
    [meetingAudit],
  );

  return (
    <section className="st-pane">
      <header className="st-pane-head">
        <div className="st-pane-title">
          <ShieldCheck size={15} />
          <h2>设计规格</h2>
          {run && <button type="button" className="tf-link" onClick={onBaseline}>查看需求规格</button>}
          {run?.nodeTraces?.meeting?.meetingAudit && <button type="button" className="tf-link" onClick={onMeeting}>追溯需求会议</button>}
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
            {run && run.automaticDelivery?.status === 'awaiting_prd_approval'
              ? <button type="button" className="st-btn st-btn-primary" onClick={onMeeting}>先确认需求范围</button>
              : <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery} disabled={busy}>启动工作流</button>}
          </div>
        ) : specTab === 'clauses' && clauses.length > 0 ? (
          <div className="st-clause-list">
            {clauses.map(req => {
              const prdItem = req.prdId ? prdById.get(req.prdId) : undefined;
              const evidence = prdItem ? resolveItemEvidence(prdItem, meetingAudit) : null;
              return (
                <div key={req.id} className="st-clause-card">
                  <div className="st-clause-head">
                    <code>{req.id}</code>
                    <strong>{req.title}</strong>
                    {evidence && <EvidenceStatusBadge evidence={evidence} compact />}
                  </div>
                  <p>{req.description}</p>
                  {req.sourceQuote && <p className="tf-ev-legacy-note">引用原文摘录：{req.sourceQuote}</p>}
                </div>
              );
            })}
          </div>
        ) : specBody.loading ? (
          <p className="st-mono-muted">正在加载设计规格正文…</p>
        ) : specBody.error ? (
          <p className="st-error-inline" role="alert">{specBody.error}</p>
        ) : (
          <article className="st-md artifact-content" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(specBody.content || '') }} />
        )}
      </div>
    </section>
  );
}

export function RequirementsSpecView({
  showSpec,
  onMeeting,
  onBaseline,
  project,
  run,
  busy,
  onSaveSource,
  onStartDelivery,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  busy: boolean;
  showSpec: boolean;
  onMeeting: () => void;
  onBaseline: () => void;
  onSaveSource: (content: string) => Promise<void>;
  onStartDelivery: () => void;
}) {
  const sourceText = project.source?.content ?? project.source?.text ?? '';
  const sourceName = project.source?.filename || 'requirements.md';
  const versionNum = (project.sourceVersion?.generation ?? project.sourceGeneration ?? 0) + 1;
  const [addOpen, setAddOpen] = useState(false);
  const [addTitle, setAddTitle] = useState('');
  const [addDetail, setAddDetail] = useState('');
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [draft, setDraft] = useState(sourceText);
  const [saving, setSaving] = useState(false);
  const [readMode, setReadMode] = useState<'doc' | 'segments'>('doc');
  const sourceBlocks = useMemo(() => parseSourceBlocks(sourceText), [sourceText]);
  const meetingTrace = useNodeTrace(
    project.id,
    run?.id,
    'meeting',
    run?.nodeTraces?.meeting ?? null,
    `${run?.updatedAt ?? ''}:${run?.nodeTraces?.meeting?.attempt ?? 0}`,
    Boolean(run?.nodeTraces?.meeting?.traceCompacted),
  );
  const meetingAudit = meetingTrace.trace?.meetingAudit ?? null;
  const evidenceSummary = useMemo(
    () => (meetingAudit?.prd?.inScope?.length ? summarizeEvidenceAudit(meetingAudit.prd.inScope, meetingAudit) : null),
    [meetingAudit],
  );
  const segmentUsages = useMemo(() => mapSegmentsToPrdItems(meetingAudit), [meetingAudit]);
  const activeReadMode = readMode === 'segments' && segmentUsages.length > 0 ? 'segments' : 'doc';
  const waitingApproval = (run?.automaticDelivery?.status ?? run?.status) === 'awaiting_prd_approval';

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addTitle.trim() && !addDetail.trim()) return;
    setSaving(true);
    try {
      const snippet = ['', `## 补充需求：${addTitle.trim() || '新增功能'}`, addDetail.trim() || addTitle.trim()].join('\n');
      await onSaveSource(`${sourceText.trimEnd()}\n${snippet}\n`);
      setAddTitle('');
      setAddDetail('');
      setAddOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDiff = async () => {
    if (!draft.trim() || draft === sourceText) return;
    setSaving(true);
    try {
      await onSaveSource(draft);
      setDiffModalOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const sourceHint = run?.sourceRevision && run.sourceRevision !== (project.sourceVersion?.revision ?? project.currentSourceRevision)
    ? '需求已有新版本，当前运行仍对应以前的原文。'
    : run?.workflowTemplate === 'fast'
      ? '本轮选择了快速流程，未开启需求讨论。'
      : '标准流程先由产品、架构和测试三方讨论，确认范围后生成设计规格。';

  return (
    <div className="st-split-view tf-reading">
      {!showSpec && (
        <section className="st-pane">
          <header className="st-pane-head">
            <div className="st-pane-title">
              <FileText size={15} />
              <h2>需求内容</h2>
              <span className="st-version-pill">v{versionNum}</span>
              <span className="st-meta-pill">{sourceName} · {sourceText.length} 字</span>
            </div>
            <div className="st-btn-row">
              <button
                type="button"
                className={`st-btn st-btn-sm ${addOpen ? 'st-btn-active' : 'st-btn-ghost'}`}
                disabled={busy}
                onClick={() => setAddOpen(v => !v)}
              >
                <Plus size={13} /> 补充需求
              </button>
              <button
                type="button"
                className="st-btn st-btn-sm st-btn-ghost"
                disabled={busy}
                onClick={() => { setDraft(sourceText); setDiffModalOpen(true); }}
              >
                <Edit3 size={13} /> 修订全文
              </button>
            </div>
          </header>
          <div className="st-pane-body">
            {addOpen && (
              <form className="st-quick-add" onSubmit={handleQuickAdd}>
                <div className="st-quick-add-head">
                  <strong>补充一条新需求</strong>
                  <button type="button" className="st-icon-btn" onClick={() => setAddOpen(false)} aria-label="关闭"><X size={14} /></button>
                </div>
                <input type="text" value={addTitle} onChange={e => setAddTitle(e.target.value)} placeholder="需求标题（例如：支持按标签筛选任务）" maxLength={80} />
                <textarea rows={3} value={addDetail} onChange={e => setAddDetail(e.target.value)} placeholder="描述具体交互与验收要求（系统会自动追加并发布为新版本 v…）" />
                <div className="st-quick-add-foot">
                  <span>保存后生成 v{versionNum + 1}，旧运行记录只读保留</span>
                  <button type="submit" className="st-btn st-btn-sm st-btn-primary" disabled={saving || (!addTitle.trim() && !addDetail.trim())}>
                    {saving ? '发布中…' : `发布 v${versionNum + 1}`}
                  </button>
                </div>
              </form>
            )}
            <div className="tf-source-info">
              <div>
                <strong>{meetingAudit ? (meetingAudit.mode === 'source' ? '本轮原文基线' : '本轮需求讨论') : '从原始需求到设计规格'}</strong>
                <p>{sourceHint}</p>
                {evidenceSummary && evidenceSummary.issueTotal > 0 && (
                  <p data-testid="workspace-evidence-summary">
                    证据核验：{formatEvidenceSummaryParts(evidenceSummary).join(' · ')}（算法核验，需在会议页对照原文裁决）
                  </p>
                )}
              </div>
              {run && (
                <button type="button" className="st-btn st-btn-ghost" onClick={onMeeting}>
                  {waitingApproval && evidenceSummary && evidenceSummary.issueTotal > 0 ? '查看会议并裁决' : '查看会议'}
                </button>
              )}
            </div>
            {segmentUsages.length > 0 && (
              <div className="tf-seg-bar">
                <div className="st-segmented st-segmented-sm tf-seg-toggle" role="tablist" aria-label="原文查看方式">
                  <button type="button" role="tab" aria-selected={activeReadMode === 'doc'} onClick={() => setReadMode('doc')}>
                    原文段落
                  </button>
                  <button type="button" role="tab" aria-selected={activeReadMode === 'segments'} onClick={() => setReadMode('segments')}>
                    按证据段核对（{segmentUsages.length}）
                  </button>
                </div>
                {activeReadMode === 'segments' && (
                  <small>每段对应会议核验中的 SRC 编号，冲突条目已标出</small>
                )}
              </div>
            )}
            {activeReadMode === 'segments' ? (
              <div className="tf-seg-list" data-testid="workspace-source-segments">
                {segmentUsages.map(seg => (
                  <article key={seg.id} className={`tf-seg-item${seg.hasConflict ? ' is-conflict' : ''}`}>
                    <div className="tf-seg-head">
                      <code>{seg.id}</code>
                      {seg.items.map(({ item, evidence }) => (
                        <span key={item.id} className="tf-spec-meta">
                          <small>{item.id}</small>
                          <EvidenceStatusBadge evidence={evidence} compact />
                        </span>
                      ))}
                    </div>
                    <p className="tf-seg-text">{seg.text}</p>
                    {seg.items.length === 0 && <div className="tf-seg-refs">本轮 PRD 未直接引用该段</div>}
                  </article>
                ))}
              </div>
            ) : sourceBlocks.length > 0 ? (
              <div className="st-req-sections">
                {sourceBlocks.map((block, idx) => (
                  <div key={idx} className="st-req-block">
                    {block.heading && <h3 className="st-req-block-title">{block.heading}</h3>}
                    <ul className="st-req-block-list">{block.lines.map((line, lIdx) => <li key={lIdx}>{line}</li>)}</ul>
                  </div>
                ))}
              </div>
            ) : (
              <div className="st-empty-pane"><p>暂无需求正文。</p></div>
            )}
          </div>
        </section>
      )}
      {showSpec && (
        <SpecPane project={project} run={run} busy={busy} onMeeting={onMeeting} onBaseline={onBaseline} onStartDelivery={onStartDelivery} />
      )}
      <SourceDiffModal
        open={diffModalOpen}
        versionNum={versionNum}
        sourceText={sourceText}
        draft={draft}
        run={run}
        saving={saving}
        onDraftChange={setDraft}
        onClose={() => setDiffModalOpen(false)}
        onSave={handleSaveDiff}
      />
    </div>
  );
}

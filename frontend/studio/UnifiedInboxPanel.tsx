import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  GitMerge,
  Inbox,
  MessageSquareWarning,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { formatTime, studioApi } from './api';
import type { WorkbenchInboxItem, WorkbenchInboxResponse } from './types';
import './styles/collab-panels.css';

type InboxFilter = 'all' | 'approval' | 'failed' | 'ticket' | 'merge';

const KIND_META: Record<string, { label: string; tone: string }> = {
  approval: { label: '审批确认', tone: 'is-warn' },
  failed: { label: '异常返工', tone: 'is-fail' },
  paused: { label: '断点恢复', tone: 'is-warn' },
  ticket: { label: '主管裁决', tone: 'is-urgent' },
  merge: { label: '合并队列', tone: 'is-indigo' },
};

export function UnifiedInboxPanel({
  localItems = [],
  onNavigate,
  onClose,
  compact = false,
}: {
  localItems?: WorkbenchInboxItem[];
  onNavigate?: (item: WorkbenchInboxItem) => void;
  onClose?: () => void;
  compact?: boolean;
}) {
  const [data, setData] = useState<WorkbenchInboxResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [rulingOpenId, setRulingOpenId] = useState<string | null>(null);
  const [rulingText, setRulingText] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await studioApi.getWorkbenchInbox();
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载收件箱失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const allItems = useMemo(() => {
    const merged = [...localItems, ...(data?.items ?? [])];
    return merged.filter(item => !dismissedIds.includes(item.id));
  }, [localItems, data?.items, dismissedIds]);

  const counts = useMemo(() => ({
    all: allItems.length,
    approval: allItems.filter(i => i.kind === 'approval').length,
    failed: allItems.filter(i => i.kind === 'failed' || i.kind === 'paused').length,
    ticket: allItems.filter(i => i.kind === 'ticket').length,
    merge: allItems.filter(i => i.kind === 'merge').length,
  }), [allItems]);

  const visible = useMemo(() => {
    if (filter === 'all') return allItems;
    if (filter === 'failed') return allItems.filter(i => i.kind === 'failed' || i.kind === 'paused');
    return allItems.filter(i => i.kind === filter);
  }, [allItems, filter]);

  const handleQuickRule = async (item: WorkbenchInboxItem) => {
    const text = rulingText.trim();
    if (!item.ticketId || !text) return;
    setBusyId(item.id);
    setError('');
    try {
      await studioApi.adjudicateCollaborationTicket(item.projectId, item.ticketId, { ruling: text });
      setRulingOpenId(null);
      setRulingText('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交主管裁决失败');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className={`cb-inbox${compact ? ' is-compact' : ''}`} data-testid="unified-inbox-panel">
      <header className="cb-inbox-head">
        <div className="cb-matrix-title">
          <Inbox size={16} />
          <h3>统一收件箱</h3>
          <span className={`cb-pill${counts.all > 0 ? ' is-warn' : ''}`}>{counts.all} 项待处理</span>
        </div>
        <div className="cb-inbox-head-actions">
          <button type="button" className="cb-icon-btn" title="刷新收件箱" onClick={() => void load()}>
            <RefreshCw size={13} />
          </button>
          {onClose && (
            <button type="button" className="cb-icon-btn" title="关闭收件箱" onClick={onClose}>
              <X size={14} />
            </button>
          )}
        </div>
      </header>

      <div className="cb-filter-bar" role="tablist" aria-label="收件箱分类">
        {(
          [
            ['all', `全部 ${counts.all}`],
            ['approval', `审批 ${counts.approval}`],
            ['ticket', `裁决 ${counts.ticket}`],
            ['failed', `异常 ${counts.failed}`],
            ['merge', `合并 ${counts.merge}`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={filter === key}
            className={`cb-filter-chip${filter === key ? ' is-active' : ''}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {error && <div className="cb-alert is-fail"><AlertCircle size={13} /> {error}</div>}

      <div className="cb-inbox-list">
        {loading && !data ? (
          <div className="cb-empty"><Bell size={22} /><strong>正在扫描各项目待办事项…</strong></div>
        ) : visible.length === 0 ? (
          <div className="cb-empty">
            <CheckCircle2 size={24} />
            <strong>全部清爽，当前没有待你拍板的阻塞项</strong>
            <p>PRD 审批、人工门禁、工具授权、常驻班底裁决工单、验收失败与合并队列都会自动汇集到这里。</p>
          </div>
        ) : (
          visible.map(item => {
            const meta = KIND_META[item.kind] || { label: item.kind, tone: '' };
            const isRuling = rulingOpenId === item.id;
            return (
              <article key={item.id} className={`cb-inbox-card is-priority-${item.priority}`}>
                <div className="cb-inbox-card-top">
                  <span className={`cb-state-pill ${meta.tone}`}>
                    {item.kind === 'merge' ? <GitMerge size={11} /> : item.kind === 'ticket' ? <MessageSquareWarning size={11} /> : <ShieldAlert size={11} />}
                    {meta.label}
                  </span>
                  <strong className="cb-inbox-proj">{item.projectName}</strong>
                  <span className="cb-mono">{formatTime(item.updatedAt, true)}</span>
                </div>

                <div className="cb-inbox-title">{item.title}</div>
                <p className="cb-inbox-summary">{item.summary}</p>

                {isRuling && item.ticketId && (
                  <div className="cb-inline-ruling">
                    <textarea
                      rows={2}
                      value={rulingText}
                      onChange={e => setRulingText(e.target.value)}
                      placeholder="输入主管裁决结论与契约口径，提交后自动写入记忆并唤醒受影响成员…"
                    />
                    <div className="cb-inline-ruling-bar">
                      <button type="button" className="cb-btn" onClick={() => { setRulingOpenId(null); setRulingText(''); }}>取消</button>
                      <button
                        type="button"
                        className="cb-btn is-primary"
                        disabled={busyId === item.id || !rulingText.trim()}
                        onClick={() => void handleQuickRule(item)}
                      >
                        <ShieldCheck size={12} /> 提交裁决
                      </button>
                    </div>
                  </div>
                )}

                <footer className="cb-inbox-foot">
                  <div className="cb-card-actions">
                    {onNavigate && (
                      <button type="button" className="cb-btn is-primary" onClick={() => onNavigate(item)}>
                        {item.actionLabel} <ArrowUpRight size={12} />
                      </button>
                    )}
                    {item.ticketId && !isRuling && (
                      <button type="button" className="cb-btn" onClick={() => { setRulingOpenId(item.id); setRulingText(''); }}>
                        <ShieldCheck size={12} /> 直接裁决
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="cb-link-btn"
                    title="暂时从本次列表隐藏（不修改服务端状态）"
                    onClick={() => setDismissedIds(prev => [...prev, item.id])}
                  >
                    暂缓
                  </button>
                </footer>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}

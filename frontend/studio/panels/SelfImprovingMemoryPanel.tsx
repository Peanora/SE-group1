import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArchiveX, Layers, RefreshCw, Sparkles } from 'lucide-react';
import { formatTime, studioApi } from '../api';
import type { RoleSessionRecord } from '../types';
import './self-improving-memory.css';

interface MemoryEntryView {
  id: string;
  projectId: string;
  role: string;
  category: string;
  modulePath: string;
  title: string;
  content: string;
  sourceRunId?: string | null;
  createdAt: string;
  scope: 'project' | 'platform';
}

const CATEGORY_LABELS: Record<string, string> = {
  ruling: 'PIP 约束',
  pitfall: '高频缺陷',
  root_cause: '失败根因',
  adr: '架构决策',
  contract: '接口契约',
  convention: '工程约定',
};

type ScopeFilter = 'all' | 'project' | 'platform';

export function SelfImprovingMemoryPanel({
  projectId,
  runId,
}: {
  projectId: string;
  runId?: string;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [projectEntries, setProjectEntries] = useState<MemoryEntryView[]>([]);
  const [platformEntries, setPlatformEntries] = useState<MemoryEntryView[]>([]);
  const [sessions, setSessions] = useState<RoleSessionRecord[]>([]);
  const [retiringId, setRetiringId] = useState('');
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [query, setQuery] = useState('');

  const loadMemory = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError('');
    try {
      const data = await studioApi.getProjectMemory(projectId);
      setProjectEntries((data.entries ?? []).map(item => ({ ...item, scope: 'project' })));
      setPlatformEntries((data.platformEntries ?? []).map(item => ({ ...item, scope: 'platform' })));
      setSessions(data.sessions ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载经验库失败。');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  const handleRetire = useCallback(async (entry: MemoryEntryView) => {
    if (!projectId || retiringId) return;
    setRetiringId(entry.id);
    setError('');
    try {
      await studioApi.retireProjectMemory(projectId, entry.id);
      if (entry.scope === 'platform') {
        setPlatformEntries(prev => prev.filter(item => item.id !== entry.id));
      } else {
        setProjectEntries(prev => prev.filter(item => item.id !== entry.id));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '淘汰经验条目失败。');
    } finally {
      setRetiringId('');
    }
  }, [projectId, retiringId]);

  useEffect(() => {
    void loadMemory();
  }, [loadMemory, runId]);

  const combined = useMemo(() => {
    const base = scope === 'project'
      ? projectEntries
      : scope === 'platform'
        ? platformEntries
        : [...projectEntries, ...platformEntries];
    const needle = query.trim().toLowerCase();
    if (!needle) return base;
    return base.filter(item =>
      `${item.title} ${item.content} ${item.modulePath} ${item.category}`.toLowerCase().includes(needle),
    );
  }, [scope, projectEntries, platformEntries, query]);

  const totalCount = projectEntries.length + platformEntries.length;

  return (
    <section className="tf-mem-card" data-testid="self-improving-memory-panel" aria-label="自我进化经验库">
      <header className="tf-mem-head">
        <div className="tf-mem-tags">
          <h3 className="tf-mem-title">
            <Sparkles size={15} aria-hidden="true" />
            自我进化经验库（自动反哺）
          </h3>
          <span className="tf-mem-badge">下轮编码自动注入</span>
        </div>
        <button
          type="button"
          className="st-btn st-btn-sm st-btn-ghost"
          onClick={() => void loadMemory()}
          disabled={loading}
          aria-label="刷新自我进化经验库"
        >
          <RefreshCw size={12} aria-hidden="true" />
          {loading ? '刷新中…' : '刷新'}
        </button>
      </header>

      <div className="tf-mem-kpis">
        <div className="tf-mem-kpi">
          <span>本项目沉淀经验</span>
          <strong>{projectEntries.length}</strong>
          <small>随当前项目迭代持续累积</small>
        </div>
        <div className="tf-mem-kpi">
          <span>平台跨项目共享库</span>
          <strong>{platformEntries.length}</strong>
          <small>按技术栈隔离，跨项目防踩坑</small>
        </div>
        <div className="tf-mem-kpi">
          <span>持久化角色会话</span>
          <strong>{sessions.length}</strong>
          <small>支持上下文防腐化续接</small>
        </div>
      </div>

      <div className="tf-mem-toolbar">
        <div className="tf-mem-tabs" role="tablist" aria-label="经验范围筛选">
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'all'}
            className={`tf-mem-tab${scope === 'all' ? ' is-active' : ''}`}
            onClick={() => setScope('all')}
          >
            全部 ({totalCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'project'}
            className={`tf-mem-tab${scope === 'project' ? ' is-active' : ''}`}
            onClick={() => setScope('project')}
          >
            本项目 ({projectEntries.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'platform'}
            className={`tf-mem-tab${scope === 'platform' ? ' is-active' : ''}`}
            onClick={() => setScope('platform')}
          >
            平台共享 ({platformEntries.length})
          </button>
        </div>
        <input
          type="search"
          className="tf-mem-search"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="搜索约束、缺陷根因或技术栈…"
          aria-label="搜索经验库条目"
        />
      </div>

      {error ? (
        <p className="st-error-inline" role="alert">{error}</p>
      ) : combined.length === 0 ? (
        <div className="tf-mem-empty">
          {totalCount === 0
            ? '当前尚未沉淀复盘经验。每次交付复验（release）完成后，系统会自动从 PSP Postmortem、高频阻塞缺陷和失败根因提炼规则写入此处，并在下一轮编码时自动反哺注入。'
            : '没有匹配当前筛选条件的经验条目。'}
        </div>
      ) : (
        <div className="tf-mem-list">
          {combined.slice(0, 12).map(item => (
            <article key={`${item.scope}-${item.id}`} className="tf-mem-item">
              <div className="tf-mem-item-head">
                <div className="tf-mem-tags">
                  <span className={`tf-mem-chip cat-${item.category}`}>
                    {CATEGORY_LABELS[item.category] ?? item.category}
                  </span>
                  <span className={`tf-mem-chip${item.scope === 'platform' ? ' scope-platform' : ''}`}>
                    {item.scope === 'platform' ? '平台共享' : '本项目'}
                  </span>
                </div>
                <span className="tf-mem-chip">{item.modulePath}</span>
              </div>
              <h4 className="tf-mem-item-title">{item.title}</h4>
              <p className="tf-mem-item-body">{item.content}</p>
              <div className="tf-mem-item-meta">
                <span>角色: {item.role} · {formatTime(item.createdAt)}</span>
                <button
                  type="button"
                  className="tf-mem-retire-btn"
                  disabled={retiringId === item.id}
                  onClick={() => void handleRetire(item)}
                  title="标记该经验为已过时，下轮编码不再注入"
                >
                  <ArchiveX size={11} aria-hidden="true" />
                  {retiringId === item.id ? '淘汰中…' : '淘汰'}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {sessions.length > 0 && (
        <details className="tf-mem-sessions">
          <summary>
            <Layers size={13} aria-hidden="true" />
            查看持久化角色会话（{sessions.length} 个）
          </summary>
          <div className="tf-mem-session-grid">
            {sessions.map(session => (
              <div key={`${session.role}-${session.sessionId}`} className="tf-mem-session-card">
                <strong>{session.role} · {session.executor}</strong>
                <span>模型: {session.model || '默认'}</span>
                <span>轮次: {session.turnCount} · 上下文: {session.contextTokens.toLocaleString()} tok</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

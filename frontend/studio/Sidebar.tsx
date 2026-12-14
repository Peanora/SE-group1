import { useEffect, useRef, useState } from 'react';
import {
  Cable,
  Check,
  ChevronsUpDown,
  Container,
  History,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { formatTime } from './api';
import { WORKSPACES, workspaceForView } from './workspace-nav';
import type {
  AutomaticDeliveryStatus,
  ProjectDetail,
  ProjectSummary,
  RunRecord,
  StudioViewId,
  WorkspaceId,
} from './types';

export function BrandMark() {
  return (
    <svg className="tf-mark" width="30" height="30" viewBox="0 0 36 36" aria-hidden="true">
      <rect x="1" y="1" width="34" height="34" rx="10" fill="currentColor" />
      <g stroke="white" strokeWidth="2.6" strokeLinecap="round" fill="none">
        <path d="M9 10h2c7 0 6 8 13 8h2M9 26h2c5 0 5-4 9-7" />
        <path d="M9 18h4" opacity=".65" />
      </g>
      <circle cx="26" cy="18" r="3" fill="white" />
    </svg>
  );
}

export function runStatusText(run: RunRecord, automatic?: AutomaticDeliveryStatus | null): string {
  const st = automatic?.status ?? run.automaticDelivery?.status ?? run.status;
  const map: Record<string, string> = {
    completed: (automatic ?? run.automaticDelivery)?.downloadReady ? '已通过验收' : '运行已结束',
    succeeded: '已完成',
    running: '运行中',
    queued: '准备中',
    stop_requested: '停止中',
    failed: '未通过',
    stopped: '已停止',
    interrupted: '已中断',
    paused: '已暂停',
    awaiting_human: '待人工决策',
    interrupted_recoverable: '可恢复断点',
    awaiting_prd_approval: '待确认 PRD',
    awaiting_spec: '待确认规格',
    awaiting_review: '待确认计划',
  };
  const label = map[st] || st;
  return run.automaticDelivery?.engine === 'agentic' ? `Agentic · ${label}` : label;
}

export function Sidebar({
  projects,
  project,
  sortedRuns,
  currentRun,
  automatic,
  view,
  badges,
  mobileOpen,
  onCloseMobile,
  onSelectProject,
  onNewProject,
  onDeleteProject,
  onSelectWorkspace,
  onOpenWorkflowConfig,
  onOpenRuntimeEnv,
  onSelectRun,
}: {
  projects: ProjectSummary[];
  project: ProjectDetail | null;
  sortedRuns: RunRecord[];
  currentRun: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  view: StudioViewId;
  badges: Partial<Record<WorkspaceId, { text: string; tone?: 'warn' | 'fail' | 'pass' }>>;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectProject: (id: string) => void;
  onNewProject: () => void;
  onDeleteProject: (target: ProjectSummary) => void;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  onOpenWorkflowConfig: () => void;
  onOpenRuntimeEnv?: () => void;
  onSelectRun: (runId: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const activeWs = workspaceForView(view);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [menuOpen]);

  const filteredProjects = projects.filter(p => !filter.trim() || p.name.toLowerCase().includes(filter.trim().toLowerCase()));

  return (
    <aside className={`st-sidebar${mobileOpen ? ' is-open' : ''}`} aria-label="主导航">
      <div className="st-sidebar-brand">
        <a href="/" className="st-brand-link">
          <BrandMark />
          <strong>Taskflow</strong>
        </a>
        <button type="button" className="st-icon-btn st-mobile-only" onClick={onCloseMobile} aria-label="关闭菜单">
          <X size={16} />
        </button>
      </div>

      <div className="st-sidebar-section st-project-switcher" ref={menuRef}>
        <div className="st-sec-head">
          <span>当前项目 ({projects.length})</span>
          <button type="button" id="new-project" className="st-tiny-btn" onClick={onNewProject}>
            <Plus size={13} /> 新建
          </button>
        </div>
        <button
          type="button"
          className={`st-proj-trigger${menuOpen ? ' is-open' : ''}`}
          aria-expanded={menuOpen}
          aria-haspopup="listbox"
          onClick={() => { setMenuOpen(v => !v); setFilter(''); }}
        >
          <span className="st-proj-avatar" aria-hidden="true">
            {(project?.name || 'T').slice(0, 1).toUpperCase()}
          </span>
          <span className="st-proj-trigger-text">
            <strong>{project?.name || '选择或新建项目'}</strong>
            <small>
              {project
                ? `${project.appProfile?.stackId || 'node-zero-dep-web'} · ${sortedRuns.length} 次运行`
                : '点击创建项目'}
            </small>
          </span>
          <ChevronsUpDown size={14} className="st-proj-chev" />
        </button>

        {menuOpen && (
          <div className="st-proj-popover" role="listbox" aria-label="切换项目">
            {projects.length > 4 && (
              <div className="st-proj-search">
                <Search size={12} />
                <input autoFocus type="text" placeholder="筛选项目…" value={filter} onChange={e => setFilter(e.target.value)} />
              </div>
            )}
            <div className="st-proj-popover-list">
              {filteredProjects.map(p => (
                <div key={p.id} className={`st-project-item${p.id === project?.id ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    className="st-project-btn"
                    onClick={() => { onSelectProject(p.id); setMenuOpen(false); onCloseMobile(); }}
                  >
                    <span className="st-project-name">{p.name}</span>
                    {p.id === project?.id && <Check size={13} className="st-proj-check" />}
                  </button>
                  <button
                    type="button"
                    className="st-project-del"
                    title={`删除 ${p.name}`}
                    aria-label={`删除 ${p.name}`}
                    onClick={() => { setMenuOpen(false); onDeleteProject(p); }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              {projects.length === 0 && <div className="st-sidebar-empty">暂无项目，点击下方新建</div>}
            </div>
            <button type="button" className="st-proj-popover-add" onClick={() => { setMenuOpen(false); onNewProject(); }}>
              <Plus size={13} /> 新建项目
            </button>
          </div>
        )}
      </div>

      {project && (
        <nav className="st-sidebar-nav" aria-label="主工作区">
          <div className="st-sidebar-section">
            <div className="st-sec-head"><span>工作区</span></div>
            <div className="st-nav-list">
              {WORKSPACES.map(({ id, label, icon: Icon }) => {
                const badge = badges[id];
                const isActive = activeWs === id && view !== 'workflow';
                return (
                  <button
                    key={id}
                    type="button"
                    data-workspace={id}
                    aria-current={isActive ? 'page' : undefined}
                    className={`st-nav-item${isActive ? ' is-active' : ''}`}
                    onClick={() => { onSelectWorkspace(id); onCloseMobile(); }}
                  >
                    <Icon size={16} strokeWidth={1.85} />
                    <span>{label}</span>
                    {badge && <em className={`st-nav-badge${badge.tone ? ` is-${badge.tone}` : ''}`}>{badge.text}</em>}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="st-sidebar-section">
            <div className="st-sec-head"><span>项目流程模板</span></div>
            <div className="st-nav-list">
              <button
                type="button"
                data-workspace="workflow"
                aria-current={view === 'workflow' ? 'page' : undefined}
                className={`st-nav-item${view === 'workflow' ? ' is-active' : ''}`}
                title="编辑项目工作流草稿并锁定新版本（不影响历史运行快照）"
                onClick={() => { onOpenWorkflowConfig(); onCloseMobile(); }}
              >
                <SlidersHorizontal size={16} strokeWidth={1.85} />
                <span>工作流配置</span>
                <em className="st-nav-badge">草稿</em>
              </button>
            </div>
          </div>
        </nav>
      )}

      {sortedRuns.length > 0 && (
        <div className="st-sidebar-section st-runs-section">
          <div className="st-sec-head">
            <span><History size={12} /> 运行记录</span>
            <span className="st-sec-count">{sortedRuns.length}</span>
          </div>
          <select
            id="run-select"
            className="st-run-select"
            value={currentRun?.id ?? ''}
            onChange={e => onSelectRun(e.target.value)}
            aria-label="切换运行记录"
          >
            {sortedRuns.map((r, i) => (
              <option key={r.id} value={r.id} title={formatTime(r.createdAt, true)}>
                #{sortedRuns.length - i} · {runStatusText(r, r.id === currentRun?.id ? automatic : null)}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="st-sidebar-foot">
        {onOpenRuntimeEnv && (
          <button type="button" id="open-runtime-env" className="st-foot-btn" onClick={() => { onOpenRuntimeEnv(); onCloseMobile(); }}>
            <Container size={14} /> 运行环境
          </button>
        )}
        <a href="/agent-settings.html"><Settings2 size={14} /> Agent 角色</a>
        <a href="/api-settings.html"><Settings2 size={14} /> API 服务</a>
        <a href="/factory.html?view=mcp"><Cable size={14} /> MCP 工具</a>
      </div>
    </aside>
  );
}

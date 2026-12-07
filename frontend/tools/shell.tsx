import type { ReactNode } from 'react';
import { ArrowLeft, Bot, Cable, Plug, Workflow } from 'lucide-react';

export function workbenchUrl(projectId?: string | null, runId?: string | null, view?: string | null) {
  if (!projectId) return '/';
  const query = new URLSearchParams({ project: projectId });
  if (runId) query.set('run', runId);
  if (view) query.set('view', view);
  return `/?${query}`;
}

export function ToolShell({ id, skipLabel, returnLabel, returnHref = '/', showSettingsNav = false, children }: {
  id: string;
  skipLabel: string;
  returnLabel: string;
  returnHref?: string;
  showSettingsNav?: boolean;
  children: ReactNode;
}) {
  const current = new URLSearchParams(location.search);
  const project = current.get('project');
  const run = project ? current.get('run') : null;
  const ctx = new URLSearchParams();
  if (project) ctx.set('project', project);
  if (run) ctx.set('run', run);
  const q = ctx.size ? `?${ctx}` : '';
  ctx.set('view', 'mcp');

  return (
    <>
      <a className="tools-skip" href={`#${id}`}>{skipLabel}</a>
      <header className="tools-header">
        <div className="tools-header-inner">
          <a className="tools-brand" href="/" aria-label="Taskflow 工作台首页">
            <span className="tools-brand-dot" aria-hidden="true"><Workflow size={15} /></span>
            <strong>Taskflow</strong>
            {showSettingsNav && <span className="tools-brand-tag">配置中心</span>}
          </a>
          {showSettingsNav && (
            <nav className="tools-nav" aria-label="设置导航">
              <a href={`/api-settings.html${q}`}><Plug size={15} aria-hidden="true" />API 服务</a>
              <a href={`/agent-settings.html${q}`}><Bot size={15} aria-hidden="true" />Agent 角色</a>
              <a href={`/factory.html?${ctx}`} aria-current="page"><Cable size={15} aria-hidden="true" />MCP 工具</a>
            </nav>
          )}
          <a className="tools-back" href={returnHref}><ArrowLeft size={14} aria-hidden="true" /> {returnLabel}</a>
        </div>
      </header>
      <main className="tools-main" id={id} tabIndex={-1}>{children}</main>
    </>
  );
}

export function ToolMessages({ prefix, error, notice }: { prefix: string; error: string; notice: string }) {
  return (
    <>
      <p id={`${prefix}-error`} role="alert" className="tools-message tools-error" hidden={!error}>{error}</p>
      <p id={`${prefix}-notice`} role="status" className="tools-message" hidden={!notice}>{notice}</p>
    </>
  );
}

import type {
  ArchiveManifest,
  AuditEventRecord,
  AutomaticDeliveryStatus,
  CheckpointRecord,
  ComplexityAssessment,
  ComplexityTrackOption,
  ExecutionMode,
  GitRepoInspection,
  HealthInfo,
  HumanDecisionRequest,
  ProjectDetail,
  ProjectSummary,
  RetryNodeRequest,
  RollbackCheckpointRequest,
  RunRecord,
  WorkflowDraftResponse,
  WorkflowGraphDraft,
  WorkflowVersionRecord,
} from './types';

async function requestJson<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error((data as { error?: string }).error || `请求失败 (${response.status})`);
  }
  return data as T;
}

export const studioApi = {
  health: () => requestJson<HealthInfo>('/api/health', { cache: 'no-store' }),
  listProjects: () => requestJson<{ projects: ProjectSummary[] }>('/api/projects', { cache: 'no-store' }),
  getProject: (id: string) => requestJson<{ project: ProjectDetail }>(`/api/projects/${encodeURIComponent(id)}`, { cache: 'no-store' }),
  createProject: (payload: { name?: string; filename: string; content?: string; fileBase64?: string }) =>
    requestJson<{ project: ProjectDetail }>('/api/projects', { method: 'POST', body: JSON.stringify(payload) }),
  deleteProject: (id: string, confirmationName: string) =>
    requestJson<{ deleted: boolean }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirmationName }),
    }),
  updateSource: async (projectId: string, baseRevision: string, generation: number, filename: string, content: string) => {
    const { change } = await requestJson<{ change: { id: string } }>(`/api/projects/${encodeURIComponent(projectId)}/changes`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision, source: { filename, content }, reason: '在工作台更新需求正文', kind: 'revise' }),
    });
    await requestJson(`/api/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(change.id)}/apply`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision, generation }),
    });
  },
  assessComplexity: (
    projectId: string,
    payload: {
      requirements?: string;
      iterationFeedback?: string;
      complexityTrack?: ComplexityTrackOption;
      projectProfile?: string;
      workflowTemplate?: 'standard' | 'fast';
      executionMode?: ExecutionMode;
    } = {},
  ) =>
    requestJson<{ assessment: ComplexityAssessment }>(
      `/api/projects/${encodeURIComponent(projectId)}/assess-complexity`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  startRun: (
    projectId: string,
    payload: {
      expectedSourceRevision?: string;
      expectedSourceGeneration?: number;
      engine?: 'agentic' | 'legacy';
      workflowTemplate?: 'standard' | 'fast';
      complexityTrack?: ComplexityTrackOption;
      requirePrdApproval?: boolean;
      workflowVersionId?: string;
      executionMode?: ExecutionMode;
      targetRepoPath?: string;
      sourceCommit?: string | null;
    },
  ) =>
    requestJson<{ run: RunRecord }>(`/api/projects/${encodeURIComponent(projectId)}/runs`, {
      method: 'POST',
      body: JSON.stringify({
        mode: 'model',
        expectedSourceRevision: payload.expectedSourceRevision,
        expectedSourceGeneration: payload.expectedSourceGeneration,
        specificationReview: 'required',
        ...(payload.workflowVersionId ? { workflowVersionId: payload.workflowVersionId } : {}),
        ...(payload.executionMode ? { executionMode: payload.executionMode } : {}),
        ...(payload.targetRepoPath ? { targetRepoPath: payload.targetRepoPath } : {}),
        ...(payload.sourceCommit ? { sourceCommit: payload.sourceCommit } : {}),
        automaticDelivery: {
          modelUsageConfirmed: true,
          ...(payload.engine ? { engine: payload.engine } : {}),
          ...(payload.workflowTemplate ? { workflowTemplate: payload.workflowTemplate } : {}),
          ...(payload.complexityTrack ? { complexityTrack: payload.complexityTrack } : {}),
          ...(typeof payload.requirePrdApproval === 'boolean' ? { requirePrdApproval: payload.requirePrdApproval } : {}),
        },
      }),
    }),
  getWorkflowDraft: (projectId: string) =>
    requestJson<WorkflowDraftResponse>(`/api/projects/${encodeURIComponent(projectId)}/workflow-draft`, { cache: 'no-store' }),
  saveWorkflowDraft: (projectId: string, draft: WorkflowGraphDraft, changedNodeIds: string[] = []) =>
    requestJson<WorkflowDraftResponse>(`/api/projects/${encodeURIComponent(projectId)}/workflow-draft`, {
      method: 'PUT',
      body: JSON.stringify({ draft, changedNodeIds }),
    }),
  lockWorkflowVersion: (projectId: string, label = '') =>
    requestJson<{ version: WorkflowVersionRecord }>(`/api/projects/${encodeURIComponent(projectId)}/workflow-versions/lock`, {
      method: 'POST',
      body: JSON.stringify({ label }),
    }),
  inspectGitRepo: (repoPath: string, expectedCommit?: string | null) =>
    requestJson<{ repo: GitRepoInspection }>('/api/git-repos/inspect', {
      method: 'POST',
      body: JSON.stringify({ repoPath, ...(expectedCommit !== undefined ? { expectedCommit } : {}) }),
    }),
  listCheckpoints: (projectId: string, runId: string) =>
    requestJson<{ checkpoints: CheckpointRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/checkpoints`,
      { cache: 'no-store' },
    ),
  pauseRun: (projectId: string, runId: string) =>
    requestJson<{ run: RunRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/pause`,
      { method: 'POST', body: '{}' },
    ),
  resumeRun: (projectId: string, runId: string) =>
    requestJson<{ run: RunRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/resume`,
      { method: 'POST', body: '{}' },
    ),
  humanDecision: (projectId: string, runId: string, payload: HumanDecisionRequest) =>
    requestJson<{ run: RunRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/human-decision`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  retryNode: (projectId: string, runId: string, payload: RetryNodeRequest) =>
    requestJson<{ run: RunRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/retry-node`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  rollbackCheckpoint: (projectId: string, runId: string, payload: RollbackCheckpointRequest) =>
    requestJson<{ run: RunRecord; rescueRef: string; restoredCommitSha: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/rollback`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  mergeBranch: (projectId: string, runId: string) =>
    requestJson<{
      run: RunRecord;
      merge: { merged: boolean; mergeCommitSha: string; targetBranch: string; branchName: string; mergedAt: string };
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/merge-branch`,
      { method: 'POST', body: '{}' },
    ),
  queryAuditEvents: (projectId: string, runId?: string) =>
    requestJson<{ events: AuditEventRecord[]; storage?: { engine: string; journalMode: string; auditEvents: number } | null }>(
      `/api/projects/${encodeURIComponent(projectId)}/audit-events${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`,
      { cache: 'no-store' },
    ),
  approvePrd: (
    projectId: string,
    runId: string,
    payload: { action: 'approve' | 'revise'; note?: string; feedback?: string; expectedPrdHash?: string },
  ) =>
    requestJson<{ run: RunRecord; automaticDelivery: AutomaticDeliveryStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic/approve-prd`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  getRun: (projectId: string, runId: string) =>
    requestJson<{ run: RunRecord }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`, { cache: 'no-store' }),
  getAutomaticStatus: (projectId: string, runId: string) =>
    requestJson<AutomaticDeliveryStatus>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery`, { cache: 'no-store' }),
  stopAutomatic: (projectId: string, runId: string) =>
    requestJson<AutomaticDeliveryStatus>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/stop`, {
      method: 'POST',
      body: '{}',
    }),
  verifyArchive: (projectId: string, runId: string) =>
    requestJson<{ status: string }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/verify-archive`, {
      method: 'POST',
      body: '{}',
    }),
  startPreview: (projectId: string, runId: string) =>
    requestJson<{ preview: { active: boolean; url: string | null } }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/preview`, {
      method: 'POST',
      body: '{}',
    }),
  stopPreview: (projectId: string, runId: string) =>
    requestJson<{ preview: { active: boolean; url: string | null } }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/stop-preview`, {
      method: 'POST',
      body: '{}',
    }),
  getManifest: (projectId: string, runId: string) =>
    requestJson<{ manifest: ArchiveManifest }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/manifest`, {
      cache: 'no-store',
    }),
  readArchiveFile: (projectId: string, runId: string, filePath: string) =>
    requestJson<{ path: string; content: string; bytes: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/file?path=${encodeURIComponent(filePath)}`,
      { cache: 'no-store' },
    ),
  iterateDelivery: (projectId: string, runId: string, feedback: string, workflowTemplate?: 'standard' | 'fast') =>
    requestJson<{ run: RunRecord }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/iterate`, {
      method: 'POST',
      body: JSON.stringify({
        feedback,
        modelUsageConfirmed: true,
        ...(workflowTemplate ? { workflowTemplate } : {}),
      }),
    }),
};

export function formatTime(value?: string, full = false): string {
  if (!value || Number.isNaN(new Date(value).getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    ...(full ? { month: '2-digit', day: '2-digit' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    ...(full ? {} : { second: '2-digit' }),
    hour12: false,
  }).format(new Date(value));
}

export function formatDuration(ms?: number | null): string {
  if (!Number.isFinite(ms) || ms == null || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

export function escapeHtml(value = ''): string {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
}

function inlineMd(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

export function renderMarkdownHtml(source = ''): string {
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let i = 0;
  const splitRow = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    if (line.startsWith('```')) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) { code.push(lines[i]); i += 1; }
      html += `<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`;
      i += 1;
      continue;
    }
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (h) {
      const lvl = h[1].length;
      html += `<h${lvl}>${inlineMd(h[2])}</h${lvl}>`;
      i += 1;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      html += `<div class="md-table-wrap"><table><thead><tr>${head.map(c => `<th>${inlineMd(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inlineMd(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${inlineMd(lines[i].replace(/^\s*[-*]\s+/, ''))}</li>`);
        i += 1;
      }
      html += `<ul>${items.join('')}</ul>`;
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${inlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      html += `<ol>${items.join('')}</ol>`;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i])) {
      para.push(lines[i].trim());
      i += 1;
    }
    html += `<p>${inlineMd(para.join(' '))}</p>`;
  }
  return html;
}

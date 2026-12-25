import { requestJson } from '../shared/http';
import type {
  AppProfile,
  ArchiveManifest,
  AuditEventRecord,
  AutomationHubResponse,
  AutomationPolicy,
  AutomationSchedule,
  AutomaticDeliveryStatus,
  BotGroupMessage,
  CheckpointRecord,
  CommandTrustStatus,
  ExecutionMode,
  GitRepoInspection,
  HealthInfo,
  HumanDecisionRequest,
  MergeQueueItem,
  MicroIterateScopeResponse,
  NodePromptEntry,
  NodeTrace,
  ProjectDetail,
  ProjectManifestSummary,
  ProjectMemoryEntry,
  ProjectSummary,
  ResidentBotMessage,
  ResidentBotSeat,
  CollaborationBoard,
  CollaborationTicket,
  RetryNodeRequest,
  RoleSessionRecord,
  RollbackCheckpointRequest,
  RunRecord,
  RuntimeEnvironmentInfo,
  StackCatalogSnapshot,
  VisualQaResponse,
  WorkbenchInboxResponse,
  WorkbenchOpsResponse,
  WorkflowDraftResponse,
  WorkflowGraphDraft,
  WorkflowModelSelection,
  WorkflowPreset,
  WorkflowVersionRecord,
} from './types';

const artifactTextCache = new Map<string, string>();
const MAX_ARTIFACT_CACHE = 48;
const nodeTraceCache = new Map<string, NodeTrace>();
const MAX_NODE_TRACE_CACHE = 48;

function rememberArtifactText(key: string, value: string) {
  if (artifactTextCache.has(key)) artifactTextCache.delete(key);
  artifactTextCache.set(key, value);
  if (artifactTextCache.size > MAX_ARTIFACT_CACHE) {
    const oldest = artifactTextCache.keys().next().value;
    if (oldest !== undefined) artifactTextCache.delete(oldest);
  }
}

function rememberNodeTrace(key: string, value: NodeTrace) {
  if (nodeTraceCache.has(key)) nodeTraceCache.delete(key);
  nodeTraceCache.set(key, value);
  if (nodeTraceCache.size > MAX_NODE_TRACE_CACHE) {
    const oldest = nodeTraceCache.keys().next().value;
    if (oldest !== undefined) nodeTraceCache.delete(oldest);
  }
}

export const studioApi = {
  stageCommand: (projectId: string, runId: string, planRevision: string, command: import('./contracts').StageCommand) =>
    requestJson<{ command: { id: string }; requiresResume: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/stage-command`,
      { method: 'POST', body: JSON.stringify({ ...command, id: crypto.randomUUID(), planRevision }) }),
  stageEvidence: (projectId: string, runId: string, digest: string) =>
    requestJson<{ digest: string; files: { path: string; content: string }[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/stage-evidence/${encodeURIComponent(digest)}`,
      { cache: 'no-store' }),
  health: () => requestJson<HealthInfo>('/api/health', { cache: 'no-store' }),
  getStacks: () => requestJson<StackCatalogSnapshot>('/api/stacks', { cache: 'no-store' }),
  getRuntimeEnvironment: () => requestJson<{ environment: RuntimeEnvironmentInfo }>('/api/runtime/environment', { cache: 'no-store' }),
  setupRuntime: (payload: { action: 'build-images' | 'install-docker'; baseIds?: string[]; dryRun?: boolean }) =>
    requestJson<{ ok: boolean; code?: string; message?: string; error?: string; environment?: RuntimeEnvironmentInfo; results?: { id: string; tag: string; ok: boolean; error?: string | null }[] }>(
      '/api/runtime/setup',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  listProjects: () => requestJson<{ projects: ProjectSummary[] }>('/api/projects', { cache: 'no-store' }),
  getProject: (id: string) => requestJson<{ project: ProjectDetail }>(`/api/projects/${encodeURIComponent(id)}?compact=1`, { cache: 'no-store' }),
  createProject: (payload: { name?: string; filename: string; content?: string; fileBase64?: string; appProfile?: AppProfile }) =>
    requestJson<{ project: ProjectDetail }>('/api/projects', { method: 'POST', body: JSON.stringify(payload) }),
  deleteProject: (id: string, confirmationName: string) =>
    requestJson<{ deleted: boolean }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirmationName }),
    }),
  updateSource: async (projectId: string, baseRevision: string, generation: number, filename: string, content: string) => {
    const { change } = await requestJson<{ change: { id: string } }>(`/api/projects/${encodeURIComponent(projectId)}/changes`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision, source: { filename, content }, reason: '在工作台更新需求正文', kind: 'other', requestKey: crypto.randomUUID() }),
    });
    await requestJson(`/api/projects/${encodeURIComponent(projectId)}/changes/${encodeURIComponent(change.id)}/apply`, {
      method: 'POST',
      body: JSON.stringify({ baseRevision, generation }),
    });
  },
  startRun: (
    projectId: string,
    payload: {
      expectedSourceRevision?: string;
      expectedSourceGeneration?: number;
      modelUsageConfirmed: true;
      modelSelection?: WorkflowModelSelection;
      engine?: 'agentic' | 'legacy';
      workflowTemplate?: 'standard' | 'fast';
      preparationMode?: 'efficient' | 'deliberate' | 'legacy';
      workflowPreset?: WorkflowPreset;
      enableE2e?: boolean;
      enableReview?: boolean;
      enableAutoRework?: boolean;
      requirePrdApproval?: boolean;
      workflowVersionId?: string;
      assistantTicket?: { turnId: string; ticket: string };
      stagePolicy?: import('./contracts').StagePolicy;
      continueIndependent?: boolean;
      independentIds?: string[];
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
        ...(payload.modelSelection ? { modelSelection: payload.modelSelection } : {}),
        ...(payload.workflowVersionId ? { workflowVersionId: payload.workflowVersionId } : {}),
        ...(payload.assistantTicket ? { assistantTicket: payload.assistantTicket } : {}),
        ...(payload.executionMode ? { executionMode: payload.executionMode } : {}),
        ...(payload.workflowPreset ? { workflowPreset: payload.workflowPreset } : {}),
        ...(typeof payload.enableE2e === 'boolean' ? { enableE2e: payload.enableE2e } : {}),
        ...(typeof payload.enableReview === 'boolean' ? { enableReview: payload.enableReview } : {}),
        ...(typeof payload.enableAutoRework === 'boolean' ? { enableAutoRework: payload.enableAutoRework } : {}),
        ...(payload.targetRepoPath ? { targetRepoPath: payload.targetRepoPath } : {}),
        ...(payload.sourceCommit ? { sourceCommit: payload.sourceCommit } : {}),
        automaticDelivery: {
          modelUsageConfirmed: payload.modelUsageConfirmed,
          ...(payload.stagePolicy ? { stagePolicy: payload.stagePolicy } : {}),
          ...(payload.continueIndependent ? { continueIndependent: true } : {}),
          ...(payload.independentIds?.length ? { independentIds: payload.independentIds } : {}),
          ...(payload.engine ? { engine: payload.engine } : {}),
          ...(payload.workflowTemplate ? { workflowTemplate: payload.workflowTemplate } : {}),
          ...(payload.preparationMode ? { preparationMode: payload.preparationMode } : {}),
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
  inspectGitRepo: (
    repoPath: string,
    expectedCommitOrOptions?: string | null | { expectedCommit?: string | null; autoInit?: boolean; dryRun?: boolean; bootstrapRequest?: string },
  ) => {
    const opts =
      typeof expectedCommitOrOptions === 'object' && expectedCommitOrOptions !== null
        ? expectedCommitOrOptions
        : expectedCommitOrOptions !== undefined
          ? { expectedCommit: expectedCommitOrOptions }
          : {};
    return requestJson<{
      repo: GitRepoInspection & { initialized?: boolean };
      onboarding?: { manifest: ProjectManifestSummary } | null;
      commandTrust?: CommandTrustStatus | null;
    }>('/api/git-repos/inspect', {
      method: 'POST',
      body: JSON.stringify({ repoPath, ...opts }),
    });
  },
  approveRepoCommands: (repoPath: string, fingerprint: string) =>
    requestJson<{ approved: boolean; approval: CommandTrustStatus['approval'] }>('/api/git-repos/approve-commands', {
      method: 'POST',
      body: JSON.stringify({ repoPath, fingerprint }),
    }),
  getProjectMemory: (projectId: string) =>
    requestJson<{ entries: ProjectMemoryEntry[]; platformEntries?: ProjectMemoryEntry[]; sessions: RoleSessionRecord[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/memory`,
      { cache: 'no-store' },
    ),
  retireProjectMemory: (projectId: string, entryId: string) =>
    requestJson<{ retired: boolean; id: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(entryId)}/retire`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  getProjectRoster: (projectId: string) =>
    requestJson<{ bots: ResidentBotSeat[]; board: CollaborationBoard }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster`,
      { cache: 'no-store' },
    ),
  upsertResidentBot: (projectId: string, payload: Partial<ResidentBotSeat> & { botId: string }) =>
    requestJson<{ bot: ResidentBotSeat; bots: ResidentBotSeat[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  getResidentBotMessages: (projectId: string, botId: string) =>
    requestJson<{ bot: ResidentBotSeat; messages: ResidentBotMessage[]; memories: ProjectMemoryEntry[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/${encodeURIComponent(botId)}/messages`,
      { cache: 'no-store' },
    ),
  chatWithResidentBot: (
    projectId: string,
    botId: string,
    payload: { prompt: string; confirmed?: boolean; recordOnly?: boolean; autoRotate?: boolean },
  ) =>
    requestJson<{
      bot: ResidentBotSeat;
      userMessage: ResidentBotMessage;
      assistantMessage: ResidentBotMessage | null;
      sessionRotated: boolean;
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/${encodeURIComponent(botId)}/chat`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  handoffResidentBot: (projectId: string, botId: string, payload: { summary?: string; title?: string; category?: string } = {}) =>
    requestJson<{ rotated: boolean; bots: ResidentBotSeat[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/${encodeURIComponent(botId)}/handoff`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  syncRosterMarkdown: (
    projectId: string,
    payload: { repoRoot?: string; direction?: 'bidirectional' | 'export' | 'import'; botIds?: string[] } = {},
  ) =>
    requestJson<{ direction: string; syncedAt: string; results: Array<{ botId: string; fileKind: string; action: string; path: string; message?: string }>; conflicts: Array<{ botId: string; fileKind: string; action: string; message?: string }>; bots: ResidentBotSeat[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/sync`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  getBotMarkdown: (projectId: string, botId: string, repoRoot?: string) =>
    requestJson<{ botId: string; soulMarkdown: string; memoryMarkdown: string; hasDiskFiles: boolean; paths: { soul: string; memory: string } }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/${encodeURIComponent(botId)}/markdown${repoRoot ? `?repoRoot=${encodeURIComponent(repoRoot)}` : ''}`,
      { cache: 'no-store' },
    ),
  saveBotMarkdown: (
    projectId: string,
    botId: string,
    payload: { repoRoot?: string; soulMarkdown?: string; memoryMarkdown?: string },
  ) =>
    requestJson<{ bot: ResidentBotSeat; ignoredForbiddenKeys: string[]; bots: ResidentBotSeat[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/${encodeURIComponent(botId)}/markdown`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
  raiseCollaborationTicket: (
    projectId: string,
    payload: { fromBotId: string; kind?: string; taskId?: string; body: string; runId?: string },
  ) =>
    requestJson<{ ticket: CollaborationTicket; board: CollaborationBoard }>(
      `/api/projects/${encodeURIComponent(projectId)}/collaboration/tickets`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  adjudicateCollaborationTicket: (
    projectId: string,
    ticketId: string,
    payload: { ruling: string; updatedContract?: string | null; affectedBotIds?: string[] },
  ) =>
    requestJson<{ ticket: CollaborationTicket; notifiedBots: string[]; board: CollaborationBoard }>(
      `/api/projects/${encodeURIComponent(projectId)}/collaboration/tickets/${encodeURIComponent(ticketId)}/adjudicate`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  getBotGroupRoom: (projectId: string, roomId = 'default') =>
    requestJson<{ roomId: string; bots: ResidentBotSeat[]; messages: BotGroupMessage[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/group?roomId=${encodeURIComponent(roomId)}`,
      { cache: 'no-store' },
    ),
  postBotGroupChat: (
    projectId: string,
    payload: { prompt: string; mentions?: string[]; confirmed?: boolean; recordOnly?: boolean; roomId?: string },
  ) =>
    requestJson<{ roomId: string; userMessage: BotGroupMessage; replies: BotGroupMessage[]; messages: BotGroupMessage[]; bots: ResidentBotSeat[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/group/chat`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  distillBotGroup: (
    projectId: string,
    payload: { roomId?: string; title?: string; category?: string; summary?: string; modulePath?: string } = {},
  ) =>
    requestJson<{ memory: ProjectMemoryEntry }>(
      `/api/projects/${encodeURIComponent(projectId)}/roster/group/distill`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  getWorkbenchInbox: () =>
    requestJson<WorkbenchInboxResponse>('/api/workbench/inbox', { cache: 'no-store' }),
  getWorkbenchOps: () =>
    requestJson<WorkbenchOpsResponse>('/api/workbench/ops', { cache: 'no-store' }),
  getVisualQa: (projectId: string, runId: string) =>
    requestJson<VisualQaResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/visual-qa`,
      { cache: 'no-store' },
    ),
  listMergeQueue: (projectId: string) =>
    requestJson<{ items: MergeQueueItem[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/merge-queue`,
      { cache: 'no-store' },
    ),
  enqueueMergeQueue: (projectId: string, payload: { runId: string; targetBranch?: string }) =>
    requestJson<{ item: MergeQueueItem }>(
      `/api/projects/${encodeURIComponent(projectId)}/merge-queue`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  cancelMergeQueueItem: (projectId: string, itemId: string) =>
    requestJson<{ item: MergeQueueItem }>(
      `/api/projects/${encodeURIComponent(projectId)}/merge-queue/${encodeURIComponent(itemId)}/cancel`,
      { method: 'POST', body: '{}' },
    ),
  getAutomationHub: (projectId: string) =>
    requestJson<AutomationHubResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/automation`,
      { cache: 'no-store' },
    ),
  updateAutomationPolicy: (projectId: string, policy: Partial<AutomationPolicy>) =>
    requestJson<{ policy: AutomationPolicy }>(
      `/api/projects/${encodeURIComponent(projectId)}/automation/policy`,
      { method: 'PUT', body: JSON.stringify(policy) },
    ),
  setAutomationKillSwitch: (projectId: string, active: boolean) =>
    requestJson<{ active: boolean; policy?: AutomationPolicy }>(
      `/api/projects/${encodeURIComponent(projectId)}/automation/kill-switch`,
      { method: 'POST', body: JSON.stringify({ active }) },
    ),
  createAutomationSchedule: (projectId: string, payload: { name: string; intervalSec: number; requestedAction: string; enabled?: boolean }) =>
    requestJson<{ schedule: AutomationSchedule }>(
      `/api/projects/${encodeURIComponent(projectId)}/automation/schedules`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  proposeMicroIterateScope: (
    projectId: string,
    runId: string,
    payload: { candidatePaths?: string[]; annotations?: unknown[]; designSelections?: unknown[] },
  ) =>
    requestJson<MicroIterateScopeResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/micro-iterate/scope`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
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
    payload: { action: 'approve' | 'revise'; note?: string; feedback?: string; expectedPrdHash?: string; challengeId?: string },
  ) =>
    requestJson<{ run: RunRecord; automaticDelivery: AutomaticDeliveryStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic/approve-prd`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  getRun: (projectId: string, runId: string) =>
    requestJson<{ run: RunRecord }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}?compactArtifacts=1&compactTraces=1`,
      { cache: 'no-store' },
    ),
  getNodeTrace: async (
    projectId: string,
    runId: string,
    nodeId: string,
    versionKey = '',
    signal?: AbortSignal,
  ): Promise<NodeTrace> => {
    const cacheKey = `${projectId}:${runId}:${nodeId}:${versionKey}`;
    const cached = nodeTraceCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const { trace } = await requestJson<{ nodeId: string; trace: NodeTrace }>(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}`,
      { cache: 'no-store', signal },
    );
    rememberNodeTrace(cacheKey, trace);
    return trace;
  },
  getArtifactText: async (
    projectId: string,
    runId: string,
    name: string,
    sha256 = '',
    signal?: AbortSignal,
  ): Promise<string> => {
    const cacheKey = `${projectId}:${runId}:${name}:${sha256}`;
    const cached = artifactTextCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(name)}`,
      { cache: 'no-store', signal },
    );
    if (!res.ok) throw new Error(`读取产物 ${name} 失败（HTTP ${res.status}）`);
    const text = await res.text();
    rememberArtifactText(cacheKey, text);
    return text;
  },
  getPrompt: (projectId: string, runId: string, nodeId: string, index: number, signal: AbortSignal) =>
    requestJson<{ prompt: NodePromptEntry }>('/api/projects/' + encodeURIComponent(projectId) + '/runs/' + encodeURIComponent(runId) + '/prompts/' + encodeURIComponent(nodeId) + '/' + index, { cache: 'no-store', signal }),
  getAutomaticStatus: (projectId: string, runId: string) =>
    requestJson<AutomaticDeliveryStatus>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery?compact=1`, { cache: 'no-store' }),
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
  iterateDelivery: (projectId: string, runId: string, feedback: string, workflowTemplate?: 'standard' | 'fast', modelSelection?: WorkflowModelSelection) =>
    requestJson<{ run: RunRecord }>(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/automatic-delivery/iterate`, {
      method: 'POST',
      body: JSON.stringify({
        feedback,
        modelUsageConfirmed: true,
        ...(modelSelection ? { modelSelection } : {}),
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
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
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

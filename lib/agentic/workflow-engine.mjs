import { createDefaultWorkflowGraphDraft } from '../core/contracts.mjs';
import { HttpError } from '../core/documents.mjs';
import {
  analyzeChangeImpact,
  hashWorkflowGraph,
  normalizeWorkflowGraphDraft,
  validateWorkflowGraph,
} from './workflow-validator.mjs';
import { startBrownfieldRun } from './workflow/brownfield-runner.mjs';
import { createWorkflowControlHandlers } from './workflow/controls.mjs';
import { createDeliveryController } from './workflow/delivery-adapter.mjs';

/**
 * @typedef {Object} WorkflowEngineOptions
 * @property {Object} store
 * @property {Object|null} [sseBroker]
 * @property {string} worktreesRoot
 * @property {(role: string) => { chat: Function }} resolveLlm
 * @property {Object|null} [agenticDelivery]
 * @property {(runId:string)=>{dispose:()=>Promise<void>}|null} [unityHotRunnerForRun]
 * @property {Function|null} [buildWindowsPlayer]
 */

function restoreRunInPlace(target, snapshot) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(snapshot, key)) delete target[key];
  }
  Object.assign(target, snapshot);
}

/**
 * Editable Workflow & Controllable State-Machine Engine (Contract B).
 * @param {WorkflowEngineOptions} [options]
 */
export function createWorkflowEngine({
  store,
  sseBroker = null,
  worktreesRoot,
  memoryStore = null,
  commandTrustStore = null,
  mcpStore = null,
  resolveLlm,
  agenticDelivery = null,
  unityHotRunnerForRun = null,
  buildWindowsPlayer = null,
  runRepoVerify = null,
  inspectWorktree = null,
  rewindToCheckpoint = null,
  diffSinceCommit = null,
  mergeWorktreeBranch = null,
} = {}) {
  const activeControllers = new Map();
  const pauseRequested = new Set();
  const persistQueues = new Map();

  function emitSse({ projectId, runId, nodeId = null, eventType, data = {}, actor = 'workflow-engine' }) {
    if (!sseBroker) return;
    sseBroker.publish({ projectId, runId, nodeId, eventType, data, actor });
  }

  function getOrInitDraft(projectId) {
    store.get(projectId);
    const existing = typeof store.getWorkflowDraft === 'function' ? store.getWorkflowDraft(projectId) : null;
    if (existing) return normalizeWorkflowGraphDraft(existing, projectId);
    return createDefaultWorkflowGraphDraft({ projectId });
  }

  function getWorkflowDraftState(projectId) {
    const draft = getOrInitDraft(projectId);
    const versions = typeof store.listWorkflowVersions === 'function' ? store.listWorkflowVersions(projectId) : [];
    const validation = validateWorkflowGraph(draft);
    return { draft, versions, validation };
  }

  function saveWorkflowDraftState(projectId, { draft: rawDraft, changedNodeIds = [] } = {}) {
    store.get(projectId);
    if (!rawDraft || typeof rawDraft !== 'object') {
      throw new HttpError(400, '请提供有效的工作流草稿 draft 对象。');
    }
    const previous = getOrInitDraft(projectId);
    const draft = normalizeWorkflowGraphDraft(rawDraft, projectId);
    const impact = analyzeChangeImpact(previous, draft, changedNodeIds);
    const validation = validateWorkflowGraph(draft);
    validation.affectedDownstreamIds = impact.affectedDownstreamIds;
    if (typeof store.saveWorkflowDraft === 'function') store.saveWorkflowDraft(projectId, draft);
    const versions = typeof store.listWorkflowVersions === 'function' ? store.listWorkflowVersions(projectId) : [];
    return { draft, versions, validation, impact };
  }

  function lockWorkflowVersion(projectId, { label = '', lockedBy = 'local-owner' } = {}) {
    const draft = getOrInitDraft(projectId);
    const validation = validateWorkflowGraph(draft);
    if (!validation.valid) {
      const error = new HttpError(422, `工作流静态校验未通过（${validation.issues.filter(i => i.level === 'error').length} 项阻断错误），禁止锁定版本。`);
      error.validation = validation;
      throw error;
    }
    const graphSha256 = hashWorkflowGraph(draft);
    const version = store.saveWorkflowVersion(projectId, {
      label: String(label || '').trim() || `工作流锁版（${draft.executionMode}）`,
      graph: draft,
      validation,
      graphSha256,
      lockedBy,
    });
    store.saveWorkflowDraft(projectId, { ...draft, baseVersionTag: version.versionTag });
    store.appendAuditEvent?.({
      projectId,
      eventType: 'workflow.version_locked',
      actor: lockedBy,
      payload: { versionId: version.id, versionTag: version.versionTag, graphSha256 },
    });
    return { version };
  }

  async function persistRun(projectId, runId, mutate) {
    const queueKey = projectId || runId;
    const prev = persistQueues.get(queueKey) ?? Promise.resolve();
    const next = prev.then(async () => {
      const { project, run } = store.getRun(projectId, runId);
      const runSnapshot = structuredClone(run);
      const prevProjectUpdatedAt = project.updatedAt;
      const now = new Date().toISOString();
      try {
        mutate(run, now, project);
        run.updatedAt = now;
        project.updatedAt = now;
        await store.save(project);
        return run;
      } catch (error) {
        restoreRunInPlace(run, runSnapshot);
        project.updatedAt = prevProjectUpdatedAt;
        throw error;
      }
    });
    const settled = next.catch(() => null);
    persistQueues.set(queueKey, settled);
    try {
      return await next;
    } finally {
      if (persistQueues.get(queueKey) === settled) {
        persistQueues.delete(queueKey);
      }
    }
  }

  const engine = {
    store,
    worktreesRoot,
    memoryStore,
    commandTrustStore,
    mcpStore,
    resolveLlm,
    deliveryController: createDeliveryController(agenticDelivery),
    activeControllers,
    pauseRequested,
    emitSse,
    getOrInitDraft,
    persistRun,
    unityHotRunnerForRun,
    buildWindowsPlayer,
    runRepoVerify,
    inspectWorktree,
    rewindToCheckpoint,
    diffSinceCommit,
    mergeWorktreeBranch,
  };
  const controls = createWorkflowControlHandlers(engine);

  return {
    getWorkflowDraftState,
    saveWorkflowDraftState,
    lockWorkflowVersion,
    startBrownfieldRun: (projectId, input = {}) => startBrownfieldRun(engine, projectId, input),
    ...controls,
    async shutdown() {
      const controllers = [...activeControllers.values()];
      for (const ac of controllers) ac.abort(new Error('server_shutdown'));
      await Promise.allSettled(controllers.map(ac => ac.finished));
    },
  };
}

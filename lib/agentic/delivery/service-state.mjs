import { canDownloadDelivery } from './release-policy.mjs';
import { storedEvidenceAvailable } from '../workflow/evidence-policy.mjs';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readWebArchiveEntries } from '../../runtime/web-archive.mjs';
import { controllerSandbox } from './controller-sandbox.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { createAgenticLlm } from '../llm.mjs';
import { createAgenticPreviewManager } from './preview.mjs';

export const MAX_PRD_REVISIONS = 3;

export const hash = value => createHash('sha256').update(value).digest('hex');
export const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

export const STAGE_MAP = Object.freeze({
  meeting: 'meeting',
  awaiting_prd_approval: 'meeting',
  meeting_ready: 'spec',
  spec: 'spec',
  spec_ready: 'plan',
  planning: 'plan',
  plan_ready: 'plan',
  design_review: 'plan',
  design_review_ready: 'coding',
  coding: 'coding',
  coding_turn: 'coding',
  self_check: 'coding',
  acceptance: 'verification',
  api_test: 'verification',
  e2e_test: 'testing',
  playwright_agents: 'testing',
  execute_browser: 'testing',
  review: 'testing',
  release: 'delivery',
  quality_gate: 'delivery',
  generate_tests: 'verification',
  execute_tests: 'testing',
  independent_review: 'testing',
  attempt_settled: 'testing',
  sealing: 'delivery',
  verifying_archive: 'delivery',
  completed: 'delivery',
});

/**
 * @typedef {Object} DeliveryServiceOptions
 * @property {Object} store
 * @property {string} dataDir
 * @property {Function} runDelivery
 * @property {Object|null} [agentSettings]
 * @property {Object|null} [sseBroker]
 * @property {Function|null} [llmForRole]
 * @property {string|null} [executable]
 * @property {boolean} [useSandbox]
 * @property {Function} [startRuntime]
 * @property {Function} [launchBrowser]
 * @property {Function|null} [runTests]
 * @property {boolean} [runBrowser]
 * @property {boolean} [verifyArchive]
 * @property {boolean|Function} [coldStartCheck]
 * @property {Object} [budget]
 */

function resolveRunStatusFromPatch(status) {
  if (status === 'completed') return 'completed';
  if (status === 'awaiting_prd_approval') return 'awaiting_prd_approval';
  if (status === 'awaiting_human') return 'awaiting_human';
  if (status === 'failed' || status === 'stopped') return 'failed';
  return 'running';
}

export function appendEvent(run, { level = 'info', stageId = null, message, time = new Date().toISOString(), retryFrom = undefined }) {
  if (!message) return;
  if (!Array.isArray(run.events)) run.events = [];
  const last = run.events.at(-1);
  if (retryFrom === undefined && last && last.stageId === stageId && last.message === message) return;
  run.events.push({
    sequence: run.events.length + 1,
    time,
    level,
    stageId,
    ...(retryFrom !== undefined ? { retryFrom } : {}),
    message,
  });
}

/**
 * Create shared mutable service state and persistence helpers for delivery sub-modules.
 * @param {DeliveryServiceOptions} [options]
 */
export function createServiceState(options = {}) {
  let executable = options.executable === undefined ? controllerSandbox() : options.executable;
  const startRuntime = options.startRuntime ?? startWebRuntime;
  const deliveriesDir = path.join(path.resolve(options.dataDir), 'agentic-deliveries');
  const scratchWorkDir = path.join(realpathSync(os.tmpdir()), 'taskflow-agentic-work');
  const activeRuns = new Map();
  const inFlightTasks = new Set();
  const pausedRuns = new Set();
  const persistQueues = new Map();
  const projectSaveQueues = new Map();
  const previews = createAgenticPreviewManager({ scratchWorkDir, executable, startRuntime });

  const resolveLlm = (role, run, scope) => {
    if (run?.modelSelection) {
      if (!options.desktopModels) throw new Error('请使用桌面端继续这次运行。');
      return options.desktopModels.resolve(role, run.modelSelection, run, scope);
    }
    if (options.llmForRole) return options.llmForRole(role);
    if (role === 'coding' && options.desktopModels?.resolveDefaultNativeCoding && options.agentSettings) {
      const codingTarget = options.agentSettings.view().roles?.coding;
      const nativeCoder = options.desktopModels.resolveDefaultNativeCoding(codingTarget, run, scope);
      if (nativeCoder) return nativeCoder;
    }
    const config = options.agentSettings ? options.agentSettings.resolve(role) : undefined;
    return createAgenticLlm({ config });
  };

  const archivePaths = runId => ({
    dir: path.join(deliveriesDir, runId),
    zip: path.join(deliveriesDir, runId, 'delivery.zip'),
    report: path.join(deliveriesDir, runId, 'report.json'),
    nodeLogs: path.join(deliveriesDir, runId, 'node-logs.jsonl'),
    prdCheckpoint: path.join(deliveriesDir, runId, 'prd-checkpoint.json'),
    gateCheckpoint: path.join(deliveriesDir, runId, 'greenfield-gate-checkpoint.json'),
  });

  // Only adjacent, whole trace snapshots may replace each other. An event,
  // approval, status change or an in-flight write is always a boundary.
  // Serialize per projectId to avoid concurrent runs clobbering the same project JSON,
  // while keeping persistQueues indexed by runId for per-run drain/await callers.
  const pendingTraces = new Map();
  const applyRunMutation = (projectId, runId, mutate, batchTrace = false) => {
    const projectKey = projectId || runId;
    const traceKey = `${projectKey}:${runId}`;
    const prev = projectSaveQueues.get(projectKey) ?? Promise.resolve();
    const pending = pendingTraces.get(traceKey);
    if (batchTrace && pending) {
      pending.mutate = mutate;
      return pending.promise;
    }
    const item = { mutate, promise: null };
    if (batchTrace) pendingTraces.set(traceKey, item);
    else pendingTraces.delete(traceKey);
    const next = prev.then(async () => {
      if (pendingTraces.get(traceKey) === item) pendingTraces.delete(traceKey);
      let project = null;
      let run = null;
      let rollbackRun = null;
      let prevProjectUpdatedAt = null;
      try {
        ({ project, run } = options.store.getRun(projectId, runId));
        rollbackRun = structuredClone(run);
        prevProjectUpdatedAt = project.updatedAt;
        const now = new Date().toISOString();
        item.mutate(run, now);
        run.updatedAt = now;
        project.updatedAt = now;
        await options.store.save(project);
      } catch (err) {
        if (run && rollbackRun) {
          for (const key of Object.keys(run)) delete run[key];
          Object.assign(run, rollbackRun);
        }
        if (project && prevProjectUpdatedAt !== null) project.updatedAt = prevProjectUpdatedAt;
        if (err?.status === 404) return;
        console.error('[agentic-delivery] persist mutation error:', err?.message || err);
        throw err;
      }
    });
    item.promise = next;
    const settled = next.catch(() => null);
    projectSaveQueues.set(projectKey, settled);
    persistQueues.set(runId, settled);
    return next;
  };

  const persistRunState = (projectId, runId, patch, extra = null) => applyRunMutation(projectId, runId, (run, now) => {
    run.status = resolveRunStatusFromPatch(patch.status);
    run.automaticDelivery = {
      ...(run.automaticDelivery ?? {}),
      engine: 'agentic',
      ...patch,
      updatedAt: now,
    };
    if (typeof extra === 'function') extra(run, now);
  });

  const readVerifiedArchive = async run => {
    const ad = run.automaticDelivery;
    if (!canDownloadDelivery(run) || !await storedEvidenceAvailable(run, options.store)) {
      throw Object.assign(new Error('该交付尚未通过完整验收与干净目录复验，不能预览、查清单或导出源码。'), { status: 409 });
    }
    const paths = archivePaths(run.id);
    const info = await lstat(paths.zip).catch(() => null);
    if (!info || !info.isFile()) {
      throw Object.assign(new Error('交付源码包不存在。'), { status: 404 });
    }
    const bytes = await readFile(paths.zip);
    if (hash(bytes) !== ad.delivery.sha256) {
      throw Object.assign(new Error('交付源码包校验和与记录不一致。'), { status: 409 });
    }
    const { archiveHash, entries } = readWebArchiveEntries(bytes);
    if (archiveHash !== ad.delivery.sha256) {
      throw Object.assign(new Error('交付源码包摘要校验失败。'), { status: 409 });
    }
    return { bytes, archiveHash, entries };
  };

  const emitSse = (projectId, runId, eventType, nodeId, data = {}) => {
    options.sseBroker?.publish({ projectId, runId, nodeId, eventType, data, actor: 'agentic-delivery' });
  };

  return {
    store: options.store,
    memoryStore: options.memoryStore ?? null,
    runDelivery: options.runDelivery,
    get executable() {
      if (executable) executable = controllerSandbox(executable);
      return executable;
    },
    useSandbox: options.useSandbox ?? Boolean(executable),
    startRuntime,
    launchBrowser: options.launchBrowser,
    runTests: options.runTests ?? null,
    runBrowser: options.runBrowser ?? true,
    verifyArchive: options.verifyArchive ?? true,
    coldStartCheck: options.coldStartCheck ?? Boolean(executable),
    budget: options.budget,
    deliveriesDir,
    scratchWorkDir,
    activeRuns,
    verifyingRuns: new Set(),
    inFlightTasks,
    pausedRuns,
    persistQueues,
    previews,
    resolveLlm,
    archivePaths,
    applyRunMutation,
    persistRunState,
    readVerifiedArchive,
    emitSse,
  };
}

import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readWebArchiveEntries } from '../../runtime/web-archive.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { createAgenticLlm } from '../llm.mjs';
import { isArchiveVerificationPassed } from './archive.mjs';
import { createAgenticPreviewManager } from './preview.mjs';
import { deliveryRoutingSnapshot } from '../complexity-router.mjs';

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
 * @property {boolean} [coldStartCheck]
 * @property {Object} [budget]
 */

function resolveRunStatusFromPatch(status) {
  if (status === 'completed') return 'completed';
  if (status === 'awaiting_prd_approval') return 'awaiting_prd_approval';
  if (status === 'awaiting_human') return 'awaiting_human';
  if (status === 'failed' || status === 'stopped') return 'failed';
  return 'running';
}

export function appendEvent(run, { level = 'info', stageId = null, message, time = new Date().toISOString() }) {
  if (!message) return;
  if (!Array.isArray(run.events)) run.events = [];
  const last = run.events.at(-1);
  if (last && last.stageId === stageId && last.message === message) return;
  run.events.push({
    sequence: run.events.length + 1,
    time,
    level,
    stageId,
    message,
  });
}

/**
 * Create shared mutable service state and persistence helpers for delivery sub-modules.
 * @param {DeliveryServiceOptions} [options]
 */
export function createServiceState(options = {}) {
  const executable = options.executable === undefined ? defaultSandboxExecutable() : options.executable;
  const startRuntime = options.startRuntime ?? startWebRuntime;
  const deliveriesDir = path.join(path.resolve(options.dataDir), 'agentic-deliveries');
  const scratchWorkDir = path.join(os.tmpdir(), 'taskflow-agentic-work');
  const activeRuns = new Map();
  const inFlightTasks = new Set();
  const pausedRuns = new Set();
  const persistQueues = new Map();
  const previews = createAgenticPreviewManager({ scratchWorkDir, executable, startRuntime });

  const resolveLlm = role => {
    if (options.llmForRole) return options.llmForRole(role);
    // Repair is an internal role. Reuse the configured coding provider without
    // changing the persisted role registry or the role on model receipts.
    const config = options.agentSettings?.resolve(role === 'repair' ? 'coding' : role);
    return createAgenticLlm({ config });
  };

  const archivePaths = runId => ({
    dir: path.join(deliveriesDir, runId),
    zip: path.join(deliveriesDir, runId, 'delivery.zip'),
    report: path.join(deliveriesDir, runId, 'report.json'),
    prdCheckpoint: path.join(deliveriesDir, runId, 'prd-checkpoint.json'),
    gateCheckpoint: path.join(deliveriesDir, runId, 'greenfield-gate-checkpoint.json'),
  });

  const applyRunMutation = (projectId, runId, mutate) => {
    const prev = persistQueues.get(runId) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        const { project, run } = options.store.getRun(projectId, runId);
        const now = new Date().toISOString();
        mutate(run, now);
        run.updatedAt = now;
        project.updatedAt = now;
        await options.store.save(project);
      } catch (err) {
        if (err?.status && err.status !== 404) {
          console.error('[agentic-delivery] persist mutation error:', err.message);
        }
      }
    });
    persistQueues.set(runId, next.catch(() => null));
    return next;
  };

  const persistRunState = (projectId, runId, patch, extra = null) => applyRunMutation(projectId, runId, (run, now) => {
    Object.assign(run, deliveryRoutingSnapshot(patch));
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
    if (!ad || ad.status !== 'completed' || !ad.delivery?.sha256
      || (ad.releaseVerification && !isArchiveVerificationPassed(ad.releaseVerification))) {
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
    runDelivery: options.runDelivery,
    executable,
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

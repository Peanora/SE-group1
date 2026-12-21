#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAutomationHub } from '../lib/integrations/automation-hub.mjs';
import { openMergeQueueStore } from '../lib/agentic/workflow/merge-queue.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * Lightweight headless background daemon mounting existing Taskflow automation &
 * merge-queue stores without duplicating workflow engine logic.
 * @param {any} [options]
 */
export function startTaskflowDaemon(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(ROOT, '..', 'data'));
  const pollIntervalMs = Math.max(1000, Number(options.pollIntervalMs || process.env.TASKFLOW_DAEMON_POLL_MS || 15_000));
  const automationHub = options.automationHub || openAutomationHub(path.join(dataDir, 'automation.sqlite'));
  const mergeQueue = options.mergeQueue || openMergeQueueStore(path.join(dataDir, 'merge-queue.sqlite'));
  let running = true;
  let timer = null;

  async function tick() {
    if (!running) return { schedules: [], queuedMerges: 0 };
    const schedules = automationHub.tickSchedules();
    const queuedMerges = mergeQueue.list({ status: 'queued' }).length;
    options.onTick?.({ schedules, queuedMerges, at: new Date().toISOString() });
    return { schedules, queuedMerges };
  }

  function start() {
    void tick();
    timer = setInterval(() => {
      void tick();
    }, pollIntervalMs);
    timer.unref?.();
    return { tick, stop };
  }

  function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (!options.automationHub) automationHub.close();
    if (!options.mergeQueue) mergeQueue.close();
  }

  return { start, tick, stop, automationHub, mergeQueue };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const daemon = startTaskflowDaemon({
    onTick: info => {
      console.log(`[taskflow-daemon] ${info.at} schedules=${info.schedules.length} queuedMerges=${info.queuedMerges}`);
    },
  });
  daemon.start();
  const shutdown = () => {
    daemon.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

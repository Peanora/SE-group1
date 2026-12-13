import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { controllerSandbox } from './controller-sandbox.mjs';
import { GENERATED_DELIVERY_DOC_PATHS } from './archive.mjs';

export function createAgenticPreviewManager({
  scratchWorkDir,
  executable = defaultSandboxExecutable(),
  startRuntime = startWebRuntime,
  sessionTimeoutMs = 600_000,
} = {}) {
  const activePreviews = new Map();

  const serialize = runId => {
    const entry = activePreviews.get(runId);
    if (!entry) return { active: false, url: null, startedAt: null, candidateCommit: null, archiveHash: null };
    return {
      active: true,
      url: entry.url,
      startedAt: entry.startedAt,
      candidateCommit: entry.candidateCommit,
      archiveHash: entry.archiveHash,
    };
  };

  const stop = async runId => {
    const entry = activePreviews.get(runId);
    if (!entry) return { active: false, url: null, runId };
    activePreviews.delete(runId);
    if (entry.timer) clearTimeout(entry.timer);
    try { await entry.runtime.stop(); } catch { /* ignore */ }
    await rm(entry.unpackDir, { recursive: true, force: true }).catch(() => {});
    return { active: false, url: null, runId };
  };

  const start = async ({ run, archiveHash, entries }) => {
    const existing = activePreviews.get(run.id);
    if (existing) return serialize(run.id);

    const shell = await getWebShellFiles();
    const shellPaths = new Set(shell.map(file => file.path));
    const candidateFiles = validateWebDeliverySources(
      [...entries]
        .filter(([name]) => !name.startsWith('delivery/') && !GENERATED_DELIVERY_DOC_PATHS.has(name) && !shellPaths.has(name))
        .map(([name, file]) => ({ path: name, content: file.content })),
    );
    await mkdir(scratchWorkDir, { recursive: true, mode: 0o700 });
    const canonicalRoot = await realpath(scratchWorkDir);
    const unpackDir = await mkdtemp(path.join(canonicalRoot, 'agentic-preview-'));
    const workspace = path.join(unpackDir, 'project');
    try {
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      await installWebShell({ workspace });
      await applyProjectFiles({ workspace, files: candidateFiles });
      await verifyWebShell({ workspace });
      const runtime = await startRuntime({
        workspace,
        executable: controllerSandbox(executable),
        timeoutMs: sessionTimeoutMs,
        requestTimeoutMs: 12_000,
      });
      const startedAt = new Date().toISOString();
      const timer = setTimeout(() => { void stop(run.id); }, sessionTimeoutMs);
      timer.unref?.();
      const entry = {
        runId: run.id,
        url: runtime.url,
        startedAt,
        candidateCommit: run.automaticDelivery?.delivery?.candidateCommit ?? null,
        archiveHash,
        runtime,
        unpackDir,
        timer,
      };
      activePreviews.set(run.id, entry);
      runtime.done?.finally(() => {
        if (activePreviews.get(run.id) === entry) {
          activePreviews.delete(run.id);
          if (entry.timer) clearTimeout(entry.timer);
          void rm(unpackDir, { recursive: true, force: true }).catch(() => {});
        }
      });
      return serialize(run.id);
    } catch (cause) {
      await rm(unpackDir, { recursive: true, force: true }).catch(() => {});
      throw cause;
    }
  };

  const stopAll = async () => {
    await Promise.allSettled([...activePreviews.keys()].map(runId => stop(runId)));
  };

  return { start, stop, serialize, stopAll };
}

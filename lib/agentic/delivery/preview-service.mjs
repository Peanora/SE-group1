import { lstat, mkdir, readFile } from 'node:fs/promises';
import { getWebShellFiles } from '../../runtime/web-delivery.mjs';
import { updateStageStatus } from '../planning.mjs';
import { GENERATED_DELIVERY_DOC_PATHS, formatArchiveVerificationFailure, isArchiveVerificationPassed, verifyAgenticDeliveryArchive } from './archive.mjs';
import { appendEvent, hash } from './service-state.mjs';

async function loadArchiveBytes(state, run, expectedSha256) {
  const paths = state.archivePaths(run.id);
  const info = await lstat(paths.zip).catch(() => null);
  if (!info || !info.isFile()) {
    throw Object.assign(new Error('交付源码包不存在。'), { status: 404 });
  }
  const bytes = await readFile(paths.zip);
  if (hash(bytes) !== expectedSha256) {
    throw Object.assign(new Error('交付源码包校验和与记录不一致。'), { status: 409 });
  }
  return bytes;
}

async function persistArchiveReverifyOutcome(state, projectId, runId, rv) {
  if (isArchiveVerificationPassed(rv)) {
    await state.persistRunState(projectId, runId, {
      status: 'completed',
      phase: 'completed',
      releaseVerification: rv,
      error: null,
    }, (targetRun, ts) => {
      updateStageStatus(targetRun.stages, 'export', 'succeeded', ts);
      appendEvent(targetRun, {
        level: 'success',
        stageId: 'export',
        message: `干净目录 ZIP 重新复验通过（0 新增模型调用${rv.coldStartSkipped ? '，冷启动已跳过' : ''}），已放行正式源码下载。`,
        time: ts,
      });
    });
    return;
  }
  const failureMsg = formatArchiveVerificationFailure(rv);
  await state.persistRunState(projectId, runId, {
    status: 'failed',
    phase: 'verifying_archive',
    releaseVerification: rv,
    error: failureMsg,
  }, (targetRun, ts) => {
    updateStageStatus(targetRun.stages, 'export', 'failed', ts, failureMsg);
    appendEvent(targetRun, {
      level: 'error',
      stageId: 'export',
      message: failureMsg,
      time: ts,
    });
  });
}

/**
 * Create archive download, verification, manifest inspection, and live preview handlers.
 * @param {Object} state
 */
export function createPreviewAndArchiveHandlers(state) {
  return {
    async download(_project, run) {
      const ad = run.automaticDelivery;
      if (!ad || ad.status !== 'completed' || !ad.delivery?.sha256
        || (ad.releaseVerification && !isArchiveVerificationPassed(ad.releaseVerification))) {
        throw Object.assign(new Error('该交付尚未通过完整验收与干净目录复验，不能下载正式源码包。'), { status: 409 });
      }
      const bytes = await loadArchiveBytes(state, run, ad.delivery.sha256);
      return {
        filename: ad.delivery.filename || `delivery-${run.id.slice(0, 8)}.zip`,
        bytes,
        sha256: ad.delivery.sha256,
      };
    },

    async verifyArchive(project, run) {
      const ad = run.automaticDelivery;
      const retryable = Boolean(
        ad && ad.delivery?.sha256
        && (ad.status === 'completed' || (ad.status === 'failed' && ad.phase === 'verifying_archive')),
      );
      if (!retryable) {
        throw Object.assign(new Error('该运行没有可复验的已封存源码包。'), { status: 409 });
      }
      const bytes = await loadArchiveBytes(state, run, ad.delivery.sha256);
      await mkdir(state.scratchWorkDir, { recursive: true, mode: 0o700 });
      const rv = await verifyAgenticDeliveryArchive({
        zipBytes: bytes,
        expectedSha256: ad.delivery.sha256,
        outputDir: state.scratchWorkDir,
        executable: state.executable,
        startRuntime: state.startRuntime,
        launchBrowser: state.launchBrowser,
        runBrowser: state.runBrowser,
        coldStartCheck: state.coldStartCheck,
      });
      const projectId = project?.id ?? run.projectId;
      if (projectId && ad.status === 'failed' && ad.phase === 'verifying_archive') {
        await persistArchiveReverifyOutcome(state, projectId, run.id, rv);
      }
      return rv;
    },

    async manifest(_project, run) {
      const { archiveHash, entries } = await state.readVerifiedArchive(run);
      const shell = await getWebShellFiles();
      const shellPaths = new Set(shell.map(file => file.path));
      const files = [];
      const counts = { source: 0, runtime: 0, delivery: 0 };
      let totalBytes = 0;
      for (const [entryPath, entry] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
        const category = entryPath.startsWith('delivery/') || GENERATED_DELIVERY_DOC_PATHS.has(entryPath)
          ? 'delivery'
          : (shellPaths.has(entryPath) ? 'runtime' : 'source');
        const bytes = Buffer.byteLength(entry.content, 'utf8');
        counts[category] += 1;
        totalBytes += bytes;
        files.push({ path: entryPath, bytes, sha256: hash(entry.content), category });
      }
      return {
        archiveHash,
        sourceHash: run.automaticDelivery?.delivery?.sourceHash ?? '',
        totalFiles: files.length,
        totalBytes,
        counts,
        files,
        verifyCommand: `POST /api/projects/${run.projectId}/runs/${run.id}/automatic-delivery/verify-archive`,
      };
    },

    async readArchiveFile(_project, run, filePath) {
      if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('..') || filePath.startsWith('/')) {
        throw Object.assign(new Error('无效的交付包文件路径。'), { status: 400 });
      }
      const { entries } = await state.readVerifiedArchive(run);
      const entry = entries.get(filePath.trim());
      if (!entry) {
        throw Object.assign(new Error(`交付包中不存在文件：${filePath}`), { status: 404 });
      }
      return {
        path: filePath.trim(),
        content: entry.content,
        bytes: Buffer.byteLength(entry.content, 'utf8'),
      };
    },

    async startPreview(_project, run) {
      const { archiveHash, entries } = await state.readVerifiedArchive(run);
      return state.previews.start({ run, archiveHash, entries });
    },

    async stopPreview(_project, run) {
      return state.previews.stop(run.id);
    },
  };
}

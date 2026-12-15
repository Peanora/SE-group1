import { canDownloadDelivery, hasVerifiedArchive, releaseBlocker } from './release-policy.mjs';
import { createPipelineTracer } from '../context.mjs';
import { evaluateReleasePrerequisites } from '../workflow/node-registry.mjs';
import { storedEvidenceAvailable } from '../workflow/evidence-policy.mjs';
import { buildRunFactLedger } from '../fact-store.mjs';
import {
  buildDeliverySummary,
  buildIntegrationTestReport,
  buildReleaseReceipt,
  projectVerificationAppendix,
} from '../reports.mjs';
import { isVersionMismatched } from '../reports/matrix-verification.mjs';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { getWebShellFiles } from '../../runtime/web-delivery.mjs';
import { updateStageStatus } from '../planning.mjs';
import { formatArchiveVerificationFailure, isPlatformDeliveryFile, verifyAgenticDeliveryArchive } from './archive.mjs';
import { appendEvent, hash, jsonPretty } from './service-state.mjs';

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

async function reverify(state, project, run) {
  const ad = run.automaticDelivery;
  if (!await storedEvidenceAvailable(run, state.store)) {
    throw Object.assign(new Error('节点验收文件缺失或内容已变化，无法复验交付包。'), { status: 409 });
  }
  const bytes = await loadArchiveBytes(state, run, ad.delivery.sha256);
  await mkdir(state.scratchWorkDir, { recursive: true, mode: 0o700 });
  const tracer = createPipelineTracer({ initialNodeTraces: run.nodeTraces, initialArtifacts: run.artifacts,
    evidenceScope: run.nodeEvidenceVersion ? { runId: run.id, graph: run.workflowGraph, mode: 'greenfield',
      requirementsHash: run.nodeTraces?.intake?.evidence?.requirementsHash ?? '',
      gateApprovals: run.gateApprovals } : null });
  tracer.startNode('release', {
    summary: '复验已封存的 ZIP，在空目录重新执行冷启动、接口与浏览器测试。',
    inputContext: { candidateCommit: ad.delivery.candidateCommit, sourceHash: ad.delivery.sourceHash, archiveHash: ad.delivery.sha256 },
  });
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
  if (projectId) await persistArchiveReverifyOutcome(state, projectId, run, rv, tracer);
  return rv;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolveDeliveryCandidateVersion(delivery, releaseVerification) {
  const candidateCommit = nonEmptyString(delivery?.candidateCommit)
    ?? nonEmptyString(delivery?.manifest?.candidateCommit)
    ?? nonEmptyString(releaseVerification?.candidateCommit);
  const sourceHash = nonEmptyString(delivery?.sourceHash)
    ?? nonEmptyString(delivery?.manifest?.sourceHash)
    ?? nonEmptyString(releaseVerification?.sourceHash);
  return { candidateCommit, sourceHash };
}

function hasDeliveryManifestMismatch(delivery, candidateVersion) {
  return isVersionMismatched(delivery?.manifest, candidateVersion.candidateCommit, candidateVersion.sourceHash);
}

async function refreshStoredReport(state, run, result) {
  const path = state.archivePaths(run.id).report;
  const source = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null; // Legacy runs did not always produce a standalone report.
  });
  if (!source) return;
  const prior = JSON.parse(source);
  const deliveryVersion = resolveDeliveryCandidateVersion(run.automaticDelivery?.delivery, null);
  if (
    (prior.runId && prior.runId !== run.id)
    || prior.delivery?.sha256 !== run.automaticDelivery.delivery.sha256
    || isVersionMismatched(prior.delivery, deliveryVersion.candidateCommit, deliveryVersion.sourceHash)
  ) {
    throw Object.assign(new Error('交付记录与复验版本不匹配，无法更新归档报告。'), { status: 409 });
  }
  const tmp = path + '.verify.tmp';
  await writeFile(tmp, jsonPretty({ ...prior, ...result }), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, path);
}

function formatReverifyOutcomeMessage(passed, rv, report, manifestMismatch) {
  if (passed) return '干净目录与全部交付条件重新验证通过，可下载源码。未调用模型。';
  if (rv.status !== 'checks_passed') return formatArchiveVerificationFailure(rv);
  if (manifestMismatch) return '交付包清单版本与交付记录不一致，已拦截放行。';
  if (report.versionAligned === false) {
    return `${releaseBlocker(report)} 当前候选版本与验收轮次或需求追踪矩阵版本不一致。`;
  }
  return releaseBlocker(report);
}

async function resolveArtifactMarkdown(state, artifacts, name) {
  const found = (Array.isArray(artifacts) ? artifacts : []).find(item => item?.name === name && !item.versionOf);
  if (!found) return '';
  if (typeof found.content === 'string') return found.content;
  if (typeof state.store?.readArtifactContent === 'function') {
    return (await state.store.readArtifactContent(found)) || '';
  }
  return '';
}

function applyReverifiedArtifacts(target, ts, ctx) {
  const { tracer, ad, rv, patch, passed, message, markdown, report, rtmMarkdown, hadAppendixB, title, receipt } = ctx;
  target.integrationReport = report;
  target.releaseReceipt = receipt;
  if (target.nodeEvidenceVersion && rtmMarkdown) {
    tracer.registerArtifact({ nodeId: 'release', name: 'rtm-matrix.md', title: '全链路需求追踪矩阵（RTM）',
      stageId: 'export', content: rtmMarkdown });
  }
  tracer.registerArtifact({
    nodeId: 'release', stageId: 'export', name: 'integration-test-report.md',
    title: '集成测试报告（4 层验收）', content: markdown,
  });
  if (hadAppendixB || rtmMarkdown) {
    tracer.registerArtifact({
      nodeId: 'release', stageId: 'export', name: 'appendix-verification-rtm.md',
      title: '附录 B · 需求追踪矩阵与四层验收明细', kind: 'markdown', tier: 'appendix',
      content: projectVerificationAppendix({ title, rtmMarkdown, integrationMarkdown: markdown }),
    });
  }
  tracer.registerArtifact({
    nodeId: 'release', stageId: 'export', name: 'RELEASE-RECEIPT.json',
    title: '交付封存与复验终态凭据', kind: 'json', tier: 'evidence',
    content: jsonPretty(receipt),
  });
  tracer.finishNode('release', { status: passed ? 'passed' : 'failed', summary: message,
    proof: { archiveHash: ad.delivery.sha256, checked: passed, attempt: ad.attempts?.at(-1) } });
  const summary = buildDeliverySummary({
    status: patch.status,
    phase: patch.phase,
    error: patch.error,
    executionMode: target.executionMode || 'greenfield',
    spec: target.spec ?? ad.spec,
    rtm: target.rtm,
    integrationReport: report,
    releaseVerification: rv,
    delivery: ad.delivery,
    nodeTraces: tracer.snapshot(),
    artifacts: tracer.listArtifacts(),
    attempts: ad.attempts,
    designReview: target.designReview ?? null,
    usage: ad.usage,
    durationMs: ad.durationMs,
    contextTelemetry: target.contextTelemetry ?? null,
  });
  const { markdown: summaryMd, ...summaryData } = summary;
  target.deliverySummary = summaryData;
  tracer.registerArtifact({
    nodeId: 'release', stageId: 'export', name: 'DELIVERY-SUMMARY.md',
    title: '交付总览报告（1+3 主入口）', tier: 'summary', content: summaryMd,
  });
  target.nodeTraces = tracer.snapshot();
  target.artifacts = tracer.listArtifacts();
  updateStageStatus(target.stages, 'export', passed ? 'succeeded' : 'failed', ts, passed ? null : message);
  appendEvent(target, { level: passed ? 'success' : 'error', stageId: 'export', message, time: ts });
  return {
    ...patch,
    integrationReport: report,
    deliverySummary: summaryData,
    releaseReceipt: receipt,
    nodeTraces: target.nodeTraces,
    artifacts: target.artifacts,
  };
}

const pickDef = (val, fallback = null) => (val === undefined || val === null ? fallback : val);

function syncReverifiedFacts(state, projectId, run, report, rv) {
  const store = state.store;
  if (!store || typeof store.replaceRunFacts !== 'function') return;
  const ad = pickDef(run.automaticDelivery, {});
  const project = typeof store.get === 'function' ? store.get(projectId) : null;
  const source = pickDef(project?.source, {});
  const ledger = buildRunFactLedger({
    projectId,
    runId: run.id,
    requirements: pickDef(source.content, ''),
    meeting: pickDef(ad.meeting),
    spec: pickDef(run.spec, pickDef(ad.spec)),
    taskPlan: run.tasks ? { tasks: run.tasks } : null,
    testPlan: pickDef(run.designReview?.testPlan),
    bugTracker: pickDef(ad.bugTracker, []),
    rtm: pickDef(run.rtm),
    integrationReport: report,
    releaseVerification: rv,
    delivery: pickDef(ad.delivery),
  });
  store.replaceRunFacts(projectId, run.id, ledger.facts);
}

function archiveRecheckDecision(run, report, rv, manifestMismatch) {
  const blockers = run.nodeEvidenceVersion ? evaluateReleasePrerequisites(run).blockers : [];
  const passed = !blockers.length && !manifestMismatch && report.overallPassed
    && hasVerifiedArchive(run.automaticDelivery.delivery, rv, run.appProfile);
  const message = blockers.join(' ') || formatReverifyOutcomeMessage(passed, rv, report, manifestMismatch);
  return { passed, message };
}

async function persistArchiveReverifyOutcome(state, projectId, run, rv, tracer) {
  const ad = run.automaticDelivery;
  const candidateVersion = resolveDeliveryCandidateVersion(ad.delivery, rv);
  const manifestMismatch = hasDeliveryManifestMismatch(ad.delivery, candidateVersion);
  const { markdown, ...report } = buildIntegrationTestReport({
    spec: run.spec ?? ad.spec,
    attempts: ad.attempts,
    testPlan: run.designReview?.testPlan,
    rtm: run.rtm,
    candidateCommit: candidateVersion.candidateCommit,
    sourceHash: candidateVersion.sourceHash,
    releaseVerification: rv,
  });
  const { passed, message } = archiveRecheckDecision(run, report, rv, manifestMismatch);
  const patch = {
    status: passed ? 'completed' : 'failed',
    phase: passed ? 'completed' : (rv.status === 'checks_passed' ? 'quality_gate' : 'verifying_archive'),
    releaseVerification: rv,
    error: passed ? null : message,
  };
  const rtmMarkdown = await resolveArtifactMarkdown(state, run.artifacts, 'rtm-matrix.md');
  const hadAppendixB = (run.artifacts || []).some(a => a?.name === 'appendix-verification-rtm.md' && !a.versionOf);
  const title = (run.spec ?? ad.spec)?.title || 'Web 应用';
  const receipt = buildReleaseReceipt({
    projectId, runId: run.id, executionMode: run.executionMode || 'greenfield',
    status: patch.status, phase: patch.phase, passed,
    candidateCommit: candidateVersion.candidateCommit, sourceHash: candidateVersion.sourceHash,
    delivery: ad.delivery, releaseVerification: rv, integrationReport: report, error: patch.error, reverified: true,
  });
  let update;
  await state.persistRunState(projectId, run.id, patch, (target, ts) => {
    update = applyReverifiedArtifacts(target, ts, {
      tracer, ad, rv, patch, passed, message, markdown, report, rtmMarkdown, hadAppendixB, title, receipt,
    });
  });
  syncReverifiedFacts(state, projectId, run, report, rv);
  if (update) await refreshStoredReport(state, run, update);
}

/**
 * Create archive download, verification, manifest inspection, and live preview handlers.
 * @param {Object} state
 */
export function createPreviewAndArchiveHandlers(state) {
  return {
    async download(_project, run) {
      const ad = run.automaticDelivery;
      if (!canDownloadDelivery(run) || !await storedEvidenceAvailable(run, state.store)) {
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
      // Some archive-only callers track busy IDs in a Set, without a task promise.
      const active = state.activeRuns.get?.(run.id);
      if (active?.settling) await active.promise;
      const ad = run.automaticDelivery;
      const retryable = Boolean(
        ad && ad.delivery?.sha256
        && (ad.status === 'completed' || (ad.status === 'failed' && ad.phase === 'verifying_archive')),
      );
      if (!retryable) {
        throw Object.assign(new Error('该运行没有可复验的已封存源码包。'), { status: 409 });
      }
      if (state.verifyingRuns.has(run.id) || state.activeRuns.has(run.id)) {
        throw Object.assign(new Error('该版本已有运行或复验任务。'), { status: 409 });
      }
      state.verifyingRuns.add(run.id);
      try {
        return await reverify(state, project, run);
      } finally {
        state.verifyingRuns.delete(run.id);
      }
    },

    async manifest(_project, run) {
      const { archiveHash, entries } = await state.readVerifiedArchive(run);
      const shell = await getWebShellFiles();
      const shellPaths = new Set(shell.map(file => file.path));
      const files = [];
      const counts = { source: 0, runtime: 0, delivery: 0 };
      let totalBytes = 0;
      for (const [entryPath, entry] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
        const category = isPlatformDeliveryFile(entryPath)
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

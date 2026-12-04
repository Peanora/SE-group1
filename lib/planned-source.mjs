import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { PLANNED_TASK_LIMIT, PLANNED_TASK_MODEL_CALL_LIMIT } from '../public/planned-task-limits.js';
import { runProcess, minimalEnv } from './managed-process.mjs';
import { readProjectFiles, validateProjectFiles } from './project-files.mjs';
import { getWebShellFiles, verifyWebShell } from './web-delivery.mjs';
import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { validateProjectReviewResponse, decodeProjectReviewResponseV2, getProjectReviewResponseFeedback, projectReviewEvidenceOrigin, projectReviewPolicy, PROJECT_REVIEW_HISTORY_LIMIT, PROJECT_REVIEW_HISTORY_VERSION } from './project-review-model.mjs';
import { mergePlannedReviewHistory, reconcilePlannedReviewIssues } from './planned-review-issues.mjs';
import { resolveReviewIssueOwner } from './planned-review-ownership.mjs';
import { decodeProjectCodeResponse } from './project-code-model.mjs';
import { canonicalJSON } from './verification-contract.mjs';
import { retryReviewEvidenceHash, validTaskRepairAdvice } from './planned-retry-sources.mjs';
import { normalizeMigrationPlan } from './planned-migration-contract.mjs';

// A task can contribute a candidate and a merge. Additional attempts stay within
// the model budget, and the prior depth allowance leaves room for older sources.
export const PLANNED_SOURCE_HISTORY_DEPTH = 16 + Math.max(2 * PLANNED_TASK_LIMIT, PLANNED_TASK_MODEL_CALL_LIMIT);
export const PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS = 180000;

const MAX_INSPECTION_MEMO_ENTRIES = 128;
const sourceBindingKeys = ['projectId', 'specRevision', 'planRevision'];
const sources = new WeakMap(), HASH = /^[a-f0-9]{64}$/u, COMMIT = /^[a-f0-9]{40}$/u;
const candidateBaseHashes = new WeakMap();
const candidateBaseSourceHashes = new WeakMap();
const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const sourceHash = files => digest(validateProjectFiles(files));
const normalizedUsage = usage => Object.fromEntries(['inputTokens', 'outputTokens'].map(key => [key, Number.isSafeInteger(usage?.[key]) && usage[key] >= 0 ? usage[key] : null]));
const notDispatched = call => call.dispatched === false && call.requestState === 'not_dispatched' && call.terminationConfirmed === true
  && call.receiptConfirmed === false && call.usage?.inputTokens === 0 && call.usage?.outputTokens === 0
  && ['receiptHash', 'receiptPath', 'model', 'finishReason', 'proposalRejection'].every(key => !Object.hasOwn(call, key));
const need = value => { if (!value) throw new Error('原代码来源、Git对象、回执或历史义务无法完整核对。'); };
const samePath = (a, b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

function hasRepairEvidence(version, record) {
  const bound = binding => binding?.candidateCommit === version.commit && binding.sourceHash === version.sourceHash
    && [...sourceBindingKeys, 'runId', 'taskId', 'attemptId', 'manifestHash'].every(key => binding[key] === record[key]);
  const completed = report => report?.terminationConfirmed === true && report.manifestHash === record.manifestHash
    && report.sourceHash === version.sourceHash && bound(report.binding);
  const failed = report => completed(report) && report.status === 'failed'
    && report.checks.some(check => check.passed === false && typeof check.actual === 'string' && !check.actual.includes('未执行'));
  const { selfCheck, acceptance } = version;
  if (failed(selfCheck) || failed(acceptance?.test) || failed(acceptance?.browser)) return true;
  if (completed(selfCheck) && selfCheck.status === 'error' && selfCheck.startupDiagnostic?.phase === 'startup'
    && selfCheck.checks.some(check => check.id === 'SYS_START' && check.passed === false && check.executed === true)) return true;
  return acceptance?.status === 'changes_requested' && completed(acceptance.test) && acceptance.test.status === 'passed'
    && completed(acceptance.browser) && acceptance.browser.status === 'passed' && acceptance.review?.status === 'completed' && bound(acceptance.review.binding)
    && acceptance.issues.some(issue => issue.severity === 'blocking' && issue.status === 'open');
}

export async function assertTaskMergeRebase(git, { baseCommit, candidateBaseCommit, candidateCommit, writablePaths }) {
  need((await git(['merge-base', '--all', baseCommit, candidateCommit])).trim() === candidateBaseCommit);
  // Check the integration history as well as the endpoint tree, so an intervening edit followed by a revert is still a write conflict.
  need(!(await git(['--literal-pathspecs', 'rev-list', '--first-parent', '-1', `${candidateBaseCommit}..${baseCommit}`, '--', ...writablePaths])).trim());
  const changed = (await git(['diff', '--name-only', '--no-renames', '-z', candidateBaseCommit, candidateCommit])).split('\0').filter(Boolean);
  const writable = new Set(writablePaths);
  need(changed.every(file => writable.has(file)));
}

export async function assertTaskMergeTree(git, { baseCommit, candidateCommit, mergedCommit, writablePaths }) {
  const writable = new Set(writablePaths);
  const changed = (await git(['diff', '--name-only', '--no-renames', '-z', baseCommit, mergedCommit])).split('\0').filter(Boolean);
  need(changed.every(file => writable.has(file)));
  // Inspect the actual Git blobs and modes for the writable paths after the merge.
  const treeAt = commit => git(['--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', commit, '--', ...writablePaths]);
  need(await treeAt(mergedCommit) === await treeAt(candidateCommit));
}

function inside(root, target) { const relative = path.relative(root, target); need(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); }
function workerSourceRoot(root, filename) {
  // Task executors verify their new reports within a specific job directory.
  // A replay may read an older job in the same private execution store only.
  for (let folder = path.dirname(filename); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    const jobs = path.dirname(folder), workers = path.dirname(jobs);
    if (path.basename(jobs) !== 'jobs' || path.basename(workers) !== 'workers' || !/^[A-Za-z0-9_-]{1,128}$/u.test(path.basename(folder))) continue;
    const relativeRoot = path.relative(folder, root);
    if (relativeRoot.startsWith('..') || path.isAbsolute(relativeRoot)) break;
    return path.dirname(workers);
  }
  return root;
}
async function parents(target) {
  for (let current = target;; current = path.dirname(current)) {
    const stat = await lstat(current); need(stat.isDirectory() && !stat.isSymbolicLink() && samePath(await realpath(current), current));
    if (current === path.dirname(current)) return;
  }
}
async function regularFile(filename, maximum) {
  await parents(path.dirname(filename)); const stat = await lstat(filename);
  need(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= maximum && samePath(await realpath(filename), filename));
  const bytes = await readFile(filename); need(bytes.length === stat.size); return bytes;
}
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }

async function projectTreeFiles(git, commit, shellBlobs) {
  need(COMMIT.test(commit));
  const entries = (await git(['ls-tree', '-rz', '--full-tree', commit])).split('\0').filter(Boolean);
  const files = [], seenShell = new Set();
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/su.exec(entry);
    need(match);
    const [, , oid, filePath] = match;
    if (shellBlobs?.has(filePath)) {
      need(oid === shellBlobs.get(filePath));
      seenShell.add(filePath);
      continue;
    }
    try {
      validateProjectFiles([{ path: filePath, content: '' }]);
    } catch (error) {
      if (shellBlobs) throw error;
      continue;
    }
    files.push({ path: filePath, oid });
  }
  if (shellBlobs) need(seenShell.size === shellBlobs.size);
  if (!files.length) return [];
  validateProjectFiles(files.map(file => ({ path: file.path, content: '' })));

  const ids = new Set(files.map(file => file.oid)), contentById = new Map();
  // The normal 2 MiB source limit still applies. Allow bounded space for Git's frame headers.
  const output = Buffer.from(await git(['cat-file', '--batch'], {
    input: [...ids].join('\n') + '\n', maxOutputBytes: 2 * 1024 * 1024 + 8192,
  }), 'utf8');
  let offset = 0;
  for (const oid of ids) {
    const newline = output.indexOf(10, offset);
    need(newline >= offset && newline - offset <= 64);
    const match = /^([a-f0-9]{40}) blob (0|[1-9]\d{0,5})$/u.exec(output.toString('utf8', offset, newline));
    need(match?.[1] === oid);
    const size = Number(match[2]), end = newline + 1 + size;
    need(size <= 128 * 1024 && output[end] === 10);
    const bytes = output.subarray(newline + 1, end);
    need(createHash('sha1').update('blob ' + size + '\0').update(bytes).digest('hex') === oid);
    contentById.set(oid, bytes.toString('utf8'));
    offset = end + 1;
  }
  need(offset === output.length);
  return validateProjectFiles(files.map(file => ({ path: file.path, content: contentById.get(file.oid) })));
}

function inspectedFile(state, filename, hash) {
  state.files ??= new Map(); const key = process.platform === 'win32' ? filename.toLowerCase() : filename;
  if (state.files.has(key)) need(state.files.get(key).hash === hash); else state.files.set(key, { filename, hash });
}
function inspectedWorkspace(state, workspace, commit, treeHash, shellHash, git) {
  const key = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  const prior = state.workspaces.get(key);
  if (prior) need(prior.commit === commit && prior.treeHash === treeHash && prior.shellHash === shellHash);
  else state.workspaces.set(key, { workspace, commit, treeHash, shellHash, git });
}
async function confirmReusedSources(state, signal, deadline) {
  for (const { workspace, commit, treeHash, shellHash, git } of state.workspaces.values()) {
    need(!signal.aborted && Date.now() < deadline);
    await parents(workspace);
    const directory = await lstat(path.join(workspace, '.git'));
    need(directory.isDirectory() && !directory.isSymbolicLink());
    need(samePath((await git(['rev-parse', '--show-toplevel'])).trim(), workspace)
      && (await verifyWebShell({ workspace })).hash === shellHash
      && sourceHash(await readProjectFiles(workspace)) === treeHash
      && (await git(['rev-parse', 'HEAD'])).trim() === commit
      && !(await git(['status', '--porcelain', '--untracked-files=all'])).trim());
  }
  for (const { filename, hash } of state.files.values()) {
    need(!signal.aborted && Date.now() < deadline);
    need(digest(await regularFile(filename, 32 * 1024 * 1024)) === hash);
  }
  need(!signal.aborted && Date.now() < deadline);
}
function sourceHistory(provenance, state) {
  const reports = new Map(), calls = new Map();
  const visit = reference => {
    const filename = path.resolve(reference.sourceReportPath), entry = state.records?.get(filename); need(entry && entry.reportHash === reference.sourceReportHash);
    if (reports.has(filename)) return; need(reports.size < 128);
    const record = entry.record, value = { reportHash: entry.reportHash, executionId: record.id, runId: record.runId, profileId: record.profileId, status: record.status, versions: record.versions ?? [], calls: [] }; reports.set(filename, value);
    for (const call of record.modelCalls ?? []) {
      const id = `${entry.reportHash}:${call.role}:${call.attempt}:${call.id ?? ''}`, item = { sourceReportHash: entry.reportHash, sourceExecutionId: record.id, sourceRunId: record.runId, call };
      if (calls.has(id)) need(canonicalJSON(calls.get(id)) === canonicalJSON(item)); else calls.set(id, item); value.calls.push(id);
    }
    const references = record.profileId === 'planned-task-merge-v1' ? [record.base, record.candidateBase, ...record.sources.map(item => item.provenance)]
      : [record.initialSource, record.evolutionSource?.source, record.sourceReplay, record.reviewContinuation];
    for (const parent of references) if (parent?.sourceReportPath) visit(parent);
  };
  visit(provenance); const modelCalls = [...calls.values()];
  const usage = Object.fromEntries(['inputTokens', 'outputTokens'].map(key => { const sum = modelCalls.some(item => !Number.isSafeInteger(item.call.usage?.[key]) || item.call.usage[key] < 0) ? null : modelCalls.reduce((total, item) => total + item.call.usage[key], 0); return [key, Number.isSafeInteger(sum) ? sum : null]; }));
  const data = { reports: [...reports.values()].sort((a, b) => a.reportHash.localeCompare(b.reportHash)), modelCalls, receiptHashes: [...new Set(modelCalls.flatMap(item => item.call.receiptHash ? [item.call.receiptHash] : []))].sort(), totalModelCalls: modelCalls.filter(item => item.call.kind === 'model' && item.call.dispatched !== false).length, usage };
  return { ...data, historyHash: digest(canonicalJSON(data)) };
}
function evolutionBinding(record) {
  const value = record.evolutionSource, origin = value?.originBinding, target = value?.targetBinding;
  need(value?.version === 1 && value.kind === 'evolution_source_only' && value.reuseValidation === false && HASH.test(record.evolutionSeedHash ?? '') && digest(canonicalJSON(value)) === record.evolutionSeedHash);
  need(!record.initialSource && !record.taskSeed && origin && target && ['projectId', 'runId', 'specRevision', 'planRevision'].every(key => target[key] === record[key]) && origin.projectId === record.projectId && origin.runId !== target.runId);
  need(['sourceRevision', 'specRevision', 'planRevision', 'sourceHash'].every(key => HASH.test(origin[key] ?? '')) && ['sourceRevision', 'inputSnapshotHash', 'inputSchemaHash'].every(key => HASH.test(target[key] ?? '')));
  need(Number.isSafeInteger(origin.sourceGeneration) && origin.sourceGeneration >= 0 && Number.isSafeInteger(target.sourceGeneration) && target.sourceGeneration > origin.sourceGeneration && COMMIT.test(origin.candidateCommit ?? '') && record.baseCommit === origin.candidateCommit);
  need(value.source?.sourceCommit === origin.candidateCommit && value.source.sourceHash === origin.sourceHash && value.source.sourceExecutionId === origin.executionId && value.source.sourceRunId === origin.runId && value.source.projectId === origin.projectId && value.source.specRevision === origin.specRevision && value.source.planRevision === origin.planRevision);
  need(Array.isArray(value.retainedPaths) && HASH.test(value.taskSetHash ?? '') && HASH.test(value.historyHash ?? '') && value.snapshot?.originCommit === origin.candidateCommit && value.snapshot.snapshotHash === target.inputSnapshotHash && value.snapshot.schemaHash === target.inputSchemaHash && HASH.test(value.migration?.revision ?? '') && HASH.test(value.migration?.operationsHash ?? ''));
  const migration = normalizeMigrationPlan(record.evolutionMigration);
  need(canonicalJSON(migration) === canonicalJSON(record.evolutionMigration) && digest(JSON.stringify(migration)) === value.migration.operationsHash && HASH.test(value.inputSchemaMetadataHash ?? '') && digest(canonicalJSON(record.evolutionInputSchema)) === value.inputSchemaMetadataHash);
  return value;
}

/** Read-only controller admission. JSON, ZIP declarations and model-supplied paths do not create this capability. */
export async function inspectPlannedSource(options = {}) {
  return inspectWithDeadline(options);
}

/** Recover only the net task writes from the last receipted candidate in a sealed failed graph. */
export async function inspectInterruptedReferenceFiles({ interruptedWorker, referencePaths, expectedRecord, ...options } = {}) {
  const { assertPlannedWorkerStore } = await import('./planned-worker-store.mjs');
  const store = assertPlannedWorkerStore(interruptedWorker?.store), jobId = interruptedWorker.jobId;
  const outcome = store.interruptedOutcome(jobId);
  const { graph, body } = outcome ?? {};
  need(body?.purpose === 'taskflow/verified-local-interruption/v1' && body.jobId === jobId && Array.isArray(body.unknownCallIds) && body.unknownCallIds.length === 1
    && graph?.profileId === 'planned-task-run-v1' && graph.status === 'failed' && graph.terminationConfirmed === true
    && body.graphHash === digest(canonicalJSON(graph)) && expectedRecord);
  const rows = graph.tasks.filter(item => item.id === expectedRecord.taskId);
  need(rows.length === 1 && rows[0].status === 'failed');
  const task = rows[0], record = task.record;
  need(record?.profileId === 'planned-web-v1' && canonicalJSON(record) === canonicalJSON(expectedRecord)
    && [...sourceBindingKeys, 'runId'].every(key => typeof record[key] === 'string' && record[key] === options.binding?.[key] && record[key] === graph[key])
    && record.taskExecution?.integration === false && record.taskExecution.taskId === task.id && record.taskId === task.id
    && record.taskExecution.attemptId === record.attemptId && record.attemptId === task.attemptId
    && task.candidateCommit === record.candidateCommit && record.status === 'failed' && record.terminationConfirmed === true
    && samePath(record.reportPath, options.reportPath));
  inside(store.jobDirectory(jobId, { create: false }), path.resolve(options.reportPath));
  const paths = names => validateProjectFiles(names.map(path => ({ path, content: '' }))).map(file => file.path);
  const writable = paths(referencePaths);
  need(writable.length > 0 && canonicalJSON(writable) === canonicalJSON(paths(task.writePaths))
    && canonicalJSON(writable) === canonicalJSON(paths(record.writablePaths)) && writable.every(name => options.writablePaths.includes(name)));
  const version = record.versions.at(-1), tail = record.modelCalls.at(-1);
  need(version && hasRepairEvidence(version, record) && version.commit === record.candidateCommit
    && tail?.id === body.unknownCallIds[0] && typeof tail.id === 'string' && tail.kind === 'model' && tail.role === 'coding'
    && tail.attempt === version.attempt + 1 && tail.candidateCommit === null && tail.inputSourceHash === version.sourceHash
    && tail.dispatched === true && tail.requestState === 'completed' && tail.terminationConfirmed === true
    && tail.errorCode === 'receipt_failed' && tail.receiptConfirmed === false
    && tail.usage?.inputTokens === null && tail.usage?.outputTokens === null
    && ['receiptHash', 'receiptPath', 'finishReason', 'model', 'proposalRejection'].every(key => !Object.hasOwn(tail, key))
    && record.modelCalls.slice(0, -1).every(call => call.id !== tail.id && call.receiptConfirmed === true && call.terminationConfirmed === true)
    && record.versions.every(item => item.attempt < tail.attempt));
  const allCalls = graph.modelCalls;
  need(Array.isArray(allCalls) && allCalls.length > 0 && canonicalJSON(allCalls.at(-1)) === canonicalJSON(tail)
    && allCalls.slice(0, -1).every(call => call.id !== tail.id && (call.receiptConfirmed === true || notDispatched(call))));
  const handle = await inspectWithDeadline({ ...options, expectedRecord: record }, { callId: tail.id, filename: path.resolve(record.reportPath) });
  const files = plannedSourceReferenceFiles(handle, writable);
  need(files.length > 0);
  return freeze({ files, candidateCommit: version.commit, sourceHash: version.sourceHash });
}

async function inspectWithDeadline(options, referenceTail) {
  const timeoutMs = options.timeoutMs ?? 60000; need(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS && (options.signal === undefined || options.signal instanceof AbortSignal));
  const controller = new AbortController(), abort = () => controller.abort(), deadline = Date.now() + timeoutMs;
  options.signal?.addEventListener('abort', abort, { once: true }); if (options.signal?.aborted) abort(); const timer = setTimeout(abort, timeoutMs);
  const state = { processes: 0, memo: new Map(), workspaces: new Map(), frames: [], reusedProof: false, referenceTail }; let interrupted;
  const interruptedError = () => Object.assign(new Error('来源核对已取消或达到时长上限。'), { name: 'AbortError', code: 'source_interrupted' });
  const cancelled = new Promise((_, reject) => {
    // File reads are read-only and may settle late. Active Git must instead
    // finish its managed stop so an unknown child is not silently forgotten.
    interrupted = () => { if (state.processes === 0) reject(interruptedError()); };
    controller.signal.addEventListener('abort', interrupted, { once: true }); if (controller.signal.aborted) interrupted();
  });
  const inspect = async () => {
    const handle = await inspectSource({ ...options, signal: controller.signal }, new Set(), deadline, state);
    if (state.reusedProof || referenceTail) await confirmReusedSources(state, controller.signal, deadline);
    if (referenceTail) {
      need(typeof state.absentReceipt === 'string');
      const absent = await lstat(path.join(path.dirname(referenceTail.filename), state.absentReceipt)).then(() => false, error => error.code === 'ENOENT');
      need(absent && !controller.signal.aborted && Date.now() < deadline);
    }
    return handle;
  };
  try { return await Promise.race([Promise.resolve().then(inspect), cancelled]); }
  catch (error) {
    if ((controller.signal.aborted || Date.now() >= deadline) && !error?.reconciliationRequired) throw interruptedError();
    throw error;
  }
  finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', interrupted); }
}

async function inspectSource({ rootDir, reportPath, binding, writablePaths, signal, expectedRecord }, visited, deadline, state) {
  need(!signal.aborted && Date.now() < deadline);
  need(typeof rootDir === 'string' && path.isAbsolute(rootDir) && path.resolve(rootDir) !== path.parse(rootDir).root && typeof reportPath === 'string' && path.isAbsolute(reportPath));
  const root = path.resolve(rootDir), filename = path.resolve(reportPath), visitKey = process.platform === 'win32' ? filename.toLowerCase() : filename;
  const scopedBinding = sourceBindingKeys.map(key => binding?.[key]);
  need(scopedBinding.every(value => typeof value === 'string') && Array.isArray(writablePaths) && writablePaths.every(value => typeof value === 'string'));
  const memoKey = JSON.stringify([root, filename, scopedBinding, writablePaths]);
  inside(root, filename); need(!visited.has(visitKey) && visited.size < PLANNED_SOURCE_HISTORY_DEPTH); visited.add(visitKey);
  const parentFrame = state.frames.at(-1), frame = { height: 1, paths: new Set([visitKey]) };
  state.frames.push(frame);
  try {
  await parents(root); const bytes = await regularFile(filename, 32 * 1024 * 1024), reportHash = digest(bytes);
  inspectedFile(state, filename, reportHash);
  // Multiple branches can reference the same already-proved source. Re-read its
  // report and keep cycle/depth checks for the entire cached subtree.
  const cached = state.memo.get(memoKey);
  const record = cached?.record ?? copyBrowserScenarioData(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), 32 * 1024 * 1024, { maxNodes: 250000 });
  state.records ??= new Map(); if (state.records.has(filename)) need(state.records.get(filename).reportHash === reportHash); else state.records.set(filename, { reportHash, record });
  if (expectedRecord !== undefined) need(digest(record) === digest(copyBrowserScenarioData(expectedRecord, 32 * 1024 * 1024, { maxNodes: 250000 })));
  if (cached) {
    need(cached.reportHash === reportHash && visited.size - 1 + cached.height <= PLANNED_SOURCE_HISTORY_DEPTH
      && ![...visited].some(key => key !== visitKey && cached.paths.has(key)) && !signal.aborted && Date.now() < deadline);
    frame.height = cached.height; frame.paths = cached.paths; state.reusedProof = true;
    return cached.handle;
  }
  const remember = handle => {
    if (state.memo.size < MAX_INSPECTION_MEMO_ENTRIES) state.memo.set(memoKey, { handle, record, reportHash, ...frame });
    return handle;
  };
  if (record.profileId === 'planned-task-merge-v1') return remember(await inspectMergeSource({ root, filename, record, reportHash, binding, writablePaths, signal }, visited, deadline, state));
  need(record.profileId === 'planned-web-v1' && record.providerKind === 'model' && ['model', 'diagnostic'].includes(record.reviewerKind) && record.terminationConfirmed === true && ['accepted', 'failed', 'stopped', 'timed_out'].includes(record.status)
    && typeof record.workspace === 'string' && path.isAbsolute(record.workspace) && Array.isArray(record.versions) && record.versions.length > 0 && record.versions.length <= 5
    && Array.isArray(record.modelCalls) && COMMIT.test(record.baseCommit ?? '') && COMMIT.test(record.candidateCommit ?? ''));
  for (const key of ['projectId', 'specRevision', 'planRevision']) need(typeof binding?.[key] === 'string' && record[key] === binding[key]);
  const callKeys = new Set();
  for (const call of record.modelCalls) {
    need(call && ['coding', 'review'].includes(call.role) && Number.isInteger(call.attempt) && call.attempt >= 1 && call.attempt <= 5
      && ['model', 'trusted_fixture', 'diagnostic'].includes(call.kind)
      && ['projectId', 'runId', 'taskId', 'attemptId', 'specRevision', 'planRevision'].every(key => typeof record[key] === 'string' && call[key] === record[key])
      && call.manifestHash === record.manifestHash && !callKeys.has(`${call.role}:${call.attempt}`));
    callKeys.add(`${call.role}:${call.attempt}`);
    // Both roles retain their original provider class. A paid Review cannot
    // become a diagnostic to disappear from the dispatch ledger.
    need(call.kind === (call.role === 'coding' ? record.providerKind : record.reviewerKind));
    if (call.proposalRejection !== undefined) need(call.role === 'coding');
    if (call.reviewRejection !== undefined) need(call.role === 'review' && call.reviewWireVersion === 2);
    if (call.codeWireVersion !== undefined) need(call.role === 'coding' && call.codeWireVersion === 2);
  }
  need(Number.isSafeInteger(record.totalModelCalls) && record.totalModelCalls === record.modelCalls.filter(call => call.kind === 'model' && call.dispatched !== false).length);
  const codingCalls = record.modelCalls.filter(call => call.role === 'coding').sort((a, b) => a.attempt - b.attempt);
  const reviewCalls = record.modelCalls.filter(call => call.role === 'review').sort((a, b) => a.attempt - b.attempt);
  need(reviewCalls.every((call, index) => call.attempt === index + 1) && new Set(reviewCalls.filter(call => call.receiptConfirmed).map(call => call.reviewWireVersion ?? 1)).size <= 1);
  need(record.reviewWireVersion === undefined || [1, 2].includes(record.reviewWireVersion) && reviewCalls.filter(call => call.receiptConfirmed).every(call => (call.reviewWireVersion ?? 1) === record.reviewWireVersion));
  const replay = record.sourceReplay, inherited = record.revalidatedBase === true, revalidation = record.candidateRevalidation;
  const firstWithoutCoding = replay || inherited || revalidation ? record.versions[0] : null;
  need(!revalidation || !replay && !inherited && record.versions.length === 1 && codingCalls.length === 0 && record.taskExecution);
  need((record.revalidatedBase === undefined || inherited && !replay && record.taskExecution && record.initialSource)
    && (firstWithoutCoding ? firstWithoutCoding.attempt === 0 : codingCalls.length > 0)
    && codingCalls.every((call, index) => call.attempt === index + 1));
  need(new Set(record.versions.map(version => version.commit)).size === record.versions.length && new Set(record.versions.map(version => version.attempt)).size === record.versions.length);
  for (const call of record.modelCalls.filter(item => item.role === 'review')) {
    const version = record.versions.filter(item => item.commit === call.candidateCommit);
    need(version.length === 1 && call.inputSourceHash === version[0].sourceHash);
  }
  const workspace = path.resolve(record.workspace); inside(root, workspace); await parents(workspace); need(samePath(path.dirname(workspace), path.dirname(filename)));
  need((await lstat(path.join(workspace, '.git'))).isDirectory() && !((await lstat(path.join(workspace, '.git'))).isSymbolicLink()));
  const commands = [];
  const git = async (args, { input, maxOutputBytes = 2 * 1024 * 1024 } = {}) => {
    need(!signal.aborted && Date.now() < deadline);
    let result; state.processes++;
    try { result = await runProcess('git', ['--no-optional-locks', '-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], {
      cwd: workspace, signal, timeoutMs: Math.max(1, Math.min(15000, deadline - Date.now())), input, maxOutputBytes,
      env: { ...minimalEnv({ PATH: process.env.PATH || '' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'), GIT_TERMINAL_PROMPT: '0' },
    }); } finally { state.processes--; }
    commands.push({ args, exitCode: result.exitCode, terminationConfirmed: result.terminationConfirmed });
    if (result.terminationConfirmed !== true) throw Object.assign(new Error('来源核对进程停止尚未确认。'), { reconciliationRequired: true, result, workspace });
    need(!signal.aborted && Date.now() < deadline);
    need(result.exitCode === 0 && result.terminationConfirmed === true && !result.stopReason && !result.truncated); return result.stdout;
  };
  need(samePath((await git(['rev-parse', '--show-toplevel'])).trim(), workspace));
  need((await git(['rev-parse', 'HEAD'])).trim() === record.candidateCommit && !(await git(['status', '--porcelain', '--untracked-files=all'])).trim());
  need((await verifyWebShell({ workspace })).hash === record.shellHash);
  const filesAt = commit => projectTreeFiles(git, commit);
  let previous = await filesAt(record.baseCommit), parentSource;
  const baseSourceHash = sourceHash(previous);
  const baseHashes = new Map(previous.map(file => [file.path, digest(file.content)]));
  if (record.evolutionSource !== undefined) {
    const evolution = evolutionBinding(record);
    const parent = await inspectSource({ rootDir: root, reportPath: evolution.source.sourceReportPath, binding: evolution.originBinding, writablePaths, signal }, visited, deadline, state);
    parentSource = sources.get(parent);
    for (const key of ['sourceExecutionId', 'sourceRunId', 'sourceCommit', 'sourceHash', 'sourceWorkspace', 'sourceReportPath', 'sourceReportHash', 'projectId', 'specRevision', 'planRevision']) need(evolution.source[key] === parentSource.provenance[key]);
    need(canonicalJSON(evolution.source.sourceModelReceiptHashes) === canonicalJSON(parentSource.provenance.sourceModelReceiptHashes) && sourceHash(previous) === parentSource.provenance.sourceHash);
    need(canonicalJSON(validateProjectFiles(evolution.retainedPaths.map(path => ({ path, content: '' }))).map(file => file.path)) === canonicalJSON(parentSource.files.map(file => file.path)));
    const history = sourceHistory(evolution.source, state); need(history.historyHash === evolution.historyHash && canonicalJSON(history) === canonicalJSON(record.evolutionHistory));
  } else if (record.initialSource?.sourceReportPath) {
    const parent = await inspectSource({ rootDir: root, reportPath: record.initialSource.sourceReportPath,
      binding: { projectId: record.projectId, specRevision: record.specRevision, planRevision: record.planRevision }, writablePaths, signal }, visited, deadline, state);
    parentSource = sources.get(parent); need(sourceHash(previous) === parentSource.provenance.sourceHash);
    for (const key of ['sourceReportHash', 'sourceCommit', 'sourceHash']) need(record.initialSource[key] === parentSource.provenance[key]);
    for (const key of ['sourceExecutionId', 'sourceRunId', 'projectId', 'specRevision', 'planRevision']) if (record.initialSource[key] !== undefined) need(record.initialSource[key] === parentSource.provenance[key]);
  } else need(previous.length === 0);
  const receiptHashes = [...(parentSource?.provenance.sourceModelReceiptHashes ?? [])];
  let previousIssues = parentSource?.previousIssues ?? [], carriedReferenceHash, rejectedReferenceHash;
  const continued = record.reviewContinuation;
  if (continued !== undefined) {
    need(!record.sourceReplay && !record.revalidatedBase && typeof record.taskExecution?.integration === 'boolean' && path.isAbsolute(continued.sourceReportPath)
      && /^[A-Za-z0-9_-]{1,128}$/u.test(continued.sourceExecutionId) && COMMIT.test(continued.candidateCommit)
      && (continued.currentBaseSourceHash ?? continued.baseSourceHash) === baseSourceHash
      && continued.sourceTaskManifestHash === record.manifestHash && continued.shellHash === record.shellHash);
    const oldPath = path.resolve(continued.sourceReportPath), sourceRoot = workerSourceRoot(root, filename);
    inside(path.join(sourceRoot, 'workers', 'jobs', continued.sourceExecutionId), oldPath);
    const oldHandle = await inspectSource({ rootDir: sourceRoot, reportPath: oldPath, binding, writablePaths, signal }, visited, deadline, state);
    const audited = sources.get(oldHandle), old = state.records.get(oldPath)?.record;
    need(old?.status === 'failed' && old.taskId === record.taskId && old.runId === record.runId && old.manifestHash === record.manifestHash
      && old.taskExecution?.integration === record.taskExecution.integration && old.taskExecution.taskSetHash === record.taskExecution.taskSetHash
      && old.taskExecution.taskDefinitionHash === record.taskExecution.taskDefinitionHash && old.shellHash === record.shellHash
      && audited.provenance.sourceCommit === continued.candidateCommit && audited.provenance.sourceHash === continued.sourceHash
      && audited.provenance.sourceReportHash === continued.sourceReportHash && candidateBaseSourceHashes.get(oldHandle) === continued.baseSourceHash
      && audited.previousIssues.length > 0 && retryReviewEvidenceHash(audited) === continued.sourceEvidenceHash);
    const referenceFiles = plannedSourceReferenceFiles(oldHandle, record.writablePaths);
    need(referenceFiles.length > 0 && referenceFiles.every(file => (baseHashes.get(file.path) ?? null) === file.baseHash));
    carriedReferenceHash = sourceHash(referenceFiles.map(({ path, content }) => ({ path, content })));
    const oldVersion = old.versions.at(-1);
    if (oldVersion?.commit === continued.candidateCommit && oldVersion.acceptance?.review?.status === 'completed'
      && oldVersion.acceptance.review.openBlockingIssues > 0 && hasRepairEvidence(oldVersion, old)) rejectedReferenceHash = continued.sourceHash;
    for (const receiptHash of audited.provenance.sourceModelReceiptHashes) if (!receiptHashes.includes(receiptHash)) receiptHashes.push(receiptHash);
    previousIssues = mergePlannedReviewHistory(previousIssues, audited.previousIssues);
  }
  const findings = new Map(previousIssues.map(issue => [issue.id, Object.fromEntries(Object.entries(issue).filter(([key]) => key !== 'status'))]));
  const receiptCache = new Map(); let reviewPreviousIssues = structuredClone(previousIssues);
  // A repair interprets prior receipts under the review rules used to record them.
  // Replaying these can only retain blocking obligations, never grant delivery.
  const historyVersion = record.reviewHistoryVersion ?? 0;
  need(record.reviewHistoryVersion === undefined || [2, 3, PROJECT_REVIEW_HISTORY_VERSION].includes(record.reviewHistoryVersion));
  const historicalPolicy = record.reviewPolicyHash !== projectReviewPolicy.hash;
  const allowHistoricalDuplicates = historyVersion < 2 && historicalPolicy;
  const allowHistoricalRetractions = historyVersion < 3 && historicalPolicy;
  const allowHistoricalBlockingWithdrawals = historyVersion < PROJECT_REVIEW_HISTORY_VERSION && historicalPolicy;
  async function readReceipt(call, normalStop = true) {
    need(call && HASH.test(call.receiptHash ?? '') && call.receiptConfirmed === true && (!normalStop || call.finishReason === 'stop'));
    const key = `${call.role}:${call.attempt}`; if (receiptCache.has(key)) return receiptCache.get(key);
    const receiptFile = path.join(path.dirname(filename), `model-${call.role}-${call.attempt}.json`); need(samePath(receiptFile, call.receiptPath));
    const raw = await regularFile(receiptFile, 2 * 1024 * 1024); need(digest(raw) === call.receiptHash); inspectedFile(state, receiptFile, call.receiptHash); receiptHashes.push(call.receiptHash);
    const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); need(receipt.finishReason === call.finishReason && receipt.model === call.model);
    if (call.repairAdviceHash !== undefined || receipt.repairAdvice !== undefined) {
      need(call.role === 'coding' && call.attempt === 1 && record.taskExecution && validTaskRepairAdvice(receipt.repairAdvice, true)
        && receipt.repairAdvice.taskId === record.taskId && receipt.repairAdvice.planRevision === record.planRevision
        && digest(JSON.stringify(receipt.repairAdvice)) === call.repairAdviceHash);
    }
    if (call.referenceSource || receipt.referenceFiles !== undefined) {
      need(call.role === 'coding' && call.codeWireVersion === 2 && record.taskExecution && COMMIT.test(call.referenceSource?.candidateCommit ?? '')
        && typeof call.referenceSource?.executionId === 'string' && Array.isArray(receipt.referenceFiles) && receipt.referenceFiles.length > 0
        && sourceHash(receipt.referenceFiles) === call.referenceSource.hash
        && receipt.referenceFiles.every(file => record.writablePaths.includes(file.path)));
    }
    if (continued && call.role === 'coding' && call.attempt === 1) {
      need(call.referenceSource?.executionId === continued.sourceExecutionId && call.referenceSource.candidateCommit === continued.candidateCommit
        && call.referenceSource.hash === carriedReferenceHash);
    }
    if (call.role === 'review') need(receipt.reviewWireVersion === undefined && call.reviewWireVersion === undefined || receipt.reviewWireVersion === 2 && call.reviewWireVersion === 2);
    // Older local fixtures/records may omit per-call usage. Never fill that
    // absence with zero; new rejection records must carry the exact receipt usage.
    if (Object.hasOwn(call, 'usage') || call.proposalRejection !== undefined) need(call.usage && digest(normalizedUsage(receipt.usage)) === digest(normalizedUsage(call.usage)));
    receiptCache.set(key, receipt); return receipt;
  }
  const receiptNames = new Set((await readdir(path.dirname(filename))).filter(name => /^model-(?:coding|review)-.+\.json$/u.test(name)));
  const referenceTail = visited.size === 1 && state.referenceTail && samePath(state.referenceTail.filename, filename)
    ? record.modelCalls.find(call => call.id === state.referenceTail.callId) : null;
  if (referenceTail) {
    state.absentReceipt = `model-coding-${referenceTail.attempt}.json`;
    need(!receiptNames.has(state.absentReceipt));
  }
  const expectedNames = new Set(record.modelCalls.map(call => `model-${call.role}-${call.attempt}.json`));
  need([...receiptNames].every(name => expectedNames.has(name)));
  for (const call of record.modelCalls) {
    if (receiptNames.has(`model-${call.role}-${call.attempt}.json`)) { need(call.dispatched !== false); await readReceipt(call, false); }
    // General source admission accepts missing receipts only for proven non-dispatch.
    // The read-only extraction path separately proved the terminal, unapplied call.
    else need(notDispatched(call) || call === referenceTail);
  }
  function retain(issue) {
    need(typeof issue.id === 'string' && issue.id && typeof issue.message === 'string');
    const core = Object.fromEntries(['id', 'severity', 'file', 'line', 'message', 'evidence', 'originCommit'].filter(key => issue[key] !== undefined).map(key => [key, issue[key]]));
    if (findings.has(issue.id)) need(digest(core) === digest(findings.get(issue.id))); else findings.set(issue.id, core);
  }
  let previousCommit = record.baseCommit;
  const versionsByAttempt = new Map(record.versions.map(version => [version.attempt, version]));
  const unchangedRepairs = new Set();
  const writable = record.taskExecution ? new Set(validateProjectFiles(record.writablePaths.map(path => ({ path, content: '' }))).map(file => file.path)) : null;
  async function replayedUpdates() {
    const keys = ['version', 'taskId', 'sourceExecutionId', 'sourceReportPath', 'candidateCommit', 'baseSourceHash', 'sourceHash', 'shellHash', 'sourceReportHash', 'sourceTaskManifestHash', 'filesHash'];
    need(replay && Object.keys(replay).length === keys.length && keys.every(key => Object.hasOwn(replay, key))
      && replay.version === 1 && record.taskExecution?.integration === false && replay.taskId === record.taskId
      && /^[A-Za-z0-9_-]{1,128}$/u.test(replay.sourceExecutionId) && path.isAbsolute(replay.sourceReportPath)
      && replay.sourceTaskManifestHash === record.manifestHash && replay.shellHash === record.shellHash
      && replay.baseSourceHash === baseSourceHash && replay.sourceHash === firstWithoutCoding.sourceHash);
    const oldPath = path.resolve(replay.sourceReportPath), sourceRoot = workerSourceRoot(root, filename);
    inside(path.join(sourceRoot, 'workers', 'jobs', replay.sourceExecutionId), oldPath);
    const oldHandle = await inspectSource({ rootDir: sourceRoot, reportPath: oldPath, binding, writablePaths, signal }, visited, deadline, state);
    const old = sources.get(oldHandle);
    const oldRecord = state.records.get(oldPath)?.record;
    const oldGate = oldRecord?.versions.at(-1)?.acceptance;
    need(oldRecord?.status === 'accepted' && oldRecord.taskExecution?.integration === false
      && oldGate?.status === 'passed' && oldGate.review?.status === 'completed' && oldGate.review.openBlockingIssues === 0
      && oldGate.issues.every(issue => issue.severity !== 'blocking' || issue.status === 'resolved')
      && oldRecord.taskId === record.taskId && oldRecord.runId === record.runId && oldRecord.manifestHash === record.manifestHash
      && oldRecord.taskExecution.taskSetHash === record.taskExecution.taskSetHash
      && oldRecord.taskExecution.taskDefinitionHash === record.taskExecution.taskDefinitionHash
      && oldRecord.shellHash === record.shellHash
      && old.provenance.sourceReportHash === replay.sourceReportHash && old.provenance.sourceCommit === replay.candidateCommit
      && old.provenance.sourceHash === replay.sourceHash && candidateBaseSourceHashes.get(oldHandle) === baseSourceHash);
    const updates = plannedSourceReferenceFiles(oldHandle, record.writablePaths);
    need(updates.length > 0 && digest(canonicalJSON(updates)) === replay.filesHash
      && updates.every(file => (baseHashes.get(file.path) ?? null) === file.baseHash));
    for (const receiptHash of old.provenance.sourceModelReceiptHashes) if (!receiptHashes.includes(receiptHash)) receiptHashes.push(receiptHash);
    state.reusedProof = true;
    return updates;
  }

  async function revalidatedUpdates() {
    need(revalidation.taskId === record.taskId && revalidation.candidateCommit === record.candidateCommit && path.isAbsolute(revalidation.sourceReportPath));
    const sourceRoot = workerSourceRoot(root, filename);
    inside(path.join(sourceRoot, 'workers', 'jobs', revalidation.sourceExecutionId), revalidation.sourceReportPath);
    const handle = await inspectSource({ rootDir: sourceRoot, reportPath: revalidation.sourceReportPath, binding, writablePaths, signal }, visited, deadline, state);
    const old = sources.get(handle), prior = state.records.get(path.resolve(revalidation.sourceReportPath))?.record;
    need(prior?.status === 'failed' && prior.baseCommit === record.baseCommit && prior.runId === record.runId && prior.taskId === record.taskId
      && prior.manifestHash === record.manifestHash && prior.taskExecution?.taskDefinitionHash === record.taskExecution.taskDefinitionHash
      && prior.taskExecution.taskSetHash === record.taskExecution.taskSetHash && prior.taskExecution.integration === record.taskExecution.integration
      && old.provenance.sourceCommit === record.candidateCommit && old.provenance.sourceHash === revalidation.sourceHash
      && old.provenance.sourceReportHash === revalidation.sourceReportHash && digest(canonicalJSON(prior)) === revalidation.recordHash);
    for (const value of old.provenance.sourceModelReceiptHashes) if (!receiptHashes.includes(value)) receiptHashes.push(value);
    // Prior review issues remain obligations on the same candidate, not fresh approvals.
    previousIssues = old.previousIssues;
    reviewPreviousIssues = structuredClone(previousIssues);
    for (const issue of previousIssues) retain(issue);
    state.reusedProof = true;
    return plannedSourceReferenceFiles(handle, record.writablePaths);
  }

  for (const call of firstWithoutCoding ? [null, ...codingCalls] : codingCalls) {
    const version = call ? versionsByAttempt.get(call.attempt) : firstWithoutCoding;
    if (call) {
      need(call.inputSourceHash === sourceHash(previous));
      if (!version) {
        if (call === referenceTail) { need(previousCommit === record.candidateCommit); continue; }
        if (call.dispatched === false) { need(!call.proposalRejection); continue; }
        const receipt = await readReceipt(call, false);
        if (call.proposalRejection !== undefined) {
          const rejection = call.proposalRejection;
          need(rejection && Object.keys(rejection).length === 9 && ['version', 'stage', 'reason', 'callId', 'baseCommit', 'inputSourceHash', 'receiptHash', 'applied', 'terminationConfirmed'].every(key => Object.hasOwn(rejection, key)));
          need(rejection.version === 1 && rejection.stage === 'before_apply' && rejection.applied === false && rejection.terminationConfirmed === true
            && call.kind === 'model' && call.terminationConfirmed === true && call.receiptConfirmed === true && call.finishReason === 'stop'
            && rejection.callId === call.id && typeof call.id === 'string' && rejection.baseCommit === previousCommit
            && rejection.inputSourceHash === call.inputSourceHash && rejection.receiptHash === call.receiptHash && rejection.reason === call.errorCode);
          let files;
          try { files = decodeProjectCodeResponse(receipt.content, { literalFiles: call.codeWireVersion === 2, referenceFiles: receipt.referenceFiles }); } catch { /* Invalid proposal is retained, never applied. */ }
          if (rejection.reason === 'proposal_invalid') need(!files);
          else {
            need(files && Array.isArray(record.writablePaths));
            const rejectionScope = writable ?? new Set(validateProjectFiles(record.writablePaths.map(path => ({ path, content: '' }))).map(file => file.path));
            if (rejection.reason === 'proposal_outside_scope') need(files.some(file => !rejectionScope.has(file.path)));
            else if (rejection.reason === 'unchanged_candidate') {
              const priorVersion = record.versions.find(item => item.commit === previousCommit && item.attempt < call.attempt);
              const input = new Map(previous.map(file => [file.path, file.content]));
              const limit = record.budget?.maxCalls;
              const unchangedLocal = priorVersion && hasRepairEvidence(priorVersion, record) && files.every(file => input.get(file.path) === file.content);
              let unchangedReference = false;
              if (!priorVersion && previousCommit === record.baseCommit && rejectedReferenceHash) {
                for (const file of files) input.set(file.path, file.content);
                unchangedReference = sourceHash([...input].map(([path, content]) => ({ path, content }))) === rejectedReferenceHash;
              }
              need(call.dispatched === true && call.requestState === 'completed' && Number.isSafeInteger(limit) && call.attempt <= limit
                && (unchangedLocal || unchangedReference) && files.every(file => rejectionScope.has(file.path))
                && (!unchangedRepairs.has(previousCommit) && call.attempt < limit || call === record.modelCalls.at(-1)));
              unchangedRepairs.add(previousCommit);
            } else need(rejection.reason === 'entrypoint_missing' && rejectionScope.has('src/app.mjs')
              && !previous.some(file => file.path === 'src/app.mjs') && !files.some(file => file.path === 'src/app.mjs')
              && files.every(file => rejectionScope.has(file.path)));
          }
        }
        // Legacy complete unapplied calls remain paid history. They never become
        // versions, and their returned files are deliberately not applied here.
        continue;
      }
      need(call.proposalRejection === undefined && call.dispatched !== false);
    }
    need(COMMIT.test(version.commit ?? '') && HASH.test(version.sourceHash ?? '') && Number.isInteger(version.attempt));
    const parents = (await git(['rev-list', '--parents', '-n', '1', version.commit])).trim().split(' ');
    need(revalidation && !call || parents.length === 2 && parents[0] === version.commit && parents[1] === previousCommit); previousCommit = version.commit;
    if (!call && inherited) {
      need(parentSource && record.initialSource.sourceCommit === record.baseCommit && version.sourceHash === baseSourceHash);
      const [baseTree, retainedTree] = (await git(['rev-parse', `${record.baseCommit}^{tree}`, `${version.commit}^{tree}`])).trim().split(/\r?\n/u);
      need(COMMIT.test(baseTree) && baseTree === retainedTree);
    }
    const receipt = call ? await readReceipt(call) : null;
    const updates = call ? decodeProjectCodeResponse(receipt.content, { literalFiles: call.codeWireVersion === 2, referenceFiles: receipt.referenceFiles }) : inherited ? [] : revalidation ? await revalidatedUpdates() : await replayedUpdates();
    const merged = new Map(previous.map(file => [file.path, file.content]));
    if (writable) need(updates.every(file => writable.has(file.path)));
    for (const file of updates) merged.set(file.path, file.content);
    const expected = validateProjectFiles([...merged].map(([path, content]) => ({ path, content }))), actual = await filesAt(version.commit);
    need(sourceHash(actual) === version.sourceHash && sourceHash(expected) === version.sourceHash); previous = actual;
    const reviews = reviewCalls.filter(item => item.candidateCommit === version.commit);
    const reviewContext = { files: actual, previousIssues: reviewPreviousIssues, allowHistoricalDuplicates, allowHistoricalRetractions, allowHistoricalBlockingWithdrawals };
    if (reviews.some(call => call.reviewWireVersion === 2)) {
      let reviewed, primary;
      for (const [index, reviewCall] of reviews.entries()) {
        need(reviewCall.reviewWireVersion === 2 && reviewCall.inputSourceHash === version.sourceHash);
        if (!reviewCall.receiptConfirmed || reviewCall.finishReason !== 'stop') { need(index === reviews.length - 1 && version.acceptance?.review?.status !== 'completed'); continue; }
        const saved = await readReceipt(reviewCall); let invalid;
        try { reviewed = decodeProjectReviewResponseV2(saved.content, reviewContext); }
        catch (error) { invalid = getProjectReviewResponseFeedback(error); need(invalid); }
        if (invalid) {
          reviewed = undefined;
          if (index < reviews.length - 1 || reviewCall.reviewRejection !== undefined) {
            const rejection = reviewCall.reviewRejection;
            need(reviewCall.kind === 'model' && reviewCall.terminationConfirmed === true && reviewCall.requestState === 'completed' && reviewCall.errorCode === 'proposal_invalid'
              && rejection?.version === 1 && rejection.code === 'invalid_model_response' && rejection.callId === reviewCall.id && rejection.receiptHash === reviewCall.receiptHash
              && rejection.candidateCommit === version.commit && rejection.inputSourceHash === version.sourceHash
              && digest(Object.fromEntries(['version', 'reason', 'field', 'position'].filter(key => rejection[key] !== undefined).map(key => [key, rejection[key]]))) === digest(invalid));
            if (index < reviews.length - 1) need(digest(reviews[index + 1].responseFeedback) === digest(invalid));
          }
          need(version.acceptance?.review?.status !== 'completed' || index < reviews.length - 1);
          continue;
        }
        // A genuine opinion, including blocking, cannot be relabeled a format
        // failure to permit another draw of Review against unchanged code.
        need(index === reviews.length - 1 && reviewCall.reviewRejection === undefined && reviewCall.errorCode === null); primary = reviewCall;
      }
      if (version.acceptance?.review?.status === 'completed') {
        need(reviewed && primary && primary.id === version.acceptance.review.primaryCallId && version.acceptance.review.evidenceOrigin === projectReviewEvidenceOrigin
          && digest(validateProjectReviewResponse(version.acceptance.review, reviewContext)) === digest(validateProjectReviewResponse(reviewed, reviewContext)));
      }
      if (reviewed) {
        const { issues } = reconcilePlannedReviewIssues({ result: reviewed, previousIssues: reviewPreviousIssues, commit: version.commit });
        for (const issue of issues) if (issue.severity === 'blocking') retain(issue);
        reviewPreviousIssues = issues.filter(issue => issue.severity === 'blocking'
          && (record.reviewHistoryVersion >= 2 || record.evolutionSource || issue.status === 'open'));
      }
    } else {
    need(reviews.length <= 1);
    if (reviews.length && reviews[0].receiptConfirmed === true && reviews[0].finishReason === 'stop') {
      const reviewCall = reviews[0]; need(reviewCall.inputSourceHash === version.sourceHash);
      const saved = await readReceipt(reviewCall); let reviewed;
      try { const rawReview = JSON.parse(saved.content); reviewed = validateProjectReviewResponse({ ...rawReview, resolutions: [] }, { files: actual, allowHistoricalDuplicates }); }
      catch { need(version.acceptance?.review?.status !== 'completed'); }
      if (reviewed) {
        // The original private opinion, not editable report metadata, carries
        // every known blocking obligation into a new coding attempt.
        const { issues } = reconcilePlannedReviewIssues({ result: reviewed, previousIssues: [], commit: version.commit });
        for (const issue of issues) if (issue.severity === 'blocking') retain(issue);
        if (version.acceptance?.review?.status === 'completed') need(digest(reviewed.issues) === digest(version.acceptance.review.issues));
      }
    }
    if (version.acceptance?.review?.status === 'completed') need(reviews.length === 1 && reviews[0].receiptConfirmed === true && reviews[0].finishReason === 'stop');
    }
    for (const issue of version.acceptance?.issues ?? []) if (issue.severity === 'blocking') retain(issue);
  }
  need(record.versions.every(version => version === firstWithoutCoding || codingCalls.some(call => call.attempt === version.attempt)));
  const last = record.versions.at(-1); need(last.commit === record.candidateCommit && findings.size <= PROJECT_REVIEW_HISTORY_LIMIT && sourceHash(previous) === last.sourceHash);
  const files = await readProjectFiles(workspace); need(sourceHash(files) === last.sourceHash);
  if (record.evolutionSource) need(record.evolutionSource.retainedPaths.every(path => files.some(file => file.path === path)));
  const allowed = new Set(validateProjectFiles(writablePaths.map(path => ({ path, content: '' }))).map(file => file.path)); need(files.every(file => allowed.has(file.path)));
  need(digest(await regularFile(filename, 32 * 1024 * 1024)) === reportHash && (await git(['rev-parse', 'HEAD'])).trim() === record.candidateCommit);
  for (const file of state.files.values()) need(digest(await regularFile(file.filename, 32 * 1024 * 1024)) === file.hash);
  inspectedWorkspace(state, workspace, record.candidateCommit, last.sourceHash, record.shellHash, git);
  const provenance = { sourceExecutionId: record.id, sourceRunId: record.runId, sourceCommit: record.candidateCommit, sourceHash: last.sourceHash, sourceWorkspace: workspace,
    sourceReportPath: filename, sourceReportHash: reportHash, sourceModelReceiptHashes: receiptHashes, sourceModelCalls: record.totalModelCalls,
    projectId: record.projectId, specRevision: record.specRevision, planRevision: record.planRevision,
    ...(record.evolutionSource ? { evolution: { seedHash: record.evolutionSeedHash, originBinding: record.evolutionSource.originBinding, targetBinding: record.evolutionSource.targetBinding } } : {}),
    inspectionHash: digest({ reportHash, sourceHash: last.sourceHash, receiptHashes, commands }) };
  const handle = Object.freeze({ id: randomUUID(), kind: 'owned_planned_source' });
  need(!signal.aborted && Date.now() < deadline);
  const previousFailures = Object.fromEntries([['self', last.selfCheck], ['http', last.acceptance?.test], ['browser', last.acceptance?.browser]].map(([role, report]) => [role, (report?.checks ?? []).filter(check => check.passed !== true)]));
  candidateBaseHashes.set(handle, baseHashes);
  candidateBaseSourceHashes.set(handle, baseSourceHash);
  sources.set(handle, freeze({ files, provenance, previousFailures, previousIssues: [...findings.values()].map(issue => ({ ...issue, status: 'open' })) })); return remember(handle);
  } finally {
    state.frames.pop(); visited.delete(visitKey);
    if (parentFrame) {
      parentFrame.height = Math.max(parentFrame.height, frame.height + 1);
      for (const key of frame.paths) parentFrame.paths.add(key);
    }
  }
}

/** Read the net writes of an inspected candidate against its own audited Git base. */
export function plannedSourceReferenceFiles(handle, taskPaths) {
  const base = candidateBaseHashes.get(handle), source = sources.get(handle);
  need(base && source && Array.isArray(taskPaths));
  const writable = new Set(taskPaths);
  return source.files.filter(file => writable.has(file.path)).flatMap(({ path, content }) => {
    const baseHash = base.get(path) ?? null, contentHash = digest(content);
    return baseHash === contentHash ? [] : [{ path, baseHash, contentHash, content }];
  });
}

/** Merge JSON records establish reusable code provenance only, never accepted software. */
async function inspectMergeSource({ root, filename, record, reportHash, binding, writablePaths, signal }, visited, deadline, state) {
  const current = () => need(!signal.aborted && Date.now() < deadline);
  current();
  need(record.version === 1 && ['id', 'projectId', 'runId'].every(key => /^[A-Za-z0-9_-]{1,128}$/u.test(record[key] ?? ''))
    && ['manifestHash', 'taskSetHash', 'sourceHash', 'shellHash', 'specRevision', 'planRevision'].every(key => HASH.test(record[key] ?? ''))
    && COMMIT.test(record.candidateCommit ?? '') && Array.isArray(record.sources) && record.sources.length >= 1 && record.sources.length <= 2);
  for (const key of ['projectId', 'specRevision', 'planRevision']) need(typeof binding?.[key] === 'string' && record[key] === binding[key]);
  const allowed = new Set(validateProjectFiles(writablePaths.map(path => ({ path, content: '' }))).map(file => file.path));
  const reportFiles = new Map([[filename, reportHash]]), commands = [], receiptHashes = new Set(), findings = new Map();
  const rememberIssues = source => {
    for (const issue of source.previousIssues ?? []) {
      if (findings.has(issue.id)) need(digest(findings.get(issue.id)) === digest(issue)); else findings.set(issue.id, issue);
    }
    need(findings.size <= PROJECT_REVIEW_HISTORY_LIMIT);
    for (const hash of source.provenance.sourceModelReceiptHashes ?? []) { need(HASH.test(hash)); receiptHashes.add(hash); }
  };
  async function workspaceAt(raw, report) {
    need(typeof raw === 'string' && path.isAbsolute(raw)); const workspace = path.resolve(raw); inside(root, workspace); await parents(workspace);
    if (report) need(samePath(path.dirname(workspace), path.dirname(report)));
    const gitInfo = await lstat(path.join(workspace, '.git')); need(gitInfo.isDirectory() && !gitInfo.isSymbolicLink()); return workspace;
  }
  async function git(workspace, args, { input, maxOutputBytes = 2 * 1024 * 1024 } = {}) {
    current(); let result; state.processes++;
    try { result = await runProcess('git', ['--no-optional-locks', '-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], {
      cwd: workspace, signal, timeoutMs: Math.max(1, Math.min(15000, deadline - Date.now())), input, maxOutputBytes,
      env: { ...minimalEnv({ PATH: process.env.PATH || '' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'), GIT_TERMINAL_PROMPT: '0' },
    }); } finally { state.processes--; }
    commands.push({ workspace, args, exitCode: result.exitCode, terminationConfirmed: result.terminationConfirmed });
    if (result.terminationConfirmed !== true) throw Object.assign(new Error('来源核对进程停止尚未确认。'), { reconciliationRequired: true, result, workspace });
    current(); need(result.exitCode === 0 && !result.stopReason && !result.truncated); return result.stdout;
  }
  const shell = await getWebShellFiles(), shellBlobs = new Map(shell.map(file => {
    const data = Buffer.from(file.content); return [file.path, createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex')];
  }));
  const filesAt = (workspace, commit) => projectTreeFiles((args, options) => git(workspace, args, options), commit, shellBlobs);
  async function sourceAt(provenance) {
    need(provenance && typeof provenance.sourceReportPath === 'string' && HASH.test(provenance.sourceReportHash ?? ''));
    const handle = await inspectSource({ rootDir: root, reportPath: provenance.sourceReportPath, binding, writablePaths, signal }, visited, deadline, state), source = sources.get(handle);
    for (const key of ['sourceExecutionId', 'sourceRunId', 'sourceCommit', 'sourceHash', 'sourceWorkspace', 'sourceReportHash', 'projectId', 'specRevision', 'planRevision']) need(provenance[key] === source.provenance[key]);
    need(digest(provenance.sourceModelReceiptHashes) === digest(source.provenance.sourceModelReceiptHashes));
    const report = path.resolve(provenance.sourceReportPath); reportFiles.set(report, provenance.sourceReportHash);
    rememberIssues(source); return source;
  }
  async function baseAt(provenance) {
    if (provenance?.sourceReportPath) return sourceAt(provenance);
    need(provenance && ['projectId', 'runId', 'specRevision', 'planRevision'].every(key => provenance[key] === record[key])
      && COMMIT.test(provenance.sourceCommit ?? '') && provenance.sourceHash === sourceHash([]) && provenance.shellHash === record.shellHash);
    const workspace = await workspaceAt(provenance.sourceWorkspace);
    need(samePath((await git(workspace, ['rev-parse', '--show-toplevel'])).trim(), workspace)
      && (await git(workspace, ['rev-parse', 'HEAD'])).trim() === provenance.sourceCommit
      && !(await git(workspace, ['status', '--porcelain', '--untracked-files=all'])).trim()
      && (await verifyWebShell({ workspace })).hash === record.shellHash
      && (await filesAt(workspace, provenance.sourceCommit)).length === 0 && (await readProjectFiles(workspace)).length === 0);
    inspectedWorkspace(state, workspace, provenance.sourceCommit, provenance.sourceHash, record.shellHash, args => git(workspace, args));
    return { files: [], provenance, previousIssues: [] };
  }
  const base = await baseAt(record.base);
  const rebased = record.candidateBase !== undefined;
  if (rebased) need(record.sources.length === 1 && (base.provenance.sourceRunId ?? base.provenance.runId) === record.runId);
  const origin = rebased ? await baseAt(record.candidateBase) : base;
  need(COMMIT.test(base.provenance.sourceCommit) && HASH.test(base.provenance.sourceHash));
  if (rebased) need((origin.provenance.sourceRunId ?? origin.provenance.runId) === record.runId
    && origin.provenance.sourceCommit !== base.provenance.sourceCommit && COMMIT.test(origin.provenance.sourceCommit) && HASH.test(origin.provenance.sourceHash));
  const expected = new Map(base.files.map(file => [file.path, file.content])), usedPaths = new Set(), taskIds = new Set(), candidates = [];
  const originFiles = new Map(origin.files.map(file => [file.path, file.content]));
  for (const item of record.sources) {
    need(item && /^[A-Za-z0-9_-]{1,128}$/u.test(item.taskId ?? '') && !taskIds.has(item.taskId)); taskIds.add(item.taskId);
    const writable = validateProjectFiles(item.writablePaths.map(path => ({ path, content: '' }))).map(file => file.path);
    need(writable.length > 0 && writable.every(path => allowed.has(path) && !usedPaths.has(path))); writable.forEach(path => usedPaths.add(path));
    const source = await sourceAt(item.provenance), sourceBytes = await regularFile(path.resolve(item.provenance.sourceReportPath), 32 * 1024 * 1024);
    const sourceRecord = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes));
    need(digest(sourceBytes) === item.provenance.sourceReportHash
      && sourceRecord.profileId === 'planned-web-v1' && sourceRecord.taskId === item.taskId && sourceRecord.runId === record.runId
      && sourceRecord.baseCommit === origin.provenance.sourceCommit && sourceRecord.taskExecution?.taskId === item.taskId && sourceRecord.taskExecution.integration === false
      && sourceRecord.taskExecution.taskSetHash === record.taskSetHash && HASH.test(sourceRecord.taskExecution.taskDefinitionHash ?? '')
      && digest([...sourceRecord.writablePaths].sort()) === digest([...writable].sort()));
    if (rebased) need(sourceRecord.status === 'accepted' && sourceRecord.acceptanceStatus === 'passed' && sourceRecord.reviewerKind === 'model');
    if (origin.provenance.sourceReportPath) need(sourceRecord.initialSource?.sourceReportHash === origin.provenance.sourceReportHash && sourceRecord.initialSource.sourceCommit === origin.provenance.sourceCommit);
    else need(sourceRecord.taskSeed?.sourceCommit === origin.provenance.sourceCommit && sourceRecord.taskSeed.sourceHash === sourceHash([]));
    const actual = new Map(source.files.map(file => [file.path, file.content]));
    if (rebased) need(writable.every(name => expected.get(name) === originFiles.get(name)));
    for (const prior of origin.files) need(actual.has(prior.path) && (writable.includes(prior.path) || actual.get(prior.path) === prior.content));
    for (const file of source.files) if (file.content !== originFiles.get(file.path)) { need(writable.includes(file.path)); expected.set(file.path, file.content); }
    candidates.push({ source, writable, expected: validateProjectFiles([...expected].map(([path, content]) => ({ path, content }))) });
  }
  const workspace = await workspaceAt(record.workspace, filename);
  need(samePath((await git(workspace, ['rev-parse', '--show-toplevel'])).trim(), workspace)
    && (await git(workspace, ['rev-parse', 'HEAD'])).trim() === record.candidateCommit && !(await git(workspace, ['status', '--porcelain', '--untracked-files=all'])).trim()
    && (await verifyWebShell({ workspace })).hash === record.shellHash && sourceHash(await filesAt(workspace, base.provenance.sourceCommit)) === base.provenance.sourceHash);
  // Walk the actual first-parent merge chain backwards; editable command logs do not prove ancestry.
  let cursor = record.candidateCommit;
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index], commit = candidate.source.provenance.sourceCommit;
    const parents = (await git(workspace, ['rev-list', '--parents', '-n', '1', cursor])).trim().split(' ');
    need(parents.length === 3 && parents[0] === cursor && parents[2] === commit);
    if (rebased) {
      const inWorkspace = args => git(workspace, args), options = { baseCommit: base.provenance.sourceCommit, candidateBaseCommit: origin.provenance.sourceCommit,
        candidateCommit: commit, mergedCommit: cursor, writablePaths: candidate.writable };
      await assertTaskMergeRebase(inWorkspace, options);
      await assertTaskMergeTree(inWorkspace, options);
    } else await git(workspace, ['merge-base', '--is-ancestor', base.provenance.sourceCommit, commit]);
    need(sourceHash(await filesAt(workspace, commit)) === candidate.source.provenance.sourceHash && sourceHash(await filesAt(workspace, cursor)) === sourceHash(candidate.expected));
    cursor = parents[1];
  }
  need(cursor === base.provenance.sourceCommit);
  const files = await readProjectFiles(workspace); need(sourceHash(files) === record.sourceHash && sourceHash(files) === sourceHash([...expected].map(([path, content]) => ({ path, content }))) && files.every(file => allowed.has(file.path)));
  for (const [report, hash] of reportFiles) need(digest(await regularFile(report, 32 * 1024 * 1024)) === hash);
  for (const file of state.files.values()) need(digest(await regularFile(file.filename, 32 * 1024 * 1024)) === file.hash);
  need((await git(workspace, ['rev-parse', 'HEAD'])).trim() === record.candidateCommit && !(await git(workspace, ['status', '--porcelain', '--untracked-files=all'])).trim()); current();
  inspectedWorkspace(state, workspace, record.candidateCommit, record.sourceHash, record.shellHash, args => git(workspace, args));
  const provenance = { sourceExecutionId: record.id, sourceRunId: record.runId, sourceCommit: record.candidateCommit, sourceHash: record.sourceHash, sourceWorkspace: workspace,
    sourceReportPath: filename, sourceReportHash: reportHash, sourceKind: 'task_merge', sourceModelReceiptHashes: [...receiptHashes],
    projectId: record.projectId, specRevision: record.specRevision, planRevision: record.planRevision,
    inspectionHash: digest({ reportHash, sourceHash: record.sourceHash, receiptHashes: [...receiptHashes], commands }) };
  const handle = Object.freeze({ id: randomUUID(), kind: 'owned_planned_source' }); current();
  sources.set(handle, freeze({ files, provenance, previousFailures: {}, previousIssues: [...findings.values()] })); return handle;
}

export function assertPlannedSource(handle, binding, writablePaths) {
  const source = sources.get(handle); need(source);
  for (const key of ['projectId', 'specRevision', 'planRevision']) need(source.provenance[key] === binding[key]);
  const allowed = new Set(writablePaths); need(source.files.every(file => allowed.has(file.path))); return source;
}

export async function resolvePlannedSourceReviewOwner(handle, { candidateCommit, issue, eligibleOwners }) {
  const source = sources.get(handle);
  if (source?.provenance.sourceCommit !== candidateCommit) return null;
  const workspace = source.provenance.sourceWorkspace;
  const signal = AbortSignal.timeout(15_000);
  return resolveReviewIssueOwner({ candidateCommit, issue, eligibleOwners, git: async args => {
    const result = await runProcess('git', ['--no-optional-locks', '-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: workspace, signal, timeoutMs: 15_000, maxOutputBytes: 64 * 1024,
      env: { ...minimalEnv({ PATH: process.env.PATH || '' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'), GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.terminationConfirmed !== true) throw Object.assign(new Error('审查归属核对进程停止尚未确认。'), { reconciliationRequired: true });
    need(result.exitCode === 0 && !result.stopReason && !result.truncated);
    return result.stdout;
  } });
}

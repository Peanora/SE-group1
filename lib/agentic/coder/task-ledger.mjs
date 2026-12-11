import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isWithinWriteScope, normalizeWriteScope } from './write-scope.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const isJavaScript = file => /\.(?:mjs|cjs|js)$/u.test(file);
export const isTaskTestFile = file => /^tests\/.+\.test\.(?:mjs|cjs|js)$/u.test(file);

export function computeDownstreamTaskIds(tasks, rootTaskIds) {
  const roots = new Set(rootTaskIds);
  const visited = new Set(roots);
  const queue = [...roots];
  for (const id of queue) {
    for (const task of tasks) {
      if (visited.has(task.id) || !task.dependsOn?.includes(id)) continue;
      visited.add(task.id);
      queue.push(task.id);
    }
  }
  return queue.filter(id => !roots.has(id));
}

export function ownedTaskFiles(task, files) {
  const scope = normalizeWriteScope(task.writePaths) ?? [];
  return files.filter(file => isWithinWriteScope(file.path, scope));
}

export function hashTaskFiles(files) {
  return Object.fromEntries(files.map(file => [file.path, digest(file.content)]));
}

function testSummary(tests) {
  return tests ? { passed: tests.passed ?? null, failed: tests.failed ?? null, skipped: Boolean(tests.skipped), ok: tests.ok === true } : null;
}

function testsPassed(tests) {
  return tests?.ok === true && !tests.skipped && !tests.failed && tests.passed !== 0;
}

function isNonempty({ content }) {
  return Boolean(content.toString().trim());
}

function didRunTests(tests) {
  return Boolean(tests && !tests.skipped);
}

function checkedSyntax(owned, syntaxErrors) {
  const jsFiles = owned.map(file => file.path).filter(isJavaScript);
  const checked = Array.isArray(syntaxErrors);
  return {
    syntaxCheckedFiles: checked ? jsFiles : [],
    syntaxOk: jsFiles.length === 0 || (checked && !syntaxErrors.some(error => jsFiles.includes(error.file ?? error.path ?? error))),
  };
}

function emptyTaskEvidence() {
  return {
    verified: false, basis: 'not_checked', ownedFilesPresent: [], missingWritePaths: [],
    syntaxCheckedFiles: [], syntaxOk: false, checklistVerified: false, testsSummary: null,
    verifiedAt: null, evidenceHash: null, failureReason: null,
  };
}

function acceptanceFailure({ owned, baseFiles, task, checklistVerified, stageCheckOk, taskCoverageVerified, previouslyVerified }) {
  if (previouslyVerified !== undefined) {
    return previouslyVerified && !task.acceptance?.length ? null : 'preexisting_evidence_missing';
  }
  if (!owned.length) return checklistVerified || stageCheckOk ? null : 'stage_evidence_missing';
  if (task.acceptance?.length && !taskCoverageVerified) return 'acceptance_unverified';
  if (!checklistVerified && !taskCoverageVerified) return 'checklist_unverified';
  const priorHashes = hashTaskFiles(baseFiles);
  if (!taskCoverageVerified && owned.every(file => priorHashes[file.path] === digest(file.content))) return 'unchanged_write_paths';
  return null;
}

export function rejectTaskEvidence(evidence, basis, failureReason = basis) {
  const rejected = { ...emptyTaskEvidence(), ...evidence, verified: false, basis, failureReason, verifiedAt: new Date().toISOString() };
  delete rejected.evidenceHash;
  return { ...rejected, evidenceHash: digest(JSON.stringify(rejected)) };
}

export function verifyTaskAcceptanceEvidence({
  task, workspaceFiles = [], syntaxErrors, checklistVerified = false, testsSummary = null,
  baseFiles = [], isPreexistingReuse = false, previouslyVerified = checklistVerified, stageCheckOk = false,
  taskCoverageVerified = false, testsRequired = didRunTests(testsSummary),
}) {
  const owned = ownedTaskFiles(task, workspaceFiles);
  const nonempty = owned.filter(isNonempty);
  const scope = normalizeWriteScope(task.writePaths) ?? [];
  const missingWritePaths = scope.filter(entry => !nonempty.some(file => isWithinWriteScope(file.path, [entry])));
  const evidence = {
    verified: true, basis: isPreexistingReuse ? 'preexisting_task_verified' : 'task_acceptance_verified',
    ownedFilesPresent: nonempty.map(file => file.path), missingWritePaths, ...checkedSyntax(owned, syntaxErrors),
    checklistVerified, testsSummary: testSummary(testsSummary), verifiedAt: new Date().toISOString(),
    failureReason: null,
  };
  const failure = resolveEvidenceFailure({
    ...evidence, owned, baseFiles, task, stageCheckOk, taskCoverageVerified,
    previouslyVerified: isPreexistingReuse ? previouslyVerified : undefined, testsRequired, testResults: testsSummary,
  });
  return failure ? rejectTaskEvidence(evidence, failure) : {
    ...evidence,
    evidenceHash: digest(JSON.stringify({ taskId: task.id, planHash: taskPlanHash(task), evidence, fileHashes: hashTaskFiles(owned) })),
  };
}

function resolveEvidenceFailure(input) {
  if (input.missingWritePaths.length) return 'missing_write_paths';
  if (!input.syntaxOk) return 'syntax_failed';
  const ownedTests = input.owned.map(file => file.path).filter(isTaskTestFile);
  if ((input.testsRequired || ownedTests.length || input.task.writePaths?.some(isTaskTestFile))
    && !testsPassed(input.testsSummary)) return 'tests_failed';
  if (input.testResults?.byFile && ownedTests.some(file => !input.testResults.byFile[file]?.passed)) return 'tests_failed';
  return acceptanceFailure(input);
}

export function isTaskReusableForRecovery({ task, ledgerEntry, currentFiles, failedOrInvalidatedIds = [] }) {
  if (ledgerEntry?.status !== 'passed' || !ledgerEntry.candidateCommit || ledgerEntry.acceptanceEvidence?.verified !== true) return false;
  const blocked = new Set(failedOrInvalidatedIds);
  if (task.dependsOn?.some(id => blocked.has(id))) return false;
  if (ledgerEntry.planHash && ledgerEntry.planHash !== taskPlanHash(task)) return false;
  return matchesOwnedHashes(task, ledgerEntry.fileHashes, currentFiles);
}

function matchesOwnedHashes(task, fileHashes, currentFiles) {
  const files = ownedTaskFiles(task, currentFiles);
  const scope = normalizeWriteScope(task.writePaths) ?? [];
  if (scope.some(entry => !files.some(file => isNonempty(file) && isWithinWriteScope(file.path, [entry])))) return false;
  const hashes = hashTaskFiles(files);
  const entries = Object.entries(fileHashes ?? {});
  return entries.length === Object.keys(hashes).length && entries.every(([file, hash]) => hashes[file] === hash);
}

export function taskPlanHash(task) {
  const slice = task.sliceId ? [{ sliceId: task.sliceId, ownedTestPath: task.ownedTestPath, requirementIds: task.requirementIds }] : [];
  return digest(JSON.stringify([task.writePaths ?? [], task.dependsOn ?? [], task.acceptance ?? [], ...slice]));
}

export function newTaskLedgerEntry(task, layer = task.cpm?.layer ?? 0) {
  return {
    taskId: task.id, layer, dependsOn: task.dependsOn ?? [], writePaths: task.writePaths ?? [],
    ...(task.sliceId ? { sliceId: task.sliceId, ownedTestPath: task.ownedTestPath } : {}),
    planHash: taskPlanHash(task), status: 'pending', candidateCommit: null, commitSha: null,
    writtenFiles: [], fileHashes: {}, acceptanceEvidence: emptyTaskEvidence(),
  };
}

export function failedTaskLedgerEntry(entry, reason, evidence = null) {
  return {
    ...entry, status: 'failed', candidateCommit: null, commitSha: null, fileHashes: {}, writtenFiles: [],
    acceptanceEvidence: evidence ?? rejectTaskEvidence(entry.acceptanceEvidence, 'task_failed', reason),
  };
}

export function invalidateTaskLedger(tasks, ledger, failedIds) {
  const downstream = computeDownstreamTaskIds(tasks, failedIds);
  for (const id of downstream) {
    const entry = ledger[id];
    ledger[id] = {
      ...entry, status: 'invalidated', blockedByTasks: failedIds,
      acceptanceEvidence: rejectTaskEvidence(entry.acceptanceEvidence, 'upstream_failed', failedIds.join(', ')),
    };
  }
  return downstream;
}

export async function writeAtomicFile(target, content) {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function persistTaskLedger({ taskLedger, persistenceDir, tracer }) {
  if (persistenceDir) {
    await mkdir(persistenceDir, { recursive: true, mode: 0o700 });
    await writeAtomicFile(path.join(persistenceDir, 'task-ledger.json'), JSON.stringify(taskLedger, null, 2) + '\n');
  }
  tracer?.registerArtifact({
    nodeId: 'coding', name: 'task-ledger.json', title: 'Per-task candidate and acceptance evidence',
    kind: 'json', content: taskLedger,
  });
}

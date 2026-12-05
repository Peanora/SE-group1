import { browserItemTextFailure, browserItemLocatorFailure, browserMembershipFailure } from './verification-browser-item-text.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { lstat, mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'acorn';
import { isDeepStrictEqual } from 'node:util';
import { PLANNED_TASK_LIMIT, PLANNED_TASK_MODEL_CALL_LIMIT } from '../public/planned-task-limits.js';
import { getModelConfig, snapshotModelControls } from './planner.mjs';
import { guardModelContent } from './model-content-guard.mjs';
import { createProjectCodeModel } from './project-code-model.mjs';
import { createProjectReviewModel } from './project-review-model.mjs';
import { startPlannedWebExecution, isPlannedWebTaskAccepted, isPlannedWebDeliveryAccepted, plannedExecutionPolicyHash, assertPlannedEvolutionAcceptance, assertPlannedBrowserDependency, browserItemOrderMismatch, disconnectedSortHint, browserMissingMembershipEvidence, browserMissingPercentageSuffix, browserFailedDragMove, browserCssDataImageHint, browserZeroPercentage, confirmedHistoricalBrowserFailure, statsRenderCallSiteHint, httpPageControlFeedback, httpRequestExitDiagnostic, PLANNED_EXECUTION_TIMEOUT_MS } from './planned-web-executor.mjs';
import { compileTaskManifest } from './verification-contract.mjs';
import { approvedParentCardDeletion } from './planned-browser-delete-contract.mjs';
import { historicalReviewedGate } from './planned-web-executor.mjs';
import { reconcilePlannedReviewIssues } from './planned-review-issues.mjs';
import { inspectWorkerEvolution, openWorkerEvolutionBinding } from './planned-worker-evolution-binding.mjs';
import { createPlannedCheckpoints } from './planned-checkpoint.mjs';
import { readProjectFiles } from './project-files.mjs';
import { verifyWebShell } from './web-delivery.mjs';
import { createPlannedDelivery } from './planned-delivery.mjs';
import { estimatePlannedCost, normalizeModelPricing } from './planned-model-cost.mjs';
import { inspectPlannedSource, assertPlannedSource, plannedSourceReferenceFiles, resolvePlannedSourceReviewOwner, PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS } from './planned-source.mjs';
import { inspectWorkerRetrySources, retryReviewEvidenceHash, retryReviewOrigin, retryTaskHistory, unconsumedReviewAdvice, validTaskRepairAdvice } from './planned-retry-sources.mjs';
import { createPlannedPreviews } from './planned-preview.mjs';
import { plannedCommandEvidence } from './planned-command-evidence.mjs';
import { currentGraphFailureRecord, currentReviewBlocker, numericBrowserText, plannedFailureHelp } from './planned-failure-help.mjs';
import { browserScenarioChecks } from './browser-scenario-contract.mjs';
import { scopedStartupRouteHint } from './browser-repair-diagnostics.mjs';
import { completedSerialPrefix, completedPrefixTask, failedBeforeAnyDependencyTask, priorScopeAfterRedundantRetry } from './planned-completed-prefix.mjs';
import { startPlannedTaskExecution, isPlannedTaskRunAccepted, plannedTaskIntegration, inspectPlannedTaskGraph } from './planned-task-executor.mjs';
import { inspectVerificationPlanning, hasDependencyExecutionDefinition, dependencyExecutionDefinitionReason } from './verification-planning-service.mjs';
import { executionWorkflowTask } from './workflow-module.mjs';
import { candidateRevalidationTarget } from './planned-candidate-revalidation.mjs';
import { openPlannedWorkerStore } from './planned-worker-store.mjs';
import { verifyInterruptedWorker } from './planned-worker-interruption.mjs';
import { isPendingWorkerDeliveryPolicy, isPreviousWorkerDeliveryPolicy } from './planned-worker-delivery-policy.mjs';
import { createApprovedWorkerJob, inspectWorkerRepair, workerHash, workerModelConfigRevision, workerPolicyHash, workerRepairEvidenceHash } from './planned-worker-contract.mjs';
import { launchPlannedWorker, attachPlannedWorker, launchResumedPlannedWorker } from './planned-worker-client.mjs';
import { verifyWorkerResult, verifyHistoricalWorkerResult, verifyWorkerOutcome, historicalTaskReplayGate, historicalTaskReviewContinuationGate, createCompletedPrefixReviewVerifier, readSignedWorkerAuthorization, readSettledFailedWorkerGraph, verifyPausedWorkerCheckpoint, assertWorkerGenerationEvidence, verifyRetiredWorkerCancellation, assertVerifiedRetiredWorkerCancellation, confirmWorkerExit } from './planned-worker-seals.mjs';
import { createLocalExecutionSubject, describeExecutionSubject, assertExecutionSubjectCurrent } from './team-access.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
const need = (value, status, code, message) => { if (!value) fail(status, code, message); };
const ID = /^[A-Za-z0-9_-]{1,128}$/u, HASH = /^[a-f0-9]{64}$/u;
const executionRecipes = [
  { id: 'sequential', maxConcurrency: 1 },
  { id: 'parallel', maxConcurrency: 2 },
];
const availableRecipes = budget => executionRecipes.filter(recipe => recipe.maxConcurrency <= (budget.maxConcurrency ?? 2));
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const browserSourcePath = name => /^public\/.+\.(?:html|[cm]?js)$/u.test(name);
// Serial tasks may share exact paths. Keep distinct spellings for the source validator.
const planWritablePaths = tasks => [...new Set(tasks.flatMap(task => task.writePaths ?? task.suggestedFiles))];
const diagnosisText = (value, limit = 500) => typeof value !== 'string' ? ''
  : value.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, limit).trimEnd().toWellFormed();

// Used only after the service authenticates the settled graph. Each batch extends
// the previous fixed candidate, so the references can be offered as one chain.
export function serialRetryAncestors(graph) {
  const { tasks, batches, integrationTaskId } = graph;
  if (tasks.length < 2 || batches.length !== tasks.length || graph.merges?.length !== 0) return [];
  const ancestors = [];
  for (const batch of batches) {
    if (batch.taskIds.length !== 1) return [];
    const task = tasks.find(item => item.id === batch.taskIds[0]), previous = ancestors.at(-1);
    const record = task?.record;
    if (!record || batch.baseCommit !== record.baseCommit
      || task.dependsOn.length !== (previous ? 1 : 0)
      || previous && (task.dependsOn[0] !== previous.id || previous.candidateCommit !== batch.baseCommit
        || previous.record.versions.at(-1)?.sourceHash !== record.initialSource?.sourceHash)) return [];
    if (task.id === integrationTaskId) return ancestors.length === tasks.length - 1 && task.status === 'failed' ? ancestors : [];
    if (task.status !== 'completed' || batch.status !== 'completed' || task.candidateCommit !== batch.candidateCommit) return [];
    ancestors.push(task);
  }
  return [];
}

export function retryableInitialNavigation(record, manifest) {
  const version = record?.versions.at(-1), gate = version?.acceptance, browser = gate?.browser;
  if (record?.taskExecution?.integration !== true || record.terminationConfirmed !== true || gate?.review !== null
    || gate.phase !== 'testing' || !confirmedHistoricalBrowserFailure(record, version, manifest)) return false;
  const passedHttp = report => report?.status === 'passed' && report.terminationConfirmed === true
    && report.checks?.length > 0 && report.checks.every(check => check.passed === true)
    && ['projectId', 'runId', 'specRevision', 'planRevision', 'taskId', 'attemptId', 'manifestHash', 'candidateCommit'].every(key => report.binding?.[key] === record[key])
    && report.sourceHash === version.sourceHash && report.binding.sourceHash === version.sourceHash;
  if (!passedHttp(version.selfCheck) || !passedHttp(gate.test)) return false;
  const failures = browser.checks.filter(check => check.passed === false && check.actual !== '未执行，未获得通过结论');
  if (failures.length !== 1 || manifest.browser.steps[0]?.op !== 'goto') return false;
  const firstId = manifest.browser.steps[0].id;
  const view = ['DESKTOP', 'MOBILE'].find(viewport => failures[0].id === `BROWSER-${viewport}-${firstId}`);
  if (!view || browser.checks.some(check => !check.passed && !check.id.startsWith(`BROWSER-${view}-`))) return false;
  try {
    const observation = JSON.parse(failures[0].actual);
    return observation.operation === 'goto' && observation.observed === null && observation.currentGuardSatisfied === true
      && Object.keys(observation.guardFailures ?? {}).length === 0;
  } catch { return false; }
}

/** A signed final failure can identify a required artifact the final task cannot write. */
export function missingApprovedUpstreamArtifact(graph, grant) {
  if (graph?.status !== 'failed' || graph.terminationConfirmed !== true || !grant?.manifest
    || graph.manifestHash !== grant.manifest.manifestHash) return null;
  const { manifest, task } = grant;
  const integration = graph.tasks.find(item => item.id === graph.integrationTaskId);
  const record = integration?.record, version = record?.versions.at(-1), check = version?.selfCheck;
  if (integration?.status !== 'failed' || record?.status !== 'failed' || record.terminationConfirmed !== true
    || record.taskExecution?.integration !== true || record.taskExecution.taskSetHash !== manifest.taskSetHash
    || record.taskId !== integration.id || record.attemptId !== integration.attemptId || record.taskExecution.attemptId !== record.attemptId
    || record.candidateCommit !== integration.candidateCommit || record.candidateCommit !== version?.commit
    || check?.status !== 'failed' || check.terminationConfirmed !== true || check.manifestHash !== manifest.manifestHash
    || check.policyHash !== manifest.policyHash || check.sourceHash !== version.sourceHash || check.binding?.sourceHash !== version.sourceHash
    || !['projectId', 'runId', 'specRevision', 'planRevision', 'taskId', 'attemptId', 'manifestHash', 'candidateCommit'].every(key => check.binding[key] === record[key])
    || check.checks?.length !== manifest.checks.length || !manifest.checks.every(rule => check.checks.filter(item => item.id === rule.id).length === 1)) return null;
  const finalTask = task.tasks.find(item => item.id === integration.id);
  if (!finalTask) return null;
  const ancestors = new Set(), pending = [...finalTask.dependsOn];
  while (pending.length) {
    const id = pending.pop();
    if (ancestors.has(id)) continue;
    const parent = task.tasks.find(item => item.id === id);
    if (!parent) return null;
    ancestors.add(id);
    pending.push(...parent.dependsOn);
  }
  const targets = new Map();
  for (const step of manifest.steps) {
    if (step.type !== 'artifact' || !['layout', 'delivery'].includes(step.artifact.kind)) continue;
    const result = check.checks.find(item => item.stepId === step.id && item.id === `ARTIFACT_${step.id}`);
    if (result?.passed !== false || result.executed !== true) continue;
    let paths;
    try { paths = JSON.parse(result.actual).missingPaths; } catch { continue; }
    if (!Array.isArray(paths)) continue;
    for (const file of paths) {
      if (!step.artifact.paths.includes(file) || finalTask.writePaths.includes(file)) continue;
      const owners = task.tasks.filter(item => item.id !== integration.id && item.writePaths.includes(file));
      if (owners.length !== 1 || !ancestors.has(owners[0].id)
        || graph.tasks.find(item => item.id === owners[0].id)?.status !== 'completed') return null;
      targets.set(file, { path: file, taskId: owners[0].id, integrationCandidateCommit: record.candidateCommit });
    }
  }
  return targets.size === 1 ? targets.values().next().value : null;
}

export function retryableLauncherDocumentation(record, manifest) {
  const version = record?.versions.at(-1), gate = version?.acceptance;
  if (!version || record.status !== 'failed' || record.taskExecution?.integration !== true
    || record.candidateCommit !== version.commit || gate?.status !== 'changes_requested'
    || !historicalReviewedGate(record, version, manifest)) return false;
  const blocking = gate.issues.filter(issue => issue.severity === 'blocking' && issue.status !== 'resolved');
  const docs = new Set(manifest.steps.flatMap(step => step.type === 'artifact'
    && step.artifact.kind === 'readme' ? [step.artifact.path] : []));
  return blocking.length > 0 && blocking.length === gate.review.openBlockingIssues && blocking.every(issue => {
    const description = `${issue.message} ${issue.evidence}`;
    return docs.has(issue.file) && /(?:npm start|EXECUTION_SANDBOX_EXE)/u.test(description) && /(?:启动|launch|startup)/iu.test(description);
  });
}

// Used exclusively for advice on a fresh run. The caller authenticates the settled graph
// and original grant; dispatch additionally replays both records and their private receipts.
export function integrationReviewRepairTargets(graph, grant, { includeIssue = false } = {}) {
  if (graph?.profileId !== 'planned-task-run-v1' || graph.status !== 'failed' || graph.terminationConfirmed !== true
    || !grant?.manifest || graph.manifestHash !== grant.manifest.manifestHash) return [];
  const definitions = new Map(grant.task.tasks.map(task => [task.id, task]));
  const integration = graph.tasks.find(task => task.id === graph.integrationTaskId), record = integration?.record;
  function matchesPlan(task) {
    const definition = definitions.get(task?.id), result = task?.record;
    return definition && result && result.taskId === task.id && result.attemptId === task.attemptId
      && result.taskExecution?.attemptId === task.attemptId && result.taskExecution.taskId === task.id
      && result.taskExecution.taskSetHash === grant.manifest.taskSetHash && result.candidateCommit === task.candidateCommit
      && result.versions.at(-1)?.commit === task.candidateCommit
      && ['projectId', 'runId', 'specRevision', 'planRevision'].every(key => result[key] === graph[key])
      && workerHash(task.dependsOn) === workerHash(definition.dependsOn)
      && [task.writePaths, result.writablePaths].every(paths => Array.isArray(paths)
        && workerHash([...paths].sort()) === workerHash([...(definition.writePaths ?? definition.suggestedFiles)].sort()));
  }
  if (!matchesPlan(integration) || integration.status !== 'failed' || record.status !== 'failed' || record.taskExecution.integration !== true) return [];
  const reviewed = record.versions.findLast(version => version.acceptance?.review?.status === 'completed'), gate = reviewed?.acceptance;
  if (gate?.status !== 'changes_requested' || !historicalReviewedGate(record, reviewed, grant.manifest)) return [];
  const open = gate.issues.filter(issue => issue.status === 'open' && issue.severity === 'blocking');
  if (!open.length || open.length !== gate.review.openBlockingIssues) return [];
  const ancestors = new Set();
  function visit(id) {
    for (const parent of definitions.get(id)?.dependsOn ?? []) {
      if (!ancestors.has(parent)) { ancestors.add(parent); visit(parent); }
    }
  }
  visit(integration.id);
  const owners = graph.tasks.filter(task => {
    if (!ancestors.has(task.id) || !matchesPlan(task)) return false;
    const scoped = compileTaskManifest({ manifest: grant.manifest, taskId: task.id, tasks: grant.task.tasks });
    return historicalTaskReplayGate(task, scoped);
  });
  return open.flatMap(issue => {
    if (integration.writePaths.includes(issue.file) || !/^ISSUE-[a-f0-9]{20}$/u.test(issue.id)) return [];
    const fields = ['severity', 'file', 'line', 'message', 'evidence'];
    const original = Object.fromEntries(fields.map(key => [key, issue[key]]));
    const [identified] = reconcilePlannedReviewIssues({ result: { issues: [original], resolutions: [] }, previousIssues: [], commit: issue.originCommit }).issues;
    const attested = identified.id === issue.id && (issue.originCommit === reviewed.commit
      ? gate.review.issues.some(item => fields.every(key => item[key] === issue[key]))
      : issue.checkedCommit === reviewed.commit && gate.review.resolutions.some(resolution => resolution.id === issue.id && resolution.status === 'open'));
    if (!attested) return [];
    const eligibleAncestors = owners.filter(task => task.writePaths.includes(issue.file)).map(task => ({ taskId: task.id, candidateCommit: task.candidateCommit }));
    return eligibleAncestors.length ? [{ reviewIssueId: issue.id, reviewCandidateCommit: reviewed.commit, integrationTaskId: integration.id,
      file: issue.file, line: issue.line, eligibleAncestors, ...(includeIssue ? { issue: original } : {}) }] : [];
  });
}

export function browserDeleteFailureMatches(browser, deletion) {
  const failures = browser.checks.filter(check => check.passed === false && check.actual !== '未执行，未获得通过结论');
  if (!failures.length || failures.length > 2) return false;
  return failures.every(failure => {
    const view = ['DESKTOP', 'MOBILE'].find(item => failure.id === `BROWSER-${item}-${deletion.resultStepId}`);
    const passed = stepId => browser.checks.some(check => check.id === `BROWSER-${view}-${stepId}` && check.passed === true);
    if (!view || !passed(deletion.deleteStepId) || !passed(deletion.beforeStepId) || failure.expected !== deletion.afterCount) return false;
    try {
      const actual = JSON.parse(failure.actual);
      return actual.operation === 'count' && actual.testId === deletion.itemTestId && actual.expected === deletion.afterCount
        && actual.observed?.count === deletion.beforeCount && actual.currentGuardSatisfied === true
        && Object.keys(actual.guardFailures ?? {}).length === 0;
    } catch { return false; }
  });
}

/** Attribute a complete final browser failure to the owner of the approved deletion. */
export function integrationBrowserDeleteRepairTarget(graph, grant) {
  if (graph?.profileId !== 'planned-task-run-v1' || graph.status !== 'failed' || graph.terminationConfirmed !== true
    || !grant?.manifest || graph.manifestHash !== grant.manifest.manifestHash) return null;
  const { manifest, task } = grant;
  const integration = graph.tasks.find(item => item.id === graph.integrationTaskId), record = integration?.record;
  const version = record?.versions.at(-1), gate = version?.acceptance, browser = gate?.browser;
  if (integration?.status !== 'failed' || record?.status !== 'failed' || record.taskExecution?.integration !== true
    || record.taskId !== integration.id || record.attemptId !== integration.attemptId
    || record.taskExecution.attemptId !== record.attemptId || record.taskExecution.taskSetHash !== manifest.taskSetHash
    || record.candidateCommit !== integration.candidateCommit || record.candidateCommit !== version?.commit
    || !['projectId', 'runId', 'specRevision', 'planRevision'].every(key => record[key] === graph[key])
    || gate?.phase !== 'testing' || gate.review !== null || gate.errors?.length !== 0
    || !confirmedHistoricalBrowserFailure(record, version, manifest)) return null;
  const stopped = process => process?.status === 'stopped' && process.terminationConfirmed === true && process.exitCode === 0
    && process.stopAcknowledged === true && process.sourceUnchanged === true;
  const passedHttp = report => report?.status === 'passed' && report.terminationConfirmed === true
    && report.manifestHash === manifest.manifestHash && report.policyHash === manifest.policyHash && report.sourceHash === version.sourceHash
    && report.checks?.length === manifest.checks.length && report.checks.every((check, index) => check.passed === true && check.id === manifest.checks[index].id)
    && ['projectId', 'runId', 'specRevision', 'planRevision', 'taskId', 'attemptId', 'manifestHash', 'candidateCommit'].every(key => report.binding?.[key] === record[key])
    && report.binding.sourceHash === version.sourceHash && report.processes?.length && report.processes.every(stopped)
    && manifest.steps.filter(step => step.type === 'artifact' && step.artifact.kind === 'node-tests')
      .every(step => report.artifactProcesses?.filter(process => process.stepId === step.id && stopped(process)).length === 1);
  if (!passedHttp(version.selfCheck) || !passedHttp(gate.test)) return null;
  const owners = task.tasks.map(item => approvedParentCardDeletion(manifest, task, item.id)).filter(proof => proof?.responsibility === 'implement');
  if (owners.length !== 1) return null;
  const [deletion] = owners, taskId = deletion.ownerTaskId;
  const owner = graph.tasks.find(item => item.id === taskId);
  if (!owner || owner.id === integration.id || !owner.writePaths.some(file => browserSourcePath(file) && !integration.writePaths.includes(file))
    || !/^[a-f0-9]{40}$/u.test(owner.candidateCommit)) return null;
  const scoped = compileTaskManifest({ manifest, taskId, tasks: task.tasks });
  if (!historicalTaskReplayGate(owner, scoped) || !browserDeleteFailureMatches(browser, deletion)) return null;
  return { checkId: deletion.resultStepId, candidateCommit: record.candidateCommit, taskId, ownerCandidateCommit: owner.candidateCommit };
}

// Only report literal route evidence from verified files, never application text or logs.
export function homepageStaticRouteHint(files) {
  const app = files.find(file => file.path === 'src/app.mjs')?.content;
  if (!app) return '';
  const handler = /^[\t ]*if\s*\(([^()\n]*===\s*['"]\/['"][^()\n]*)\)\s*\{?\s*return\s+(?:await\s+)?([A-Za-z_]\w{0,63})\(\s*['"]([\w-]{1,50}\.html)['"]\s*\)/mu.exec(app);
  if (!handler || !/\bmethod\s*===\s*['"]GET['"]/u.test(handler[1])) return '';
  const [, , helper, filename] = handler;
  const imported = [...app.matchAll(/^[\t ]*import\s*\{\s*([A-Za-z_]\w{0,63})\s*\}\s*from\s*['"]\.\/([\w-]{1,64}\.mjs)['"]/gmu)]
    .find(match => match[1] === helper);
  if (!imported || !files.some(file => file.path === `public/${filename}`)) return '';
  const modulePath = `src/${imported[2]}`, code = files.find(file => file.path === modulePath)?.content;
  if (!code || !code.includes(`function ${helper}(`)) return '';
  const keys = new Set([...code.matchAll(/^[\t ]*['"](\/?[\w-]+\.html)['"]\s*:/gmu)].map(match => match[1]));
  if (!keys.has(`/${filename}`) || keys.has(filename)) return '';
  return `封存候选 src/app.mjs 的首页分支传入 ${helper}('${filename}')，${modulePath} 的静态表登记了 '/${filename}'。请核对前导斜杠，正确提供首页并为文件缺失返回有效的 404 响应。`;
}

function browserModuleImportHint(test, files) {
  if (test.reason !== 'test_failed' || !Number.isSafeInteger(test.line) || test.line < 1) return '';
  const line = files.find(file => file.path === test.file)?.content.split(/\r?\n/u)[test.line - 1];
  const localImport = /^\s*const [A-Za-z_$][\w$]* = await import\(['"](\.\.\/(?:\.\.\/)*public\/[\w./-]+\.[cm]?js)['"]\);?\s*$/u.exec(line ?? '')?.[1];
  if (!localImport) return '';
  const modulePath = path.posix.join(path.posix.dirname(test.file), localImport);
  const content = files.find(file => file.path === modulePath)?.content;
  if (!modulePath.startsWith('public/') || !content || Buffer.byteLength(content) > 256 * 1024) return '';
  try {
    const body = parse(content, { ecmaVersion: 'latest', sourceType: 'module' }).body;
    const needsBrowser = body.some(node => node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression'
      && node.expression.callee.type === 'MemberExpression' && node.expression.callee.object.name === 'document');
    return needsBrowser ? `该行在 Node 中直接加载 ${modulePath}，模块顶层访问 document。保留测试意图，使用有 DOM 的测试或静态核对模块声明，业务交互仍应实测。` : '';
  } catch { return ''; }
}

function priorityFilterDefaultHint(step, scenario, files, writablePaths) {
  if (!Array.isArray(writablePaths)) return '';
  const prior = scenario.steps.slice(0, scenario.steps.indexOf(step)).filter(item => item.session === step.session);
  const save = prior.findLastIndex(item => item.op === 'click' && item.testId === 'task-save-button');
  const form = prior.slice(0, save);
  const title = form.findLast(item => item.op === 'fill' && item.testId === 'task-title-input');
  const priority = form.findLast(item => item.op === 'select' && item.testId === 'task-priority-select');
  if (save < 0 || title?.value !== step.value || !/^(?:low|medium|high)$/u.test(priority?.value ?? '')
    || prior.at(-1)?.id !== prior[save].id || prior.some(item => item.testId === 'priority-filter-select')) return '';
  const pages = files.filter(file => writablePaths.includes(file.path) && /^public\/.+\.html$/u.test(file.path));
  const select = /<select\b(?=[^>]*\bdata-testid\s*=\s*["']priority-filter-select["'])[^>]*>([\s\S]*?)<\/select\s*>/giu;
  const controls = pages.flatMap(file => [...file.content.replace(/<!--[\s\S]*?-->/gu, '').matchAll(select)].map(match => ({ file, content: match[1] })));
  if (controls.length !== 1) return '';
  const [{ file, content }] = controls;
  const options = [...content.matchAll(/<option\b([^>]*)>/giu)].map(([, attributes]) => ({
    value: /(?:^|\s)value\s*=\s*["']([^"']*)["']/iu.exec(attributes)?.[1],
    selected: /(?:^|\s)selected(?:\s|=|$)/iu.test(attributes),
    disabled: /(?:^|\s)disabled(?:\s|=|$)/iu.test(attributes),
  }));
  if (options.some(option => option.disabled || option.value === undefined)
    || options.filter(option => option.selected).length > 1 || !options.some(option => option.value === '')) return '';
  const defaultValue = (options.find(option => option.selected) ?? options[0])?.value;
  const query = files.find(item => /^public\/.+\.m?js$/u.test(item.path)
    && /\.set\(\s*['"]priority['"]\s*,\s*\w+\.priorityFilter\.value\s*\)/u.test(item.content));
  if (!query || !/^(?:low|medium|high)$/u.test(defaultValue ?? '') || defaultValue === priority.value) return '';
  return `${file.path} 的 priority-filter-select 初始值是 ${defaultValue}，${query.path} 将该值用于查询，而刚保存的卡片为 ${priority.value}。请核对首次查询并让空值「全部」作为默认选项，保留主动筛选行为。`;
}

export function verifiedBrowserFailureCheckIds(record, manifest) {
  const version = record?.versions?.at(-1);
  if (!manifest?.browser || !confirmedHistoricalBrowserFailure(record, version, manifest)) return [];
  const approved = browserScenarioChecks(manifest.browser);
  return ['DESKTOP', 'MOBILE'].flatMap(view => {
    const prefix = `BROWSER-${view}-`;
    const failure = version.acceptance.browser.checks.find(check => check.id.startsWith(prefix) && check.passed === false);
    const rule = approved.find(check => check.id === failure?.id);
    const step = manifest.browser.steps.find(item => prefix + item.id === failure?.id);
    if (!step || !rule || !isDeepStrictEqual(failure.expected, rule.expected)) return [];
    try {
      const actual = JSON.parse(failure.actual);
      return actual.operation === step.op && actual.testId === (step.testId ?? null) ? [rule.id] : [];
    } catch { return []; }
  });
}

export async function graphFailureDiagnosis(record, browserDefinition, loadSource, loadTaskManifest, engineeringContract, repairContext) {
  const version = record?.versions?.at(-1), gate = version?.acceptance;
  const blocking = currentReviewBlocker(version);
  if (diagnosisText(blocking?.message)) return diagnosisText(`独立代码审查的阻塞项：${diagnosisText(blocking.message, 380)}。若需要确认交互，请用页面内可操作控件，浏览器守卫会拦截原生对话框。`);
  const projectTests = (version?.nodeTestDiagnostics ?? []).flatMap(item => item.diagnostics ?? []).filter(item =>
    typeof item.file === 'string' && /^tests\/[A-Za-z0-9_./-]+\.test\.mjs$/u.test(item.file)
    && ['assertion_failed', 'test_failed', 'test_file_failed'].includes(item.reason)).slice(0, 4);
  if (projectTests.length) {
    const source = await loadSource(record);
    return diagnosisText(`同版隔离复测定位项目测试失败：${projectTests.map(item => {
      const line = [item.line, item.caseLine].find(value => Number.isSafeInteger(value) && value > 0);
      return `${diagnosisText(item.file, 96)}${line ? ` 第${line}行` : ''} ${item.reason}。${browserModuleImportHint(item, source)}`;
    }).join(' ')} 核对测试和真实实现后按原验收复测。`);
  }
  const browsers = ['DESKTOP', 'MOBILE'].flatMap(view => {
    const prefix = `BROWSER-${view}-`;
    const check = gate?.browser?.checks?.find(item => item.passed === false && typeof item.id === 'string' && item.id.startsWith(prefix)
      && typeof item.actual === 'string' && item.actual.startsWith('{'));
    return check ? [{ check, stepId: check.id.slice(prefix.length) }] : [];
  });
  if (browsers.length === 2 && browsers[0].stepId === browsers[1].stepId && browsers[0].check.actual === browsers[1].check.actual) browsers.pop();
  let files;
  const diagnosed = [];
  const statsFindings = new Set();
  for (const { check: browser, stepId } of browsers) {
    try {
      const observation = JSON.parse(browser.actual);
      const { operation, testId, expected, observed, guardFailures } = observation;
      const browserStep = browserDefinition?.steps?.find(step => step.id === stepId);
      const checkId = diagnosisText(browser.id, 100);
      if (repairContext && guardFailures?.console_error === 1) {
        const manifest = loadTaskManifest();
        if (verifiedBrowserFailureCheckIds(record, manifest).includes(browser.id)) {
          files ??= await loadSource(record);
          const startup = scopedStartupRouteHint({ step: browserStep, observation, manifest, engineeringContract, ...repairContext,
            taskId: record.taskId, files, writablePaths: record.writablePaths });
          if (startup) return diagnosisText(`实测浏览器 ${checkId}。 ${startup}`);
        }
      }
      if (browserStep?.op === 'goto' && observed?.status === 200 && observed.sameTarget === true && guardFailures?.console_error > 0) {
        files ??= await loadSource(record);
        const css = browserCssDataImageHint(browserStep, observation, files);
        if (css) {
          diagnosed.push(`实测浏览器 ${checkId}。${css}`);
          continue;
        }
      }
      const order = operation === 'itemOrder' && browserStep && browserItemOrderMismatch(browserDefinition, browserStep, observation);
      const percent = browserMissingPercentageSuffix(browserStep, observation);
      const zero = browserZeroPercentage(browserStep, observation);
      if (zero) {
        const manifest = loadTaskManifest();
        if (manifest && manifest.browser.steps.some(item => item.id === stepId && item.op === 'text' && item.testId === zero.testId && item.value === zero.expected)
          && confirmedHistoricalBrowserFailure(record, version, manifest)) {
          files ??= await loadSource(record);
          const hint = statsRenderCallSiteHint(zero, files, record.writablePaths);
          if (hint) {
            const key = JSON.stringify([stepId, zero]);
            if (!statsFindings.has(key)) diagnosed.push(`实测浏览器 ${checkId} 的 ${zero.testId} 预期 ${zero.expected}，实测 ${zero.observed}。${hint}`);
            statsFindings.add(key);
            continue;
          }
        }
      }
      if (browserFailedDragMove(browserStep, observation, [])) {
        files ??= await loadSource(record);
        const drag = browserFailedDragMove(browserStep, observation, files);
        diagnosed.push(`实测浏览器 ${checkId} 找到了唯一可见的 ${drag.source} 和 ${drag.target}，拖放后卡片仍未进入目标。${drag.hint}`);
        continue;
      }
      if (order) {
        if (order.phase === 'after_sort') {
          const manifest = loadTaskManifest();
          if (manifest && confirmedHistoricalBrowserFailure(record, version, manifest)) {
            const scoped = manifest.browser.steps.find(item => item.id === stepId);
            const scopedOrder = browserItemOrderMismatch(manifest.browser, scoped, observation);
            if (scopedOrder?.phase === 'after_sort') {
              files ??= await loadSource(record);
              const hint = disconnectedSortHint(scopedOrder, manifest.browser, scoped, gate.browser, browser.id.split('-')[1], files, record.writablePaths);
              if (hint) order.hint = hint;
            }
          }
        }
        diagnosed.push(`实测浏览器 ${checkId} 失败，按原断言给条目编号，预期顺序 ${order.expectedOrder.join('、')}，实测顺序 ${order.observedOrder.join('、')}。${order.hint}`);
        continue;
      }
      if (percent) {
        diagnosed.push(`实测浏览器 ${checkId}：${percent.testId} 元素应显示 ${percent.expected}，实测 ${percent.observed}。${percent.hint}`);
        continue;
      }
      if (browserMissingMembershipEvidence(browserStep, observation, [])) {
        files ??= await loadSource(record);
        const manifest = loadTaskManifest?.();
        const priority = manifest && confirmedHistoricalBrowserFailure(record, version, manifest)
          ? priorityFilterDefaultHint(browserStep, browserDefinition, files, record.writablePaths) : '';
        if (priority) {
          diagnosed.push(`实测浏览器 ${checkId} 在保存卡片后找不到它。${priority}`);
          continue;
        }
        const mismatch = browserMissingMembershipEvidence(browserStep, observation, files)?.possibleDomBindingMismatch;
        if (mismatch) {
          diagnosed.push(`实测浏览器 ${checkId} 找到列表但没有预期条目。` +
            `原封存候选 ${mismatch.pages[0]} 只声明 data-testid="${mismatch.testId}"，${mismatch.scripts[0]} 却通过 getElementById 查找。` +
            '新候选要让列表渲染和事件监听使用页面上的同一容器标识，并以原清单重新验证。');
          continue;
        }
      }
      if (operation === 'click' && browserStep?.op === 'click' && browserStep.itemTestId && testId === browserStep.testId
        && observation.currentGuardSatisfied === true && observed?.itemCount === 1 && observed.itemVisible === true && observed.controlCount === 1) {
        diagnosed.push(`实测浏览器 ${checkId} 找到了唯一条目及 ${diagnosisText(testId, 64)} 控件，但未完成点击。核对保存后的乐观渲染和异步读回是否连着重建同一张卡片。等待读回后只渲染一次，或按条目 ID 保留节点；保留祖先的编辑和提交行为。`);
        continue;
      }
      const actual = Object.fromEntries(['status', 'count', 'itemCount', 'targetCount', 'controlCount', 'visible', 'itemVisible', 'withinTarget', 'width', 'scroll']
        .filter(key => ['number', 'boolean'].includes(typeof observed?.[key])).map(key => [key, observed[key]]));
      const text = operation === 'text' ? numericBrowserText(observed?.text) : null;
      if (text !== null) actual.text = text;
      const guards = ['console_error', 'page_error', 'navigation', 'external_request', 'websocket', 'dialog', 'download']
        .filter(key => Number.isInteger(guardFailures?.[key]) && guardFailures[key] > 0);
      const expectedSummary = operation === 'itemOrder' ? '见原清单' : diagnosisText(JSON.stringify(expected), 140) || '见原清单';
      diagnosed.push(`实测浏览器 ${checkId} 失败，操作 ${diagnosisText(operation, 50)}，选择器 ${diagnosisText(testId, 90) || '无'}，预期 ${expectedSummary}，实测 ${JSON.stringify(actual)}${guards.length ? `，浏览器守卫 ${guards.join('、')}` : ''}。`);
    } catch (error) {
      if (error.reconciliationRequired === true) throw error;
      /* Fall back to the named functional check. */
    }
  }
  if (diagnosed.length) return diagnosisText(diagnosed.map(item => diagnosisText(item, diagnosed.length > 1 ? 249 : 500)).join(' '));
  for (const report of [gate?.test, version?.selfCheck]) {
    if (report?.status !== 'failed') continue;
    const manifest = loadTaskManifest();
    if (!manifest) continue;
    const binding = { ...record, sourceHash: version.sourceHash, candidateCommit: version.commit };
    const { pageControlHint } = httpPageControlFeedback(report, binding, manifest, engineeringContract);
    if (pageControlHint) return diagnosisText(pageControlHint);
    if (!report.processes?.some(process => process.stopReason === 'unexpected_exit')) continue;
    const exit = httpRequestExitDiagnostic(report, binding, manifest);
    if (!exit) continue;
    const step = manifest.steps.find(item => item.id === exit.stepId);
    const hint = step?.request?.method === 'GET' && step.request.path === '/' ? homepageStaticRouteHint(await loadSource(record)) : '';
    return diagnosisText(`实测 ${exit.method} 请求 ${diagnosisText(exit.requestId, 80)} 时应用进程异常退出。${hint || exit.hint}`);
  }
  const functional = [...(gate?.test?.checks ?? []), ...(version?.selfCheck?.checks ?? [])]
    .find(check => check.passed === false && typeof check.id === 'string' && typeof check.actual === 'string' && !check.actual.includes('未执行'));
  if (functional) return diagnosisText(`实测功能检查 ${diagnosisText(functional.id, 100)} 失败，预期 ${diagnosisText(functional.expected, 120) || '见原清单'}，实际 ${diagnosisText(functional.actual, 160)}。`);
  return '';
}
function input(raw, names, structuredField) {
  need(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.getOwnPropertySymbols(raw).length === 0, 400, 'invalid_input', '执行请求格式无效。');
  const own = Object.getOwnPropertyDescriptors(raw);
  need(Object.keys(own).length === names.length && names.every(key => own[key]?.enumerable && Object.hasOwn(own[key], 'value') && (key === structuredField || typeof own[key].value === 'string' && own[key].value)), 400, 'invalid_input', '执行字段缺失或包含未授权字段。');
  const result = Object.fromEntries(names.map(key => [key, own[key].value]));
  for (const key of ['projectId', 'runId', 'executionId', 'proposalId']) if (result[key] !== undefined) need(ID.test(result[key]), 400, 'invalid_id', '执行编号无效。');
  return result;
}
async function rootDirectory(raw) {
  need(typeof raw === 'string' && path.isAbsolute(raw) && !raw.includes('\0') && path.resolve(raw) !== path.parse(raw).root, 500, 'invalid_root', '研发执行需要专用绝对目录。');
  const absolute = path.resolve(raw); let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await lstat(current); need(stat.isDirectory() && !stat.isSymbolicLink() && samePath(await realpath(current), current), 500, 'invalid_root', '执行目录及父链不能链接到别处。');
  }
  return absolute;
}

/** Single-controller planned development; no serialized client verdict or workspace is accepted. */
export async function createPlannedExecutionService({ rootDir, verificationService, getPlanningSync, withCheckpoint, config, getConfig, getReviewConfig, executable = process.env.EXECUTION_SANDBOX_EXE, timeoutMs = PLANNED_EXECUTION_TIMEOUT_MS, dependencies = {} } = {}) {
  need(typeof getPlanningSync === 'function' && typeof withCheckpoint === 'function', 500, 'invalid_config', '缺少当前规划或项目检查点。');
  need(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= PLANNED_EXECUTION_TIMEOUT_MS, 500, 'invalid_config', '研发执行总时限无效。');
  const verifiedEntry = typeof verificationService?.withApprovedExecution === 'function' && typeof verificationService?.assertFrozenExecution === 'function';
  need(dependencies && Object.keys(dependencies).every(key => ['startExecution', 'createProvider', 'createReviewer', 'startPreviewRuntime', 'hasExternalActivity', 'requiresExecutionSubject', 'loadBrowserDriver'].includes(key) && typeof dependencies[key] === 'function'), 500, 'invalid_config', '内部执行适配器无效。');
  const useWorkers = !['startExecution', 'createProvider', 'createReviewer'].some(key => dependencies[key]);
  const validatorRevision = workerPolicyHash();
  const root = await rootDirectory(rootDir), filename = path.join(root, 'planned.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { const stat = await lstat(filename + suffix); need(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && samePath(await realpath(filename + suffix), filename + suffix), 500, 'invalid_root', '执行数据库不可使用链接。'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  need([getConfig, getReviewConfig].every(value => value === undefined || typeof value === 'function'), 500, 'invalid_config', '模型配置入口无效。');
  const initialPublicConfig = getModelConfig(), initialConfig = structuredClone(config ?? { baseUrl: initialPublicConfig.baseUrl, model: initialPublicConfig.model, apiKey: process.env.LLM_API_KEY || '' });
  try { const controls = snapshotModelControls(initialConfig); Object.assign(initialConfig, { thinking: controls.thinking, jsonMode: controls.jsonMode }); } catch { /* Keep invalid controls visible as not-ready. */ }
  let workerReady = true;
  const modelSecrets = new Set();
  function modelSelection() {
    let settings = {}, reviewSettings = {}, modelPrices, ready = false;
    try {
      const freeze = value => {
        const supplied = structuredClone(value), controls = snapshotModelControls(supplied);
        const result = Object.freeze({ baseUrl: supplied.baseUrl, model: supplied.model, apiKey: supplied.apiKey ?? '', thinking: controls.thinking, jsonMode: controls.jsonMode,
          ...(supplied.codexExecutable ? { codexExecutable: supplied.codexExecutable } : {}) });
        if (result.apiKey) modelSecrets.add(result.apiKey);
        const price = normalizeModelPricing(supplied.pricing);
        return { result, price: price && typeof result.model === 'string' ? { model: result.model.trim(), ...price } : null };
      };
      const coding = freeze(getConfig ? getConfig() : initialConfig), review = getReviewConfig ? freeze(getReviewConfig()) : coding;
      settings = coding.result;
      reviewSettings = review.result;
      ready = [settings, reviewSettings].every(value => {
        const url = new URL(value.baseUrl);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
          && typeof value.model === 'string' && !!value.model.trim() && value.model.length <= 200
          && ![...modelSecrets].some(key => guardModelContent(value.model, key, 1000).credentialResponse);
      }) && (!!getConfig || config !== undefined || initialPublicConfig.configured);
      if (ready && (coding.price || review.price)) modelPrices = { ...(coding.price ? { coding: coding.price } : {}), ...(review.price ? { review: review.price } : {}) };
    } catch { /* Invalid configuration disables paid admission. */ }
    const rawModelName = typeof settings.model === 'string' && settings.model.length <= 200 ? settings.model : '';
    const displayModel = [...modelSecrets].some(key => guardModelContent(rawModelName, key, 1000).credentialResponse) ? '模型名称配置无效' : rawModelName;
    return { settings, reviewSettings, modelPrices, ready, displayModel,
      workerConfig: getReviewConfig ? { ...settings, reviewConfig: reviewSettings } : settings };
  }
  function sandboxSetupIssue() {
    if (typeof executable !== 'string' || !executable.trim()) return '请配置 EXECUTION_SANDBOX_EXE，指定本机的 Windows MXC 执行程序。';
    if (!path.isAbsolute(executable)) return 'EXECUTION_SANDBOX_EXE 必须是本机 Windows MXC 执行程序的绝对路径。';
    try { if (statSync(executable, { throwIfNoEntry: false })?.isFile()) return null; }
    catch { /* Show a stable diagnostic without exposing machine paths or runtime errors. */ }
    return 'EXECUTION_SANDBOX_EXE 指向的 Windows MXC 执行程序不可用。请更新路径并重启工作台。';
  }
  function preparationIssue(selected = modelSelection()) {
    if (!checkpoints.available()) return '本地交付凭据不可用，请恢复备份后重新启动；未开始模型请求。';
    if (!verifiedEntry || !workerReady) return '验收审批或研发 Worker 尚不可用。';
    if (!selected.ready) return '请在 Agent 角色中配置有效的编码和代码审查模型。';
    return sandboxSetupIssue();
  }
  const standardBudget = Object.freeze({ maxCalls: 3, maxReviewCalls: 3, timeoutMs });
  const reservationFor = budget => budget.attemptModelCalls ?? budget.maxCalls + budget.maxReviewCalls;
  const isTaskRun = record => record?.profileId === 'planned-task-run-v1';
  const graphModelLimitsValid = budget => [budget.maxCalls, budget.maxReviewCalls].every(limit => Number.isInteger(limit) && limit >= 1 && limit <= 3)
    && (budget.taskLimit === undefined || budget.attemptModelCalls === budget.taskLimit * (budget.maxCalls + budget.maxReviewCalls)
      && budget.attemptModelCalls <= PLANNED_TASK_MODEL_CALL_LIMIT);
  const frozenBudgetFor = definitions => {
    const taskLimit = Math.max(1, ...definitions.filter(item => item.current && item.approved && item.proposal?.browser)
      .map(item => item.proposal.taskScopes?.length ?? 1).filter(count => count >= 1 && count <= PLANNED_TASK_LIMIT));
    if (taskLimit <= 1) return standardBudget;
    const maxCallsPerRole = Math.min(standardBudget.maxCalls, Math.floor(PLANNED_TASK_MODEL_CALL_LIMIT / (2 * taskLimit)));
    return { ...standardBudget, taskLimit, maxCalls: maxCallsPerRole, maxReviewCalls: maxCallsPerRole,
      maxConcurrency: 2, maxIntegrationReworks: 1, attemptModelCalls: taskLimit * 2 * maxCallsPerRole };
  };
  const admissionBudget = (row, definitions, dependencyPlanRevision) => {
    const scope = frozenBudgetFor(definitions);
    if (!row) return scope;
    const { maxAttempts, totalModelCalls, dependencyPlanRevision: savedRevision, ...budget } = JSON.parse(row.budget);
    // A newly approved explicit graph may change the task count. Separate
    // execution rows keep their original limits and the run keeps cumulative usage.
    if (dependencyPlanRevision && savedRevision !== dependencyPlanRevision && row.reserved_calls === 0 && scope.taskLimit
      && graphModelLimitsValid(budget)) {
      return { ...budget, ...scope, maxConcurrency: budget.maxConcurrency ?? scope.maxConcurrency,
        maxIntegrationReworks: budget.maxIntegrationReworks ?? scope.maxIntegrationReworks };
    }
    return { ...budget, timeoutMs };
  };
  const supportsDefinition = (item, budget, graphSupported = true) => item.current && item.approved && !item.archiveOnly && item.proposal?.browser && (item.proposal.taskScopes?.length ?? 1) <= (budget.taskLimit ?? 1)
    && ((item.proposal.taskScopes?.length ?? 1) <= 1 || graphSupported);
  const currentTaskContext = (projectId, runId, planning = getPlanningSync(projectId, runId)) => {
    const snapshot = inspectVerificationPlanning(planning, projectId, runId);
    return { ...snapshot.context.task, requirements: structuredClone(snapshot.context.requirements), engineeringContract: snapshot.context.engineeringContract };
  };
  function persistedPlanning({ projectId, runId }) {
    try { return getPlanningSync(projectId, runId); }
    catch (error) { if (error?.status !== 409) throw error; return null; }
  }
  function graphAdmissionIssue({ projectId, runId }, planning) {
    try { inspectPlannedTaskGraph(currentTaskContext(projectId, runId, planning)); }
    catch (error) {
      return error?.code === 'unsupported_task_graph' ? error.hint ?? error.message : '无法校验当前批准计划的执行条件，请刷新并核对当前版本。';
    }
    return null;
  }
  const contract = (budget, selected = modelSelection(), dependencyPlanRevision) => {
    const publicSettings = value => ({ model: value.model ?? '', endpoint: typeof value.baseUrl === 'string' ? value.baseUrl.trim().replace(/\/+$/u, '') : '', thinking: value.thinking, jsonMode: value.jsonMode,
      ...(value.codexExecutable ? { codexExecutable: value.codexExecutable } : {}) });
    return digest({ version: 'planned-execution-v3', policy: plannedExecutionPolicyHash, budget, coding: publicSettings(selected.settings), review: publicSettings(selected.reviewSettings), modelPrices: selected.modelPrices, checkpointInstance: checkpoints?.instanceId ?? null,
      ...(dependencyPlanRevision ? { dependencyPlanRevision } : {}) });
  };
  const db = new DatabaseSync(filename), owner = randomUUID(), states = new Map(), manifests = new Map(), verifiedRecords = new Map(), deliveryRecords = new Map(), barriers = new Set();
  const restoredCheckpoints = new Map(), historicalWorkerChecks = new Map(), restorationErrors = new Map(), restoring = new Map(), observedWorkerStops = new Set(); let closed = false, closing = false, shutdownPromise;
  const interruptedSummaries = new Map();
  const restorationControllers = new Map(), attemptedRestorations = new Set(), rejectedArtifacts = new Set(), evidenceChecks = new Map();
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA trusted_schema=OFF;
    CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY,token TEXT,pid INTEGER);
    CREATE TABLE IF NOT EXISTS executions(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,run_id TEXT NOT NULL,proposal_id TEXT NOT NULL,definition_revision TEXT NOT NULL,owner TEXT NOT NULL,
      status TEXT NOT NULL,active INTEGER NOT NULL,control INTEGER NOT NULL,binding TEXT,budget TEXT NOT NULL,record TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS active_project ON executions(project_id) WHERE active=1;
    CREATE TABLE IF NOT EXISTS budgets(project_id TEXT,run_id TEXT,budget TEXT NOT NULL,attempts INTEGER NOT NULL,used_calls INTEGER NOT NULL,reserved_calls INTEGER NOT NULL,PRIMARY KEY(project_id,run_id));
    CREATE TABLE IF NOT EXISTS accepted_checkpoints(execution_id TEXT PRIMARY KEY,seal TEXT NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS worker_outbox(execution_id TEXT PRIMARY KEY,job_id TEXT UNIQUE NOT NULL,phase TEXT NOT NULL,
    grant_hash TEXT,settled INTEGER NOT NULL DEFAULT 0,result_hash TEXT);`);
  db.exec('CREATE TABLE IF NOT EXISTS candidate_revalidations(request_key TEXT PRIMARY KEY,source_execution_id TEXT NOT NULL,execution_id TEXT UNIQUE NOT NULL);');
  db.exec('CREATE TABLE IF NOT EXISTS checkpoint_restorations(execution_id TEXT PRIMARY KEY,status TEXT NOT NULL,details TEXT NOT NULL,at TEXT NOT NULL);');
  db.exec('CREATE TABLE IF NOT EXISTS cancellation_diagnostics(execution_id TEXT PRIMARY KEY,stage TEXT NOT NULL,code TEXT NOT NULL,at TEXT NOT NULL);');
  db.exec('CREATE TABLE IF NOT EXISTS artifact_checks(execution_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,owner TEXT NOT NULL,active INTEGER NOT NULL,status TEXT NOT NULL,details TEXT NOT NULL);');
  db.exec(`CREATE TABLE IF NOT EXISTS evolution_start_authority(id INTEGER PRIMARY KEY CHECK(id=1), nonce TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS evolution_starts(intent_id TEXT PRIMARY KEY,evolution_id TEXT NOT NULL,evolution_revision TEXT NOT NULL,
      execution_id TEXT UNIQUE NOT NULL,UNIQUE(evolution_id,evolution_revision));`);
  function transaction(work) { db.exec('BEGIN IMMEDIATE'); try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } }
  try { transaction(() => {
    const old = db.prepare('SELECT * FROM owner WHERE id=1').get(); let alive = false;
    if (old?.token) { try { process.kill(old.pid, 0); alive = true; } catch (error) { alive = error.code !== 'ESRCH'; } }
    need(!alive, 409, 'service_owned', '研发执行目录已有活动控制器。');
    db.prepare('INSERT OR IGNORE INTO evolution_start_authority VALUES(1,?)').run(randomUUID());
    db.prepare("UPDATE executions SET status='reconciliation_required',control=control+1 WHERE active=1 AND NOT EXISTS(SELECT 1 FROM worker_outbox w WHERE w.execution_id=executions.id)").run();
    db.prepare('INSERT INTO owner VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,pid=excluded.pid').run(owner, process.pid);
  }); } catch (error) { db.close(); throw error; }
  let checkpoints, previews, workerStore;
  try { checkpoints = await createPlannedCheckpoints({ rootDir: root, hasCheckpoints: !!db.prepare('SELECT 1 FROM accepted_checkpoints LIMIT 1').get() }); }
  catch (error) { db.prepare('UPDATE owner SET token=NULL,pid=NULL WHERE token=?').run(owner); db.close(); throw error; }
  const owns = () => !closed && db.prepare('SELECT token FROM owner WHERE id=1').get()?.token === owner;
  const available = () => { need(owns() && !closing, 503, 'service_closed', '研发执行控制器正在停止或归属已失效。'); };
  const evolutionStartAuthority = db.prepare('SELECT nonce FROM evolution_start_authority WHERE id=1').get().nonce;
  function findEvolutionStart(raw) {
    available();
    const intent = input(raw, ['projectId', 'runId', 'proposalId', 'revision', 'evolutionId', 'evolutionRevision', 'intentId', 'authority']);
    need([intent.evolutionId, intent.intentId].every(value => ID.test(value)) && [intent.revision, intent.evolutionRevision].every(value => HASH.test(value)),
      400, 'invalid_evolution_start', '演进启动标识无效。');
    need(intent.authority === evolutionStartAuthority && db.prepare('SELECT nonce FROM evolution_start_authority WHERE id=1').get()?.nonce === intent.authority,
      409, 'evolution_start_authority_changed', '原演进执行账本无法核对。');
    const links = db.prepare(`SELECT s.intent_id,s.evolution_id,s.evolution_revision,e.id,e.project_id,e.run_id,e.proposal_id,e.definition_revision
      FROM evolution_starts s LEFT JOIN executions e ON e.id=s.execution_id WHERE s.intent_id=? OR (s.evolution_id=? AND s.evolution_revision=?)`)
      .all(intent.intentId, intent.evolutionId, intent.evolutionRevision);
    if (!links.length) return null;
    const [link] = links;
    need(links.length === 1 && link.intent_id === intent.intentId && link.evolution_id === intent.evolutionId && link.evolution_revision === intent.evolutionRevision
      && link.id && link.project_id === intent.projectId && link.run_id === intent.runId && link.proposal_id === intent.proposalId && link.definition_revision === intent.revision,
    409, 'evolution_start_mismatch', '原演进执行预留与当前启动意图不符。');
    return link.id;
  }
  const externalActivity = pid => { try { const value = dependencies.hasExternalActivity?.(pid); return !!value || !!value?.then; } catch { return true; } };
  const active = pid => !!db.prepare('SELECT 1 FROM executions WHERE project_id=? AND active=1').get(pid) || !!db.prepare('SELECT 1 FROM artifact_checks WHERE project_id=? AND active=1').get(pid) || !!previews?.hasActivity(pid) || externalActivity(pid);
  const select = id => db.prepare('SELECT * FROM executions WHERE id=?').get(id);
  const latestDefinitionExecution = ({ projectId, runId, proposalId, revision }) => db.prepare('SELECT * FROM executions WHERE project_id=? AND run_id=? AND proposal_id=? AND definition_revision=? ORDER BY created_at DESC,id DESC LIMIT 1')
    .get(projectId, runId, proposalId, revision);
  const budgetRow = (pid, rid) => db.prepare('SELECT * FROM budgets WHERE project_id=? AND run_id=?').get(pid, rid);
  const rowFor = value => { const row = select(value.executionId); need(row?.project_id === value.projectId && row.run_id === value.runId, 404, 'not_found', '未找到该研发执行。'); return row; };
  function current(row, readBindings) {
    if (!row.binding) return false;
    try {
      const binding = JSON.parse(row.binding);
      const key = JSON.stringify([row.project_id, row.run_id, row.proposal_id, row.definition_revision]);
      let actual = readBindings?.get(key);
      if (actual === undefined) {
        try { actual = verificationService.assertFrozenExecution({ projectId: row.project_id, runId: row.run_id, proposalId: row.proposal_id, revision: row.definition_revision }); }
        catch { actual = null; }
        readBindings?.set(key, actual);
      }
      return actual !== null && ['projectId', 'runId', 'sourceRevision', 'sourceGeneration', 'specRevision', 'planRevision', 'engineeringHash', 'contextHash', 'policyHash'].every(field => actual[field] === binding[field]);
    } catch { return false; }
  }
  function deliveryState(row, readBindings) {
    const record = row.record ? JSON.parse(row.record) : null, manifest = manifests.get(row.id), isCurrent = current(row, readBindings);
    const final = isTaskRun(record) ? record.integration : record, delivery = deliveryRecords.get(row.id) ?? verifiedRecords.get(row.id);
    const verified = verifiedRecords.get(row.id), accepted = isCurrent && row.status === 'accepted' && !row.active && !!manifest && !!verified
      && digest(verified) === digest(record) && isPlannedWebDeliveryAccepted({ record: delivery, manifest, checkpoint: restoredCheckpoints.get(row.id), executionId: row.id });
    return { record, manifest, isCurrent, final, delivery, verified, accepted };
  }
  function publicRow(row, definition, engineeringContract, readBindings) {
    const { record, isCurrent, final, accepted } = deliveryState(row, readBindings);
    const { modelPrices, ...budget } = JSON.parse(row.budget);
    const preview = previews?.read({ projectId: row.project_id, runId: row.run_id, executionId: row.id }) ?? null;
    const previewBusy = !!previews?.hasActivity(row.project_id);
    let workerSubjectCurrent = true;
    try { const intent = workerIntent(row.id); if (intent) { need(workerStore, 409, 'worker_unavailable', 'Worker尚不可核对。'); assertExecutionSubjectCurrent(workerStore.get(intent.job_id)?.authorization?.body?.subject); } } catch { workerSubjectCurrent = false; }
    const candidateReports = isTaskRun(record) ? (record.tasks ?? []).flatMap(task => [task.record, ...(task.history ?? [])]).filter(Boolean) : final ? [final] : [];
    const reviewReports = isTaskRun(record) ? (record.tasks ?? []).flatMap(task => [...(task.history ?? []), task.record]).filter(Boolean) : candidateReports;
    const reworks = candidateReports.flatMap(report => (report.events ?? []).filter(event => event.type === 'automatic_rework'));
    const lastRework = reworks.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    const liveReports = isTaskRun(record) ? (record.tasks ?? []).map(task => task.record).filter(report => report && !report.finishedAt) : candidateReports;
    const failureRecord = isTaskRun(record) ? currentGraphFailureRecord(record) : final;
    const failedTaskId = isTaskRun(record) && record.tasks?.some(task => task.status === 'failed' && task.record === failureRecord)
      && ID.test(failureRecord?.taskId ?? '') ? failureRecord.taskId : null;
    const whole = liveReports.at(-1) ?? final ?? (row.status === 'failed' ? failureRecord : null);
    const version = whole?.versions?.at(-1), gate = version?.acceptance;
    let failureHelp = plannedFailureHelp({ record: failureRecord && { ...failureRecord, status: row.status }, definition, engineeringContract, taskId: failedTaskId });
    const itemText = row.status === 'failed' && definition && engineeringContract && browserItemTextFailure({ definition, engineeringContract, browserReport: gate?.browser });
    if (itemText) failureHelp = { title: '条目标题检查误读了整行按钮文字', detail: '原检查把条目标题与内部按钮全文混为一体。原失败保留，须修订计划及清单，保留精确标题和单条数量后重新独立验收。',
      action: 'review_checklist', code: 'browser_item_text_mismatch', checkId: itemText.stepId };
    const itemLocator = row.status === 'failed' && definition && engineeringContract && browserItemLocatorFailure({ definition, browserReport: gate?.browser });
    if (itemLocator) failureHelp = { title: '同名条目使验收点击目标不唯一', detail: '真实页面发现多个同名条目，原清单仅按标题点击而没有唯一目标。保留原候选和失败，先修订独立数据场景再验收。',
      action: 'review_checklist', code: 'browser_item_locator_ambiguous', checkId: itemLocator.stepId };
    const membership = row.status === 'failed' && definition && browserMembershipFailure({ definition, browserReport: gate?.browser });
    if (membership) failureHelp = { title: '同名条目检查没有声明精确数量', detail: '原下一步已批准同名条目的精确数量，但成员观察默认只准1条。保留失败，用该批准数量正式修订并重新验收。',
      action: 'review_checklist', code: 'browser_item_membership_ambiguous', checkId: membership.stepId };
    const workflow = { reworkCount: reworks.length + (record?.reworks?.length ?? 0), cause: lastRework?.cause ?? null,
      reviewPending: gate?.phase === 'review' && gate?.status === 'checking',
      testing: liveReports.some(report => report.status === 'validating'), selfCheck: liveReports.some(report => report.status === 'self_check'),
      errorCode: whole?.errorCode ?? null,
      stage: gate ? gate.phase === 'review' || gate.review?.status === 'completed' && gate.test?.status === 'passed' && gate.browser?.status === 'passed' ? 'review' : 'testing'
        : version?.selfCheck ? 'self_check' : 'coding' };
    const interruption = interruptedSummaries.get(row.id);
    const preparationIntent = record?.errorCode === 'worker_preparation_failed' ? workerIntent(row.id) : null;
    const preparationFailure = !row.active && row.status === 'failed' && record?.kind === 'controller_admission'
      && record.requestState === 'not_started' && record.terminationConfirmed === true && record.totalModelCalls === 0
      && record.modelCalls?.length === 0 && record.usage?.inputTokens === 0 && record.usage?.outputTokens === 0
      && preparationIntent?.phase === 'stopped_before_dispatch' && preparationIntent.settled === 1
      && preparationIntent.job_id === row.id && preparationIntent.grant_hash === null && preparationIntent.result_hash === null;
    const recovery = preparationFailure ? { kind: 'verified_preparation_failure', unknownCallIds: [] }
      : interruption && !row.active && row.status === 'failed' && interruption.recordText === row.record
        ? { kind: 'verified_local_interruption', unknownCallIds: [...interruption.unknownCallIds] } : null;
    return { id: row.id, projectId: row.project_id, runId: row.run_id, proposalId: row.proposal_id, revision: row.definition_revision,
      ...(recovery ? { recovery } : {}),
      kind: 'planned_web', status: row.status, current: isCurrent, active: !!row.active, createdAt: row.created_at, updatedAt: row.updated_at,
      ...(record?.candidateRevalidation ? { candidateRevalidation: record.candidateRevalidation } : {}),
      validatorRevision, manifestHash: record?.manifestHash ?? null,
      ...(record?.failureClassification ? { failureClassification: record.failureClassification } : {}),
      executionEngine: db.prepare('SELECT 1 FROM worker_outbox WHERE execution_id=?').get(row.id) ? 'persistent_worker' : 'in_process',
      recoverySupported: !!db.prepare('SELECT 1 FROM worker_outbox WHERE execution_id=?').get(row.id),
      budget, candidateCommit: final?.candidateCommit ?? null, baseCommit: final?.baseCommit ?? null, diff: final?.diff ?? '',
      usage: row.status === 'reconciliation_required' ? { inputTokens: null, outputTokens: null } : record?.usage ?? { inputTokens: null, outputTokens: null }, totalModelCalls: record?.totalModelCalls ?? (row.status === 'reconciliation_required' ? null : 0),
      ...(modelPrices ? { modelPrices } : {}),
      costEstimate: estimatePlannedCost(record, modelPrices, !row.active && row.status !== 'reconciliation_required' && record?.terminationConfirmed === true),
      preview, commands: plannedCommandEvidence(record), workflow, ...(failureRecord?.failureClassification ? { failureClassification: failureRecord.failureClassification } : {}),
      ...(failureHelp ? { failureHelp: { ...failureHelp, ...(failedTaskId ? { taskId: failedTaskId } : {}) } } : {}),
      reviewHistory: reviewReports.flatMap(report => (report.versions ?? []).map(version => ({
        taskId: report.taskId ?? null, attemptId: report.attemptId ?? null, attempt: version.attempt ?? null,
        candidateCommit: version.commit, sourceHash: version.sourceHash,
        status: version.acceptance?.review?.status ?? 'not_started', summary: version.acceptance?.review?.summary ?? null,
        issues: version.acceptance?.issues ?? [], resolutions: version.acceptance?.review?.resolutions ?? [],
        errors: version.acceptance?.errors ?? [], error: version.acceptance?.review?.error ?? null,
        diagnostic: version.acceptance?.review?.diagnostic ?? null,
      }))),
      events: record?.events ?? [], error: record?.error ?? null, binding: row.binding ? JSON.parse(row.binding) : null,
      checks: final?.versions?.at(-1)?.acceptance ? { self: final.versions.at(-1).selfCheck?.checks ?? [],
        http: final.versions.at(-1).acceptance.test?.checks ?? [], browser: final.versions.at(-1).acceptance.browser?.checks ?? [],
        review: final.versions.at(-1).acceptance.review?.status ?? 'not_started', issues: final.versions.at(-1).acceptance.issues ?? [] } : null,
      executionMode: isTaskRun(record) ? 'task_dag' : 'whole_project', maxConcurrentTasks: record?.maxConcurrentTasks ?? null,
      tasks: isTaskRun(record) ? (Array.isArray(record.tasks) ? record.tasks : []).map(item => ({ id: item.id, title: item.title ?? item.id, ...(item.workflowModule ? { workflowModule: item.workflowModule } : {}), dependsOn: item.dependsOn, status: item.status, baseCommit: item.baseCommit ?? null, candidateCommit: item.candidateCommit ?? item.record?.candidateCommit ?? null,
        attemptId: item.attemptId ?? null, stage: item.record?.status ?? null, error: item.record?.error ?? null, errorCode: item.record?.errorCode ?? null,
        ...(item.record?.failureClassification ? { failureClassification: item.record.failureClassification } : {}),
        diff: item.record?.diff ?? '', usage: item.record?.usage ?? { inputTokens: null, outputTokens: null },
        history: (item.history ?? []).map(past => ({ attemptId: past.attemptId, candidateCommit: past.candidateCommit, status: past.status, errorCode: past.errorCode ?? null,
          totalModelCalls: past.totalModelCalls, usage: past.usage, checks: past.versions?.at(-1)?.acceptance ? { http: past.versions.at(-1).acceptance.test?.checks ?? [],
            browser: past.versions.at(-1).acceptance.browser?.checks ?? [], review: past.versions.at(-1).acceptance.review?.status ?? null, issues: past.versions.at(-1).acceptance.issues ?? [] } : null })),
        checks: item.record?.versions?.at(-1)?.acceptance ? { http: item.record.versions.at(-1).acceptance.test?.checks ?? [], browser: item.record.versions.at(-1).acceptance.browser?.checks ?? [],
          review: item.record.versions.at(-1).acceptance.review?.status ?? null, issues: item.record.versions.at(-1).acceptance.issues ?? [] } : null })) : [],
      modelCalls: (record?.modelCalls ?? []).map(({ id, role, kind, attempt, model, usage, finishReason, dispatched, requestState, receiptConfirmed, receiptHash, taskId, attemptId, candidateCommit, reviewRejection, startedAt, finishedAt }) => ({
        id, role, kind, attempt, model, usage, finishReason, dispatched, requestState, receiptConfirmed, receiptHash, taskId, attemptId, candidateCommit, startedAt, finishedAt,
        ...(reviewRejection ? { reviewRejection: { version: reviewRejection.version, reason: reviewRejection.reason,
          field: reviewRejection.field, ...(reviewRejection.position !== undefined ? { position: reviewRejection.position } : {}) } } : {}),
      })),
      accepted,
      checkpoint: { sealed: !!db.prepare('SELECT 1 FROM accepted_checkpoints WHERE execution_id=?').get(row.id), restored: accepted && restoredCheckpoints.has(row.id),
        message: restorationErrors.get(row.id) ?? (accepted && restoredCheckpoints.has(row.id) ? '同版本历史验收资格已恢复；未重新执行测试或Review。' : '') },
      actions: { canCancel: states.has(row.id) && !!row.active && (row.status !== 'reconciliation_required' || workerIntent(row.id)?.phase === 'retirement_cancel_intent') && !db.prepare('SELECT 1 FROM artifact_checks WHERE project_id=? AND active=1').get(row.project_id),
        canRetryCancellation: states.has(row.id) && !!row.active && row.status === 'reconciliation_required' && workerIntent(row.id)?.phase === 'retirement_cancel_intent'
          && !db.prepare('SELECT 1 FROM artifact_checks WHERE project_id=? AND active=1').get(row.project_id),
        canRevalidateCandidate: isCurrent && !row.active && row.status === 'failed' && workerIntent(row.id)?.phase === 'settled'
          && isTaskRun(record) && !active(row.project_id) && !barriers.has(row.project_id) && !preparationIssue(),
        canRecover: !!workerIntent(row.id) && !!row.active && ['paused', 'paused_recovery_ready'].includes(row.status) && !states.get(row.id)?.recovering && isCurrent && workerSubjectCurrent,
        canPause: isTaskRun(record) && states.has(row.id) && (!states.get(row.id).worker || !!states.get(row.id).client && !states.get(row.id).recovering) && !!row.active && row.status === 'running',
        canResume: isTaskRun(record) && states.has(row.id) && (!states.get(row.id).worker || !!states.get(row.id).client && !states.get(row.id).recovering) && !!row.active && ['pause_requested', 'paused'].includes(row.status),
        canPreview: accepted && !active(row.project_id) && !barriers.has(row.project_id) && !sandboxSetupIssue(),
        canStopPreview: preview?.actions.canStop === true,
        canDownload: accepted && !previewBusy, canRepair: isCurrent && !row.active && !active(row.project_id) && !barriers.has(row.project_id)
          && repairCandidate(row, record) && failureHelp?.action !== 'review_checklist' && !preparationIssue() } };
  }
  function repairCandidate(row, record) {
    return !!row && !row.active && ['failed', 'stopped', 'timed_out', 'accepted'].includes(row.status)
      && record?.profileId === 'planned-web-v1' && record.providerKind === 'model' && !record.evolutionSource
      && record.terminationConfirmed === true && record.versions?.length > 0 && typeof record.reportPath === 'string';
  }
  const workerIntent = id => db.prepare('SELECT * FROM worker_outbox WHERE execution_id=?').get(id);
  const workerInput = row => ({ projectId: row.project_id, runId: row.run_id, proposalId: row.proposal_id, revision: row.definition_revision,
    executionId: row.id, jobId: workerIntent(row.id).job_id });
  function workerAuthority(row) {
    need(typeof verificationService.workerExecution === 'function', 409, 'worker_authorization_unavailable', '当前服务无法恢复持久Worker审批。');
    const grant = verificationService.workerExecution(workerInput(row)); manifests.set(row.id, grant.manifest); return grant;
  }
  function settledGraph(row, record, binding, manifestHash) {
    const intent = workerIntent(row.id);
    if (!intent) return record;
    if (intent.phase === 'interruption_settled' && intent.settled === 1) {
      const proof = workerStore.interruptedOutcome(intent.job_id), job = workerStore.get(intent.job_id);
      need(proof && workerHash(proof.body) === intent.result_hash && proof.body.grantHash === intent.grant_hash && proof.body.graphHash === workerHash(record)
        && proof.body.executionId === row.id && proof.body.manifestHash === manifestHash && job.authorization.body.proposalId === row.proposal_id
        && job.authorization.body.revision === row.definition_revision && ['projectId','runId','specRevision','planRevision','sourceRevision','sourceGeneration']
          .every(key => job.authorization.body.binding[key] === binding[key]), 409, 'worker_interruption_evidence_changed', '本机中断核对与当前运行或候选图不一致。');
      return proof.graph;
    }
    if (intent.phase !== 'settled' || intent.settled !== 1) return null;
    return readSettledFailedWorkerGraph({ store: workerStore, jobId: intent.job_id, executionId: row.id, grantHash: intent.grant_hash,
      resultHash: intent.result_hash, record, binding, proposalId: row.proposal_id, revision: row.definition_revision, manifestHash });
  }
  function addressedReviewBlocker(blockers, advice) {
    return blockers.find(item => item.reviewIssueId === advice?.reviewIssueId && item.reviewCandidateCommit === advice.reviewCandidateCommit
      && item.eligibleAncestors.some(ancestor => ancestor.taskId === advice.taskId && ancestor.candidateCommit === advice.candidateCommit));
  }
  function checkTaskRepairAdvice(advice, previous, graph, manifestHash, blockers = [], browserDelete = null) {
    const task = graph?.tasks?.find(item => item.id === advice?.taskId);
    const blocker = addressedReviewBlocker(blockers, advice);
    const deletion = advice.browserCheckId && browserDelete?.checkId === advice.browserCheckId && browserDelete.candidateCommit === advice.browserCandidateCommit
      && browserDelete.taskId === advice.taskId && browserDelete.ownerCandidateCommit === advice.candidateCommit ? browserDelete : null;
    const ownsFailure = advice.reviewIssueId ? blocker : advice.browserCheckId ? deletion : task?.status === 'failed';
    need(validTaskRepairAdvice(advice, true) && advice.executionId === previous.id && advice.planRevision === JSON.parse(previous.binding).planRevision
      && advice.manifestHash === manifestHash && isTaskRun(graph) && graph.status === 'failed' && graph.terminationConfirmed === true
      && graph.manifestHash === manifestHash && ownsFailure && task?.record?.taskId === task.id
      && task.record.candidateCommit === advice.candidateCommit, 409, 'stale_task_advice', '诊断建议与当前已结算的失败任务及候选版本不一致。');
    need(![...modelSecrets].some(key => guardModelContent(advice.message, key).credentialResponse), 400, 'credential_input', '诊断建议包含模型配置凭据。');
    return blocker ?? deletion;
  }
  function prepareTaskRepairAdvice(raw) {
    available();
    const value = input(raw, ['projectId', 'runId', 'executionId', 'proposalId', 'revision', 'planRevision', 'manifestHash', 'updatedAt', 'repairAdvice'], 'repairAdvice');
    need(validTaskRepairAdvice(value.repairAdvice), 400, 'invalid_task_advice', '请提交失败任务编号、完整候选提交和 1 至 360 字的单行诊断建议。');
    const row = rowFor(value), run = persistedPlanning(value)?.run, state = run?.automaticDelivery;
    need(!row.active && row.status === 'failed' && row.id === latestDefinitionExecution(value)?.id && current(row)
      && run?.planRevision === value.planRevision && ['failed', 'interrupted'].includes(state?.status)
      && state.executionId === row.id && state.updatedAt === value.updatedAt, 409, 'stale_task_advice', '失败任务或授权版本已变化。');
    const bound = { ...value.repairAdvice, executionId: row.id, planRevision: value.planRevision, manifestHash: value.manifestHash, updatedAt: value.updatedAt };
    let graph, blockers, browserDelete;
    try {
      graph = settledGraph(row, JSON.parse(row.record), JSON.parse(row.binding), value.manifestHash);
      if ((bound.reviewIssueId || bound.browserCheckId) && workerIntent(row.id)?.phase === 'settled') {
        const grant = verificationService.workerExecution(workerInput(row), { historical: true });
        if (bound.reviewIssueId) blockers = integrationReviewRepairTargets(graph, grant);
        if (bound.browserCheckId) browserDelete = integrationBrowserDeleteRepairTarget(graph, grant);
      }
    } catch { /* Reject unverifiable source. */ }
    modelSelection();
    checkTaskRepairAdvice(bound, row, graph, value.manifestHash, blockers, browserDelete);
    return Object.freeze(bound);
  }

  function hasSettledUnsentReservation(row) {
    const intent = workerIntent(row.id), record = row.record && JSON.parse(row.record);
    return row.status === 'failed' && row.active === 0 && record?.kind === 'controller_admission'
      && record.errorCode === 'worker_preparation_failed' && record.requestState === 'not_started' && record.terminationConfirmed === true
      && record.totalModelCalls === 0 && record.modelCalls?.length === 0 && record.usage?.inputTokens === 0 && record.usage?.outputTokens === 0
      && intent?.phase === 'stopped_before_dispatch' && intent.settled === 1 && intent.grant_hash === null && intent.result_hash === null
      && workerStore?.get(row.id) === null;
  }

  async function priorGraphEvidence({ value, previous, selectedDefinition, tasks, repairAdvice, includeReviewBlockers = false, preserveCompleted = false, restoreScope }) {
    const binding = JSON.parse(previous.binding), manifestHash = selectedDefinition.manifestHash, writablePaths = planWritablePaths(tasks);
    let history = db.prepare(`WITH recent AS (
      SELECT id,created_at,record FROM executions WHERE project_id=? AND run_id=? AND proposal_id=? AND definition_revision=?
        AND status='failed' AND active=0 ORDER BY created_at DESC,id DESC LIMIT 20
      ) SELECT recent.id, json_extract(t.value,'$.id') AS task_id, json_extract(t.value,'$.status') AS task_status,
        json_extract(t.value,'$.record.candidateCommit') AS candidate_commit,
        EXISTS(SELECT 1 FROM json_each(t.value,'$.history') h WHERE json_extract(h.value,'$.candidateCommit') IS NOT NULL) AS has_earlier_candidate
        FROM recent, json_each(recent.record,'$.tasks') t WHERE json_extract(t.value,'$.status') IN ('completed','failed')
        ORDER BY recent.created_at DESC,recent.id DESC`).all(value.projectId, value.runId, value.proposalId, value.revision);
    let reviewedExecutionId = hasSettledUnsentReservation(previous) && history[0]?.id || previous.id;
    const authorities = new Map(), inspections = new Map(), retrySources = [], diagnostics = [], report = [];
    const includesReview = includeReviewBlockers || Boolean(repairAdvice?.reviewIssueId);
    const sourceWindow = includesReview || preserveCompleted ? PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS : 45_000;
    let deadline = Date.now() + sourceWindow;
    function authority(id) {
      if (authorities.has(id)) return authorities.get(id);
      const row = select(id), record = JSON.parse(row.record), intent = workerIntent(id);
      let verified;
      if (current(row) && isTaskRun(record) && record.status === 'failed' && record.terminationConfirmed === true && record.manifestHash === manifestHash) {
        if (!intent) verified = { graph: record };
        else if (['settled','interruption_settled'].includes(intent.phase) && intent.settled === 1) {
          try {
            const graph = settledGraph(row, record, binding, manifestHash);
            const interruption = intent.phase === 'interruption_settled' ? workerStore.interruptedOutcome(intent.job_id) : null;
            verified = { graph, ...(interruption?.body.unknownCallIds.length ? { interruptedWorker: { store: workerStore, jobId: intent.job_id } } : {}) };
            verified.grant = verificationService.workerExecution(workerInput(row), { historical: true });
          } catch { /* Historical data without the old frozen grant supplies no reference files. */ }
        }
      }
      authorities.set(id, verified);
      return verified;
    }
    let originalScope;
    const latestIntent = workerIntent(previous.id);
    if ((includeReviewBlockers || restoreScope) && latestIntent?.phase === 'settled' && authority(previous.id)?.grant) {
      try {
        const grant = readSignedWorkerAuthorization(workerStore, previous.id), prefix = grant.completedPrefix;
        if (prefix && workerIntent(prefix.executionId)?.result_hash === prefix.outcomeHash) {
          originalScope = priorScopeAfterRedundantRetry(authority(previous.id).graph, authority(prefix.executionId)?.graph, grant);
        }
      } catch { /* Without both signed task chains there is no original scope to resume. */ }
    }
    if (restoreScope) need(originalScope?.executionId === restoreScope.executionId && originalScope.taskId === restoreScope.taskId,
      409, 'original_scope_unverified', '原失败任务或其已通过依赖已变化，未派发返工。');
    if (originalScope) {
      const start = history.findIndex(row => row.id === originalScope.executionId);
      need(start >= 0, 409, 'original_scope_unverified', '原失败任务无法从同版执行账本核对。');
      reviewedExecutionId = originalScope.executionId;
      history = history.slice(start);
    }
    function taskEvidence(row) {
      const context = authority(row.id), task = context?.graph.tasks.find(item => item.id === row.task_id);
      if (!task || task.status !== row.task_status || (task.record?.candidateCommit ?? null) !== row.candidate_commit) return null;
      const { graph, grant } = context;
      let manifest;
      if (grant?.manifest.manifestHash === manifestHash) {
        try { manifest = task.id === graph.integrationTaskId ? grant.manifest : compileTaskManifest({ manifest: grant.manifest, taskId: task.id, tasks: grant.task.tasks }); }
        catch { /* No verified scope. */ }
      }
      return { task, grant, manifest, origin: row.id, interruptedWorker: context.interruptedWorker };
    }
    const latestReviewGraph = authority(reviewedExecutionId)?.graph;
    const pendingIntegration = latestReviewGraph?.tasks.find(task => task.id === latestReviewGraph.integrationTaskId);
    let carriedIntegrationReview;
    if (pendingIntegration?.status === 'pending' && !pendingIntegration.record && !pendingIntegration.history?.length
      && !latestReviewGraph.attempts?.some(item => item.taskId === pendingIntegration.id) && workerIntent(reviewedExecutionId)?.phase === 'settled') {
      try {
        const { retrySources } = readSignedWorkerAuthorization(workerStore, reviewedExecutionId);
        const source = retrySources?.find(item => item.taskId === pendingIntegration.id && item.reviewContinuation);
        if (source?.reviewContinuation?.sourceTaskManifestHash === manifestHash) carriedIntegrationReview = source;
      } catch { /* A pending final task only inherits independently authenticated review history. */ }
    }
    async function inspectCandidate(evidence, record) {
      const { task, manifest, grant } = evidence;
      if (!manifest || !record?.candidateCommit || record.taskId !== task.id || record.taskExecution?.taskId !== task.id
        || record.manifestHash !== manifest.manifestHash || record.taskExecution.taskSetHash !== grant.manifest.taskSetHash || record.runId !== value.runId) return { reason: 'scope_unverified' };
      if (inspections.has(record)) return inspections.get(record);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { reason: 'source_deadline' };
      const options = { binding, writablePaths, rootDir: root, reportPath: record.reportPath, expectedRecord: record, timeoutMs: remaining };
      const inspection = evidence.interruptedWorker && record.modelCalls?.some(call => call.dispatched === true && !call.receiptConfirmed)
        ? import('./planned-source.mjs').then(({ inspectInterruptedReferenceFiles }) => inspectInterruptedReferenceFiles({ ...options,
          referencePaths: task.writePaths, interruptedWorker: evidence.interruptedWorker }))
        : inspectPlannedSource(options).then(handle => ({ handle }));
      const result = inspection.catch(error => {
        if (error.reconciliationRequired === true) throw error;
        return { reason: error.code === 'source_interrupted' || Date.now() >= deadline ? 'source_deadline' : 'source_unverified' };
      });
      inspections.set(record, result);
      return result;
    }
    function reviewEvidence(row) {
      const evidence = taskEvidence(row);
      if (!evidence?.manifest || evidence.interruptedWorker || workerIntent(row.id)?.phase !== 'settled') return null;
      const integration = evidence.task.id === authority(row.id).graph.integrationTaskId;
      const integrationTaskHash = integration && (repairAdvice?.reviewIssueId || carriedIntegrationReview?.sourceExecutionId === row.id)
        ? workerHash(evidence.grant.task.tasks.find(task => task.id === evidence.task.id)) : undefined;
      return { record: evidence.task.record, reviewed: historicalTaskReviewContinuationGate(evidence.task, evidence.manifest, integrationTaskHash) };
    }
    async function pickSource(task, sources, reviewOrigin) {
      let reason = 'no_candidate';
      for (const row of sources) {
        if (Date.now() >= deadline && !authorities.has(row.id)) return { reason: 'source_deadline' };
        const evidence = taskEvidence(row);
        if (!evidence?.grant) { reason = 'scope_unverified'; continue; }
        // A later repair can end before it creates a commit. Earlier attempts in
        // this same authenticated task still have independently inspectable source.
        for (const record of [evidence.task.record, ...(evidence.task.history ?? []).slice().reverse()]) {
          if (!record?.candidateCommit) continue;
          const selected = await inspectCandidate(evidence, record);
          if (!selected.handle && !selected.files) { reason = selected.reason; continue; }
          const files = selected.files ?? plannedSourceReferenceFiles(selected.handle, task.writePaths ?? task.suggestedFiles);
          if (!files.length) { reason = 'no_task_writes'; continue; }
          if (files.some(file => [...modelSecrets].some(key => guardModelContent(file.content, key).credentialResponse || guardModelContent(file.path, key).credentialResponse))) {
            reason = 'source_not_shareable'; continue;
          }
          const source = { taskId: task.id, sourceExecutionId: row.id, candidateCommit: record.candidateCommit, files };
          let reviewBlockingIssueIds;
          const continuation = row === reviewOrigin, accepted = historicalTaskReplayGate(evidence.task, evidence.manifest);
          if (record === evidence.task.record && selected.handle && !evidence.interruptedWorker && (continuation || accepted)) {
            const audited = assertPlannedSource(selected.handle, binding, writablePaths), { provenance } = audited;
            const baseSourceHash = record.sourceReplay?.baseSourceHash ?? record.modelCalls.find(call => call.role === 'coding')?.inputSourceHash;
            if (HASH.test(baseSourceHash ?? '') && baseSourceHash !== provenance.sourceHash
              && baseSourceHash === (record.initialSource ?? record.taskSeed)?.sourceHash && provenance.sourceRunId === value.runId && provenance.sourceCommit === record.candidateCommit) {
              const descriptor = { baseSourceHash, sourceHash: provenance.sourceHash, shellHash: record.shellHash, sourceReportHash: provenance.sourceReportHash,
                sourceTaskManifestHash: evidence.manifest.manifestHash, sourceReportPath: path.relative(root, provenance.sourceReportPath).split(path.sep).join('/') };
              if (accepted) source.replay = descriptor;
              if (continuation && audited.previousIssues.length > 0 && ![...modelSecrets].some(key => guardModelContent(JSON.stringify(audited.previousIssues), key).credentialResponse)) {
                source.reviewContinuation = { ...descriptor, sourceEvidenceHash: retryReviewEvidenceHash(audited) };
                const reviewed = record.versions.findLast(version => version.acceptance?.review?.status === 'completed');
                const auditedIds = new Set(audited.previousIssues.map(issue => issue.id));
                const open = reviewed?.commit === record.candidateCommit
                  ? reviewed.acceptance.issues.filter(issue => issue.status === 'open' && issue.severity === 'blocking') : [];
                reviewBlockingIssueIds = open.every(issue => auditedIds.has(issue.id)) ? open.map(issue => issue.id) : [];
              }
            }
          }
          if (continuation && !source.reviewContinuation) { reason = 'review_evidence_unverified'; continue; }
          try { inspectWorkerRetrySources([source], tasks); } catch { reason = 'source_limit'; continue; }
          return { source, historicalTaskStatus: row.task_status, reviewBlockingIssueIds };
        }
      }
      return { reason };
    }
    async function recoverSerialSources() {
      const latestContext = authority(previous.id), latest = latestContext?.graph;
      if (repairAdvice || !latest) return null;
      const pendingIntegration = latest.tasks.find(task => task.id === latest.integrationTaskId)?.status === 'pending';
      const missing = !latestContext.interruptedWorker && missingApprovedUpstreamArtifact(latest, latestContext.grant);
      if (!pendingIntegration && !missing) return null;
      if (missing) {
        // This route checks both complete chains, including the replays' Git and receipt ancestry.
        deadline = Date.now() + 150_000;
        const failed = history.find(row => row.id === previous.id && row.task_id === latest.integrationTaskId);
        const evidence = failed && taskEvidence(failed);
        const inspected = evidence && await inspectCandidate(evidence, evidence.task.record);
        if (!inspected?.handle || assertPlannedSource(inspected.handle, binding, writablePaths).files.some(file => file.path === missing.path)) return null;
      }
      for (const [index, row] of history.entries()) {
        if (row.id === previous.id || row.task_id !== latest.integrationTaskId || row.task_status !== 'failed') continue;
        const context = authority(row.id), integration = taskEvidence(row);
        if (!context?.grant || context.interruptedWorker || !integration) continue;
        if (missing ? !retryableLauncherDocumentation(integration.task.record, integration.manifest)
          : !retryableInitialNavigation(integration.task.record, integration.manifest)) continue;
        const ancestors = serialRetryAncestors(context.graph);
        if (!ancestors.length) continue;
        const chain = ancestors.map(task => history.find(item => item.id === row.id && item.task_id === task.id));
        if (chain.some(item => {
          const earlier = item && taskEvidence(item);
          if (!earlier || !historicalTaskReplayGate(earlier.task, earlier.manifest)) return true;
          const base = (earlier.task.record.initialSource ?? earlier.task.record.taskSeed)?.sourceHash;
          // A newer failure on the same input needs diagnosis and repair even
          // when the earlier task happened to pass its own gates.
          return history.slice(0, index).some(other => {
            if (other.id === row.id || other.task_id !== item.task_id || other.task_status !== 'failed') return false;
            const record = taskEvidence(other)?.task.record;
            return (record?.initialSource ?? record?.taskSeed)?.sourceHash === base;
          });
        })) continue;
        if (missing) {
          const owner = chain.find(item => item.task_id === missing.taskId), owned = owner && taskEvidence(owner);
          const inspectedOwner = owned && await inspectCandidate(owned, owned.task.record);
          const inspectedIntegration = await inspectCandidate(integration, integration.task.record);
          if (!inspectedOwner?.handle || !inspectedIntegration.handle
            || !plannedSourceReferenceFiles(inspectedOwner.handle, owned.task.writePaths).some(file => file.path === missing.path)
            || !assertPlannedSource(inspectedIntegration.handle, binding, writablePaths).files.some(file => file.path === missing.path)) continue;
        }
        const selected = new Map();
        const rows = [...chain, row];
        for (let start = 0; start < rows.length; start += 2) {
          const batch = rows.slice(start, start + 2);
          const results = await Promise.allSettled(batch.map(item => {
            const task = tasks.find(candidate => candidate.id === item.task_id);
            return task ? pickSource(task, [item]) : null;
          }));
          const stopped = results.find(result => result.status === 'rejected');
          if (stopped) throw stopped.reason;
          for (const [i, result] of results.entries()) {
            const item = batch[i], source = result.value?.source;
            if (source?.candidateCommit === item.candidate_commit && (item === row || source.replay)) selected.set(item.task_id, result.value);
          }
          if (selected.size < start + batch.length) break;
        }
        if (selected.size !== tasks.length) continue;
        try { inspectWorkerRetrySources([...selected.values()].map(result => result.source), tasks); }
        catch { continue; }
        return { sources: selected, missing };
      }
      return null;
    }
    const integrationBrowserDelete = includeReviewBlockers || repairAdvice?.browserCheckId ? await verifiedBrowserDelete(previous.id) : null;
    const serialRecovery = await recoverSerialSources(), serialSources = serialRecovery?.sources ?? new Map();
    const choices = tasks.map(task => {
      const choices = retryTaskHistory(history, task.id);
      const reviewExecution = task.id === carriedIntegrationReview?.taskId ? carriedIntegrationReview.sourceExecutionId : reviewedExecutionId;
      return { task, ...choices, reviewOrigin: retryReviewOrigin(choices.history, reviewExecution, reviewEvidence) };
    }).filter(choice => choice.history.length);
    choices.sort((a, b) => Number(b.history[0].task_status === 'failed') - Number(a.history[0].task_status === 'failed'));
    // Two separate task sources can inspect files concurrently. References are admitted in
    // deterministic order under the original aggregate size and elapsed-time limits.
    for (let i = 0; i < choices.length; i += 2) {
      const batch = choices.slice(i, i + 2);
      const settled = await Promise.allSettled(batch.map(({ task, sources, reviewOrigin }) => {
        const exactBrowserOwner = repairAdvice?.browserCheckId && task.id === repairAdvice.taskId;
        const eligible = exactBrowserOwner ? sources.filter(row => row.id === previous.id && row.candidate_commit === repairAdvice.candidateCommit) : sources;
        if (reviewOrigin && eligible.includes(reviewOrigin)) return pickSource(task, [reviewOrigin], reviewOrigin);
        return serialSources.get(task.id) ?? pickSource(task, eligible);
      }));
      const stopped = settled.find(result => result.status === 'rejected');
      if (stopped) throw stopped.reason;
      for (const [index, choice] of batch.entries()) {
        const selected = settled[index].value, taskId = choice.task.id;
        if (selected.source) {
          try { inspectWorkerRetrySources([...retrySources, selected.source], tasks); retrySources.push(selected.source); }
          catch { selected.reason = 'source_limit'; }
        }
        const source = selected.reason ? null : selected.source;
        const requiredReview = choice.reviewOrigin !== null;
        if (requiredReview && !source?.reviewContinuation && !includeReviewBlockers) {
          throw Object.assign(new HttpError(409, `任务 ${taskId} 的历史审查证据尚未完整核对，已保留当前失败候选。`), { code: 'review_continuation_unverified' });
        }
        const summary = { taskId, reason: selected.reason ?? 'verified', sourceExecutionId: source?.sourceExecutionId ?? null,
          candidateCommit: source?.candidateCommit ?? null, fileCount: source?.files.length ?? 0,
          historicalTaskStatus: source ? selected.historicalTaskStatus : null, diagnosisCommit: null,
          ...(source?.reviewContinuation ? { reviewContinuationAvailable: true, reviewBlockingIssueIds: selected.reviewBlockingIssueIds } : {}) };
        const failedCandidate = authority(previous.id)?.graph.tasks.find(task => task.id === taskId)?.record;
        if (source?.sourceExecutionId === previous.id && source.candidateCommit === failedCandidate?.candidateCommit
          && failedCandidate.failureClassification?.route === 'coding_repair') summary.functionalFailureCheckIds = [...failedCandidate.failureClassification.checkIds];
        if (serialSources.has(taskId) && source && !source.replay) {
          summary.diagnosisCommit = source.candidateCommit;
          const message = serialRecovery.missing
            ? `原集成缺少上游任务 ${serialRecovery.missing.taskId} 交付的 ${serialRecovery.missing.path}。参考源码来自包含该文件且已通过独立 HTTP、项目证据及双视口浏览器验收的完整依赖链。先核对参考 README 是否已与受保护启动器一致。若参考文件均适用，请原样采用，通过 TASKFLOW-FILES/1、USE-REFERENCE、END-TASKFLOW-FILES 三行返回，交由平台重新验收与审查。若启动说明确有不符，只修订实际启动说明，保留已验证实现与测试。`
            : '参考集成候选的自检与独立 HTTP 均通过。一种视口通过，另一种停在首次导航且无页面观测。若参考文件与当前父版本一致，请原样采用所有参考文件，通过 TASKFLOW-FILES/1、USE-REFERENCE、END-TASKFLOW-FILES 三行返回，重新运行完整验收。';
          diagnostics.push({ taskId, message: diagnosisText(message) });
        }
        for (const row of serialSources.has(taskId) ? [] : choice.history) {
          const evidence = taskEvidence(row);
          if (!evidence) continue;
          if (evidence.task.status === 'completed') break;
          const record = evidence.task.record;
          const message = await graphFailureDiagnosis(record, selectedDefinition.proposal.browser, async record => {
            const result = await inspectCandidate(evidence, record);
            return result.files ?? (result.handle ? assertPlannedSource(result.handle, binding, writablePaths).files : []);
          }, () => evidence.manifest ?? null, evidence.grant?.task.engineeringContract, {
            parentDefinition: selectedDefinition.proposal, tasks: evidence.grant?.task.tasks,
          });
          if (!message || [...modelSecrets].some(key => guardModelContent(message, key, 2000).credentialResponse)) continue;
          summary.diagnosisCommit = row.candidate_commit;
          if (row.id === previous.id && record?.candidateCommit === source?.candidateCommit && source?.sourceExecutionId === row.id
            && (await inspectCandidate(evidence, record)).handle) {
            const ids = verifiedBrowserFailureCheckIds(record, evidence.manifest);
            if (ids.length) summary.browserFailureCheckIds = ids;
          }
          const origin = source && row.candidate_commit && source.candidateCommit !== row.candidate_commit
            ? `失败记录来自 ${row.candidate_commit.slice(0, 12)}，参考源码来自 ${source.candidateCommit.slice(0, 12)}。先核对该问题是否也存在于参考源码。 ` : '';
          diagnostics.push({ taskId, message: diagnosisText(origin + message) });
          break;
        }
        report.push(summary);
      }
    }
    async function verifiedReviewBlockers(id) {
      if (!history.some(row => row.id === id) || workerIntent(id)?.phase !== 'settled') return [];
      const context = authority(id), possible = integrationReviewRepairTargets(context?.graph, context?.grant, { includeIssue: true });
      if (!possible.length) return [];
      const row = history.find(item => item.id === id && item.task_id === context.graph.integrationTaskId);
      const evidence = row && taskEvidence(row);
      const inspected = evidence && await inspectCandidate(evidence, evidence.task.record);
      if (!inspected?.handle) return [];
      const result = [];
      for (const { issue, eligibleAncestors, ...blocker } of possible) {
        const verified = eligibleAncestors.filter(target => retrySources.some(source => source.taskId === target.taskId
          && source.sourceExecutionId === id && source.candidateCommit === target.candidateCommit));
        if (!verified.length) continue;
        const shared = eligibleAncestors.length > 1;
        const owner = shared ? await resolvePlannedSourceReviewOwner(inspected.handle, {
          issue, candidateCommit: blocker.reviewCandidateCommit, eligibleOwners: eligibleAncestors.map(({ taskId }) => {
            const record = context.graph.tasks.find(task => task.id === taskId).record;
            return { id: taskId, baseCommit: record.baseCommit, candidateCommit: record.candidateCommit };
          }),
        }) : null;
        const selected = owner && verified.find(item => item.taskId === owner.id);
        const reviewMessage = diagnosisText(issue.message, 280);
        result.push({ ...blocker, eligibleAncestors: selected ? [selected] : verified,
          ...(selected ? { ownerProof: 'git_review_line' } : shared ? { ownerProof: 'unresolved' } : {}),
          ...(reviewMessage && ![...modelSecrets].some(key => guardModelContent(reviewMessage, key).credentialResponse) ? { reviewMessage } : {}) });
      }
      return result;
    }
    async function verifiedBrowserDelete(id) {
      if (workerIntent(id)?.phase !== 'settled') return null;
      const context = authority(id), proof = integrationBrowserDeleteRepairTarget(context?.graph, context?.grant);
      if (!proof) return null;
      const integration = history.find(row => row.id === id && row.task_id === context.graph.integrationTaskId);
      const owner = history.find(row => row.id === id && row.task_id === proof.taskId);
      if (!integration || !owner) return null;
      for (const row of [integration, owner]) {
        const evidence = taskEvidence(row), result = evidence && await inspectCandidate(evidence, evidence.task.record);
        if (!result?.handle) return null;
        if (row === owner && !plannedSourceReferenceFiles(result.handle, evidence.task.writePaths).some(file => browserSourcePath(file.path)
          && !context.graph.tasks.find(item => item.id === context.graph.integrationTaskId).writePaths.includes(file.path))) return null;
      }
      return proof;
    }
    function attachAdvice(advice, blocker) {
      let diagnostic = diagnostics.find(row => row.taskId === advice.taskId);
      if (!diagnostic) {
        const message = blocker?.reviewIssueId ? `上次集成候选 ${blocker.reviewCandidateCommit} 的独立审查阻塞项 ${blocker.reviewIssueId} 涉及 ${blocker.file} 第 ${blocker.line} 行。此任务此前通过，当前计划允许修改该文件。请按当前父版本核对问题并保留已验业务行为。`
          : blocker?.checkId ? `完整集成浏览器检查 ${blocker.checkId} 证明点击已批准的删除控件后，目标卡片未删除。当前任务负责该控件，请修复实际删除行为并保留其他已验操作。`
            : '上次运行的该任务已失败，请根据当前源码和批准的验收条件核对诊断建议。';
        diagnostic = { taskId: advice.taskId, message };
        diagnostics.push(diagnostic);
      }
      diagnostic.repairAdvice = advice;
    }
    const integrationReviewBlockers = includesReview ? await verifiedReviewBlockers(reviewedExecutionId) : [];
    if (repairAdvice) {
      const sourceId = repairAdvice.reviewIssueId ? reviewedExecutionId : previous.id;
      attachAdvice(repairAdvice, checkTaskRepairAdvice(repairAdvice, select(sourceId), authority(sourceId)?.graph, manifestHash, integrationReviewBlockers, integrationBrowserDelete));
    }
    const carriedTaskRepairAdvice = [], intent = workerIntent(previous.id);
    if (intent?.phase === 'settled' && intent.settled === 1 && authority(previous.id)?.grant) {
      const previousAuthorization = readSignedWorkerAuthorization(workerStore, intent.job_id);
      const unconsumed = unconsumedReviewAdvice(authority(previous.id).graph, previousAuthorization, previous.id);
      for (const advice of unconsumed) {
        if (advice.taskId === repairAdvice?.taskId) continue;
        const blockers = await verifiedReviewBlockers(advice.executionId);
        if (!addressedReviewBlocker(blockers, advice)) continue;
        const blocker = checkTaskRepairAdvice(advice, select(advice.executionId), authority(advice.executionId).graph, manifestHash, blockers);
        attachAdvice(advice, blocker);
        carriedTaskRepairAdvice.push({ taskId: advice.taskId, executionId: advice.executionId, candidateCommit: advice.candidateCommit,
          reviewIssueId: advice.reviewIssueId, reviewCandidateCommit: advice.reviewCandidateCommit });
      }
    }
    // A later failure or explicit repair makes that task a coding target even if its preferred reference was once accepted.
    const repairTargets = new Set([...diagnostics.map(item => item.taskId), ...choices.filter(choice => !serialSources.has(choice.task.id) && choice.history[0].task_status === 'failed').map(choice => choice.task.id)]);
    for (const source of retrySources) {
      if (repairTargets.has(source.taskId)) delete source.replay;
    }
    const replayableTasks = new Set(retrySources.filter(source => source.replay).map(source => source.taskId));
    for (const item of report) item.replayAvailable = replayableTasks.has(item.taskId);
    // A signed failure before any lease, candidate or call cannot supersede
    // the nearest settled attempt that actually ran tasks.
    const latestOrigin = authority(previous.id), retained = [];
    const previousTaskExecution = history.find(item => item.id !== previous.id)?.id;
    const prefixExecutionId = latestOrigin?.grant && failedBeforeAnyDependencyTask(latestOrigin.graph) && previousTaskExecution
      ? previousTaskExecution : reviewedExecutionId;
    const origin = authority(prefixExecutionId), prefixIntent = workerIntent(prefixExecutionId);
    if (prefixIntent?.phase === 'settled' && prefixIntent.settled === 1 && prefixIntent.result_hash && origin?.grant) {
      const verifier = createCompletedPrefixReviewVerifier({ store: workerStore, manifest: origin.grant.manifest, binding,
        proposalId: value.proposalId, revision: value.revision });
      for (const task of completedSerialPrefix(origin.graph, origin.grant.task.tasks)) {
        const row = history.find(item => item.id === prefixExecutionId && item.task_id === task.id), evidence = row && taskEvidence(row);
        if (repairTargets.has(task.id)) break;
        if (!historicalTaskReplayGate(task, evidence?.manifest)) {
          need(!preserveCompleted, 409, 'completed_source_unverified', `历史已通过任务 ${task.id} 的验收依据无法核对。`);
          break;
        }
        try { verifier.reviewPolicies(prefixExecutionId, prefixIntent.result_hash, task); }
        catch {
          need(!preserveCompleted, 409, 'completed_source_unverified', `历史已通过任务 ${task.id} 的审查签名无法核对。`);
          break;
        }
        if (!(await inspectCandidate(evidence, task.record)).handle) {
          need(!preserveCompleted, 409, 'completed_source_unverified', `历史已通过任务 ${task.id} 的源码证据尚未核对，未派发重做。`);
          break;
        }
        retained.push(completedPrefixTask(task));
      }
    }
    const completedPrefix = retained.length ? { executionId: prefixExecutionId, outcomeHash: prefixIntent.result_hash, tasks: retained } : undefined;
    for (const item of report) if (retained.some(task => task.taskId === item.taskId && task.candidateCommit === item.candidateCommit)) item.reuseCompleted = true;
    const restoredScope = !originalScope ? undefined : retained.length === originalScope.completedTaskIds.length
      && retrySources.some(source => source.taskId === originalScope.taskId && source.sourceExecutionId === reviewedExecutionId && source.reviewContinuation)
      ? { executionId: originalScope.executionId, taskId: originalScope.taskId, completedTaskIds: originalScope.completedTaskIds } : null;
    if (restoreScope) need(restoredScope, 409, 'original_scope_unverified', '原已通过的依赖或失败候选尚未完整核对，未派发重做。');
    return { retryDiagnostics: diagnostics.length ? diagnostics : undefined, retrySources: retrySources.length ? retrySources : undefined, completedPrefix,
      report, integrationReviewBlockers, integrationBrowserDelete, carriedTaskRepairAdvice, reviewedExecutionId,
      ...(originalScope ? { restoredScope } : {}) };
  }

  async function inspectRetryEvidence(raw, { assertAccess = () => true } = {}) {
    const value = input(raw, ['projectId', 'runId', 'executionId']);
    const check = () => {
      available(); need(assertAccess() === true, 403, 'forbidden', '没有当前项目读取权限。');
      const row = rowFor(value);
      need(!row.active && row.status === 'failed' && !active(value.projectId) && current(row)
        && latestDefinitionExecution({ ...value, proposalId: row.proposal_id, revision: row.definition_revision })?.id === row.id,
      409, 'stale_development_retry', '请核对当前计划与最近一次已结算的失败开发。');
      return row;
    };
    const previous = check(), ids = { projectId: value.projectId, runId: value.runId };
    modelSelection(); // Apply the same configured credential filter as development admission.
    const selectedDefinition = (await verificationService.list(ids)).proposals.find(row => row.id === previous.proposal_id
      && row.revision === previous.definition_revision && row.current && row.approved && row.proposal?.taskScopes?.length >= 2);
    need(selectedDefinition, 409, 'approval_required', '当前任务图缺少已批准的联合清单。');
    const scoped = { ...ids, proposalId: previous.proposal_id, revision: previous.definition_revision };
    const { report, integrationReviewBlockers, integrationBrowserDelete, carriedTaskRepairAdvice, reviewedExecutionId, restoredScope } = await priorGraphEvidence({ value: scoped, previous, selectedDefinition, tasks: persistedPlanning(ids).run.tasks, includeReviewBlockers: true });
    check();
    return { executionId: previous.id, manifestHash: selectedDefinition.manifestHash, tasks: report, integrationReviewBlockers,
      ...(reviewedExecutionId !== previous.id ? { reviewedExecutionId } : {}),
      ...(restoredScope !== undefined ? { restoredScope } : {}),
      ...(integrationBrowserDelete ? { integrationBrowserDelete } : {}), carriedTaskRepairAdvice };
  }
  function policyRenewalSource(raw) {
    const value = input(raw, ['projectId', 'runId', 'executionId', 'proposalId', 'revision']); available();
    const row = rowFor(value), record = row.record && JSON.parse(row.record);
    need(repairCandidate(row, record) && row.proposal_id === value.proposalId && row.definition_revision === value.revision
      && publicRow(row).failureHelp?.action !== 'review_checklist' && /^[a-f0-9]{40}$/u.test(record.candidateCommit) && HASH.test(record.manifestHash),
    409, 'source_unavailable', '原候选尚未停止、归属不同或须先修改验收内容。');
    return { sourceExecutionId: row.id, sourceCommit: record.candidateCommit, sourceRecordHash: workerHash(record), sourceManifestHash: record.manifestHash };
  }
  function assertRepairDefinition(row, record, grant) {
    if (row.proposal_id === grant.proposalId && row.definition_revision === grant.revision) {
      need(current(row), 409, 'worker_repair_source_changed', '原冻结验收定义已经变化。');
      return;
    }
    need(typeof verificationService.assertPolicyRenewal === 'function', 409, 'policy_renewal_unavailable', '原候选缺少可信的规则续认路径。');
    need(verificationService.assertPolicyRenewal({ projectId: row.project_id, runId: row.run_id, proposalId: grant.proposalId, revision: grant.revision,
      sourceProposalId: row.proposal_id, sourceRevision: row.definition_revision, sourceExecutionId: row.id, sourceCommit: record.candidateCommit,
      sourceRecordHash: workerHash(record), sourceManifestHash: record.manifestHash }) === true,
    409, 'policy_renewal_changed', '无法核对原候选的验收规则续认。');
  }
  function assertRepairOriginal(repair, grant) {
    const row = select(repair.sourceServiceExecutionId), record = row?.record && JSON.parse(row.record);
    need(repairCandidate(row, record) && record.id === repair.sourceExecutionId && record.candidateCommit === repair.sourceCommit
      && row.project_id === grant.binding.projectId && row.run_id === grant.binding.runId
      && samePath(record.reportPath, path.join(root, ...repair.sourceReportPath.split('/'))) && workerHash(record) === repair.sourceRecordHash,
    409, 'worker_repair_source_changed', '保留源码的原执行、验收定义或已固定报告已变化。');
    assertRepairDefinition(row, record, grant);
    return true;
  }
  async function inspectWorkerEvidence({ record, graph, authorization }, grant, signal) {
    grant.assertCurrent(); available(); const paths = planWritablePaths(grant.task.tasks);
    const repair = authorization.repair && inspectWorkerRepair(authorization.repair);
    need(!!record.evolutionSource === !!authorization.evolution, 409, 'worker_evolution_binding_changed', '演进验收结果和持久授权类型不符。');
    if (repair) {
      assertRepairOriginal(repair, grant);
      const source = record.initialSource;
      need(!graph && source?.sourceReportHash === repair.sourceReportHash && source.sourceCommit === repair.sourceCommit
        && source.sourceHash === repair.sourceHash && source.sourceExecutionId === repair.sourceExecutionId
        && typeof source.sourceReportPath === 'string' && samePath(source.sourceReportPath, path.join(root, ...repair.sourceReportPath.split('/')))
        && record.repairNote === (repair.repairNote ?? undefined), 409, 'worker_repair_source_changed', '新提交未绑定已授权的原源码。');
    } else if (authorization.mode === 'whole') need(!record.initialSource, 409, 'worker_repair_source_changed', '原源码缺少本次已签名的修复授权。');
    const records = graph ? graph.tasks.flatMap(task => [...(task.history ?? []), task.record].filter(Boolean)) : [record];
    need(records.length > 0 && (!graph || graph.tasks.every(task => task.status === 'completed')), 409, 'worker_evidence_incomplete', '持久作业缺少完整任务历史。');
    for (const candidate of records) {
      grant.assertCurrent(); available();
      await inspectPlannedSource({ rootDir: root, reportPath: candidate.reportPath, expectedRecord: candidate,
        binding: { projectId: grant.binding.projectId, specRevision: grant.binding.specRevision, planRevision: grant.binding.planRevision },
        writablePaths: paths, timeoutMs: PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS, signal });
      grant.assertCurrent(); available();
    }
    if (repair) assertRepairOriginal(repair, grant);
    if (authorization.evolution) {
      need(!graph, 409, 'worker_evolution_scope_invalid', '旧数据演进只接受整体项目持久作业。');
      const { verifyWorkerEvolutionEvidence } = await import('./planned-worker-evolution.mjs');
      grant.assertCurrent(); available();
      const historical = workerIntent(authorization.executionId)?.settled === 1;
      await verifyWorkerEvolutionEvidence({ root, jobDir: workerStore.jobDirectory(authorization.jobId, { create: !historical }), authorization, record, historical });
      grant.assertCurrent(); available();
    }
    return true;
  }
  async function acceptWorker(row, state, job, { allowCompatiblePending = false } = {}) {
    const intent = workerIntent(row.id), grant = state.grant ??= workerAuthority(row), result = job.result;
    need(intent && intent.grant_hash === job.grant_hash && job.execution_id === row.id && result?.envelope && result.record?.status === 'accepted',
      409, 'worker_terminal_unconfirmed', '未取得该Worker可核验的完整签名终态，原预留保留。');
    const record = result.record, graph = result.graph, actual = graph ?? record;
    const args = { store: workerStore, jobId: job.id, envelope: result.envelope, record, graph, manifest: grant.manifest, allowCompatiblePending,
      assertCurrent: () => { available(); grant.assertCurrent(); need(current(select(row.id)), 409, 'stale_execution', 'Worker结果当前审批已失效。'); return true; },
      verifyEvidence: input => inspectWorkerEvidence(input, grant, state.controller.signal) };
    const permit = await verifyWorkerResult(args); args.assertCurrent();
    const acceptedRow = { ...select(row.id), status: 'accepted', active: 0 };
    const seal = await checkpoints.signWorker({ row: acceptedRow, record, executionRecord: graph, manifest: grant.manifest, permit, store: workerStore, jobId: job.id });
    args.assertCurrent(); const resultHash = workerHash(result.envelope), frozen = JSON.parse(row.budget);
    transaction(() => {
      const live = workerIntent(row.id); need(live?.grant_hash === job.grant_hash && (!live.result_hash || live.result_hash === resultHash), 409, 'worker_result_changed', '持久作业终态已变化。');
      if (!live.settled) {
        need(Number.isSafeInteger(actual.totalModelCalls) && actual.totalModelCalls <= reservationFor(frozen), 409, 'invalid_result', 'Worker总费用不符合原预留。');
        db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-?,used_calls=used_calls+? WHERE project_id=? AND run_id=?').run(reservationFor(frozen), actual.totalModelCalls, row.project_id, row.run_id);
        db.prepare("UPDATE worker_outbox SET phase='settled',settled=1,result_hash=? WHERE execution_id=?").run(resultHash, row.id);
      }
      db.prepare("UPDATE executions SET status='accepted',active=0,owner=?,record=?,updated_at=? WHERE id=?").run(owner, JSON.stringify(actual), new Date().toISOString(), row.id);
      db.prepare('INSERT INTO accepted_checkpoints VALUES(?,?) ON CONFLICT(execution_id) DO UPDATE SET seal=excluded.seal').run(row.id, JSON.stringify(seal));
    });
    await verificationService.completeWorkerExecution(grant, { ...args, permit }); available();
    await workerStore.consumeResult(permit, args); available();
    const checkpoint = checkpoints.verifyWorker({ row: select(row.id), record, executionRecord: graph, seal,
      policyHash: allowCompatiblePending ? record.executorPolicyHash : plannedExecutionPolicyHash, manifest: grant.manifest });
    verifiedRecords.set(row.id, actual); deliveryRecords.set(row.id, record); restoredCheckpoints.set(row.id, checkpoint); restorationErrors.delete(row.id);
  }
  async function acceptTerminalWorker(row, state, job) {
    if (job.authorization?.body?.policyHash === workerPolicyHash()) return acceptWorker(row, state, job);
    const intent = workerIntent(row.id), resultHash = workerHash(job.result.envelope);
    const consumed = workerStore.consumption(job.id);
    if (consumed?.envelopeHash === resultHash) return restoreHistoricalWorker(row, state, job, intent);
    const awaitingSeal = row.active === 1 && intent?.phase === 'dispatched' && intent.settled === 0 && intent.result_hash === null;
    const awaitingConsumption = row.active === 0 && row.status === 'accepted' && intent?.phase === 'settled'
      && intent.settled === 1 && intent.result_hash === resultHash
      && db.prepare('SELECT 1 FROM accepted_checkpoints WHERE execution_id=?').get(row.id);
    need(!consumed && (awaitingSeal || awaitingConsumption)
      && isPendingWorkerDeliveryPolicy(job.authorization?.body?.policyHash, job.result.record?.executorPolicyHash),
    409, 'worker_compatible_settlement_required', '旧版本 Worker 无当前的签名终态结算依据。');
    return acceptWorker(row, state, job, { allowCompatiblePending: true });
  }
  async function restoreHistoricalWorker(row, state, job, intent) {
    const { record, graph, envelope } = job.result;
    const actual = graph ?? record;
    const savedSeal = () => db.prepare('SELECT seal FROM accepted_checkpoints WHERE execution_id=?').get(row.id)?.seal;
    const frozenSeal = savedSeal(), frozenRow = digest(row), frozenIntent = digest(intent);
    need(row.status === 'accepted' && row.active === 0 && job.status === 'terminal' && job.active === 0
      && intent.phase === 'settled' && intent.settled === 1 && intent.result_hash === workerHash(envelope)
      && isPreviousWorkerDeliveryPolicy(envelope.body.policyHash, record.executorPolicyHash)
      && frozenSeal && workerHash(JSON.parse(row.record)) === workerHash(actual),
    409, 'worker_historical_settlement_required', '历史交付需要原结算与封签，不能重新发布 Worker 结果。');
    const grant = verificationService.workerExecution(workerInput(row), { historical: true });
    const assertCurrent = () => {
      available(); grant.assertCurrent(); const live = select(row.id);
      need(live && digest(live) === frozenRow && digest(workerIntent(row.id)) === frozenIntent && savedSeal() === frozenSeal && current(live),
        409, 'stale_checkpoint', '历史交付的版本、原结算或封签已变化。');
      return true;
    };
    assertCurrent();
    const seal = JSON.parse(frozenSeal);
    const checkpoint = checkpoints.verifyWorker({ row, record, executionRecord: graph, seal, policyHash: record.executorPolicyHash, manifest: grant.manifest });
    const worker = await verifyHistoricalWorkerResult({ store: workerStore, jobId: job.id, envelope, record, graph, manifest: grant.manifest,
      assertCurrent, verifyEvidence: input => inspectWorkerEvidence(input, grant, state.controller.signal) });
    assertCurrent();
    need(workerHash(seal.worker) === workerHash(worker) && isPlannedWebDeliveryAccepted({ record, manifest: grant.manifest, checkpoint, executionId: row.id }),
      409, 'invalid_checkpoint', '历史交付的原始 Worker 封签与验收证据不一致。');
    manifests.set(row.id, grant.manifest); verifiedRecords.set(row.id, actual); deliveryRecords.set(row.id, record);
    restoredCheckpoints.set(row.id, checkpoint); historicalWorkerChecks.set(row.id, assertCurrent); restorationErrors.delete(row.id);
  }
  async function stopWorker(row, state, job) {
    const intent = workerIntent(row.id), grant = state.grant ??= workerAuthority(row), result = job.result;
    need(intent?.grant_hash === job.grant_hash && result?.outcome, 409, 'worker_terminal_unconfirmed', 'Worker停止尚缺少本次签名证明。');
    const record = result.record, graph = result.graph, actual = graph ?? record;
    const args = { store: workerStore, jobId: job.id, envelope: result.outcome, record, graph, manifest: grant.manifest,
      assertCurrent: () => { available(); grant.assertCurrent(); return true; },
      verifyEvidence: async () => {
        const records = graph ? graph.tasks.flatMap(task => [...(task.history ?? []), task.record].filter(Boolean)) : [record];
        for (const source of records) for (const call of source.modelCalls ?? []) if (call.receiptConfirmed) {
          grant.assertCurrent(); available(); const filename = path.join(path.dirname(source.reportPath), `model-${call.role}-${call.attempt}.json`), relative = path.relative(root, filename);
          need(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && filename === call.receiptPath, 409, 'worker_receipt_changed', 'Worker停止回执来源无法核对。');
          let current = root;
          for (const component of path.dirname(relative).split(path.sep).filter(Boolean)) { current = path.join(current, component); const info = await lstat(current); need(info.isDirectory() && !info.isSymbolicLink() && samePath(await realpath(current), current), 409, 'worker_receipt_changed', 'Worker停止回执目录发生变化。'); grant.assertCurrent(); available(); }
          const info = await lstat(filename); need(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= 2 * 1024 * 1024, 409, 'worker_receipt_changed', 'Worker停止回执不是原始普通文件。');
          const bytes = await readFile(filename), after = await lstat(filename); grant.assertCurrent(); available();
          need(info.ino === after.ino && info.dev === after.dev && after.nlink === 1 && !after.isSymbolicLink() && createHash('sha256').update(bytes).digest('hex') === call.receiptHash, 409, 'worker_receipt_changed', 'Worker停止回执指纹已变化。');
          const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          need(receipt.model === call.model && receipt.finishReason === call.finishReason && workerHash(receipt.usage) === workerHash(call.usage), 409, 'worker_receipt_changed', 'Worker停止回执用量或身份不同。');
        }
        return true;
      } };
    const permit = await verifyWorkerOutcome(args); args.assertCurrent(); const resultHash = workerHash(result.outcome), frozen = JSON.parse(row.budget);
    transaction(() => {
      const live = workerIntent(row.id); need(live?.grant_hash === job.grant_hash && (!live.result_hash || live.result_hash === resultHash), 409, 'worker_result_changed', '持久停止结果已变化。');
      if (!live.settled) {
        need(actual.totalModelCalls <= reservationFor(frozen), 409, 'invalid_result', 'Worker停止用量超过原预算。');
        db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-?,used_calls=used_calls+? WHERE project_id=? AND run_id=?').run(reservationFor(frozen), actual.totalModelCalls, row.project_id, row.run_id);
        db.prepare("UPDATE worker_outbox SET phase='settled',settled=1,result_hash=? WHERE execution_id=?").run(resultHash, row.id);
      }
      db.prepare('UPDATE executions SET status=?,active=0,owner=?,record=?,updated_at=? WHERE id=?').run(actual.status, owner, JSON.stringify(actual), new Date().toISOString(), row.id);
    });
    await verificationService.stopWorkerExecution(grant, { ...args, permit }); available(); await workerStore.consumeOutcome(permit, args); available(); restorationErrors.delete(row.id); observedWorkerStops.add(row.id);
  }
  async function reconcileUnclaimedDispatch(row, intent, job) {
    if (intent.phase !== 'dispatch_intent' || intent.settled || !row.active || job.registration
      || !['reconciliation_required', 'unclaimed_revoked'].includes(job.status)
      || typeof verificationService.cancelUnclaimedWorkerExecution !== 'function') return false;
    const proof = workerStore.retireUnclaimed(job.id, { executionId: row.id, grantHash: intent.grant_hash });
    const resultHash = workerHash(proof), at = proof.body.revokedAt;
    const message = 'Worker 未注册，原派发授权已撤销。本次没有模型请求，可以重新开始开发。';
    await verificationService.cancelUnclaimedWorkerExecution(workerInput(row), { store: workerStore });
    available();
    const reservation = reservationFor(JSON.parse(row.budget));
    transaction(() => {
      const live = workerIntent(row.id), execution = select(row.id), budget = budgetRow(row.project_id, row.run_id);
      need(execution?.active && live?.phase === 'dispatch_intent' && !live.settled && live.grant_hash === job.grant_hash
        && live.job_id === job.id && budget?.reserved_calls === reservation,
      409, 'worker_dispatch_unknown', '原未注册派发与模型预算尚未核对。');
      const record = { kind: 'controller_admission', status: 'stopped', requestState: 'not_dispatched',
        totalModelCalls: 0, modelCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, finishedAt: at, error: message,
        events: [{ sequence: 1, at, type: 'worker_dispatch_revoked', message }] };
      db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-? WHERE project_id=? AND run_id=?').run(reservation, row.project_id, row.run_id);
      db.prepare("UPDATE worker_outbox SET phase='unclaimed_revoked',settled=1,result_hash=? WHERE execution_id=?").run(resultHash, row.id);
      db.prepare("UPDATE executions SET status='stopped',active=0,control=control+1,owner=?,record=?,updated_at=? WHERE id=?")
        .run(owner, JSON.stringify(record), at, row.id);
    });
    restorationErrors.delete(row.id); observedWorkerStops.add(row.id);
    return true;
  }
  async function readWorker(id, state) {
    if (state.recovering) return false;
    available(); let row = select(id); const intent = workerIntent(id), job = workerStore.get(intent.job_id);
    need(job && intent.grant_hash && job.grant_hash === intent.grant_hash && job.execution_id === id, 409, 'worker_dispatch_unknown', 'Worker派发状态尚未确认，禁止自动重发。');
    if (job.status === 'interruption_settled' || job.status === 'reconciliation_required' && row.status === 'reconciliation_required'
      && !job.result && job.registration && intent.phase === 'dispatched') {
      const reserve = reservationFor(JSON.parse(row.budget));
      let proof = workerStore.interruptedOutcome(id);
      if (intent.phase !== 'interruption_settled') {
        const grant = state.grant ??= workerAuthority(row), original = row.record;
        const check = () => {
          available(); grant.assertCurrent(); const live = select(id), outbox = workerIntent(id);
          need(live.active && live.status === 'reconciliation_required' && live.record === original && live.budget === row.budget && current(live)
            && outbox.phase === 'dispatched' && !outbox.settled && !outbox.result_hash && outbox.grant_hash === job.grant_hash
            && grant.proposalId === job.authorization.body.proposalId && grant.revision === job.authorization.body.revision
            && grant.binding.contextHash === job.authorization.body.contextHash && grant.binding.engineeringHash === job.authorization.body.engineeringHash
            && ['projectId', 'runId', 'specRevision', 'planRevision', 'sourceRevision', 'sourceGeneration'].every(key => grant.binding[key] === job.authorization.body.binding[key])
            && reserve === job.max_calls && budgetRow(row.project_id, row.run_id)?.reserved_calls === reserve,
          409, 'worker_interruption_evidence_changed', '原运行、最新观察或冻结预留已变化。');
          return true;
        };
        check();
        if (!proof) {
          const permit = await verifyInterruptedWorker({store:workerStore,jobId:id,snapshot:JSON.parse(original),manifest:grant.manifest,assertCurrent:check});
          proof = await workerStore.settleInterruptedWorker(id,permit);
        }
        need(proof.body.snapshotHash === workerHash(JSON.parse(original)), 409, 'worker_interruption_evidence_changed', '原控制器观察与本机中断核对不符。');
        await verificationService.completeInterruptedWorkerExecution(grant,{store:workerStore});
        const recordText = JSON.stringify(proof.graph);
        transaction(() => {
          check();
          db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-?,used_calls=used_calls+? WHERE project_id=? AND run_id=?')
            .run(reserve,proof.body.settlement.actualCalls,row.project_id,row.run_id);
          db.prepare("UPDATE worker_outbox SET phase='interruption_settled',settled=1,result_hash=? WHERE execution_id=?").run(workerHash(proof.body),id);
          db.prepare("UPDATE executions SET status='failed',active=0,control=control+1,owner=?,record=?,updated_at=? WHERE id=?")
            .run(owner,recordText,new Date().toISOString(),id);
        });
        row = select(id);
      }
      need(proof && workerIntent(id).result_hash === workerHash(proof.body) && row.status === 'failed' && !row.active && workerHash(JSON.parse(row.record)) === proof.body.graphHash,
      409, 'worker_interruption_evidence_changed', '本机中断结果归属不一致。');
      interruptedSummaries.set(id,{recordText:row.record,unknownCallIds:proof.body.unknownCallIds});
      state.record=proof.graph; observedWorkerStops.add(id); restorationErrors.delete(id);
      return true;
    }
    if (intent.phase === 'unclaimed_revoked' && intent.settled) {
      const proof = workerStore.unclaimedRevocation(job.id);
      need(proof && workerHash(proof) === intent.result_hash, 409, 'worker_dispatch_unknown', '原撤销证明尚未完整核对。');
      observedWorkerStops.add(id); return true;
    }
    if (await reconcileUnclaimedDispatch(row, intent, job)) return true;
    if (intent.phase === 'retirement_cancelled' && intent.settled) {
      need(job.status === 'retirement_cancelled' && job.result?.retirementCancellation && workerHash(job.result.retirementCancellation) === intent.result_hash, 409, 'worker_cancel_unconfirmed', '历史退休费用结算尚未完整核对。'); observedWorkerStops.add(id); return true;
    }
    if (intent.phase === 'retirement_cancel_intent') {
      if (!state.cancelAttempted) { state.cancelAttempted = true; await finishRetiredCancellation(row, state, () => true); return true; }
      return false;
    }
    if (job.status === 'retired') {
      const handoff = workerStore.handoff(job.id, job.active_generation);
      need(handoff?.payload?.graph, 409, 'worker_retirement_unconfirmed', '尚未取得原任务退休检查点。');
      state.record = { ...handoff.payload.graph, status: 'paused_recovery_ready' };
      db.prepare("UPDATE executions SET status='paused_recovery_ready',record=?,owner=?,updated_at=? WHERE id=? AND active=1").run(JSON.stringify(state.record), owner, new Date().toISOString(), id); return false;
    }
    if (job.result && !job.result.envelope && !job.result.outcome) {
      const actual = job.result.graph ?? job.result.record;
      const record = actual?.projectId === row.project_id && actual?.runId === row.run_id ? { ...actual, status: 'reconciliation_required', terminationConfirmed: false,
        usage: { inputTokens: null, outputTokens: null } } : { status: 'reconciliation_required', terminationConfirmed: false, usage: { inputTokens: null, outputTokens: null } };
      state.record = record; db.prepare("UPDATE executions SET status='reconciliation_required',active=1,record=?,owner=?,updated_at=? WHERE id=?").run(JSON.stringify(record), owner, new Date().toISOString(), id);
      return false;
    }
    if (job.result) {
      if (!job.result.envelope) await stopWorker(row, state, job);
      else await acceptTerminalWorker(row, state, job);
      return true;
    }
    state.grant ??= workerAuthority(row); state.grant.assertCurrent();
    if (!state.client) state.client = await attachPlannedWorker({ store: workerStore, jobId: job.id, controllerId: owner, heartbeat: false });
    const observed = await state.client.status(); available(); state.grant.assertCurrent();
    if (observed.job.result) { if (observed.job.result.envelope) await acceptTerminalWorker(row, state, observed.job); else await stopWorker(row, state, observed.job); return true; }
    need(observed.job.registration?.instanceId === job.registration?.instanceId, 409, 'worker_instance_changed', '原Worker身份无法确认。');
    const report = observed.snapshot;
    if (report) { state.record = report; db.prepare('UPDATE executions SET status=?,record=?,owner=?,updated_at=? WHERE id=? AND active=1').run(report.status, JSON.stringify(report), owner, new Date().toISOString(), id); }
    return false;
  }
  function observeWorker(id, state) {
    if (state.observing) return state.observing;
    state.observing = readWorker(id, state).finally(() => { state.observing = null; }); return state.observing;
  }
  function monitorWorker(id, state) {
    if (state.done) return state.done;
    state.done = (async () => {
      while (owns() && !closing && states.get(id) === state) {
        try { if (await observeWorker(id, state)) break; }
        catch (error) {
          if (!owns() || closing) break;
          db.prepare("UPDATE executions SET status='reconciliation_required',active=1,owner=?,updated_at=? WHERE id=? AND active=1").run(owner, new Date().toISOString(), id);
          restorationErrors.set(id, error?.code === 'source_interrupted'
            ? '核对 Worker 的 Git、模型回执及历史来源超过时限，保留已签名候选和原预算。'
            : `原Worker、授权或完整终态尚未核对；保留原作业和预算，不自动重新派发。${/^[a-z][a-z0-9_]{0,79}$/u.test(error?.code ?? '') ? ` 核对代码：${error.code}` : ''}`);
        }
        await new Promise(resolve => { state.timer = setTimeout(resolve, 1000); state.wake = resolve; }); state.timer = null;
      }
    })().finally(async () => { try { await state.client?.detach(); } catch {} if (states.get(id) === state) states.delete(id); });
    return state.done;
  }
  function reconnectWorkers(projectId, runId) {
    if (!workerStore) return;
    for (const row of db.prepare("SELECT e.* FROM executions e JOIN worker_outbox w ON w.execution_id=e.id WHERE e.project_id=? AND e.run_id=? AND w.phase NOT IN ('reserved','settling_before_dispatch','stopped_before_dispatch')").all(projectId, runId)) {
      if (verifiedRecords.has(row.id) || observedWorkerStops.has(row.id) || states.has(row.id) || rejectedArtifacts.has(row.id)) continue;
      // The worker store consumes a stop only after execution and approval
      // settlement. Skip monitoring when both ledgers record that same stop.
      const intent = workerIntent(row.id);
      if (!row.active && ['failed', 'stopped', 'timed_out'].includes(row.status)
        && intent.phase === 'settled' && intent.settled === 1 && intent.result_hash) {
        try {
          if (workerStore.consumption(intent.job_id)?.envelopeHash === intent.result_hash) {
            observedWorkerStops.add(row.id);
            continue;
          }
        } catch { /* Let the existing reconciliation path handle incomplete evidence. */ }
      }
      const state = { worker: true, client: null, grant: null, record: null, controller: new AbortController(), done: null, timer: null };
      states.set(row.id, state); void monitorWorker(row.id, state);
    }
  }

  async function settleBoundReservedWorker(row, { afterAssemblyFailure = false, preparationCode } = {}) {
    if (!workerStore || !row?.binding || row.record || !['preparing', 'reconciliation_required'].includes(row.status)
      || typeof verificationService.cancelReservedWorkerExecution !== 'function') return false;
    const reservation = reservationFor(JSON.parse(row.budget));
    if (!Number.isSafeInteger(reservation) || reservation < 1 || reservation > PLANNED_TASK_MODEL_CALL_LIMIT) return false;
    const authority = JSON.parse(row.binding);
    if (authority.projectId !== row.project_id || authority.runId !== row.run_id) return false;

    const matches = (execution, intent) => {
      const budget = budgetRow(row.project_id, row.run_id);
      return !closing && owns() && execution?.active === 1 && !execution.record
        && execution.project_id === row.project_id && execution.run_id === row.run_id
        && execution.proposal_id === row.proposal_id && execution.definition_revision === row.definition_revision
        && execution.binding === row.binding && execution.budget === row.budget
        && ['preparing', 'reconciliation_required'].includes(execution.status)
        && intent?.job_id === row.id && intent.grant_hash === null && intent.result_hash === null && intent.settled === 0
        && budget?.reserved_calls === reservation && budget.attempts >= 1
        && workerStore.get(row.id) === null;
    };
    const claimed = transaction(() => {
      const execution = select(row.id), intent = workerIntent(row.id);
      if (!matches(execution, intent) || execution.owner !== row.owner
        || (afterAssemblyFailure ? execution.owner !== owner : execution.owner === owner)
        || !['reserved', 'settling_before_dispatch'].includes(intent.phase)) return null;
      db.prepare("UPDATE worker_outbox SET phase='settling_before_dispatch' WHERE execution_id=?").run(row.id);
      db.prepare("UPDATE executions SET status='reconciliation_required',owner=?,updated_at=? WHERE id=?")
        .run(owner, new Date().toISOString(), row.id);
      return select(row.id);
    });
    if (!claimed) return false;

    // Fence the original launcher before releasing its independent approval slot.
    // If either controller stops, the recorded phase lets the next owner resume.
    const assertReserved = () => {
      available();
      const execution = select(row.id), intent = workerIntent(row.id);
      need(matches(execution, intent) && execution.owner === owner && execution.control === claimed.control
        && intent.phase === 'settling_before_dispatch', 409, 'worker_reservation_changed', '派发前的原预留或 Worker 证据已经变化。');
      return true;
    };
    await verificationService.cancelReservedWorkerExecution(workerInput(claimed), { store: workerStore, assertReserved });
    transaction(() => {
      assertReserved();
      const record = { kind: 'controller_admission', status: 'failed', requestState: 'not_started', terminationConfirmed: true,
        totalModelCalls: 0, modelCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, finishedAt: new Date().toISOString(),
        ...(['worker_retry_sources_invalid', 'worker_retry_diagnostics_invalid', 'worker_completed_prefix_invalid', 'worker_dependency_plan_requires_task_scopes']
          .includes(preparationCode) ? { preparationCode } : {}),
        errorCode: 'worker_preparation_failed', error: 'Worker 派发准备未完成。已核对本次未启动 Worker 或发送模型请求，原验收定义和历史用量保留。' };
      db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-? WHERE project_id=? AND run_id=?').run(reservation, row.project_id, row.run_id);
      db.prepare("UPDATE worker_outbox SET phase='stopped_before_dispatch',settled=1 WHERE execution_id=?").run(row.id);
      db.prepare("UPDATE executions SET status='failed',active=0,control=control+1,record=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(record), record.finishedAt, row.id);
    });
    restorationErrors.delete(row.id);
    return true;
  }

  async function reconcileReservedWorker(row) {
    if (row.binding) return settleBoundReservedWorker(row);
    if (!workerStore || row.record || !['reserved', 'reconciliation_required'].includes(row.status)) return false;
    const { proposals } = await verificationService.list({ projectId: row.project_id, runId: row.run_id });
    // The verification controller establishes its own durable activity before
    // Worker dispatch. Recover only where it still confirms idle approval.
    if (!proposals.some(item => item.id === row.proposal_id && item.revision === row.definition_revision && item.current && item.approved)) return false;
    const reservation = reservationFor(JSON.parse(row.budget));
    if (!Number.isSafeInteger(reservation) || reservation < 1 || reservation > PLANNED_TASK_MODEL_CALL_LIMIT) return false;
    return transaction(() => {
      const intent = workerIntent(row.id), execution = select(row.id), budget = budgetRow(row.project_id, row.run_id);
      // The old controller cannot write after ownership has changed. Its only
      // launcher is fenced by the committed outbox transition before spawn.
      if (!owns() || execution?.owner !== row.owner || execution?.owner === owner || !execution.active || execution.binding || execution.record
        || intent?.phase !== 'reserved' || intent.job_id !== row.id || intent.grant_hash !== null || intent.settled !== 0 || intent.result_hash !== null
        || budget?.reserved_calls !== reservation || budget.attempts < 1 || workerStore.get(intent.job_id) !== null) return false;
      const record = { kind: 'controller_admission', status: 'stopped', requestState: 'not_started', terminationConfirmed: true,
        totalModelCalls: 0, modelCalls: [], usage: { inputTokens: 0, outputTokens: 0 },
        error: '工作台在派发 Worker 前中断。已核对该次模型请求未发送，原尝试和历史用量保留。' };
      db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-? WHERE project_id=? AND run_id=?').run(reservation, row.project_id, row.run_id);
      db.prepare("UPDATE worker_outbox SET phase='stopped_before_dispatch',settled=1 WHERE execution_id=?").run(row.id);
      db.prepare("UPDATE executions SET status='stopped',active=0,control=control+1,owner=?,record=?,updated_at=? WHERE id=?")
        .run(owner, JSON.stringify(record), new Date().toISOString(), row.id);
      return true;
    });
  }
  const listDefinitions = value => verificationService?.list ? verificationService.list(value) : { proposals: [] };
  function readActiveWorker(raw) {
    available();
    const value = input(raw, ['projectId', 'runId', 'executionId']);
    const row = select(value.executionId);
    if (!row?.active || row.project_id !== value.projectId || row.run_id !== value.runId || !workerIntent(row.id)) return null;
    if (!states.has(row.id)) reconnectWorkers(value.projectId, value.runId);
    return publicRow(row);
  }
  async function readAutomaticStatus(raw) {
    const value = input(raw, ['projectId', 'runId']);
    const definitions = Promise.resolve().then(() => listDefinitions(value));
    return Promise.allSettled([definitions, list(value, definitions)]);
  }
  async function list(raw, definitionsRead) {
    const selected = modelSelection(), { displayModel } = selected;
    const value = input(raw, ['projectId', 'runId']); available();
    const definitions = await (definitionsRead ?? listDefinitions(value)); available();
    const planning = persistedPlanning(value), dependencyExecution = planning?.run?.dependencyExecution === true;
    const dependencyPlanRevision = dependencyExecution ? planning.run.planRevision : null;
    const candidates = (definitions.proposals ?? []).filter(item => !dependencyExecution || hasDependencyExecutionDefinition(item.proposal));
    const hasApprovedGraph = candidates.some(item => item.current && item.approved && item.proposal?.taskScopes?.length >= 2);
    const graphIssue = hasApprovedGraph || dependencyExecution && planning.run.approvals?.plan ? graphAdmissionIssue(value, planning) : null;
    const graphSupported = graphIssue === null;
    reconnectWorkers(value.projectId, value.runId);
    const row = budgetRow(value.projectId, value.runId), budget = admissionBudget(row, candidates.filter(item => (item.proposal?.taskScopes?.length ?? 1) <= 1 || graphSupported), dependencyPlanRevision);
    const records = db.prepare('SELECT * FROM executions WHERE project_id=? AND run_id=? ORDER BY created_at,id').all(value.projectId, value.runId);
    for (const record of records) if (record.status === 'accepted' && !record.active && !verifiedRecords.has(record.id) && !workerIntent(record.id)) await restore(record);
    available(); const busy = active(value.projectId) || barriers.has(value.projectId) || (budgetRow(value.projectId, value.runId)?.reserved_calls ?? 0) !== 0;
    const reportedDefinitions = new Map((definitions.proposals ?? []).map(item => [item.id, item]));
    let engineeringContract;
    if (records.some(record => record.status === 'failed')) {
      try { engineeringContract = currentTaskContext(value.projectId, value.runId).engineeringContract; } catch { /* Retain failure summaries for records with no current plan. */ }
    }
    // Shared only for the synchronous projection below. Every new read and every action verifies current authorization afresh.
    const readBindings = new Map();
    const executions = db.prepare('SELECT * FROM executions WHERE project_id=? AND run_id=? ORDER BY created_at,id').all(value.projectId, value.runId)
      .map(entry => {
        const definition = reportedDefinitions.get(entry.proposal_id);
        return publicRow(entry, definition?.revision === entry.definition_revision ? definition.proposal : undefined, engineeringContract, readBindings);
      });
    const supported = candidates.filter(item => supportsDefinition(item, budget, graphSupported)
      && ((item.proposal?.taskScopes?.length ?? 1) <= 1 || graphModelLimitsValid(budget)));
    const repairOnly = supported.filter(item => item.policyRenewal);
    const standalone = supported.filter(item => !item.policyRenewal);
    const usable = standalone.filter(item => executions.findLast(execution => execution.current && execution.proposalId === item.id
      && execution.revision === item.revision)?.failureHelp?.action !== 'review_checklist');
    const checklistBlocked = standalone.length > 0 && !usable.length;
    const recipes = usable.some(item => item.proposal.taskScopes?.length >= 2) ? availableRecipes(budget) : [];
    const setupIssue = preparationIssue(selected);
    return { capabilities: { canStart: !setupIssue && !busy && usable.length > 0,
      contractRevision: contract(budget, selected, dependencyPlanRevision), model: { name: displayModel, reviewName: selected.reviewSettings.model ?? '' },
      ...(selected.modelPrices ? { modelPrices: selected.modelPrices } : {}),
      costEstimate: estimatePlannedCost(null, selected.modelPrices, false),
      budget: { ...budget, unlimited: true, maxAttempts: null, remainingAttempts: null, totalModelCalls: null, remainingModelCalls: null },
      ...(recipes.length ? { executionRecipes: recipes.map(recipe => ({ ...recipe })), defaultExecutionRecipeId: recipes.at(-1).id } : {}),
      supportedProposalIds: standalone.map(item => item.id),
      ...(repairOnly.length ? { repairOnlyProposalIds: repairOnly.map(item => item.id) } : {}),
      reason: setupIssue ?? (dependencyExecution && graphIssue ? graphIssue : dependencyExecution && !hasApprovedGraph ? dependencyExecutionDefinitionReason
        : checklistBlocked ? '先补齐验收清单缺失的前置步骤，确认新清单后即可继续开发。' : busy ? '同项目有执行、检查点或未知状态待核对。' : dependencyExecution && !supported.length ? '当前冻结预算无法覆盖此任务图，请核对计划及历史用量。' : !usable.length && repairOnly.length ? '续认清单仅用于保留对应原候选源码的修复。' : !usable.length ? !graphSupported ? `逐任务计划需要2至${PLANNED_TASK_LIMIT}项、统一基础程序和最终集成任务；请先调整并重新确认计划，没有开始收费执行。` : '必须先认可当前联合HTTP与浏览器验收定义。' : '当前联合验收定义已认可，可以开始开发。') }, executions };
  }
  async function restore(row) {
    if (workerIntent(row.id)) {
      let state = states.get(row.id);
      if (!state) { state = { worker: true, client: null, grant: null, record: null, controller: new AbortController(), done: null, timer: null }; states.set(row.id, state); }
      try { await observeWorker(row.id, state); }
      catch { restorationErrors.set(row.id, '持久Worker的原始审批、签名或源码尚未完整核对；未调用新模型。'); }
      return;
    }
    if (restoring.has(row.id)) return restoring.get(row.id);
    const work = (async () => {
      if (attemptedRestorations.has(row.id) || !current(row) || active(row.project_id) || barriers.has(row.project_id)) return;
      const saved = db.prepare('SELECT seal FROM accepted_checkpoints WHERE execution_id=?').get(row.id);
      if (!saved) { restorationErrors.set(row.id, '此历史记录未封存，不能仅凭JSON恢复交付。'); return; }
      if (!checkpoints.available()) { restorationErrors.set(row.id, '本地交付凭据不可用；未重新签署或更改历史记录。'); return; }
      const frozenRow = digest(row), frozenSeal = saved.seal, controller = new AbortController();
      restorationControllers.set(row.id, controller); attemptedRestorations.add(row.id); barriers.add(row.project_id); let occupied = false;
      try {
        await withCheckpoint(row.project_id, () => verificationService.withApprovedExecution({ projectId: row.project_id, runId: row.run_id, proposalId: row.proposal_id, revision: row.definition_revision }, async grant => {
          // Preparation only reads owned sources. A failed local check must not
          // turn into an unconfirmed remote request in the verifier lifecycle.
          let unknown = false;
          try {
            available(); grant.assertCurrent(); const record = JSON.parse(row.record), seal = JSON.parse(frozenSeal), final = isTaskRun(record) ? record.integration : record;
            const checkpoint = (seal.version === 3 ? checkpoints.verifyEvolution : checkpoints.verify)({ row, record: final, ...(isTaskRun(record) ? { executionRecord: record } : {}), seal, policyHash: plannedExecutionPolicyHash, manifest: grant.manifest });
            transaction(() => {
              need(!active(row.project_id) && digest(select(row.id)) === frozenRow && current(select(row.id)), 409, 'stale_checkpoint', '当前交付检查点已变化。');
              db.prepare("UPDATE executions SET status='restoring_delivery',active=1,control=control+1,owner=?,updated_at=? WHERE id=?").run(owner, new Date().toISOString(), row.id);
              db.prepare("INSERT INTO checkpoint_restorations VALUES(?,'checking','{}',?) ON CONFLICT(execution_id) DO UPDATE SET status=excluded.status,details=excluded.details,at=excluded.at").run(row.id, new Date().toISOString());
            });
            occupied = true; const pendingRow = digest(select(row.id));
            const paths = planWritablePaths(grant.task.tasks);
            await inspectPlannedSource({ rootDir: root, reportPath: final.reportPath, expectedRecord: final,
              binding: { projectId: row.project_id, specRevision: grant.binding.specRevision, planRevision: grant.binding.planRevision }, writablePaths: paths, signal: AbortSignal.any([grant.signal, controller.signal]) });
            available(); grant.assertCurrent(); need(digest(select(row.id)) === pendingRow
              && db.prepare('SELECT seal FROM accepted_checkpoints WHERE execution_id=?').get(row.id)?.seal === frozenSeal && current(select(row.id)), 409, 'stale_checkpoint', '恢复期间来源或记录已变化。');
            need(isPlannedWebDeliveryAccepted({ record: final, manifest: grant.manifest, checkpoint, executionId: row.id }), 409, 'invalid_checkpoint', '检查点不满足完整历史验收条件。');
            transaction(() => {
              need(digest(select(row.id)) === pendingRow && current(select(row.id)) && !closing, 409, 'stale_checkpoint', '恢复发布前当前状态已变化。');
              db.prepare("UPDATE executions SET status='accepted',active=0,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
              db.prepare("UPDATE checkpoint_restorations SET status='restored',details=?,at=? WHERE execution_id=?").run(JSON.stringify({ historicalAcceptance: true, newModelCalls: 0 }), new Date().toISOString(), row.id);
            });
            manifests.set(row.id, grant.manifest); verifiedRecords.set(row.id, record); deliveryRecords.set(row.id, final); restoredCheckpoints.set(row.id, checkpoint); restorationErrors.delete(row.id);
          } catch (error) {
            unknown = error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false;
            restorationErrors.set(row.id, unknown ? '交付核对进程停止尚未确认，项目保持待协调；未调用模型。' : '未能核对来源、封签、代码、回执或策略；本次会话保持历史只读，修复后重启再核对，未调用模型。');
            if (occupied && owns()) transaction(() => {
              db.prepare('UPDATE executions SET status=?,active=?,updated_at=? WHERE id=? AND owner=?').run(unknown ? 'reconciliation_required' : 'accepted', unknown ? 1 : 0, new Date().toISOString(), row.id, owner);
              db.prepare('UPDATE checkpoint_restorations SET status=?,details=?,at=? WHERE execution_id=?').run(unknown ? 'reconciliation_required' : 'rejected', JSON.stringify({ newModelCalls: 0, ...(error?.result ? { process: error.result } : {}) }), new Date().toISOString(), row.id);
            });
          }
          return { terminationConfirmed: !unknown };
        }));
      } catch { restorationErrors.set(row.id, '当前项目或批准定义尚不允许恢复交付；未调用模型。'); if (!occupied) attemptedRestorations.delete(row.id); }
      finally { barriers.delete(row.project_id); restorationControllers.delete(row.id); }
    })();
    restoring.set(row.id, work); try { await work; } finally { if (restoring.get(row.id) === work) restoring.delete(row.id); }
  }
  async function finish(id, record) {
    const row = select(id); if (!owns() || row?.owner !== owner) return;
    const state = states.get(id), frozen = JSON.parse(row.budget), manifest = manifests.get(id);
    const same = record && record.id === state?.handle?.id && record.projectId === row.project_id && record.runId === row.run_id;
    const admissionOnly = !state?.handle && record?.kind === 'controller_admission';
    const countValid = same && Number.isSafeInteger(record.totalModelCalls) && record.totalModelCalls >= 0
      && record.totalModelCalls <= reservationFor(frozen) && Array.isArray(record.modelCalls)
      && record.modelCalls.every(item => item && ['coding', 'review'].includes(item.role) && ['model', 'trusted_fixture', 'diagnostic'].includes(item.kind))
      && record.modelCalls.filter(item => item.kind === 'model' && item.dispatched !== false).length === record.totalModelCalls;
    let status = same || admissionOnly ? record.status : 'failed';
    let qualified = false;
    try { if (record?.evolutionSource) { assertPlannedEvolutionAcceptance(record, manifest); qualified = true; } else qualified = isTaskRun(record) ? isPlannedTaskRunAccepted(record, manifest) : isPlannedWebTaskAccepted(record, manifest); } catch {}
    if (status === 'accepted' && (!current(row) || !manifest || !qualified)) status = 'failed';
    if (!['accepted', 'failed', 'stopped', 'timed_out', 'diagnostic_passed', 'reconciliation_required'].includes(status)) status = 'failed';
    const unknown = status === 'reconciliation_required' || !admissionOnly && (!same || record.terminationConfirmed !== true || !countValid);
    const stored = same || admissionOnly ? record : { kind: 'controller_result_unknown', status: 'reconciliation_required', terminationConfirmed: false,
      error: '未能核对本执行的结果归属、停止或用量；保留原预算预留，等待核对。' };
    transaction(() => {
      if (!owns() || select(id).owner !== owner) return;
      db.prepare('UPDATE executions SET status=?,active=?,record=?,updated_at=? WHERE id=?').run(unknown ? 'reconciliation_required' : status, unknown ? 1 : 0, JSON.stringify(stored), new Date().toISOString(), id);
      if (!unknown) {
        const calls = admissionOnly ? 0 : record.totalModelCalls;
        need(calls >= 0 && calls <= reservationFor(frozen), 409, 'invalid_result', '执行用量不符合冻结预算。');
        db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-?,used_calls=used_calls+? WHERE project_id=? AND run_id=?').run(reservationFor(frozen), calls, row.project_id, row.run_id);
      }
      if (!unknown && status === 'accepted') {
        need(current(select(id)) && !closing, 409, 'stale_execution', '封存前当前批准已失效。');
        const final = isTaskRun(record) ? plannedTaskIntegration(record, manifest) : record;
        if (state.subjectDescriptor) assertExecutionSubjectCurrent(state.subjectDescriptor);
        const seal = (final.evolutionSource ? checkpoints.signEvolution : checkpoints.sign)({ row: select(id), record: final, ...(isTaskRun(record) ? { executionRecord: record } : {}), manifest });
        db.prepare('INSERT INTO accepted_checkpoints VALUES(?,?)').run(id, JSON.stringify(seal));
        if (final.evolutionSource) restoredCheckpoints.set(id, checkpoints.verifyEvolution({ row: select(id), record: final, manifest, seal, policyHash: plannedExecutionPolicyHash }));
      }
    });
    if (!unknown && status === 'accepted') { verifiedRecords.set(id, record); deliveryRecords.set(id, isTaskRun(record) ? plannedTaskIntegration(record, manifest) : record); }
  }
  async function revalidateCandidate(raw, { subject = createLocalExecutionSubject(), assertAccess = () => true } = {}) {
    const value = input(raw, ['projectId', 'runId', 'executionId', 'candidateCommit', 'manifestHash', 'validatorRevision']);
    available(); assertAccess();
    const original = select(value.executionId);
    need(original && original.project_id === value.projectId && original.run_id === value.runId && current(original)
      && original.status === 'failed' && !original.active && value.validatorRevision === workerPolicyHash(), 409, 'candidate_revalidation_changed', '原失败、规划或验证器版本已变化。');
    const signed = readSignedWorkerAuthorization(workerStore, original.id), selected = modelSelection();
    need(signed.definition.manifestHash === value.manifestHash, 409, 'candidate_revalidation_changed', '原候选、冻结清单无法匹配。');
    const graph = settledGraph(original, JSON.parse(original.record), JSON.parse(original.binding), value.manifestHash);
    const target = candidateRevalidationTarget(graph, signed.task.tasks), intent = workerIntent(original.id);
    need(useWorkers && intent?.phase === 'settled' && target.record.candidateCommit === value.candidateCommit
      && signed.configRevision === workerModelConfigRevision(selected.workerConfig)
      && workerHash(signed.subject) === workerHash(describeExecutionSubject(subject)), 409, 'candidate_revalidation_changed', '原候选、冻结清单、模型配置或执行授权无法匹配。');
    const requestKey = workerHash({ executionId: original.id, recordHash: workerHash(graph), validatorRevision: value.validatorRevision });
    const linked = db.prepare('SELECT execution_id FROM candidate_revalidations WHERE request_key=?').get(requestKey);
    if (linked) { const row = select(linked.execution_id); need(row && row.proposal_id === original.proposal_id && row.definition_revision === original.definition_revision
      && (!row.binding || current(row)), 409, 'candidate_revalidation_changed', '接续运行已不属于当前版本。'); return { execution: publicRow(row), duplicate: true }; }
    const grant = verificationService.workerExecution(workerInput(original), { historical: true }); grant.assertCurrent();
    need(latestDefinitionExecution({ ...value, proposalId: original.proposal_id, revision: original.definition_revision })?.id === original.id,
      409, 'candidate_revalidation_changed', '已有较新的开发尝试，不能复活旧候选。');
    await inspectPlannedSource({ rootDir: root, reportPath: target.record.reportPath, expectedRecord: target.record, binding: grant.binding,
      writablePaths: planWritablePaths(grant.task.tasks), timeoutMs: PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS, signal: grant.signal });
    available(); assertAccess(); grant.assertCurrent();
    const prefix = completedSerialPrefix(graph, grant.task.tasks);
    const remainingCalls = signed.budget.maxModelCalls - graph.totalModelCalls;
    need(remainingCalls > 0, 409, 'candidate_revalidation_budget_exhausted', '原冻结授权的剩余调用不足；未新增用量授权。');
    const candidateRevalidation = { sourceExecutionId: original.id, outcomeHash: intent.result_hash, taskId: target.id,
      candidateCommit: target.record.candidateCommit, recordHash: workerHash(target.record), remainingCalls };
    const { capabilities: admission } = await list({ projectId: value.projectId, runId: value.runId });
    return start({ projectId: value.projectId, runId: value.runId, proposalId: original.proposal_id, revision: original.definition_revision,
      contractRevision: admission.contractRevision, executionRecipeId: 'sequential' }, undefined,
    { subject, retryOf: original.id, candidateRevalidation, revalidationKey: requestKey,
      revalidationPrefix: prefix.length ? { executionId: original.id, outcomeHash: intent.result_hash, tasks: prefix.map(completedPrefixTask) } : undefined });
  }

  async function start(raw, initialSource, options = {}) {
    const selected = modelSelection(), { settings, reviewSettings, workerConfig } = selected;
    const names = ['projectId', 'runId', 'proposalId', 'revision', 'contractRevision'];
    if (raw && Object.hasOwn(raw, 'executionRecipeId')) names.push('executionRecipeId');
    const value = input(raw, names); available();
    const requestedRecipe = executionRecipes.find(recipe => recipe.id === value.executionRecipeId);
    need(!value.executionRecipeId || requestedRecipe, 400, 'invalid_execution_recipe', '未知的逐任务执行配方，请刷新后重新选择。');
    const subject = options.subject ?? createLocalExecutionSubject(), subjectDescriptor = describeExecutionSubject(subject);
    need(!dependencies.requiresExecutionSubject?.() || subjectDescriptor.kind === 'team', 403, 'execution_subject_required', '团队执行必须绑定当前真实启动者。');
    need(HASH.test(value.revision) && HASH.test(value.contractRevision), 400, 'invalid_revision', '请核对当前定义与执行预算。');
    const definitions = typeof verificationService?.list === 'function' ? await verificationService.list({ projectId: value.projectId, runId: value.runId }) : { proposals: [] };
    available();
    const planning = persistedPlanning(value), dependencyExecution = planning?.run?.dependencyExecution === true;
    const dependencyPlanRevision = dependencyExecution ? planning.run.planRevision : null;
    const selectedDefinition = (definitions.proposals ?? []).find(item => item.id === value.proposalId && item.revision === value.revision && item.current && item.approved && item.proposal?.browser);
    need(!dependencyExecution || hasDependencyExecutionDefinition(selectedDefinition?.proposal), 409, 'dependency_execution_definition_required', dependencyExecutionDefinitionReason);
    need(selectedDefinition, 409, 'approval_required', '须先认可当前联合验收定义；未开始执行或占用尝试预算。');
    const isGraphDefinition = selectedDefinition.proposal.taskScopes?.length >= 2;
    need(!requestedRecipe || isGraphDefinition, 409, 'execution_recipe_unavailable', '执行配方只适用于当前已认可的逐任务联合验收清单。');
    need(!selectedDefinition.policyRenewal || initialSource, 409, 'policy_renewal_repair_required', '续认清单必须以对应历史源码及全部阻塞意见发起保留源码修复。');
    const evolution = options.workerEvolution, repair = options.workerRepair;
    const persistentWorker = useWorkers && (!options.createSeed || !!evolution);
    need(!dependencyExecution || !initialSource, 409, 'repair_worker_scope_unavailable', '按图任务从各自的已验收前置候选接续，整项目保留源码修复需要同版整项目验收清单。');
    if (persistentWorker && initialSource) {
      need(repair && !selectedDefinition.proposal.taskScopes, 409, 'repair_worker_scope_unavailable', '保留源码修复需要当前同版的整项目验收清单。');
    }
    const previous = latestDefinitionExecution(value);
    need(!previous || publicRow(previous, selectedDefinition.proposal).failureHelp?.action !== 'review_checklist',
      409, 'checklist_needs_revision', '当前验收清单缺少可核验的前置步骤。请先准备清单修订，再开始开发。');
    if (options.retryOf !== undefined) {
      need(options.retryOf === previous?.id && !previous.active && previous.status === 'failed' && current(previous)
        && !initialSource && !options.createSeed && !evolution && !repair,
      409, 'stale_development_retry', '原失败开发不是当前批准计划与清单的最新尝试。');
    }
    if (options.createSeed) need(!selectedDefinition.proposal.taskScopes || !persistentWorker && selectedDefinition.proposal.taskScopes.length <= 1,
      409, 'evolution_task_graph_unsupported', '数据演进当前仅支持整体联合验收，尚不支持多任务种子，没有占用模型预算。');
    if (isGraphDefinition) {
      const issue = graphAdmissionIssue(value, planning);
      need(!issue, 409, 'unsupported_task_graph', dependencyExecution ? issue : `逐任务计划需要2至${PLANNED_TASK_LIMIT}项、统一基础程序和最终集成任务；请先调整并重新确认计划，没有占用尝试或模型预算。`);
    }
    const assertReady = () => {
      const issue = preparationIssue(selected);
      need(!issue, 409, 'not_ready', issue);
      need(!active(value.projectId) && !barriers.has(value.projectId), 409, 'not_ready', '同项目有执行、检查点或未知状态待核对。');
    };
    assertReady();
    try { await assertPlannedBrowserDependency(dependencies.loadBrowserDriver); }
    catch (error) { fail(409, error.code, error.message); }
    available(); assertReady(); assertExecutionSubjectCurrent(subjectDescriptor);
    const latest = persistedPlanning(value);
    if (dependencyExecution || latest?.run?.dependencyExecution === true) {
      need(dependencyExecution && latest?.run?.dependencyExecution === true && latest.run.planRevision === planning.run.planRevision,
        409, 'stale_planning', '任务图版本已变化，请重新核对当前联合验收清单。');
      const { projectId, runId, proposalId, revision } = value;
      const binding = verificationService?.assertApprovedDefinition?.({ projectId, runId, proposalId, revision });
      need(binding?.planRevision === latest.run.planRevision, 409, 'dependency_execution_definition_required', dependencyExecutionDefinitionReason);
    }
    need(options.repairAdvice === undefined || options.retryOf !== undefined && isGraphDefinition, 409, 'stale_task_advice', '诊断建议只适用于同版任务图重试。');
    const { retryDiagnostics, retrySources, completedPrefix } = options.candidateRevalidation
      ? { completedPrefix: options.revalidationPrefix } : options.retryOf !== undefined && isGraphDefinition
      ? await priorGraphEvidence({ value, previous, selectedDefinition, tasks: planning.run.tasks, repairAdvice: options.repairAdvice,
        preserveCompleted: options.preserveCompleted === true, restoreScope: options.restoreScope }) : {};
    available(); assertReady(); assertExecutionSubjectCurrent(subjectDescriptor);
    const inheritedBudget = options.retryOf && JSON.parse(previous.budget);
    const originalCallLimit = options.candidateRevalidation?.remainingCalls ?? (inheritedBudget?.originalAuthorizationContinuation
      ? reservationFor(inheritedBudget) - JSON.parse(previous.record).totalModelCalls : undefined);
    need(originalCallLimit === undefined || Number.isSafeInteger(originalCallLimit) && originalCallLimit > 0,
      409, 'original_authorization_exhausted', '原授权已无剩余调用，未重新派发或追加计费。');
    const id = randomUUID(), now = new Date().toISOString(); let frozen, executionBudget;
    transaction(() => {
      if (options.retryOf !== undefined) {
        const latest = latestDefinitionExecution(value);
        need(latest?.id === previous.id && !active(value.projectId) && digest(latest) === digest(previous) && current(latest),
          409, 'stale_development_retry', '原失败开发在派发前发生变化。');
      }
      // The same transaction owns the evolution link, execution row and budget.
      const intent = options.evolutionStart;
      if (intent) {
        need(options.createSeed && options.assertAdmission() === true, 409, 'evolution_start_unavailable', '演进启动授权已经变化。');
        need(findEvolutionStart({ ...intent, projectId: value.projectId, runId: value.runId, proposalId: value.proposalId, revision: value.revision }) === null,
          409, 'evolution_start_already_reserved', '此演进已关联既有研发执行。');
      }
      const old = budgetRow(value.projectId, value.runId);
      if (options.revalidationKey) need(!db.prepare('SELECT 1 FROM candidate_revalidations WHERE request_key=?').get(options.revalidationKey),
        409, 'candidate_revalidation_started', '该验证器的接续运行已创建，请刷新原运行。');
      const candidates = dependencyExecution ? [selectedDefinition] : definitions.proposals ?? [];
      frozen = admissionBudget(old, candidates, dependencyPlanRevision);
      need(value.contractRevision === contract(frozen, selected, dependencyPlanRevision), 409, 'contract_changed', '执行规则、模型或预算已变化，请重新核对。');
      need(supportsDefinition(selectedDefinition, frozen) && (!isGraphDefinition || graphModelLimitsValid(frozen)),
        409, 'definition_budget_changed', '当前冻结预算不覆盖该任务图；请核对定义及新规划预算。');
      const recipes = isGraphDefinition ? availableRecipes(frozen) : [];
      const recipe = requestedRecipe ?? recipes.at(-1);
      need(!isGraphDefinition || recipes.includes(recipe), 409, 'execution_recipe_unavailable', '当前冻结预算不支持该配方，请刷新后重新选择。');
      const reservation = Math.min(reservationFor(frozen), originalCallLimit ?? reservationFor(frozen));
      need((old?.reserved_calls ?? 0) === 0, 409, 'reservation_pending', '上次执行的模型用量还在核对，请刷新进度。');
      const storedBudget = JSON.stringify(dependencyPlanRevision ? { ...frozen, dependencyPlanRevision } : frozen);
      if (!old) db.prepare('INSERT INTO budgets VALUES(?,?,?,0,0,0)').run(value.projectId, value.runId, storedBudget);
      else if (dependencyPlanRevision && JSON.parse(old.budget).dependencyPlanRevision !== dependencyPlanRevision) {
        db.prepare('UPDATE budgets SET budget=? WHERE project_id=? AND run_id=?').run(storedBudget, value.projectId, value.runId);
      }
      db.prepare('UPDATE budgets SET attempts=attempts+1,reserved_calls=reserved_calls+? WHERE project_id=? AND run_id=?').run(reservation, value.projectId, value.runId);
      executionBudget = { ...frozen, modelPrices: selected.modelPrices,
        ...(originalCallLimit !== undefined ? { attemptModelCalls: reservation, originalAuthorizationContinuation: true } : {}),
        ...(recipe ? { executionRecipeId: recipe.id, maxConcurrency: recipe.maxConcurrency } : {}) };
      db.prepare("INSERT INTO executions VALUES(?,?,?,?,?,?,'reserved',1,1,NULL,?,NULL,?,?)").run(id, value.projectId, value.runId, value.proposalId, value.revision, owner, JSON.stringify(executionBudget), now, now);
      if (options.revalidationKey) db.prepare('INSERT INTO candidate_revalidations VALUES(?,?,?)').run(options.revalidationKey, options.retryOf, id);
      if (intent) db.prepare('INSERT INTO evolution_starts VALUES(?,?,?,?)').run(intent.intentId, intent.evolutionId, intent.evolutionRevision, id);
      if (persistentWorker) db.prepare("INSERT INTO worker_outbox(execution_id,job_id,phase) VALUES(?,?,'reserved')").run(id, id);
    });
    if (persistentWorker) {
      const state = { worker: true, client: null, grant: null, record: null, controller: new AbortController(), done: null, timer: null, starting: null, modelSettings: workerConfig };
      states.set(id, state);
      state.starting = Promise.resolve().then(() => withCheckpoint(value.projectId, async () => {
        available(); const row = select(id);
        if (repair) assertRepairOriginal(repair, { binding: value, proposalId: row.proposal_id, revision: row.definition_revision });
        const grant = state.grant = workerAuthority(row); grant.assertCurrent();
        db.prepare("UPDATE executions SET binding=?,status='preparing',updated_at=? WHERE id=?").run(JSON.stringify(grant.binding), new Date().toISOString(), id);
        const job = createApprovedWorkerJob({ manifest: grant.manifest, task: grant.task, binding: Object.fromEntries(['projectId', 'runId', 'specRevision', 'planRevision'].map(key => [key, grant.binding[key]])),
          jobId: id, executionId: id, proposalId: row.proposal_id, revision: row.definition_revision, contextHash: grant.binding.contextHash, engineeringHash: grant.binding.engineeringHash,
          sourceRevision: grant.binding.sourceRevision, sourceGeneration: grant.binding.sourceGeneration, rootIdentity: workerStore.identity,
          configRevision: workerModelConfigRevision(workerConfig), deadlineAt: Date.parse(row.created_at) + frozen.timeoutMs,
          budget: { maxCalls: frozen.maxCalls, maxReviewCalls: frozen.maxReviewCalls, maxConcurrency: executionBudget.maxConcurrency ?? 2 }, subject, repair, evolution, retryDiagnostics, retrySources, completedPrefix,
          candidateRevalidation: options.candidateRevalidation,
          callLimit: originalCallLimit === undefined ? undefined : Math.min(originalCallLimit, reservationFor(frozen)),
          assertCurrent: () => { assertExecutionSubjectCurrent(subjectDescriptor); if (repair) assertRepairOriginal(repair, grant); return grant.assertCurrent(); } });
        const { describeApprovedWorkerJob } = await import('./planned-worker-contract.mjs'); grant.assertCurrent(); available();
        const authorization = describeApprovedWorkerJob(job);
        need(authorization.mode === (isGraphDefinition ? 'graph' : 'whole'), 409, 'worker_execution_mode_changed', 'Worker 派发模式与当前批准的任务范围不一致。');
        if (evolution) {
          const binding = openWorkerEvolutionBinding(root, authorization);
          try { binding.read(); } finally { binding.close(); }
        }
        const grantHash = workerHash(authorization);
        const intent = db.prepare("UPDATE worker_outbox SET phase='dispatch_intent',grant_hash=? WHERE execution_id=? AND phase='reserved'").run(grantHash, id);
        need(intent.changes === 1, 409, 'worker_dispatch_unknown', 'Worker派发意图未写入，未启动进程。');
        await launchPlannedWorker({ store: workerStore, job, config: workerConfig, executable });
        if (owns()) db.prepare("UPDATE worker_outbox SET phase='dispatched' WHERE execution_id=? AND phase='dispatch_intent'").run(id);
      })).catch(async error => {
        if (!owns() || closing) return;
        try { if (await settleBoundReservedWorker(select(id), { afterAssemblyFailure: true, preparationCode: error?.code })) return; }
        catch { /* A changed or incomplete admission must retain its reservation. */ }
        if (owns()) {
          db.prepare("UPDATE executions SET status='reconciliation_required',active=1,updated_at=? WHERE id=?").run(new Date().toISOString(), id);
          restorationErrors.set(id, '持久作业的派发或审批状态尚未确认；原活动槽与预算保留，禁止自动重发。');
        }
      }).finally(() => {
        state.starting = null;
        if (!owns() || closing) return;
        if (['settling_before_dispatch', 'stopped_before_dispatch'].includes(workerIntent(id)?.phase)) states.delete(id);
        else void monitorWorker(id, state);
      });
      return { execution: publicRow(select(id)) };
    }
    const state = { handle: null, cancelled: false, done: null, prepareController: new AbortController(), seedAttempted: false, subjectDescriptor }; states.set(id, state);
    state.done = Promise.resolve().then(() => withCheckpoint(value.projectId, () => verificationService.withApprovedExecution({ projectId: value.projectId, runId: value.runId, proposalId: value.proposalId, revision: value.revision }, async grant => {
      try {
      available(); need(!state.cancelled, 409, 'cancelled', '请求已在实际编码前停止。');
      if (repair) assertRepairOriginal(repair, grant);
      manifests.set(id, grant.manifest);
      db.prepare("UPDATE executions SET binding=?,status='preparing',updated_at=? WHERE id=? AND owner=?").run(JSON.stringify(grant.binding), new Date().toISOString(), id, owner);
      const assertCurrent = () => { available(); assertExecutionSubjectCurrent(subjectDescriptor); need(states.get(id) === state && !state.cancelled && select(id)?.owner === owner && current(select(id)), 409, 'stale_execution', '研发执行已停止或来源变化。'); return grant.assertCurrent(); };
      const byTask = grant.manifest.taskScopes?.length >= 2;
      need(!byTask || grant.task.tasks.length <= (frozen.taskLimit ?? 1), 409, 'definition_budget_changed', '真实任务图超过当前冻结预算。');
      let evolutionSeed;
      if (options.createSeed) {
        const deadline = Date.parse(select(id).created_at) + frozen.timeoutMs;
        state.seedAttempted = true; state.seedTimer = setTimeout(() => state.prepareController.abort(), Math.max(1, deadline - Date.now()));
        const preparationCurrent = () => { assertCurrent(); need(!state.prepareController.signal.aborted && Date.now() < deadline, 409, 'evolution_preparation_stopped', '演进准备已停止或达到本次总时限。'); return true; };
        evolutionSeed = await options.createSeed({ ...grant, executionId: id, assertCurrent: preparationCurrent, signal: AbortSignal.any([grant.signal, state.prepareController.signal]) });
        need(evolutionSeed && typeof evolutionSeed === 'object', 409, 'evolution_seed_required', '演进准备没有返回可信种子，禁止退回无旧数据的新开发。');
        preparationCurrent();
      }
      state.handle = (dependencies.startExecution ?? (byTask ? startPlannedTaskExecution : startPlannedWebExecution))({ outputDir: root, binding: { projectId: value.projectId, runId: value.runId, taskId: 'whole-planned-project', specRevision: grant.binding.specRevision, planRevision: grant.binding.planRevision, sourceRevision: grant.binding.sourceRevision },
        task: grant.task, manifest: grant.manifest, executable, initialSource, ...(options.createSeed ? { evolutionSeed } : {}),
        ...(options.repairNote === undefined ? {} : { repairNote: options.repairNote }),
        assertCurrent, signal: AbortSignal.any([grant.signal, state.prepareController.signal]), ...Object.fromEntries(['maxCalls', 'maxReviewCalls', 'timeoutMs'].map(key => [key, frozen[key]])),
        ...(options.createSeed ? { timeoutMs: Math.max(1, frozen.timeoutMs - (Date.now() - Date.parse(select(id).created_at))) } : {}),
        ...(byTask ? { maxConcurrency: executionBudget.maxConcurrency, ...(retryDiagnostics ? { retryDiagnostics } : {}), ...(retrySources ? { retrySources } : {}) } : {}),
        provider: (dependencies.createProvider ?? createProjectCodeModel)({ config: settings, feedbackSecrets: [reviewSettings.apiKey] }),
        reviewer: (dependencies.createReviewer ?? createProjectReviewModel)({ config: reviewSettings }),
        onEvent: () => { if (!owns() || states.get(id) !== state) return; const report = state.handle?.snapshot(); if (!report) return;
          db.prepare('UPDATE executions SET status=?,record=?,updated_at=? WHERE id=? AND owner=?').run(report.status, JSON.stringify(report), new Date().toISOString(), id, owner); },
      });
      return await state.handle.done;
      } catch (error) {
        if (state.handle) throw error;
        if (state.seedAttempted) return { kind: 'controller_admission', status: 'reconciliation_required', terminationConfirmed: false, totalModelCalls: 0,
          error: '演进数据或源码准备未取得完整停止证据；保留活动槽、原预算及现场，没有自动调用模型重试。' };
        return { kind: 'controller_admission', status: state.cancelled ? 'stopped' : 'failed', terminationConfirmed: true, totalModelCalls: 0,
          error: '实际编码开始前被当前状态或配置拒绝；请刷新规划、验收定义与环境后重试。' };
      }
    }))).then(record => finish(id, record)).catch(async () => {
      if (!owns()) return;
      const record = state.handle?.snapshot();
      if (record) await finish(id, { ...record, status: record.terminationConfirmed === true ? 'failed' : 'reconciliation_required',
        error: '结果或交付检查点未能可靠保存；保留现场，未自动重试模型。' });
      else {
        const report = { kind: 'controller_admission', status: state.cancelled ? 'stopped' : 'failed', terminationConfirmed: true, totalModelCalls: 0,
          error: '当前项目检查点或验收许可尚不允许执行；请刷新并核对，没有发起编码。' };
        transaction(() => { db.prepare("UPDATE executions SET status=?,active=0,record=?,updated_at=? WHERE id=? AND owner=?").run(report.status, JSON.stringify(report), new Date().toISOString(), id, owner);
          db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-? WHERE project_id=? AND run_id=?').run(reservationFor(frozen), value.projectId, value.runId); });
      }
    }).finally(() => { clearTimeout(state.seedTimer); states.delete(id); });
    return { execution: publicRow(select(id)) };
  }
  async function finishRetiredCancellation(row, state, assertAccess) {
    let cancellationStage = 'admission';
    try {
    need(!db.prepare('SELECT 1 FROM artifact_checks WHERE project_id=? AND active=1').get(row.project_id), 409, 'worker_cancel_unconfirmed', '项目仍有未知核对进程，不能声明完整停止。');
    const intent = workerIntent(row.id), job = workerStore.get(intent.job_id), frozen = JSON.parse(row.budget);
    const assertControl = () => { available(); checkPreviewAccess(assertAccess); need(workerIntent(row.id)?.grant_hash === job.grant_hash && select(row.id), 409, 'stale_execution', '取消费用核对的作业归属已变化。'); return true; };
    let permit;
    cancellationStage = 'evidence';
    try { permit = await verifyRetiredWorkerCancellation({ store: workerStore, jobId: job.id, assertControl }); }
    catch (error) {
      if (owns() && (error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false)) db.prepare("INSERT INTO artifact_checks VALUES(?,?,?,1,'reconciliation_required',?) ON CONFLICT(execution_id) DO UPDATE SET active=1,status='reconciliation_required',details=excluded.details").run(row.id, row.project_id, owner, JSON.stringify(error?.result ? { process: error.result } : {}));
      throw error;
    }
    cancellationStage = 'permit'; const { body, graph } = assertVerifiedRetiredWorkerCancellation(permit, { store: workerStore, jobId: job.id }); assertControl();
    const resultHash = workerHash(body), record = { ...structuredClone(graph), kind: 'retirement_cost_only_cancellation', status: 'stopped', terminationConfirmed: true,
      finishedAt: new Date().toISOString(), error: '作业已在已签名安全退休点取消；仅结算已发生费用，待执行任务未运行，没有软件交付资格。' };
    cancellationStage = 'budget'; transaction(() => {
      assertControl(); const live = workerIntent(row.id); need(live.phase === 'retirement_cancel_intent' && (!live.result_hash || live.result_hash === resultHash)
        && body.executionId === row.id && body.grantHash === live.grant_hash && body.settlement.releasedReservation === reservationFor(frozen), 409, 'worker_cancel_unconfirmed', '退休取消费用或原预留不一致。');
      if (!live.settled) {
        db.prepare('UPDATE budgets SET reserved_calls=reserved_calls-?,used_calls=used_calls+? WHERE project_id=? AND run_id=?').run(reservationFor(frozen), body.settlement.actualCalls, row.project_id, row.run_id);
        db.prepare('UPDATE worker_outbox SET settled=1,result_hash=? WHERE execution_id=?').run(resultHash, row.id);
      }
      db.prepare("UPDATE executions SET status='cancelling_retired',active=1,record=?,owner=?,updated_at=? WHERE id=?").run(JSON.stringify(record), owner, new Date().toISOString(), row.id);
    });
    cancellationStage = 'worker_consumption'; await workerStore.consumeRetiredCancellation(permit, { jobId: job.id }); assertControl();
    need(typeof verificationService.cancelRetiredWorkerExecution === 'function', 409, 'worker_cancel_unavailable', '缺少退休费用取消的持久授权结算入口。');
    cancellationStage = 'planning_release'; await verificationService.cancelRetiredWorkerExecution(workerInput(row), { permit, store: workerStore }); assertControl();
    cancellationStage = 'final_release'; transaction(() => { assertControl(); db.prepare("UPDATE executions SET status='stopped',active=0,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
      db.prepare("UPDATE worker_outbox SET phase='retirement_cancelled' WHERE execution_id=? AND result_hash=?").run(row.id, resultHash); });
    observedWorkerStops.add(row.id); restorationErrors.delete(row.id); state.record = record;
    } catch (error) {
      const safeCodes = new Set(['worker_old_process_unconfirmed', 'worker_exit_observation_changed', 'worker_retirement_required', 'worker_handoff_signature', 'worker_checkpoint_changed',
        'worker_frozen_state_changed', 'worker_checkpoint_calls', 'worker_retirement_cost_unknown', 'worker_authorization_signature', 'worker_authorization_changed', 'worker_cancel_unconfirmed',
        'worker_result_replay_conflict', 'execution_subject_revoked', 'service_closed', 'stale_execution', 'forbidden', 'invalid_worker_state']);
      if (owns()) db.prepare('INSERT INTO cancellation_diagnostics VALUES(?,?,?,?) ON CONFLICT(execution_id) DO UPDATE SET stage=excluded.stage,code=excluded.code,at=excluded.at')
        .run(row.id, cancellationStage, safeCodes.has(error?.code) ? error.code : 'cancellation_step_rejected', new Date().toISOString());
      throw error;
    }
  }
  async function cancel(raw, { assertAccess = () => true } = {}) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available(); const row = rowFor(value), state = states.get(row.id);
    if (state?.worker) {
      if (state.recovering) {
        state.cancelled = true;
        db.prepare("UPDATE executions SET status='cancel_requested',control=control+1,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
        return { execution: publicRow(select(row.id)) };
      }
      const intent = workerIntent(row.id), job = workerStore.get(intent.job_id);
      if (['retired', 'retirement_cancel_pending'].includes(job?.status) || intent.phase === 'retirement_cancel_intent') {
        checkPreviewAccess(assertAccess); workerStore.beginRetiredCancellation(job.id);
        db.prepare("UPDATE worker_outbox SET phase='retirement_cancel_intent' WHERE execution_id=? AND settled=0").run(row.id);
        state.cancelAttempted = true;
        try { await finishRetiredCancellation(row, state, assertAccess); }
        catch (error) { if (owns()) {
          if (error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false) db.prepare("INSERT INTO artifact_checks VALUES(?,?,?,1,'reconciliation_required',?) ON CONFLICT(execution_id) DO UPDATE SET active=1,status='reconciliation_required',details=excluded.details").run(row.id, row.project_id, owner, JSON.stringify(error?.result ? { process: error.result } : {}));
          db.prepare("UPDATE executions SET status='reconciliation_required',active=1,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id); restorationErrors.set(row.id, '退休取消仍缺少完整停止或费用证据；原活动槽和现场保留，没有新的模型调用。');
        } throw Object.assign(new Error('退休取消的历史停止或费用尚未完整核对，请保留现场。'), { status: 409, code: 'worker_cancel_unconfirmed' }); }
        return { execution: publicRow(select(row.id)) };
      }
      need(row.active && state.client, 409, 'not_running', '尚未重新连接原Worker，取消状态不能确认。');
      const result = await state.client.cancel(); available(); need(!result.commandError, 409, 'worker_cancel_unconfirmed', '原Worker尚未确认取消命令，请刷新核对。');
      db.prepare("UPDATE executions SET status='cancel_requested',control=control+1,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
      return { execution: publicRow(select(row.id)) };
    }
    need(state && row.active && row.status !== 'reconciliation_required', 409, 'not_running', '当前控制器没有可停止的研发执行。'); state.cancelled = true; state.prepareController?.abort(); state.handle?.cancel();
    db.prepare("UPDATE executions SET status='cancel_requested',control=control+1,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id); return { execution: publicRow(select(row.id)) };
  }
  async function taskControl(raw, action) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available(); const row = rowFor(value), state = states.get(row.id);
    if (state?.worker) {
      const allowed = action === 'pause' ? publicRow(row).actions.canPause : publicRow(row).actions.canResume;
      need(allowed && state.client && current(row), 409, 'task_control_unavailable', '当前Worker任务图尚不可暂停或继续。');
      const result = await state.client[action](); available(); need(!result.commandError && result.snapshot, 409, 'task_control_unavailable', 'Worker尚未确认控制命令。');
      state.record = result.snapshot; db.prepare('UPDATE executions SET status=?,record=?,updated_at=? WHERE id=? AND active=1').run(result.snapshot.status, JSON.stringify(result.snapshot), new Date().toISOString(), row.id);
      return { execution: publicRow(select(row.id)) };
    }
    const allowed = action === 'pause' ? publicRow(row).actions.canPause : publicRow(row).actions.canResume;
    need(allowed && current(row) && state && !state.cancelled && typeof state.handle?.[action] === 'function', 409, 'task_control_unavailable', '只有当前控制器持有的任务图可以暂停或继续。');
    state.handle[action](); const record = state.handle.snapshot();
    db.prepare('UPDATE executions SET status=?,record=?,updated_at=? WHERE id=? AND owner=? AND active=1').run(record.status, JSON.stringify(record), new Date().toISOString(), row.id, owner);
    return { execution: publicRow(select(row.id)) };
  }
  async function recover(raw) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available(); const row = rowFor(value), state = states.get(row.id);
    need(state?.worker && publicRow(row).actions.canRecover && !state.recovering, 409, 'worker_recovery_unavailable', '只有已安全暂停且保持当前授权的持久任务图可申请换Worker继续。');
    state.recovering = true;
    db.prepare("UPDATE executions SET status='recovery_requested',updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
    state.recovery = (async () => {
      state.grant ??= workerAuthority(row); state.grant.assertCurrent();
      let job = workerStore.get(workerIntent(row.id).job_id);
      if (job.status !== 'retired') {
        need(state.client, 409, 'worker_not_connected', '原Worker尚未连接，不能假定已停止。');
        const result = await state.client.recover(); available(); need(!result.commandError && result.job.status === 'retired', 409, 'worker_retirement_unconfirmed', '未取得原Worker的签名退休检查点。'); job = workerStore.get(job.id);
      }
      state.client?.close(); state.client = null; const stopDeadline = Date.now() + 10000;
      for (;;) {
        available(); state.grant.assertCurrent(); let stopped = false;
        try { await confirmWorkerExit({ store: workerStore, jobId: job.id, generation: job.active_generation }); stopped = true; } catch (error) { if (error.code !== 'worker_old_process_unconfirmed') throw error; }
        if (stopped) break; need(Date.now() < stopDeadline, 409, 'worker_old_process_unconfirmed', '旧Worker进程停止尚未确认。'); await new Promise(resolve => setTimeout(resolve, 50));
      }
      const assertCurrent = () => { available(); state.grant.assertCurrent(); need(!state.cancelled && states.get(row.id) === state && current(select(row.id)) && !!select(row.id).active, 409, 'stale_execution', '恢复前当前规划或作业归属已变化。'); return true; };
      const permit = await verifyPausedWorkerCheckpoint({ store: workerStore, jobId: job.id, manifest: state.grant.manifest, assertCurrent }); assertCurrent();
      await launchResumedPlannedWorker({ store: workerStore, jobId: job.id, permit, manifest: state.grant.manifest, config: state.modelSettings ?? modelSelection().workerConfig, executable }); assertCurrent();
      db.prepare("UPDATE executions SET status='running',updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
    })().catch(async () => {
      if (owns() && !closing) {
        if (state.cancelled) try {
          const job = workerStore.get(workerIntent(row.id).job_id);
          if (['retired', 'retirement_cancel_pending'].includes(job.status)) {
            workerStore.beginRetiredCancellation(job.id); db.prepare("UPDATE worker_outbox SET phase='retirement_cancel_intent' WHERE execution_id=? AND settled=0").run(row.id); state.cancelAttempted = false;
          } else if (job.registration) {
            state.client?.close(); state.client = await attachPlannedWorker({ store: workerStore, jobId: job.id, controllerId: owner, heartbeat: false });
            const response = await state.client.cancel(); need(!response.commandError, 409, 'worker_cancel_unconfirmed', '原Worker取消尚未确认。');
          } else workerStore.markUnknown(job.id);
        } catch { try { workerStore.markUnknown(workerIntent(row.id).job_id); } catch {} }
        if (!owns() || closing) return; db.prepare("UPDATE executions SET status='reconciliation_required',active=1,updated_at=? WHERE id=?").run(new Date().toISOString(), row.id);
        restorationErrors.set(row.id, '任务换Worker恢复尚未核对完成；原截止时间、费用、活动槽和现场保留，没有自动重复派发。'); }
    }).finally(() => { state.recovering = false; state.wake?.(); });
    return { execution: publicRow(select(row.id)) };
  }
  async function repair(raw, context = {}) {
    const fields = ['projectId', 'runId', 'executionId', 'contractRevision'];
    if (Object.hasOwn(raw ?? {}, 'repairNote')) fields.push('repairNote');
    if (Object.hasOwn(raw ?? {}, 'renewedDefinition')) fields.push('renewedDefinition');
    const value = input(raw, fields, 'renewedDefinition');
    const renewal = Object.hasOwn(value, 'renewedDefinition') ? input(value.renewedDefinition, ['proposalId', 'revision']) : null;
    need(!renewal || HASH.test(renewal.revision), 400, 'invalid_revision', '续认修订编号无效。');
    available();
    const repairNote = typeof value.repairNote === 'string' ? value.repairNote.trim() : undefined;
    if (value.repairNote !== undefined) {
      need(repairNote && value.repairNote.length <= 2000 && repairNote.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(repairNote),
        400, 'invalid_repair_note', '修复说明须为1至2000字符的文字。');
      modelSelection();
      need(![...modelSecrets].some(key => guardModelContent(repairNote, key).credentialResponse), 400, 'credential_input', '修复说明包含模型配置凭据，尚未开始修复。');
    }
    const row = rowFor(value), record = row.record && JSON.parse(row.record);
    const target = { binding: value, proposalId: renewal?.proposalId ?? row.proposal_id, revision: renewal?.revision ?? row.definition_revision };
    const checkSource = () => {
      const live = rowFor(value), updated = live.record && JSON.parse(live.record);
      need(renewal ? repairCandidate(live, updated) && !active(live.project_id) && !barriers.has(live.project_id)
        && publicRow(live).failureHelp?.action !== 'review_checklist' : publicRow(live).actions.canRepair,
      409, 'source_unavailable', '仅可复用已确认停止、归属匹配且来源完整的模型候选。');
      need(digest(updated) === digest(record), 409, 'stale_execution', '核对源码期间原执行已变化。');
      if (renewal) {
        need(live.proposal_id !== target.proposalId, 409, 'policy_renewal_changed', '续认清单须保留独立的批准身份。');
        assertRepairDefinition(live, updated, target);
      }
    };
    checkSource();
    const planning = getPlanningSync(value.projectId, value.runId);
    let initialSource;
    try {
      initialSource = await inspectPlannedSource({ rootDir: root, reportPath: record.reportPath, expectedRecord: record,
        binding: { projectId: value.projectId, specRevision: planning.run.specRevision, planRevision: planning.run.planRevision },
        writablePaths: planWritablePaths(planning.run.tasks) });
    } catch { fail(409, 'source_unavailable', '原源码、Git版本、模型回执或历史阻塞意见无法完整核对；没有开始收费修复。'); }
    available(); checkSource();
    let workerRepair;
    if (useWorkers || renewal) {
      const source = assertPlannedSource(initialSource, { projectId: value.projectId, specRevision: planning.run.specRevision, planRevision: planning.run.planRevision }, planWritablePaths(planning.run.tasks));
      const { sourceExecutionId, sourceReportPath, sourceReportHash, sourceCommit, sourceHash } = source.provenance;
      workerRepair = inspectWorkerRepair({ sourceServiceExecutionId: row.id, sourceExecutionId,
        sourceReportPath: path.relative(root, sourceReportPath).split(path.sep).join('/'), sourceReportHash,
        sourceRecordHash: workerHash(record), sourceCommit, sourceHash, sourceEvidenceHash: workerRepairEvidenceHash(source), repairNote: repairNote ?? null });
    }
    return start({ projectId: value.projectId, runId: value.runId, proposalId: target.proposalId, revision: target.revision, contractRevision: value.contractRevision }, initialSource, { ...context, repairNote, workerRepair });
  }
  async function download(raw) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available(); let row = rowFor(value);
    if (!verifiedRecords.has(row.id) && row.status === 'accepted' && !row.active) await restore(row);
    available(); row = rowFor(value); const view = publicRow(row);
    need(view.actions.canDownload && !row.active, 409, 'not_accepted', '当前规划尚无完整同版本验收源码。');
    return withProjectCheckpoint(value.projectId, async () => {
    const sourceGrant = await authorizeAcceptedSource(value); sourceGrant.assertCurrent();
    const record = deliveryRecords.get(row.id) ?? verifiedRecords.get(row.id), relative = path.relative(root, record.workspace);
    need(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 409, 'invalid_source', '源码不属于服务工作区。');
    const files = await readProjectFiles(record.workspace); need(digest(files) === record.versions.at(-1).sourceHash && (await verifyWebShell({ workspace: record.workspace })).hash === record.shellHash, 409, 'invalid_source', '交付前源码或外壳变化。');
    available(); need(current(select(row.id)) && publicRow(select(row.id)).actions.canDownload, 409, 'stale_execution', '交付前版本已变化。');
    const planning = getPlanningSync(value.projectId, value.runId);
    const deliveryTasks = manifests.get(row.id)?.taskScopes ? planning.run.tasks.map(executionWorkflowTask) : planning.run.tasks;
    const buffer = await createPlannedDelivery({ record, manifest: manifests.get(row.id), files, requirements: planning.run.sourceSnapshot.content, spec: planning.run.spec, tasks: deliveryTasks,
      checkpoint: restoredCheckpoints.get(row.id), executionId: row.id, modelPrices: JSON.parse(row.budget).modelPrices,
      ...(isTaskRun(verifiedRecords.get(row.id)) ? { executionRecord: verifiedRecords.get(row.id) } : {}) });
    available(); need(current(select(row.id)) && publicRow(select(row.id)).actions.canDownload, 409, 'stale_execution', '交付返回前版本已变化。');
    const finalSourceGrant = await authorizeAcceptedSource(value); finalSourceGrant.assertCurrent();
    return { buffer, filename: `planned-web-${row.id}.zip`, contentType: 'application/zip' };
    });
  }
  const previewAccess = new Map();
  function checkPreviewAccess(check) {
    const result = check?.();
    need(result !== false && !result?.then, 403, 'forbidden', '当前身份不能启动或继续预览。');
  }
  async function authorizeAcceptedSource(raw, { signal, assertAccess = () => true } = {}) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available();
    need(typeof assertAccess === 'function', 500, 'invalid_config', '源码授权缺少同步权限检查。'); checkPreviewAccess(assertAccess);
    let row = rowFor(value); if (!verifiedRecords.has(row.id) && row.status === 'accepted' && !row.active) await restore(row);
    available(); checkPreviewAccess(assertAccess); row = rowFor(value);
    const frozenRow = digest(row), selected = deliveryState(row), access = assertAccess;
    const assertCurrent = () => {
      available(); checkPreviewAccess(access);
      const latest = rowFor(value);
      historicalWorkerChecks.get(row.id)?.();
      need(digest(latest) === frozenRow && deliveryState(latest).accepted, 409, 'preview_not_accepted', '当前已验收版本或预览权限已变化。');
      return true;
    };
    assertCurrent();
    need(!evidenceChecks.has(row.project_id) && !db.prepare('SELECT 1 FROM artifact_checks WHERE project_id=? AND active=1').get(row.project_id), 409, 'evidence_check_busy', '项目已有源码证据核对或未知状态待协调。');
    const planning = getPlanningSync(value.projectId, value.runId), writablePaths = planWritablePaths(planning.run.tasks);
    const binding = { projectId: row.project_id, specRevision: selected.delivery.specRevision, planRevision: selected.delivery.planRevision };
    const controller = new AbortController(), checkToken = randomUUID(); let releaseCheck;
    const checkDone = new Promise(resolve => { releaseCheck = resolve; }); evidenceChecks.set(row.project_id, { controller, token: checkToken, done: checkDone });
    db.prepare("INSERT INTO artifact_checks VALUES(?,?,?,1,'checking','{}') ON CONFLICT(execution_id) DO UPDATE SET owner=excluded.owner,active=1,status='checking',details='{}'").run(row.id, row.project_id, owner);
    let handle;
    try {
      const actual = selected.verified, records = isTaskRun(actual) ? actual.tasks.flatMap(task => [...(task.history ?? []), task.record].filter(Boolean)) : [selected.delivery];
      const inspectWorkerHistory = () => { const intent = workerIntent(row.id); if (intent) assertWorkerGenerationEvidence({ store: workerStore, jobId: intent.job_id, record: selected.delivery, ...(isTaskRun(actual) ? { graph: actual } : {}) }); };
      inspectWorkerHistory();
      need(records.length > 0, 409, 'source_unavailable', '原始任务证据缺失。');
      // The same source history must fit during settlement, preview and download.
      const sourceTimeoutMs = workerIntent(row.id) ? PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS : 60000;
      const timeoutMs = Math.min(PLANNED_EXECUTION_TIMEOUT_MS, records.length * sourceTimeoutMs);
      const checkingSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
      for (const candidate of records) {
        assertCurrent();
        const checked = await inspectPlannedSource({ rootDir: root, reportPath: candidate.reportPath, expectedRecord: candidate, binding, writablePaths,
          timeoutMs: sourceTimeoutMs, signal: checkingSignal });
        assertCurrent(); inspectWorkerHistory(); if (candidate.id === selected.delivery.id) handle = checked;
      }
      if (!handle) handle = await inspectPlannedSource({ rootDir: root, reportPath: selected.delivery.reportPath, expectedRecord: selected.delivery, binding, writablePaths,
        timeoutMs: sourceTimeoutMs, signal: checkingSignal });
      assertCurrent();
    }
    catch (error) {
      if (error?.code === 'source_interrupted') {
        if (owns()) db.prepare("UPDATE artifact_checks SET active=0,status='interrupted' WHERE execution_id=? AND owner=? AND status='checking'").run(row.id, owner);
        throw Object.assign(new Error('本次源码证据核对已中断或超时。交付可以在同一签名版本上重新核对。'), { status: 409, code: 'source_check_interrupted' });
      }
      const unknown = error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false;
      verifiedRecords.delete(row.id); deliveryRecords.delete(row.id); restoredCheckpoints.delete(row.id); historicalWorkerChecks.delete(row.id); rejectedArtifacts.add(row.id);
      restorationErrors.set(row.id, unknown ? '源码证据核对进程停止尚未确认；项目保持待协调，未调用模型。' : '未能核对原源码、Git或私有回执；当前交付资格已撤销，请保留现场。');
      if (owns()) db.prepare('UPDATE artifact_checks SET active=?,status=?,details=? WHERE execution_id=? AND owner=?').run(unknown ? 1 : 0, unknown ? 'reconciliation_required' : 'rejected', JSON.stringify(error?.result ? { process: error.result } : {}), row.id, owner);
      throw Object.assign(new Error(unknown ? '源码核对的停止尚未确认，请保留现场等待协调。' : '原始源码、Git版本或私有回执发生变化；没有交付或开始新模型请求。'),
        { status: 409, code: unknown ? 'source_check_unknown' : 'source_evidence_changed', ...(unknown ? { reconciliationRequired: true } : {}), ...(error?.result ? { result: error.result } : {}) });
    }
    finally {
      if (owns()) db.prepare("UPDATE artifact_checks SET active=0,status='verified' WHERE execution_id=? AND owner=? AND status='checking'").run(row.id, owner);
      if (evidenceChecks.get(row.project_id)?.token === checkToken) evidenceChecks.delete(row.project_id);
      releaseCheck();
    }
    assertCurrent();
    const source = assertPlannedSource(handle, binding, writablePaths);
    need(source.provenance.sourceCommit === selected.delivery.candidateCommit && source.provenance.sourceHash === selected.delivery.versions.at(-1).sourceHash,
      409, 'preview_source_changed', '预览代码来源与验收版本不同。');
    const origin = JSON.parse(row.binding);
    return { files: source.files, sourceHandle: handle, sourceRootDir: root, originBinding: { projectId: row.project_id, runId: row.run_id,
      executionId: source.provenance.sourceExecutionId, candidateCommit: source.provenance.sourceCommit, sourceHash: source.provenance.sourceHash,
      sourceRevision: origin.sourceRevision, sourceGeneration: origin.sourceGeneration ?? 0, specRevision: origin.specRevision, planRevision: origin.planRevision },
      sourceHash: source.provenance.sourceHash, shellHash: selected.delivery.shellHash,
      ...(selected.delivery.evolutionSource ? { evolutionSource: structuredClone(selected.delivery.evolutionSource) } : {}),
      ...(selected.delivery.evolutionMigration ? { evolutionMigration: structuredClone(selected.delivery.evolutionMigration) } : {}), assertCurrent };
  }
  async function authorizePreview(value, { signal } = {}) {
    return authorizeAcceptedSource(value, { signal, assertAccess: previewAccess.get(value.executionId) });
  }
  async function preview(raw, { assertAccess = () => true } = {}) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available(); need(typeof assertAccess === 'function', 500, 'invalid_config', '预览权限门禁无效。');
    checkPreviewAccess(assertAccess); let row = rowFor(value);
    if (!verifiedRecords.has(row.id) && row.status === 'accepted' && !row.active) await restore(row);
    return withCheckpoint(value.projectId, async () => {
      available(); checkPreviewAccess(assertAccess); row = rowFor(value);
      need(publicRow(row).actions.canPreview, 409, 'preview_not_accepted', '仅当前已完整验收且无活动的项目可启动预览。');
      previewAccess.set(row.id, assertAccess);
      try { const { preview: result } = await previews.start(value); return { execution: publicRow(rowFor(value)), preview: result }; }
      catch (error) { previewAccess.delete(row.id); throw error; }
    });
  }
  async function stopPreview(raw) {
    const value = input(raw, ['projectId', 'runId', 'executionId']); available(); const row = rowFor(value);
    const result = await previews.stop(value); previewAccess.delete(row.id); available(); return { execution: publicRow(rowFor(value)), preview: result.preview };
  }
  async function withProjectCheckpoint(projectId, work) {
    available(); need(ID.test(projectId) && typeof work === 'function' && !barriers.has(projectId) && !active(projectId), 409, 'project_busy', '项目有研发执行或未知状态待协调。');
    barriers.add(projectId); try { return await work(); } finally { barriers.delete(projectId); }
  }
  function shutdown() { return shutdownPromise ??= (async () => {
    if (closed) return; closing = true; for (const state of states.values()) {
      if (state.worker) { state.controller.abort(); clearTimeout(state.timer); state.wake?.(); }
      else { state.cancelled = true; state.prepareController?.abort(); state.handle?.cancel(); }
    }
    let detachTimer; try { await Promise.race([Promise.allSettled([...states.values()].filter(state => state.worker).map(state => state.client?.detach())), new Promise(resolve => { detachTimer = setTimeout(resolve, 1500); })]); } finally { clearTimeout(detachTimer); }
    for (const controller of restorationControllers.values()) controller.abort();
    for (const { controller } of evidenceChecks.values()) controller.abort();
    let timer; try { await Promise.race([Promise.allSettled([...states.values()].flatMap(state => [state.starting, state.done]).concat([...restoring.values()], [...evidenceChecks.values()].map(check => check.done))), new Promise(resolve => { timer = setTimeout(resolve, 1500); })]); } finally { clearTimeout(timer); }
    await previews?.shutdown(); previewAccess.clear();
    if (owns()) { db.prepare("UPDATE artifact_checks SET status='reconciliation_required' WHERE active=1 AND owner=?").run(owner); db.prepare("UPDATE executions SET status='reconciliation_required',control=control+1 WHERE active=1 AND NOT EXISTS(SELECT 1 FROM worker_outbox w WHERE w.execution_id=executions.id)").run(); db.prepare('UPDATE owner SET token=NULL,pid=NULL WHERE token=?').run(owner); }
    checkpoints.close(); workerStore?.close(); db.close(); closed = true;
  })(); }
  const abandonedReservations = db.prepare("SELECT e.* FROM executions e JOIN worker_outbox w ON w.execution_id=e.id WHERE e.active=1 AND w.phase IN ('reserved','settling_before_dispatch')").all();
  // Initializing an empty database cannot establish absence in the original Worker store.
  try { workerStore = openPlannedWorkerStore({ rootDir: path.join(root, 'workers'), create: abandonedReservations.length === 0 }); }
  catch { if (useWorkers) workerReady = false; }
  for (const row of abandonedReservations) {
    let stopped = false;
    try { stopped = await reconcileReservedWorker(row); }
    catch { /* Preserve the reservation if stores or evidence cannot be read. */ }
    if (!stopped) {
      db.prepare("UPDATE executions SET status='reconciliation_required',control=control+1,updated_at=? WHERE id=? AND active=1 AND status<>'reconciliation_required'")
        .run(new Date().toISOString(), row.id);
      restorationErrors.set(row.id, 'Worker 原派发或审批占用无法完整核对。原预留和记录保留，禁止自动重发。');
    }
  }
  if (useWorkers && (typeof verificationService?.workerExecution !== 'function' || typeof verificationService?.completeWorkerExecution !== 'function' || typeof verificationService?.stopWorkerExecution !== 'function')) workerReady = false;
  try { previews = await createPlannedPreviews({ rootDir: path.join(root, 'previews'), executable, authorize: authorizePreview,
    assertIdle: projectId => { available(); need(!active(projectId) && !barriers.has(projectId), 409, 'project_busy', '同项目有执行、预览或未知状态待协调。'); },
    dependencies: dependencies.startPreviewRuntime ? { startRuntime: dependencies.startPreviewRuntime } : {} }); }
  catch (error) { checkpoints.close(); workerStore?.close(); db.prepare('UPDATE owner SET token=NULL,pid=NULL WHERE token=?').run(owner); db.close(); throw error; }
  return Object.freeze({ list: raw => list(raw), readActiveWorker, readAutomaticStatus, timeoutMs, start: (raw, context = {}) => start(raw, undefined, context),
    canPrepare: () => !preparationIssue(), preparationIssue,
    startEvolution: (raw, options) => {
      need(options && Object.keys(options).every(key => ['createSeed', 'subject', 'evolutionStart', 'assertAdmission', 'workerEvolution'].includes(key))
        && typeof options.createSeed === 'function' && (options.evolutionStart === undefined ? options.assertAdmission === undefined : typeof options.assertAdmission === 'function'),
      500, 'invalid_config', '演进执行缺少可信私有种子工厂或启动授权。');
      const evolutionStart = options.evolutionStart === undefined ? undefined : input(options.evolutionStart, ['evolutionId', 'evolutionRevision', 'intentId', 'authority']);
      const workerEvolution = options.workerEvolution === undefined ? undefined : inspectWorkerEvolution(options.workerEvolution);
      need(!workerEvolution || evolutionStart && Object.entries(evolutionStart).every(([key, value]) => workerEvolution[key] === value),
        409, 'worker_evolution_binding_changed', '演进启动和持久授权的归属不一致。');
      return start(raw, undefined, { ...options, evolutionStart, workerEvolution });
    },
    evolutionStartAuthority, findEvolutionStart, workerEvolutionSupported: useWorkers,
    revalidateCandidate, inspectRetryEvidence, prepareTaskRepairAdvice, policyRenewalSource, repair, cancel, recover, preview, stopPreview, authorizeAcceptedSource, pause: raw => taskControl(raw, 'pause'), resume: raw => taskControl(raw, 'resume'), download, withProjectCheckpoint, shutdown });
}

import { interruptedGapDraft } from '../acceptance/browser-gaps.mjs';
import { partitionHttp, actionableDefects, disputeNotice } from '../workflow/recovery.mjs';
import { createHash } from 'node:crypto';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { normalizeAppProfile, resolveProjectProfile } from '../../stacks/registry.mjs';
import { passesRequiredSuites } from './release-policy.mjs';
import { checkedContractForSeal } from './multi-stack-archive.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { staticBlockers } from '../static-audit.mjs';
import { retainReviewGaps, sanitizeReworkBlockingIssue } from '../review/concerns.mjs';
import { ACCEPTANCE_POLICY_HASH, LEGACY_POLICY_HASHES, validateAcceptanceScript } from '../acceptance/validation.mjs';

const order = ['intake', 'meeting', 'spec', 'planning', 'design_review', 'coding', 'api_test', 'e2e_test', 'review', 'release'];
const digest = text => createHash('sha256').update(text).digest('hex');
const conflict = message => Object.assign(new Error(message), { status: 409 });

export function checkpointProfile(ctx) {
  return ctx.stackProfile?.isLegacyNodeWeb === false ? { appProfile: normalizeAppProfile(ctx.stackProfile) } : {};
}

// No temporary path, live process, environment or model configuration is resumable.
export function freezeExecution(ctx) {
  const coding = ctx.lastCoding;
  if (coding?.status !== 'completed') return null;
  const data = {
    ...checkpointProfile(ctx),
    candidate: {
      status: coding.status, candidateCommit: coding.candidateCommit, sourceHash: coding.sourceHash,
      files: coding.files, turns: coding.turns,
    },
    selfCheck: ctx.lastSelf, staticAudit: ctx.lastStaticAudit,
    stage: ctx.acceptanceStage ?? null, attemptNumber: ctx.attemptNumber, policyHash: ACCEPTANCE_POLICY_HASH,
    lastCodingDurationMs: ctx.lastCodingDurationMs,
    ...(ctx.httpDraft ? { httpDraft: ctx.httpDraft } : {}),
  };
  return { ...data, checksum: digest(JSON.stringify(data)) };
}

function checkScripts(stage, coding) {
  const { scripts, execution } = stage;
  const valid = execution?.sourceHash === coding.sourceHash && execution.terminationConfirmed && execution.sourceUnchanged
    && stage.candidateCommit === coding.candidateCommit && execution.http
    && digest(scripts?.httpTestCode || '') === scripts?.httpHash && validateAcceptanceScript(scripts.httpTestCode, 'http').ok;
  if (!valid) throw conflict('接口用例或测试记录与冻结的候选版本不一致，请重新执行接口测试。');
  if (stage.nodeId !== 'api_test' && !execution.browserSuite?.skipped) checkBrowserScripts(scripts, execution);
}

function checkBrowserScripts(scripts, execution) {
  if (!execution.browserSuite || digest(scripts.browserTestCode || '') !== scripts.browserHash
    || !validateAcceptanceScript(scripts.browserTestCode, 'browser').ok) {
    throw conflict('浏览器脚本与检查点不一致，请重新执行浏览器测试。');
  }
}

export function assertCheckpointProfile(current, saved) {
  const prior = normalizeAppProfile(saved);
  const profile = normalizeAppProfile(current);
  if (prior.stackId !== profile.stackId || prior.archetypeId !== profile.archetypeId ||
      prior.effectiveRuntimeMode !== profile.effectiveRuntimeMode) {
    throw conflict('检查点所属应用类型、技术栈或运行环境与当前执行不一致。');
  }
}

function matchesCandidate(item, coding) {
  return item?.sourceHash === coding.sourceHash && item?.candidateCommit === coding.candidateCommit;
}

function acceptedProfileStage({ nodeId, routing, status, review }) {
  return nodeId === 'review' && routing === 'accepted' && status === 'passed'
    && review?.complete === true && review.verdict === 'pass' && review.openBlockingIssues === 0;
}

function matchesProfileExecution(stage, coding, profile) {
  const { execution } = stage;
  if (!execution?.allPassed || !execution.terminationConfirmed || !execution.sourceUnchanged) return false;
  const evidence = [stage, execution, stage.review, execution.http, execution.browserSuite];
  if (execution.contractSuite) evidence.push(execution.contractSuite);
  return evidence.every(item => matchesCandidate(item, coding)) && passesRequiredSuites(execution, profile);
}

function verifyProfileStage(stage, coding, profile) {
  const { scripts } = stage;
  const valid = acceptedProfileStage(stage) && matchesProfileExecution(stage, coding, profile)
    && digest(scripts?.contractScriptCode ?? '') === scripts?.contractHash;
  if (!valid) throw conflict('验收证据或评审记录与当前候选不一致，需重新验收。');
  try {
    checkedContractForSeal(stage, profile);
  } catch {
    throw conflict('检查点的业务契约或回读证据不完整，需重新验收。');
  }
}

function verifiedSourceHash(coding, profile) {
  try {
    if (profile.isLegacyNodeWeb) return computeSourceHash(validateWebDeliverySources(coding.files));
    return computeSourceHash(coding.files, profile.filePolicy);
  } catch {
    throw conflict('候选源码与检查点的技术栈文件规则不一致。');
  }
}

export function verifyExecution(saved) {
  return validateCheckpoint(saved, false);
}

function validateCheckpoint(saved, restartDev) {
  if (!saved) return;
  const { checksum, ...data } = saved;
  const coding = saved.candidate;
  const profile = resolveProjectProfile(saved.appProfile);
  const trustedPolicy = saved.policyHash === ACCEPTANCE_POLICY_HASH || (restartDev && LEGACY_POLICY_HASHES.includes(saved.policyHash));
  if (checksum !== digest(JSON.stringify(data)) || !trustedPolicy
    || coding?.status !== 'completed' || !/^[a-f0-9]{40}$/u.test(coding.candidateCommit)
    || verifiedSourceHash(coding, profile) !== coding.sourceHash) {
    throw conflict('冻结的候选源码或验收规则已经变化，请从开发节点重新执行。');
  }
  if (!saved.stage) return;
  if (profile.isLegacyNodeWeb) checkScripts(saved.stage, coding);
  else verifyProfileStage(saved.stage, coding, profile);
}

export function restoreExecution(ctx, saved) {
  assertCheckpointProfile(ctx.stackProfile ?? ctx.appProfile, saved.appProfile);
  verifyExecution(saved);
  ctx.lastCoding = saved.candidate;
  ctx.lastSelf = saved.selfCheck;
  ctx.lastStaticAudit = saved.staticAudit;
  ctx.lastCodingDurationMs = saved.lastCodingDurationMs;
  ctx.acceptanceStage = saved.stage;
  ctx.httpDraft = saved.httpDraft ?? null;
  ctx.previousScripts = saved.retryScripts ?? saved.stage?.scripts ?? null;
  if (saved.stage?.nodeId === 'review') ctx.lastAcceptance = saved.stage;
}

function collectGraphDescendants(target, nodes) {
  const children = new Map();
  for (const node of nodes) {
    for (const dep of node?.dependsOn ?? []) {
      if (!children.has(dep)) children.set(dep, []);
      children.get(dep).push(node.id);
    }
  }
  const ids = new Set([target]);
  const queue = [target];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of children.get(cur) || []) {
      if (!ids.has(nxt)) {
        ids.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return ids;
}

function expandExecutionSuffix(ids) {
  const suffix = ids.has('coding')
    ? ['coding', 'api_test', 'e2e_test', 'review', 'release']
    : (ids.has('api_test') ? ['api_test', 'e2e_test', 'review', 'release'] : []);
  for (const id of suffix) ids.add(id);
}

export function downstreamOf(target, graph) {
  const nodes = graph?.nodes ?? [];
  const inGraph = nodes.some(n => n?.id === target);
  if (!order.includes(target) && !inGraph) throw conflict('请选择受支持的执行步骤。');

  const ids = inGraph ? collectGraphDescendants(target, nodes) : new Set();
  if (!order.includes(target)) {
    expandExecutionSuffix(ids);
    return ids;
  }
  for (const id of order.slice(order.indexOf(target))) ids.add(id);
  for (const id of ['design_review', 'planning']) {
    if (nodes.find(n => n.id === id)?.dependsOn?.includes(target)) ids.add(id);
  }
  return ids;
}

// Replay a trusted suite when the operator retries a test stage. A partially
// authored suite already knows which scenario to resume. After a native CLI
// failure only that case may be healed. Never heal an observed app error here.
function retryScriptsFor(stage) {
  const { scripts, execution, draft } = stage;
  if (draft) return { ...scripts, browserDraft: draft };
  const suite = execution.browserSuite;
  if (suite?.applicationFailures?.some(item => item.stage !== 'debug')) {
    return { ...scripts, applicationFailures: suite.applicationFailures };
  }
  if (!scripts.browserTestCode || scripts.browserDraft ||
    !suite?.cases?.some(c => !c.passed && !c.skipped)) return scripts;
  return { ...scripts, browserDraft: {
    mode: 'repair', cases: suite.cases, titles: scripts.browserTitles,
    resumeCode: scripts.browserTestCode, failures: suite.failures,
  } };
}

function retainHttpStage(stage) {
  if (!stage?.execution?.http) throw conflict('请先完成接口测试。');
  const { http, sourceHash, sourceUnchanged, terminationConfirmed } = stage.execution;
  const scripts = retryScriptsFor(stage);
  return { nodeId: 'api_test', candidateCommit: stage.candidateCommit,
    scripts, execution: { http, sourceHash, sourceUnchanged, terminationConfirmed, processes: [] },
    ...(scripts.browserDraft ? { draft: scripts.browserDraft } : {}),
  };
}

function resolveApiRetryScripts(stage, hasFeedback, draft) {
  const retained = retryScriptsFor(stage);
  if (!hasFeedback && !retained?.browserDraft) {
    const browserDraft = interruptedGapDraft(stage, draft?.feedback);
    if (browserDraft) return { ...retained, browserDraft };
  }
  if (!hasFeedback || !retained) return retained;
  const copy = { ...retained };
  delete copy.httpTestCode;
  delete copy.httpTitles;
  delete copy.parts;
  return Object.keys(copy).length ? copy : null;
}

function rewindExecution(saved, target, hasFeedback = false) {
  if (!saved) throw conflict('缺少冻结的候选源码，无法直接重试此步骤。');
  verifyExecution(saved);
  // Non-legacy acceptance runs a whole engine suite. Re-run it on the same
  // candidate instead of repackaging a JSON contract as a browser/HTTP script.
  if (saved.appProfile && target !== 'release') {
    const data = { ...saved, stage: null };
    delete data.checksum;
    return { ...data, checksum: digest(JSON.stringify(data)) };
  }
  return retainPriorEvidence(saved, target, hasFeedback);
}

function retainPriorEvidence(saved, target, hasFeedback) {
  const { stage, ...rest } = saved;
  let previous = null;
  if (target !== 'api_test' || hasFeedback) delete rest.httpDraft;
  if (target === 'api_test' && stage) rest.retryScripts = resolveApiRetryScripts(stage, hasFeedback, rest.httpDraft);
  if (target === 'release') {
    if (stage?.nodeId !== 'review' || stage.routing !== 'accepted') throw conflict('请先通过独立审查。');
    return saved;
  }
  if (target === 'review') {
    if (!['review', 'e2e_test'].includes(stage?.nodeId)) throw conflict('请先完成接口与浏览器验收。');
    previous = { nodeId: 'e2e_test', candidateCommit: stage.candidateCommit, scripts: stage.scripts, execution: stage.execution };
  }
  if (target === 'e2e_test') previous = retainHttpStage(stage);
  delete rest.checksum;
  const data = { ...rest, stage: previous };
  return { ...data, checksum: digest(JSON.stringify(data)) };
}

function buildFrozenCodingDraft(cp, next) {
  validateCheckpoint(cp.greenfieldSnapshot.execution, true);
  const { candidate, stage, staticAudit } = cp.greenfieldSnapshot.execution;
  const ledger = cp.greenfieldSnapshot.blockerLedger;
  return {
    taskId: null, planRevision: next.taskPlan?.planRevision, fromFrozenCandidate: true,
    files: candidate.files, sourceHash: candidate.sourceHash,
    scripts: stage?.draft ? retryScriptsFor(stage) : (stage?.scripts?.httpTestCode ? stage.scripts : null),
    feedback: {
      ...retryFeedback(stage, cp.greenfieldSnapshot.attempts?.at(-1)),
      staticBlockers: staticBlockers(staticAudit),
      ...(ledger?.length ? { blockerHistory: ledger.slice(-6) } : {}),
    },
  };
}

function prepareDevRetry(cp, target, next) {
  if (target !== 'coding') {
    delete next.increments;
    delete next.codingDraft;
    delete next.browserMemory;
    return;
  }
  if (cp.greenfieldSnapshot?.execution) {
    next.codingDraft = buildFrozenCodingDraft(cp, next);
    delete next.increments;
  }
  if (next.codingDraft?.scripts) {
    const draft = next.codingDraft;
    draft.scripts = retainReviewGaps(draft.scripts, cp.greenfieldSnapshot.attempts, cp.priorArtifacts);
    if (draft.scripts.reviewGaps) draft.feedback = { ...draft.feedback, reviewGaps: draft.scripts.reviewGaps };
  }
}

// Failed reviews live in the attempt ledger. Only successful review can be
// a resumable boundary. Never promote a past report to release evidence.
function matchingReview(stage, last) {
  if (!stage || !last || last.review?.complete !== true || last.routing !== 'rework_code') return;
  const match = item => item.candidateCommit === stage.candidateCommit && item.sourceHash === stage.execution.sourceHash;
  if (!match(last) || !match(last.review) || last.http?.scriptHash !== stage.scripts.httpHash) return;
  if (!stage.execution.browserSuite?.skipped && last.browser?.scriptHash !== stage.scripts.browserHash) return;
  return last.review;
}

function retryFeedback(stage, last) {
  const review = stage?.review ?? matchingReview(stage, last);
  const acceptance = { ...stage, review };
  const { app, disputed } = partitionHttp(acceptance);
  return {
    blockingIssues: actionableDefects(acceptance, disputed).map(sanitizeReworkBlockingIssue),
    ...disputeNotice(disputed),
    http: app,
    browser: stage?.execution?.browserSuite?.failures ?? [],
    summary: review?.summary,
  };
}

function retireOutputs(files, traces, reset, keepPlan) {
  const names = new Set(files.map(f => f.name));
  return files.map(file => {
    if (file.versionOf || !reset.has(file.nodeId)) return file;
    if (keepPlan && file.nodeId === 'e2e_test' && file.name.startsWith('playwright-plan-')) return file;
    const dot = file.name.lastIndexOf('.');
    const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
    const ext = dot > 0 ? file.name.slice(dot) : '';
    let revision = 1;
    while (names.has(stem + '.v' + revision + ext)) revision++;
    const history = {
      name: stem + '.v' + revision + ext, versionOf: file.name, revision,
      title: (file.title || file.name) + ' · 历史版本 ' + revision,
    };
    names.add(history.name);
    const ref = traces[file.nodeId]?.artifacts?.find(entry => entry.name === file.name);
    if (ref) Object.assign(ref, history);
    return { ...file, ...history };
  });
}

// Keep immutable decisions and previous files for audit. Only the unaffected
// upstream approvals and computed projections remain current.
export function resetRewoundRun(run, cp, target) {
  const reset = downstreamOf(target, cp.workflowGraph);
  run.artifacts = cp.priorArtifacts;
  run.nodeTraces = cp.priorNodeTraces;
  run.currentNodeId = target;
  run.pendingHumanNodeId = null;
  if ('pendingGateChallenge' in run) run.pendingGateChallenge = null;
  if (Array.isArray(cp.gateApprovals)) {
    run.gateApprovals = [...cp.gateApprovals];
  } else if (Array.isArray(run.gateApprovals)) {
    run.gateApprovals = run.gateApprovals.filter(item => !reset.has(item?.nodeId));
  }
  const ad = run.automaticDelivery;
  Object.assign(run, { integrationReport: null, rtm: null, psp: null, deliverySummary: null });
  Object.assign(ad, { delivery: null, releaseVerification: null, progress: null,
    attempts: cp.greenfieldSnapshot.attempts ?? [], integrationReport: null, rtm: null, psp: null });
  if (reset.has('meeting')) {
    run.prdApproval = null;
    ad.meeting = null;
  }
  if (reset.has('spec')) {
    Object.assign(run, { spec: null, specRevision: null, specVersion: 0 });
    ad.spec = null;
    run.approvals = { ...run.approvals, spec: null };
  }
  if (reset.has('planning')) {
    Object.assign(run, { tasks: [], schedule: null, engineeringPlan: null, planRevision: null, planVersion: 0, review: null });
    run.approvals = { ...run.approvals, plan: null };
  }
  if (reset.has('design_review')) run.designReview = null;
  if (reset.has('coding')) Object.assign(run, { layerCommits: [], taskStatuses: {} });
}

function updateNotes(snapshot, reset, target, feedback) {
  if (target !== 'meeting' || feedback || snapshot.meetingResult) delete snapshot.meetingDraft;
  const notes = { ...snapshot.nodeNotes };
  for (const id of reset) delete notes[id];
  if (feedback) notes[target] = feedback.slice(0, 4000);
  snapshot.nodeNotes = notes;
}

function resetTraces(cp, reset) {
  const priorNodeTraces = structuredClone(cp.priorNodeTraces ?? {});
  for (const id of reset) {
    const trace = priorNodeTraces[id];
    if (!trace) continue;
    delete trace.evidence;
    Object.assign(trace, { status: 'pending', startedAt: null, finishedAt: null, durationMs: null, summary: '',
      inputContext: null, handoffToNext: null, testSuite: null, reviewSeats: null, meetingAudit: null });
  }
  return priorNodeTraces;
}

function retainsBrowserPlan(next) {
  return Boolean(next.execution?.stage?.draft || next.codingDraft?.scripts?.browserDraft);
}

function gateEntryNodeId(entry) {
  return entry && typeof entry === 'object' ? entry.nodeId : entry;
}

function rewindPendingExecution(next, reset, target, trimmedFeedback) {
  if (!reset.has('coding')) {
    const executionTarget = !reset.has('review') && reset.has('release') ? 'release' : target;
    next.execution = rewindExecution(next.execution, executionTarget, Boolean(trimmedFeedback));
    if (executionTarget !== 'release') {
      next.attempts = (next.attempts ?? []).filter(a => a.attemptId !== 'attempt-' + next.execution.attemptNumber);
    }
  }
}

export function rewindCheckpoint(cp, target, feedback = '') {
  const reset = downstreamOf(target, cp.workflowGraph);
  const next = structuredClone(cp.greenfieldSnapshot ?? {});
  const keys = {
    intake: ['intakeHash'], meeting: ['meetingResult'], spec: ['specResult'],
    planning: ['strategy', 'taskPlan', 'planSchedule', 'scheduleMarkdown', 'architectureMarkdown', 'tasksMarkdown', 'planReview'],
    design_review: ['designReview', 'riskRegister', 'designRevision', 'preliminaryReview', 'priorDesignReviewFindings'],
    coding: ['execution', 'latestTaskStatuses', 'taskActuals', 'allLayerCommits', 'attempts', 'bugTracker', 'stageState'],
  };
  for (const id of reset) for (const key of keys[id] ?? []) delete next[key];
  prepareDevRetry(cp, target, next);
  if (target === 'coding' && cp.greenfieldSnapshot?.stageState?.status === 'completed' && next.codingDraft)
    next.stageState = structuredClone(cp.greenfieldSnapshot.stageState);
  const trimmedFeedback = String(feedback ?? '').trim();
  updateNotes(next, reset, target, trimmedFeedback);
  rewindPendingExecution(next, reset, target, trimmedFeedback);
  const priorNodeTraces = resetTraces(cp, reset);
  const priorArtifacts = retireOutputs(cp.priorArtifacts ?? [], priorNodeTraces, reset, retainsBrowserPlan(next));
  return {
    ...cp,
    greenfieldSnapshot: next,
    priorNodeTraces,
    priorArtifacts,
    approvedGates: (cp.approvedGates ?? []).filter(entry => !reset.has(gateEntryNodeId(entry))),
    ...(Array.isArray(cp.gateApprovals) ? { gateApprovals: cp.gateApprovals.filter(item => !reset.has(item?.nodeId)) } : {}),
  };
}

function workflowBindingFields(cp) {
  return {
    workflowGraphHash: cp.workflowGraphHash ?? null,
    workflowVersionId: cp.workflowVersionId ?? null,
    workflowVersionTag: cp.workflowVersionTag ?? null,
  };
}

export function buildCheckpointResumeTask(projectId, runId, cp, { requirements, approvedGates, greenfieldSnapshot }) {
  const binding = workflowBindingFields(cp);
  const appProfile = greenfieldSnapshot?.appProfile ?? greenfieldSnapshot?.execution?.appProfile;
  return {
    projectId,
    runId,
    ...(appProfile ? { appProfile: normalizeAppProfile(appProfile) } : {}),
    requirements,
    workflowTemplate: cp.workflowTemplate,
    workflowGraph: cp.workflowGraph,
    ...binding,
    approvedGates,
    gateApprovals: Array.isArray(cp.gateApprovals) ? cp.gateApprovals : null,
    requirePrdApproval: Boolean(cp.requirePrdApproval),
    initialFiles: cp.initialFiles || [],
    iterationFeedback: cp.iterationFeedback || null,
    parentRunId: cp.parentRunId || null,
    previousDeliveryCommit: cp.previousDeliveryCommit || null,
    resumeFrom: {
      mode: 'resume_greenfield_gate',
      runId,
      ...binding,
      greenfieldSnapshot,
      priorReceipts: cp.priorReceipts || [],
      priorDurationMs: cp.priorDurationMs || 0,
      priorNodeTraces: cp.priorNodeTraces || null,
      priorArtifacts: cp.priorArtifacts || [],
    },
  };
}

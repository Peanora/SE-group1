import { sliceScripts } from '../acceptance/incremental.mjs';
import { freezeScenarios, runFrozenChecks } from '../acceptance/scenarios.mjs';
import { mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { acceptanceScriptsForExecution, ensureRoundScripts, hashAcceptanceScripts, recordSuiteArtifacts, registerScript } from '../acceptance.mjs';
import { launchEdgeBrowser } from '../acceptance/runner.mjs';
import { batchPlan, runAcceptanceBatches } from '../acceptance/batches.mjs';
import { extendCoverageBaseline } from '../acceptance/validation.mjs';
import { registerBlockedAcceptance, storedFragments, writeAcceptanceSnapshot } from '../acceptance/fragment-store.mjs';
import { diagnoseEnvironmentFault, diagnoseSuiteEnvironment, triageSuiteFailure } from '../acceptance/triage.mjs';
import { computeSourceHash } from '../coder.mjs';
import {
  buildDefectSignature, collectAttemptExecution, measureVerificationNode, recordFailureTriage, routeCodeRework,
  settleVerificationAttempt, skipDownstreamVerification, suiteProgress,
} from './acceptance.mjs';

export async function prepareAttemptWorkspace(ctx) {
  if (ctx.attemptVerifyWorkspace) return;
  const { candidateCommit, sourceHash } = ctx.lastCoding;
  const blocked = ctx.acceptanceBlockedState;
  if (blocked && (blocked.candidateCommit !== candidateCommit || blocked.sourceHash !== sourceHash)) {
    throw new Error('Acceptance checkpoint does not match the frozen candidate.');
  }
  if (blocked?.suites) ctx.attemptVerification.suites = structuredClone(blocked.suites);
  if (blocked?.baselineScripts) ctx.attemptVerification.scripts ??= blocked.baselineScripts;
  if (blocked?.triageHistory?.length) {
    const state = ctx.attemptVerification;
    state.triageHistory = [...blocked.triageHistory];
    state.sameCandidateTestRepairs = blocked.sameCandidateTestRepairs;
    state.scripts ??= blocked.baselineScripts;
  }
  ctx.onProgress({ phase: 'acceptance', attempt: ctx.attemptNumber, candidateCommit });
  const files = validateWebDeliverySources(ctx.lastCoding.files, { profile: ctx.projectProfile });
  if (computeSourceHash(files, { profile: ctx.projectProfile }) !== sourceHash) {
    throw new Error('Frozen candidate source hash does not match coding output.');
  }
  const canonicalRoot = await realpath(ctx.rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-verify-'));
  ctx.attemptVerifyWorkspace = workspace;
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files, profile: ctx.projectProfile });
  await verifyWebShell({ workspace });
  ctx.attemptVerification.files = files;
}

function findBrowserSmoke(ctx) {
  if (ctx.lastSelf?.smoke?.browserSmoke) return ctx.lastSelf.smoke.browserSmoke;
  const checks = ctx.lastCoding?.selfChecks ?? [];
  for (let i = checks.length - 1; i >= 0; i -= 1) {
    if (checks[i]?.smoke?.browserSmoke) return checks[i].smoke.browserSmoke;
  }
  return null;
}

function buildBrowserObservation(ctx) {
  const smoke = findBrowserSmoke(ctx);
  if (!smoke || smoke.skipped) return null;
  const visibleTestIds = Array.isArray(smoke.visibleTestIds) ? smoke.visibleTestIds.slice(0, 40) : [];
  const hiddenTestIds = Array.isArray(smoke.hiddenTestIds) ? smoke.hiddenTestIds.slice(0, 40) : [];
  const ariaSnapshot = typeof smoke.ariaSnapshot === 'string' ? smoke.ariaSnapshot.trim().slice(0, 3200) : '';
  const title = typeof smoke.title === 'string' ? smoke.title.trim() : '';
  if (!visibleTestIds.length && !hiddenTestIds.length && !ariaSnapshot && !title) return null;
  const interactiveControls = Number.isFinite(smoke.interactiveControls) ? smoke.interactiveControls : null;
  return { title, visibleTestIds, hiddenTestIds, interactiveControls, ariaSnapshot };
}

function browserEvidence(ctx) {
  const initial = buildBrowserObservation(ctx);
  const transitions = (ctx.lastCoding?.probeStates ?? []).filter(item => item.sourceHash === ctx.lastCoding.sourceHash);
  return transitions.length ? { ...initial, transitions } : initial;
}

export function verificationOptions(ctx, llm) {
  return {
    llm,
    requirements: ctx.effectiveRequirements,
    spec: ctx.assembledSpec?.spec ?? ctx.specResult.spec,
    designVersionSummary: ctx.designReview?.versionSummary ?? null,
    testPlan: ctx.designReview?.testPlan ?? null,
    testCases: ctx.testCases ?? ctx.designReview?.testPlan?.testCases ?? [],
    coverageBaseline: ctx.coverageBaseline,
    resumeBaselineScripts: ctx.acceptanceBlockedState?.baselineScripts,
    browserObservation: browserEvidence(ctx),
    allowSyntaxRepair: !ctx.stopOnFirstFailure,
    candidateCommit: ctx.lastCoding.candidateCommit,
    sourceHash: ctx.lastCoding.sourceHash,
    persistenceDir: ctx.acceptancePersistenceDir,
    attempt: ctx.attemptNumber,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
    runApiTest: ctx.runApiTest,
    runE2eTest: ctx.runE2eTest,
    onProgress: detail => ctx.onProgress({ attempt: ctx.attemptNumber, ...detail }),
  };
}

async function prepareScripts(ctx, opts, { onlySuite = null, feedback = null } = {}) {
  const state = ctx.attemptVerification;
  const switches = onlySuite ? {
    isolated: true,
    browserCoverageEnabled: opts.runE2eTest,
    runApiTest: onlySuite === 'http', runE2eTest: onlySuite === 'browserSuite',
  } : opts;
  const active = kind => kind === 'http' ? switches.runApiTest : switches.runE2eTest;
  const fragmentStore = Object.fromEntries(Object.entries(ctx.fragmentStore ?? {})
    .filter(([, unit]) => !feedback || !active(unit.kind)));
  const generated = await ensureRoundScripts({
    opts: { ...opts, ...switches, fragmentStore, resumeFragments: Object.values(fragmentStore).some(unit => active(unit.kind)) },
    validatedFiles: state.files,
    scripts: state.scripts,
    testFeedback: feedback,
    round: state.round,
    allReceipts: state.receipts,
  });
  state.scripts = onlySuite ? mergePreparedSuite(state.scripts, generated, onlySuite) : generated;
  ctx.fragmentStore = generated.fragmentStore ?? fragmentStore;
  ctx.persistedFragments = storedFragments(ctx.fragmentStore);
  if (ctx.acceptanceBlockedState && active(ctx.acceptanceBlockedState.kind)) ctx.acceptanceBlockedState = null;
  ctx.coverageBaseline = extendCoverageBaseline(ctx.coverageBaseline, state.scripts);
}

function mergePreparedSuite(previous, generated, onlySuite) {
  const http = onlySuite === 'http' ? generated : previous;
  const browser = onlySuite === 'browserSuite' ? generated : previous;
  const syntaxDrafts = {
    httpTestCode: http?.syntaxDrafts?.httpTestCode,
    browserTestCode: browser?.syntaxDrafts?.browserTestCode,
  };
  return {
    ...generated,
    syntaxDrafts: Object.values(syntaxDrafts).some(Boolean) ? syntaxDrafts : undefined,
    ...hashAcceptanceScripts(http?.httpTestCode ?? '', browser?.browserTestCode ?? ''),
    coverageSummary: [...new Set([http?.coverageSummary, browser?.coverageSummary].filter(Boolean))].join(' | '),
  };
}

async function prepareSuiteScripts(ctx, opts, id) {
  const state = ctx.attemptVerification;
  if (ctx.sliceTests) {
    const frozen = sliceScripts(ctx.sliceTests);
    if (state.scripts?.syntaxDrafts || Object.keys(frozen).some(key => state.scripts?.[key] !== frozen[key])) {
      throw new Error('Final acceptance scripts do not match the frozen slice tests.');
    }
    ctx.coverageBaseline = extendCoverageBaseline(ctx.coverageBaseline, frozen);
    return;
  }
  const progress = suiteProgress(state, id);
  const onlySuite = id === 'api_test' ? 'http' : 'browserSuite';
  const feedback = progress.feedback;
  await prepareScripts(ctx, opts, { onlySuite, feedback });
  progress.feedback = null;
}

async function runSuite(ctx, opts, { suiteKey, id, scriptName, title }, metrics) {
  const state = ctx.attemptVerification;
  const isHttp = suiteKey === 'http';
  const { httpTestCode, browserTestCode } = state.scripts;
  const code = isHttp ? httpTestCode : browserTestCode;
  if (code) registerScript(ctx.tracer, id, scriptName, title, code);
  opts.onProgress({ phase: 'execute_tests', nodeId: id, round: state.round });
  const execution = await runAcceptanceBatches({
    workspace: ctx.attemptVerifyWorkspace,
    profile: ctx.projectProfile,
    ...acceptanceScriptsForExecution(state.scripts),
    executable: ctx.executable,
    startRuntime: ctx.startRuntime,
    launchBrowser: browserOpts => {
      metrics.browserLaunched();
      return (ctx.launchBrowser ?? launchEdgeBrowser)(browserOpts);
    },
    runApiTest: isHttp,
    runBrowser: !isHttp,
    stopOnFirstFailure: ctx.stopOnFirstFailure,
    requireViewports: Boolean(ctx.sliceTests),
    signal: ctx.combinedSignal,
  }, ctx.sliceTests ? batchPlan(ctx.sliceTests) : null);
  const scriptHash = isHttp ? state.scripts.httpHash : state.scripts.browserHash;
  const receipt = { candidateCommit: opts.candidateCommit, scriptHash };
  const suiteKeyForReceipt = isHttp ? 'http' : 'browserSuite';
  execution.candidateCommit = opts.candidateCommit;
  Object.assign(execution[suiteKeyForReceipt], receipt);
  state[isHttp ? 'httpExecution' : 'browserExecution'] = execution;
  ctx.combinedSignal.throwIfAborted();
  return execution;
}

function resolveSuiteDecision(ctx, execution, suiteKey) {
  if (execution.scriptSyntaxError) {
    return { routing: 'verification_failed', error: 'Test script syntax still fails after the allowed verification rounds.' };
  }
  if (!execution.sourceUnchanged || !execution.terminationConfirmed || execution.sourceHash !== ctx.lastCoding.sourceHash) {
    return { routing: 'verification_failed', error: 'Independent verification could not confirm source integrity and process termination.' };
  }
  const suite = execution[suiteKey];
  if (ctx.sliceTests || ctx.stopOnFirstFailure) {
    if (!suite.ok) {
      const first = suite.failures[0];
      return { routing: 'verification_failed', error: first ? first.name + ': ' + first.message : 'Independent verification failed.' };
    }
    if (ctx.sliceTests) {
      const expected = ctx.sliceTests.at(-1).counts[suiteKey];
      if (suite.passed !== expected || suite.skipped) return { routing: 'verification_failed', error: 'Incomplete frozen test execution.' };
    }
  }
  return { routing: suite.ok ? 'accepted' : 'triage' };
}

function recordFailedRound(ctx, id, suite) {
  const state = ctx.attemptVerification;
  recordSuiteArtifacts({ tracer: ctx.tracer, nodeId: id, attempt: ctx.attemptNumber, round: state.round, suite });
  state.rounds.push({ round: state.round, execution: collectAttemptExecution(ctx), review: null });
  state.round += 1;
  suiteProgress(state, id).round += 1;
}

async function executeSuiteRound(ctx, opts, config, metrics) {
  const state = ctx.attemptVerification;
  const { suiteKey, id } = config;
  let execution = await runSuite(ctx, opts, config, metrics);
  if (ctx.stopOnFirstFailure || ctx.sliceTests) return execution;
  while (execution.scriptSyntaxError && suiteProgress(state, id).round < ctx.limits.maxTestRoundsPerCandidate) {
    recordFailedRound(ctx, id, execution[suiteKey]);
    const key = suiteKey === 'http' ? 'httpTestCode' : 'browserTestCode';
    const failures = execution[suiteKey].failures;
    await prepareScripts(ctx, {
      ...opts,
      failedDraft: state.scripts.syntaxDrafts?.[key] ?? state.scripts[key],
      staticValidationErrors: failures.map(failure => failure.message),
    }, {
      onlySuite: suiteKey,
      feedback: { scriptSyntaxError: true, [suiteKey === 'http' ? 'httpFailures' : 'browserFailures']: failures },
    });
    execution = await runSuite(ctx, opts, config, metrics);
  }
  return execution;
}

function canEscalateRepeatedFailure(ctx, signature) {
  const state = ctx.attemptVerification;
  return Boolean(
    signature
    && ctx.lastDefectSig === signature
    && ctx.runReview !== false
    && suiteProgress(state, 'review').round < ctx.limits.maxTestRoundsPerCandidate
    && !state.repeatedFailureTriaged,
  );
}

function escalateRepeatedFailureToReview(ctx, id, signature, triage) {
  const state = ctx.attemptVerification;
  state.repeatedFailureTriaged = { by: id, signature, triage };
  if (id === 'api_test') state.skipE2eForTriage = true;
  ctx.tracer?.log(
    id,
    'warn',
    'escalate_repeated_failure_to_review',
    `${id} 连续两轮出现相同失败签名，转交独立评审甄别代码缺陷与测试脚本偏差（verification_gap）。`,
  );
  return ctx;
}

function finishSuite(ctx, config, execution, metrics, decision) {
  const { id, suiteKey, record } = config;
  const { routing, error, triage } = decision;
  const suite = execution[suiteKey];
  const signature = routing === 'rework_code' ? buildDefectSignature(id, suite.failures) : null;
  const escalateToReview = canEscalateRepeatedFailure(ctx, signature);
  record(ctx, error ? { ...suite, ok: false } : suite, metrics.finish({
    passed: suite.passed, failed: suite.failed, causedRework: routing === 'rework_code' && !escalateToReview,
  }));
  if (routing === 'accepted') return ctx;
  if (escalateToReview) return escalateRepeatedFailureToReview(ctx, id, signature, triage);
  if (routing === 'review_worklist') {
    if (triage.classification === 'code_defect') ctx.attemptVerification.deferredCodeTriage ??= { id, triage };
    return ctx;
  }

  skipDownstreamVerification(ctx, id, routing);
  if (routing !== 'rework_code') {
    return settleVerificationAttempt(ctx, { routing, routedBy: id, error: error || 'Independent verification did not pass.' });
  }
  ctx.attemptShortCircuited = { by: id, routing, failures: suite.failures };
  return routeCodeRework(ctx, id, { triage });
}

function triageDecision(ctx, triage, repeated, id) {
  switch (triage.classification) {
    case 'code_defect':
      return triage.evidence?.status === 'verified'
        ? { routing: 'rework_code' }
        : { routing: 'verification_failed', error: 'Coding rework requires verified frozen candidate evidence.' };
    case 'legacy_review':
      return { routing: 'rework_code' };
    case 'test_defect':
      if (repeated) return { routing: 'stalled', error: 'The same test defect recurred on the frozen candidate.' };
      if (suiteProgress(ctx.attemptVerification, id).round < ctx.limits.maxTestRoundsPerCandidate) return { routing: 'repair_suite' };
      return { routing: 'verification_failed', error: 'Test defect remains after the available same-candidate rounds.' };
    case 'contract_conflict':
    case 'environment_fault':
      return { routing: triage.classification, error: triage.summary };
    default:
      return { routing: 'verification_failed', error: triage.summary };
  }
}

function testFailureSignature(id, failures) {
  return buildDefectSignature(id, failures.map(failure => ({
    ...failure, message: failure.message?.replace(/(https?:\/\/(?:127\.0\.0\.1|localhost)):\d+/giu, '$1:<port>'),
  })));
}

function canReviewWorklist(ctx, triage, decision, suite) {
  if (!ctx.runReview || ctx.targetedReviewClosure === false || ctx.lastDefectSig || ctx.attemptVerification.round !== 1) return false;
  const eligible = decision.routing === 'repair_suite'
    || (decision.routing === 'rework_code' && triage.classification === 'code_defect');
  return eligible && (ctx.targetedReviewClosure === true || new Set(suite.failures.map(failure => failure.name)).size > 1);
}

async function classifyFailure(ctx, opts, config, suite) {
  const { id } = config;
  const state = ctx.attemptVerification;
  const signature = testFailureSignature(id, suite.failures);
  const previous = state.triageHistory.find(item => item.classification === 'test_defect' && item.signature === signature);
  // Repeated failures from the legacy review envelope go to the existing review-seat escalation.
  const legacy = ctx.reworkFeedback?.triage;
  const reuseLegacy = legacy?.classification === 'legacy_review' && ctx.lastDefectSig === buildDefectSignature(id, suite.failures);
  const triage = previous ?? (reuseLegacy
    ? { ...legacy, method: 'legacy_repeat', candidateCommit: opts.candidateCommit, sourceHash: opts.sourceHash }
    : await triageSuiteFailure(ctx, opts, { id, suite, scripts: state.scripts }));
  let decision = triageDecision(ctx, triage, Boolean(previous), id);
  if (canReviewWorklist(ctx, triage, decision, suite)) decision = { routing: 'review_worklist' };
  if (decision.routing === 'repair_suite') state.sameCandidateTestRepairs += 1;
  const record = recordFailureTriage(ctx, id, triage, { signature, routing: decision.routing });
  return { ...decision, triage: record };
}

function recordEnvironmentFault(ctx, id, environment) {
  const { candidateCommit, sourceHash } = ctx.lastCoding;
  return recordFailureTriage(ctx, id, { ...environment, method: 'deterministic', candidateCommit, sourceHash }, {
    routing: 'environment_fault',
  });
}

async function verifyAndTriage(ctx, opts, config, metrics) {
  const { id, suiteKey } = config;
  await prepareAttemptWorkspace(ctx);
  if (id === 'api_test') {
    const plan = freezeScenarios(opts.testCases, opts.spec?.apiContract);
    if (plan.length) {
      const result = await runFrozenChecks(ctx, plan, ctx.attemptVerification.files, 'final');
      ctx.attemptVerification.frozenChecks = result;
    }
  }
  await prepareSuiteScripts(ctx, opts, id);
  for (;;) {
    const execution = await executeSuiteRound(ctx, opts, config, metrics);
    let decision = resolveSuiteDecision(ctx, execution, suiteKey);
    if (decision.routing === 'triage') decision = await classifyFailure(ctx, opts, config, execution[suiteKey]);
    else if (decision.error && !execution.scriptSyntaxError) {
      const environment = diagnoseSuiteEnvironment(execution[suiteKey]);
      if (environment) {
        const triage = recordEnvironmentFault(ctx, id, environment);
        decision = { ...decision, routing: triage.routing, triage };
      }
    }
    if (decision.routing !== 'repair_suite') return { execution, decision };
    const suite = execution[suiteKey];
    recordFailedRound(ctx, id, suite);
    await prepareScripts(ctx, opts, {
      onlySuite: suiteKey,
      feedback: { triage: decision.triage, [suiteKey === 'http' ? 'httpFailures' : 'browserFailures']: suite.failures },
    });
  }
}

function stopFrozenCheck(ctx, cause, nodeMetrics) {
  const result = cause.result;
  const state = ctx.attemptVerification;
  state.frozenChecks = result;
  const failure = result.failure ?? { name: 'integrity', message: cause.message };
  const suite = {
    ok: false, passed: result.results.filter(row => row.passed).length, failed: Math.max(1, result.results.filter(row => !row.passed).length),
    cases: result.results, failures: [failure], candidateCommit: result.candidateCommit, scriptHash: result.scriptHash,
  };
  const { sourceUnchanged, terminationConfirmed, processes } = result;
  state.httpExecution = { http: suite, ok: false, allPassed: false, sourceUnchanged, terminationConfirmed, processes };
  state.nodeMetrics.api_test = { ...nodeMetrics, passed: suite.passed, failed: suite.failed };
  const fault = diagnoseSuiteEnvironment(suite);
  const routing = fault ? 'environment_fault' : 'verification_failed';
  recordFailureTriage(ctx, 'api_test', {
    ...(fault ?? { classification: 'unverified_triage', summary: '冻结场景未通过，需核对前置条件与实际结果。' }),
    failure, method: 'deterministic', sourceHash: result.sourceHash, candidateCommit: result.candidateCommit, scriptHash: result.scriptHash,
  }, { routing });
  ctx.tracer.finishNode('api_test', { status: 'failed', summary: cause.message, testSuite: { ...suite, kind: 'frozen_api' },
    nodeMetrics: state.nodeMetrics.api_test });
  skipDownstreamVerification(ctx, 'api_test', routing);
  return settleVerificationAttempt(ctx, { routing, routedBy: 'api_test', error: cause.message });
}

async function failVerificationSuite(ctx, { id, suiteKey }, cause, nodeMetrics) {
  ctx.combinedSignal.throwIfAborted();
  const error = cause?.message ?? 'Independent verification failed.';
  if (cause?.code === 'acceptance_generation_blocked') {
    const { triageHistory, sameCandidateTestRepairs } = ctx.attemptVerification;
    ctx.acceptanceBlockedState = {
      ...cause.blockedState, suites: structuredClone(ctx.attemptVerification.suites),
      baselineScripts: ctx.attemptVerification.scripts ?? cause.blockedState.baselineScripts,
      candidateCommit: ctx.lastCoding.candidateCommit, sourceHash: ctx.lastCoding.sourceHash,
      attempt: ctx.attemptNumber,
      ...(triageHistory.length && { triageHistory, sameCandidateTestRepairs }),
    };
    ctx.fragmentStore = cause.blockedState.fragmentStore;
    ctx.persistedFragments = cause.blockedState.persistedFragments;
    const checkpoint = registerBlockedAcceptance(ctx.tracer, ctx.acceptanceBlockedState);
    await writeAcceptanceSnapshot(ctx.acceptancePersistenceDir, 'acceptance-blocked-state.json', checkpoint);
    skipDownstreamVerification(ctx, id, 'verification_blocked');
    ctx.tracer.finishNode(id, { attempt: ctx.attemptNumber, status: 'blocked', summary: error, nodeMetrics });
    const { suite } = ctx.acceptanceBlockedState;
    if (suite !== id) ctx.tracer.finishNode(suite, { attempt: ctx.attemptNumber, status: 'blocked', summary: error });
    return settleVerificationAttempt(ctx, { routing: 'verification_blocked', routedBy: suite, error });
  }
  if (cause.result?.stage === 'final') return stopFrozenCheck(ctx, cause, nodeMetrics);
  const executionKey = suiteKey === 'http' ? 'httpExecution' : 'browserExecution';
  ctx.attemptVerification[executionKey] = {
    ok: false, allPassed: false, sourceUnchanged: null, terminationConfirmed: false, processes: [],
    [suiteKey]: { ok: false, passed: 0, failed: 1, cases: [], failures: [{ name: 'verification setup', message: error }] },
  };
  const environment = diagnoseEnvironmentFault([cause?.code, error].join(' '));
  const routing = environment?.classification ?? 'verification_failed';
  if (environment) recordEnvironmentFault(ctx, id, environment);
  ctx.tracer.finishNode(id, { attempt: ctx.attemptNumber, status: 'failed', summary: error, nodeMetrics });
  skipDownstreamVerification(ctx, id, routing);
  return settleVerificationAttempt(ctx, { routing, routedBy: id, error });
}

export async function runVerificationSuite(ctx, config) {
  const metrics = measureVerificationNode(ctx, config.id);
  const { candidateCommit, sourceHash } = ctx.lastCoding;
  ctx.receiptBinding = { candidateCommit, sourceHash, phase: config.id };
  let result;
  try {
    result = await verifyAndTriage(ctx, verificationOptions(ctx, metrics.llm), config, metrics);
  } catch (cause) {
    return failVerificationSuite(ctx, config, cause, metrics.finish({ failed: 1 }));
  } finally {
    ctx.receiptBinding = null;
  }
  return finishSuite(ctx, config, result.execution, metrics, result.decision);
}

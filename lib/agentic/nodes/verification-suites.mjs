import { mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { acceptanceScriptsForExecution, ensureRoundScripts, hashAcceptanceScripts, recordSuiteArtifacts, registerScript } from '../acceptance.mjs';
import { launchEdgeBrowser, runAcceptanceSuiteOnWorkspace } from '../acceptance/runner.mjs';
import { extendCoverageBaseline } from '../acceptance/validation.mjs';
import { needsChunkedGeneration } from '../acceptance/generation-context.mjs';
import { registerBlockedAcceptance, storedFragments } from '../acceptance/fragment-store.mjs';
import { computeSourceHash } from '../coder.mjs';
import {
  buildDefectSignature, collectAttemptExecution, measureVerificationNode, routeCodeRework, settleVerificationAttempt, skipDownstreamVerification,
} from './acceptance.mjs';

export async function prepareAttemptWorkspace(ctx) {
  if (ctx.attemptVerifyWorkspace) return;
  const { candidateCommit, sourceHash } = ctx.lastCoding;
  const blocked = ctx.acceptanceBlockedState;
  if (blocked && (blocked.candidateCommit !== candidateCommit || blocked.sourceHash !== sourceHash)) {
    throw new Error('Acceptance checkpoint does not match the frozen candidate.');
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

export function verificationOptions(ctx, llm) {
  return {
    llm,
    requirements: ctx.effectiveRequirements,
    spec: ctx.specResult.spec,
    testPlan: ctx.designReview?.testPlan ?? null,
    testCases: ctx.testCases ?? ctx.designReview?.testPlan?.testCases ?? [],
    coverageBaseline: ctx.coverageBaseline,
    resumeBaselineScripts: ctx.acceptanceBlockedState?.baselineScripts,
    allowSyntaxRepair: true,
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
  state.testFeedback = null;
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
  const chunked = needsChunkedGeneration({ ...opts, candidateFiles: state.files });
  if (id === 'api_test' && (chunked || ctx.acceptanceBlockedState) && !state.testFeedback) {
    await prepareScripts(ctx, opts, { onlySuite: 'http' });
  } else if (id === 'e2e_test' && !state.scripts?.browserTestCode && !state.scripts?.syntaxDrafts?.browserTestCode) {
    await prepareScripts(ctx, opts, { onlySuite: 'browserSuite', feedback: state.testFeedback });
  } else if (state.testFeedback || id === 'api_test' || !ctx.runApiTest) {
    await prepareScripts(ctx, opts, { feedback: state.testFeedback });
  }
}

async function runSuite(ctx, opts, { suiteKey, id, scriptName, title }, metrics) {
  const state = ctx.attemptVerification;
  const isHttp = suiteKey === 'http';
  const { httpTestCode, browserTestCode } = state.scripts;
  const code = isHttp ? httpTestCode : browserTestCode;
  if (code) registerScript(ctx.tracer, id, scriptName, title, code);
  opts.onProgress({ phase: 'execute_tests', nodeId: id, round: state.round });
  const execution = await runAcceptanceSuiteOnWorkspace({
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
    signal: ctx.combinedSignal,
  });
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
  return { routing: execution[suiteKey].ok ? 'accepted' : 'rework_code' };
}

async function executeWithSyntaxRepair(ctx, opts, config, metrics) {
  const state = ctx.attemptVerification;
  const { suiteKey, id } = config;
  await prepareAttemptWorkspace(ctx);
  await prepareSuiteScripts(ctx, opts, id);
  let execution = await runSuite(ctx, opts, config, metrics);
  while (execution.scriptSyntaxError && state.round < ctx.limits.maxTestRoundsPerCandidate) {
    recordSuiteArtifacts({ tracer: ctx.tracer, nodeId: id, attempt: ctx.attemptNumber, round: state.round, suite: execution[suiteKey] });
    state.rounds.push({ round: state.round, execution: collectAttemptExecution(ctx), review: null });
    state.round += 1;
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
    && state.round < ctx.limits.maxTestRoundsPerCandidate
    && !state.repeatedFailureTriaged,
  );
}

function escalateRepeatedFailureToReview(ctx, id, signature) {
  const state = ctx.attemptVerification;
  state.repeatedFailureTriaged = { by: id, signature };
  if (id === 'api_test') state.skipE2eForTriage = true;
  ctx.tracer?.log(
    id,
    'warn',
    'escalate_repeated_failure_to_review',
    `${id} 连续两轮出现相同失败签名，转交独立评审甄别代码缺陷与测试脚本偏差（verification_gap）。`,
  );
  return ctx;
}

function finishSuite(ctx, config, execution, metrics) {
  const { id, suiteKey, record } = config;
  const { routing, error } = resolveSuiteDecision(ctx, execution, suiteKey);
  const suite = execution[suiteKey];
  const signature = routing === 'rework_code' ? buildDefectSignature(id, suite.failures) : null;
  const escalateToReview = canEscalateRepeatedFailure(ctx, signature);
  record(ctx, error ? { ...suite, ok: false } : suite, metrics.finish({
    passed: suite.passed, failed: suite.failed, causedRework: routing === 'rework_code' && !escalateToReview,
  }));
  if (routing === 'accepted') return ctx;
  if (escalateToReview) return escalateRepeatedFailureToReview(ctx, id, signature);

  skipDownstreamVerification(ctx, id, routing);
  if (error) return settleVerificationAttempt(ctx, { routing, routedBy: id, error });
  ctx.attemptShortCircuited = { by: id, routing, failures: suite.failures };
  return routeCodeRework(ctx, id);
}

function failVerificationSuite(ctx, { id, suiteKey }, cause, nodeMetrics) {
  ctx.combinedSignal.throwIfAborted();
  const error = cause?.message ?? 'Independent verification failed.';
  if (cause?.code === 'acceptance_generation_blocked') {
    ctx.acceptanceBlockedState = {
      ...cause.blockedState, candidateCommit: ctx.lastCoding.candidateCommit, sourceHash: ctx.lastCoding.sourceHash,
      attempt: ctx.attemptNumber,
    };
    ctx.fragmentStore = cause.blockedState.fragmentStore;
    ctx.persistedFragments = cause.blockedState.persistedFragments;
    registerBlockedAcceptance(ctx.tracer, ctx.acceptanceBlockedState);
    skipDownstreamVerification(ctx, id, 'verification_blocked');
    ctx.tracer.finishNode(id, { attempt: ctx.attemptNumber, status: 'blocked', summary: error, nodeMetrics });
    const { suite } = ctx.acceptanceBlockedState;
    if (suite !== id) ctx.tracer.finishNode(suite, { attempt: ctx.attemptNumber, status: 'blocked', summary: error });
    return settleVerificationAttempt(ctx, { routing: 'verification_blocked', routedBy: suite, error });
  }
  const executionKey = suiteKey === 'http' ? 'httpExecution' : 'browserExecution';
  ctx.attemptVerification[executionKey] = {
    ok: false, allPassed: false, sourceUnchanged: null, terminationConfirmed: false, processes: [],
    [suiteKey]: { ok: false, passed: 0, failed: 1, cases: [], failures: [{ name: 'verification setup', message: error }] },
  };
  ctx.tracer.finishNode(id, { attempt: ctx.attemptNumber, status: 'failed', summary: error, nodeMetrics });
  skipDownstreamVerification(ctx, id, 'verification_failed');
  return settleVerificationAttempt(ctx, { routing: 'verification_failed', routedBy: id, error });
}

export async function runVerificationSuite(ctx, config) {
  const metrics = measureVerificationNode(ctx, config.id);
  let execution;
  try {
    execution = await executeWithSyntaxRepair(ctx, verificationOptions(ctx, metrics.llm), config, metrics);
  } catch (cause) {
    return failVerificationSuite(ctx, config, cause, metrics.finish({ failed: 1 }));
  }
  return finishSuite(ctx, config, execution, metrics);
}

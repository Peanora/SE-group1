import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  buildEvidenceIndexMarkdown, executeIndependentReview, generateAcceptanceScripts, hashAcceptanceScripts,
  recordBrowserComplete, recordHttpComplete, recordReviewComplete, registerScript,
} from '../acceptance.mjs';
import { installWebShell, getWebShellFiles, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { applyProjectFiles, readProjectFiles } from '../../runtime/project-files.mjs';
import { createWindowsSandbox } from '../../runtime/windows-sandbox.mjs';
import { freezeScenarios, runFrozenChecks } from '../acceptance/scenarios.mjs';
import { inspectAcceptanceFragments } from '../acceptance/fragments.mjs';
import { runAcceptanceSuiteOnWorkspace } from '../acceptance/runner.mjs';
import { assertNoScriptRelaxation, extendCoverageBaseline } from '../acceptance/validation.mjs';
import { computeSourceHash } from '../coder.mjs';
import { runCandidateNodeTests, runSyntaxCheck } from '../coder/self-check.mjs';
import { runCandidateGit, TEST_FILE_PATTERN } from '../coder/workspace.mjs';
import { digestText } from '../context.mjs';
import { settleVerificationAttempt } from '../nodes/acceptance.mjs';
import { hydrateResumedCoding, runReviewItemCoder, verifyIterationRegressionBaseline } from '../nodes/coding.mjs';
import { captureStageSnapshot, collectDeliveryResult, emitStageSnapshot } from '../nodes/context.mjs';
import { resolveReviewItemScope } from '../nodes/rework-targets.mjs';
import { verificationOptions } from '../nodes/verification-suites.mjs';
import { runStaticAudit } from '../static-audit.mjs';
import { reviewIssueKey } from './decision.mjs';
import { verifyIssueEvidence } from './evidence.mjs';
import { markBugItemPromoted, markVerificationGapRepaired } from './lifecycle.mjs';

const SUITES = {
  http: { kind: 'http', code: 'httpTestCode', hash: 'httpHash', node: 'api_test' },
  browserSuite: { kind: 'browser', code: 'browserTestCode', hash: 'browserHash', node: 'e2e_test' },
};
const digest = value => digestText(JSON.stringify(value ?? null));
const specHash = ctx => digest({ spec: ctx.specResult.spec, requirements: ctx.effectiveRequirements, testCases: ctx.testCases,
  suites: enabledSuites(ctx), profile: ctx.projectProfile });
const hashes = scripts => ({ httpHash: scripts.httpHash, browserHash: scripts.browserHash });
const planRevision = ctx => ctx.taskPlan?.planRevision ?? digest(ctx.taskPlan?.tasks ?? []);
const enabledSuites = ctx => [ctx.runApiTest && 'http', ctx.runE2eTest && 'browserSuite'].filter(Boolean);
const failures = receipt => Object.fromEntries(receipt.suites.map(suite => [suite, receipt.execution[suite].failures]));

class ReworkBlock extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}

function requireProof(condition, reason, detail) {
  if (!condition) throw new ReworkBlock(reason, detail);
}

export function startReviewItemPlan(ctx, review, execution, worklist) {
  const { candidateCommit, sourceHash, shellHash, files } = ctx.lastCoding;
  const { scripts, round } = ctx.attemptVerification;
  ctx.reworkPlan = {
    version: 1, planId: randomUUID(), originReviewId: review.reviewId, specHash: specHash(ctx),
    planRevision: planRevision(ctx), phase: 'repair_gaps', originCommit: candidateCommit,
    activeCommit: candidateCommit, activeSourceHash: sourceHash, shellHash, bundleRef: null,
    scriptHashes: hashes(scripts), coverageBaselineHash: digest(ctx.coverageBaseline),
    cursor: 0, ...worklist, finalRegressionRef: null,
    originFiles: files, originScripts: scripts, scripts, attempt: ctx.attemptNumber, originRound: round,
    originExecution: execution, originSourceHash: sourceHash, originBugTracker: ctx.bugTracker,
    originReviewReceipt: { candidateCommit, sourceHash, reviewId: review.reviewId, receipts: review.receipts },
  };
}

function bundlePath(ctx, commit) {
  const { planId } = ctx.reworkPlan;
  requireProof(/^[a-f0-9-]{36}$/u.test(planId) && /^[a-f0-9]{40}$/u.test(commit),
    'checkpoint_mismatch', 'The checkpoint contains an invalid plan or commit identifier.');
  return path.resolve(ctx.codingPersistenceDir, 'review-item-history', planId, `${commit}.bundle`);
}

async function git(ctx, coding, args) {
  return (await runCandidateGit(coding.workspace, args, { signal: ctx.combinedSignal })).stdout.trim();
}

async function saveBundle(ctx, coding) {
  const bundle = bundlePath(ctx, coding.candidateCommit);
  await mkdir(path.dirname(bundle), { recursive: true });
  await git(ctx, coding, ['bundle', 'create', bundle, 'HEAD']);
  return { commit: coding.candidateCommit, hash: createHash('sha256').update(await readFile(bundle)).digest('hex') };
}

async function restoreBundle(ctx) {
  const { bundleRef, activeCommit, originCommit } = ctx.reworkPlan;
  const coding = ctx.lastCoding;
  const bundle = bundlePath(ctx, activeCommit);
  const bytes = await readFile(bundle).catch(() => null);
  requireProof(bytes && bundleRef.commit === activeCommit && bundleRef.hash === createHash('sha256').update(bytes).digest('hex'),
    'checkpoint_mismatch', 'The promoted candidate Git bundle is missing or has changed.');
  try {
    await git(ctx, coding, ['init', '--quiet', '--template=', '--object-format=sha1']);
    await git(ctx, coding, ['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--', bundle, 'HEAD']);
    await git(ctx, coding, ['checkout', '--quiet', '--force', '--detach', activeCommit]);
    await git(ctx, coding, ['merge-base', '--is-ancestor', originCommit, activeCommit]);
    const files = await readProjectFiles(coding.workspace, { profile: ctx.projectProfile });
    await verifyWebShell({ workspace: coding.workspace });
    requireProof(computeSourceHash(files, { profile: ctx.projectProfile }) === coding.sourceHash,
      'checkpoint_mismatch', 'Restored Git files differ from the promoted source hash.');
  } catch (error) {
    ctx.combinedSignal.throwIfAborted();
    throw new ReworkBlock('checkpoint_mismatch', error.message);
  }
}

async function checkCheckpoint(ctx) {
  const plan = ctx.reworkPlan;
  const coding = ctx.lastCoding;
  const identity = [
    [plan.version, 1], [plan.specHash, specHash(ctx)], [plan.planRevision, planRevision(ctx)],
    [plan.coverageBaselineHash, digest(ctx.coverageBaseline)], [plan.activeCommit, coding?.candidateCommit],
    [plan.activeSourceHash, coding?.sourceHash], [plan.shellHash, coding?.shellHash], [plan.shellHash, digest(await getWebShellFiles())],
  ];
  requireProof(coding && identity.every(([saved, actual]) => saved === actual)
    && computeSourceHash(coding.files, { profile: ctx.projectProfile }) === coding.sourceHash
    && computeSourceHash(plan.originFiles, { profile: ctx.projectProfile }) === plan.originSourceHash
    && scriptsMatch(plan.scripts, plan.scriptHashes) && scriptsMatch(plan.originScripts, hashes(plan.originScripts)),
  'checkpoint_mismatch', 'The frozen spec, plan, source, shell, coverage or script hashes differ from the rework checkpoint.');
  requireProof(Number.isSafeInteger(plan.cursor) && plan.cursor >= 0 && plan.cursor <= plan.codeItems.length
    && plan.codeItems.every((item, index) => (item.status === 'promoted') === (index < plan.cursor)),
  'checkpoint_mismatch', 'The item cursor disagrees with the promoted worklist.');
}

function scriptsMatch(scripts, expectedHashes) {
  if (!scripts || scripts.syntaxDrafts) return false;
  if (typeof scripts.httpTestCode !== 'string' || typeof scripts.browserTestCode !== 'string') return false;
  const actual = hashes(hashAcceptanceScripts(scripts.httpTestCode, scripts.browserTestCode));
  return Object.keys(actual).every(key => scripts[key] === actual[key] && expectedHashes[key] === actual[key]);
}

async function checkpoint(ctx, phase) {
  ctx.reworkPlan.phase = phase;
  await emitStageSnapshot(ctx, 'review');
}

async function runFrozenSuites(ctx, coding, scripts, suites, phase, { final = false } = {}) {
  const workspace = await mkdtemp(path.join(path.resolve(ctx.rootDir), 'agentic-item-verify-'));
  const binding = {
    candidateCommit: coding.candidateCommit, sourceHash: coding.sourceHash,
    scriptHashes: hashes(scripts), phase, suites,
  };
  ctx.onProgress({ phase, ...binding });
  try {
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: coding.files, profile: ctx.projectProfile });
    const syntax = final ? await runSyntaxCheck(workspace, coding.files, ctx.combinedSignal) : null;
    const staticAudit = final ? runStaticAudit(coding.files) : null;
    const execution = await runAcceptanceSuiteOnWorkspace({
      workspace, profile: ctx.projectProfile, ...scripts,
      executable: ctx.executable, startRuntime: ctx.startRuntime, launchBrowser: ctx.launchBrowser,
      runApiTest: suites.includes('http'), runBrowser: suites.includes('browserSuite'), signal: ctx.combinedSignal,
    });
    execution.candidateCommit = coding.candidateCommit;
    for (const suite of suites) Object.assign(execution[suite], {
      candidateCommit: coding.candidateCommit, scriptHash: scripts[SUITES[suite].hash],
    });
    const units = final ? await finalUnitChecks(ctx, workspace, coding) : null;
    const iteration = final ? await verifyIterationRegressionBaseline(ctx, { ...coding, workspace }) : null;
    const actual = await readProjectFiles(workspace, { profile: ctx.projectProfile });
    execution.sourceUnchanged &&= computeSourceHash(actual, { profile: ctx.projectProfile }) === coding.sourceHash;
    return { ...binding, execution, syntax, staticAudit, units, iteration };
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function finalUnitChecks(ctx, workspace, coding) {
  if (!coding.files.some(file => TEST_FILE_PATTERN.test(file.path))) {
    return { skipped: true, reason: 'no_unit_tests' };
  }
  const sandbox = ctx.useSandbox ? createWindowsSandbox({ executable: ctx.executable }) : null;
  return runCandidateNodeTests({ workspace, files: coding.files, sandbox, signal: ctx.combinedSignal });
}

function verifiedRun(receipt) {
  const result = receipt.execution;
  return result.sourceHash === receipt.sourceHash && result.sourceUnchanged === true && result.terminationConfirmed === true
    && !result.scriptSyntaxError && receipt.suites.every(suite => !result[suite].skipped && result[suite].terminationConfirmed === true);
}

function runtimeCase(execution, { suite, name }) {
  const matches = execution[suite]?.cases?.filter(test => test.name === name) ?? [];
  const test = matches.length === 1 && matches[0];
  return test && !test.skipped && !test.todo ? test : null;
}

function frozenRefs(ctx, item) {
  const refs = item.regressionTests ?? [];
  requireProof(refs.length && refs.every(ref => enabledSuites(ctx).includes(ref?.suite) && typeof ref.name === 'string'
    && inspectAcceptanceFragments(ctx.reworkPlan.scripts[SUITES[ref.suite].code], SUITES[ref.suite].kind)
      .check.testNames.filter(name => name === ref.name).length === 1)
    && new Set(refs.map(ref => JSON.stringify([ref.suite, ref.name]))).size === refs.length,
  'unbound_regression', `${item.issueKey} needs unique frozen regression test names in enabled suites.`);
  return refs.map(({ suite, name }) => ({ suite, name }));
}

function codeRefs(ctx) {
  return ctx.reworkPlan.codeItems.flatMap(item => item.regressionTests ?? []);
}

function gapBinding(ctx, gap) {
  const suite = Object.keys(SUITES).find(key => `${SUITES[key].kind}.test.mjs` === gap.evidence?.path);
  requireProof(suite && enabledSuites(ctx).includes(suite) && !gap.unexplained,
    'unbound_regression', `${gap.issueKey} has no verified suite repair target.`);
  const descriptor = SUITES[suite];
  const code = ctx.reworkPlan.scripts[descriptor.code];
  requireProof(onOrigin(ctx, gap.evidence)
    && verifyIssueEvidence(gap.evidence, [{ path: gap.evidence.path, content: code }]).status === 'verified',
    'stale_evidence', `${gap.issueKey} no longer quotes the frozen script.`);
  const inspection = inspectAcceptanceFragments(code, descriptor.kind);
  const missingIds = gap.missingTestCaseIds ?? [];
  const layer = suite === 'http' ? 'api' : 'e2e';
  requireProof(missingIds.every(id => !inspection.check.tcIds.includes(id)
    && ctx.testCases.some(item => item.id === id && item.layer === layer)),
  'stale_evidence', `${gap.issueKey} does not identify missing frozen cases in the affected suite.`);
  const owned = inspection.fragments.filter(item =>
    item.startLine <= gap.evidence.startLine && gap.evidence.endLine <= item.endLine);
  const refs = gap.regressionTests?.length ? frozenRefs(ctx, gap)
    : !missingIds.length && owned.length === 1 ? [{ suite, name: owned[0].name }] : [];
  requireProof((refs.length || missingIds.length) && refs.every(ref => ref.suite === suite),
    'unbound_regression', `${gap.issueKey} does not identify an affected frozen test fragment.`);
  requireProof(!refs.some(ref => codeRefs(ctx).some(codeRef => codeRef?.suite === suite && codeRef.name === ref.name)),
    'scope_conflict', `${gap.issueKey} overlaps a frozen code regression.`);
  return { gap, suite, refs, missingIds };
}

function onOrigin(ctx, evidence) {
  return evidence?.candidateCommit === ctx.reworkPlan.originCommit && evidence?.sourceHash === ctx.reworkPlan.originSourceHash;
}

async function repairGaps(ctx) {
  const plan = ctx.reworkPlan;
  const pending = plan.verificationGaps.filter(gap => gap.status === 'open').map(gap => gapBinding(ctx, gap));
  for (const suite of new Set(pending.map(item => item.suite))) {
    const { kind, code, hash, node } = SUITES[suite];
    const bindings = pending.filter(item => item.suite === suite);
    const refs = [...new Map(bindings.flatMap(item => item.refs).map(ref => [ref.name, ref])).values()];
    const previous = plan.scripts;
    const before = await runFrozenSuites(ctx, ctx.lastCoding, previous, [suite], 'gap_baseline');
    requireProof(verifiedRun(before), 'regression_failed', 'The same-candidate gap baseline could not be verified.');
    const reports = refs.map(ref => before.execution[suite].failures.find(failure => failure.name === ref.name) ?? { name: ref.name });
    const opts = verificationOptions(ctx, ctx.guardedLlm('verification'));
    ctx.receiptBinding = { candidateCommit: plan.activeCommit, sourceHash: plan.activeSourceHash, phase: 'repair_gaps' };
    const generated = await generateAcceptanceScripts({
      ...opts, candidateFiles: ctx.lastCoding.files, previousScripts: previous,
      testSwitches: { runApiTest: suite === 'http', runE2eTest: suite === 'browserSuite' },
      feedback: {
        localizedOnly: true, triage: { classification: 'test_defect', scriptHash: previous[hash], failure: reports[0] },
        issues: bindings.map(item => item.gap), [suite === 'http' ? 'httpFailures' : 'browserFailures']: reports,
      },
    });
    assertNoScriptRelaxation(previous[code], generated[code], kind, ctx.coverageBaseline);
    const updated = hashAcceptanceScripts(suite === 'http' ? generated[code] : previous.httpTestCode,
      suite === 'browserSuite' ? generated[code] : previous.browserTestCode);
    requireProof(previous[hash] !== updated[hash], 'gap_repair_failed', 'Gap repair retained the same suite hash.');
    const after = await runFrozenSuites(ctx, ctx.lastCoding, updated, [suite], 'gap_verification');
    const generatedNames = inspectAcceptanceFragments(updated[code], kind).check.testNames;
    const inserted = [...new Set(bindings.flatMap(item => item.missingIds))].map(id =>
      generatedNames.filter(name => name.includes(`[${id}]`)));
    const proof = { oldHash: previous[hash], newHash: updated[hash], before, after, receipts: generated.receipts };
    for (const { gap } of bindings) gap.lastAttempt = proof;
    requireProof(verifiedRun(after) && refs.every(ref => runtimeCase(after.execution, ref)?.passed === true)
      && inserted.every(names => names.length === 1 && runtimeCase(after.execution, { suite, name: names[0] })?.passed === true)
      && retainsCases(before.execution, after) && noNewFailures(before, after),
    'gap_repair_failed', 'The repaired fragment did not pass on the same candidate or introduced a new failure.');
    for (const { gap, refs: existingRefs, missingIds } of bindings) {
      const additions = [...new Set(missingIds.flatMap(id => generatedNames.filter(name => name.includes(`[${id}]`))))];
      Object.assign(gap, {
        status: 'verified', proof, lastAttempt: null,
        regressionTests: [...existingRefs, ...additions.map(name => ({ suite, name }))],
      });
      ctx.bugTracker = markVerificationGapRepaired(ctx.bugTracker, gap, ctx.attemptNumber);
    }
    plan.scripts = updated;
    plan.scriptHashes = hashes(updated);
    ctx.coverageBaseline = extendCoverageBaseline(ctx.coverageBaseline, updated);
    plan.coverageBaselineHash = digest(ctx.coverageBaseline);
    const scriptName = suite === 'http' ? 'http' : 'e2e';
    registerScript(ctx.tracer, node, `${scriptName}-tests-r${ctx.attemptNumber}.test.mjs`, 'Frozen corrected acceptance suite', updated[code]);
    await checkpoint(ctx, 'repair_gaps');
  }
}

function retainsCases(previous, next) {
  return next.suites.every(suite => {
    const after = next.execution[suite].cases.filter(test => !test.skipped && !test.todo).map(test => test.name);
    return previous[suite].cases.every(test => {
      const index = after.indexOf(test.name);
      if (index < 0) return false;
      after.splice(index, 1);
      return true;
    });
  });
}

function noNewFailures(parent, child) {
  const signature = failure => JSON.stringify([failure.name, failure.message]);
  return child.suites.every(suite => {
    const baseline = parent.execution[suite].failures.map(signature);
    return child.execution[suite].failures.every(failure => {
      const index = baseline.indexOf(signature(failure));
      if (index < 0) return false;
      baseline.splice(index, 1);
      return true;
    });
  });
}

async function verifyProvisionalScope(ctx, provisional, scope) {
  const parent = ctx.lastCoding;
  const rejected = provisional.toolCalls?.some(call => call.rejectedWrite?.includes('allowedWritePaths'));
  requireProof(!rejected, 'scope_conflict', 'The coding agent attempted a write outside the item scope.');
  requireProof(provisional.status === 'completed', 'fix_failed', provisional.error ?? 'The item coder did not complete.');
  const parents = await git(ctx, provisional, ['rev-list', '--parents', '-n', '1', 'HEAD']);
  const changed = (await git(ctx, provisional, ['diff', '--name-only', '--no-renames', '-z', parent.candidateCommit, 'HEAD'])).split('\0').filter(Boolean);
  requireProof(parents === `${provisional.candidateCommit} ${parent.candidateCommit}` && provisional.shellHash === parent.shellHash
    && changed.length && changed.every(file => scope.allowedWritePaths.includes(file)),
  'scope_conflict', 'The provisional commit must change only the exact owned implementation paths and descend directly from the active parent.');
}

async function repairCodeItem(ctx, item) {
  const plan = ctx.reworkPlan;
  await checkpoint(ctx, 'reproduce_item');
  requireProof(onOrigin(ctx, item.evidence), 'stale_evidence', `${item.issueKey} does not bind to the original reviewed candidate.`);
  const scope = resolveReviewItemScope(ctx, item);
  requireProof(!scope.reason, scope.reason, `${item.issueKey} has no current, owned implementation evidence.`);
  const refs = frozenRefs(ctx, item);
  item.regressionTests = refs;
  const earlierRefs = plan.codeItems.slice(0, plan.cursor).flatMap(old => old.regressionTests);
  const suites = [...new Set([...refs, ...earlierRefs].map(ref => ref.suite))];
  const parent = await runFrozenSuites(ctx, ctx.lastCoding, plan.scripts, suites, 'reproduce_item');
  item.reproduction = { ...parent, failures: failures(parent) };
  requireProof(verifiedRun(parent), 'regression_failed', 'The parent verification did not confirm termination and source integrity.');
  requireProof(refs.every(ref => runtimeCase(parent.execution, ref)?.passed === false
    && parent.execution[ref.suite].failures.filter(failure => failure.name === ref.name).length === 1),
  'unbound_regression', `${item.issueKey} does not reproduce on the active parent commit.`);
  requireProof(earlierRefs.every(ref => runtimeCase(parent.execution, ref)?.passed === true),
    'regression_failed', 'An earlier promoted regression no longer passes on the active parent.');
  await checkpoint(ctx, 'fix_item');
  ctx.receiptBinding = { candidateCommit: plan.activeCommit, sourceHash: plan.activeSourceHash, phase: 'fix_item', issueKey: item.issueKey };
  const provisional = await runReviewItemCoder(ctx, item, scope);
  await verifyProvisionalScope(ctx, provisional, scope);
  await checkpoint(ctx, 'verify_item');
  const verification = await runFrozenSuites(ctx, provisional, plan.scripts, suites, 'verify_item');
  item.verification = verification;
  requireProof(verifiedRun(verification) && [...refs, ...earlierRefs].every(ref => runtimeCase(verification.execution, ref)?.passed === true)
    && retainsCases(parent.execution, verification) && noNewFailures(parent, verification),
  'regression_failed', `${item.issueKey} failed item verification or introduced a regression.`);
  await checkpoint(ctx, 'promote_item');
  const bundleRef = await saveBundle(ctx, provisional);
  ctx.lastCoding = provisional;
  ctx.lastSelf = provisional.selfChecks?.at(-1) ?? null;
  ctx.lastStaticAudit = runStaticAudit(provisional.files);
  ctx.bugTracker = markBugItemPromoted(ctx.bugTracker, item, ctx.attemptNumber);
  item.status = 'promoted';
  plan.activeCommit = provisional.candidateCommit;
  plan.activeSourceHash = provisional.sourceHash;
  plan.bundleRef = bundleRef;
  plan.cursor += 1;
  await checkpoint(ctx, plan.cursor < plan.codeItems.length ? 'reproduce_item' : 'final_regression');
}

function finalScenarios(ctx) {
  return ctx.runApiTest ? freezeScenarios(ctx.testCases, ctx.specResult.spec.apiContract) : [];
}

function confirmScenarioReceipt(ctx, receipt, reason) {
  const cases = finalScenarios(ctx).map(({ id, hash }) => ({ id, hash }));
  if (!cases.length) return;
  const proof = receipt?.frozenChecks;
  requireProof(proof?.ok && proof.candidateCommit === receipt.candidateCommit
    && proof.sourceHash === receipt.sourceHash && digest(proof.cases) === digest(cases),
  reason, 'Missing current frozen scenario evidence for the promoted candidate.');
}

async function finalRegression(ctx) {
  const plan = ctx.reworkPlan;
  await checkpoint(ctx, 'final_regression');
  const checks = finalScenarios(ctx);
  const proof = checks.length ? await runFrozenChecks(ctx, checks, ctx.lastCoding.files, 'final') : null;
  const receipt = await runFrozenSuites(ctx, ctx.lastCoding, plan.scripts, enabledSuites(ctx), 'final_regression', { final: true });
  if (proof) receipt.frozenChecks = proof;
  plan.finalRegressionRef = receipt;
  assertFinalRegression(ctx, 'regression_failed');
  ctx.lastStaticAudit = receipt.staticAudit;
  await checkpoint(ctx, 'closure_review');
}

function assertFinalRegression(ctx, reason) {
  const plan = ctx.reworkPlan;
  const receipt = plan.finalRegressionRef;
  confirmScenarioReceipt(ctx, receipt, reason);
  requireProof(receipt && receipt.candidateCommit === plan.activeCommit && receipt.sourceHash === plan.activeSourceHash
    && digest(receipt.scriptHashes) === digest(plan.scriptHashes) && verifiedRun(receipt)
    && receipt.execution.allPassed && receipt.syntax.ok && receipt.staticAudit.passed
    && (receipt.units.skipped || (receipt.units.ok && receipt.units.terminationConfirmed))
    && receipt.iteration.ok && plan.cursor === plan.codeItems.length
    && retainsCases(plan.originExecution, receipt)
    && codeRefs(ctx).every(ref => runtimeCase(receipt.execution, ref)?.passed === true),
  reason, 'Final frozen regression, syntax, static audit or applicable checks lack passing proof for the active candidate.');
}

async function closureReview(ctx) {
  const plan = ctx.reworkPlan;
  const state = ctx.attemptVerification;
  const { execution } = plan.finalRegressionRef;
  const reviewId = `${plan.originReviewId}/closure/${plan.activeCommit}`;
  const round = plan.originRound + 1;
  ctx.receiptBinding = { candidateCommit: plan.activeCommit, sourceHash: plan.activeSourceHash, phase: 'closure_review', reviewId };
  const review = await executeIndependentReview({
    opts: {
      ...verificationOptions(ctx, ctx.guardedLlm('review')), parallelReviewSeats: false,
      bounded: true, staticAudit: ctx.lastStaticAudit, bugTracker: ctx.bugTracker,
      reviewDataDir: ctx.rootDir, reviewIdentity: { runId: ctx.runId, reviewId },
      baseCommit: plan.originCommit,
      previousCandidateFiles: [...plan.originFiles,
        { path: 'http.test.mjs', content: plan.originScripts.httpTestCode },
        { path: 'browser.test.mjs', content: plan.originScripts.browserTestCode }],
      promotedCommits: plan.codeItems.map(item => item.verification.candidateCommit),
    },
    validatedFiles: ctx.lastCoding.files, sourceHash: plan.activeSourceHash, activeScripts: plan.scripts,
    execution, rounds: state.rounds, round, seatsCount: 1,
  });
  plan.closureReceipt = review;
  recordReviewComplete({ tracer: ctx.tracer, attempt: ctx.attemptNumber, round, lastReview: review });
  assertClosureProof(plan, 'closure_review_failed');
  ctx.bugTracker = review.bugTracker;
  await checkpoint(ctx, 'release');
}

function assertClosureProof(plan, reason) {
  const review = plan.closureReceipt;
  requireProof(review?.candidateCommit === plan.activeCommit && review.sourceHash === plan.activeSourceHash
    && review.complete && review.routing === 'accepted' && review.reviewScope.mode === 'incremental'
    && plan.codeItems.every(item => review.bugTracker.some(bug => (bug.bugId === item.bugId || reviewIssueKey(bug) === item.issueKey)
      && bug.status === 'closed' && bug.closureEvidence?.candidateCommit === plan.activeCommit)),
  reason, 'Bounded independent closure did not prove all items closed on the promoted candidate.');
}

function recordFinalSuites(ctx, plan, execution, round) {
  const shared = {
    tracer: ctx.tracer, attempt: ctx.attemptNumber, round, scripts: plan.scripts,
    candidateCommit: plan.activeCommit, httpScriptName: `http-tests-r${ctx.attemptNumber}.test.mjs`,
    browserScriptName: `e2e-tests-r${ctx.attemptNumber}.test.mjs`,
  };
  if (ctx.runApiTest) recordHttpComplete({ ...shared, httpResult: execution.http, runE2eTest: ctx.runE2eTest });
  if (ctx.runE2eTest) recordBrowserComplete({
    ...shared, browserResult: execution.browserSuite, reviewEnabled: true, seatsCount: 1,
  });
}

function acceptPromotedCandidate(ctx) {
  const plan = ctx.reworkPlan;
  const { execution } = plan.finalRegressionRef;
  const state = ctx.attemptVerification;
  state.scripts = plan.scripts;
  state.frozenChecks = plan.finalRegressionRef.frozenChecks;
  state.httpExecution = ctx.runApiTest ? execution : null;
  state.browserExecution = ctx.runE2eTest ? { ...execution, processes: ctx.runApiTest ? [] : execution.processes } : null;
  state.round = plan.originRound + 1;
  recordFinalSuites(ctx, plan, execution, state.round);
  state.review = plan.closureReceipt;
  state.rounds.push({ round: state.round, execution, review: state.review });
  state.receipts.push(...state.review.receipts);
  const evidenceIndex = buildEvidenceIndexMarkdown({
    requirements: ctx.effectiveRequirements, candidateCommit: plan.activeCommit, sourceHash: plan.activeSourceHash,
    ...plan.scriptHashes, executionResult: execution, reviewResult: state.review,
  });
  return settleVerificationAttempt(ctx, { routing: 'accepted', routedBy: 'review', evidenceIndex });
}

function settleBlockedRework(ctx, error) {
  const plan = ctx.reworkPlan;
  const blockedState = {
    reason: error.reason ?? (error.code === 'acceptance_generation_blocked' ? 'gap_repair_failed' : 'rework_failed'),
    planId: plan.planId, phase: plan.phase, cursor: plan.cursor,
    candidateCommit: plan.activeCommit, sourceHash: plan.activeSourceHash, detail: error.message,
  };
  plan.blocked = blockedState;
  ctx.tracer.finishNode('review', { status: 'blocked', summary: `${blockedState.reason}: ${error.message}` });
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'blocked', phase: 'review', routing: 'rework_blocked', resumable: true,
    error: error.message, blockedState, greenfieldSnapshot: captureStageSnapshot(ctx),
  });
}

export async function runReviewItemClosure(ctx, { resumed = false } = {}) {
  const plan = ctx.reworkPlan;
  try {
    try {
      if (resumed && ctx.resumedCodingSnapshot) await hydrateResumedCoding(ctx);
      await checkCheckpoint(ctx);
    } catch (error) {
      throw new ReworkBlock('checkpoint_mismatch', error.message);
    }
    if (resumed) {
      if (plan.bundleRef) await restoreBundle(ctx);
      else requireProof(false, 'checkpoint_mismatch', 'The rework checkpoint does not reference a frozen Git bundle.');
    } else {
      plan.bundleRef = await saveBundle(ctx, ctx.lastCoding);
    }
    delete plan.blocked;
    if (plan.phase === 'repair_gaps') {
      await checkpoint(ctx, 'repair_gaps');
      await repairGaps(ctx);
    }
    while (plan.cursor < plan.codeItems.length) await repairCodeItem(ctx, plan.codeItems[plan.cursor]);
    if (!['closure_review', 'release'].includes(plan.phase)) await finalRegression(ctx);
    else assertFinalRegression(ctx, 'checkpoint_mismatch');
    if (plan.phase === 'closure_review') await closureReview(ctx);
    assertClosureProof(plan, 'checkpoint_mismatch');
    return acceptPromotedCandidate(ctx);
  } catch (error) {
    ctx.combinedSignal.throwIfAborted();
    settleBlockedRework(ctx, error);
    return ctx;
  } finally {
    ctx.receiptBinding = null;
  }
}

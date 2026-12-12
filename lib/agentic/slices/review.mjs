import { basicAcceptance } from '../acceptance/basic.mjs';
import { digestText } from '../context.mjs';
import { runStaticAudit } from '../static-audit.mjs';
import { lintGeneratedCode } from '../review/eslint.mjs';
import { buildReviewScope } from '../review/scope.mjs';
import { runReviewSeat } from '../review/seats.mjs';
import { buildReviewSourceContext } from '../prompts/review.mjs';
import { batchPlan, canonicalScripts } from '../acceptance/batches.mjs';
import { hashRecord, requireDesign } from './outline.mjs';

function filterRun(execution, ids) {
  const keep = row => ids.some(id => row.name.includes('[' + id + ']'));
  const focus = suite => {
    const cases = suite.cases.filter(keep);
    return { ...suite, cases, passed: cases.filter(row => row.passed).length };
  };
  return { ...execution, http: focus(execution.http), browserSuite: focus(execution.browserSuite) };
}

export async function auditSliceSources({ task, files, previousFiles }) {
  const scope = buildReviewScope({ candidateFiles: files, previousFiles: previousFiles ?? [] });
  const changed = new Set(scope.changes.map(row => row.path));
  requireDesign(changed.size > 0, task.id + ' no diff to review');
  const current = files.filter(row => changed.has(row.path));
  const fileHashes = Object.fromEntries(scope.changes.map(({ path }) => {
    const file = current.find(row => row.path === path);
    return [path, file ? digestText(file.content) : null];
  }));
  const audit = runStaticAudit(current);
  audit.lint = await lintGeneratedCode(current);
  requireDesign(audit.lint.status === 'completed' && !audit.lint.errorCount, task.id + ' lint incomplete or fatal');
  return { scope, current, fileHashes, audit };
}

export async function reviewSlice(ctx, slice, unit, execution) {
  const { task, sourceHash, signal } = slice;
  const { scope, current, fileHashes, audit } = await auditSliceSources(slice);
  const scripts = canonicalScripts(batchPlan([unit]));
  const requirementData = {
    requirements: slice.draft.spec.requirements, sharedRules: slice.draft.spec.sharedRules,
    nonFunctionalRequirements: slice.draft.spec.nonFunctionalRequirements,
    rules: unit.design.rules, examples: unit.design.examples, endpoints: unit.design.endpoints,
    acceptance: task.acceptance, sourceHash,
  };
  const tests = [
    { path: 'http.test.mjs', content: scripts.httpTestCode }, { path: 'browser.test.mjs', content: scripts.browserTestCode },
  ].filter(row => row.content);
  const sourceContext = {
    reviewScope: { mode: 'incremental', changes: scope.changes, scopeNotice: 'Current slice diff with original line numbers. Tests are local to this slice.' },
    candidateFiles: [...scope.files, ...tests], compact: true,
  };
  const seat = {
    id: 'slice_' + task.id, title: '切片独立代码评审',
    focus: 'Inspect only this slice, its contracts, integration changes, tests and regressions. Flag omitted or weakened behavior with line evidence. Later tasks are out of scope. Never infer a pass from absent proof.',
  };
  ctx.onProgress({ phase: 'slice_review', taskId: task.id });
  const prior = ctx.receiptBinding;
  ctx.receiptBinding = { phase: 'coding', taskId: task.id, sourceHash };
  let review;
  try {
    review = await runReviewSeat({
      seat, llm: ctx.guardedLlm('review'), requirements: JSON.stringify(requirementData),
      candidateFiles: current, ...scripts, executionResult: filterRun(execution, unit.design.caseIds),
      resolvedStaticAudit: audit, previousIssues: [], bugTracker: [], reviewScope: scope, sourceContext,
      attempt: ctx.attemptNumber, sourceHash, tracer: ctx.tracer, signal, receipts: [],
    });
  } finally {
    ctx.receiptBinding = prior;
  }
  const proof = {
    taskId: task.id, sourceHash, designHash: unit.design.digest, fileHashes, scriptHash: hashRecord(scripts),
    complete: review.complete, verdict: review.verdict, summary: review.summary, issues: review.issues, checklist: review.checklist,
  };
  ctx.tracer.registerArtifact({ nodeId: 'coding', name: 'review-' + task.id + (slice.repair ? '-recheck' : '') + '.json', kind: 'json',
    title: task.id + ' 代码评审 · ' + review.verdict, content: JSON.stringify(proof) });
  if (!proof.complete || proof.verdict !== 'pass') {
    const reason = proof.issues.find(issue => issue.severity === 'blocking')?.title ?? proof.summary;
    throw Object.assign(new Error(task.id + ' independent code review ' + proof.verdict + ': ' + reason),
      { result: { stage: task.id, sourceHash, review: proof, ok: false } });
  }
  return proof;
}

export function verifyUnitDesign(ctx, unit, previous) {
  const { design } = unit;
  requireDesign(design?.audit?.verdict === 'pass' && design.taskId === unit.taskId
    && design.outlineHash === ctx.specResult.specHash && design.parentHash === (previous?.design.digest ?? ctx.specResult.specHash),
  unit.taskId + ' stale or missing slice design');
  const { digest, ...data } = design;
  requireDesign(digest === hashRecord(data), 'changed slice design ' + unit.taskId);
  const ids = [...unit.api.map(row => row.id), ...unit.browserIds];
  requireDesign(hashRecord(ids) === hashRecord(design.caseIds), 'design case set changed ' + unit.taskId);
  if (ctx.runReview) verifyReviewEvidence(ctx, unit, digest);
}

function verifyReviewEvidence(ctx, unit, digest) {
  const { review } = unit;
  if (basicAcceptance(ctx.specResult.spec)) {
    requireDesign(unit.staticCheck?.sourceHash === unit.sourceHash && unit.staticCheck.lint === 'completed'
      && unit.staticCheck.errors === 0, unit.taskId + ' stale or missing static check');
  } else {
    requireDesign(review?.complete && review.verdict === 'pass' && review.sourceHash === unit.sourceHash
      && review.designHash === digest && review.taskId === unit.taskId && review.scriptHash === hashRecord(canonicalScripts(batchPlan([unit]))),
    unit.taskId + ' stale or missing slice code review');
  }
}

function relevantSuite(scripts, ids, kind) {
  const text = kind === 'api' ? scripts.httpTestCode : scripts.browserTestCode;
  const lines = text.split('\n');
  const visible = new Set();
  for (const [i, line] of lines.entries()) {
    if (ids.some(id => line.includes('[' + id + ']'))) {
      for (let j = i; j < Math.min(i + (kind === 'api' ? 4 : 16), lines.length); j++) visible.add(j);
    }
  }
  if (!visible.size) return [];
  return [{ path: kind === 'api' ? 'http.test.mjs' : 'browser.test.mjs',
    content: [...visible].map(i => (i + 1) + ': ' + lines[i]).join('\n').slice(0, 5000) }];
}

function makeTopic(ctx, execution, objective, units, caseIds) {
  const { files } = ctx.lastCoding;
  const taskIds = units.map(row => row.taskId);
  const touched = new Set(units.flatMap(unit => Object.keys(unit.review.fileHashes)));
  const sources = files.filter(file => touched.has(file.path) && !file.path.startsWith('tests/'));
  const source = buildReviewSourceContext({ candidateFiles: sources });
  const scripts = ctx.attemptVerification.scripts;
  const evidence = [...source.candidateFiles, ...relevantSuite(scripts, caseIds, 'api'), ...relevantSuite(scripts, caseIds, 'browser')];
  const outline = ctx.specResult.spec;
  const requirements = outline.requirements.filter(row => objective.reqIds.includes(row.id));
  const reviewScope = {
    mode: 'incremental', topic: objective.id, taskIds, changes: source.reviewScope?.changes ?? [],
    scopeNotice: 'Final cross-slice review of this objective only. Numbered lines are excerpts of the current version. Prior independent slice reviews cover local implementation. Check shared state, interfaces and end-to-end behavior.',
  };
  return {
    id: objective.id, taskIds, caseIds,
    requirements: JSON.stringify({ objective, requirements, sharedRules: outline.sliceOutline.sharedRules,
      nonFunctionalRequirements: outline.nonFunctionalRequirements?.filter(row => !row.owner || objective.reqIds.includes(row.owner)),
      localDecisions: units.map(row => ({ task: row.taskId, summary: row.review.summary, rules: row.design.rules })) }),
    executionResult: filterRun(execution, caseIds),
    sourceContext: { ...source, candidateFiles: evidence, compact: true, reviewScope },
  };
}

function checkedResults(ctx, execution) {
  const { sourceHash, candidateCommit, sliceRevision } = ctx.lastCoding;
  const expectedHash = sliceRevision?.sourceHash ?? ctx.sliceTests?.at(-1)?.sourceHash;
  requireDesign(ctx.sliceTests?.length === ctx.taskPlan.tasks.length && expectedHash === sourceHash
    && execution.sourceHash === sourceHash && execution.candidateCommit === candidateCommit
    && execution.allPassed && execution.sourceUnchanged && execution.terminationConfirmed, 'final evidence is not current');
  const tests = ctx.testCases.filter(tc => tc.layer === 'api' ? ctx.runApiTest : ctx.runE2eTest);
  for (const item of tests) {
    const cases = item.layer === 'api' ? execution.http.cases : execution.browserSuite.cases;
    requireDesign(cases.some(row => row.passed && !row.skipped && row.name.includes('[' + item.id + ']')), 'missing executed ' + item.id);
  }
  return tests;
}

export function finalReviewTopics(ctx, execution) {
  const spec = ctx.specResult.spec;
  if (!spec.sliceOutline) return null;
  const units = ctx.sliceTests;
  const tasks = ctx.taskPlan.tasks;
  const tests = checkedResults(ctx, execution);
  // A basic run has one final reviewer on the current candidate. The ordinary
  // single-review path builds its own bounded source context.
  if (basicAcceptance(spec)) {
    units.forEach((unit, i) => verifyUnitDesign(ctx, unit, units[i - 1]));
    return null;
  }
  const current = new Map(ctx.lastCoding.files.map(row => [row.path, digestText(row.content)]));
  const topics = [];
  for (const [i, unit] of units.entries()) {
    verifyUnitDesign(ctx, unit, units[i - 1]);
    const changed = Object.entries(unit.review.fileHashes).filter(([file, hash]) => (current.get(file) ?? null) !== hash);
    if (!changed.length) continue;
    const task = tasks.find(row => row.id === unit.taskId);
    const objective = { id: 'recheck-' + unit.taskId, reqIds: task.requirementIds, acceptance: task.acceptance,
      changedAfterReview: changed.map(([file]) => file) };
    topics.push(makeTopic(ctx, execution, objective, [unit], unit.design.caseIds));
  }
  for (const journey of spec.sliceOutline.journeys) {
    const test = tests.find(tc => tc.journeyId === journey.id);
    requireDesign(!ctx.runE2eTest || test, 'unverified journey ' + journey.id);
    const matching = tasks.filter(task => task.requirementIds.some(id => journey.reqIds.includes(id)));
    const relevant = units.filter(row => matching.some(task => task.id === row.taskId) || row.browserIds.includes(test?.id));
    const ids = tests.filter(row => row.reqIds.some(id => journey.reqIds.includes(id))).map(row => row.id);
    topics.push(makeTopic(ctx, execution, journey, relevant, ids));
  }
  return topics;
}

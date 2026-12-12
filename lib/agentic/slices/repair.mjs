import { triageSuiteFailure } from '../acceptance/triage.mjs';
import { isImplementationFile, verifyIssueEvidence } from '../review/evidence.mjs';
import { hashRecord } from './outline.mjs';

function lockedFiles(files, path) {
  return hashRecord(files.filter(file => file.path !== path)
    .map(file => [file.path, file.content]).sort(([a], [b]) => a.localeCompare(b)));
}

// The agent gets a diagnosis, never write access to the judge or the tests.
// Retain the first scripts privately and check the entire remaining file set.
export function repairTicket(slice, unit, scripts, diagnosis) {
  const { task, files, sourceHash } = slice;
  const { classification, evidence } = diagnosis;
  if (classification !== 'code_defect' || evidence?.status !== 'verified'
    || (evidence.scriptHash && ![scripts.httpHash, scripts.browserHash].includes(evidence.scriptHash))
    || evidence.sourceHash !== sourceHash || !task.writePaths.includes(evidence.path)
    || !isImplementationFile(evidence) || verifyIssueEvidence(evidence, files).status !== 'verified') return null;
  const path = evidence.path;
  const proof = {
    taskId: task.id, path, sourceHash, httpHash: scripts.httpHash, browserHash: scripts.browserHash,
    failedCase: diagnosis.failure?.name, message: diagnosis.failure?.message,
    summary: diagnosis.summary, guidance: diagnosis.repairGuidance, evidence,
  };
  return {
    proof, unit: structuredClone(unit), frozen: hashRecord(unit), locked: lockedFiles(files, path),
  };
}

export function reviewRepair(ctx, slice, unit, scripts, proof) {
  if (ctx.stopOnFirstFailure || slice.repair || !proof?.complete || proof.verdict !== 'fail'
    || proof.sourceHash !== slice.sourceHash || proof.designHash !== unit.design.digest) return null;
  const issues = proof.issues.filter(item => item.severity === 'blocking');
  if (issues.length !== 1) return null;
  const [issue] = issues;
  return repairTicket(slice, unit, scripts, {
    classification: 'code_defect', evidence: issue.evidence, summary: issue.title,
    repairGuidance: issue.detail, failure: { name: issue.bugId, message: issue.detail },
  });
}

export async function diagnoseIncrement(ctx, slice, unit, run, summary, scripts) {
  if (ctx.stopOnFirstFailure || slice.repair || !slice.draft || !summary.failure || run.scriptSyntaxError
    || !run.terminationConfirmed || !run.sourceUnchanged || run.sourceHash !== slice.sourceHash) return null;
  const http = run.http.failures.length > 0;
  const id = http ? 'api_test' : 'e2e_test';
  const prior = ctx.receiptBinding;
  ctx.receiptBinding = { phase: 'coding', taskId: slice.task.id, sourceHash: slice.sourceHash };
  try {
    ctx.onProgress({ phase: 'slice_diagnosis', taskId: slice.task.id });
    const candidate = { files: slice.files, receipts: [] };
    const diagnosis = await triageSuiteFailure({
      taskPlan: ctx.taskPlan, lastCoding: candidate, attemptVerification: candidate,
    }, {
      llm: ctx.guardedLlm('review'), tracer: ctx.tracer, signal: slice.signal, sourceHash: slice.sourceHash,
      requirements: ctx.effectiveRequirements, spec: slice.draft.spec, testCases: unit.design.examples,
    }, { id, suite: http ? run.http : run.browserSuite, scripts });
    const ticket = repairTicket(slice, unit, scripts, diagnosis);
    summary.diagnosis = { classification: diagnosis.classification, method: diagnosis.method,
      summary: diagnosis.summary, rationale: diagnosis.rationale, repairPath: ticket?.proof.path ?? null };
    ctx.tracer.log('coding', 'warn', 'slice_diagnosis', slice.task.id + ' ' + diagnosis.classification, JSON.stringify(summary.diagnosis));
    return ticket;
  } finally {
    ctx.receiptBinding = prior;
  }
}

export function replayUnit(slice, planKey) {
  const { proof, unit, frozen, locked } = slice.repair;
  if (slice.task.id !== proof.taskId || unit.sourceHash !== proof.sourceHash || unit.planKey !== planKey
    || unit.design.digest !== slice.draft.design.digest || hashRecord(unit) !== frozen
    || lockedFiles(slice.files, proof.path) !== locked || slice.sourceHash === proof.sourceHash) {
    throw new Error('Repair changed locked files, stale approval or unchanged candidate.');
  }
  return { ...structuredClone(unit), sourceHash: slice.sourceHash, repair: proof };
}

export function checkReplay(proof, scripts) {
  if (proof && (proof.httpHash !== scripts.httpHash || proof.browserHash !== scripts.browserHash)) {
    throw new Error('Independent scripts changed during slice repair.');
  }
}

import { createHash } from 'node:crypto';

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/u;
const evidenceStates = new Set(['completed', 'not_run', 'error', 'unconfirmed', 'unsupported']);
const reasons = new Set(['observed_mismatch', 'coverage_omission', 'run_error', 'unsupported_operation']);
const artifactInfrastructureReasons = new Set(['test_environment_unavailable', 'test_report_missing',
  'test_process_unconfirmed', 'test_snapshot_changed', 'test_cancelled_or_timed_out']);

/** Call only after binding a trusted runner report to the fixed candidate and manifest. */
export function classifyArtifactVerificationFailure({ scope, report, definition } = {}) {
  if (!['failed', 'error', 'reconciliation_required'].includes(report?.status)
    || !Array.isArray(report.checks) || !Array.isArray(definition?.steps)) return null;
  const suites = new Set(definition.steps.filter(step => step.type === 'artifact' && step.artifact?.kind === 'node-tests')
    .map(step => `ARTIFACT_${step.id}`));
  const failures = [];
  for (const check of report.checks) {
    if (!check || !suites.has(check.id) || check.passed !== false || check.executed !== true || typeof check.actual !== 'string') continue;
    let actual;
    try { actual = JSON.parse(check.actual); } catch { continue; }
    if (actual && artifactInfrastructureReasons.has(actual.reason)) failures.push({ id: check.id, reason: actual.reason });
  }
  if (!failures.length) return null;
  const unconfirmed = report.terminationConfirmed !== true || report.artifactProcesses?.some(item => item.terminationConfirmed !== true)
    || failures.some(item => item.reason === 'test_process_unconfirmed');
  const classification = classifyVerificationFailure({ reason: 'run_error', scope, checkIds: failures.map(item => item.id),
    evidence: { state: unconfirmed ? 'unconfirmed' : 'error' } });
  return Object.freeze({ ...classification,
    diagnosticCodes: Object.freeze([...new Set(failures.map(item => item.reason))].sort()),
    retrySameCandidate: !unconfirmed && !report.artifactProcesses?.some(item => item.sourceUnchanged === false)
      && failures.every(item => ['test_environment_unavailable', 'test_report_missing'].includes(item.reason)),
  });
}

function requireIdentifier(value, field) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new TypeError(`Invalid verification ${field}.`);
  return value;
}

function identifiers(values, field) {
  if (!Array.isArray(values)) throw new TypeError(`Invalid verification ${field}.`);
  return Object.freeze([...new Set(Array.from(values, value => requireIdentifier(value, field)))].sort());
}

/** Route only normalized diagnostics emitted by the verification controller or runner. */
export function classifyVerificationFailure({ reason, scope, checkIds = [], obligationIds = [], evidence = {} } = {}) {
  if (!reasons.has(reason) || !evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new TypeError('Invalid verification failure.');
  }
  const { id, state = 'not_run', outcome, operation } = evidence;
  if (!evidenceStates.has(state) || (outcome !== undefined && outcome !== 'mismatch')) throw new TypeError('Invalid verification observation.');
  const result = {
    scope: requireIdentifier(scope, 'scope'),
    checkIds: identifiers(checkIds, 'check IDs'),
    obligationIds: identifiers(obligationIds, 'obligation IDs'),
    evidenceId: id === undefined ? null : requireIdentifier(id, 'evidence ID'),
  };
  const classify = (category, route, code, fields = {}) => Object.freeze({ ...result, category, route, code, ...fields });

  if (reason === 'coverage_omission') {
    if (!result.obligationIds.length) throw new TypeError('Coverage omissions require a verified obligation ID.');
    return classify('acceptance_omission', 'checklist_repair', 'acceptance_omission');
  }
  if (reason === 'observed_mismatch' && state === 'completed' && outcome === 'mismatch' && result.evidenceId && result.checkIds.length) {
    return classify('functional_error', 'coding_repair', 'observed_business_mismatch');
  }
  if (reason === 'unsupported_operation' && state === 'unsupported' && operation !== undefined) {
    return classify('tool_capability_missing', 'tooling_block', 'unsupported_operation', {
      operation: requireIdentifier(operation, 'operation'),
    });
  }
  const code = state === 'unconfirmed' ? 'verification_run_unconfirmed'
    : state === 'error' ? 'verification_run_error' : 'verification_evidence_missing';
  return classify('test_infrastructure_error', 'retry_verification', code, { requiresSettlement: state === 'unconfirmed' });
}

function reworkSnapshot({ scope, checkIds = [], obligationIds = [], verifiedCheckIds = [], verifiedObligationIds = [], code } = {}) {
  const snapshot = {
    scope: requireIdentifier(scope, 'scope'),
    checkIds: identifiers(checkIds, 'unresolved check IDs'),
    obligationIds: identifiers(obligationIds, 'unresolved obligation IDs'),
    verifiedCheckIds: identifiers(verifiedCheckIds, 'verified check IDs'),
    verifiedObligationIds: identifiers(verifiedObligationIds, 'verified obligation IDs'),
    code: code == null ? null : requireIdentifier(code, 'failure code'),
  };
  if (snapshot.checkIds.some(id => snapshot.verifiedCheckIds.includes(id)) ||
      snapshot.obligationIds.some(id => snapshot.verifiedObligationIds.includes(id))) {
    throw new TypeError('The same verification reference cannot be unresolved and verified.');
  }
  const { scope: id, checkIds: checks, obligationIds: obligations } = snapshot;
  const value = { scope: id, checks, obligations, ...(checks.length || obligations.length ? {} : { code: snapshot.code }) };
  return { ...snapshot, signature: createHash('sha256').update(JSON.stringify(value)).digest('hex') };
}

/** History contains previously dispatched attempts in chronological order, not rejected dispatches. */
export function guardVerificationRework({ current, history = [], maxAttempts, remainingBudget } = {}) {
  if (!Array.isArray(history) || !Number.isSafeInteger(maxAttempts) || maxAttempts < 0 ||
      !Number.isSafeInteger(remainingBudget) || remainingBudget < 0) {
    throw new TypeError('Invalid verification rework budget or history.');
  }
  const latest = reworkSnapshot(current);
  const attempts = history.map(reworkSnapshot).filter(attempt => attempt.scope === latest.scope);
  const decision = (allowed, code) => Object.freeze({ allowed, code, signature: latest.signature, attempts: attempts.length });
  if (!latest.checkIds.length && !latest.obligationIds.length && !latest.code) return decision(false, 'verification_resolved');
  if (!remainingBudget) return decision(false, 'rework_budget_exhausted');
  if (attempts.length >= maxAttempts) return decision(false, 'rework_attempt_limit');
  const previous = attempts.at(-1);
  if (!previous) return decision(true, 'rework_first_attempt');
  if (attempts.some(attempt => latest.checkIds.some(id => attempt.verifiedCheckIds.includes(id)) ||
      latest.obligationIds.some(id => attempt.verifiedObligationIds.includes(id)))) {
    return decision(false, 'rework_regression');
  }
  if (attempts.some(attempt => attempt.signature === latest.signature)) return decision(false, 'rework_no_progress');
  const lostCheck = previous.checkIds.some(id => !latest.checkIds.includes(id) && !latest.verifiedCheckIds.includes(id));
  const lostObligation = previous.obligationIds.some(id => !latest.obligationIds.includes(id) && !latest.verifiedObligationIds.includes(id));
  if (lostCheck || lostObligation) return decision(false, 'rework_no_progress');
  const closedCheck = previous.checkIds.some(id => latest.verifiedCheckIds.includes(id));
  const closedObligation = previous.obligationIds.some(id => latest.verifiedObligationIds.includes(id));
  return closedCheck || closedObligation ? decision(true, 'rework_verified_progress') : decision(false, 'rework_no_progress');
}

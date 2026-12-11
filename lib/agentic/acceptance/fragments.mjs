import * as acorn from 'acorn';
import { assertNoScriptRelaxation, suiteCoverageBaseline, validateAcceptanceScript } from './validation.mjs';

function ownsDiagnostic(loc, { line, column }) {
  const zeroColumn = column - 1;
  return (line > loc.start.line || (line === loc.start.line && zeroColumn >= loc.start.column))
    && (line < loc.end.line || (line === loc.end.line && zeroColumn < loc.end.column));
}

export function inspectAcceptanceFragments(code, kind, options = {}) {
  const check = validateAcceptanceScript(code, kind, { ...options, includeFragments: true });
  const source = typeof code === 'string' ? code : '';
  const unowned = new Set(check.diagnostics);
  const fragments = (check.topLevelTests ?? []).map(({ loc, ...test }, index) => {
    const diagnostics = check.diagnostics.filter(item => ownsDiagnostic(loc, item));
    for (const diagnostic of diagnostics) unowned.delete(diagnostic);
    return {
      ...test, id: `test-${index + 1}`, index, startLine: loc.start.line, endLine: loc.end.line,
      code: source.slice(test.start, test.end), diagnostics, passed: !diagnostics.length && test.testCount > 0,
    };
  });
  const diagnostics = [...unowned];
  const errors = check.errors.filter(message => !check.diagnostics.some(item => item.message === message));
  // Only coverage diagnostics without a source location can be repaired by adding a test.
  const fatal = !check.topLevelTests || diagnostics.length > 0
    || errors.some(error => !/^(Missing test case tags:|Test names must include|browser\.test\.mjs must test BOTH)/u.test(error));
  return {
    check, fragments,
    preamble: { code: spliceFragments(source, fragments, fragments.map(() => '\n')), diagnostics, fatal },
  };
}

function spliceFragments(code, fragments, replacements) {
  let offset = 0;
  let result = '';
  for (const [index, fragment] of fragments.entries()) {
    result += code.slice(offset, fragment.start) + replacements[index];
    offset = fragment.end;
  }
  return result + code.slice(offset);
}

export function generationCoverageContract(kind, options) {
  const layer = kind === 'http' ? 'api' : 'e2e';
  const cases = options.testCases.filter(item => item.layer === layer);
  return {
    tcIds: cases.map(item => item.id),
    reqIds: [...new Set(cases.flatMap(item => item.reqIds))],
    baseline: suiteCoverageBaseline(options.coverageBaseline, kind),
  };
}

export function fragmentValidationOptions(coverageContract, chunk) {
  return {
    requiredTestCaseIds: coverageContract.tcIds,
    requireReqTags: true,
    requiredReqIds: coverageContract.reqIds.filter(id => id.startsWith('REQ-')),
    forbidExports: chunk === true,
  };
}

export function expectedFragmentCases(testCases, fragment) {
  return testCases.filter(item => fragment.tcIds.includes(item.id)
    || (!fragment.tcIds.length && item.reqIds.some(id => fragment.reqIds.includes(id))));
}

export function partialRepairState(code, kind, options) {
  const contract = generationCoverageContract(kind, options);
  const inspection = inspectAcceptanceFragments(code, kind, fragmentValidationOptions(contract, options.chunk));
  if (inspection.preamble.fatal || !inspection.fragments.some(item => item.passed)) return null;
  return inspection;
}

export function pendingFragments(inspection) {
  if (inspection.runtimeFailures) return inspection.runtimeFailures;
  const failed = inspection.fragments.filter(fragment => !fragment.passed);
  if (failed.length) return failed;
  // Global coverage may need another test even when every existing block passes locally.
  const last = inspection.fragments.at(-1);
  return [{ id: 'missing-coverage', index: -1, name: '', start: last.end, end: last.end, startLine: last.endLine, code: '',
    tcIds: [], reqIds: [], diagnostics: [], assertCount: 0, testCount: 0 }];
}

export function localizeRuntimeFailure(inspection, triage, failures = []) {
  if (!inspection) return null;
  const failedNames = new Set(
    (Array.isArray(failures) ? failures : []).map(item => item?.name).filter(Boolean),
  );
  if (triage?.failure?.name) failedNames.add(triage.failure.name);
  const line = triage?.failingTestExcerpt?.line;
  const matching = inspection.fragments.filter(fragment =>
    failedNames.has(fragment.name)
    || (line && fragment.startLine <= line && line <= fragment.endLine));
  return matching.length >= 1 ? { ...inspection, runtimeFailures: matching } : null;
}

function normalizeReplacementCode(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every(item => typeof item === 'string')) return raw.join('\n\n');
  return '';
}

function parseReplacementStatements(rawCode, count) {
  const code = normalizeReplacementCode(rawCode);
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, ranges: true });
  if (ast.body.length !== count || ast.body.some(item => item.type !== 'ExpressionStatement')) {
    throw new Error(`Fragment repair must return exactly ${count} top-level test statement(s).`);
  }
  return ast.body.map(item => code.slice(item.start, item.end));
}

function checkFragmentCoverage(previous, next) {
  if (!next || next.testCount < Math.max(1, previous.testCount) || next.assertCount < previous.assertCount) {
    throw new Error(`Fragment repair dropped a test or assertions from "${previous.name}".`);
  }
  for (const key of ['tcIds', 'reqIds']) {
    const missing = previous[key].filter(id => !next[key].includes(id));
    if (missing.length) throw new Error(`Fragment repair dropped covered tags: ${missing.join(', ')}.`);
  }
}

export function spliceAcceptanceRepair(code, inspection, replacementCode, kind, options) {
  const pending = pendingFragments(inspection);
  const replacements = parseReplacementStatements(replacementCode, pending.length);
  const adding = pending[0].index === -1;
  const codeToCheck = spliceFragments(code, pending, adding ? ['\n' + replacements[0] + '\n'] : replacements);
  const next = partialRepairState(codeToCheck, kind, options);
  if (!next || next.fragments.length !== inspection.fragments.length + Number(adding)) {
    throw new Error('Fragment repair must preserve the preamble and every locked test.');
  }
  if (inspection.fragments.some(item => item.passed && !pending.includes(item) && next.fragments[item.index]?.code !== item.code)) {
    throw new Error('Fragment repair changed a locked test.');
  }
  for (const [index, fragment] of pending.entries()) {
    const repaired = next.fragments[adding ? inspection.fragments.length : fragment.index];
    if (repaired?.code !== replacements[index]) throw new Error('Fragment repair must return test(...) or it(...) statements.');
    checkFragmentCoverage(fragment, repaired);
  }
  return { code: codeToCheck, inspection: next };
}

export function checkFragmentRepairBaseline(anchor, next, kind) {
  try {
    assertNoScriptRelaxation(anchor, next, kind);
    return [];
  } catch (error) {
    return [error.message];
  }
}

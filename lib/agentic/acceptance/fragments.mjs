import * as acorn from 'acorn';
import { createHash } from 'node:crypto';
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
      loc: { start: { ...loc.start }, end: { ...loc.end } },
      code: source.slice(test.start, test.end), diagnostics, passed: !diagnostics.length && test.testCount > 0,
    };
  });
  const diagnostics = [...unowned];
  const errors = check.errors.filter(message => !check.diagnostics.some(item => item.message === message));
  // Only coverage diagnostics without a source location can be repaired by adding a test.
  const fatal = !check.topLevelTests || diagnostics.length > 0
    || errors.some(error => !/^(Missing test case tags:|Test names must include|browser\.test\.mjs must test BOTH)/u.test(error));
  const chunks = (check.chunks ?? []).map(chunk => ({
    ...chunk,
    preamble: [...check.imports, spliceFragments(
      source.slice(chunk.start, chunk.end),
      fragments.filter(item => item.chunkId === chunk.id).map(item => ({
        start: item.start - chunk.start, end: item.end - chunk.start,
      })),
      fragments.filter(item => item.chunkId === chunk.id).map(() => '\n'),
    )].join('\n'),
  }));
  return {
    check, fragments, chunks,
    scriptHash: createHash('sha256').update(source).digest('hex'),
    newline: source.includes('\r\n') ? '\r\n' : '\n',
    missingTcIds: (options.requiredTestCaseIds ?? []).filter(id => !check.tcIds.includes(id)),
    expectedCases: options.expectedCases ?? [],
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
  const inspection = inspectAcceptanceFragments(code, kind, {
    ...fragmentValidationOptions(contract, options.chunk), expectedCases: options.testCases,
  });
  if (inspection.preamble.fatal || !inspection.fragments.some(item => item.passed)) return null;
  return inspection;
}

export function pendingFragments(inspection) {
  const failed = inspection.runtimeFailures ?? inspection.fragments.filter(fragment => !fragment.passed);
  if (inspection.chunks.length) {
    const insertions = new Map();
    for (const id of inspection.missingTcIds) {
      const owners = inspection.chunks.filter(chunk => chunk.tcIds.includes(id));
      if (owners.length !== 1) throw new Error(`missing_coverage_owner: ${id} does not identify one frozen HTTP chunk.`);
      const chunk = owners[0];
      if (!insertions.has(chunk.id)) insertions.set(chunk.id, {
        id: `missing-coverage-${chunk.id}`, chunkId: chunk.id, index: -1, name: '',
        start: chunk.end, end: chunk.end, code: '', tcIds: [], reqIds: [], diagnostics: [], assertCount: 0, testCount: 0,
      });
      const insertion = insertions.get(chunk.id);
      insertion.tcIds.push(id);
      insertion.reqIds = [...new Set([...insertion.reqIds,
        ...(inspection.expectedCases.find(item => item.id === id)?.reqIds ?? []).filter(req => /^REQ-\d+$/u.test(req)),
      ])];
    }
    return [...failed, ...insertions.values()].sort((a, b) => a.start - b.start);
  }
  if (failed.length || (inspection.runtimeFailures && !inspection.missingTcIds.length)) return failed;
  // Global coverage may need another test even when every existing block passes locally.
  const last = inspection.fragments.at(-1);
  return [{ id: 'missing-coverage', index: -1, name: '', start: last.end, end: last.end, startLine: last.endLine, code: '',
    tcIds: [], reqIds: [], diagnostics: [], assertCount: 0, testCount: 0 }];
}

function failureFragments(inspection, failure, excerpt, kind) {
  const { fragments, check } = inspection;
  const name = failure.name ?? '';
  const ids = [...new Set([...(failure.tcIds ?? []), ...[...name.matchAll(/\[(TC-\d+)\]/gu)].map(match => match[1])])];
  const candidates = fragments.filter(fragment =>
    fragment.names.includes(name) || (ids.length && ids.every(id => fragment.tcIds.includes(id))));
  const pattern = new RegExp(`(?:^|[/\\\\\\s(])${kind}\\.test\\.mjs:(\\d+):(\\d+)\\b`, 'gmu');
  const frames = [...(failure.stack ?? '').matchAll(pattern)].map(match => ({ line: Number(match[1]), column: Number(match[2]) }));
  if (!frames.length && excerpt?.line) frames.push({ line: excerpt.line });
  const byLine = fragments.filter(fragment => frames.some(({ line, column }) =>
    column ? ownsDiagnostic(fragment.loc, { line, column }) : fragment.startLine <= line && line <= fragment.endLine));
  if (byLine.length) return candidates.length ? byLine.filter(fragment => candidates.includes(fragment)) : byLine;
  return uniqueTestEvidence(check.testNames, name, ids) ? candidates : [];
}

function uniqueTestEvidence(names, title, ids) {
  return names.filter(name => name === title || (ids.length && ids.every(id => name.includes(`[${id}]`)))).length === 1;
}

function exactFailureFragments(inspection, triage, reports, kind) {
  const matching = new Set();
  for (const [index, failure] of reports.entries()) {
    const excerpt = index === 0 && triage?.failure?.name === failure.name ? triage.failingTestExcerpt : null;
    const resolved = failureFragments(inspection, failure, excerpt, kind);
    if (resolved.length !== 1) return null;
    matching.add(resolved[0]);
  }
  return inspection.fragments.filter(fragment => matching.has(fragment));
}

export function localizeRuntimeFailure(inspection, triage, failures = [], kind = 'http') {
  if (!inspection || (triage?.scriptHash && triage.scriptHash !== inspection.scriptHash)) return null;
  const reports = failures.length ? failures : [triage?.failure].filter(Boolean);
  if (!reports.length && !inspection.missingTcIds.length) return null;
  const runtimeFailures = exactFailureFragments(inspection, triage, reports, kind);
  return runtimeFailures && { ...inspection, runtimeFailures };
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
  const checks = next.assertionMethods.slice();
  for (const method of previous.assertionMethods ?? []) {
    if (method === 'ok') continue;
    const stronger = { equal: 'strictEqual', notEqual: 'notStrictEqual', deepEqual: 'deepStrictEqual',
      notDeepEqual: 'notDeepStrictEqual', partialDeepStrictEqual: 'deepStrictEqual' }[method];
    const exact = checks.indexOf(method);
    const index = exact >= 0 ? exact : checks.indexOf(stronger);
    if (index < 0) throw new Error(`Fragment repair weakened the assertion method "${method}" in "${previous.name}".`);
    checks.splice(index, 1);
  }
}

export function spliceAcceptanceRepair(code, inspection, replacementCode, kind, options) {
  const pending = pendingFragments(inspection);
  const replacements = parseReplacementStatements(replacementCode, pending.length);
  const insertions = pending.filter(item => item.index === -1);
  const codeToCheck = spliceFragments(code, pending, replacements.map((replacement, index) =>
    pending[index].index === -1 ? inspection.newline + replacement + inspection.newline : replacement));
  const next = partialRepairState(codeToCheck, kind, options);
  if (!next || next.fragments.length !== inspection.fragments.length + insertions.length) {
    throw new Error('Fragment repair must preserve the preamble and every locked test.');
  }
  const ordered = [...inspection.fragments, ...insertions].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const [index, fragment] of ordered.entries()) {
    const replacement = pending.indexOf(fragment);
    const repaired = next.fragments[index];
    if (replacement < 0) {
      if (repaired.code !== fragment.code) throw new Error('Fragment repair changed a locked test.');
    } else {
      if (repaired.code !== replacements[replacement] || repaired.chunkId !== fragment.chunkId) {
        throw new Error('Fragment repair must return test(...) or it(...) statements within the owning scope.');
      }
      checkFragmentCoverage(fragment, repaired);
    }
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

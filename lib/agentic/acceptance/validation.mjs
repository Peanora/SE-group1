import { createHash } from 'node:crypto';
import * as acorn from 'acorn';

const MAX_SCRIPT_BYTES = 128 * 1024;
const ALLOWED_IMPORTS = new Set(['node:test', 'node:assert', 'node:assert/strict', './harness.mjs']);
const FORBIDDEN_PATTERNS = [
  { pattern: /\bchild_process\b/u, reason: 'child_process is forbidden in independent test scripts.' },
  { pattern: /\bnode:fs\b|\bfs\/promises\b/u, reason: 'Direct filesystem access is forbidden in independent test scripts.' },
  { pattern: /\bprocess\.env\b/u, reason: 'Accessing process.env is forbidden in independent test scripts.' },
  { pattern: /\bEXECUTION_SANDBOX_EXE\b/u, reason: 'Referencing sandbox executable is forbidden.' },
  { pattern: /\beval\s*\(|\bnew\s+Function\b/u, reason: 'Dynamic code evaluation is forbidden.' },
  { pattern: /\brequire\s*\(/u, reason: 'CommonJS require() is forbidden in ESM test scripts.' },
];
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const EQUALITY_METHODS = new Set([
  'equal', 'notEqual', 'strictEqual', 'notStrictEqual', 'deepEqual', 'notDeepEqual', 'deepStrictEqual', 'notDeepStrictEqual',
]);
const ASSERTION_METHODS = new Set([
  ...EQUALITY_METHODS, 'ok', 'ifError', 'match', 'doesNotMatch', 'throws', 'doesNotThrow',
  'rejects', 'doesNotReject', 'partialDeepStrictEqual',
]);

export const ACCEPTANCE_POLICY_VERSION = 'agentic-acceptance-v3';
export const ACCEPTANCE_POLICY_HASH = createHash('sha256').update(ACCEPTANCE_POLICY_VERSION).digest('hex');

function visitAst(node, visit, parent = null) {
  if (!node?.type || visit(node, parent) === false) return;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) visitAst(child, visit, node);
    } else if (value?.type) visitAst(value, visit, node);
  }
}

function propertyName(node) {
  const property = node.property ?? node.key;
  return node.computed ? property?.value : (property?.name ?? property?.value);
}

function isFunction(node) {
  return FUNCTION_TYPES.has(node?.type);
}

function declare(scope, id, binding = null) {
  if (!id) return;
  if (id.type === 'Identifier') scope.bindings.set(id.name, binding);
  if (id.type === 'AssignmentPattern') declare(scope, id.left, binding);
  if (id.type === 'RestElement') declare(scope, id.argument, binding);
  for (const element of id.elements ?? []) declare(scope, element, binding);
  for (const property of id.properties ?? []) declare(scope, property.value ?? property.argument, binding);
}

function importReference(specifier, source) {
  const name = specifier.imported?.name ?? specifier.imported?.value;
  if (specifier.type === 'ImportNamespaceSpecifier') return { namespace: source };
  if (source === 'node:test') return { test: name ?? 'test' };
  if (source.startsWith('node:assert')) return name ? { assertion: name } : { assert: true };
  return null;
}

function bindDeclaration(node, scope) {
  if (node.type === 'VariableDeclaration') {
    const target = node.kind === 'var' ? scope.functionScope : scope;
    for (const item of node.declarations) {
      declare(target, item.id, item.id.type === 'Identifier' ? { expression: item.init, constant: node.kind === 'const' } : null);
    }
  }
  if (node.type === 'ClassDeclaration') declare(scope, node.id);
  if (node.type === 'ImportDeclaration') {
    for (const item of node.specifiers) declare(scope, item.local, importReference(item, node.source.value));
  }
}

function indexScopes(ast) {
  const scopes = new WeakMap();
  visitAst(ast, (node, parent) => {
    const outer = scopes.get(parent);
    let scope = outer;
    if (node.type === 'FunctionDeclaration') declare(outer, node.id, { fn: node });
    if (isFunction(node) || ['Program', 'BlockStatement', 'CatchClause', 'ForStatement', 'ForOfStatement', 'ForInStatement'].includes(node.type)) {
      scope = { outer, bindings: new Map(), functionScope: outer?.functionScope };
      if (!outer || isFunction(node)) scope.functionScope = scope;
    }
    if (node.type === 'FunctionExpression') declare(scope, node.id, { fn: node });
    for (const param of node.params ?? []) declare(scope, param);
    if (node.type === 'CatchClause') declare(scope, node.param);
    bindDeclaration(node, scope);
    scopes.set(node, scope);
  });
  return scopes;
}

function lookup(scope, name) {
  for (let current = scope; current; current = current.outer) {
    if (current.bindings.has(name)) return current.bindings.get(name);
  }
  if (name === 'assert') return { assert: true };
  if (name === 'test' || name === 'describe' || name === 'it') return { test: name };
  return null;
}

function memberReference(expression, scopes, seen) {
  const object = resolveReference(expression.object, scopes, seen);
  const name = propertyName(expression);
  if (object?.assert) return name === 'strict' ? { assert: true } : { assertion: name };
  if (object?.testContext) return { test: name };
  if (object?.namespace === 'node:test') return { test: name === 'default' ? 'test' : name };
  if (object?.namespace?.startsWith('node:assert')) return name === 'default' ? { assert: true } : { assertion: name };
  return null;
}

function resolveReference(expression, scopes, seen = new Set()) {
  if (!expression || seen.has(expression)) return null;
  seen.add(expression);
  if (isFunction(expression)) return { fn: expression };
  if (expression.type === 'MemberExpression') return memberReference(expression, scopes, seen);
  if (expression.type !== 'Identifier') return null;
  const binding = lookup(scopes.get(expression), expression.name);
  return binding?.expression ? resolveReference(binding.expression, scopes, seen) : binding;
}

function constantInitializer(node, scopes) {
  if (node?.type !== 'Identifier') return null;
  const binding = lookup(scopes.get(node), node.name);
  return binding?.constant ? binding.expression : null;
}

function constantExpression(node, scopes, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  const recurse = child => constantExpression(child, scopes, new Set([...seen, node]));
  if (node.type === 'Identifier') return recurse(constantInitializer(node, scopes));
  if (node.type === 'Literal') return true;
  if (node.type === 'TemplateLiteral') return node.expressions.every(recurse);
  if (node.type === 'UnaryExpression') return node.operator !== 'delete' && recurse(node.argument);
  if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
    return recurse(node.left) && recurse(node.right);
  }
  if (node.type === 'ArrayExpression') return node.elements.every(item => item === null || recurse(item));
  if (node.type === 'ObjectExpression') {
    return node.properties.every(item => item.type === 'Property' && !item.method
      && (!item.computed || recurse(item.key)) && recurse(item.value));
  }
  return false;
}

function isVacuous(method, args, scopes) {
  if (['ok', 'ifError'].includes(method)) return !args.length || constantExpression(args[0], scopes);
  return EQUALITY_METHODS.has(method) && args.length >= 2
    && args.slice(0, 2).every(item => constantExpression(item, scopes));
}

function getTestName(node, scopes, seen = new Set()) {
  if (!node || seen.has(node)) return null;
  seen.add(node);
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map(quasi => quasi.value.cooked).join('${…}');
  if (node.type === 'Identifier') return getTestName(constantInitializer(node, scopes), scopes, seen);
  return null;
}

function hasTestModifier(node, scopes) {
  const { callee, arguments: args } = node;
  if (callee.type === 'MemberExpression' && ['skip', 'todo', 'only'].includes(propertyName(callee))) {
    const ref = resolveReference(callee.object, scopes);
    if (ref?.test || ref?.testContext) return true;
  }
  if (!resolveReference(callee, scopes)?.test) return false;
  return args.some(arg => arg.type === 'ObjectExpression' && arg.properties.some(property =>
    ['skip', 'todo', 'only'].includes(propertyName(property)) && property.value?.value !== false));
}

function indexTests(ast, scopes) {
  const tests = new Map();
  visitAst(ast, node => {
    if (node.type !== 'CallExpression') return;
    if (!['test', 'it'].includes(resolveReference(node.callee, scopes)?.test)) return;
    const callback = resolveReference(node.arguments.at(-1), scopes)?.fn;
    if (!callback) return;
    tests.set(node, { name: getTestName(node.arguments[0], scopes), callback });
    const param = callback.params[0];
    if (param?.type === 'Identifier') declare(scopes.get(callback), param, { testContext: true });
  });
  return tests;
}

function createDiagnosticReporter(code, errors, diagnostics) {
  const lines = code.split(/\r\n|[\r\n\u2028\u2029]/u);
  return (rule, loc, reason, guidance = '') => {
    const { line, column: offset } = loc;
    const column = offset + 1;
    const snippet = (lines[line - 1] ?? '').trim().slice(0, 160);
    const separator = reason.endsWith('.') ? ' ' : ' at ';
    const message = `${reason}${separator}line ${line}:${column}: "${snippet}".${guidance}`;
    errors.push(message);
    diagnostics.push({ rule, line, column, snippet, message });
  };
}

function checkImport(node, report) {
  if (node.type === 'ImportExpression') {
    report('dynamic-import', node.loc.start, 'Dynamic import() is forbidden in independent test scripts.');
  }
  if (node.source?.type === 'Literal' && !ALLOWED_IMPORTS.has(node.source.value)) {
    report('disallowed-import', node.loc.start,
      'Disallowed import "' + node.source.value + '". Only node:test, node:assert/strict, and ./harness.mjs are allowed.');
  }
}

function reportVacuousAssertion(node, method, report) {
  if (method === 'ok' && node.arguments[0]?.value === false) {
    report('unconditional-failure', node.loc.start, 'Unconditional failure assertion: assert.ok(false, ...)',
      ' Use assert.fail(message) inside a candidate-dependent branch, and ensure the test also contains real assertions on runtime response values.');
    return;
  }
  report('vacuous-assertion', node.loc.start, 'Vacuous assertion: assert.' + method + '(...) checks constant values.');
}

function collectAssertions(ast, scopes, report) {
  const assertions = new Set();
  visitAst(ast, node => {
    checkImport(node, report);
    if (node.type !== 'CallExpression') return;
    if (hasTestModifier(node, scopes)) {
      report('test-modifier', node.loc.start, 'Skipping, focusing, or marking tests todo is forbidden.');
    }
    const method = resolveReference(node.callee, scopes)?.assertion;
    // assert.fail is a permitted guard and earns no assertion coverage.
    if (!ASSERTION_METHODS.has(method)) return;
    if (isVacuous(method, node.arguments, scopes)) reportVacuousAssertion(node, method, report);
    else assertions.add(node);
  });
  return assertions;
}

function assertionsForCase(callback, { tests, assertions, scopes }) {
  const visited = new Set();
  const covered = new Set();
  function inspect(fn) {
    if (visited.has(fn)) return;
    visited.add(fn);
    visitAst(fn.body, node => {
      if (isFunction(node) || tests.has(node)) return false;
      if (assertions.has(node)) covered.add(node);
      if (node.type === 'CallExpression') {
        const ref = resolveReference(node.callee, scopes);
        if (ref?.fn) inspect(ref.fn);
      }
      return true;
    });
  }
  inspect(callback);
  return covered;
}

function tagsFromNames(names, prefix) {
  const pattern = new RegExp('\\[(' + prefix + '-\\d+)\\]', 'gu');
  return [...new Set(names.flatMap(name => [...name.matchAll(pattern)].map(match => match[1])))];
}

function collectCoverage(calls, kind, errors, report, includeFragments) {
  const covered = new Set();
  const cases = [...calls.tests].map(([node, { name, callback }]) => {
    const assertions = assertionsForCase(callback, calls);
    for (const assertion of assertions) covered.add(assertion);
    if (!assertions.size) {
      report('empty-test', node.loc.start, 'test("' + (name ?? '<unnamed>') + '") must include real assert.* checks.');
    }
    return {
      name: name ?? '', assertCount: assertions.size,
      ...(includeFragments && {
        assertionMethods: [...assertions].map(assertion => resolveReference(assertion.callee, calls.scopes).assertion),
      }),
    };
  });
  if (!cases.length) errors.push(kind + '.test.mjs must declare at least 1 test(...) case.');
  const testNames = cases.map(item => item.name);
  return {
    testCount: cases.length, assertCount: covered.size, testNames, cases,
    reqIds: tagsFromNames(testNames, 'REQ'), tcIds: tagsFromNames(testNames, 'TC'),
  };
}

function chunkBody(statement) {
  const expression = statement.expression;
  const call = expression?.type === 'AwaitExpression' && expression.argument;
  const fn = call?.type === 'CallExpression' && !call.arguments.length && call.callee;
  return fn?.type === 'ArrowFunctionExpression' && fn.async && !fn.params.length
    && fn.body.type === 'BlockStatement' ? fn.body : null;
}

function indexHttpChunks(ast, code) {
  const imports = ast.body.filter(item => item.type === 'ImportDeclaration');
  const wrappers = ast.body.slice(imports.length);
  const prefix = imports[0]?.specifiers[0]?.local.name.match(/^(__acceptanceImport_*)0$/u)?.[1];
  if (!prefix || !imports.every((item, index) => item.specifiers.length === 1
    && item.specifiers[0].type === 'ImportNamespaceSpecifier'
    && item.specifiers[0].local.name === prefix + index)) return [];
  if (wrappers.length < 2 || !wrappers.every(chunkBody)) return [];
  const chunks = wrappers.map((wrapper, index) => {
    const previous = wrappers[index - 1] ?? imports.at(-1);
    const gap = code.slice(previous.end, wrapper.start);
    const marker = gap.match(/^\s*\/\* taskflow-http-chunk:(\d+):((?:TC-\d+(?:,TC-\d+)*)?) \*\/\s*$/u);
    const body = chunkBody(wrapper);
    return {
      id: `http-chunk-${index + 1}`, wrapperStart: wrapper.start, wrapperEnd: wrapper.end,
      start: body.start + 1, end: body.end - 1, statements: body.body,
      tcIds: marker?.[2]?.split(',') ?? [], marked: Number(marker?.[1]) === index + 1,
      legacy: /^\s*$/u.test(gap) && body.body.some(item => item.type === 'VariableDeclaration'
        && item.kind === 'const' && item.declarations.some(({ init }) => imports.some(({ specifiers: [spec] }) =>
          (init?.object ?? init)?.name === spec.local.name))),
    };
  });
  return chunks.every(chunk => chunk.marked) || chunks.every(chunk => chunk.legacy) ? chunks : [];
}

function indexTopLevelTests(statements, scopes, tests, cases) {
  const indexed = [...tests.keys()].map((node, index) => ({ ...cases[index], offset: node.start }));
  return statements.flatMap(statement => {
    const expression = statement.expression;
    const call = expression?.type === 'AwaitExpression' ? expression.argument : expression;
    if (call?.type !== 'CallExpression') return [];
    const target = hasTestModifier(call, scopes) && call.callee.type === 'MemberExpression'
      && ['skip', 'todo', 'only'].includes(propertyName(call.callee)) ? call.callee.object : call.callee;
    if (!tests.has(call) && !['test', 'it'].includes(resolveReference(target, scopes)?.test)) return [];
    const owned = indexed.filter(item => item.offset >= statement.start && item.offset < statement.end);
    const name = getTestName(call.arguments[0], scopes) ?? '';
    const names = [name, ...owned.map(item => item.name)];
    return [{
      name, names: [...new Set(names)], start: statement.start, end: statement.end, loc: statement.loc,
      reqIds: tagsFromNames(names, 'REQ'), tcIds: tagsFromNames(names, 'TC'),
      assertCount: owned.reduce((total, item) => total + item.assertCount, 0),
      assertionMethods: owned.flatMap(item => item.assertionMethods),
      testCount: owned.length,
    }];
  });
}

function checkRequiredTags(coverage, options, errors) {
  const missing = (options.requiredTestCaseIds ?? []).filter(id => !coverage.tcIds.includes(id));
  if (missing.length) errors.push('Missing test case tags: ' + missing.map(id => '[' + id + ']').join(', '));
  if (options.requireReqTags && options.requiredReqIds?.length && !coverage.reqIds.length) {
    errors.push('Test names must include at least one [REQ-xxx] tag.');
  }
}

function emptyCoverage(errors, diagnostics = []) {
  return { ok: false, errors, diagnostics, testCount: 0, assertCount: 0, testNames: [], cases: [], reqIds: [], tcIds: [] };
}

function parseAcceptanceScript(code, kind, report) {
  try {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, ranges: true });
  } catch (error) {
    report('syntax-error', error.loc, kind + '.test.mjs syntax error: ' + error.message);
    return null;
  }
}

function reportForbiddenPatternLocations(code, diagnostics) {
  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    for (const match of code.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))) {
      const { line, column } = acorn.getLineInfo(code, match.index);
      diagnostics.push({ rule: 'forbidden-pattern', line, column: column + 1, snippet: match[0], message: reason });
    }
  }
}

function fragmentIndex(ast, code, kind, scopes, tests, cases) {
  const chunks = kind === 'http' ? indexHttpChunks(ast, code) : [];
  const index = statements => indexTopLevelTests(statements, scopes, tests, cases);
  return {
    topLevelTests: chunks.length
      ? chunks.flatMap(chunk => index(chunk.statements).map(test => ({ ...test, chunkId: chunk.id })))
      : index(ast.body),
    chunks: chunks.map(({ statements: _statements, legacy: _legacy, marked: _marked, ...chunk }) => chunk),
    imports: ast.body.filter(item => item.type === 'ImportDeclaration').map(item => code.slice(item.start, item.end)),
  };
}

export function validateAcceptanceScript(code, kind = 'http', options = {}) {
  if (typeof code !== 'string' || !code.trim()) return emptyCoverage([kind + '.test.mjs must be a non-empty string.']);
  if (Buffer.byteLength(code, 'utf8') > MAX_SCRIPT_BYTES) return emptyCoverage([kind + '.test.mjs exceeds 128 KiB limit.']);
  const errors = [];
  const diagnostics = [];
  const report = createDiagnosticReporter(code, errors, diagnostics);
  const ast = parseAcceptanceScript(code, kind, report);
  if (!ast) return { ...emptyCoverage(errors, diagnostics), syntaxError: true };
  errors.push(...FORBIDDEN_PATTERNS.filter(({ pattern }) => pattern.test(code)).map(({ reason }) => reason));
  if (options.includeFragments) reportForbiddenPatternLocations(code, diagnostics);
  if (options.forbidExports) {
    for (const node of ast.body.filter(item => item.type.startsWith('Export'))) {
      report('chunk-export', node.loc.start, 'Top-level export declarations are forbidden in chunked HTTP batches.');
    }
  }
  const scopes = indexScopes(ast);
  const tests = indexTests(ast, scopes);
  const assertions = collectAssertions(ast, scopes, report);
  const coverage = collectCoverage({ tests, assertions, scopes }, kind, errors, report, options.includeFragments);
  checkRequiredTags(coverage, options, errors);
  if (kind === 'browser' && (!/['"]desktop['"]|1280|1365/u.test(code) || !/['"]mobile['"]|390/u.test(code))) {
    errors.push('browser.test.mjs must test BOTH desktop (1280x800) and mobile (390x844) viewports.');
  }
  return {
    ok: errors.length === 0, errors, diagnostics, ...coverage,
    ...(options.includeFragments && fragmentIndex(ast, code, kind, scopes, tests, coverage.cases)),
  };
}

function checkRetainedTags(previous, current, baseline, kind) {
  for (const key of ['reqIds', 'tcIds']) {
    const missing = [...new Set([...previous[key], ...(baseline[key] ?? [])])].filter(id => !current[key].includes(id));
    if (missing.length) throw new Error('Revised ' + kind + '.test.mjs dropped covered tags: ' + missing.join(', '));
  }
}

export function assertNoScriptRelaxation(previousScript, nextScript, kind = 'http', baseline = null) {
  const prev = validateAcceptanceScript(previousScript, kind);
  const next = validateAcceptanceScript(nextScript, kind);
  if (!next.ok) throw new Error('Revised ' + kind + '.test.mjs failed validation: ' + next.errors.join(' '));
  const saved = baseline && ('minTests' in baseline || 'reqIds' in baseline || 'tcIds' in baseline)
    ? baseline
    : (suiteCoverageBaseline(baseline, kind) ?? {});
  const minTests = Math.max(saved.minTests ?? 0, prev.testCount >= 2 ? Math.ceil(prev.testCount * 0.9) : 0);
  if (next.testCount < minTests) {
    throw new Error('Revised ' + kind + '.test.mjs dropped too many test cases (' + prev.testCount + ' -> ' + next.testCount + '); test relaxation is forbidden.');
  }
  if (prev.assertCount >= 4 && next.assertCount < Math.ceil(prev.assertCount * 0.7)) {
    throw new Error('Revised ' + kind + '.test.mjs sharply reduced assertions (' + prev.assertCount + ' -> ' + next.assertCount + '); test relaxation is forbidden.');
  }
  checkRetainedTags(prev, next, saved, kind);
  return next;
}

export function suiteCoverageBaseline(baseline, kind) {
  if (!baseline) return null;
  const prefix = kind === 'http' ? 'http' : 'browser';
  return {
    reqIds: baseline[prefix + 'ReqIds'],
    tcIds: baseline[prefix + 'TcIds'],
    minTests: kind === 'http' ? baseline.minHttpTests : baseline.minBrowserTests,
  };
}

export function extendCoverageBaseline(baseline, scripts) {
  const coverage = (code, kind) => {
    const check = validateAcceptanceScript(code, kind);
    return check.ok ? check : { reqIds: [], tcIds: [], testCount: 0 };
  };
  const http = coverage(scripts?.httpTestCode, 'http');
  const browser = coverage(scripts?.browserTestCode, 'browser');
  const union = (key, ids) => [...new Set([...(baseline?.[key] ?? []), ...ids])];
  return {
    httpReqIds: union('httpReqIds', http.reqIds),
    httpTcIds: union('httpTcIds', http.tcIds),
    browserReqIds: union('browserReqIds', browser.reqIds),
    browserTcIds: union('browserTcIds', browser.tcIds),
    minHttpTests: Math.max(baseline?.minHttpTests ?? 0, Math.ceil(http.testCount * 0.9)),
    minBrowserTests: Math.max(baseline?.minBrowserTests ?? 0, Math.ceil(browser.testCount * 0.9)),
  };
}

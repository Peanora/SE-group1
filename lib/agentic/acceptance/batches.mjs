import { parse } from 'acorn';
import { extractContentTokens } from '../evidence-grounding.mjs';
import { MAX_SCRIPT_BYTES, validateAcceptanceScript } from './validation.mjs';

function routeOwner(route) {
  return route.owner ?? route.reqId ?? route.requirementId ?? String(route).match(/\[(REQ-[\w-]+)\]/u)?.[1];
}

// Untagged contracts are common in flat specs. Use lexical similarity only to
// place work, never to claim that an endpoint or a matrix row has been tested.
function scopeOwner(items) {
  const profiles = items.map(item => ({
    id: item.id,
    title: extractContentTokens(item.title),
    detail: extractContentTokens(item.description),
  }));
  return (explicit, text) => {
    if (explicit && items.some(item => item.id === explicit)) return explicit;
    const terms = extractContentTokens(text);
    let best = items[0].id;
    let highest = 0;
    for (const { id, title, detail } of profiles) {
      let score = 0;
      for (const term of terms) score += 2 * Number(title.has(term)) + Number(detail.has(term));
      if (score > highest) { best = id; highest = score; }
    }
    return best;
  };
}

function assignHttpScope(requirements, routes, rows, owner, clauses = []) {
  const items = requirements.length ? requirements : [{ id: null }];
  const target = scopeOwner(items);
  const scopes = new Map(items.map(({ id }) => [id, { id, routes: [], rows: [], clauses: [] }]));
  const seen = new Set();
  for (const route of routes) {
    const text = typeof route === 'string' ? route.trim() : JSON.stringify(route);
    if (seen.has(text)) continue;
    seen.add(text);
    scopes.get(target(routeOwner(route), text)).routes.push(route);
  }
  for (const row of rows) {
    const id = target(owner(row.reqId ?? row.requirementId), [row.dimension, row.scenario, row.expectedResult].join(' '));
    scopes.get(id).rows.push(row);
  }
  for (const clause of Array.isArray(clauses) ? clauses : []) scopes.get(target(clause.reqId, clause.text)).clauses.push(clause);
  return [...scopes.values()];
}

function httpBatches(scopes, nativeAgent = false) {
  const groups = [];
  const hasClauses = scopes.some(scope => scope.clauses.length);
  const maxIds = nativeAgent ? 8 : 4;
  const maxRoutes = nativeAgent ? 12 : 6;
  const maxRows = nativeAgent ? 14 : 6;
  for (const { id, routes, rows, clauses } of scopes) {
    let batch = groups.at(-1);
    if (!batch || batch.ids.length >= maxIds || batch.routes.length + routes.length > maxRoutes || batch.rows.length + rows.length > maxRows) {
      batch = { kind: 'http', ids: [], routes: [], rows: [] };
      if (hasClauses) batch.clauses = [];
      groups.push(batch);
    }
    if (id) batch.ids.push(id);
    batch.routes.push(...routes);
    batch.rows.push(...rows);
    batch.clauses?.push(...clauses);
  }
  return groups;
}

function nfrOwners(spec) {
  return new Map(spec?.nonFunctionalRequirements?.map(nfr => [nfr.id, nfr.owner]));
}

function browserBatch(requirements, rows, journeys, owner) {
  const related = new Set([...rows.map(row => owner(row.reqId)), ...journeys.flatMap(flow => flow.reqIds ?? [])]);
  const selected = requirements.filter(item => related.has(item.id));
  const ids = (selected.length ? selected : requirements).map(item => item.id);
  // Preserve the business cases in older plans without mutating the approved matrix.
  return { kind: 'browser', ids, rows: rows.map(row => ({ ...row, viewport: 'desktop' })), journeys, viewports: ['desktop'] };
}

function partitionMatrixRows(rows) {
  return {
    api: rows.filter(row => !row.viewport || row.viewport === 'api'),
    ui: rows.filter(row => row.viewport && row.viewport !== 'api'),
  };
}

function resolveSpecPlanInputs(spec, requirementCoverage) {
  const { requirements: raw = [], sliceOutline, apiRoutes = [], persistenceRequired } = spec ?? {};
  return {
    requirements: raw.filter(item => item.id),
    routes: sliceOutline?.routes?.length ? sliceOutline.routes : apiRoutes,
    journeys: sliceOutline?.journeys ?? [],
    clauses: (requirementCoverage ?? spec?.sourceCoverage)?.uncoveredClauses,
    persistenceRequired: Boolean(persistenceRequired),
  };
}

export function planScriptBatches({ spec, testPlan, requirementCoverage, nativeAgent = false }) {
  const { requirements, routes, journeys, clauses, persistenceRequired } = resolveSpecPlanInputs(spec, requirementCoverage);
  const { api, ui } = partitionMatrixRows(testPlan?.testMatrix ?? []);
  const owners = nfrOwners(spec);
  const owner = id => owners.get(id) ?? id;
  const groups = httpBatches(assignHttpScope(requirements, routes, api, owner, clauses), nativeAgent);
  if (persistenceRequired) groups.at(-1).persistence = true;
  return [...groups, browserBatch(requirements, ui, journeys, owner)];
}

function halves(items) {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

function splitRequirements(batch, spec) {
  const owners = nfrOwners(spec);
  const items = batch.ids.map(id => spec?.requirements?.find(item => item.id === id) ?? { id });
  const scopes = assignHttpScope(items, batch.routes, batch.rows, id => owners.get(id) ?? id, batch.clauses);
  return halves(scopes).map(group => ({
    ...batch, ids: group.map(item => item.id),
    routes: group.flatMap(item => item.routes),
    rows: group.flatMap(item => item.rows),
    clauses: group.flatMap(item => item.clauses),
  }));
}

export function splitScriptBatch(batch, spec) {
  if (batch.kind !== 'http') throw new Error('Only the HTTP generator accepts script batches.');
  let children;
  if (batch.ids.length > 1) children = splitRequirements(batch, spec);
  else {
    if (batch.rows.length < 2 && batch.routes.length < 2 && !(batch.clauses?.length >= 2)) return [];
    const rows = halves(batch.rows), routes = halves(batch.routes), clauses = halves(batch.clauses ?? []);
    children = rows.map((part, i) => ({ ...batch, partial: true, rows: part, routes: routes[i], clauses: clauses[i] }));
  }
  delete children[0].persistence;
  return children;
}

const parseModule = code => parse(code, { ecmaVersion: 'latest', sourceType: 'module' });

function invalidReadPayload(call, requestNames) {
  if (call.callee.type !== 'Identifier' || !requestNames.has(call.callee.name)) return false;
  const options = call.arguments[1];
  if (options?.type !== 'ObjectExpression' || options.properties.some(p => p.type === 'SpreadElement' || p.computed)) return false;
  const props = new Map(options.properties.map(p => [p.key.name ?? p.key.value, p.value]));
  const method = props.get('method');
  if (method && (method.type !== 'Literal' || !/^(?:get|head)$/iu.test(method.value))) return false;
  const body = props.get('body');
  return body && ['ObjectExpression', 'ArrayExpression', 'Literal', 'TemplateLiteral'].includes(body.type);
}

function checkReadPayloads(tree) {
  const requestNames = new Set(tree.body
    .filter(n => n.type === 'ImportDeclaration' && n.source.value === './harness.mjs')
    .flatMap(n => n.specifiers.filter(s => s.imported?.name === 'requestJson').map(s => s.local.name)));
  const stack = [tree];
  while (stack.length && requestNames.size) {
    const node = stack.pop();
    if (node.type === 'CallExpression' && invalidReadPayload(node, requestNames)) {
      const error = new Error('GET/HEAD cannot send a body, even {}. Use query parameters. Keep all test cases, coverage tags and assertions.');
      error.code = 'READ_REQUEST_PAYLOAD';
      throw error;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) stack.push(...value.filter(n => n?.type));
      else if (value?.type) stack.push(value);
    }
  }
}

export function checkScriptPart(code, batch, { restored = false } = {}) {
  if (Buffer.byteLength(code) > MAX_SCRIPT_BYTES) throw new Error('HTTP batch exceeds 128 KiB. Use shared helpers without reducing coverage.');
  const tree = parseModule(code);
  if (batch.kind !== 'http') throw new Error('Browser scripts must be provided by Playwright.');
  const check = validateAcceptanceScript(code, 'http');
  if (!check.ok) throw new Error(check.errors.join(' '));
  if (!restored) checkReadPayloads(tree);
  if (tree.body.some(node => node.type.startsWith('Export'))) throw new Error('Tests must not export symbols.');
  if (tree.body.some(node => node.type === 'ImportDeclaration'
    && node.specifiers.some(item => item.imported?.name === 'openPage'))) {
    throw new Error('Generate HTTP tests only. Do not import openPage.');
  }
  return { tree, names: check.names.filter(Boolean) };
}

function isolatedTest(node) {
  const call = node.expression;
  if (call?.type !== 'CallExpression' || call.callee.name !== 'test' || call.arguments.length !== 2) return false;
  const [name, fn] = call.arguments;
  if (typeof name.value !== 'string' || !fn.async || fn.params.length) return false;
  const first = fn.body.body?.[0]?.expression;
  return first?.type === 'AwaitExpression' && first.argument.type === 'CallExpression'
    && first.argument.callee.name === 'resetApp' && first.argument.arguments.length === 0;
}

// Only fresh, validated drafts qualify. Identical titles alone say nothing
// about coverage. Require the same imports, exact test source (tags included)
// and a new app per case. Leave modules with helpers or shared state intact.
export function compactHttpDraft(code, tree, seen) {
  const imports = tree.body.filter(n => n.type === 'ImportDeclaration');
  const tests = tree.body.filter(n => n.type !== 'ImportDeclaration');
  const resets = imports.some(n => n.source.value === './harness.mjs'
    && n.specifiers.some(s => s.imported?.name === 'resetApp' && s.local.name === 'resetApp'));
  if (!resets || !tests.every(isolatedTest)) return code;
  const source = node => code.slice(node.start, node.end);
  const context = JSON.stringify(imports.map(source));
  if (!seen.has(context)) seen.set(context, new Set());
  const authored = seen.get(context);
  const duplicates = [];
  for (const node of tests) {
    const key = source(node);
    if (authored.has(key)) duplicates.push(node);
    else authored.add(key);
  }
  // Keep every batch independently valid for targeted repairs.
  if (duplicates.length === tests.length) return code;
  for (const node of duplicates.reverse()) code = code.slice(0, node.start) + code.slice(node.end);
  return code;
}

// Each group is a complete ESM script. Scope its helpers locally and share only
// imported modules, so identical names (e.g. login, setup) cannot collide.
function localModule(code, namespaces, prefix) {
  const statements = [];
  for (const node of parseModule(code).body) {
    if (node.type !== 'ImportDeclaration') {
      statements.push(code.slice(node.start, node.end));
      continue;
    }
    const source = node.source.value;
    if (!namespaces.has(source)) namespaces.set(source, prefix + namespaces.size);
    const namespace = namespaces.get(source);
    for (const item of node.specifiers) {
      const name = item.imported?.name ?? item.imported?.value ?? 'default';
      const value = item.type === 'ImportNamespaceSpecifier' ? namespace : namespace + '[' + JSON.stringify(name) + ']';
      statements.push('const ' + item.local.name + ' = ' + value + ';');
    }
  }
  return ['await (async () => {', ...statements, '})();'].join('\n');
}

export function mergeScriptParts(parts) {
  if (parts.length === 1) return parts[0];
  const namespaces = new Map();
  let prefix = '__tfImport';
  while (parts.some(code => code.includes(prefix))) prefix += '_';
  const blocks = parts.map(code => localModule(code, namespaces, prefix));
  const imports = [...namespaces].map(([source, name]) => 'import * as ' + name + ' from ' + JSON.stringify(source) + ';');
  const merged = [...imports, ...blocks, ''].join('\n');
  parseModule(merged);
  return merged;
}

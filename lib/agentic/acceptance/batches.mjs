import { parse } from 'acorn';
import { validateAcceptanceScript } from './validation.mjs';

function routeOwner(route) {
  return route.owner ?? route.reqId ?? String(route).match(/\[(REQ-[\w-]+)\]/u)?.[1];
}

function httpBatches(requirements, routes, rows, owner) {
  const items = requirements.length ? requirements : [{ id: null }];
  const ids = new Set(items.map(item => item.id));
  const target = id => ids.has(id) ? id : items[0].id;
  const groups = [];
  for (const item of items) {
    const assigned = routes.filter(route => target(routeOwner(route)) === item.id);
    const checks = rows.filter(row => target(owner(row.reqId)) === item.id);
    let batch = groups.at(-1);
    if (!batch || batch.ids.length >= 4 || batch.routes.length + assigned.length > 6 || batch.rows.length + checks.length > 6) {
      batch = { kind: 'http', ids: [], routes: [], rows: [] };
      groups.push(batch);
    }
    if (item.id) batch.ids.push(item.id);
    batch.routes.push(...assigned);
    batch.rows.push(...checks);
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
  return { kind: 'browser', ids, rows, journeys, viewports: ['desktop', 'mobile'] };
}

export function planScriptBatches({ spec, testPlan }) {
  const { requirements: raw = [], sliceOutline, apiRoutes = [], persistenceRequired } = spec ?? {};
  const requirements = raw.filter(item => item.id);
  const routes = sliceOutline?.routes?.length ? sliceOutline.routes : apiRoutes;
  const rows = testPlan?.testMatrix ?? [];
  const owners = nfrOwners(spec);
  const owner = id => owners.get(id) ?? id;
  const api = rows.filter(row => !row.viewport || row.viewport === 'api');
  const ui = rows.filter(row => row.viewport && row.viewport !== 'api');
  const journeys = sliceOutline?.journeys ?? [];
  const groups = httpBatches(requirements, routes, api, owner);
  if (persistenceRequired) groups.at(-1).persistence = true;
  return [...groups, browserBatch(requirements, ui, journeys, owner)];
}

function halves(items) {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

export function splitScriptBatch(batch, spec) {
  if (batch.kind === 'browser') {
    if (batch.viewports.length > 1) {
      return batch.viewports.map(viewport => ({
        ...batch, viewports: [viewport], rows: batch.rows.filter(row => row.viewport === viewport),
      }));
    }
    if (batch.journeys.length > 1) return halves(batch.journeys).map(journeys => ({ ...batch, journeys }));
  } else if (batch.ids.length > 1) {
    const owners = nfrOwners(spec);
    const target = id => batch.ids.includes(id) ? id : batch.ids[0];
    return halves(batch.ids).map(ids => ({
      ...batch, ids,
      routes: batch.routes.filter(route => ids.includes(target(routeOwner(route)))),
      rows: batch.rows.filter(row => ids.includes(target(owners.get(row.reqId) ?? row.reqId))),
    }));
  }
  if (batch.rows.length > 1) return halves(batch.rows).map(rows => ({ ...batch, rows }));
  if (batch.routes?.length > 1) return halves(batch.routes).map(routes => ({ ...batch, routes }));
  return [];
}

const parseModule = code => parse(code, { ecmaVersion: 'latest', sourceType: 'module' });

export function checkScriptPart(code, batch) {
  const tree = parseModule(code);
  const separateScreen = batch.viewports?.length === 1;
  // Check the common restrictions on a single viewport. The assembled browser
  // module must still meet the original two-viewport validation before execution.
  const check = validateAcceptanceScript(code, separateScreen ? 'http' : batch.kind);
  if (!check.ok) throw new Error(check.errors.join(' '));
  if (separateScreen && !code.includes(batch.viewports[0])) throw new Error('Missing viewport: ' + batch.viewports[0]);
  if (tree.body.some(node => node.type.startsWith('Export'))) throw new Error('Tests must not export symbols.');
  if (batch.kind === 'http' && tree.body.some(node => node.type === 'ImportDeclaration'
    && node.specifiers.some(item => item.imported?.name === 'openPage'))) {
    throw new Error('Generate HTTP tests only. Do not import openPage.');
  }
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

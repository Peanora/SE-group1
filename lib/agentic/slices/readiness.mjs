import { matchesApiPath } from '../api-contract.mjs';

const operations = /(?:^|[^\w])(?:\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(\/api\/[\w./:%{}-]+)/giu;
const key = route => route.method + ' ' + route.path;

function inferSingleOperation(routes, goal, spec, row) {
  const owner = goal.owner ?? goal.id;
  const local = routes.filter(op => op.owner === owner);
  if (local.length === 1) return local[0];
  // A reporting/filtering increment may only consume already frozen APIs.
  const ownerIndex = spec.requirements.findIndex(req => req.id === owner);
  const future = ownerIndex >= 0 && spec.requirements.slice(ownerIndex + 1)
    .some(req => routes.some(route => route.owner === req.id));
  if (future) throw new Error('Identify which approved HTTP operation(s) this API scenario exercises: ' + row.scenario);
  return null;
}

// The owner answers "what does this prove?". Dependencies answer "when can
// this be run?". Only the approved API index can supply a dependency.
export function bindOperations(row, goal, spec) {
  if (spec.sliceOutline?.version !== 2) return {};
  const routes = spec.sliceOutline.routes;
  const selected = new Set();
  const supplied = row.operations ?? [];
  if (!Array.isArray(supplied)) throw new Error('operations must be an array of planned HTTP operations');
  for (const ref of supplied) {
    const route = routes.find(op => op.id === ref || key(op) === ref);
    if (!route) throw new Error('Operation is outside the approved outline: ' + ref);
    selected.add(route.id);
  }
  const text = row.scenario + '\n' + row.expectedResult;
  for (const [, method, path] of text.matchAll(operations)) {
    const matches = routes.filter(op => (!method || method.toUpperCase() === op.method)
      && matchesApiPath(op.path, path.replace(/\.$/u, '')));
    if (matches.length === 1) selected.add(matches[0].id);
  }
  if (row.viewport === 'api' && routes.length && !selected.size) {
    const inferred = inferSingleOperation(routes, goal, spec, row);
    if (inferred) selected.add(inferred.id);
  }
  if (!selected.size) return {};
  const dependencies = routes.filter(route => selected.has(route.id));
  return {
    operations: dependencies.map(key),
    waitFor: [...new Set(dependencies.map(route => route.owner))],
  };
}

export function caseDependencies(row) {
  if (!row.operations?.length) return {};
  return { operations: row.operations, waitFor: row.waitFor };
}

export function checkPlannedExecution(ctx, units) {
  if (ctx.specResult.spec.sliceOutline?.version !== 2) return;
  const executed = units.flatMap(unit => [...unit.api.map(row => row.id), ...unit.browserIds]);
  const actual = new Set(executed);
  if (actual.size !== executed.length) throw new Error('Duplicate independent test case across slices');
  const missing = ctx.testCases.filter(item => (item.layer === 'api' ? ctx.runApiTest : ctx.runE2eTest)
    && !actual.has(item.id));
  if (missing.length) throw new Error('Approved tests never executed: ' + missing.map(item => item.id).join(', '));
}

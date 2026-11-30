import { copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { inspectVerificationTasks, normalizeVerificationTaskScopes } from './verification-task-scopes.mjs';
import { verifiedDragResultId } from './verification-obligations.mjs';
import { missingStagedHttpRequirements } from './staged-http-verification.mjs';
import { browserLayoutRoles } from './engineering-browser-readiness.mjs';

const browserResultOps = new Set(['visible', 'text', 'value', 'count', 'fitsViewport', 'createWithDelayedLoad']);
const pathname = path => path?.split('?')[0];
const hasAssertions = request => Array.isArray(request?.assertions) && request.assertions.length > 0;
const hasHttpResult = step => step?.type === 'request' && hasAssertions(step.request)
  || step?.type === 'concurrent' && Array.isArray(step.requests) && step.requests.length === 2 && step.requests.every(hasAssertions);

function firstAssertions(steps, accepts, covers = () => true) {
  const selected = new Map();
  for (const step of steps) {
    if (!accepts(step) || typeof step.id !== 'string' || !Array.isArray(step.requirementIds)) continue;
    for (const requirementId of step.requirementIds) {
      if (!selected.has(requirementId) && covers(step, requirementId)) selected.set(requirementId, step.id);
    }
  }
  return selected;
}

function approvedView(page, views) {
  if (!page) return null;
  const exact = views.find(view => view.path === page);
  if (exact) return exact;
  const actual = page.split('/');
  const matching = views.filter(view => {
    const expected = view.path.split('/');
    return actual.length === expected.length && expected.every((part, index) => part === actual[index]
      || part.startsWith(':') && actual[index].length > 0);
  });
  return matching.length === 1 ? matching[0] : null;
}

function htmlPaths(page) {
  if (!page) return [];
  if (page === '/') return ['public/index.html'];
  if (page.endsWith('.html')) return [`public${page}`];
  const base = `public${page.replace(/\/$/u, '')}`;
  return [`${base}.html`, `${base}/index.html`];
}

function browserCandidates(browser, engineeringContract, knownFiles) {
  const steps = browser?.steps ?? [], bySession = new Map(), candidates = [];
  const drag = new Map(steps.filter(step => step.op === 'drag').flatMap(step => step.requirementIds
    .map(id => [id, verifiedDragResultId(browser, id)])));
  const layout = new Set(steps.filter(step => step.op === 'fitsViewport').flatMap(step => step.requirementIds));
  for (const step of steps) {
    if (!bySession.has(step.session)) bySession.set(step.session, { page: null, prefix: new Set() });
    const session = bySession.get(step.session);
    if (step.op === 'goto') {
      session.page = pathname(step.expectedPath ?? step.path);
      session.prefix.add(pathname(step.path));
      session.prefix.add(session.page);
    }
    if (!browserResultOps.has(step.op)) continue;
    const isolated = step.op === 'createWithDelayedLoad';
    const page = isolated ? pathname(step.path) : session.page;
    const view = engineeringContract ? approvedView(page, engineeringContract.views) : null;
    const testIds = isolated ? [step.inputTestId, step.submitTestId, step.listTestId, step.countTestId] : [step.testId];
    if (engineeringContract && (!view || !testIds.every(id => view.selectors.some(selector =>
      selector.testId === id && (step.op !== 'fitsViewport' || browserLayoutRoles.has(selector.role)))))) continue;
    const requirementIds = step.requirementIds.filter(id => (!drag.has(id) || drag.get(id) === step.id)
      && (!layout.has(id) || step.op === 'fitsViewport') && (!view || view.requirementIds.includes(id)));
    if (!requirementIds.length) continue;
    const pageFiles = [...(isolated ? [page] : session.prefix)].map(path => htmlPaths(path).filter(file => knownFiles.has(file))).filter(paths => paths.length);
    candidates.push({ id: step.id, requirementIds, pageFiles });
  }
  return candidates;
}

function taskFiles(task, byTaskId) {
  const pending = [task.id], seen = new Set(), files = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const owner = byTaskId.get(id);
    owner.writePaths.forEach(path => files.add(path));
    pending.push(...owner.dependsOn);
  }
  return files;
}

/** Infer structural coverage from inspected steps. Scope inference does not witness behavior. */
export function planVerificationTaskScopes({ proposal, tasks, requirements, engineeringContract }) {
  const definition = copyBrowserScenarioData(proposal);
  const taskSet = inspectVerificationTasks(tasks, requirements);
  const steps = definition.steps ?? [], browser = definition.browser;
  const http = firstAssertions(steps, hasHttpResult, (step, id) => !engineeringContract
    || !missingStagedHttpRequirements({ steps: [step] }, [id], engineeringContract).length);
  const byTaskId = new Map(taskSet.tasks.map(task => [task.id, task]));
  const web = browserCandidates(browser, engineeringContract, new Set(taskSet.tasks.flatMap(task => task.writePaths)));
  const artifacts = new Map();
  for (const step of steps.filter(item => item.type === 'artifact')) {
    for (const requirementId of step.requirementIds) {
      if (!artifacts.has(requirementId)) artifacts.set(requirementId, []);
      artifacts.get(requirementId).push(step.id);
    }
  }
  const missing = [];
  function select(task, lookup, modality) {
    const stepIds = new Set();
    for (const requirementId of task.requirementIds) {
      if (artifacts.has(requirementId)) continue;
      const selected = lookup(requirementId);
      if (selected === undefined) missing.push({ taskId: task.id, requirementId, modality });
      else stepIds.add(selected);
    }
    return [...stepIds];
  }
  const scopes = taskSet.tasks.map(task => {
    const availableFiles = taskFiles(task, byTaskId);
    const eligible = web.filter(candidate => candidate.pageFiles.every(paths => paths.some(file => availableFiles.has(file))));
    const httpStepIds = select(task, id => http.get(id), 'http');
    const browserStepIds = select(task, id => eligible.find(candidate => candidate.requirementIds.includes(id))?.id, 'browser');
    const repositoryProofs = task.requirementIds.flatMap(id => artifacts.get(id) ?? []);
    if (repositoryProofs.length) {
      // Artifact-only integration still runs the joint application smoke and the full final manifest.
      if (!httpStepIds.length && http.size) httpStepIds.push(http.values().next().value);
      if (!browserStepIds.length && eligible.length) browserStepIds.push(eligible[0].id);
      httpStepIds.push(...repositoryProofs);
    }
    return { taskId: task.id, httpStepIds, browserStepIds };
  });
  if (missing.length) return { taskScopes: null, missing };
  const { taskScopes } = normalizeVerificationTaskScopes({ taskScopes: scopes, tasks: taskSet.tasks, steps, browser, requirements });
  return { taskScopes, missing };
}

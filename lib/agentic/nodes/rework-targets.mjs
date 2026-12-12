import { computeDownstreamTaskIds } from '../coder/task-ledger.mjs';
import { isImplementationFile, verifyIssueEvidence } from '../review/evidence.mjs';

function normalizePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/$/u, '');
}

function ownsPath(writePath, affectedPath) {
  const path = normalizePath(writePath);
  return affectedPath === path || affectedPath.startsWith(`${path}/`);
}

function selectorReferences(text, faultTarget) {
  const directSelector = faultTarget?.trim().match(/^[#.][\w-]+$/u)?.[0];
  const selectors = Array.from(text.matchAll(/(?:locator|selector)\s*\(?\s*[:=]?\s*["'`]([#.][\w-]+)["'`]/gu), match => match[1]);
  if (directSelector) selectors.push(directSelector);
  return {
    testIds: [...text.matchAll(/(?:getByTestId\(\s*["'`]|data-testid\s*=\s*["'`]?)([\w-]+)/gu)].map(match => match[1]),
    selectors,
  };
}

function getFailureReferences(failures, files, faultTarget) {
  const detail = [...failures.map(({ name, message, stack }) => [name, message, stack].join('\n')), faultTarget].join('\n');
  const tokens = new Set(detail.replaceAll('\\', '/').match(/[\w./-]+/gu) ?? []);
  return {
    paths: files.filter(file => [...tokens].some(token => token === file || token.endsWith(`/${file}`))),
    routes: [...tokens].filter(token => token.length > 1 && token.startsWith('/') && !token.startsWith('//')),
    ...selectorReferences(detail, faultTarget),
  };
}

function fileContainsRoute(content, route) {
  return ['"', "'", '`'].some(quote => content.includes(`${quote}${route}${quote}`));
}

function fileContainsSelector(file, { testIds, selectors }) {
  if (!file.path.startsWith('public/')) return false;
  const attributes = [...file.content.matchAll(/(?:^|[\s<])(data-testid|id|class)\s*=\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))/gu)];
  return attributes.some(([, attribute, doubleQuoted, singleQuoted, unquoted]) => {
    const value = doubleQuoted ?? singleQuoted ?? unquoted;
    if (attribute === 'data-testid') return testIds.includes(value);
    if (attribute === 'id') return selectors.includes(`#${value}`);
    return value.split(/\s+/u).some(name => selectors.includes(`.${name}`));
  });
}

function resolveSuiteTargets(tasks, candidateFiles, routedBy, failures, triage) {
  const plannedPaths = tasks.flatMap(task => task.writePaths ?? []);
  const references = getFailureReferences(failures, [...plannedPaths, ...candidateFiles.map(file => file.path)], triage?.faultTarget);
  const evidencePath = triage?.evidence?.status === 'verified' && triage.evidence.path;
  const { paths, routes } = references;
  const selectorPaths = candidateFiles.filter(file => fileContainsSelector(file, references)).map(file => file.path);
  if (evidencePath && candidateFiles.some(file => file.path === evidencePath)) {
    return { paths: [evidencePath, ...selectorPaths], tasks: [] };
  }
  if (paths.length) return { paths, tasks: [] };
  if (selectorPaths.length) return { paths: selectorPaths, tasks: [] };
  const pathMatches = candidateFiles
    .filter(file => routes.some(route => fileContainsRoute(file.content, route)))
    .map(file => file.path);
  if (pathMatches.length) return { paths: pathMatches, tasks: [] };

  const routeTasks = tasks.filter(task => {
    const description = [task.title, task.description, ...(task.acceptance ?? [])].join(' ');
    return routes.some(route => description.includes(route));
  });
  if (routeTasks.length) return { paths: routeTasks.flatMap(task => task.writePaths), tasks: routeTasks };

  const domain = routedBy === 'api_test' ? /^src\//u : /^public\//u;
  return {
    paths: [...plannedPaths, ...candidateFiles.map(file => file.path)].filter(file => domain.test(file)),
    tasks: [],
  };
}

export function resolveReworkTargets(ctx, routedBy, issues, triage = null) {
  const tasks = ctx.taskPlan?.tasks ?? [];
  const candidateFiles = ctx.lastCoding.files;
  const knownPaths = [...candidateFiles.map(file => file.path), ...tasks.flatMap(task => task.writePaths ?? [])];
  const targets = routedBy === 'review'
    ? { paths: issues.flatMap(issue => [issue.target, issue.evidence?.path]).map(normalizePath).filter(Boolean), tasks: [] }
    : resolveSuiteTargets(tasks, candidateFiles, routedBy, issues, triage);
  const affectedFiles = [...new Set(targets.paths)].filter(file => knownPaths.some(path => ownsPath(path, file))).sort();
  const affectedTaskIds = tasks
    .filter(task => targets.tasks.includes(task) || task.writePaths?.some(path => affectedFiles.some(file => ownsPath(path, file))))
    .map(task => task.id);
  return { affectedTaskIds, affectedFiles };
}

// Writes only go to the responsible tasks. Transitive consumers are retested,
// never added to the write allowlist simply because they depend on the change.
export function reworkScope(tasks, feedback) {
  const paths = feedback.affectedFiles ?? [];
  const owners = tasks.filter(t => feedback.affectedTaskIds?.includes(t.id)
    && t.writePaths?.some(p => paths.some(file => ownsPath(p, file))));
  // Shared entry files cannot implicitly unlock every co-owner's private files.
  const allowedWritePaths = [...new Set(paths.flatMap(file => {
    const matches = owners.filter(t => t.writePaths.some(p => ownsPath(p, file)));
    return matches.length > 1 ? [file] : matches[0]?.writePaths ?? [];
  }))];
  if (!allowedWritePaths.length || paths.some(file => !allowedWritePaths.some(p => ownsPath(p, file)))) {
    throw new Error('Rework scope conflict: no verified owner for the affected files.');
  }
  const ids = owners.map(t => t.id);
  return { allowedWritePaths, retestTaskIds: [...ids, ...computeDownstreamTaskIds(tasks, ids)] };
}

function relocateItemEvidence(evidence, files) {
  const verified = verifyIssueEvidence(evidence, files);
  if (verified.status === 'verified' || !evidence?.quote) return verified;
  const lines = files.find(file => file.path === evidence.path)?.content.split(/\r?\n/u) ?? [];
  const span = evidence.quote.split('\n').length;
  const matches = lines.flatMap((_, index) =>
    lines.slice(index, index + span).join('\n') === evidence.quote ? [index + 1] : []);
  if (matches.length !== 1) return verified;
  return verifyIssueEvidence({ ...evidence, startLine: matches[0], endLine: matches[0] + span - 1 }, files);
}

export function resolveReviewItemScope(ctx, item) {
  const files = ctx.lastCoding.files.filter(isImplementationFile);
  const verified = relocateItemEvidence(item.evidence, files);
  if (verified.status !== 'verified') return { reason: 'stale_evidence' };
  const tasks = ctx.taskPlan?.tasks ?? [];
  const owner = tasks.find(task => task.writePaths?.some(path => ownsPath(path, verified.path)));
  const target = normalizePath(item.target);
  const targetExists = files.some(file => file.path === target);
  const sameOwnerTarget = targetExists && Boolean(owner?.writePaths?.some(path => ownsPath(path, target)));
  if (!owner || (targetExists && target !== verified.path && !sameOwnerTarget)) return { reason: 'scope_conflict' };
  const allowedWritePaths = sameOwnerTarget ? [...new Set([verified.path, target])] : [verified.path];
  return { allowedWritePaths, evidence: verified, taskId: owner.id };
}

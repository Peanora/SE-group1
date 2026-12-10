function normalizePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/$/u, '');
}

function ownsPath(writePath, affectedPath) {
  const path = normalizePath(writePath);
  return affectedPath === path || affectedPath.startsWith(`${path}/`);
}

function getFailureReferences(failures, files) {
  const text = failures.map(({ name, message, stack }) => [name, message, stack].join('\n')).join('\n');
  const tokens = new Set(text.replaceAll('\\', '/').match(/[\w./-]+/gu) ?? []);
  return {
    paths: files.filter(file => tokens.has(file) || tokens.has(`./${file}`)),
    routes: [...tokens].filter(token => token.length > 1 && token.startsWith('/') && !token.startsWith('//')),
  };
}

function fileContainsRoute(content, route) {
  return ['"', "'", '`'].some(quote => content.includes(`${quote}${route}${quote}`));
}

function resolveSuiteTargets(tasks, candidateFiles, routedBy, failures) {
  const plannedPaths = tasks.flatMap(task => task.writePaths ?? []);
  const { paths, routes } = getFailureReferences(failures, [...plannedPaths, ...candidateFiles.map(file => file.path)]);
  if (paths.length) return { paths, tasks: [] };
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

export function resolveReworkTargets(ctx, routedBy, issues) {
  const tasks = ctx.taskPlan?.tasks ?? [];
  const candidateFiles = ctx.lastCoding.files;
  const knownPaths = [...candidateFiles.map(file => file.path), ...tasks.flatMap(task => task.writePaths ?? [])];
  const targets = routedBy === 'review'
    ? { paths: issues.flatMap(issue => [issue.target, issue.evidence?.path]).map(normalizePath).filter(Boolean), tasks: [] }
    : resolveSuiteTargets(tasks, candidateFiles, routedBy, issues);
  const affectedFiles = [...new Set(targets.paths)].filter(file => knownPaths.some(path => ownsPath(path, file))).sort();
  const affectedTaskIds = tasks
    .filter(task => targets.tasks.includes(task) || task.writePaths?.some(path => affectedFiles.some(file => ownsPath(path, file))))
    .map(task => task.id);
  return { affectedTaskIds, affectedFiles };
}

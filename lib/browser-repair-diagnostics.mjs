import { parse } from 'acorn';

const routePath = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u;
const readsOnly = new Set(['goto', 'visible', 'count', 'text', 'value', 'fitsViewport']);
const cleanMember = (node, object, property) => node?.type === 'MemberExpression' && !node.computed
  && node.object.type === 'Identifier' && node.object.name === object && node.property.name === property;

function syntaxNodes(root) {
  const pending = [root], result = [];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node.type !== 'string') continue;
    result.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) pending.push(...value);
      else if (value && typeof value === 'object') pending.push(value);
    }
  }
  return result;
}

function startupCalls(program, declarations) {
  const visited = new Set(), visitedFunctions = new Set(), pending = [program], calls = [];
  const schedule = node => {
    const callable = node?.type === 'Identifier' ? declarations.get(node.name) : node;
    if (!callable || !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(callable.type)
      || visitedFunctions.has(callable)) return;
    visitedFunctions.add(callable); pending.push(callable.body);
  };
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node.type !== 'string' || visited.has(node) || /Function/u.test(node.type)) continue;
    visited.add(node);
    if (node.type === 'CallExpression') {
      calls.push(node);
      schedule(node.callee);
      const name = node.callee.property?.name;
      if (cleanMember(node.callee, 'document', 'addEventListener') && node.arguments[0]?.value === 'DOMContentLoaded'
        || cleanMember(node.callee, 'window', 'addEventListener') && node.arguments[0]?.value === 'load') {
        schedule(node.arguments[1]);
      } else if (['then', 'catch', 'finally'].includes(name) && !node.callee.computed) node.arguments.forEach(schedule);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) pending.push(...value);
      else if (value && typeof value === 'object') pending.push(value);
    }
  }
  return calls;
}

function scriptRequestPositions(script, candidateRoutes) {
  let program;
  try {
    program = parse(script.content, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch { return []; }
  const isFetch = node => node?.type === 'Identifier' && node.name === 'fetch' || cleanMember(node, 'window', 'fetch');
  const wrappers = new Map(), declarations = new Map(), ambiguous = new Set();
  for (const node of syntaxNodes(program)) {
    if (node.type !== 'FunctionDeclaration' || !node.id) continue;
    const { name } = node.id;
    if (declarations.has(name)) ambiguous.add(name);
    declarations.set(name, node);
    const parameters = node.params.map(param => param.type === 'AssignmentPattern' ? param.left : param);
    const fetch = syntaxNodes(node.body).find(child => child.type === 'CallExpression' && isFetch(child.callee)
      && child.arguments[0]?.type === 'Identifier' && parameters.some(param => param.name === child.arguments[0].name));
    if (fetch) wrappers.set(name, parameters.findIndex(param => param.name === fetch.arguments[0].name));
  }
  for (const name of ambiguous) { declarations.delete(name); wrappers.delete(name); }
  return startupCalls(program, declarations).flatMap(node => {
    const index = isFetch(node.callee) ? 0 : node.callee.type === 'Identifier' ? wrappers.get(node.callee.name) : undefined;
    const argument = index === undefined ? null : node.arguments[index];
    if (argument?.type !== 'Literal' || !candidateRoutes.has(argument.value)) return [];
    // A literal mutating HTTP method is not evidence of a startup read.
    if (index > 0 && node.arguments[0]?.value !== 'GET') return [];
    const options = node.arguments[index + 1];
    if (options !== undefined) {
      if (options.type !== 'ObjectExpression' || options.properties.some(prop => prop.type !== 'Property' || prop.computed)) return [];
      const method = options.properties.find(prop => (prop.key.name ?? prop.key.value) === 'method');
      if (method && method.value.value !== 'GET') return [];
    }
    return [{ file: script.path, line: argument.loc.start.line, path: argument.value }];
  }).sort((left, right) => left.line - right.line);
}

function declaredReadOwner(task, route, parentDefinition) {
  if (!(task.writePaths ?? task.suggestedFiles ?? []).some(file => /^src\/.+\.[cm]?js$/u.test(file))) return false;
  const scope = parentDefinition.taskScopes?.find(item => item.taskId === task.id);
  if (parentDefinition.steps?.some(step => scope?.httpStepIds.includes(step.id) && step.type === 'request'
    && step.request.method === 'GET' && step.request.path === route.path
    && step.request.assertions.some(assertion => assertion.op === 'status' && assertion.value >= 200 && assertion.value < 300))) return true;
  // Some planned operations are described as "GET /path 返回...". Match
  // an exact route declaration and its requirement in an executable task.
  return task.requirementIds?.some(requirement => route.requirementIds?.includes(requirement))
    && task.outputs?.some(output => /^GET\s+(`?[^\s`]+`?)(?:\s|$)/u.exec(output)?.[1]?.replace(/^`|`$/gu, '') === route.path);
}

/** Advise from existing browser evidence and literal source without changing the gate. */
export function scopedStartupRouteHint({ step, observation, manifest, parentDefinition, tasks, engineeringContract, taskId, files, writablePaths }) {
  if (!Array.isArray(tasks) || !parentDefinition || !Array.isArray(writablePaths) || observation?.currentGuardSatisfied !== false
    || observation.guardFailures?.console_error !== 1 || Object.keys(observation.guardFailures).length !== 1) return '';
  const task = tasks.find(item => item.id === taskId), browserSteps = manifest.browser?.steps;
  const failedIndex = browserSteps?.findIndex(item => item.id === step?.id);
  if (!task || !(failedIndex >= 0)) return '';
  const prior = browserSteps.slice(0, failedIndex + 1).filter(item => item.session === step.session);
  const latestNav = prior.findLastIndex(item => item.op === 'goto');
  if (latestNav < 0 || !prior.slice(latestNav).every(item => readsOnly.has(item.op))) return '';
  const navigation = prior[latestNav], pagePath = navigation.expectedPath ?? navigation.path;
  const htmlPath = pagePath === '/' ? 'public/index.html' : /^\/[A-Za-z0-9_./-]+\.html$/u.test(pagePath) ? `public${pagePath}` : null;
  const page = files.find(file => file.path === htmlPath);
  if (!page) return '';
  const prerequisites = new Set([taskId]), pending = [...(task.dependsOn ?? [])];
  while (pending.length) {
    const id = pending.pop();
    if (prerequisites.has(id)) continue;
    prerequisites.add(id); pending.push(...(tasks.find(item => item.id === id)?.dependsOn ?? []));
  }
  const routes = new Map((engineeringContract?.routes ?? []).flatMap(route => {
    if (route.method !== 'GET' || !routePath.test(route.path) || !/^(?:HTTP\s*)?2\d{2}\b/iu.test(route.response ?? '')) return [];
    const owners = tasks.filter(item => declaredReadOwner(item, route, parentDefinition));
    return owners.length === 1 && !prerequisites.has(owners[0].id) ? [[route.path, owners[0].id]] : [];
  }));
  if (!routes.size) return '';
  const scriptFiles = new Set([...page.content.replace(/<!--[\s\S]*?-->/gu, '').matchAll(/<script\b[^>]*\ssrc\s*=\s*["'](\/?[A-Za-z0-9_./-]+\.[cm]?js)["'][^>]*>/giu)]
    .map(([, reference]) => `public/${reference.replace(/^\//u, '')}`));
  const matches = files.filter(file => scriptFiles.has(file.path) && writablePaths.includes(file.path)
    && Buffer.byteLength(file.content) <= 256 * 1024)
    .flatMap(file => scriptRequestPositions(file, routes));
  const names = new Set();
  const sites = matches.filter(({ path }) => !names.has(path) && names.add(path)).slice(0, 3)
    .map(({ file, line, path }) => `${file}:${line} 读取 GET ${path}（归属 ${routes.get(path)}）`);
  return sites.length ? `页面初始化出现控制台错误。当前候选 ${sites.join('，')}。请先核对这些尚未交付的接口是否提前发请求；让本任务的初始业务状态独立完成，保留后续任务对该接口的正式接线和批准的验收断言。` : '';
}

const repeatedRoles = new Set(['listitem', 'row', 'article']);
const containerRoles = new Set(['list', 'region', 'grid', 'group', 'main', 'table']);
const explicitMarkup = /服务端渲染|服务器端渲染|预渲染|静态\s*(?:标记|HTML)|(?:原始|初始|首屏)\s*HTML|\bSSR\b|server[- ]rendered|pre[- ]rendered|(?:raw|initial|static)\s+HTML/iu;

function repeatedDomEvidence(browser, views) {
  const pages = new Map();
  const observed = new Map();
  for (const step of browser?.steps ?? []) {
    if (step.op === 'goto') {
      pages.set(step.session, step.expectedPath ?? step.path);
      continue;
    }
    const page = pages.get(step.session), view = views.get(page);
    if (!view) continue;
    const testId = step.op === 'count' && Number.isSafeInteger(step.value) && step.value > 0 ? step.testId
      : step.op === 'containsItem' && typeof step.value === 'string' && step.value.trim() ? step.itemTestId
        : step.op === 'itemOrder' && step.values?.length >= 2 ? step.itemTestId : null;
    if (!testId || !view.selectors.some(selector => selector.testId === testId && repeatedRoles.has(selector.role))) continue;
    if (step.op !== 'count' && !view.selectors.some(selector => selector.testId === step.testId && containerRoles.has(selector.role))) continue;
    const key = JSON.stringify([page, testId]);
    if (!observed.has(key)) observed.set(key, step.id);
  }
  return observed;
}

/** Keep dynamic repeated controls in the full browser acceptance rather than depending on their presence in the HTML response text. */
export function compileHttpDomProofs(definition, engineeringContract) {
  const { browser, steps } = definition;
  const views = new Map((engineeringContract.views ?? []).map(view => [view.path, view]));
  const observed = repeatedDomEvidence(browser, views);
  const corrections = [];
  if (!observed.size) return { definition, corrections };
  const rewritten = steps.map(step => {
    const request = step.type === 'request' ? step.request : null;
    if (request?.method !== 'GET' || !views.has(request.path)) return step;
    const routes = (engineeringContract.routes ?? []).filter(route => route.method === 'GET' && route.path === request.path);
    if (routes.length !== 1) return step;
    const [route] = routes;
    const contract = `${route.request ?? ''}\n${route.response ?? ''}`;
    const view = views.get(request.path);
    if (!/\bHTML\b/iu.test(route.response ?? '') || explicitMarkup.test(contract) || explicitMarkup.test(JSON.stringify(view))
      || ['server', 'static', 'ssr'].includes(view.rendering)) return step;
    const statuses = request.assertions.filter(check => check.op === 'status' || check.op === 'statusIn');
    if (!statuses.length || statuses.some(check => check.op === 'status' ? check.value !== 200
      : !Array.isArray(check.value) || check.value.length !== 1 || check.value[0] !== 200)) return step;
    const assertions = request.assertions.filter(assertion => {
      if (assertion.op !== 'textIncludes' || typeof assertion.value !== 'string' || contract.includes(assertion.value)) return true;
      const browserStepId = observed.get(JSON.stringify([request.path, assertion.value]));
      if (!browserStepId) return true;
      corrections.push({ kind: 'http_dom_proof', stepId: step.id, requestId: request.id, assertionId: assertion.id,
        page: request.path, testId: assertion.value, browserStepId });
      return false;
    });
    return assertions.length === request.assertions.length ? step : { ...step, request: { ...request, assertions } };
  });
  return { definition: corrections.length ? { ...definition, steps: rewritten } : definition, corrections };
}

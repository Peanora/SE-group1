const browserAssertions = new Set(['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport']);
const browserOperations = new Set(['goto', 'fill', 'click', 'select', 'drag', 'relaunchBrowser']);

export function draftWithBehaviorCoverage(proposal, requirements) {
  if (!requirements || !proposal || Object.hasOwn(proposal, 'behaviorCoverage')) return proposal;
  const { behaviorMappings, ...definition } = proposal;
  return { ...definition, behaviorCoverage: { requirements, mappings: behaviorMappings ?? [] } };
}

export function approvedVerificationBehaviors(spec, { views, routes }, featureReviews = []) {
  const browserRequirements = new Set(views.flatMap(view => view.requirementIds));
  const httpRequirements = new Set(routes.flatMap(route => route.requirementIds));
  const reviewed = new Map(featureReviews.map(feature => [feature.requirementId, feature]));
  return spec.requirements.map(({ id, acceptance }) => {
    const kind = !browserRequirements.has(id) ? 'http' : httpRequirements.has(id) ? 'either' : 'browser';
    const definitions = new Map((reviewed.get(id)?.checks ?? []).filter(check => check.kind === 'behavior').map(check => [check.id, check]));
    return { id, behaviors: acceptance.map((description, index) => {
      const behaviorId = `${id}-B${index + 1}`, check = definitions.get(behaviorId);
      const approved = check?.baseExpected === description && typeof check.expected === 'string' ? check.expected : description;
      return { id: behaviorId, description: approved.trim(), kind };
    }) };
  });
}

export function verificationBehaviorScenarios({ browser, steps }) {
  const groups = browser?.groups ?? (browser ? [{ id: 'browser', sessions: browser.sessions }] : []);
  const browserScenarios = groups.map(group => ({ id: group.id, kind: 'browser', steps: browser.steps.flatMap(step => {
    if (!group.sessions.includes(step.session)) return [];
    const witness = { sessionId: step.session, requirementIds: step.requirementIds };
    if (step.op === 'createWithDelayedLoad') return [
      { ...witness, id: step.id, role: 'operation' }, { ...witness, id: `${step.id}:result`, role: 'assertion' },
    ];
    if (browserAssertions.has(step.op)) return [{ ...witness, id: step.id, role: 'assertion' }];
    if (browserOperations.has(step.op)) return [{ ...witness, id: step.id, role: 'operation' }];
    return [];
  }) }));
  const httpSteps = steps.flatMap(step => {
    const witness = { requirementIds: step.requirementIds };
    if (step.type === 'artifact' || step.type === 'restart') {
      const id = step.type === 'artifact' ? `ARTIFACT_${step.id}` : `RESTART_${step.id}`;
      const sessionId = step.type === 'artifact' ? 'artifact' : 'anonymous';
      return [{ ...witness, sessionId, id: `step:${step.id}`, role: 'operation' }, { ...witness, sessionId, id: `check:${id}`, role: 'assertion' }];
    }
    const requests = step.type === 'request' ? [step.request] : step.requests;
    return requests.flatMap(request => {
      const requestWitness = { ...witness, sessionId: request.session ?? 'anonymous' };
      return [{ ...requestWitness, id: `step:${step.type === 'request' ? step.id : `${step.id}:${request.id}`}`, role: 'operation' },
        ...request.assertions.map(({ id }) => ({ ...requestWitness, id: `check:${id}`, role: 'assertion' }))];
    });
  });
  return [{ id: 'http', kind: 'http', steps: httpSteps }, ...browserScenarios];
}

/** Resolve approved assertion references to the actual independent test rows. */
export function verificationBehaviorResults(manifest, http, browser) {
  if (!manifest.behaviorCoverage) return undefined;
  const httpChecks = new Map(http.checks.map(check => [check.id, check]));
  const browserChecks = new Map(browser.checks.map(check => [check.id, check]));
  return manifest.behaviorCoverage.mappings.map(({ behaviorId, scenarioId, operationStepIds, assertionStepIds }) => {
    const assertions = assertionStepIds.flatMap(id => scenarioId === 'http'
      ? [httpChecks.get(id.replace(/^check:/u, ''))]
      : ['DESKTOP', 'MOBILE'].map(view => browserChecks.get(`BROWSER-${view}-${id.replace(/:result$/u, '')}`)));
    if (assertions.some(check => check?.passed !== true)) throw new Error(`必验行为 ${behaviorId} 缺少同版通过回执。`);
    return { behaviorId, scenarioId, operationStepIds, assertionCheckIds: assertions.map(({ id }) => id) };
  });
}

function reopenedRejections(browser, mappings, direct) {
  const bySession = new Map(), actions = new Map(), steps = new Map(browser.steps.map(step => [step.id, step]));
  for (const step of browser.steps) {
    const state = bySession.get(step.session) ?? { page: '', epoch: 0, inputs: [] };
    bySession.set(step.session, state);
    if (step.op === 'goto' || step.op === 'relaunchBrowser') {
      state.page = step.expectedPath ?? step.path;
      state.inputs = [];
      if (step.op === 'relaunchBrowser') state.epoch++;
    } else if (['fill', 'select'].includes(step.op)) state.inputs.push([step.op, step.testId, step.value]);
    else if (step.op === 'click' || step.op === 'drag') {
      if (step.op === 'click' && state.inputs.length) actions.set(step.id, {
        signature: JSON.stringify([step.session, state.page, step.testId, state.inputs, step.itemTestId, step.sourceText]), epoch: state.epoch,
      });
      state.inputs = [];
    }
  }
  const feedbackByAction = new Map();
  const orderedActions = [...actions.keys()];
  for (const mapping of mappings) {
    const action = orderedActions.findLast(id => mapping.operationStepIds.includes(id));
    if (!action) continue;
    const feedback = mapping.assertionStepIds.map(id => steps.get(id)).filter(step => ['text', 'visible', 'value'].includes(step?.op));
    if (!feedback.length || !mapping.assertionStepIds.some(id => steps.get(id)?.op === 'count')) continue;
    const existing = feedbackByAction.get(action) ?? [];
    feedbackByAction.set(action, [...existing, ...feedback]);
  }
  const inherited = new Map();
  for (const [action, facts] of actions) {
    if (!facts.epoch || direct.has(action)) continue;
    const compatible = [...direct].filter(([id]) => {
      const prior = actions.get(id);
      return prior?.signature === facts.signature && prior.epoch < facts.epoch
        && feedbackByAction.get(id)?.some(before => feedbackByAction.get(action)?.some(after =>
          before.op === after.op && before.testId === after.testId && before.value === after.value
          && before.requirementIds.some(requirement => after.requirementIds.includes(requirement))));
    });
    if (compatible.length === 1) inherited.set(action, compatible[0][1]);
  }
  return inherited;
}

/** A browser action can expect only a particular 4xx already asserted for the same approved behavior. */
export function browserExpectedRejections(manifest) {
  if (manifest.browserNetworkRejections) return new Map(manifest.browserNetworkRejections);
  const rejections = new Map(), coverage = manifest.behaviorCoverage;
  if (!coverage || !manifest.browser) return rejections;
  const http = new Map(manifest.steps.filter(step => step.type === 'request').map(step => [`step:${step.id}`, step.request]));
  const browser = new Map(manifest.browser.steps.map(step => [step.id, step]));
  const contracts = new Map();
  for (const mapping of coverage.mappings.filter(item => item.scenarioId === 'http')) {
    for (const operation of mapping.operationStepIds) {
      const request = http.get(operation);
      if (!request || request.path.includes('${')) continue;
      for (const assertion of request.assertions) {
        if (assertion.op !== 'status' || assertion.value < 400 || assertion.value >= 500 || !mapping.assertionStepIds.includes(`check:${assertion.id}`)) continue;
        const proof = { method: request.method, path: request.path, status: assertion.value };
        if (!contracts.has(mapping.behaviorId)) contracts.set(mapping.behaviorId, new Map());
        contracts.get(mapping.behaviorId).set(JSON.stringify(proof), proof);
      }
    }
  }
  for (const mapping of coverage.mappings.filter(item => item.scenarioId !== 'http')) {
    const expected = contracts.get(mapping.behaviorId);
    if (!expected?.size) continue;
    // A fill is preparatory when a later approval explicitly verifies its submit action.
    const action = manifest.browser.steps.findLast(step => step.op === 'click' && mapping.operationStepIds.includes(step.id));
    if (!action || !mapping.assertionStepIds.some(id => ['visible', 'text', 'value', 'count', 'containsItem'].includes(browser.get(id)?.op))) continue;
    if (!rejections.has(action.id)) rejections.set(action.id, new Map());
    for (const [key, proof] of expected) rejections.get(action.id).set(key, proof);
  }
  const observedActions = new Map([...rejections].map(([id, attempts]) => [id, [...attempts.values()]]));
  return new Map([...observedActions, ...reopenedRejections(manifest.browser, coverage.mappings.filter(item => item.scenarioId !== 'http'), observedActions)]);
}

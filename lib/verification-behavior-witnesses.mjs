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

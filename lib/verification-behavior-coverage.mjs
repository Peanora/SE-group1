const REQUIREMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const REFERENCE_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,191}$/u;
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
const KINDS = new Set(['browser', 'http']);
const BEHAVIOR_KINDS = new Set([...KINDS, 'either']);
const ROLES = new Set(['operation', 'assertion']);

const validId = (value, pattern = REQUIREMENT_ID) => typeof value === 'string' && pattern.test(value) && !RESERVED.has(value);
const validIds = (values, pattern) => Array.isArray(values) && values.length > 0
  && new Set(values).size === values.length && values.every(value => validId(value, pattern));

function requireDefinition(condition) {
  if (!condition) throw Object.assign(new Error('批准的必验行为定义为空、重复或无效。'), { code: 'invalid_behavior_definition' });
}

/** Call with the authoritative approved requirements, before reading the model's proposed references. */
export function normalizeVerificationBehaviors(requirements) {
  requireDefinition(Array.isArray(requirements) && requirements.length > 0);
  const requirementIds = new Set(), behaviorIds = new Set();
  return Object.freeze(requirements.map(requirement => {
    requireDefinition(validId(requirement?.id) && !requirementIds.has(requirement.id)
      && Array.isArray(requirement.behaviors) && requirement.behaviors.length > 0);
    requirementIds.add(requirement.id);
    const behaviors = requirement.behaviors.map(behavior => {
      requireDefinition(validId(behavior?.id) && !behaviorIds.has(behavior.id) && BEHAVIOR_KINDS.has(behavior.kind)
        && typeof behavior.description === 'string' && behavior.description.trim().length > 0);
      behaviorIds.add(behavior.id);
      return Object.freeze({ id: behavior.id, description: behavior.description.trim(), kind: behavior.kind });
    });
    return Object.freeze({ id: requirement.id, behaviors: Object.freeze(behaviors) });
  }));
}

function indexScenarios(scenarios, issues) {
  const indexed = new Map();
  if (!Array.isArray(scenarios)) {
    issues.push({ code: 'invalid_scenario_inventory' });
    return indexed;
  }
  for (const scenario of scenarios) {
    if (!validId(scenario?.id, REFERENCE_ID) || !KINDS.has(scenario.kind)
      || indexed.has(scenario.id) || !Array.isArray(scenario.steps)) {
      issues.push({ code: 'invalid_scenario_inventory', scenarioId: scenario?.id });
      continue;
    }
    const steps = new Map();
    indexed.set(scenario.id, { kind: scenario.kind, steps });
    for (const [position, step] of scenario.steps.entries()) {
      if (!validId(step?.id, REFERENCE_ID) || steps.has(step.id) || !validId(step.sessionId, REFERENCE_ID)
        || !ROLES.has(step.role) || !validIds(step.requirementIds, REQUIREMENT_ID)) {
        issues.push({ code: 'invalid_step_inventory', scenarioId: scenario.id, stepId: step?.id });
        continue;
      }
      steps.set(step.id, { ...step, position });
    }
  }
  return indexed;
}

function inspectMapping(mapping, behavior, scenario, issues, { ignoreRequirementTags = false } = {}) {
  const { behaviorId, scenarioId, operationStepIds, assertionStepIds } = mapping ?? {};
  const fail = (code, fields) => issues.push({ code, behaviorId, requirementId: behavior?.requirementId, scenarioId, ...fields });
  if (!behavior) { fail('unknown_behavior'); return false; }
  if (!scenario) { fail('unknown_scenario'); return false; }
  if (behavior.kind !== 'either' && scenario.kind !== behavior.kind) { fail('wrong_scenario_kind'); return false; }
  if (!validIds(operationStepIds, REFERENCE_ID) || !validIds(assertionStepIds, REFERENCE_ID)) {
    fail('missing_or_invalid_step_references');
    return false;
  }
  if (operationStepIds.some(id => assertionStepIds.includes(id))) {
    fail('same_operation_and_assertion');
    return false;
  }
  let invalid = false;
  const resolve = (ids, role) => ids.map(stepId => {
    const step = scenario.steps.get(stepId);
    if (!step) { fail('unknown_step', { stepId }); invalid = true; }
    else if (step.role !== role) { fail('wrong_step_role', { stepId, expectedRole: role }); invalid = true; }
    else if (!ignoreRequirementTags && !step.requirementIds.includes(behavior.requirementId)) { fail('wrong_requirement', { stepId }); invalid = true; }
    return step;
  });
  const operations = resolve(operationStepIds, 'operation');
  const assertions = resolve(assertionStepIds, 'assertion');
  if (invalid) return false;
  if (new Set([...operations, ...assertions].map(step => step.sessionId)).size !== 1) {
    fail('different_sessions');
    return false;
  }
  if (Math.max(...operations.map(step => step.position)) >= Math.min(...assertions.map(step => step.position))) {
    fail('assertion_before_operation');
    return false;
  }
  return true;
}

function inspectCoverage({ requirements, scenarios, mappings } = {}) {
  const normalized = normalizeVerificationBehaviors(requirements);
  const required = new Map(normalized.flatMap(requirement => requirement.behaviors.map(behavior =>
    [behavior.id, { ...behavior, requirementId: requirement.id }])));
  const issues = [], validMappings = [], invalidMappings = [], claimedAssertions = new Map();
  const indexed = indexScenarios(scenarios, issues);
  if (!Array.isArray(mappings)) issues.push({ code: 'missing_behavior_mappings' });
  for (const [mappingIndex, mapping] of (Array.isArray(mappings) ? mappings : []).entries()) {
    const behavior = required.get(mapping?.behaviorId);
    const issueCount = issues.length;
    if (!inspectMapping(mapping, behavior, indexed.get(mapping?.scenarioId), issues)) {
      invalidMappings.push({ mappingIndex, behaviorId: mapping?.behaviorId, scenarioId: mapping?.scenarioId, issues: issues.slice(issueCount) });
      continue;
    }
    const { behaviorId, scenarioId, assertionStepIds } = mapping;
    validMappings.push(mapping);
    for (const stepId of assertionStepIds) {
      const key = `${scenarioId}/${stepId}`;
      if (!claimedAssertions.has(key)) claimedAssertions.set(key, { scenarioId, stepId, owners: new Set() });
      claimedAssertions.get(key).owners.add(behaviorId);
    }
  }
  for (const { scenarioId, stepId, owners } of claimedAssertions.values()) {
    if (owners.size > 1) issues.push({ code: 'shared_assertion', scenarioId, stepId, behaviorIds: [...owners] });
  }
  const coveredSet = new Set(validMappings.filter(mapping => mapping.assertionStepIds.every(stepId =>
    claimedAssertions.get(`${mapping.scenarioId}/${stepId}`).owners.size === 1)).map(mapping => mapping.behaviorId));
  const covered = [...required.keys()].filter(id => coveredSet.has(id));
  const missing = [...required.keys()].filter(id => !coveredSet.has(id));
  const passed = missing.length === 0 && issues.length === 0;
  const coverage = { passed, code: passed ? null : 'behavior_coverage_missing', covered, missing, issues };
  return { coverage, required, indexed, validMappings, invalidMappings };
}

/**
 * The inventory is projected by the scenario compiler from actual executable steps and checks.
 * Its array order is the execution order. A request or atomic browser step may project distinct
 * action and assertion references when its runner actually executes them in that order.
 */
export function inspectVerificationBehaviorCoverage(input) {
  return inspectCoverage(input).coverage;
}

/** Drop only redundant links whose steps are correctly ordered and have incompatible requirement tags. */
export function repairRedundantBehaviorReferences(input) {
  if (!input || typeof input !== 'object') return null;
  let inspected;
  try { inspected = inspectCoverage(input); }
  catch (error) { if (error.code === 'invalid_behavior_definition') return null; throw error; }
  const { coverage, required, indexed, validMappings, invalidMappings } = inspected;
  if (coverage.missing.length || !coverage.issues.length || coverage.issues.some(issue => issue.code !== 'wrong_requirement')) return null;
  if (invalidMappings.some(({ mappingIndex, behaviorId, scenarioId }) => !inspectMapping(input.mappings[mappingIndex],
    required.get(behaviorId), indexed.get(scenarioId), [], { ignoreRequirementTags: true }))) return null;

  // A mixed ownership tag may make both claims plausible even when one mapping also contains a wrong operation.
  const assertionOwners = new Map();
  for (const { behaviorId, scenarioId, assertionStepIds } of input.mappings) {
    const behavior = required.get(behaviorId), scenario = indexed.get(scenarioId);
    for (const stepId of assertionStepIds) {
      if (!scenario.steps.get(stepId).requirementIds.includes(behavior.requirementId)) continue;
      const key = `${scenarioId}/${stepId}`;
      if (assertionOwners.has(key) && assertionOwners.get(key) !== behaviorId) return null;
      assertionOwners.set(key, behaviorId);
    }
  }

  const repaired = inspectVerificationBehaviorCoverage({ ...input, mappings: validMappings });
  if (!repaired.passed) return null;
  return { mappings: validMappings, removed: invalidMappings, coverage: repaired };
}

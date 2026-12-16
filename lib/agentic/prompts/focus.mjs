import { estimateTokens } from '../context-budget.mjs';
import { fitString } from '../working-set.mjs';

const items = value => Array.isArray(value) ? value : [];
const keyLine = (x, detail) => [x.id, x.title, detail].filter(Boolean).join(' ');

// The authoritative definitions remain in the fact ledger. Drop duplicate
// background before touching contracts, ownership or diagnostic evidence.
function references(rows, group) {
  return items(rows).map((definition, i) => {
    const id = group + '-' + String(i + 1).padStart(3, '0');
    const body = typeof definition === 'string' ? definition : JSON.stringify(definition);
    return id + ' ' + fitString(body, 320);
  });
}

function specIndex(spec, assigned) {
  if (!spec || typeof spec !== 'object') return spec;
  const required = items(spec.requirements);
  const tasks = required.map(r => keyLine(r, (!assigned || assigned.has(r.id)) ? fitString(r.description, 86) : ''));
  return [
    'query_facts retrieves exact approved clauses, requirements, API/DATA contracts and TM cases by id. Resolve missing details before assuming.',
    ...references(spec.apiRoutes, 'API'),
    ...references(spec.dataModel, 'DATA'),
    ...items(spec.nonFunctionalRequirements).map(r => keyLine(r, fitString(r.requirement, 80))),
    ...tasks,
  ].join('\n');
}

function conciseFinding(issue) {
  if (!issue || typeof issue !== 'object') return issue;
  const { key, target, name, title, ruleId, file, line, caseName } = issue;
  return { key, target, name, title, ruleId, file, line, caseName,
    detail: fitString(issue.detail || issue.symptom || issue.message || issue.error, 230) };
}

function projectFeedback(feedback) {
  if (typeof feedback !== 'object' || !feedback) return feedback;
  const out = {};
  for (const [key, value] of Object.entries(feedback)) {
    if (['blockingIssues', 'reviewGaps', 'staticBlockers'].includes(key) && Array.isArray(value)) {
      out[key] = value.map(conciseFinding);
    } else if (['browserFailures', 'httpFailures'].includes(key) && Array.isArray(value)) {
      out[key] = value.slice(0, 5).map(conciseFinding);
      if (value.length > 5) out[key + 'Count'] = value.length;
    } else if (key === 'previousReview' && value) {
      out[key] = projectFeedback(value);
    } else if (estimateTokens(value) <= 540) {
      out[key] = value;
    } else {
      out[key] = fitString(typeof value === 'string' ? value : JSON.stringify(value), 470);
    }
  }
  return out;
}

function compactTaskPlan(plan) {
  if (!plan?.tasks?.length) return plan;
  return { architecture: { overview: fitString(plan.architecture?.overview, 180) },
    tasks: plan.tasks.map(({ id, title, dependsOn, writePaths, requirementIds }) => ({ id, title, dependsOn, writePaths, requirementIds })) };
}

export function focusAssignment(input) {
  const { layerContext, assignedReqIds, requirementsBaseline: prd, testPlan } = input;
  const acceptance = items(testPlan?.testMatrix).filter(r => !assignedReqIds || assignedReqIds.has(r.reqId));
  return {
    ...input, spec: specIndex(input.spec, assignedReqIds),
    includeSource: false, taskPlan: compactTaskPlan(input.taskPlan),
    feedback: projectFeedback(input.feedback),
    requirementsBaseline: prd && { hash: prd.hash, decisions: prd.decisions, outOfScope: prd.outOfScope },
    testPlan: layerContext && !layerContext.isFinalLayer ? null : { testMatrix: acceptance.slice(0, 8) },
  };
}

import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';

const RISK_CATEGORY_ENUM = [
  'product_size',
  'business_impact',
  'customer_characteristics',
  'process_definition',
  'development_environment',
  'technology_to_be_built',
  'staff_size_and_experience',
].join('"|"');

const EXIT_CRITERIA_KEY_ENUM = [
  'p0_verified',
  'unit_passed',
  'api_passed',
  'e2e_not_skipped',
  'no_blocking_review',
  'zip_verified',
].join('"|"');

function pickSpecPayload(spec, prd) {
  const s = spec || {};
  const nfrs = s.nonFunctionalRequirements?.length ? s.nonFunctionalRequirements : (prd?.nonFunctionalRequirements ?? []);
  return {
    title: s.title,
    summary: s.summary,
    persistenceRequired: Boolean(s.persistenceRequired),
    requirements: s.requirements ?? [],
    nonFunctionalRequirements: nfrs,
    dataModel: s.dataModel ?? [],
    apiRoutes: s.apiRoutes ?? [],
    uiFlows: s.uiFlows ?? [],
    edgeCases: s.edgeCases ?? [],
  };
}

function buildDesignReviewPayload({ requirements, spec, prd = null, taskPlan, schedule = null }) {
  const tasks = (taskPlan?.tasks ?? []).map(t => ({
    id: t.id, title: t.title, phase: t.phase, dependsOn: t.dependsOn,
    requirementIds: t.requirementIds, writePaths: t.writePaths, estimate: t.estimate,
  }));
  return {
    rawRequirements: String(requirements || '').trim(),
    spec: pickSpecPayload(spec, prd),
    architecture: taskPlan?.architecture ?? null,
    tasks,
    scheduleSummary: schedule
      ? { totalExpectedHours: schedule.totalExpectedHours, criticalPaths: schedule.criticalPaths, criticalPathStdDev: schedule.criticalPathStdDev }
      : null,
  };
}

export function buildDesignReviewMessages({ requirements, spec, prd = null, taskPlan, schedule = null }) {
  const payload = buildDesignReviewPayload({ requirements, spec, prd, taskPlan, schedule });
  return [
    {
      role: 'system',
      content: [
        'You are a Principal Software Quality Architect conducting a Shift-Left Pre-Coding Design Review, Test Plan & RMMM Risk Assessment.',
        'In ONE concise, structured JSON response, evaluate the Design Specification & PM Task DAG before coding starts.',
        '',
        PLATFORM_RUNTIME_CONTRACT_SUMMARY,
        '',
        'Rules:',
        '1. `checklist`: inspect 6 core dimensions strictly against the input evidence — DR-01 requirement coverage, DR-02 data model vs plan/SQLite consistency (MUST fail if persistenceRequired is true and dataModel is empty), DR-03 REST API & auth boundaries, DR-04 Desktop + narrow mobile (390px) UI flows, DR-05 sanitized task writePaths isolation, DR-06 security/CSP (MUST be `"deferred"` because source code does not exist yet). Never mark pass without input evidence.',
        '2. `verdict`: set `"pass"` unless there is a genuine architectural flaw or missing critical requirement; if `"revise"`, populate `blockingFindings` with concrete actionable items.',
        `3. \`testPlan\`: define \`testStrategy\` (\`unit\`, \`api\`, \`e2e\`), a \`testMatrix\` mapping EVERY \`REQ-xxx\` to positive, negative, AND boundary cases plus every \`NFR-xxx\` to a testable verification row, and structured \`exitCriteria\` items as \`{ "key", "criterion" }\` using ONLY supported gate keys ("${EXIT_CRITERIA_KEY_ENUM}").`,
        `4. \`risks\`: identify realistic project risks using PPT09 7 categories ("${RISK_CATEGORY_ENUM}") with \`probability\` (0-1), \`impact\` (1-5), \`mitigation\`, \`monitoring\`, and \`contingency\`. Link each risk to affected requirement IDs (reqIds) or task IDs (taskIds) when known. If no risk is identified, return an empty array; never invent boilerplate risks.`,
        '5. Write concise, clear Chinese.',
        'For every API testCase with concrete inputs, add checks, an array of requests in execution order. Use only agreed routes and fixture data from the specification. Each request has {method,path,status,body?,login?,as?,saveId?,idField?,restart?,equals?,cookie?}. status is an exact integer. equals maps dotted JSON field paths to expected scalar values. cookie is {name,httpOnly,path}. login saves the returned Cookie under a role alias, as sends this session. saveId saves the response id (or idField) for later /items/{alias} paths. restart:true restarts before the request, reusing the original session. Each case begins on a fresh DB. Include setup, negative cases and post-action state reads. Never invent passwords, unknown endpoints or credentials. Omit checks for unresolved bindings and UI cases, keep the written cases for independent verification.',
        '6. Include testPlan.testCases before coding. Use { "id": "TC-001", "reqIds": ["REQ-001"], "matrixId": "TM-001", "layer": "api"|"e2e", "title": string, "preconditions": string[], "steps": string[], "expectedResult": string, "priority": "P0"|"P1"|"P2" }. Reference the matrix row and its actual requirement ID. Use api for API rows and e2e for desktop/mobile rows. Describe executable steps and an observable expected result.',
        'Return ONLY a JSON object:',
        `{ "verdict": "pass"|"revise", "summary": string, "checklist": [{ "id": "DR-01", "item": string, "status": "pass"|"warn"|"fail"|"deferred", "evidence": string }], "blockingFindings": [{ "id": "DRF-01", "title": string, "detail": string, "target": string }], "testPlan": { "testStrategy": { "unit": string, "api": string, "e2e": string }, "testMatrix": [{ "id": "TM-001", "reqId": "REQ-001", "dimension": string, "scenario": string, "inputType": "positive"|"negative"|"boundary"|"security"|"persistence", "viewport": "api"|"desktop"|"mobile", "expectedResult": string }], "exitCriteria": [{ "key": "${EXIT_CRITERIA_KEY_ENUM}", "criterion": string }] }, "risks": [{ "id": "RSK-001", "category": "${RISK_CATEGORY_ENUM}", "description": string, "probability": number, "impact": number, "mitigation": string, "monitoring": string, "contingency": string, "reqIds": string[], "taskIds": string[] }] }`,
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify(payload, null, 2),
    },
  ];
}

export function buildTestPlanReviewMessages({ spec, prd = null, testPlan, coverageAudit }) {
  const nfrs = spec?.nonFunctionalRequirements?.length
    ? spec.nonFunctionalRequirements
    : (prd?.nonFunctionalRequirements ?? []);
  const payload = {
    specTitle: spec?.title || '',
    requirements: (spec?.requirements ?? []).map(r => ({ id: r.id, title: r.title, description: r.description })),
    nonFunctionalRequirements: nfrs,
    testPlan,
    deterministicCoverageAudit: coverageAudit,
  };

  return [
    {
      role: 'system',
      content: [
        'You are the QA Test Lead seat reviewing the pre-coding Test Plan.',
        'Verify whether EVERY requirement (REQ-xxx) has positive, negative, AND boundary test cases, and whether every NFR-xxx has a concrete testable case in testMatrix.',
        'Do NOT override missing coverage reported in deterministicCoverageAudit.',
        'Write concise Chinese.',
        'Return ONLY a JSON object:',
        '{ "verdict": "pass"|"revise", "summary": string, "findings": [{ "reqId": string, "missingTypes": string[], "recommendation": string }] }',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify(payload, null, 2),
    },
  ];
}

import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';

export function buildDesignReviewMessages({ requirements, spec, taskPlan, schedule = null }) {
  const payload = {
    rawRequirements: String(requirements || '').trim(),
    spec: {
      title: spec?.title,
      summary: spec?.summary,
      persistenceRequired: Boolean(spec?.persistenceRequired),
      requirements: spec?.requirements ?? [],
      dataModel: spec?.dataModel ?? [],
      apiRoutes: spec?.apiRoutes ?? [],
      uiFlows: spec?.uiFlows ?? [],
      edgeCases: spec?.edgeCases ?? [],
    },
    architecture: taskPlan?.architecture ?? null,
    tasks: (taskPlan?.tasks ?? []).map(t => ({
      id: t.id,
      title: t.title,
      phase: t.phase,
      dependsOn: t.dependsOn,
      requirementIds: t.requirementIds,
      writePaths: t.writePaths,
      estimate: t.estimate,
    })),
    scheduleSummary: schedule
      ? {
        totalExpectedHours: schedule.totalExpectedHours,
        criticalPaths: schedule.criticalPaths,
        criticalPathStdDev: schedule.criticalPathStdDev,
      }
      : null,
  };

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
        '1. `checklist`: inspect 6 core dimensions — (a) Requirement coverage completeness, (b) Data model & SQLite transactional consistency, (c) REST API & 401/403 auth boundaries, (d) Desktop + Mobile (390px) UI feasibility, (e) Task writePath conflict freedom, (f) Security/CSP & dependency compliance.',
        '2. `verdict`: set `"pass"` unless there is a genuine architectural flaw or missing critical requirement that must be revised before coding; if `"revise"`, populate `blockingFindings` with concrete actionable items.',
        '3. `testPlan`: define `testStrategy` (`unit`, `api`, `e2e`), a `testMatrix` mapping every REQ-xxx to positive/negative/boundary/security/persistence test cases across `api`/`desktop`/`mobile`, and clear `exitCriteria`.',
        '4. `risks`: identify 3–6 realistic project risks with `probability` (0–1), `impact` (1–5), `mitigation`, `monitoring`, and `contingency` (RMMM).',
        '5. Write concise, clear Chinese.',
        'Return ONLY a JSON object:',
        '{ "verdict": "pass"|"revise", "summary": string, "checklist": [{ "id": "DR-01", "item": string, "status": "pass"|"warn"|"fail", "evidence": string }], "blockingFindings": [{ "id": "DRF-01", "title": string, "detail": string, "target": string }], "testPlan": { "testStrategy": { "unit": string, "api": string, "e2e": string }, "testMatrix": [{ "id": "TM-001", "reqId": "REQ-001", "dimension": string, "scenario": string, "inputType": "positive"|"negative"|"boundary"|"security"|"persistence", "viewport": "api"|"desktop"|"mobile", "expectedResult": string }], "exitCriteria": string[] }, "risks": [{ "id": "RSK-001", "category": "technical"|"security"|"schedule"|"scope"|"performance"|"operational", "description": string, "probability": number, "impact": number, "mitigation": string, "monitoring": string, "contingency": string }] }',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify(payload, null, 2),
    },
  ];
}

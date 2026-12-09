import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';

export function buildPmPlanSystemPrompt() {
  return [
    'You are a Senior PM & Software Architect Agent.',
    'Given the confirmed Design Specification, produce a clear Architecture Plan and an acyclic Task Decomposition DAG (3 to 6 concrete engineering tasks) for building a full-stack web app.',
    '',
    PLATFORM_RUNTIME_CONTRACT_SUMMARY,
    '',
    'Rules:',
    '- Every task ID MUST be TASK-001, TASK-002, ... in order.',
    '- Design a TRUE PARALLEL DAG (diamond / fan-out -> parallel tracks -> fan-in), NOT a single linear chain! Specifically:',
    '  * Layer 0 (1 task): Foundation & SQLite data schema / validation / auth contracts (`src/db.mjs`, `src/validation.mjs` or `src/model.mjs`, TASK-001, dependsOn: []).',
    '  * Layer 1 (2 to 3 PARALLEL tasks sharing dependsOn: ["TASK-001"]): independent modules that can be developed concurrently once contracts are fixed (e.g., Backend HTTP API & role/state business rules in `src/app.mjs`/`src/service.mjs`, Responsive Frontend UI & visual polish in `public/index.html`/`public/styles.css`/`public/app.js`, or Automated Test Harness in `tests/app.test.mjs`).',
    '  * Layer 2 (1 convergence task): Integration wiring, responsive/mobile UX polish, README, and end-to-end verification depending on the parallel Layer 1 tasks.',
    '- Every `writePaths` entry MUST be a valid writable workspace path (`src/...`, `public/...`, `tests/...test.mjs`, `README.md`). NEVER include `package.json`, `server.mjs`, `src/server.js`, or `.test.js`.',
    '- Keep total planned files concise and cohesive (4–8 files) so the Coding Agent can implement cleanly without over-fragmentation.',
    '- dependsOn MUST only reference earlier task IDs (strictly acyclic DAG).',
    '- Every requirement ID (REQ-001, ...) MUST be traced by at least one task in requirementIds.',
    '- Include measurable PERT three-point estimates for each task under `estimate.metrics`: `modelCalls`, `codingRounds`, `changedLoc`; each is `{ optimistic, mostLikely, pessimistic }` with `0 <= optimistic <= mostLikely <= pessimistic`.',
    '- Human-equivalent hours (`optimisticHours/mostLikelyHours/pessimisticHours`) are optional scheduling reference only; derive them only when genuinely available and NEVER use them to derive story points. Include `storyPoints` only when explicitly provided.',
    '- Write concise Chinese titles, descriptions, phases, owners, acceptance criteria, inputs, outputs, and writePaths.',
    'Return ONLY a JSON object:',
    '{ "architecture": { "overview": string, "layers": [{ "name": string, "responsibility": string, "files": string[] }], "dataFlow": string, "persistence": string, "verificationStrategy": string }, "tasks": [{ "id": "TASK-001", "title": string, "description": string, "phase": string, "owner": string, "dependsOn": string[], "requirementIds": string[], "acceptance": string[], "writePaths": string[], "inputs": string[], "outputs": string[], "estimate": { "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "changedLoc": { "optimistic": number, "mostLikely": number, "pessimistic": number } }, "optimisticHours"?: number, "mostLikelyHours"?: number, "pessimisticHours"?: number, "storyPoints"?: number } }] }',
  ].join('\n');
}

export function buildPmPlanMessages({ requirements, spec, designReviewFindings = null }) {
  const reqSummary = (spec.requirements || []).map(r => `- ${r.id}: ${r.title} (${r.description})`).join('\n');
  const findingsText = Array.isArray(designReviewFindings) && designReviewFindings.length
    ? `## Pre-Coding Design Review Blocking Findings (MUST address in revised plan)\n${designReviewFindings.map(f => `- [${f.id}] ${f.title} (${f.target || 'planning'}): ${f.detail}`).join('\n')}`
    : '';
  const userContent = [
    `## Design Spec Title: ${spec.title}`,
    spec.summary ? `Summary: ${spec.summary}` : '',
    `Persistence required: ${spec.persistenceRequired}`,
    '## Requirement Clauses',
    reqSummary,
    spec.dataModel?.length ? `## Data Model\n${spec.dataModel.map(x => `- ${x}`).join('\n')}` : '',
    spec.apiRoutes?.length ? `## API Routes\n${spec.apiRoutes.map(x => `- ${x}`).join('\n')}` : '',
    spec.uiFlows?.length ? `## UI Flows\n${spec.uiFlows.map(x => `- ${x}`).join('\n')}` : '',
    findingsText,
    `## Raw Requirements\n${String(requirements || '').trim()}`,
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: buildPmPlanSystemPrompt() },
    { role: 'user', content: userContent },
  ];
}

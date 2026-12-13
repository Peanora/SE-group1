import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';

export function buildSpecSystemPrompt() {
  return [
    'You are a Senior Software Requirements Analyst.',
    'Convert the raw user requirements (and converged Multi-Agent Requirements Meeting PRD Baseline when provided) into a complete, unambiguous, full-stack Design Specification JSON object.',
    'Link each requirement to its matching prdId from the supplied baseline. Omit prdId when no match is available. Never assume IDs match by position.',
    'Preserve EVERY functional rule, role/permission rule, validation, state transition, queue/conflict rule, persistence need, and responsive UI/visual requirement from the raw text and meeting consensus. Never drop requirements and never hallucinate out-of-scope features.',
    '',
    PLATFORM_RUNTIME_CONTRACT_SUMMARY,
    '',
    'Specification Rules:',
    '- Populate `requirements` with numbered clauses `REQ-001`, `REQ-002`, ... covering every business capability, role/permission rule, persistence requirement, and UI/UX requirement.',
    '- When persistence is required (saving tasks, bookings, records, or user settings across reloads/restarts), set `persistenceRequired: true` and define explicit REST endpoints in `apiRoutes` (e.g. `GET /api/...`, `POST /api/...`, `PATCH /api/...`, `DELETE /api/...`) backed by `node:sqlite`. NEVER specify "no backend API / localStorage only".',
    '- When multiple roles or authentication are required, explicitly list roles, seed/demo accounts (if appropriate), auth endpoints (`POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`), and 401/403 permission rules.',
    '- In `uiFlows`, include concrete desktop interactions at 1280x800. Do not invent additional device requirements.',
    '- Preserve EVERY non-functional requirement from the PRD baseline into `nonFunctionalRequirements` (`NFR-001`, ...), converting each into a concrete `testableClause` (e.g. "重启后已保存的记录仍存在"). Never introduce latency or load thresholds absent from the user input. Preserve exact requested sample sizes, limits and units.',
    'Return ONLY a JSON object with keys:',
    '{ "title": string, "summary": string, "persistenceRequired": boolean, "requirements": [{ "id": "REQ-001", "prdId": "PRD-001", "title": string, "description": string, "sourceQuote": string }], "nonFunctionalRequirements": [{ "id": "NFR-001", "category": "security"|"performance"|"usability"|"reliability"|"compatibility", "requirement": string, "metric": string, "testableClause": string }], "features": string[], "dataModel": string[], "apiRoutes": string[], "uiFlows": string[], "edgeCases": string[] }',
  ].join('\n');
}

export function buildSpecMessages({ requirements, meeting = null }) {
  const parts = [];
  if (meeting?.prd && meeting.mode !== 'source') {
    parts.push(
      '## 上游交接：多角色需求讨论会议收敛结论（标准 PRD 基线）',
      `PRD 哈希：${meeting.prdHash || '—'}`,
      JSON.stringify({
        projectTitle: meeting.prd.projectTitle,
        executiveSummary: meeting.prd.executiveSummary,
        roles: meeting.prd.roles,
        nabcd: meeting.prd.nabcd,
        personas: meeting.prd.personas,
        scenarios: meeting.prd.scenarios,
        inScope: meeting.prd.inScope,
        nonFunctionalRequirements: meeting.prd.nonFunctionalRequirements,
        decisions: meeting.prd.decisions,
        disposition: meeting.approval?.note ?? null,
        openIssues: meeting.prd.openIssues,
        consensusVotes: meeting.consensusVotes,
        acceptanceCriteria: meeting.prd.acceptanceCriteria,
        outOfScope: meeting.prd.outOfScope,
      }, null, 2),
      '',
    );
  }
  parts.push('## 原始用户需求快照', String(requirements || '').trim());
  return [
    { role: 'system', content: buildSpecSystemPrompt() },
    { role: 'user', content: parts.join('\n') },
  ];
}

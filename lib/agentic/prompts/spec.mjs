import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';
import { buildMachineHandoff } from '../context.mjs';

export function meetingSpecPayload({ prd, prdHash }) {
  const { projectTitle, executiveSummary, roles, nabcd, personas, scenarios, inScope, nonFunctionalRequirements, decisions, acceptanceCriteria, outOfScope } = prd;
  return { prdHash, projectTitle, outOfScope, inScope, nonFunctionalRequirements, acceptanceCriteria, decisions, roles, scenarios, personas, executiveSummary, nabcd };
}

export function buildSpecSystemPrompt() {
  return [
    'You are a Senior Software Requirements Analyst.',
    'Convert the raw user requirements (and converged Multi-Agent Requirements Meeting PRD Baseline when provided) into a complete, unambiguous, full-stack Design Specification JSON object.',
    'Preserve EVERY functional rule, role/permission rule, validation, state transition, queue/conflict rule, persistence need, and responsive UI/visual requirement from the raw text and meeting consensus. Never drop requirements and never hallucinate out-of-scope features.',
    '',
    PLATFORM_RUNTIME_CONTRACT_SUMMARY,
    '',
    'Specification Rules:',
    '- Populate `requirements` with numbered clauses `REQ-001`, `REQ-002`, ... covering every business capability, role/permission rule, persistence requirement, and UI/UX requirement.',
    '- When persistence is required (saving tasks, bookings, records, or user settings across reloads/restarts), set `persistenceRequired: true` and define explicit REST endpoints in `apiRoutes` (e.g. `GET /api/...`, `POST /api/...`, `PATCH /api/...`, `DELETE /api/...`) backed by `node:sqlite`. NEVER specify "no backend API / localStorage only".',
    '- When multiple roles or authentication are required, explicitly list roles, seed/demo accounts (if appropriate), auth endpoints (`POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`), and 401/403 permission rules.',
    '- Keep apiRoutes as strings. Whenever persistence or backend API routes are present, also freeze every HTTP route in apiContract. Freeze exact method, pathname, scenario status, media type, and top-level envelope (flat keys vs { user }, array [...] vs { items }). Use kind none and an empty mediaType for a 204 without Content-Type. Freeze applicable 400/401/403/404/409 error scenarios and their required error keys. Raw requirements take precedence. Never derive expected responses from candidate source.',
    '- Optional apiContract schema (required for HTTP/persistence specs): { "version": 1, "endpoints": [{ "id": string, "method": string, "path": string, "requirementIds": string[], "responses": [{ "name": string, "condition": string, "status": number, "mediaType": string, "body": { "kind": "json_object"|"json_array"|"none"|"text"|"html", "requiredKeys"?: string[], "optionalKeys"?: string[], "additionalKeys"?: boolean, "itemRequiredKeys"?: string[] } }] }] }. Use unique endpoint IDs and unique scenario names within each endpoint.',
    '- In `uiFlows`, include concrete desktop AND narrow-mobile (390px) interaction flows (e.g. for drag-and-drop boards, specify BOTH desktop drag-and-drop AND an accessible card status selector/move button for mobile/touch users).',
    '- Preserve EVERY non-functional requirement from the PRD baseline into `nonFunctionalRequirements` (`NFR-001`, ...), converting each into a concrete `testableClause` (e.g. "P95 < 300ms", "390px 宽度下无横向溢出").',
    'Return ONLY a JSON object with keys:',
    '{ "title": string, "summary": string, "persistenceRequired": boolean, "requirements": [{ "id": "REQ-001", "title": string, "description": string, "sourceQuote": string }], "nonFunctionalRequirements": [{ "id": "NFR-001", "category": "security"|"performance"|"usability"|"reliability"|"compatibility", "requirement": string, "metric": string, "testableClause": string }], "features": string[], "dataModel": string[], "apiRoutes": string[], "uiFlows": string[], "edgeCases": string[] }',
  ].join('\n');
}

export function buildSpecMessages({ requirements, meeting = null }) {
  const parts = [];
  if (meeting?.prd && meeting.mode !== 'source') {
    parts.push(
      '## 上游交接：多角色需求讨论会议收敛结论（标准 PRD 基线）',
      JSON.stringify(buildMachineHandoff({ fromNode: 'meeting', toNode: 'spec', payload: meetingSpecPayload(meeting) })),
      '',
    );
  }
  parts.push('## 原始用户需求快照', String(requirements || '').trim());
  return [
    { role: 'system', content: buildSpecSystemPrompt() },
    { role: 'user', content: parts.join('\n') },
  ];
}

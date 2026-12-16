import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';
import { deriveDesign, toRequirementsSpec } from '../spec/requirements.mjs';
import { assessScopeProfile, formatScopeGuidance } from '../spec/scope-profile.mjs';
import {
  CONTEXT_BUDGETS,
  assembleBudgetedSlots,
  compactRequirementsPreservingClauses,
} from '../context-budget.mjs';

export function buildSpecSystemPrompt(scopeProfile = null, stackProfile = null) {
  const runtimeContract = stackProfile && !stackProfile.isLegacyNodeWeb && stackProfile.promptContract
    ? stackProfile.promptContract
    : PLATFORM_RUNTIME_CONTRACT_SUMMARY;
  return [
    'You are a Senior Software Requirements Analyst.',
    'Convert the raw user requirements (and converged Multi-Agent Requirements Meeting PRD Baseline when provided) into a complete, unambiguous Design Specification JSON object.',
    'Link each requirement to its matching prdId from the supplied baseline. Omit prdId when no match is available. Never assume IDs match by position.',
    'Preserve EVERY functional rule, role/permission rule, validation, state transition, queue/conflict rule, persistence need, and responsive UI/visual requirement from the raw text and meeting consensus. Never drop requirements and never hallucinate out-of-scope features or unrequested UI micro-interactions.',
    '',
    runtimeContract,
    ...(scopeProfile ? ['', formatScopeGuidance(scopeProfile, 'spec')] : []),
    '',
    'Specification Rules:',
    '- Keep dataModel for entities, fields and invariants. apiRoutes contains exactly one real method and path per entry. Put shared response rules in edgeCases. Leave module names and optional folder layout to planning unless the original requirements mandate them. Keep delivery evidence separate from runtime behavior. Do not invent mandatory document paths or prescribe project architecture as a business requirement.',
    '- A request to report results, version and unverified items in the original conversation after delivery is an instruction to the lead. Preserve it explicitly in the summary as post-release handoff. Do not convert it to an app REQ/NFR or invent a human sign-off requirement. Keep any explicitly required deliverable documents and their scope.',
    '- Populate `requirements` with numbered clauses `REQ-001`, `REQ-002`, ... covering every core business capability, role/permission rule, persistence requirement, and key UI workflow. Keep requirements cohesive — do NOT split minor visual tweaks or labels into extra REQs.',
    '- When persistence is required (saving tasks, bookings, records, or user settings across reloads/restarts), set `persistenceRequired: true` and define explicit REST endpoints in `apiRoutes` (e.g. `GET /api/...`, `POST /api/...`, `PATCH /api/...`, `DELETE /api/...`) backed by `node:sqlite`. NEVER specify "no backend API / localStorage only".',
    '- When multiple roles or authentication are required, explicitly list roles, seed/demo accounts (if appropriate), auth endpoints (`POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`), and 401/403 permission rules.',
    '- In `uiFlows`, include concrete desktop interactions at 1280x800. Do not invent additional device requirements or prescribe unrequested micro-interaction mechanics (e.g. whether editing a date stays on the old date or switches to the new date).',
    '- Preserve EVERY non-functional requirement from the PRD baseline into `nonFunctionalRequirements` (`NFR-001`, ...), converting each into a concrete `testableClause` (e.g. "重启后已保存的记录仍存在"). Never introduce latency or load thresholds absent from the user input. Preserve exact requested sample sizes, limits and units.',
    'Return ONLY a JSON object with keys:',
    '{ "title": string, "summary": string, "persistenceRequired": boolean, "requirements": [{ "id": "REQ-001", "prdId": "PRD-001", "title": string, "description": string, "sourceQuote": string }], "nonFunctionalRequirements": [{ "id": "NFR-001", "category": "security"|"performance"|"usability"|"reliability"|"compatibility", "requirement": string, "metric": string, "testableClause": string }], "features": string[], "dataModel": string[], "apiRoutes": string[], "uiFlows": string[], "edgeCases": string[] }',
  ].join('\n');
}

function designInput(meeting, design) {
  return {
    projectTitle: meeting.prd.projectTitle,
    executiveSummary: meeting.prd.executiveSummary,
    roles: meeting.prd.roles,
    nabcd: meeting.prd.nabcd,
    personas: meeting.prd.personas,
    scenarios: design?.interactions ?? meeting.prd.scenarios,
    modules: design?.modules ?? meeting.prd.inScope,
    nonFunctionalRequirements: meeting.prd.nonFunctionalRequirements,
    decisions: meeting.prd.decisions,
    disposition: meeting.approval?.note ?? null,
    openIssues: meeting.prd.openIssues,
    consensusVotes: meeting.consensusVotes,
    acceptanceCriteria: design?.contracts ?? meeting.prd.acceptanceCriteria,
    outOfScope: meeting.prd.outOfScope,
  };
}

export function buildSpecMessages({ requirements, meeting = null, design = null, stackProfile = null }) {
  const slots = [];
  if (meeting?.prd && meeting.mode !== 'source') {
    const prdParts = [];
    // During approval a draft can still be incomplete. The controller validates
    // the frozen SRS before starting either detailed-design path.
    if (!design && meeting.prd.inScope?.length) {
      try { design = deriveDesign(toRequirementsSpec(meeting)); }
      catch (error) { prdParts.push('需求规格待修订 ' + error.message); }
    }
    prdParts.push(
      '## 上游交接 · 多角色会议需求规格与程序生成的逻辑设计',
      '沿用逻辑模块的 prdId 完善详细设计。模块是职责划分，文件和接口按业务组合。不得将模块编号当作需求编号。',
      `PRD 哈希：${meeting.prdHash || '—'}`,
      JSON.stringify(designInput(meeting, design)),
    );
    slots.push({ id: 'prd_handoff', priority: 'high', minTokens: 600, content: prdParts.join('\n') });
  }
  const scopeProfile = assessScopeProfile({ requirements, prd: meeting?.prd ?? null });
  const boundedReq = compactRequirementsPreservingClauses(String(requirements || '').trim(), {
    maxChars: 14_000,
    label: 'spec_requirements',
  });
  slots.push({
    id: 'raw_requirements',
    priority: 'high',
    minTokens: 500,
    preserveClauses: true,
    content: `## 原始用户需求快照\n${boundedReq}`,
  });
  const userContent = assembleBudgetedSlots({
    budgetTokens: CONTEXT_BUDGETS.spec - 2500,
    hardMaxTokens: CONTEXT_BUDGETS.spec,
    label: 'spec_prompt',
    slots,
  }).text;
  return [
    { role: 'system', content: buildSpecSystemPrompt(scopeProfile, stackProfile) },
    { role: 'user', content: userContent },
  ];
}

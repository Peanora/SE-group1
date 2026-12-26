import { slimHint } from '../workflow/task-difficulty.mjs';
import { resolvePresentationProfile } from '../spec/presentation-spec.mjs';
import { httpDesignRules } from './design-review.mjs';
import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';
import { deriveDesign, toRequirementsSpec } from '../spec/requirements.mjs';
import { assessScopeProfile, formatScopeGuidance } from '../spec/scope-profile.mjs';
import {
  CONTEXT_BUDGETS,
  assembleBudgetedSlots,
  compactRequirementsPreservingClauses,
} from '../context-budget.mjs';

function servicePlanRules(stackProfile, includeHttpTestPlan) {
  if (!includeHttpTestPlan) return [];
  return [
    'Include a testPlan object with testMatrix and businessCases arrays. Each testMatrix row must have id (TM-001 etc), reqId matching a REQ or NFR, scenario, inputType (positive, negative, boundary, security or persistence), viewport (api or desktop), expectedResult. Plan positive checks for every requested HTTP operation and any explicitly required failure cases.',
    ...httpDesignRules(stackProfile),
  ];
}

const SOURCE_BASELINE_QUOTE_RULE = '- 原文基线直连规则：本次跳过会议直接按原文建基线。每条 `REQ-xxx` 的 `sourceQuote` 必须从原文中逐字精确截取，所有 `REQ-xxx` 的 `sourceQuote` 合并后须完整覆盖原文中全部业务规则段落（不漏句、不改写标点），以便 RTM 自动精确溯源。';

const REPOSITORY_SPEC_CONTRACT = [
  'Target Repository Specification Contract (brownfield / local repository mode):',
  '- Respect the technology stack, language, engine, or framework requested by the user and present in the target repository (e.g. Unity/C#, Python, Rust, Go, C++, Node.js, or an empty local workspace).',
  '- NEVER force-translate a non-Web or native/engine requirement into an unrelated Web sandbox architecture unless the user explicitly asks for a Web app.',
  '- Do NOT assume any platform-owned read-only launcher files; the project owns its own manifests, build files, entry points, and test configurations (such as package.json, *.csproj, pyproject.toml, Cargo.toml, or Unity Assets/).',
  '- Only define HTTP APIs, database schemas, auth endpoints, or browser UI flows when genuinely required by the user requirements or target repository.',
].join('\n');

function resolveSpecRuntimeContract(stackProfile, executionMode) {
  if (executionMode === 'brownfield') return REPOSITORY_SPEC_CONTRACT;
  return stackProfile && !stackProfile.isLegacyNodeWeb && stackProfile.promptContract
    ? stackProfile.promptContract
    : PLATFORM_RUNTIME_CONTRACT_SUMMARY;
}

function resolveSpecPersistenceRule(repository, http) {
  if (repository || http) {
    return '- When persistence is required, describe the storage format, state readback, and durability constraints suited to the target technology stack.';
  }
  return '- For explicitly offline browser-only apps requiring localStorage, set persistenceRequired=false (no server database), apiRoutes=[], and document browser persistence in requirements. Otherwise when persistence is required (saving tasks, bookings, records, or user settings across reloads/restarts), set `persistenceRequired: true` and define explicit REST endpoints in `apiRoutes` (e.g. `GET /api/...`, `POST /api/...`, `PATCH /api/...`, `DELETE /api/...`) backed by `node:sqlite`. Outside that offline exception, NEVER specify "no backend API / localStorage only".';
}

function resolveSpecUiRule(repository, serviceOnly) {
  if (repository) {
    return '- In `uiFlows`, describe only user interactions actually required by the target application; leave `uiFlows` empty (`[]`) for non-UI / CLI / library / headless tasks.';
  }
  if (serviceOnly) return 'Set uiFlows to [] for an HTTP service. No browser or desktop acceptance is required.';
  return '- In `uiFlows`, include concrete desktop interactions at 1280x800. Do not invent additional device requirements or prescribe unrequested micro-interaction mechanics (e.g. whether editing a date stays on the old date or switches to the new date).';
}

const GAME_3D_HINT = 'For 3D playable apps/games, treat player playability as first-class alongside domain rules: preserve or provide a visible player character mesh (never an invisible bare pawn), responsive movement and free-look camera, crisp readable UI/HUD (avoid upscaled legacy bitmap fonts or missing glyphs), and tangible in-world 3D interactables instead of invisible triggers with text-only counters.';
const GAME_3D_RE = /\b(?:3d|unity|unreal|godot|webgl|three\.?js|fps|rpg|platformer|tower[- ]?defen[cs]e)\b|三维|游戏|小游戏/iu;

function needsGame3dHint({ requirements = '', repositoryProfile = null, stackProfile = null } = {}) {
  if (repositoryProfile?.productKind === 'interactive_game' || ['unity', 'unreal'].includes(repositoryProfile?.engine)) return true;
  if (stackProfile?.archetypeId === 'web-game' || stackProfile?.stackId === 'web-canvas-game') return true;
  return GAME_3D_RE.test(String(requirements || ''));
}

function resolveSpecSystemFlags(stackProfile, executionMode) {
  const repository = executionMode === 'brownfield';
  const http = stackProfile?.runtimeAdapter === 'http-process';
  return {
    repository,
    http,
    serviceOnly: http && !stackProfile.verificationEngines?.includes('browser'),
    runtimeContract: resolveSpecRuntimeContract(stackProfile, executionMode),
  };
}

export function buildSpecSystemPrompt(scopeProfile = null, stackProfile = null, includeHttpTestPlan = false, { sourceMode = false, executionMode = 'greenfield', isGame3d = false } = {}) {
  const { repository, http, serviceOnly, runtimeContract } = resolveSpecSystemFlags(stackProfile, executionMode);
  const scopeSection = scopeProfile && !repository ? ['', formatScopeGuidance(scopeProfile, 'spec')] : [];
  const planField = includeHttpTestPlan ? ', "testPlan": { "testMatrix": object[], "businessCases": object[] }' : '';
  return [
    'End-to-end runtime proof: production code is the single source of truth. Verify interactive capabilities and invariants from real input boundaries in the target runtime. Offline reimplementations never substitute for runtime evidence.',
    ...(isGame3d ? [GAME_3D_HINT] : []),
    'You are a Senior Software Requirements Analyst.',
    'Convert the raw user requirements (and converged Multi-Agent Requirements Meeting PRD Baseline when provided) into a complete, unambiguous Design Specification JSON object.',
    'Link each requirement to its matching prdId from the supplied baseline. Omit prdId when no match is available. Never assume IDs match by position.',
    'Preserve EVERY functional rule, role/permission rule, validation, state transition, queue/conflict rule, persistence need, and responsive UI/visual requirement from the raw text and meeting consensus. Never drop requirements and never hallucinate out-of-scope features or unrequested UI micro-interactions.',
    '',
    runtimeContract,
    ...scopeSection,
    '',
    'Specification Rules:',
    ...servicePlanRules(stackProfile, includeHttpTestPlan),
    'For explicitly specified route access rules, retain publicRoutes and protectedRoutes as method and path strings. For explicitly declared verification channels use requiredChannel (http or browser) on that NFR. Leave unspecified access or channels unset.',
    '- Keep dataModel for entities, fields and invariants. apiRoutes contains exactly one real method and path per entry. Put shared response rules in edgeCases. Leave module names and optional folder layout to planning unless the original requirements mandate them. Keep delivery evidence separate from runtime behavior. Do not invent mandatory document paths or prescribe project architecture as a business requirement.',
    '- A request to report results, version and unverified items in the original conversation after delivery is an instruction to the lead. Preserve it explicitly in the summary as post-release handoff. Do not invent a new app REQ/NFR for it unless the approved PRD baseline explicitly included it in `inScope` — every `PRD-xxx` present in the approved PRD `inScope` MUST be linked via `prdId` by at least one `REQ-xxx` so no approved PRD item is left unmapped.',
    '- Populate `requirements` with numbered clauses `REQ-001`, `REQ-002`, ... covering every core business capability, role/permission rule, persistence requirement, and key UI workflow. Keep requirements cohesive — do NOT split minor visual tweaks or labels into extra REQs.',
    ...(sourceMode ? [SOURCE_BASELINE_QUOTE_RULE] : []),
    resolveSpecPersistenceRule(repository, http),
    '- When multiple roles or authentication are required, explicitly list roles, seed/demo accounts (if appropriate), auth endpoints (`POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`), and 401/403 permission rules.',
    resolveSpecUiRule(repository, serviceOnly),
    '- Preserve EVERY non-functional requirement from the PRD baseline into `nonFunctionalRequirements` (`NFR-001`, ...), converting each into a concrete `testableClause` (e.g. "重启后已保存的记录仍存在"). Never introduce latency or load thresholds absent from the user input. Preserve exact requested sample sizes, limits and units.',
    'Return ONLY a JSON object with keys:',
    `{ "title": string, "summary": string, "persistenceRequired": boolean, "requirements": [{ "id": "REQ-001", "prdId": "PRD-001", "title": string, "description": string, "sourceQuote": string }], "nonFunctionalRequirements": [{ "id": "NFR-001", "category": "security"|"performance"|"usability"|"reliability"|"compatibility", "requirement": string, "metric": string, "testableClause": string, "requiredChannel"?: "browser"|"http" }], "features": string[], "dataModel": string[], "apiRoutes": string[], "publicRoutes"?: string[], "protectedRoutes"?: string[], "uiFlows": string[], "edgeCases": string[]${planField} }`,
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

function appendMeetingHandoffSlots(slots, meeting, design) {
  if (!meeting?.prd || meeting.mode === 'source') return;
  const prdParts = [];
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

function presentationInstructions(requirements,repositoryProfile,spec) {
  const profile=resolvePresentationProfile({requirements,repositoryProfile,spec});
  if (profile==='none') return '';
  return [
    ' In the same spec JSON include presentationSpec {version:1,profile:"'+profile+'",',
    'surfaces:[{id,kind,purpose,experienceIds,parentId?}], stateToViewBindings:[{stateRef,surfaceId,observableResult,experienceIds}],',
    'scenarios:[{id,experienceIds,preconditions,actions,expectedObservations,requiredEvidence,milestone}]}. Link every required EXP. Use string arrays for lists.',
    profile==='minimal' ? 'Limit to changed UI.' :
      'Include visualSystem {direction,hierarchy,tokens,references,consistencyRules}, spatialOrLayoutArchitecture:[{surfaceId,composition,regions,scaleAndConstraints,adaptation}], interactionModel {initialMode,modes:[{id,inputOwner,focusPolicy,allowedActions}],transitions:[{from,action,to,effects,experienceIds}]}, renderingAndAssetIdiom {renderingPath,compositionStrategy,assets:[{id,sourceRef,intendedUse,preserve,allowedTransforms,fallback?,verificationScenarioId}],deviations:[{decision,rationale,validation}]}. Tailor visualSystem.direction/consistencyRules, spatialOrLayoutArchitecture[].composition/scaleAndConstraints (scene density, framing, boundary/skyline enclosure), and renderingAndAssetIdiom.renderingPath/compositionStrategy (lighting, post-processing, anti-aliasing, shadows) to THIS project\'s actual genre and art style (realistic, stylized, minimalist, 2D, indoor, etc.) rather than assuming a single style.',
    'Start at M1. Rich core scenarios require full_frame, motion_sequence or input_trace.',
  ].join(' ');
}

function experienceInstructions(slots,repositoryProfile,meeting) {
  if (repositoryProfile || meeting?.prd?.experienceContract) slots.push({
    id:'experience',priority:'required',content: JSON.stringify({repositoryProfile,experienceContract:meeting?.prd?.experienceContract}),
  });
  return (repositoryProfile?.productKind?.startsWith('interactive_') || meeting?.prd?.experienceContract
        ? ' Preserve approved EXP IDs. For in-scope UX include experienceContract {profile,language,coreLoop,assetStrategy,criteria:[{id:"EXP-01",domain,outcome,verification:string[]}]}. Avoid invented scope.' : '');
}

export function buildSpecMessages({ taskDifficulty, repositoryProfile, requirements, meeting = null, design = null, stackProfile = null, includeHttpTestPlan, executionMode = 'greenfield' }) {
  const slots = [];
  appendMeetingHandoffSlots(slots, meeting, design);
  const guidance = experienceInstructions(slots,repositoryProfile,meeting);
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
    { role: 'system', content: buildSpecSystemPrompt(scopeProfile, stackProfile, includeHttpTestPlan, { sourceMode: meeting?.mode === 'source', executionMode, isGame3d: needsGame3dHint({ requirements, repositoryProfile, stackProfile }) }) + guidance + presentationInstructions(requirements,repositoryProfile,meeting?.prd) + slimHint(taskDifficulty) },
    { role: 'user', content: userContent },
  ];
}

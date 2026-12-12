import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './contract.mjs';
import { formatCalibrationPromptSection } from '../estimate-history.mjs';
import { buildMachineHandoff } from '../context.mjs';
import { frozenApiContractSection } from '../api-contract.mjs';

export function buildPmPlanSystemPrompt({ planningPolicy = null } = {}) {
  return [
    'You are a Senior PM & Software Architect Agent.',
    'Given the confirmed Design Specification, produce a clear Architecture Plan and an acyclic Task Decomposition DAG for building a full-stack web app. The number of tasks is determined by the requirements (typically 3 to 8), never by a fixed template.',
    '',
    PLATFORM_RUNTIME_CONTRACT_SUMMARY,
    '',
    'Rules:',
    '- Every task ID MUST be TASK-001, TASK-002, ... in order.',
    ...(planningPolicy === 'vertical_slices' ? [
      '- For a 6–8 file app, plan 3–4 end-to-end vertical business slices. Group by observable business outcome, not database/auth/service/routes/UI/test layers.',
      '- NEVER create a test-only task (every task MUST include at least one `src/...` or `public/...` file in `writePaths`).',
      '- Give every slice a unique `sliceId`, `requirementIds`, concrete acceptance scenarios, and exact `writePaths` (<= 3). Every task that writes any `src/...` file MUST include exactly ONE dedicated `tests/<name>.test.mjs` inside its own `writePaths` AND set `"ownedTestPath": "tests/<name>.test.mjs"` (example: `TASK-001` writes `["src/db.mjs", "src/app.mjs", "tests/slice-1.test.mjs"]`; `TASK-002` depends on `TASK-001` and writes `["src/app.mjs", "src/workflow.mjs", "tests/slice-2.test.mjs"]`).',
      '- A `public/`-only UI slice (e.g. `["public/index.html", "public/app.js", "public/styles.css"]`) MUST set `"ownedTestPath": null` (or own a test with up to two `public/` files). Test ownership is exclusive across slices.',
      '- Independent QA runs immediately after each slice. Assign each server-side requirement to the slice where its full behavior becomes testable. Put dependent UI journeys after the APIs they need. Include at least one measurable business effect per slice.',
      '- Start with a runnable `src/app.mjs` serving the first testable business capability. Use explicit `dependsOn` edges to order every pair of shared-file writers.',
    ] : []),
    '- Derive the WBS from requirements as product -> feature -> module. The DAG shape MUST follow the requirements, never a fixed template: sequential requirements may produce a single chain of 4 or more tasks; independent features may produce 4 or more parallel tasks in one layer.',
    '- Structural rules: `dependsOn` MUST stay acyclic; every requirement ID MUST be traced by at least one task; a single task MUST NOT list more than 3 `writePaths`.',
    '- Every `writePaths` entry MUST be a valid writable workspace path (`src/...`, `public/...`, `tests/...test.mjs`, `README.md`). NEVER include `package.json`, `server.mjs`, `src/server.js`, or `.test.js`.',
    '- Keep total planned files cohesive, reusing a module across tasks when it genuinely serves them instead of duplicating code.',
    '- `dependsOn` MUST only reference earlier task IDs, so the graph stays strictly acyclic.',
    '- Include measurable PERT three-point estimates for each task under `estimate.metrics`: `modelCalls`, `codingRounds`, `changedLoc`; each is `{ optimistic, mostLikely, pessimistic }` with `0 <= optimistic <= mostLikely <= pessimistic`.',
    '- Human-equivalent hours (`optimisticHours/mostLikelyHours/pessimisticHours`) are optional scheduling reference only; derive them only when genuinely available and NEVER use them to derive story points. Include `storyPoints` only when explicitly provided.',
    '- Also return `delphi.seats`: exactly 3 independent estimator seats (`estimator-1`, `estimator-2`, `estimator-3`) with different perspectives; each seat returns `estimates: [{ taskId, metrics }]` for every task. Do not copy another seat.',
    '- Write concise Chinese task cards. Name concrete inputs (upstream files or structures), outputs (files or evidence), apiContracts (methods, schemas, statuses and invariants), and dod (required checks and evidence). Each acceptance criterion must specify a measurable outcome for a concrete input or scenario. Avoid generic completion or test-pass statements.',
    'Return ONLY a JSON object:',
    '{ "architecture": { "overview": string, "layers": [{ "name": string, "responsibility": string, "files": string[] }], "dataFlow": string, "persistence": string, "verificationStrategy": string }, "tasks": [{ "id": "TASK-001", "title": string, "description": string, "phase": string, "owner": string, "dependsOn": string[], "requirementIds": string[], "acceptance": string[], "writePaths": string[], "inputs": string[], "outputs": string[], "apiContracts": string[], "dod": string[], "estimate": { "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "changedLoc": { "optimistic": number, "mostLikely": number, "pessimistic": number } }, "optimisticHours"?: number, "mostLikelyHours"?: number, "pessimisticHours"?: number, "storyPoints"?: number } }], "delphi": { "seats": [{ "seat": "estimator-1", "perspective": string, "estimates": [{ "taskId": string, "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "changedLoc": { "optimistic": number, "mostLikely": number, "pessimistic": number } } }] }] } }',
  ].join('\n');
}

function formatDelphiTaskLines(tasks) {
  return tasks.map(task => {
    const id = String(task?.id || '').trim();
    const title = String(task?.title || id).trim();
    const description = String(task?.description || '').trim();
    return `- ${id}: ${title}${description ? ` — ${description}` : ''}`;
  });
}

function formatDelphiSpreadLines(tasks, spreadsById) {
  return tasks.map(task => {
    const id = String(task?.id || '').trim();
    const spreads = spreadsById[id];
    if (!spreads) return `- ${id}: 未提供上一轮差异`;
    const parts = Object.entries(spreads).map(([key, value]) => `${key}=${value}`);
    return `- ${id}: ${parts.join(', ')}`;
  });
}

function formatDelphiHighestLowestLines(tasks, highestLowestById) {
  return tasks.map(task => {
    const id = String(task?.id || '').trim();
    const detail = highestLowestById[id];
    if (!detail) return `- ${id}: 未提供最高/最低席位`;
    const parts = Object.entries(detail).map(([key, value]) => (
      `${key}: high=${value?.highSeat ?? '?'} (${value?.high ?? '未提供'}), low=${value?.lowSeat ?? '?'} (${value?.low ?? '未提供'})`
    ));
    return `- ${id}: ${parts.join(', ')}`;
  });
}

/**
 * @param {{ round?: number, seat: string, tasks?: Array<any>, spec?: { title?: string }, spreadsById?: Record<string, any>, highestLowestById?: Record<string, any> }} options
 */
export function buildWidebandDelphiMessages({ round = 1, seat, tasks = [], spec = {}, spreadsById = {}, highestLowestById = {} }) {
  const perspectives = {
    'estimator-1': '实现工作量视角：重点考虑代码结构、文件数量、编码轮次和实现复杂度。',
    'estimator-2': '契约与依赖视角：重点考虑接口契约、跨模块依赖、数据模型约束和集成成本。',
    'estimator-3': '测试与返工风险视角：重点考虑测试覆盖、边界条件、返工概率和验收风险。',
  };
  const system = [
    'You are one independent estimator in a Wideband Delphi estimation panel.',
    perspectives[seat] || perspectives['estimator-1'],
    'Return ONLY a JSON object. Do not vote and do not copy other seats.',
    'For each assigned task, provide three-point estimates for modelCalls, codingRounds, changedLoc.',
    'Each metric is { optimistic: number, mostLikely: number, pessimistic: number } with 0 <= optimistic <= mostLikely <= pessimistic.',
    'Expected value is (optimistic + 4 * mostLikely + pessimistic) / 6; round to 2 decimals when reporting.',
    'If information is missing, omit that task or metric; never invent a value.',
  ].join('\n');

  const taskLines = formatDelphiTaskLines(tasks);
  const round2Sections = round > 1
    ? [
      '## Previous round spreads (highest and lowest estimates must explain their reasons)',
      formatDelphiSpreadLines(tasks, spreadsById).join('\n') || '未提供',
      '## Previous round highest / lowest seats',
      formatDelphiHighestLowestLines(tasks, highestLowestById).join('\n') || '未提供',
    ]
    : [];

  const userContent = [
    `## Project: ${spec?.title || 'Web 应用'}`,
    `## Round: ${round}`,
    `## Your seat: ${seat}`,
    '## Tasks to estimate',
    taskLines.join('\n') || '未提供任务',
    ...round2Sections,
    'Return ONLY JSON: { "estimates": [{ "taskId": string, "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { ... }, "changedLoc": { ... } } }] }',
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: userContent },
  ];
}

export function buildPmPlanMessages({ requirements, spec, designReviewFindings = null, estimateCalibration = null, planningPolicy }) {
  const findingsText = Array.isArray(designReviewFindings) && designReviewFindings.length
    ? `## Pre-Coding Design Review Blocking Findings (MUST address in revised plan)\n${designReviewFindings.map(f => `- [${f.id}] ${f.title} (${f.target || 'planning'}): ${f.detail}`).join('\n')}`
    : '';
  const calibrationText = formatCalibrationPromptSection(estimateCalibration);
  const userContent = [
    '## Confirmed Design Specification',
    JSON.stringify(buildMachineHandoff({ fromNode: 'spec', toNode: 'planning', payload: planningSpecPayload(spec) })),
    ...(spec.sliceOutline ? [
      '## SHARED OUTLINE (detailed request/response schemas are reviewed just before coding each slice)',
      JSON.stringify(spec.sliceOutline),
      'For each API index entry assign the owner REQ to its implementing src/ task. Keep one primary server writer per REQ. Plan API work before dependent UI work. Plan every user journey and at least one public/ task.',
      'Each task in the JSON schema MUST additionally specify sliceId (unique string) and ownedTestPath. Each src/ task must write exactly one dedicated test ALSO listed inside its 3 writePaths. A public-only task must set ownedTestPath:null unless it owns a test. Include src/app.mjs in the first slice. Prefer a short ordered chain when files are shared.',
      'Task apiContracts list the relevant agreed methods, paths and invariants. Do not invent detailed response schemas or new routes.',
    ] : []),
    ...frozenApiContractSection(spec.apiContract, 'Frozen HTTP API Contract (plan against these complete endpoints)'),
    calibrationText,
    findingsText,
    `## Raw Requirements\n${String(requirements || '').trim()}`,
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: buildPmPlanSystemPrompt({ planningPolicy }) },
    { role: 'user', content: userContent },
  ];
}
export function planningSpecPayload(spec) {
  const { title, persistenceRequired, requirements, apiRoutes, dataModel, uiFlows, edgeCases, nonFunctionalRequirements, summary, features } = spec;
  return { title, persistenceRequired, requirements: requirements?.map(({ id, title, description }) => ({ id, title, description })),
    apiRoutes, dataModel, uiFlows, edgeCases, nonFunctionalRequirements, summary, features };
}

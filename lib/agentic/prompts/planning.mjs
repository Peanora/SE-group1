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
    '- Also return `delphi.seats`: exactly 3 independent estimator seats (`estimator-1`, `estimator-2`, `estimator-3`) with different perspectives; each seat returns `estimates: [{ taskId, metrics }]` for every task. Do not copy another seat.',
    '- Write concise Chinese titles, descriptions, phases, owners, acceptance criteria, inputs, outputs, and writePaths.',
    'Return ONLY a JSON object:',
    '{ "architecture": { "overview": string, "layers": [{ "name": string, "responsibility": string, "files": string[] }], "dataFlow": string, "persistence": string, "verificationStrategy": string }, "tasks": [{ "id": "TASK-001", "title": string, "description": string, "phase": string, "owner": string, "dependsOn": string[], "requirementIds": string[], "acceptance": string[], "writePaths": string[], "inputs": string[], "outputs": string[], "estimate": { "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "changedLoc": { "optimistic": number, "mostLikely": number, "pessimistic": number } }, "optimisticHours"?: number, "mostLikelyHours"?: number, "pessimisticHours"?: number, "storyPoints"?: number } }], "delphi": { "seats": [{ "seat": "estimator-1", "perspective": string, "estimates": [{ "taskId": string, "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "changedLoc": { "optimistic": number, "mostLikely": number, "pessimistic": number } } }] }] } }',
  ].join('\n');
}

/**
 * @param {{ round: number, spreadLines: string[], highestLowestLines: string[] }} options
 * @returns {string[]}
 */
function buildPreviousRoundLines({ round, spreadLines, highestLowestLines }) {
  if (round <= 1) return [];
  return [
    '## Previous round spreads (highest and lowest estimates must explain their reasons)',
    spreadLines.join('\n') || '未提供',
    '## Previous round highest / lowest seats',
    highestLowestLines.join('\n') || '未提供',
  ];
}

/**
 * @param {{
 *   round?: number,
 *   seat?: string,
 *   tasks?: Array<{ id?: string, title?: string, description?: string }>,
 *   spec?: { title?: string, [key: string]: unknown },
 *   spreadsById?: Record<string, Record<string, number|string>>,
 *   highestLowestById?: Record<string, Record<string, { highSeat?: string, lowSeat?: string, high?: number, low?: number }>>
 * }} options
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

  const taskLines = tasks.map(task => {
    const id = String(task?.id || '').trim();
    const title = String(task?.title || id).trim();
    const description = String(task?.description || '').trim();
    return `- ${id}: ${title}${description ? ` — ${description}` : ''}`;
  });
  const spreadLines = tasks.map(task => {
    const id = String(task?.id || '').trim();
    const spreads = spreadsById[id];
    if (!spreads) return `- ${id}: 未提供上一轮差异`;
    const parts = Object.entries(spreads).map(([key, value]) => `${key}=${value}`);
    return `- ${id}: ${parts.join(', ')}`;
  });

  const highestLowestLines = tasks.map(task => {
    const id = String(task?.id || '').trim();
    const detail = highestLowestById[id];
    if (!detail) return `- ${id}: 未提供最高/最低席位`;
    const parts = Object.entries(detail).map(([key, value]) => (
      `${key}: high=${value?.highSeat ?? '?'} (${value?.high ?? '未提供'}), low=${value?.lowSeat ?? '?'} (${value?.low ?? '未提供'})`
    ));
    return `- ${id}: ${parts.join(', ')}`;
  });

  const userContent = [
    `## Project: ${spec?.title || 'Web 应用'}`,
    `## Round: ${round}`,
    `## Your seat: ${seat}`,
    '## Tasks to estimate',
    taskLines.join('\n') || '未提供任务',
    ...buildPreviousRoundLines({ round, spreadLines, highestLowestLines }),
    'Return ONLY JSON: { "estimates": [{ "taskId": string, "metrics": { "modelCalls": { "optimistic": number, "mostLikely": number, "pessimistic": number }, "codingRounds": { ... }, "changedLoc": { ... } } }] }',
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: userContent },
  ];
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

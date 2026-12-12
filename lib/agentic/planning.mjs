import { createHash } from 'node:crypto';
import { normalizeApiContract } from './api-contract.mjs';
import { extractJsonObject } from './llm.mjs';
import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './prompts/contract.mjs';
import { buildPmPlanMessages, buildWidebandDelphiMessages } from './prompts/planning.mjs';
import { compileWorkItems, architectureFromOutline } from './slices/plan.mjs';
import { computeCpmSchedule, normalizeTaskEstimate, renderSchedulePlanMarkdown } from './schedule.mjs';

export { PLATFORM_RUNTIME_CONTRACT_SUMMARY, computeCpmSchedule, renderSchedulePlanMarkdown };

const hash = value => createHash('sha256').update(value).digest('hex');

const DELPHI_METRIC_KEYS = ['modelCalls', 'codingRounds', 'changedLoc'];
const DELPHI_SEATS = [
  { id: 'estimator-1', perspective: '实现工作量' },
  { id: 'estimator-2', perspective: '契约与依赖' },
  { id: 'estimator-3', perspective: '测试与返工风险' },
];
export const WIDEBAND_SPREAD_THRESHOLD = 0.5;
export const MAX_TASK_WRITE_PATHS = 3;
const TEST_FILE_PATTERN = /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u;
const roundDelphiNumber = value => Number(Number(value).toFixed(2));

export function median(values) {
  const nums = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length) return undefined;
  const middle = Math.floor(nums.length / 2);
  return nums.length % 2 === 1
    ? nums[middle]
    : (nums[middle - 1] + nums[middle]) / 2;
}

export function computeSpread(values) {
  const nums = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite);
  if (!nums.length) return 0;
  const max = Math.max(...nums);
  const min = Math.min(...nums);
  const med = median(nums);
  return med > 0 ? roundDelphiNumber((max - min) / med) : (max > 0 ? Infinity : 0);
}

function emptyDelphiMetric() {
  return {
    source: 'omitted',
    optimistic: undefined,
    mostLikely: undefined,
    pessimistic: undefined,
    expected: undefined,
    stdDev: undefined,
  };
}

function emptyDelphiMetrics() {
  return Object.fromEntries(DELPHI_METRIC_KEYS.map(key => [key, emptyDelphiMetric()]));
}

function normalizeDelphiMetrics(rawMetrics) {
  const normalized = normalizeTaskEstimate({ metrics: rawMetrics && typeof rawMetrics === 'object' ? rawMetrics : {} });
  const result = {};
  for (const key of DELPHI_METRIC_KEYS) {
    const metric = normalized.metrics[key];
    result[key] = metric.source === 'provided' ? { ...metric, source: 'provided' } : emptyDelphiMetric();
  }
  return result;
}

function extractDelphiEstimates(content, validTaskIds) {
  const parsed = extractJsonObject(content);
  const list = Array.isArray(parsed?.estimates) ? parsed.estimates : [];
  const estimates = new Map();
  for (const item of list) {
    const taskId = String(item?.taskId || '').trim();
    if (!validTaskIds.has(taskId)) continue;
    estimates.set(taskId, normalizeDelphiMetrics(item?.metrics));
  }
  return estimates;
}

function normalizeProvidedDelphiSeats(rawSeats, tasks) {
  const validTaskIds = new Set(tasks.map(task => String(task.id).trim()));
  const list = Array.isArray(rawSeats) ? rawSeats : [];
  const results = [];
  for (const definition of DELPHI_SEATS) {
    const raw = list.find(item => String(item?.seat || item?.id || '').trim() === definition.id);
    if (!raw) continue;
    const estimates = new Map();
    for (const item of (Array.isArray(raw.estimates) ? raw.estimates : [])) {
      const taskId = String(item?.taskId || '').trim();
      if (!validTaskIds.has(taskId)) continue;
      estimates.set(taskId, normalizeDelphiMetrics(item?.metrics));
    }
    results.push({ seat: definition, metricsByTaskId: estimates, receipt: null });
  }
  return results;
}

async function requestDelphiSeat({ llm, tracer, signal, round, seat, tasks, spec, spreadsById, highestLowestById = {}, validTaskIds }) {
  const messages = buildWidebandDelphiMessages({ round, seat: seat.id, tasks, spec, spreadsById, highestLowestById });
  const purpose = `wideband_delphi_round${round}_${seat.id}`;
  try {
    const res = await llm.chat({
      signal,
      role: 'engineering',
      purpose,
      jsonMode: true,
      maxOutputTokens: 4096,
      messages,
    });
    tracer?.recordPrompt('planning', {
      role: 'engineering',
      purpose,
      model: res.receipt?.model,
      messages,
      responsePreview: res.content,
      durationMs: res.receipt?.durationMs,
      inputTokens: res.receipt?.inputTokens,
      outputTokens: res.receipt?.outputTokens,
    });
    return {
      seat,
      metricsByTaskId: extractDelphiEstimates(res.content, validTaskIds),
      receipt: res.receipt ?? null,
    };
  } catch (error) {
    // 调用方主动取消不是“这一席没估”，不能被当成普通缺失吞掉。
    if (signal?.aborted) throw error;
    return {
      seat,
      metricsByTaskId: new Map(),
      receipt: null,
      error: { message: error?.message || String(error), aborted: false },
    };
  }
}

function buildDelphiSeatEntries(seatResults, taskId) {
  return seatResults.map(({ seat, metricsByTaskId }) => ({
    seat: seat.id,
    perspective: seat.perspective,
    metrics: metricsByTaskId.get(taskId) ?? emptyDelphiMetrics(),
  }));
}

function buildDelphiRoundRecord({ round, seatResults, taskId, threshold }) {
  const seats = buildDelphiSeatEntries(seatResults, taskId);
  const spreads = {};
  const triggers = [];
  const highestLowest = {};

  for (const key of DELPHI_METRIC_KEYS) {
    const values = seats.map(entry => entry.metrics[key]?.expected).filter(Number.isFinite);
    const spread = computeSpread(values);
    spreads[key] = spread;
    if (spread > threshold) {
      triggers.push(key);
      if (values.length) {
        const high = Math.max(...values);
        const low = Math.min(...values);
        const highSeat = seats.find(entry => entry.metrics[key]?.expected === high)?.seat;
        const lowSeat = seats.find(entry => entry.metrics[key]?.expected === low)?.seat;
        highestLowest[key] = { highSeat, lowSeat, high, low };
      }
    }
  }

  return { round, seats, spreads, triggered: triggers.length > 0, triggers, highestLowest };
}

function buildDelphiFinal(roundRecord) {
  const medians = {};
  const metrics = emptyDelphiMetrics();
  for (const key of DELPHI_METRIC_KEYS) {
    const candidates = roundRecord.seats
      .map(entry => ({ seat: entry.seat, metric: entry.metrics[key] }))
      .filter(entry => entry.metric?.source === 'provided' && Number.isFinite(entry.metric.expected));
    const med = median(candidates.map(entry => entry.metric.expected));
    medians[key] = med;
    if (med === undefined) continue;
    const chosen = candidates
      .slice()
      .sort((a, b) => Math.abs(a.metric.expected - med) - Math.abs(b.metric.expected - med))[0];
    metrics[key] = { ...chosen.metric, expected: med, source: 'delphi' };
  }
  return {
    sourceRound: roundRecord.round,
    source: roundRecord.round === 2 ? 'round2_median' : 'round1_median',
    medians,
    metrics,
  };
}

function initDelphiResultTasks(list) {
  return list.map(task => ({
    taskId: String(task.id).trim(),
    title: String(task.title || task.id).trim(),
    rounds: [],
    triggeredSecondRound: false,
    final: {
      sourceRound: 0,
      source: 'unavailable',
      medians: Object.fromEntries(DELPHI_METRIC_KEYS.map(key => [key, undefined])),
      metrics: emptyDelphiMetrics(),
    },
  }));
}

function buildUnavailableDelphi({ threshold, resultTasks, taskCount, reason, errors = [] }) {
  return {
    source: 'unavailable',
    threshold,
    reason,
    errors,
    tasks: resultTasks,
    summary: { taskCount, secondRoundTaskIds: [], skippedSecondRoundTaskIds: [], llmCalls: 0 },
  };
}

function checkDelphiPreconditions({ llm, providedRound1, missingSeats, allowSeatCalls, tracer }) {
  if (!llm && !providedRound1.length) return 'no_llm';
  if (!llm && missingSeats.length) return 'incomplete_provided_seats';
  if (!missingSeats.length || allowSeatCalls) return null;
  if (!providedRound1.length) return 'seats_not_provided';
  tracer?.recordPrompt?.('planning', {
    role: 'engineering',
    purpose: 'wideband_delphi_partial_seats',
    messages: [],
    responsePreview: `provided=${providedRound1.map(entry => entry.seat.id).join(',')} missing=${missingSeats.map(seat => seat.id).join(',')}`,
  });
  return null;
}

async function runDelphiSeatRound(ctx, { round, roundTasks, spreadsById = {}, seatDefs = DELPHI_SEATS, highestLowestById = {} }) {
  const seatResults = [];
  for (const seat of seatDefs) {
    const result = await requestDelphiSeat({
      llm: ctx.llm,
      tracer: ctx.tracer,
      signal: ctx.signal,
      round,
      seat,
      tasks: roundTasks,
      spec: ctx.spec,
      spreadsById,
      highestLowestById,
      validTaskIds: ctx.validTaskIds,
    });
    ctx.calledSeatCount += 1;
    if (result.error) ctx.seatFailures.push({ seat: seat.id, round, ...result.error });
    seatResults.push(result);
    ctx.llmCalls += 1;
  }
  return seatResults;
}

function recordDelphiRoundForTasks(tasks, byId, { round, seatResults, threshold }) {
  for (const task of tasks) {
    const taskId = String(task.id).trim();
    byId.get(taskId).rounds.push(buildDelphiRoundRecord({ round, seatResults, taskId, threshold }));
  }
}

function finalizeDelphiTasks(resultTasks) {
  for (const task of resultTasks) {
    const selectedRound = task.rounds.find(record => record.round === 2) ?? task.rounds[0];
    task.triggeredSecondRound = task.rounds.length > 1;
    task.final = buildDelphiFinal(selectedRound);
  }
}

async function executeDelphiSecondRound(roundCtx, { triggeredTasks, byId, threshold }) {
  const spreadsById = Object.fromEntries(triggeredTasks.map(task => {
    const id = String(task.id).trim();
    return [id, byId.get(id).rounds[0].spreads];
  }));
  const highestLowestById = Object.fromEntries(triggeredTasks.map(task => {
    const id = String(task.id).trim();
    return [id, byId.get(id).rounds[0].highestLowest ?? {}];
  }));
  const round2Seats = await runDelphiSeatRound(roundCtx, { round: 2, roundTasks: triggeredTasks, spreadsById, highestLowestById });
  recordDelphiRoundForTasks(triggeredTasks, byId, { round: 2, seatResults: round2Seats, threshold });
}

function normalizeDelphiOptions(options = {}) {
  return {
    tasks: Array.isArray(options.tasks) ? options.tasks : [],
    spec: options.spec ?? {},
    llm: options.llm ?? null,
    tracer: options.tracer ?? null,
    signal: options.signal,
    threshold: options.threshold ?? WIDEBAND_SPREAD_THRESHOLD,
    providedSeats: options.providedSeats ?? null,
    allowSeatCalls: options.allowSeatCalls ?? true,
  };
}

export async function runWidebandDelphi(options = {}) {
  const { tasks, spec, llm, tracer, signal, threshold, providedSeats, allowSeatCalls } = normalizeDelphiOptions(options);
  const list = tasks.filter(task => task && String(task.id || '').trim());
  const resultTasks = initDelphiResultTasks(list);
  if (!list.length) return buildUnavailableDelphi({ threshold, resultTasks, taskCount: 0, reason: 'no_tasks' });

  const providedRound1 = providedSeats ? normalizeProvidedDelphiSeats(providedSeats, list) : [];
  const missingSeats = DELPHI_SEATS.filter(definition => !providedRound1.some(entry => entry.seat.id === definition.id));
  const blockReason = checkDelphiPreconditions({ llm, providedRound1, missingSeats, allowSeatCalls, tracer });
  if (blockReason) return buildUnavailableDelphi({ threshold, resultTasks, taskCount: list.length, reason: blockReason });

  const byId = new Map(resultTasks.map(task => [task.taskId, task]));
  const roundCtx = {
    llm, tracer, signal, spec,
    validTaskIds: new Set(list.map(task => String(task.id).trim())),
    seatFailures: [], calledSeatCount: 0, llmCalls: 0,
  };

  const round1Seats = providedRound1.slice();
  if (missingSeats.length && allowSeatCalls) {
    round1Seats.push(...await runDelphiSeatRound(roundCtx, { round: 1, roundTasks: list, seatDefs: missingSeats }));
  }
  if (roundCtx.calledSeatCount > 0 && roundCtx.seatFailures.length === roundCtx.calledSeatCount) {
    return buildUnavailableDelphi({ threshold, resultTasks, taskCount: list.length, reason: 'all_seats_failed', errors: roundCtx.seatFailures });
  }

  const seatOrder = new Map(DELPHI_SEATS.map((seat, index) => [seat.id, index]));
  round1Seats.sort((a, b) => (seatOrder.get(a.seat.id) ?? 99) - (seatOrder.get(b.seat.id) ?? 99));
  recordDelphiRoundForTasks(list, byId, { round: 1, seatResults: round1Seats, threshold });

  const triggeredTasks = list.filter(task => byId.get(String(task.id).trim()).rounds[0].triggered);
  const runSecondRound = Boolean(llm && allowSeatCalls);
  if (triggeredTasks.length && runSecondRound) await executeDelphiSecondRound(roundCtx, { triggeredTasks, byId, threshold });

  finalizeDelphiTasks(resultTasks);
  const triggeredIds = triggeredTasks.map(task => String(task.id).trim());
  return {
    source: 'wideband_delphi',
    threshold,
    tasks: resultTasks,
    summary: {
      taskCount: list.length,
      providedSeatIds: providedRound1.map(entry => entry.seat.id),
      secondRoundTaskIds: triggeredIds,
      skippedSecondRoundTaskIds: runSecondRound ? [] : triggeredIds,
      llmCalls: roundCtx.llmCalls,
    },
  };
}

const PLATFORM_READONLY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'server.mjs',
  'src/server.js',
  'src/server.mjs',
  'start-here.md',
  '.env',
  '.env.example',
  '.gitignore',
]);

export function sanitizePlannedFilePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
  if (!cleaned || cleaned.includes('..')) return null;
  const lower = cleaned.toLowerCase();
  if (
    PLATFORM_READONLY_FILES.has(lower)
    || lower.startsWith('runtime/')
    || lower.startsWith('.platform/')
    || lower.startsWith('.git/')
    || lower.startsWith('.env')
  ) {
    return null;
  }
  if (/^tests\/.+\.test\.js$/u.test(cleaned)) {
    cleaned = cleaned.replace(/\.test\.js$/u, '.test.mjs');
  }
  if (!/^(?:src\/|public\/|tests\/|migrations\/|docs\/|README\.md$)/u.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export const AGENTIC_WORKFLOW_TEMPLATES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    label: '完整 SE 工作流（推荐）',
    description: '需求 → 设计规格（作业1） → PM 任务拆解与编排 DAG（作业2） → 工具循环编码自检 → 独立验收与三分类审查 → ZIP 冷启复验与全流程追溯（作业3）。',
    includePmPlanning: true,
  }),
  fast: Object.freeze({
    id: 'fast',
    label: '轻量快速工作流',
    description: '跳过 PM 规划模型调用，用精简规格直接驱动编码、独立验收与 ZIP 复验，仍保留基础任务视图与追溯记录，适合小型工具原型。',
    includePmPlanning: false,
  }),
});

export function normalizeWorkflowTemplate(value) {
  return value === 'fast' ? 'fast' : 'standard';
}

function normalizeStringList(items) {
  return Array.isArray(items) ? items.map(item => String(item).trim()).filter(Boolean) : [];
}

function normalizeSpecRequirementItem(item, idx) {
  if (!item || typeof item !== 'object') return null;
  const title = String(item.title || item.summary || '').trim();
  const description = String(item.description || item.detail || title).trim();
  if (!title && !description) return null;
  const id = typeof item.id === 'string' && /^REQ-\d+$/u.test(item.id.trim())
    ? item.id.trim()
    : `REQ-${String(idx + 1).padStart(3, '0')}`;
  return {
    id,
    title: title || description.slice(0, 40),
    description,
    sourceQuote: String(item.sourceQuote || description).trim(),
  };
}

function buildFallbackSpecRequirements(features, requirements) {
  const bullets = features.length ? features : [String(requirements || '').trim().slice(0, 200) || '实现用户需求的核心功能'];
  return bullets.map((line, idx) => ({
    id: `REQ-${String(idx + 1).padStart(3, '0')}`,
    title: line.length > 36 ? `${line.slice(0, 36)}…` : line,
    description: line,
    sourceQuote: line,
  }));
}

function normalizeSpecNfrs(rawNfrs) {
  return (Array.isArray(rawNfrs) ? rawNfrs : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const requirement = String(item.requirement || item.description || '').trim();
      const metric = String(item.metric || '').trim();
      const testableClause = String(item.testableClause || metric || requirement).trim();
      if (!requirement && !testableClause) return null;
      const id = typeof item.id === 'string' && /^NFR-\d+$/u.test(item.id.trim())
        ? item.id.trim()
        : `NFR-${String(idx + 1).padStart(3, '0')}`;
      return {
        id,
        ...(item.owner && { owner: item.owner }),
        category: String(item.category || 'usability').trim().toLowerCase(),
        requirement: requirement || testableClause,
        metric: metric || testableClause,
        testableClause,
      };
    })
    .filter(Boolean);
}

export function normalizeSpec(parsed, requirements = '') {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const features = normalizeStringList(raw.features);
  const rawReqs = Array.isArray(raw.requirements) ? raw.requirements : [];
  let structuredReqs = rawReqs.map(normalizeSpecRequirementItem).filter(Boolean);
  if (!structuredReqs.length) structuredReqs = buildFallbackSpecRequirements(features, requirements);

  const seenIds = new Set();
  structuredReqs = structuredReqs.map((req, idx) => {
    const id = seenIds.has(req.id) ? `REQ-${String(idx + 1).padStart(3, '0')}` : req.id;
    seenIds.add(id);
    return { ...req, id };
  });

  const nonFunctionalRequirements = normalizeSpecNfrs(raw.nonFunctionalRequirements);
  const spec = {
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Web Application',
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    persistenceRequired: Boolean(raw.persistenceRequired),
    features,
    dataModel: normalizeStringList(raw.dataModel),
    apiRoutes: normalizeStringList(raw.apiRoutes),
    ...(Object.hasOwn(raw, 'apiContract') ? { apiContract: normalizeApiContract(raw.apiContract, seenIds) } : {}),
    uiFlows: normalizeStringList(raw.uiFlows),
    edgeCases: normalizeStringList(raw.edgeCases),
    requirements: structuredReqs,
    ...(nonFunctionalRequirements.length ? { nonFunctionalRequirements } : {}),
  };
  return { spec, specHash: hash(JSON.stringify(spec)) };
}

function renderApiContractMarkdown(contract) {
  if (!contract?.endpoints.length) return '';
  const cell = value => String(value).replace(/\|/gu, '&#124;').replace(/\r?\n/gu, ' ');
  const rows = contract.endpoints.flatMap(endpoint => endpoint.responses.map(response =>
    [endpoint.id, endpoint.method + ' ' + endpoint.path, endpoint.requirementIds.join(', '),
      response.name + ' — ' + response.condition, response.status, response.mediaType || '—', JSON.stringify(response.body)]
      .map(cell).join(' | ')));
  return [
    '## Frozen HTTP API Contract (v' + contract.version + ')', '',
    '| ID | Route | Requirements | Scenario | Status | Media type | Body |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(row => '| ' + row + ' |'), '',
  ].join('\n');
}

export function renderSpecMarkdown(spec, rawRequirements = '') {
  const section = (title, items) => items?.length
    ? `## ${title}\n\n${items.map(item => `- ${item}`).join('\n')}\n`
    : '';
  const reqRows = (spec.requirements || []).map(req =>
    `### ${req.id} ${req.title}\n\n${req.description}\n`,
  ).join('\n');
  return [
    `# 设计规格：${spec.title}`,
    '',
    spec.summary || '基于原始需求整理的结构化设计规格。',
    '',
    `- **持久化要求**：${spec.persistenceRequired ? '需要本地 SQLite 持久化并在服务重启后保留数据' : '轻量状态 / 可选持久化'}`,
    `- **需求条款数**：${spec.requirements?.length ?? 0} 条`,
    '',
    '## 核心需求条款',
    '',
    reqRows || '- 依据原始需求实现全部功能。',
    section('数据模型与存储', spec.dataModel),
    section('接口契约（HTTP API）', spec.apiRoutes),
    renderApiContractMarkdown(spec.apiContract),
    section('前端页面与交互流程', spec.uiFlows),
    section('边界条件与异常处理', spec.edgeCases),
    rawRequirements?.trim() ? `## 原始需求快照\n\n${rawRequirements.trim()}\n` : '',
  ].filter(Boolean).join('\n').trim() + '\n';
}

function breaksCycle(tasksById, fromId, toId) {
  // Check whether `fromId` is reachable from `toId` via existing dependsOn links.
  const visited = new Set();
  const stack = [toId];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === fromId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = tasksById.get(cur);
    for (const dep of node?.dependsOn ?? []) stack.push(dep);
  }
  return false;
}

function resolveTaskWritePaths(item) {
  const candidates = Array.isArray(item.writePaths)
    ? item.writePaths
    : (Array.isArray(item.suggestedFiles) ? item.suggestedFiles : []);
  const writePaths = [...new Set(candidates.map(p => sanitizePlannedFilePath(String(p))).filter(Boolean))];
  return writePaths.length ? writePaths : ['src/app.mjs'];
}

function normalizeRawTaskItem(item, nextNum, usedIds, validReqSet) {
  const fallbackId = `TASK-${String(nextNum).padStart(3, '0')}`;
  const rawId = typeof item.id === 'string' && /^TASK-\d+$/u.test(item.id.trim()) ? item.id.trim() : fallbackId;
  const id = usedIds.has(rawId) ? fallbackId : rawId;
  usedIds.add(id);

  const title = String(item.title || item.name || `开发任务 ${nextNum}`).trim();
  const phase = String(item.phase || item.group || '核心功能实现').trim();
  const owner = String(item.owner || item.role || '全栈工程师').trim();
  const description = String(item.description || title).trim();
  const reqRefs = normalizeStringList(item.requirementIds).filter(r => validReqSet.has(r));
  const acceptance = normalizeStringList(item.acceptance);
  const resolvedWritePaths = resolveTaskWritePaths(item);
  const inputs = normalizeStringList(item.inputs);
  const outputs = normalizeStringList(item.outputs);

  return {
    id,
    title,
    description,
    phase,
    owner,
    dependsOn: [],
    _rawDependsOn: normalizeStringList(item.dependsOn),
    requirementIds: reqRefs,
    acceptance: acceptance.length ? acceptance : [`完成「${title}」并通过自检与独立验收`],
    writePaths: resolvedWritePaths,
    suggestedFiles: resolvedWritePaths,
    inputs: inputs.length ? inputs : ['已确认的设计规格 spec.md'],
    outputs: outputs.length ? outputs : [`${title}对应源码与自测用例`],
    ...Object.fromEntries(['apiContracts', 'dod', 'testCaseIds', 'riskIds']
      .filter(key => Array.isArray(item[key]))
      .map(key => [key, normalizeStringList(item[key])])),
    estimate: normalizeTaskEstimate(item.estimate, { writePaths: resolvedWritePaths, requirementIds: reqRefs }),
    workflowModule: { name: title, group: phase },
  };
}

function resolveAcyclicDependencies(cleaned) {
  const byId = new Map(cleaned.map(t => [t.id, t]));
  for (const task of cleaned) {
    const deps = [];
    for (const depId of new Set(task._rawDependsOn)) {
      if (depId === task.id || !byId.has(depId) || breaksCycle(byId, task.id, depId)) continue;
      deps.push(depId);
    }
    task.dependsOn = deps;
    delete task._rawDependsOn;
  }
}

export function normalizeTaskDag(rawTasks, spec, { planningPolicy = null } = {}) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const validReqSet = new Set(reqIds);
  const cleaned = [];
  const usedIds = new Set();

  for (const item of (Array.isArray(rawTasks) ? rawTasks : [])) {
    if (!item || typeof item !== 'object') continue;
    const task = normalizeRawTaskItem(item, cleaned.length + 1, usedIds, validReqSet);
    const slice = planningPolicy === 'vertical_slices' ? {
      sliceId: String(item.sliceId ?? task.id).trim(),
      ownedTestPath: item.ownedTestPath === undefined
        ? task.writePaths.find(file => TEST_FILE_PATTERN.test(file)) ?? null
        : sanitizePlannedFilePath(item.ownedTestPath),
    } : {};
    cleaned.push({ ...task, ...slice });
  }
  if (!cleaned.length) return [];

  resolveAcyclicDependencies(cleaned);
  return cleaned;
}

export function analyzeTaskDag(tasks = []) {
  const list = (Array.isArray(tasks) ? tasks : []).filter(task => task && String(task.id || '').trim());
  const ids = list.map(task => String(task.id).trim());
  const known = new Set(ids);
  const remaining = new Map(ids.map(id => [id, new Set()]));

  for (const task of list) {
    const id = String(task.id).trim();
    const deps = (Array.isArray(task.dependsOn) ? task.dependsOn : [])
      .map(dep => String(dep).trim())
      // 自环也是环，不能被过滤掉；只排除空值和指向未知任务的依赖。
      .filter(dep => dep && known.has(dep));
    remaining.set(id, new Set(deps));
  }

  const layers = [];
  const placed = new Set();
  while (remaining.size) {
    const ready = [...remaining.keys()].filter(id => [...remaining.get(id)].every(dep => placed.has(dep)));
    if (!ready.length) break;
    layers.push(ready);
    for (const id of ready) {
      remaining.delete(id);
      placed.add(id);
    }
  }

  const cyclicTaskIds = [...remaining.keys()];
  return {
    layers,
    depth: layers.length,
    width: layers.reduce((max, layer) => Math.max(max, layer.length), 0),
    acyclic: cyclicTaskIds.length === 0,
    cyclicTaskIds,
  };
}

export function validateRequirementCoverage(rawTasks = [], spec = {}) {
  const required = (spec?.requirements ?? [])
    .map(req => String(req?.id || '').trim())
    .filter(Boolean);
  const requiredSet = new Set(required);
  const covered = new Set();
  for (const task of (Array.isArray(rawTasks) ? rawTasks : [])) {
    for (const ref of (Array.isArray(task?.requirementIds) ? task.requirementIds : [])) {
      const id = String(ref).trim();
      if (requiredSet.has(id)) covered.add(id);
    }
  }
  return {
    required,
    covered: required.filter(id => covered.has(id)),
    uncovered: required.filter(id => !covered.has(id)),
  };
}

function findWeakAcceptanceTasks(rawTasks, tasks) {
  const candidates = Array.isArray(rawTasks) ? rawTasks.filter(task => task && typeof task === 'object') : [];
  return (candidates.length ? candidates : tasks).flatMap((task, index) => {
    const criteria = normalizeStringList(task.acceptance);
    return criteria.length && criteria.every(criterion => [...criterion].length >= 6)
      ? [] : [tasks[index]?.id ?? task.id ?? `TASK-${String(index + 1).padStart(3, '0')}`];
  });
}

function validateSliceOwnership(task, owners, sliceIds, errors) {
  const tests = task.writePaths.filter(file => file.startsWith('tests/'));
  const backend = task.writePaths.some(file => file.startsWith('src/'));
  if (tests.length > 1 || (backend && tests.length !== 1)
    || tests.some(file => !TEST_FILE_PATTERN.test(file)) || (tests[0] ?? null) !== task.ownedTestPath) {
    errors.push(task.id + ' must correctly declare its dedicated tests/*.test.mjs path (required for src/ slices).');
  }
  for (const file of tests) {
    const key = file.toLowerCase();
    if (owners.has(key)) errors.push(task.id + ' and ' + owners.get(key) + ' share test ownership of ' + file);
    owners.set(key, task.id);
  }
  if (!task.sliceId || sliceIds.has(task.sliceId)) errors.push(task.id + ' must have a unique sliceId.');
  sliceIds.add(task.sliceId);
}

function hasExactSlicePaths(paths) {
  return Array.isArray(paths) && paths.length > 0
    && paths.every(file => typeof file === 'string' && sanitizePlannedFilePath(file) === file
      && /\.[^/]+$/u.test(file) && !/[\u0000-\u001f:\\]/u.test(file)
      && file.split('/').every(segment => segment && segment !== '.'))
    && new Set(paths.map(file => file.toLowerCase())).size === paths.length;
}

function verifyOrderedWriters(task, writers, byId, errors) {
  for (const file of task.writePaths) {
    const key = file.toLowerCase();
    const others = writers.get(key) ?? [];
    for (const other of others) {
      if (!breaksCycle(byId, other, task.id) && !breaksCycle(byId, task.id, other)) {
        errors.push(task.id + ' and ' + other + ' write ' + file + ' without an ordering dependency.');
      }
    }
    writers.set(key, [...others, task.id]);
  }
}

function validateVerticalSlices(tasks, rawTasks, layers) {
  const errors = [];
  const byId = new Map(tasks.map(task => [task.id, task]));
  const owners = new Map();
  const sliceIds = new Set();
  const writers = new Map();
  const distinctPaths = new Set(tasks.flatMap(task => task.writePaths));
  if (distinctPaths.size >= 6 && distinctPaths.size <= 8 && (tasks.length < 3 || tasks.length > 4)) {
    errors.push('A 6–8 file app requires 3–4 vertical slices.');
  }
  if (!byId.get(layers[0]?.[0])?.writePaths.includes('src/app.mjs')) {
    errors.push('The first runnable slice must own src/app.mjs and start the server.');
  }
  for (const [index, task] of tasks.entries()) {
    if (!task.requirementIds?.length || !hasExactSlicePaths(rawTasks[index]?.writePaths)) {
      errors.push(task.id + ' requires requirementIds and explicit, exact, writable file paths.');
    }
    if (!task.writePaths.some(file => /^(?:src|public)\//u.test(file))) {
      errors.push(task.id + ' must implement a business capability in src/ or public/.');
    }
    validateSliceOwnership(task, owners, sliceIds, errors);
    verifyOrderedWriters(task, writers, byId, errors);
  }
  return errors;
}

export function validateTaskDagStructure({ rawTasks = [], tasks = [], spec = {}, strictAcceptance = false, planningPolicy = null } = {}) {
  const analysis = analyzeTaskDag(tasks);
  // 环检测必须看模型原始输出：normalizeTaskDag 会静默修掉依赖，
  // 用清洗后的 tasks 检测会把真环报成通过。
  const cycleAnalysis = analyzeTaskDag(rawTasks);
  const coverage = validateRequirementCoverage(rawTasks, spec);
  const oversizedTaskIds = (Array.isArray(tasks) ? tasks : [])
    .filter(task => (Array.isArray(task?.writePaths) ? task.writePaths.length : 0) > MAX_TASK_WRITE_PATHS)
    .map(task => String(task.id).trim());
  const acyclic = cycleAnalysis.acyclic;
  const weakAcceptanceTaskIds = strictAcceptance ? findWeakAcceptanceTasks(rawTasks, tasks) : [];
  const sliceErrors = planningPolicy === 'vertical_slices' ? validateVerticalSlices(tasks, rawTasks, analysis.layers) : [];
  const violations = [
    ['cyclic_dependencies', !acyclic],
    ['uncovered_requirements', coverage.uncovered.length],
    ['oversized_tasks', oversizedTaskIds.length],
    ['weak_acceptance', weakAcceptanceTaskIds.length],
    ['invalid_vertical_slices', sliceErrors.length],
  ].filter(([, invalid]) => invalid).map(([id]) => String(id));
  const ok = violations.length === 0;

  return {
    ok,
    status: ok ? 'ok' : 'invalid',
    violations,
    ...(sliceErrors.length ? { sliceErrors } : {}),
    maxWritePathsPerTask: MAX_TASK_WRITE_PATHS,
    depth: analysis.depth,
    width: analysis.width,
    layers: analysis.layers,
    acyclic,
    cyclicTaskIds: cycleAnalysis.cyclicTaskIds,
    requiredRequirementIds: coverage.required,
    uncoveredRequirementIds: coverage.uncovered,
    oversizedTaskIds,
    ...(strictAcceptance ? { weakAcceptanceTaskIds } : {}),
  };
}

function buildFallbackArchitecture(spec, needsDb) {
  return {
    overview: `${spec?.title || 'Web 应用'} 采用受控 Node.js HTTP 外壳（server.mjs）+ 业务路由模块（src/app.mjs）${needsDb ? ' + 本地 SQLite 数据层（src/db.mjs）' : ''} + 响应式原生前端页面（public/），前后端职责分离并通过独立测试脚本验证。`,
    layers: [
      {
        name: needsDb ? '数据与领域层' : '核心领域与状态层',
        responsibility: needsDb ? '管理 SQLite 表结构初始化、参数校验、状态流转与冲突约束' : '管理业务数据结构、状态校验与核心计算逻辑',
        files: [needsDb ? 'src/db.mjs' : 'src/model.mjs'],
      },
      {
        name: '服务端接口层',
        responsibility: '提供 REST API 路由、输入验证、结构化错误码与静态资源托管',
        files: ['src/app.mjs'],
      },
      {
        name: '响应式前端层',
        responsibility: '实现桌面端与窄屏移动端交互界面、表单反馈、筛选/状态更新与空态展示',
        files: ['public/index.html', 'public/app.js', 'public/styles.css'],
      },
      {
        name: '测试与交付验收层',
        responsibility: '单元测试、重启持久化校验、桌面/窄屏 Edge 端到端验证与 ZIP 封存复验',
        files: ['tests/app.test.mjs'],
      },
    ],
    dataFlow: '浏览器 UI 发起 JSON API 请求 → src/app.mjs 校验并调用领域/数据层 → 返回结构化 JSON 响应 → 前端局部刷新状态与列表。',
    persistence: needsDb ? '使用 Node.js 内置 node:sqlite 持久化到运行时指定数据库路径，服务重启后完整恢复。' : '内存/本地状态按规格维护。',
    verificationStrategy: '编码 Agent 先执行沙盒单测与无头 Edge 双视口冒烟；独立验收阶段运行标准 node:test HTTP/SQLite 重启持久化与桌面/窄屏 Edge 脚本，再经独立代码审查与干净目录冷启复验。',
  };
}

function buildFallbackTaskOne(needsDb, firstHalf) {
  return {
    id: 'TASK-001',
    title: needsDb ? '数据表结构与持久化模块' : '核心领域模型与业务规则',
    description: needsDb
      ? '设计并实现 SQLite 表结构、初始化迁移、基础读写方法以及关键校验/冲突约束。'
      : '设计并实现核心领域数据结构、业务计算/状态流转与输入校验逻辑。',
    phase: '数据与领域层',
    owner: '后端工程师',
    dependsOn: [],
    requirementIds: firstHalf,
    acceptance: [
      needsDb ? '支持独立数据库文件初始化，服务重启后数据完整保留' : '核心业务规则与边界校验行为符合规格',
      '所有非法输入返回清晰的结构化错误，不产生脏数据',
    ],
    writePaths: [needsDb ? 'src/db.mjs' : 'src/model.mjs'],
    inputs: ['设计规格 spec.md 中的数据模型与业务规则'],
    outputs: [needsDb ? 'src/db.mjs 数据库访问模块' : 'src/model.mjs 领域模型模块'],
  };
}

function attachCpmSchedule(tasks) {
  const schedule = computeCpmSchedule(tasks);
  const schedById = new Map(schedule.tasks.map(t => [t.id, t]));
  for (const t of tasks) {
    const cpm = schedById.get(t.id);
    if (cpm) {
      t.cpm = {
        expectedHours: cpm.expectedHours,
        stdDevHours: cpm.stdDevHours,
        es: cpm.es,
        ef: cpm.ef,
        ls: cpm.ls,
        lf: cpm.lf,
        totalFloat: cpm.totalFloat,
        freeFloat: cpm.freeFloat,
        isCritical: cpm.isCritical,
        layer: cpm.layer,
      };
    }
  }
  return schedule;
}

export function buildFallbackTaskPlan(spec, source = 'deterministic') {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const firstHalf = reqIds.slice(0, Math.max(1, Math.ceil(reqIds.length / 2)));
  const secondHalf = reqIds.slice(firstHalf.length);
  const needsDb = Boolean(spec?.persistenceRequired);

  const architecture = buildFallbackArchitecture(spec, needsDb);
  const rawTasks = [
    buildFallbackTaskOne(needsDb, firstHalf),
    {
      id: 'TASK-002',
      title: '服务端 HTTP API 与业务逻辑实现',
      description: '在 src/app.mjs 中实现全部业务 API 路由、状态码处理、静态页面托管及模块装配。',
      phase: '服务端接口层',
      owner: '后端工程师',
      dependsOn: ['TASK-001'],
      requirementIds: reqIds,
      acceptance: [
        '规格中声明的全部 HTTP 路由可正常调用并返回约定 JSON 结构',
        '空值、越界、状态非法或冲突操作返回准确的 4xx 错误码',
      ],
      writePaths: ['src/app.mjs'],
      inputs: ['TASK-001 模块接口', '设计规格 spec.md 中的接口契约'],
      outputs: ['src/app.mjs 应用入口（createApp）'],
    },
    {
      id: 'TASK-003',
      title: '响应式前端页面与交互流程',
      description: '构建桌面端（1280px）与移动端（390px）自适应页面，打通全部创建、查询、编辑、状态操作与错误提示。',
      phase: '前端交互层',
      owner: '前端工程师',
      dependsOn: ['TASK-001'],
      requirementIds: secondHalf.length ? secondHalf : reqIds,
      acceptance: [
        '桌面端与窄屏移动端均无控制台报错、无横向溢出、核心控件可正常操作',
        '页面刷新后正确从后端重新加载并展示最新状态',
      ],
      writePaths: ['public/index.html', 'public/app.js', 'public/styles.css'],
      inputs: ['TASK-001 数据模型与设计规格 spec.md 中的接口约定'],
      outputs: ['public/index.html', 'public/app.js', 'public/styles.css'],
    },
    {
      id: 'TASK-004',
      title: '集成联调、自测与独立验收',
      description: '编写单元测试覆盖核心业务与边界场景，完成前后端联调、无头 Edge 冒烟自检及独立验收闭环。',
      phase: '集成与验收层',
      owner: '集成测试工程师',
      dependsOn: ['TASK-002', 'TASK-003'],
      requirementIds: reqIds,
      acceptance: [
        '沙盒内 node --test 全部通过且双视口无头 Edge 零报错',
        '通过独立 HTTP/SQLite 重启持久化、桌面/窄屏 Edge 验收与独立代码审查',
      ],
      writePaths: ['tests/app.test.mjs'],
      inputs: ['TASK-001~003 全部源码产物'],
      outputs: ['tests/app.test.mjs', '通过独立验收的可下载交付 ZIP'],
    },
  ];

  const tasks = normalizeTaskDag(rawTasks, spec);
  const schedule = attachCpmSchedule(tasks);
  return {
    source,
    degradedFallback: source === 'fallback' || source === 'fast_template' || source === 'deterministic',
    architecture,
    tasks,
    schedule,
    planRevision: hash(JSON.stringify({ architecture, tasks })),
    receipt: null,
  };
}

function mergeDelphiMetricsIntoTask(task, finalMetrics) {
  const rawMetrics = {};
  for (const key of DELPHI_METRIC_KEYS) {
    const metric = finalMetrics?.[key];
    rawMetrics[key] = metric?.source === 'delphi'
      ? { optimistic: metric.optimistic, mostLikely: metric.mostLikely, pessimistic: metric.pessimistic }
      : {};
  }
  task.estimate = normalizeTaskEstimate({ ...(task.estimate || {}), metrics: rawMetrics });
  for (const key of DELPHI_METRIC_KEYS) {
    const finalMetric = finalMetrics?.[key];
    if (finalMetric?.source !== 'delphi' || !task.estimate.metrics?.[key]) continue;
    // normalizeTaskEstimate 会按 O/M/P 重算 PERT 期望，只有两席有效时中位数会被
    // 最接近的那一席覆盖；这里把席位中位数写回去，保留归一化后的边界约束。
    task.estimate.metrics[key] = {
      ...task.estimate.metrics[key],
      expected: Number.isFinite(finalMetric.expected) ? finalMetric.expected : task.estimate.metrics[key].expected,
      stdDev: Number.isFinite(finalMetric.stdDev) ? finalMetric.stdDev : task.estimate.metrics[key].stdDev,
      source: 'delphi',
    };
  }
}

function applyDelphiToTask(task, result, delphiReason) {
  if (result.final?.source === 'unavailable') {
    task.delphi = { taskId: result.taskId, source: 'unavailable', reason: delphiReason ?? 'unavailable' };
    return;
  }
  task.delphi = result;
  const hasAnyMetric = DELPHI_METRIC_KEYS.some(key => {
    const metric = result.final?.metrics?.[key];
    return metric?.source === 'delphi' && Number.isFinite(metric.expected);
  });
  if (hasAnyMetric) mergeDelphiMetricsIntoTask(task, result.final?.metrics);
}

function applyDelphiToTasks(tasks, delphi) {
  const byId = new Map((delphi?.tasks || []).map(task => [task.taskId, task]));
  for (const task of tasks) {
    const result = byId.get(task.id);
    if (result) applyDelphiToTask(task, result, delphi?.reason);
  }
  return tasks;
}

function pickNonEmptyText(value, fallbackValue) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallbackValue;
}

function normalizeModelArchitecture(rawArch, fallbackArch) {
  const arch = rawArch && typeof rawArch === 'object' ? rawArch : {};
  const layers = Array.isArray(arch.layers) && arch.layers.length
    ? arch.layers.map(layer => ({
      name: String(layer?.name || '模块').trim(),
      responsibility: String(layer?.responsibility || '').trim(),
      files: Array.isArray(layer?.files)
        ? [...new Set(layer.files.map(f => sanitizePlannedFilePath(String(f))).filter(Boolean))]
        : [],
    }))
    : fallbackArch.layers;
  return {
    overview: pickNonEmptyText(arch.overview, fallbackArch.overview),
    layers,
    dataFlow: pickNonEmptyText(arch.dataFlow, fallbackArch.dataFlow),
    persistence: pickNonEmptyText(arch.persistence, fallbackArch.persistence),
    verificationStrategy: pickNonEmptyText(arch.verificationStrategy, fallbackArch.verificationStrategy),
  };
}

async function buildModelTaskPlanResult({ parsed, tasks, structure, spec, llm, tracer, signal, receipt, estimateCalibration = null, planningPolicy }) {
  const fallback = buildFallbackTaskPlan(spec, 'model');
  const architecture = normalizeModelArchitecture(parsed.architecture, fallback.architecture);
  const delphi = await runWidebandDelphi({
    tasks,
    spec,
    llm,
    tracer,
    signal,
    providedSeats: parsed?.delphi?.seats,
    allowSeatCalls: false,
  });
  delphi.mode = delphi.source === 'unavailable' ? 'unavailable' : 'single_call_decomposed';
  applyDelphiToTasks(tasks, delphi);
  const schedule = attachCpmSchedule(tasks);
  const policy = planningPolicy === 'vertical_slices' ? { planningPolicy } : {};
  return {
    ...policy,
    source: 'model',
    architecture,
    tasks,
    schedule,
    delphi,
    structure,
    calibration: estimateCalibration ?? null,
    planRevision: hash(JSON.stringify({ ...policy, architecture, tasks, delphi, structure })),
    receipt,
  };
}

function recordPmPlanPrompt(tracer, purpose, messages, res) {
  tracer?.recordPrompt('planning', {
    role: 'engineering',
    purpose,
    model: res.receipt?.model,
    messages,
    responsePreview: res.content,
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });
}

function parseModelPlanCandidate(content, spec, planningPolicy) {
  try {
    const parsed = extractJsonObject(content);
    const tasks = normalizeTaskDag(parsed?.tasks, spec, { planningPolicy });
    const structure = validateTaskDagStructure({ rawTasks: parsed?.tasks, tasks, spec, strictAcceptance: true, planningPolicy });
    return tasks.length >= 2 || planningPolicy === 'vertical_slices' ? { parsed, tasks, structure } : null;
  } catch {
    return null;
  }
}

export function compileIncrementalPlan(spec, calibration = null) {
  const planningPolicy = 'vertical_slices';
  const rawTasks = compileWorkItems(spec);
  const tasks = normalizeTaskDag(rawTasks, spec, { planningPolicy });
  const structure = validateTaskDagStructure({ rawTasks, tasks, spec, strictAcceptance: true, planningPolicy });
  const architecture = architectureFromOutline(spec, tasks);
  const schedule = attachCpmSchedule(tasks);
  const planRevision = hash(JSON.stringify({ planningPolicy, architecture, tasks, structure, outline: spec.sliceOutline }));
  return {
    planningPolicy, source: 'compiled', architecture, tasks, schedule, structure, planRevision, calibration,
    delphi: { source: 'unavailable', mode: 'unavailable', seats: [] },
  };
}

export async function generatePmTaskPlan(options) {
  if (options.spec?.sliceOutline?.version === 2) return compileIncrementalPlan(options.spec, options.estimateCalibration);
  return requestTaskPlan(options);
}

async function requestTaskPlan(options) {
  const { llm, requirements, spec, signal } = options;
  const planningPolicy = options.planningPolicy ?? llm?.planningPolicy;
  const template = normalizeWorkflowTemplate(options.workflowTemplate ?? 'standard');
  const designReviewFindings = options.designReviewFindings ?? null;
  const estimateCalibration = options.estimateCalibration ?? null;
  const tracer = options.tracer ?? null;

  if (template === 'fast' || !llm) {
    const fallback = buildFallbackTaskPlan(spec, template === 'fast' ? 'fast_template' : 'deterministic');
    return {
      ...fallback,
      calibration: estimateCalibration,
      structure: validateTaskDagStructure({ rawTasks: fallback.tasks, tasks: fallback.tasks, spec }),
    };
  }
  const messages = buildPmPlanMessages({ requirements, spec, designReviewFindings, estimateCalibration, planningPolicy });
  const purpose = designReviewFindings?.length ? 'pm_task_plan_revise' : 'pm_task_plan';
  const res = await llm.chat({ signal, role: 'engineering', purpose, jsonMode: true, maxOutputTokens: 16384, messages });
  recordPmPlanPrompt(tracer, purpose, messages, res);

  const candidate = parseModelPlanCandidate(res.content, spec, planningPolicy);
  if (candidate) {
    return await buildModelTaskPlanResult({ ...candidate, spec, llm, tracer, signal, receipt: res.receipt, estimateCalibration, planningPolicy });
  }

  if (planningPolicy === 'vertical_slices') {
    const tasks = [];
    const structure = validateTaskDagStructure({ tasks, spec, planningPolicy });
    return buildModelTaskPlanResult({ parsed: {}, tasks, structure, spec, llm, tracer, signal, receipt: res.receipt, estimateCalibration, planningPolicy });
  }
  const fallback = buildFallbackTaskPlan(spec, 'fallback');
  return {
    ...fallback,
    calibration: estimateCalibration,
    structure: validateTaskDagStructure({ rawTasks: fallback.tasks, tasks: fallback.tasks, spec }),
    receipt: res.receipt,
  };
}

export function renderArchitectureMarkdown(architecture, spec) {
  const layers = (architecture?.layers || []).map(layer =>
    `### ${layer.name}\n\n- **职责**：${layer.responsibility}\n- **主要文件**：${(layer.files || []).map(f => `\`${f}\``).join('、') || '待定'}\n`,
  ).join('\n');
  return [
    `# 架构设计：${spec?.title || 'Web 应用'}`,
    '',
    '## 总体架构',
    '',
    architecture?.overview || '',
    '',
    '## 分层与模块职责',
    '',
    layers,
    '## 数据流与持久化',
    '',
    `- **核心数据流**：${architecture?.dataFlow || '前端经 JSON HTTP API 与后端交互。'}`,
    `- **持久化方案**：${architecture?.persistence || '按规格约定存储。'}`,
    '',
    '## 验收策略',
    '',
    architecture?.verificationStrategy || '执行独立 HTTP/SQLite 与桌面/窄屏 Edge 自动化验收，并通过独立代码审查。',
    '',
  ].join('\n');
}

function linkedIds(task, records, explicitIds = []) {
  const requirements = new Set(task.requirementIds);
  return [...new Set([...explicitIds, ...records.filter(record => (
    record.taskIds?.includes(task.id) || record.reqIds?.some(id => requirements.has(id))
  )).map(record => record.id)])].filter(Boolean);
}

export function bindTaskEvidence(tasks, { testCases = [], risks = [] } = {}) {
  return tasks.map(task => ({
    ...task,
    testCaseIds: linkedIds(task, testCases, task.testCaseIds),
    riskIds: linkedIds(task, risks, task.riskIds),
  }));
}

function taskScheduleLines(task) {
  const { estimate = {}, cpm } = task;
  const { optimisticHours: optimistic, mostLikelyHours: likely, pessimisticHours: pessimistic } = estimate;
  const hours = value => value == null ? '—' : `${value}h`;
  return [
    `- **估算与进度**：O/M/P ${[optimistic, likely, pessimistic].map(hours).join(' / ')}`,
    ...(cpm ? [`  - PERT 期望工期 ${hours(cpm.expectedHours)}，σ ${hours(cpm.stdDevHours)}，ES–EF ${hours(cpm.es)}–${hours(cpm.ef)}，总浮动 TF ${hours(cpm.totalFloat)}，关键路径 ${cpm.isCritical ? '是' : '否'}`] : []),
  ];
}

function renderTaskCard(task) {
  const list = (label, items = []) => [`- **${label}**：`, ...(items.length ? items : ['未提供']).map(item => `  - ${item}`)];
  return [
    `## ${task.id} · ${task.title}`,
    '',
    `- **所属阶段与角色**：${task.phase}（${task.owner}）`,
    `- **前置依赖**：${task.dependsOn?.join('、') || '无（起始节点）'}`,
    `- **需求追溯**：${task.requirementIds?.join('、') || '工程基础'}`,
    `- **目标说明**：${task.description || '—'}`,
    ...taskScheduleLines(task),
    ...list('输入产物', task.inputs),
    ...list('输出产物', task.outputs),
    ...list('接口/数据契约', task.apiContracts),
    ...list('计划写入文件', task.writePaths?.map(file => `\`${file}\``)),
    ...list('绑定测试用例', task.testCaseIds),
    ...list('关联风险', task.riskIds),
    ...list('验收条件', task.acceptance),
    ...list('完成定义（DoD）', task.dod),
    '',
  ];
}

function taskSummaryCells(task, hasCpm, hasCases) {
  const { cpm, estimate = {} } = task;
  const hours = [estimate.optimisticHours, estimate.mostLikelyHours, estimate.pessimisticHours];
  return [task.id, task.title, task.phase, task.owner, task.dependsOn?.join(', ') || '无', task.requirementIds?.join(', '),
    ...(hasCpm ? [hours.map(value => value ?? '—').join(' / '), cpm?.expectedHours, cpm?.stdDevHours,
      cpm && `${cpm.es}–${cpm.ef}`, cpm?.totalFloat, cpm && (cpm.isCritical ? '是' : '否')] : []),
    ...(hasCases ? [task.testCaseIds.join(', ')] : [])];
}

export function renderTasksMarkdown(tasks, spec, { schedule = null, testCases = [], risks = [], degradedFallback = false } = {}) {
  const scheduleById = new Map((schedule?.tasks ?? []).map(task => [task.id, task]));
  const cards = bindTaskEvidence(tasks, { testCases, risks }).map(task => ({ ...task, cpm: task.cpm ?? scheduleById.get(task.id) }));
  const hasCpm = cards.some(task => task.cpm);
  const hasCases = cards.some(task => task.testCaseIds.length);
  const columns = ['任务编号', '任务名称', '阶段', '负责角色', '前置依赖', '覆盖需求',
    ...(hasCpm ? ['O/M/P (h)', 'PERT 期望工期 (h)', 'σ (h)', 'ES–EF (h)', '总浮动 TF (h)', '关键路径'] : []),
    ...(hasCases ? ['TC 编号'] : [])];
  const row = cells => `| ${cells.map(value => String(value === '' ? '—' : value ?? '—').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')).join(' | ')} |`;
  const lines = [
    `# 开发任务分解与编排（PM Agent）：${spec?.title || 'Web 应用'}`,
    '',
    ...(degradedFallback ? ['> [!WARNING]', '> 本任务分解采用确定性降级兜底模板（WBS）。', ''] : []),
    `共拆解 **${tasks.length}** 项开发任务，按 DAG 依赖顺序编排并追溯到设计规格条款。`,
    '',
    row(columns),
    row(columns.map(() => '---')),
    ...cards.map(task => row(taskSummaryCells(task, hasCpm, hasCases))),
    '',
    ...cards.flatMap(renderTaskCard),
  ];
  return lines.join('\n');
}

function summarizePlanFailure(taskCount, hasCycles, uncovered, oversizedTaskIds, weakAcceptanceTaskIds) {
  const reasons = [];
  if (!taskCount) reasons.push('没有可执行任务');
  if (hasCycles) reasons.push('任务依赖存在环');
  if (uncovered.length) reasons.push(`未覆盖需求 ${uncovered.join(', ')}`);
  if (oversizedTaskIds.length) reasons.push(`任务写入范围超限 ${oversizedTaskIds.join(', ')}`);
  if (weakAcceptanceTaskIds.length) reasons.push(`验收条件缺失或过于简略 ${weakAcceptanceTaskIds.join(', ')}`);
  return `计划核对失败：${reasons.join('；')}。`;
}

export function buildPlanReview(spec, tasks, structure = null) {
  const coverage = validateRequirementCoverage(tasks, spec);
  const {
    acyclic = analyzeTaskDag(tasks).acyclic, uncoveredRequirementIds = [], oversizedTaskIds = [],
    violations = [], weakAcceptanceTaskIds = [], sliceErrors = [],
  } = structure ?? {};
  const uncovered = [...new Set([...coverage.uncovered, ...uncoveredRequirementIds])];
  const hasCycles = structure ? !structure.acyclic : !acyclic;
  const passed = tasks.length > 0 && ![sliceErrors.length, uncovered.length, hasCycles, oversizedTaskIds.length, weakAcceptanceTaskIds.length].some(Boolean);
  return {
    passed,
    checkedAt: new Date().toISOString(),
    taskCount: tasks.length,
    requirementCount: coverage.required.length,
    coveredRequirementCount: coverage.covered.filter(id => !uncovered.includes(id)).length,
    uncoveredRequirements: uncovered,
    hasCycles,
    oversizedTaskIds,
    weakAcceptanceTaskIds,
    violations,
    summary: passed
      ? `计划核对通过：${tasks.length} 项任务构成有效无环 DAG，覆盖全部 ${coverage.required.length} 条设计规格需求。`
      : sliceErrors.join(' ') || summarizePlanFailure(tasks.length, hasCycles, uncovered, oversizedTaskIds, weakAcceptanceTaskIds),
  };
}

export function createStandardStages(now = new Date().toISOString()) {
  return [
    { id: 'intake', title: '需求录入', dependsOn: [], status: 'succeeded', attempt: 1, startedAt: now, finishedAt: now },
    { id: 'spec', title: '设计规格', dependsOn: ['intake'], status: 'pending', attempt: 0 },
    { id: 'architecture', title: '架构设计', dependsOn: ['spec'], status: 'pending', attempt: 0 },
    { id: 'tasks', title: '任务编排', dependsOn: ['spec'], status: 'pending', attempt: 0 },
    { id: 'review', title: '质量校验', dependsOn: ['architecture', 'tasks'], status: 'pending', attempt: 0 },
    { id: 'export', title: '交付打包', dependsOn: ['review'], status: 'pending', attempt: 0 },
  ];
}

export function updateStageStatus(stages, stageId, status, now = new Date().toISOString(), error = null) {
  const list = Array.isArray(stages) ? stages : createStandardStages(now);
  const stage = list.find(item => item.id === stageId);
  if (!stage) return list;
  if (status === 'running') {
    stage.status = 'running';
    stage.attempt = (stage.attempt || 0) + 1;
    stage.startedAt = stage.startedAt || now;
    delete stage.finishedAt;
    delete stage.error;
  } else if (status === 'succeeded') {
    stage.status = 'succeeded';
    stage.attempt = Math.max(1, stage.attempt || 0);
    stage.startedAt = stage.startedAt || now;
    stage.finishedAt = now;
    delete stage.error;
  } else if (status === 'failed') {
    stage.status = 'failed';
    stage.attempt = Math.max(1, stage.attempt || 0);
    stage.startedAt = stage.startedAt || now;
    stage.finishedAt = now;
    if (error) stage.error = error;
  }
  return list;
}

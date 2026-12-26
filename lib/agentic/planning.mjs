import { explicitMilestoneGroups } from './workflow/auto-milestone.mjs';
import { normalizeWriteRule, deriveUnityWriteScope, isUnityProfile } from './workflow/unity-write-scope.mjs';
import { normalizePresentationSpec } from './spec/presentation-spec.mjs';
import { normalizeExperienceContract } from './spec/experience-contract.mjs';
import { nfrChannelFields } from './spec/nfr-channel.mjs';
import { validateProjectFiles } from '../runtime/project-files.mjs';
import { assignmentBlocks, matchAssignmentFiles } from './workflow/assignment.mjs';
import { separateLatencyProposals } from './latency-targets.mjs';
import { createHash } from 'node:crypto';
import { extractJsonObject } from './llm.mjs';
import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './prompts/contract.mjs';
import { buildPmPlanMessages, buildWidebandDelphiMessages } from './prompts/planning.mjs';
import {normalizeCapability} from './workflow/delegation.mjs';
import { computeCpmSchedule, normalizeTaskEstimate, renderSchedulePlanMarkdown } from './schedule.mjs';
import { SINGLE_DEV_MAX_WRITE_PATHS, assessScopeProfile } from './spec/scope-profile.mjs';
import { TASK_ROLES, analyzeParallelPlan } from './coder/parallel-plan.mjs';
import { taskEntityNames } from './shared-state.mjs';

export { PLATFORM_RUNTIME_CONTRACT_SUMMARY, computeCpmSchedule, renderSchedulePlanMarkdown, analyzeParallelPlan };

const hash = value => createHash('sha256').update(value).digest('hex');

const DELPHI_METRIC_KEYS = ['modelCalls', 'codingRounds', 'changedLoc'];
const DELPHI_SEATS = [
  { id: 'estimator-1', perspective: '实现工作量' },
  { id: 'estimator-2', perspective: '契约与依赖' },
  { id: 'estimator-3', perspective: '测试与返工风险' },
];
export const WIDEBAND_SPREAD_THRESHOLD = 0.5;
export const MAX_TASK_WRITE_PATHS = 3;
export const REPOSITORY_LAYERED_MAX_WRITE_PATHS = 6;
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
  const mayEstimate = Boolean(llm && allowSeatCalls);
  if (triggeredTasks.length && mayEstimate) await executeDelphiSecondRound(roundCtx, { triggeredTasks, byId, threshold });

  finalizeDelphiTasks(resultTasks);
  const triggeredIds = triggeredTasks.map(task => String(task.id).trim());
  return {
    source: 'wideband_delphi',
    threshold,
    tasks: resultTasks,
    summary: {
      taskCount: list.length,
      providedSeatIds: providedRound1.map(entry => entry.seat.id),
      secondRoundTaskIds: mayEstimate ? triggeredIds : [],
      skippedSecondRoundTaskIds: mayEstimate ? [] : triggeredIds,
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

function isAllowedByPolicy(cleaned, filePolicy) {
  try {
    validateProjectFiles([{ path: cleaned, content: '' }], filePolicy);
    return true;
  } catch {
    return false;
  }
}

export function sanitizePlannedFilePath(rawPath, filePolicy = null) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
  if (!cleaned || cleaned.includes('..')) return null;
  if (filePolicy) return isAllowedByPolicy(cleaned, filePolicy) ? cleaned : null;
  const lower = cleaned.toLowerCase();
  if (
    PLATFORM_READONLY_FILES.has(lower)
    || lower.startsWith('runtime/')
    || lower.startsWith('.platform/')
    || lower.startsWith('.git/')
    || lower.startsWith('.env')
    || /(?:^|\/)(?:\.env(?:\.|$)|\.git(?:\/|$)|\.codex(?:\/|$))/u.test(lower)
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
    description: '原始需求 → 需求会议与需求规格 → 设计规格 → 任务拆解与设计评审 → 增量开发与自测 → 接口集成测试 → 浏览器端到端测试 → 独立代码审查 → ZIP 冷启动与复验。',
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

function requirementIntent(item) {
  const intent={};
  for (const key of ['kind','category','statement']) {
    if (typeof item[key]==='string') intent[key]=item[key].trim();
  }
  if (item.requiresBoundary===true) intent.requiresBoundary=true;
  if (typeof item.acceptance==='string') intent.acceptance=[item.acceptance];
  if (Array.isArray(item.acceptance)) intent.acceptance=normalizeStringList(item.acceptance);
  return intent;
}

function normalizeSpecRequirementItem(item, idx) {
  if (!item || typeof item !== 'object') return null;
  const title = String(item.title || item.summary || '').trim();
  const description = String(item.description || item.detail || item.statement || title).trim();
  if (!title && !description) return null;
  const id = typeof item.id === 'string' && /^REQ-\d+$/u.test(item.id.trim())
    ? item.id.trim()
    : `REQ-${String(idx + 1).padStart(3, '0')}`;
  return {
    id,
    ...requirementIntent(item),
    title: title || description.slice(0, 40),
    description,
    sourceQuote: String(item.sourceQuote || description).trim(),
    ...(/^PRD-\d+$/u.test(item.prdId) ? { prdId: item.prdId } : {}),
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
        category: String(item.category || 'usability').trim().toLowerCase(),
        requirement: requirement || testableClause,
        metric: metric || testableClause,
        testableClause,
        ...nfrChannelFields(item),
      };
    })
    .filter(Boolean);
}

export function normalizeSpec(parsed, requirements = '', metricBasis = requirements) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const presentationSpec = normalizePresentationSpec(raw.presentationSpec);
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

  const { accepted: nonFunctionalRequirements } = separateLatencyProposals(normalizeSpecNfrs(raw.nonFunctionalRequirements), metricBasis);
  const spec = {
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Web Application',
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    persistenceRequired: Boolean(raw.persistenceRequired),
    features,
    dataModel: normalizeStringList(raw.dataModel),
    apiRoutes: normalizeStringList(raw.apiRoutes),
    ...(Array.isArray(raw.protectedRoutes) ? { protectedRoutes: normalizeStringList(raw.protectedRoutes) } : {}),
    ...(Array.isArray(raw.publicRoutes) ? { publicRoutes: normalizeStringList(raw.publicRoutes) } : {}),
    ...(presentationSpec ? {presentationSpec} : {}),
    ...(raw.experienceContract ? { experienceContract: normalizeExperienceContract(raw.experienceContract) } : {}),
    uiFlows: normalizeStringList(raw.uiFlows),
    edgeCases: normalizeStringList(raw.edgeCases),
    requirements: structuredReqs,
    ...(nonFunctionalRequirements.length ? { nonFunctionalRequirements } : {}),
  };
  return { spec, specHash: hash(JSON.stringify(spec)) };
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
    section('前端页面与交互流程', spec.uiFlows),
    ...(spec.presentationSpec ? ['## 表现与交互架构规格（Presentation Spec）','', '```json', JSON.stringify(spec.presentationSpec,null,2),'```',''] : []),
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

export function sanitizeRepositoryPath(value) {
  if (typeof value !== 'string') return null;
  const file = normalizeWriteRule(value);
  if (!file || file.length > 1024 || /[<>:"|?*\u0000-\u001f]/u.test(file)) return null;
  const denied = /^(?:\.git|\.codex|\.platform|\.env(?:\..*)?|\.taskflow(?:-.*)?|\.npmrc|node_modules)$/iu;
  if (file.split('/').some(part => !part || part.endsWith('.') || part.endsWith(' ') || denied.test(part))) return null;
  return file;
}

function resolveTaskWritePaths(item, repository, filePolicy) {
  const candidates = Array.isArray(item.writePaths)
    ? item.writePaths
    : (Array.isArray(item.suggestedFiles) ? item.suggestedFiles : []);
  if (repository) return [...new Set(candidates.map(sanitizeRepositoryPath).filter(Boolean))];
  const writePaths = [...new Set(candidates.map(p => sanitizePlannedFilePath(String(p), filePolicy)).filter(Boolean))];
  return writePaths.length || filePolicy ? writePaths : ['src/app.mjs'];
}

function normalizeOptionalTaskMeta(item, repository, filePolicy) {
  const rawRole = typeof item.taskRole === 'string' ? item.taskRole.trim().toLowerCase() : '';
  const taskRole = TASK_ROLES.includes(rawRole) ? rawRole : null;
  const sanitize = repository ? sanitizeRepositoryPath : p => sanitizePlannedFilePath(p, filePolicy);
  const ownedTestPath = sanitize(item.ownedTestPath);
  const sharedEntities = taskEntityNames(item);
  const milestone = typeof item.milestone === 'string' && item.milestone.trim() ? item.milestone.trim() : null;
  return {
    ...(item.scenarioIds ? {scenarioIds: normalizeStringList(item.scenarioIds)} : {}),
    ...(taskRole ? { taskRole } : {}),
    ...(milestone ? { milestone } : {}),
    ...(sharedEntities.length || Array.isArray(item.sharedEntities) ? { sharedEntities } : {}),
    ...(ownedTestPath ? { ownedTestPath } : {}),
  };
}

function buildRequirementSources(item, reqRefs) {
  const rawSources = item.requirementSources && typeof item.requirementSources === 'object' ? item.requirementSources : {};
  return Object.fromEntries(reqRefs.map(id => [id, rawSources[id] || 'explicit_plan']));
}

function attachInferredRequirements(cleaned, reqIds) {
  const covered = new Set(cleaned.flatMap(t => t.requirementIds));
  const missingReqs = reqIds.filter(id => !covered.has(id));
  if (!missingReqs.length) return;
  const target = cleaned.length > 1 ? cleaned[Math.min(1, cleaned.length - 1)] : cleaned[0];
  target.requirementIds = [...new Set([...target.requirementIds, ...missingReqs])];
  target.inferredRequirementIds = [...new Set([...(target.inferredRequirementIds ?? []), ...missingReqs])];
  target.requirementSources = { ...(target.requirementSources ?? {}) };
  for (const id of missingReqs) target.requirementSources[id] = 'system_inferred';
}

function normalizeRawTaskItem(item, nextNum, usedIds, validReqSet, repository, filePolicy) {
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
  const resolvedWritePaths = resolveTaskWritePaths(item, repository, filePolicy);
  const inputs = normalizeStringList(item.inputs);
  const outputs = normalizeStringList(item.outputs);

  const requirementSources = buildRequirementSources(item, reqRefs);

  return {
    id,
    title,
    description,
    phase,
    owner,
    ...normalizeOptionalTaskMeta(item, repository, filePolicy),
    dependsOn: [],
    _rawDependsOn: normalizeStringList(item.dependsOn),
    verification:item.verification,
    ...(item.experienceIds ? { experienceIds: normalizeStringList(item.experienceIds) } : {}),
    requirementIds: reqRefs,
    requirementSources,
    acceptance: acceptance.length ? acceptance : [`完成「${title}」并通过开发自测`],
    ...taskCapability(item),
    writePaths: resolvedWritePaths,
    suggestedFiles: resolvedWritePaths,
    inputs: inputs.length ? inputs : ['已确认的设计规格 spec.md'],
    outputs: outputs.length ? outputs : [`${title}对应源码与自测用例`],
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

function stackFilePolicy(stackProfile) {
  return stackProfile?.isLegacyNodeWeb ? null : stackProfile?.filePolicy ?? null;
}

export function normalizeTaskDag(rawTasks, spec, { repository = null, stackProfile = null } = {}) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const validReqSet = new Set(reqIds);
  const cleaned = [];
  const usedIds = new Set();

  for (const item of (Array.isArray(rawTasks) ? rawTasks : [])) {
    if (!item || typeof item !== 'object') continue;
    cleaned.push(normalizeRawTaskItem(item, cleaned.length + 1, usedIds, validReqSet, repository, stackFilePolicy(stackProfile)));
  }
  if (!cleaned.length) return [];

  resolveAcyclicDependencies(cleaned);

  // Guarantee every requirement ID is covered in the DAG, while tagging fallback
  // links as `system_inferred` so RTM never treats inferred links alone as proof.
  attachInferredRequirements(cleaned, reqIds);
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

export function validateTaskDagStructure({ rawTasks = [], tasks = [], spec = {}, maxWritePathsPerTask = MAX_TASK_WRITE_PATHS } = {}) {
  const analysis = analyzeTaskDag(tasks);
  // 环检测必须看模型原始输出：normalizeTaskDag 会静默修掉依赖，
  // 用清洗后的 tasks 检测会把真环报成通过。
  const cycleAnalysis = analyzeTaskDag(rawTasks);
  const coverage = validateRequirementCoverage(rawTasks, spec);
  const limit = Number.isInteger(maxWritePathsPerTask) && maxWritePathsPerTask > 0 ? maxWritePathsPerTask : MAX_TASK_WRITE_PATHS;
  const oversizedTaskIds = (Array.isArray(tasks) ? tasks : [])
    .filter(task => (Array.isArray(task?.writePaths) ? task.writePaths.length : 0) > limit)
    .map(task => String(task.id).trim());
  const acyclic = cycleAnalysis.acyclic;
  const violations = [];
  if (!acyclic) violations.push('cyclic_dependencies');
  if (coverage.uncovered.length) violations.push('uncovered_requirements');
  if (oversizedTaskIds.length) violations.push('oversized_tasks');
  const ok = violations.length === 0;

  return {
    ok,
    status: ok ? 'ok' : 'invalid',
    violations,
    maxWritePathsPerTask: limit,
    depth: analysis.depth,
    width: analysis.width,
    layers: analysis.layers,
    acyclic,
    cyclicTaskIds: cycleAnalysis.cyclicTaskIds,
    requiredRequirementIds: coverage.required,
    uncoveredRequirementIds: coverage.uncovered,
    oversizedTaskIds,
  };
}

function isOfflineBrowserSpec(spec) {
  if (spec?.persistenceRequired !== false || spec.apiRoutes?.length) return false;
  const text = [spec.summary, ...(spec.requirements ?? []).map(r => r.description)].join(' ');
  return /localStorage/i.test(text) && /离线|\boffline\b/i.test(text);
}

function buildFallbackArchitecture(spec, needsDb) {
  if (isOfflineBrowserSpec(spec)) {
    return {
      overview: '浏览器独立运行，受控入口仅提供静态预览。',
      layers: [
        { name: '领域层', responsibility: '业务规则和输入校验', files: ['public/model.js'] },
        { name: '预览层', responsibility: '托管静态资源', files: ['src/app.mjs'] },
        { name: '页面层', responsibility: '离线交互和读写', files: ['public/index.html', 'public/app.js', 'public/styles.css'] },
        { name: '自测', responsibility: '领域逻辑和预览入口', files: ['tests/app.test.mjs'] },
      ],
      dataFlow: '页面交互 → 浏览器领域校验 → localStorage → 刷新读回',
      persistence: '仅使用浏览器 localStorage。',
      verificationStrategy: '单测覆盖业务边界，Edge 验证真实交互、离线加载和刷新持久化。',
    };
  }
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
        responsibility: '实现桌面端交互界面、表单反馈、筛选/状态更新与空态展示',
        files: ['public/index.html', 'public/app.js', 'public/styles.css'],
      },
      {
        name: '开发自测',
        responsibility: '覆盖业务规则与边界条件，验证开发增量集成后的行为',
        files: ['tests/app.test.mjs'],
      },
    ],
    dataFlow: '浏览器 UI 发起 JSON API 请求 → src/app.mjs 校验并调用领域/数据层 → 返回结构化 JSON 响应 → 前端局部刷新状态与列表。',
    persistence: needsDb ? '使用 Node.js 内置 node:sqlite 持久化到运行时指定数据库路径，服务重启后完整恢复。' : '内存/本地状态按规格维护。',
    verificationStrategy: '编码 Agent 先执行沙盒单测与无头 Edge 桌面冒烟；独立验收阶段运行标准 node:test HTTP/SQLite 重启持久化与桌面 Edge 脚本，再经独立代码审查与干净目录冷启复验。',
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

export function attachCpmSchedule(tasks) {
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

// Used only after a linked, confirmed scope decision. Keep the actual file
// boundaries executable and independently validate them before dispatch.
export function buildAdaptivePlan(spec, strategy, requirements = '') {
  const direct = strategy.mode === 'direct';
  const executionMode = direct ? 'single_dev' : 'layered';
  const requirementIds = spec.requirements.map(r => r.id);
  const blocks = assignmentBlocks(spec, direct, requirements);
  const tasks = direct ? [{
    id: 'TASK-001', title: spec.title || '交付应用', description: spec.summary || '完整实现并自测',
    writePaths: [...new Set(blocks.flatMap(b => b[1]))], requirementIds, dependsOn: [], acceptance: blocks.map(b => b[2]),
  }] : blocks.map(([title, writePaths, description], i) => ({
    id: 'TASK-00' + (i + 1), title, description, writePaths, requirementIds, acceptance: [description],
    dependsOn: i ? ['TASK-00' + i] : [], owner: '开发 Agent', phase: title,
    inputs: i ? ['上一增量实际文件与接口'] : ['已确认的规格'], outputs: writePaths,
  }));
  const normalized = normalizeTaskDag(tasks, spec);
  const architecture = buildFallbackArchitecture(spec, Boolean(spec.persistenceRequired));
  const schedule = attachCpmSchedule(normalized);
  const structure = validateTaskDagStructure({ rawTasks: tasks, tasks: normalized, spec,
    maxWritePathsPerTask: direct ? SINGLE_DEV_MAX_WRITE_PATHS : 3 });
  const unmapped = matchAssignmentFiles(spec, normalized.flatMap(task => task.writePaths), requirements)
    .filter(p => sanitizePlannedFilePath(p));
  if (unmapped.length) {
    structure.ok = false;
    structure.status = 'invalid';
    structure.violations.push('unmapped_files');
    structure.unmapped = unmapped;
  }
  if (tasks.length > 3) strategy = { ...strategy, reason: '按规格拆分领域、接口与页面模块，联调后独立验收' };
  architecture.layers = blocks.map(([name, files, responsibility]) => ({ name, files, responsibility }));
  return { source: 'adaptive', tasks: normalized, architecture, schedule, structure, executionMode,
    scopeProfile: assessScopeProfile({ requirements: spec.summary, spec }), strategy,
    parallelPlan: analyzeParallelPlan({ tasks: normalized, layers: schedule.layers, executionMode }),
    planRevision: hash(JSON.stringify({ executionMode, architecture, tasks: normalized, strategy })), receipt: null };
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
      description: '构建桌面端（1280px）页面，打通全部创建、查询、编辑、状态操作与错误提示。',
      phase: '前端交互层',
      owner: '前端工程师',
      dependsOn: ['TASK-001'],
      requirementIds: secondHalf.length ? secondHalf : reqIds,
      acceptance: [
        '桌面端无控制台报错、无横向溢出、核心控件可正常操作',
        '页面刷新后正确从后端重新加载并展示最新状态',
      ],
      writePaths: ['public/index.html', 'public/app.js', 'public/styles.css'],
      inputs: ['TASK-001 数据模型与设计规格 spec.md 中的接口约定'],
      outputs: ['public/index.html', 'public/app.js', 'public/styles.css'],
    },
    {
      id: 'TASK-004',
      title: '前后端联调与开发自测',
      description: '集成已有增量，编写单元测试覆盖核心业务与边界场景，检查页面和接口配合情况。',
      phase: '增量集成',
      owner: '开发工程师',
      dependsOn: ['TASK-002', 'TASK-003'],
      requirementIds: reqIds,
      acceptance: [
        '沙盒内 node --test 全部通过，页面冒烟自检通过',
        '提交经过开发自测的集成候选版本',
      ],
      writePaths: ['tests/app.test.mjs'],
      inputs: ['TASK-001~003 全部源码产物'],
      outputs: ['tests/app.test.mjs', '集成候选提交'],
    },
  ];

  if (isOfflineBrowserSpec(spec)) {
    const [domain, preview, ui, integration] = rawTasks;
    Object.assign(domain, { owner: '前端工程师', writePaths: ['public/model.js'], outputs: ['public/model.js 领域规则'] });
    Object.assign(preview, {
      title: '静态资源预览', description: '实现 createApp，仅托管 public/ 下的静态文件。',
      inputs: ['静态资源清单'], acceptance: ['页面和脚本正确加载，未知路径返回 404'],
    });
    ui.acceptance = ['相对路径直接打开页面可用', '刷新后从 localStorage 恢复已保存状态'];
    integration.title = '离线交互和预览自测';
    integration.description = '测试领域模块、静态入口和页面交互，验证断网操作。';
  }
  const tasks = normalizeTaskDag(rawTasks, spec);
  const schedule = attachCpmSchedule(tasks);
  const parallelPlan = analyzeParallelPlan({ tasks, layers: schedule.layers, executionMode: 'layered' });
  return {
    source,
    architecture,
    tasks,
    schedule,
    parallelPlan,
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

function normalizeModelArchitecture(rawArch, fallbackArch, sanitize = sanitizePlannedFilePath) {
  const arch = rawArch && typeof rawArch === 'object' ? rawArch : {};
  const layers = Array.isArray(arch.layers) && arch.layers.length
    ? arch.layers.map(layer => ({
      name: String(layer?.name || '模块').trim(),
      responsibility: String(layer?.responsibility || '').trim(),
      files: Array.isArray(layer?.files)
        ? [...new Set(layer.files.map(f => sanitize(String(f))).filter(Boolean))]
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

function modelPlanArchitecture(parsed, spec, repository, stackProfile, tasks) {
  if (!repository && stackFilePolicy(stackProfile)) {
    const base = stackArchitecture(spec, stackProfile, [...new Set(tasks.flatMap(t => t.writePaths))]);
    return normalizeModelArchitecture(parsed.architecture, base, p => sanitizePlannedFilePath(p, stackProfile.filePolicy));
  }
  const base = repository ? {
    overview: spec.summary || spec.title, layers: [], dataFlow: '沿用现有项目的调用方式。',
    persistence: '遵循现有项目与需求规格。', verificationStrategy: repository.testCommands?.join(' / ') || '运行项目测试。',
  } : buildFallbackTaskPlan(spec, 'model').architecture;
  const sanitize = repository ? sanitizeRepositoryPath : p => sanitizePlannedFilePath(p, stackFilePolicy(stackProfile));
  return normalizeModelArchitecture(parsed.architecture, base, sanitize);
}

export function normalizePlanningMetadata(raw) {
  const valid=['vertical_first','module_parallel','single_dev','hybrid'];
  return {
    ...(valid.includes(raw?.planningStrategy) ? {planningStrategy:raw.planningStrategy} : {}),
    ...(Array.isArray(raw?.milestones) ? {milestones:raw.milestones.filter(m=>m && typeof m==='object' && !Array.isArray(m))} : {}),
  };
}

async function buildModelTaskPlanResult({ repository, parsed, tasks, structure, executionMode = 'layered', scopeProfile = null, stackProfile = null, spec, llm, tracer, signal, receipt, estimateCalibration = null }) {
  const metadata = normalizePlanningMetadata(parsed);
  const architecture = modelPlanArchitecture(parsed, spec, repository, stackProfile, tasks);
  const delphi = await runWidebandDelphi({
    tasks,
    spec,
    llm,
    tracer,
    signal,
    providedSeats: parsed?.delphi?.seats,
    allowSeatCalls: false,
  });
  applyDelphiToTasks(tasks, delphi);
  const schedule = attachCpmSchedule(tasks);
  const parallelPlan = analyzeParallelPlan({ tasks, layers: schedule.layers, stackProfile, executionMode });
  for (const task of tasks) {
    if (!task.taskRole && parallelPlan.taskRolesById[task.id]) {
      task.taskRole = parallelPlan.taskRolesById[task.id];
    }
  }
  return {
    source: 'model',
    ...metadata,
    executionMode,
    ...(scopeProfile ? { scopeProfile } : {}),
    architecture,
    tasks,
    schedule,
    delphi,
    structure,
    parallelPlan,
    calibration: estimateCalibration ?? null,
    planRevision: hash(JSON.stringify({ executionMode, architecture, tasks, delphi, structure, ...metadata })),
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

function resolveCandidateMaxWritePaths({ declaredSingleDev, taskCount, repository, autoMilestone }) {
  if (declaredSingleDev && taskCount === 1) return SINGLE_DEV_MAX_WRITE_PATHS;
  if (!repository) return MAX_TASK_WRITE_PATHS;
  if (!autoMilestone?.maxWritePathsPerTask) return REPOSITORY_LAYERED_MAX_WRITE_PATHS;
  return Math.max(REPOSITORY_LAYERED_MAX_WRITE_PATHS, Number(autoMilestone.maxWritePathsPerTask || 8));
}

function parseModelPlanCandidate(content, spec, repository, stackProfile, autoMilestone = null) {
  try {
    const parsed = extractJsonObject(content);
    checkUnityWrites(parsed?.tasks || [],repository?.existingPaths,repository);
    const tasks = normalizeTaskDag(parsed?.tasks, spec, { repository, stackProfile });
    const declaredSingleDev = parsed?.executionMode === 'single_dev' || (repository && tasks.length === 1);
    const executionMode = declaredSingleDev ? 'single_dev' : 'layered';
    const maxWritePathsPerTask = resolveCandidateMaxWritePaths({
      declaredSingleDev,
      taskCount: tasks.length,
      repository,
      autoMilestone,
    });
    const structure = validateTaskDagStructure({ rawTasks: parsed?.tasks, tasks, spec, maxWritePathsPerTask });
    const minTasks = declaredSingleDev ? 1 : 2;
    return tasks.length >= minTasks ? { parsed, tasks, structure, executionMode } : null;
  } catch (error) {
    if (error.code==='planning_contract_error') throw error;
    return null;
  }
}

async function requestPlan({ taskDifficulty, llm, signal, tracer, spec, messages, purpose }) {
  const maxOutputTokens = Math.min(16_384, Math.max(10_240, 4_096 + (spec.requirements?.length ?? 0) * 1_024));
  const send = async (name, input, capacity) => {
    const res = await llm.chat({ signal, role: 'engineering', purpose: name, jsonMode: true, maxOutputTokens: capacity, messages: input });
    recordPmPlanPrompt(tracer, name, input, res);
    return res;
  };
  const first = await send(purpose, messages, taskDifficulty?.difficulty === 'simple' ? 4096 : maxOutputTokens);
  if ((first.finishReason ?? first.receipt?.finishReason) !== 'length') return first;
  tracer?.log?.('planning', 'warn', 'plan_truncated', '模型返回的任务清单被截断。将保留原始规格，重新生成精简的完整计划。');
  return send(purpose + '_recover', [...messages, {
    role: 'user',
    content: 'The prior plan was truncated. Return the complete JSON object from scratch. Keep all requirement IDs, module dependencies, write paths, estimates, AND preserve every auth/cookie, role-permission, transaction/atomicity, and seed-account commitment from the previous plan and blocking findings. Keep each sentence concise without commentary.',
  }], Math.min(16_384, Math.max(12_288, maxOutputTokens * 2)));
}

// A runtime adapter describes how to run a project. It does not determine its
// language, entry point, build manifest or test layout.
const STACK_PLAN_PATHS = {
  'node-ts-react-fullstack': ['package.json', 'tsconfig.json', 'src/server.ts', 'client/main.tsx', 'index.html', 'tests/app.test.ts'],
  'node-vue-fullstack': ['package.json', 'tsconfig.json', 'src/server.ts', 'client/main.ts', 'client/App.vue', 'index.html', 'tests/app.test.ts'],
  'python-fastapi-web': ['requirements.txt', 'src/main.py', 'public/index.html', 'public/app.js', 'tests/test_app.py'],
  'python-fastapi-api': ['requirements.txt', 'src/main.py', 'tests/test_app.py'],
  'node-express-api': ['package.json', 'tsconfig.json', 'src/app.ts', 'tests/app.test.ts'],
  'go-gin-api': ['go.mod', 'src/main.go', 'src/main_test.go'],
  'java-spring-api': ['pom.xml', 'src/main/java/app/Application.java', 'src/test/java/app/ApplicationTest.java'],
  'react-vite-spa': ['package.json', 'tsconfig.json', 'index.html', 'src/main.tsx', 'tests/app.test.ts'],
  'vue-vite-spa': ['package.json', 'tsconfig.json', 'index.html', 'src/main.ts', 'src/App.vue', 'tests/app.test.ts'],
  'python-cli': ['requirements.txt', 'src/cli.py', 'tests/test_cli.py'],
  'node-ts-cli': ['src/cli.mjs', 'tests/cli.test.mjs'],
  'go-cli': ['go.mod', 'src/main.go', 'src/main_test.go'],
  'ts-npm-sdk': ['package.json', 'src/index.mjs', 'tests/sdk.test.mjs'],
  'python-package': ['pyproject.toml', 'src/app/__init__.py', 'tests/test_app.py'],
  'edge-chrome-extension': ['manifest.json', 'popup/index.html', 'popup/popup.js', 'src/logic.mjs', 'tests/ext.test.mjs'],
  'node-mcp-bot': ['package.json', 'src/server.mjs', 'tests/server.test.mjs'],
  'python-mcp-bot': ['requirements.txt', 'src/main.py', 'tests/test_app.py'],
  'web-canvas-game': ['public/index.html', 'public/game.js', 'src/engine.mjs', 'tests/game.test.mjs'],
  'godot4-3d-game': ['project.godot', 'scenes/Main.tscn', 'scripts/Main.gd', 'tools/generate_assets.py', 'tests/smoke.gd'],
};

function defaultPathsForStack(stackProfile) {
  const stackId = stackProfile.stackId ?? stackProfile.stack.id;
  const paths = STACK_PLAN_PATHS[stackId];
  if (!paths?.length) throw new Error('未配置该技术栈的默认任务文件 ' + stackId);
  return paths.map(p => {
    if (!sanitizePlannedFilePath(p, stackProfile.filePolicy)) throw new Error('默认任务文件不符合技术栈约定 ' + p);
    return p;
  });
}

function stackArchitecture(spec, stackProfile, writePaths) {
  return {
    overview: `${spec?.title || stackProfile.archetype.name} 采用 ${stackProfile.stack.name} 架构实现并通过对应独立验收引擎验证。`,
    layers: [{ name: stackProfile.archetype.name, responsibility: '核心功能实现与单元测试', files: writePaths }],
    dataFlow: `${stackProfile.archetype.name} 按规格处理输入并输出结构化结果。`,
    persistence: spec?.persistenceRequired ? '按技术栈契约持久化本地数据。' : '轻量无状态或本地文件存储。',
    verificationStrategy: `采用 ${stackProfile.verificationEngines.join(' / ')} 验收引擎与独立代码审查。`,
  };
}

const GAME_3D_MILESTONE_RE = /(?:3d|blender|three\.js|webgpu|godot|开放世界|赛车|赛博|open[- ]world)/iu;

function is3dGameMilestoneCandidate(spec, stackProfile) {
  const stackId = stackProfile?.stackId ?? stackProfile?.stack?.id;
  if (stackId !== 'web-canvas-game' && stackId !== 'godot4-3d-game') return false;
  const text = `${spec?.title || ''} ${(spec?.requirements || []).map(r => r.title || r.description || '').join(' ')}`;
  return GAME_3D_MILESTONE_RE.test(text);
}

function build3dGameMilestoneTasks({ stackProfile, reqIds }) {
  const stackId = stackProfile.stackId ?? stackProfile.stack.id;
  const allReqs = reqIds.length ? reqIds : ['REQ-001'];
  if (stackId === 'godot4-3d-game') {
    return [
      {
        id: 'TASK-001', milestone: 'M1', title: 'Godot 4 核心数值、存档与无头 Bot 仿真验证',
        description: '建立 project.godot、共享经济/升级/重铸规则脚本（scripts/game_state.gd）与无头自动试玩测试 Bot（tests/bot_playtest.gd），验证存档回环、同目标升级提速与策略差异。',
        phase: 'M1 · 核心规则与Bot', owner: '系统数值工程师', dependsOn: [], requirementIds: allReqs,
        acceptance: ['godot --headless --script res://tests/bot_playtest.gd 零报错通过'],
        writePaths: ['project.godot', 'scripts/game_state.gd', 'tests/bot_playtest.gd'],
        inputs: ['设计规格 spec.md'], outputs: ['project.godot', 'scripts/game_state.gd', 'tests/bot_playtest.gd'],
        estimate: normalizeTaskEstimate({}),
      },
      {
        id: 'TASK-002', milestone: 'M2', title: '风格化 3D 世界、定制 Shader 与尺度成长表现',
        description: '编写定制 .gdshader（大气天空、水面/能量波、边缘光材质）与程序化 3D 场景/巨物尺度对照（scenes/Main.tscn、scripts/Main.gd），实现核心爽点交互与手感。',
        phase: 'M2 · 3D场景与Shader', owner: '图形与玩法工程师', dependsOn: ['TASK-001'], requirementIds: allReqs,
        acceptance: ['Godot 4 无头导入与运行零报错，无死黑天空或闪白过曝'],
        writePaths: ['scenes/Main.tscn', 'scripts/Main.gd', 'shaders/world.gdshader', 'shaders/entity.gdshader'],
        inputs: ['M1 数值模块与 project.godot'], outputs: ['scenes/Main.tscn', 'scripts/Main.gd', 'shaders/world.gdshader'],
        estimate: normalizeTaskEstimate({}),
      },
      {
        id: 'TASK-003', milestone: 'M3', title: 'HUD 交互引导、重铸确认、程序化音效与交付说明',
        description: '完善清晰大字 HUD、点按/长按/快捷键、重铸确认框（失去/保留/获得+取消）、程序化音效与交付说明.md。',
        phase: 'M3 · UI与体验打磨', owner: '体验工程师', dependsOn: ['TASK-002'], requirementIds: allReqs,
        acceptance: ['干净目录导入运行零报错且 bot_playtest.gd 全绿'],
        writePaths: ['scripts/hud.gd', 'scripts/audio.gd', '交付说明.md'],
        inputs: ['M2 3D 场景'], outputs: ['scripts/hud.gd', 'scripts/audio.gd', '交付说明.md'],
        estimate: normalizeTaskEstimate({}),
      },
    ];
  }
  return [
    {
      id: 'TASK-001', milestone: 'M1', title: 'Blender 3D PBR 资产建模与贴图底座',
      description: '编写 Blender 无头脚本 tools/generate_assets.py 导出高精细 .glb 模型与程序化 PBR 贴图。',
      phase: 'M1 · 资产建模', owner: '3D 美术工程师', dependsOn: [], requirementIds: allReqs,
      acceptance: ['Blender 导出有效 .glb 并生成预览图'],
      writePaths: ['tools/generate_assets.py', 'public/js/textures.js', 'public/js/assets.js'],
      inputs: ['设计规格 spec.md'], outputs: ['tools/generate_assets.py', 'public/js/textures.js', 'public/js/assets.js'],
      estimate: normalizeTaskEstimate({}),
    },
    {
      id: 'TASK-002', milestone: 'M2', title: '核心物理、音效、HUD 与单元测试',
      description: '实现纯 ESM 物理/AI/计分逻辑（src/physics.mjs）、引擎音效、HUD 与 node:test 全量单测。',
      phase: 'M2 · 物理与单测', owner: '核心引擎工程师', dependsOn: ['TASK-001'], requirementIds: allReqs,
      acceptance: ['node --test 全部单元测试通过'],
      writePaths: ['src/physics.mjs', 'public/js/physics.mjs', 'public/js/audio.js', 'public/js/hud.js', 'tests/physics.test.mjs'],
      inputs: ['设计规格 spec.md'], outputs: ['src/physics.mjs', 'tests/physics.test.mjs'],
      estimate: normalizeTaskEstimate({}),
    },
    {
      id: 'TASK-003', milestone: 'M3', title: 'Three.js PBR 世界渲染、克制泛光与视觉打磨',
      description: '通过离线 /vendor/three/ 组装大气天空球、湿润沥青反射、阴影、克制 Bloom 与入口页面，通过视觉门禁。',
      phase: 'M3 · 视觉打磨', owner: '图形渲染工程师', dependsOn: ['TASK-002'], requirementIds: allReqs,
      acceptance: ['浏览器 0 报错且通过像素过曝/死黑天空视觉门禁'],
      writePaths: ['public/index.html', 'public/css/style.css', 'public/js/world.js', 'public/js/main.js'],
      inputs: ['M1 资产与 M2 物理模块'], outputs: ['public/index.html', 'public/js/world.js', 'public/js/main.js'],
      estimate: normalizeTaskEstimate({}),
    },
  ];
}

function buildMultiStackFallbackPlan({ spec, source, stackProfile, scopeProfile, estimateCalibration, receipt = undefined }) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const use3dMilestones = is3dGameMilestoneCandidate(spec, stackProfile);
  const tasks = use3dMilestones
    ? build3dGameMilestoneTasks({ stackProfile, reqIds })
    : [{
      id: 'TASK-001',
      title: `${stackProfile.archetype.shortLabel}核心实现与单测`,
      description: `基于 ${stackProfile.stack.name} 完成全部需求功能与单元测试。`,
      phase: '全栈/核心实现',
      owner: '开发工程师',
      dependsOn: [],
      requirementIds: reqIds.length ? reqIds : ['REQ-001'],
      acceptance: ['语法检查与单元测试全部通过', '满足全部规格需求条款'],
      writePaths: defaultPathsForStack(stackProfile),
      inputs: ['设计规格 spec.md'],
      outputs: defaultPathsForStack(stackProfile),
      estimate: normalizeTaskEstimate({}),
    }];
  const writePaths = [...new Set(tasks.flatMap(t => t.writePaths))];
  const architecture = stackArchitecture(spec, stackProfile, writePaths);
  const schedule = attachCpmSchedule(tasks);
  const parallelPlan = analyzeParallelPlan({ tasks, layers: schedule.layers, stackProfile, executionMode: 'single_dev' });
  return {
    source,
    executionMode: 'single_dev',
    scopeProfile,
    calibration: estimateCalibration,
    architecture,
    tasks,
    schedule,
    parallelPlan,
    structure: validateTaskDagStructure({ rawTasks: tasks, tasks, spec, maxWritePathsPerTask: SINGLE_DEV_MAX_WRITE_PATHS }),
    planRevision: hash(JSON.stringify({ architecture, tasks })),
    receipt: receipt ?? null,
  };
}

function buildScopedFallbackPlan({ spec, source, executionMode, scopeProfile, estimateCalibration, stackProfile = null, receipt = undefined }) {
  if (stackProfile && !stackProfile.isLegacyNodeWeb) {
    return buildMultiStackFallbackPlan({ spec, source, stackProfile, scopeProfile, estimateCalibration, receipt });
  }
  const fallback = buildFallbackTaskPlan(spec, source);
  const parallelPlan = analyzeParallelPlan({ tasks: fallback.tasks, layers: fallback.schedule?.layers, stackProfile, executionMode });
  return {
    ...fallback,
    executionMode,
    scopeProfile,
    calibration: estimateCalibration,
    parallelPlan,
    structure: validateTaskDagStructure({ rawTasks: fallback.tasks, tasks: fallback.tasks, spec }),
    ...(receipt !== undefined ? { receipt } : {}),
  };
}

function normalizePlanOptions(options) {
  const { llm, requirements, spec, signal } = options;
  return {
    llm,
    requirements,
    spec,
    signal,
    stackProfile: options.stackProfile ?? null,
    template: normalizeWorkflowTemplate(options.workflowTemplate ?? 'standard'),
    repositoryProfile: options.repositoryProfile,
    repository: options.repository ?? null,
    taskDifficulty: options.taskDifficulty,
    autoMilestone: options.autoMilestone ?? null,
    preparationMode: options.preparationMode ?? null,
    compact: options.compact === true,
    designReviewFindings: options.designReviewFindings ?? null,
    previousTaskPlan: options.previousTaskPlan ?? null,
    estimateCalibration: options.estimateCalibration ?? null,
    tracer: options.tracer ?? null,
    scopeProfile: options.scopeProfile ?? assessScopeProfile({ requirements, spec }),
  };
}

async function fallbackRepositoryPlan(opts, receipt) {
  opts.tracer?.log?.('planning', 'warn', 'plan_fallback', '缺少模型任务清单，按已有仓库和规格组织一个增量任务。');
  const raw = { executionMode: 'single_dev', tasks: [{ id: 'TASK-001', title: opts.spec.title,
    description: opts.requirements, requirementIds: opts.spec.requirements.map(r => r.id),
    writePaths: opts.repository.existingPaths
      .filter(file => sanitizeRepositoryPath(file) && opts.requirements.includes(file)).slice(0, SINGLE_DEV_MAX_WRITE_PATHS),
  }] };
  const fallback = parseModelPlanCandidate(JSON.stringify(raw), opts.spec, opts.repository, opts.stackProfile);
  if (!fallback?.tasks?.[0]?.writePaths?.length) throw new Error('请在需求中明确需要修改的仓库文件后重新规划。');
  const plan = await buildModelTaskPlanResult({ ...fallback, ...opts, receipt });
  return { ...plan, source: 'fallback' };
}

function fallbackTemplatePlan(opts) {
  const isFast = opts.template === 'fast';
  return buildScopedFallbackPlan({
    spec: opts.spec,
    source: isFast ? 'fast_template' : 'deterministic',
    executionMode: isFast ? 'single_dev' : 'layered',
    scopeProfile: opts.scopeProfile,
    estimateCalibration: opts.estimateCalibration,
    stackProfile: opts.stackProfile,
  });
}

function scopedCandidate(content,opts) {
  const candidate = parseModelPlanCandidate(content,opts.spec,opts.repository,opts.stackProfile,opts.autoMilestone);
  if (candidate && opts.taskDifficulty?.difficulty === 'simple' && candidate.tasks.length <= 1) candidate.executionMode = 'single_dev';
  if (opts.taskDifficulty?.difficulty === 'complex' && opts.repository) {
    const groups = candidate && explicitMilestoneGroups(candidate.tasks);
    if (!groups || groups[0].id !== 'M1' || candidate.parsed.planningStrategy === 'module_parallel') {
      throw Object.assign(Error('复杂项目需规划 M1 和后续里程碑，请补齐任务与写入范围。'),{code:'planning_contract_error'});
    }
    candidate.executionMode = 'layered';
    candidate.parsed.planningStrategy = 'vertical_first';
  }
  return candidate;
}

export async function generatePmTaskPlan(options) {
  const opts = normalizePlanOptions(options);
  if ((opts.template === 'fast' && !opts.repository) || !opts.llm) return fallbackTemplatePlan(opts);
  const messages = buildPmPlanMessages(opts);
  const purpose = opts.designReviewFindings?.length ? 'pm_task_plan_revise' : 'pm_task_plan';
  const res = await requestPlan({ ...opts, messages, purpose });

  const candidate = scopedCandidate(res.content,opts);
  if (opts.repository && candidate?.tasks?.some(task => !task.writePaths.length)) {
    const ids = candidate.tasks.filter(task => !task.writePaths.length).map(task => task.id);
    throw Object.assign(new Error('已有仓库的任务缺少有效写入路径，请重新规划。' + ids.join(', ') +
      ' 必须明确列出可写文件，纯核对工作放入验收条件。'), { code: 'empty_repository_write_scope' });
  }
  if (opts.repository && !candidate) return fallbackRepositoryPlan(opts, res.receipt);
  if (candidate) {
    return await buildModelTaskPlanResult({ ...candidate, ...opts, receipt: res.receipt });
  }

  opts.tracer?.log?.('planning', 'warn', 'plan_fallback', '本轮模型未返回可用的任务清单，已使用规则生成的备用计划，仍须通过依赖和需求覆盖检查。');
  return buildScopedFallbackPlan({
    spec: opts.spec,
    source: 'fallback',
    executionMode: 'layered',
    scopeProfile: opts.scopeProfile,
    stackProfile: opts.stackProfile,
    estimateCalibration: opts.estimateCalibration,
    receipt: res.receipt,
  });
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
    architecture?.verificationStrategy || '执行独立 HTTP/SQLite 与桌面 Edge 自动化验收，并通过独立代码审查。',
    '',
  ].join('\n');
}

export function renderTasksMarkdown(tasks, spec, parallelPlan = null) {
  const parallelSummaryLine = parallelPlan?.summary ? ['', `> ${parallelPlan.summary}`] : [];
  const lines = [
    `# 开发任务分解与编排（PM Agent）：${spec?.title || 'Web 应用'}`,
    '',
    `共拆解 **${tasks.length}** 项开发任务，按 DAG 依赖顺序编排并追溯到设计规格条款。`,
    ...parallelSummaryLine,
    '',
    '| 任务编号 | 任务名称 | 角色类型 | 阶段 | 负责角色 | 前置依赖 | 覆盖需求 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...tasks.map(t => `| ${t.id} | ${t.title} | ${t.taskRole || parallelPlan?.taskRolesById?.[t.id] || '—'} | ${t.phase} | ${t.owner} | ${t.dependsOn.length ? t.dependsOn.join(', ') : '无'} | ${t.requirementIds.join(', ') || '—'} |`),
    '',
  ];
  for (const t of tasks) {
    lines.push(
      `## ${t.id} · ${t.title}`,
      '',
      `- **所属阶段**：${t.phase}（${t.owner}）`,
      `- **前置依赖**：${t.dependsOn.length ? t.dependsOn.join('、') : '无（起始节点）'}`,
      `- **需求追溯**：${t.requirementIds.length ? t.requirementIds.join('、') : '工程基础'}`,
      `- **目标说明**：${t.description}`,
      `- **计划修改文件**：${(t.writePaths || []).map(p => `\`${p}\``).join('、')}`,
      '- **验收条件**：',
      ...(t.acceptance || []).map(a => `  - ${a}`),
      '',
    );
  }
  return lines.join('\n');
}

// Check what the PM actually returned. Normalization makes it safe to render
// a graph, but can remove cycles or attach missing requirements to a task.
export async function generateCheckedTaskPlan(options) {
  let plan = await generatePmTaskPlan(options);
  if (plan.structure.ok) return plan;
  const { spec, tracer } = options;
  const review = buildPlanReview(spec, plan.tasks, plan.structure);
  tracer?.log?.('planning', 'warn', 'plan_structure', review.summary, JSON.stringify(plan.structure));
  if (!options.llm || (options.workflowTemplate === 'fast' && !options.repository)) throw new Error(review.summary);
  const tasks = plan.tasks.map(({ id, title, writePaths, requirementIds, dependsOn }) =>
    ({ id, title, writePaths, requirementIds, dependsOn }));
  plan = await generatePmTaskPlan({
    ...options,
    previousTaskPlan: plan,
    designReviewFindings: [...(options.designReviewFindings ?? []), {
      id: 'PLAN-STRUCTURE', title: review.summary, target: 'planning',
      detail: 'Return a complete valid plan. Split oversized tasks into separate increments, keep every path and requirement, and update dependencies. Prior task index: ' + JSON.stringify(tasks),
    }],
  });
  if (!plan.structure.ok) {
    const failed = buildPlanReview(spec, plan.tasks, plan.structure);
    tracer?.log?.('planning', 'error', 'plan_structure', failed.summary, JSON.stringify(plan.structure));
    throw new Error('修订后的任务结构未通过校验。' + failed.summary);
  }
  return plan;
}

export function buildPlanReview(spec, tasks, structure, parallelPlan = null) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const checks = structure ?? validateTaskDagStructure({ rawTasks: tasks, tasks, spec });
  const uncovered = checks.uncoveredRequirementIds;
  const issues = [];
  if (!tasks.length) issues.push('任务计划为空');
  if (!checks.acyclic) issues.push('循环依赖涉及 ' + checks.cyclicTaskIds.join('、'));
  if (checks.oversizedTaskIds.length) issues.push('单项任务超过 ' + (checks.maxWritePathsPerTask ?? MAX_TASK_WRITE_PATHS) + ' 个写入文件 ' + checks.oversizedTaskIds.join('、'));
  if (uncovered.length) issues.push('未覆盖需求 ' + uncovered.join('、'));
  const passed = checks.ok && tasks.length > 0;
  const resolvedParallelPlan = parallelPlan ?? analyzeParallelPlan({ tasks, layers: checks.layers });
  return {
    passed,
    checkedAt: new Date().toISOString(),
    taskCount: tasks.length,
    requirementCount: reqIds.length,
    coveredRequirementCount: reqIds.length - uncovered.length,
    uncoveredRequirements: uncovered,
    oversizedTaskIds: checks.oversizedTaskIds,
    hasCycles: !checks.acyclic,
    parallelPlan: resolvedParallelPlan,
    summary: passed
      ? `计划核对通过：${tasks.length} 项任务构成有效无环 DAG，覆盖全部 ${reqIds.length} 条设计规格需求。`
      : issues.join('。'),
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

function taskCapability(item){return item.capability ? {capability:normalizeCapability(item.capability)} : {};}

function requiredFiles(task,contract) {
  const text=JSON.stringify([task.acceptance,task.outputs,task.verification,contract?.[task.id]]).replaceAll('\\\\','/');
  return new Set((text.match(/(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:cs|unity|asset|asmdef|mjs|js|tsx?|json|py|cpp|java|html|css|shader|prefab|uxml|uss|md)\b/giu) || [])
    .map(sanitizeRepositoryPath).filter(Boolean));
}

function milestoneRank(task,milestones) {
  const stage=task.milestone || milestones.find(m=>m.taskIds?.includes(task.id) || m.tasks?.some(t=>(t.id || t)===task.id))?.id;
  return Number(/^M(\d+)$/iu.exec(stage)?.[1] || 0);
}

function contractFailure(task,file,owners,reason) {
  const finding={code:'planning_contract_error',target:'planning',taskId:task.id,path:file,owners:owners.map(t=>t.id),reason};
  throw Object.assign(Error('任务执行契约冲突 '+JSON.stringify(finding)),finding);
}

function validateOwnership(ctx,task,file) {
  const {tasks,byId,milestones}=ctx;
  const owners=tasks.filter(t=>t.writePaths?.some(p=>ctx.key(p)===ctx.key(file)));
  const rank=t=>milestoneRank(t,milestones);
  const before=(a,b)=>breaksCycle(byId,a.id,b.id);
  if (owners.some(a=>owners.some(b=>!before(a,b) && !before(b,a)))) contractFailure(task,file,owners,'parallel writers');
  if (owners.some(owner=>before(owner,task) && rank(owner)<=rank(task))) return;
  const [writer]=owners;
  if (owners.length!==1 || rank(task)!==1 || rank(writer)<=1 || !/Tests?\.cs$/iu.test(file) ||
    before(writer,task) || writer.writePaths.length<2 || ctx.key(writer.ownedTestPath)===ctx.key(file))
    contractFailure(task,file,owners,'missing prerequisite writer');
  writer.writePaths=writer.writePaths.filter(p=>ctx.key(p)!==ctx.key(file));
  task.writePaths=[...task.writePaths || [],file];
  writer.dependsOn=[...new Set([...writer.dependsOn || [],task.id])];
  ctx.adjustments.push({file,from:writer.id,to:task.id});
}

const RUNTIME_ARTIFACT_PATH_RE = /(?:^|\/)(?:visual-qa|artifacts|Build|Builds|Logs)\/|(?:^|\/)(?:runtime-proof|windows-receipt|player-receipt|test-results|junit|coverage)[^/]*\.json$/iu;

function shouldSkipContractFile(file, name, existing, known, repositoryProfile) {
  if (existing.has(file)) return true;
  if (known.includes(file)) return false;
  if (RUNTIME_ARTIFACT_PATH_RE.test(String(file || '').replaceAll('\\', '/'))) return true;
  return !name.includes('/') && repositoryProfile?.engine !== 'unity' && !name.endsWith('.cs');
}

export function validateTaskExecutionContracts({tasks,milestones=[],existingPaths=[],repositoryProfile,verificationContract}) {
  const copy=structuredClone(tasks);
  checkUnityWrites(copy,existingPaths,repositoryProfile);
  const key=isUnityProfile(repositoryProfile) ? file=>normalizeWriteRule(file).toLowerCase() : file=>file;
  const ctx={key,tasks:copy,milestones,byId:new Map(copy.map(t=>[t.id,t])),adjustments:[]};
  const existing=new Set(existingPaths);
  const known=[...new Set([...existing,...copy.flatMap(t=>t.writePaths || [])])];
  for (const task of copy) {
    for (const name of requiredFiles(task,verificationContract)) {
      const matches=contractPaths(known,name,key);
      if (matches.length>1) contractFailure(task,name,[],'ambiguous path');
      const file=matches[0] || name;
      if (shouldSkipContractFile(file, name, existing, known, repositoryProfile)) continue;
      validateOwnership(ctx,task,file);
    }
  }
  if (!analyzeTaskDag(copy).acyclic) contractFailure({},'',[],'cyclic dependencies');
  return {tasks:copy,adjustments:ctx.adjustments};
}

function checkUnityWrites(tasks,existingPaths,profile) {
  if (!isUnityProfile(profile) && !/unity/iu.test(profile?.techStack)) return;
  for (const task of tasks) {
    const scope=deriveUnityWriteScope({writePaths:task.writePaths,existingPaths,isUnity:true,excluded:task.excludedMetaPaths});
    for (const file of task.writePaths || []) if (!scope.isAllowed(file)) contractFailure(task,file,[],'Unity write scope');
  }
}

function contractPaths(paths,name,key) {
  const target=key(name);
  return paths.filter(p=>key(p)===target || (!name.includes('/') && key(p).endsWith('/'+target)));
}

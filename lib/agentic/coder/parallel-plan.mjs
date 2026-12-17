import { taskEntityNames as normalizeEntityList, validContractReceipt } from '../shared-state.mjs';

/**
 * Stage 0: Pure deterministic diamond-topology task role resolution and static
 * parallelizability analysis. Zero LLM calls; safe to run on every plan.
 */

export const TASK_ROLES = Object.freeze(['foundation', 'module', 'integration']);
export const MAX_PARALLEL_DEVS_CAP = 3;

const TASK_ROLE_SET = new Set(TASK_ROLES);

const LEGACY_SHARED_ENTRIES = new Set([
  'src/app.mjs',
  'public/index.html',
  'public/app.js',
  'public/styles.css',
  'readme.md',
  'package.json',
  'package-lock.json',
  'server.mjs',
]);

const MULTI_STACK_SHARED_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'go.mod',
  'go.sum',
  'cargo.toml',
  'cargo.lock',
  'pom.xml',
  'manifest.json',
  'index.html',
  'public/index.html',
  'readme.md',
]);

const SHARED_ENTRY_PATTERNS = [
  /^(?:src|app)\/(?:app|main|index|server)\.(?:mjs|cjs|js|ts|tsx|py|go|rs|java)$/iu,
  /^cmd\/main\.go$/iu,
  /^public\/(?:index\.html|app\.js|styles\.css)$/iu,
];

export function normalizeWritePath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/^\/+/u, '')
    .replace(/\*+/gu, '')
    .replace(/\/+$/u, '');
}

export function foldWritePath(raw) {
  return normalizeWritePath(raw).normalize('NFC').toLowerCase();
}

export function writePathsOverlap(pathA, pathB) {
  const a = foldWritePath(pathA);
  const b = foldWritePath(pathB);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function isPathInWriteScope(candidatePath, allowedPaths = []) {
  const target = foldWritePath(candidatePath);
  if (!target) return false;
  return (Array.isArray(allowedPaths) ? allowedPaths : []).some(entry => {
    const scope = foldWritePath(entry);
    if (!scope) return false;
    return target === scope || target.startsWith(`${scope}/`);
  });
}

export function tasksHaveDisjointWrites(taskA, taskB) {
  const pathsA = Array.isArray(taskA?.writePaths) ? taskA.writePaths : [];
  const pathsB = Array.isArray(taskB?.writePaths) ? taskB.writePaths : [];
  for (const pa of pathsA) {
    for (const pb of pathsB) {
      if (writePathsOverlap(pa, pb)) return false;
    }
  }
  return true;
}

export function findOverlappingPaths(taskA, taskB) {
  const pathsA = Array.isArray(taskA?.writePaths) ? taskA.writePaths : [];
  const pathsB = Array.isArray(taskB?.writePaths) ? taskB.writePaths : [];
  const hits = [];
  for (const pa of pathsA) {
    for (const pb of pathsB) {
      if (writePathsOverlap(pa, pb)) hits.push(normalizeWritePath(pa));
    }
  }
  return [...new Set(hits)];
}

export function isSharedEntryPath(filePath, stackProfile = null) {
  const folded = foldWritePath(filePath);
  if (!folded) return false;
  if (!stackProfile || stackProfile.isLegacyNodeWeb) {
    if (LEGACY_SHARED_ENTRIES.has(folded)) return true;
  } else {
    if (MULTI_STACK_SHARED_FILES.has(folded)) return true;
    const protectedPaths = stackProfile.filePolicy?.protectedPaths ?? [];
    if (protectedPaths.some(p => foldWritePath(p) === folded)) return true;
  }
  return SHARED_ENTRY_PATTERNS.some(re => re.test(folded));
}

export function taskSharedEntryPaths(task, stackProfile = null) {
  const paths = Array.isArray(task?.writePaths) ? task.writePaths : [];
  return paths.filter(p => isSharedEntryPath(p, stackProfile)).map(normalizeWritePath);
}

export function resolveTaskRole(task, { layerIndex = 0, totalLayers = 1, stackProfile = null } = {}) {
  const declared = typeof task?.taskRole === 'string' ? task.taskRole.trim().toLowerCase() : '';
  if (TASK_ROLE_SET.has(declared)) {
    if (totalLayers <= 1) return declared;
    return declared;
  }
  if (totalLayers <= 1) return 'integration';
  if (layerIndex === 0) return 'foundation';
  if (layerIndex === totalLayers - 1) return 'integration';
  if (taskSharedEntryPaths(task, stackProfile).length > 0) return 'integration';
  return 'module';
}

function normalizeLayersInput(tasks, rawLayers) {
  if (Array.isArray(rawLayers) && rawLayers.length) {
    return rawLayers.map((entry, idx) => {
      if (Array.isArray(entry)) return { layer: idx, taskIds: entry.map(String) };
      return {
        layer: Number.isInteger(entry?.layer) ? entry.layer : idx,
        taskIds: Array.isArray(entry?.taskIds) ? entry.taskIds.map(String) : [],
      };
    }).filter(item => item.taskIds.length > 0);
  }
  return computeFallbackTopologicalLayers(tasks);
}

function computeFallbackTopologicalLayers(tasks) {
  const list = (Array.isArray(tasks) ? tasks : []).filter(t => t?.id);
  const known = new Set(list.map(t => String(t.id)));
  const pending = new Map(list.map(t => [
    String(t.id),
    new Set((Array.isArray(t.dependsOn) ? t.dependsOn : []).map(String).filter(d => known.has(d) && d !== String(t.id))),
  ]));
  const layers = [];
  const placed = new Set();
  while (pending.size) {
    const ready = [...pending.keys()].filter(id => [...pending.get(id)].every(dep => placed.has(dep)));
    if (!ready.length) {
      layers.push({ layer: layers.length, taskIds: [...pending.keys()] });
      break;
    }
    layers.push({ layer: layers.length, taskIds: ready });
    for (const id of ready) {
      pending.delete(id);
      placed.add(id);
    }
  }
  return layers;
}

function clampConcurrency(value) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num < 1) return 1;
  return Math.min(MAX_PARALLEL_DEVS_CAP, num);
}

function isEntityFrozenInContract(entityName, contract) {
  if (contract?.frozen !== true) return false;
  const list = Array.isArray(contract.sharedEntities) ? contract.sharedEntities : [];
  const match = list.find(e => String(e?.name || e || '').trim().toLowerCase() === entityName);
  if (match && typeof match === 'object') return Boolean(match.frozen);
  return Boolean(contract.frozen && match);
}

/**
 * Check whether two write-disjoint tasks mutate the same shared business entity
 * whose contract is not yet frozen.
 */
export function tasksShareUnfrozenState(taskA, taskB, crossModuleContract = null) {
  const entitiesA = normalizeEntityList(taskA);
  const entitiesB = normalizeEntityList(taskB);
  if (!entitiesA.length || !entitiesB.length) return [];
  const setB = new Set(entitiesB);
  return entitiesA.filter(entity => setB.has(entity) && !isEntityFrozenInContract(entity, crossModuleContract));
}

function taskHitsConflictHistory(task, conflictHistory) {
  if (!conflictHistory) return false;
  const items = conflictHistory instanceof Set
    ? conflictHistory
    : new Set(Array.isArray(conflictHistory) ? conflictHistory : []);
  if (!items.size) return false;
  if (items.has(task.id)) return true;
  const paths = (Array.isArray(task.writePaths) ? task.writePaths : []).map(foldWritePath);
  return paths.some(p => items.has(p));
}

function classifyParallelEligibility(task, { stackProfile, allowSharedEntry, taskRolesById, conflictHistory }) {
  const paths = (Array.isArray(task.writePaths) ? task.writePaths : []).map(normalizeWritePath).filter(Boolean);
  if (!paths.length) return { ok: false, skip: { taskId: task.id, reason: 'empty_write_paths' } };
  const role = taskRolesById?.[task.id] ?? task.taskRole ?? null;
  if (role === 'foundation' || role === 'integration') {
    return { ok: false, skip: { taskId: task.id, reason: `serial_role:${role}` } };
  }
  if (taskHitsConflictHistory(task, conflictHistory)) {
    return { ok: false, skip: { taskId: task.id, reason: 'historical_conflict_backoff' } };
  }
  const shared = allowSharedEntry ? [] : taskSharedEntryPaths(task, stackProfile);
  if (shared.length) return { ok: false, skip: { taskId: task.id, reason: 'shared_entry_path', paths: shared } };
  return { ok: true, skip: null };
}

/**
 * Partition one topological layer into a maximal pairwise write-disjoint parallel
 * batch plus any serial remainder so no task is ever dropped.
 * Supports contract receipt validity, shared-entity gating, and historical
 * conflict backoff to serial execution.
 */
function pickCompatibleParallelTasks(eligible, { limit, crossModuleContract, skippedReasons }) {
  const selected = [];
  const overflow = [];
  for (const task of eligible) {
    const fileDisjoint = selected.every(existing => tasksHaveDisjointWrites(existing, task));
    const sharedUnfrozen = selected.flatMap(existing => tasksShareUnfrozenState(existing, task, crossModuleContract));
    if (selected.length < limit && fileDisjoint && sharedUnfrozen.length === 0) {
      selected.push(task);
    } else {
      if (sharedUnfrozen.length > 0) {
        skippedReasons.push({ taskId: task.id, reason: 'shared_mutable_state_unfrozen', entities: [...new Set(sharedUnfrozen)] });
      }
      overflow.push(task);
    }
  }
  return { selected, overflow };
}

export function selectDisjointParallelBatch(layerTasks, options = {}) {
  const limit = clampConcurrency(options.maxParallelDevs ?? 2);
  const list = Array.isArray(layerTasks) ? layerTasks.filter(Boolean) : [];
  if (options.contractReceiptValid === false || !validContractReceipt(options.crossModuleContract)) {
    return { parallelTasks: [], serialRemainder: list, skippedReasons: list.map(t => ({ taskId: t.id, reason: 'contract_receipt_invalid' })) };
  }
  if (limit < 2 || list.length < 2) return { parallelTasks: [], serialRemainder: list, skippedReasons: [] };
  const eligible = [];
  const ineligible = [];
  const skippedReasons = [];
  const eligOpts = {
    stackProfile: options.stackProfile ?? null,
    allowSharedEntry: Boolean(options.allowSharedEntry),
    taskRolesById: options.taskRolesById ?? null,
    conflictHistory: options.conflictHistory ?? null,
  };
  for (const task of list) {
    const verdict = classifyParallelEligibility(task, eligOpts);
    if (verdict.ok) eligible.push(task);
    else {
      ineligible.push(task);
      skippedReasons.push(verdict.skip);
    }
  }
  const { selected, overflow } = pickCompatibleParallelTasks(eligible, {
    limit,
    crossModuleContract: options.crossModuleContract ?? null,
    skippedReasons,
  });
  if (selected.length < 2) return { parallelTasks: [], serialRemainder: list, skippedReasons };
  return { parallelTasks: selected, serialRemainder: [...overflow, ...ineligible], skippedReasons };
}

/**
 * Prioritize high-risk vertical-slice tasks (auth, concurrency, shared mutable
 * entities) ahead of peripheral UI/read-only tasks within topological layers.
 */
export function prioritizeTasksByRisk(tasks = []) {
  const list = Array.isArray(tasks) ? [...tasks] : [];
  const score = task => {
    const text = `${task?.title || ''} ${task?.description || ''} ${(task?.writePaths || []).join(' ')}`;
    let pts = 0;
    if (normalizeEntityList(task).length > 0) pts += 40;
    if (/auth|login|session|鉴权|登录/iu.test(text)) pts += 30;
    if (/concurrency|race|seat|balance|quota|booking|reservation|并发|名额|余额|扣次|预约|库存/iu.test(text)) pts += 30;
    if (/db|sqlite|schema|migration|persistence|持久化/iu.test(text)) pts += 20;
    if (/dashboard|styles?\.css|theme|看板|样式|只读/iu.test(text)) pts -= 15;
    return pts;
  };
  return list.sort((a, b) => score(b) - score(a));
}

function detectLayerWarnings(layerDef, layerTasks, stackProfile, isMiddleLayer) {
  const warnings = [];
  for (const task of layerTasks) {
    const paths = (Array.isArray(task.writePaths) ? task.writePaths : []).map(normalizeWritePath).filter(Boolean);
    if (!paths.length) {
      warnings.push({ code: 'empty_write_paths', layer: layerDef.layer, taskIds: [task.id], detail: `${task.id} 缺少 writePaths` });
    }
    if (isMiddleLayer && layerTasks.length >= 2) {
      const shared = taskSharedEntryPaths(task, stackProfile);
      if (shared.length) {
        warnings.push({
          code: 'shared_entry_in_parallel_layer',
          layer: layerDef.layer,
          taskIds: [task.id],
          paths: shared,
          detail: `中间层 Layer ${layerDef.layer} 的 ${task.id} 修改共享入口文件（${shared.join(', ')}），已强制保留串行`,
        });
      }
    }
  }
  if (isMiddleLayer && layerTasks.length >= 2) {
    for (let i = 0; i < layerTasks.length; i += 1) {
      for (let j = i + 1; j < layerTasks.length; j += 1) {
        const overlaps = findOverlappingPaths(layerTasks[i], layerTasks[j]);
        if (overlaps.length) {
          warnings.push({
            code: 'overlapping_write_paths',
            layer: layerDef.layer,
            taskIds: [layerTasks[i].id, layerTasks[j].id],
            paths: overlaps,
            detail: `Layer ${layerDef.layer} 中 ${layerTasks[i].id} 与 ${layerTasks[j].id} 存在重叠写入路径（${overlaps.join(', ')}）`,
          });
        }
      }
    }
  }
  return warnings;
}

function summarizeParallelPlan({ eligible, diamondCompliant, parallelEligibleGroups, parallelTaskCount, totalTasks, maxSuggestedConcurrency, warnings }) {
  if (!eligible) {
    const reason = warnings[0]?.detail || '当前任务拆解为单链或仅含基础/集成层，将采用单 Dev 增量串行执行';
    return `并行评估：不可并行（0/${totalTasks} 任务，${reason}）。`;
  }
  const groupText = parallelEligibleGroups.map(g => `L${g.layer}[${g.taskIds.join('+')}]`).join('、');
  const shape = diamondCompliant ? '符合钻石型拓扑（骨架→并行模块→集成）' : '部分中间层可并行';
  return `并行评估：可并行 ${parallelTaskCount}/${totalTasks} 项任务（${groupText}，建议并发度 ${maxSuggestedConcurrency}，${shape}）。`;
}

function buildSerialOnlyAnalysis({ list, normalizedLayers, byId, stackProfile, executionMode }) {
  const totalLayers = normalizedLayers.length;
  const taskRolesById = {};
  const layerBreakdown = [];
  const warnings = [];
  for (const [idx, layerDef] of normalizedLayers.entries()) {
    for (const id of layerDef.taskIds) {
      const task = byId.get(id);
      if (task) taskRolesById[id] = resolveTaskRole(task, { layerIndex: idx, totalLayers, stackProfile });
    }
    layerBreakdown.push({
      layer: layerDef.layer,
      stage: idx === 0 && totalLayers > 1 ? 'foundation' : 'integration',
      taskIds: layerDef.taskIds,
      parallelTaskIds: [],
      serialTaskIds: layerDef.taskIds,
    });
  }
  if (executionMode === 'single_dev') {
    warnings.push({ code: 'single_dev_mode', layer: 0, taskIds: list.map(t => t.id), detail: '轻量单 Dev 模式，不启用多 Dev 并行' });
  } else if (totalLayers < 3) {
    warnings.push({ code: 'no_middle_layers', layer: 0, taskIds: list.map(t => t.id), detail: `仅 ${totalLayers} 层（需 ≥3 层以分离骨架层、并行模块层与集成层）` });
  }
  return {
    eligible: false,
    diamondCompliant: false,
    executionMode,
    maxSuggestedConcurrency: 1,
    totalTasks: list.length,
    parallelTaskCount: 0,
    parallelRatio: 0,
    taskRolesById,
    parallelEligibleGroups: [],
    layerBreakdown,
    warnings,
    summary: summarizeParallelPlan({
      eligible: false, diamondCompliant: false, parallelEligibleGroups: [],
      parallelTaskCount: 0, totalTasks: list.length, maxSuggestedConcurrency: 1, warnings,
    }),
  };
}

function classifySingleLayer({ idx, layerDef, totalLayers, byId, stackProfile, maxParallelDevs, taskRolesById }) {
  const layerTasks = layerDef.taskIds.map(id => byId.get(id)).filter(Boolean);
  const isMiddle = idx > 0 && idx < totalLayers - 1;
  for (const task of layerTasks) {
    taskRolesById[task.id] = resolveTaskRole(task, { layerIndex: idx, totalLayers, stackProfile });
  }
  const layerWarnings = detectLayerWarnings(layerDef, layerTasks, stackProfile, isMiddle);
  if (!isMiddle) {
    return {
      warnings: layerWarnings,
      group: null,
      breakdown: {
        layer: layerDef.layer,
        stage: idx === 0 ? 'foundation' : 'integration',
        taskIds: layerTasks.map(t => t.id),
        parallelTaskIds: [],
        serialTaskIds: layerTasks.map(t => t.id),
      },
    };
  }
  const { parallelTasks, serialRemainder } = selectDisjointParallelBatch(layerTasks, {
    maxParallelDevs, stackProfile, taskRolesById,
  });
  const parallelIds = parallelTasks.map(t => t.id);
  const serialIds = serialRemainder.map(t => t.id);
  const group = parallelIds.length >= 2
    ? {
      layer: layerDef.layer,
      taskIds: parallelIds,
      serialRemainderIds: serialIds,
      writePathSets: Object.fromEntries(parallelTasks.map(t => [t.id, t.writePaths ?? []])),
    }
    : null;
  return {
    warnings: layerWarnings,
    group,
    breakdown: {
      layer: layerDef.layer,
      stage: group ? 'parallel_modules' : 'serial_module',
      taskIds: layerTasks.map(t => t.id),
      parallelTaskIds: parallelIds,
      serialTaskIds: serialIds,
    },
  };
}

function buildAnalyzedPlanReport({ list, normalizedLayers, executionMode, taskRolesById, parallelEligibleGroups, layerBreakdown, warnings }) {
  const totalLayers = normalizedLayers.length;
  const parallelTaskCount = parallelEligibleGroups.reduce((sum, g) => sum + g.taskIds.length, 0);
  const maxSuggestedConcurrency = Math.min(
    MAX_PARALLEL_DEVS_CAP,
    parallelEligibleGroups.reduce((max, g) => Math.max(max, g.taskIds.length), 1),
  );
  const eligible = parallelEligibleGroups.length > 0;
  const firstLayerCount = normalizedLayers[0]?.taskIds?.length ?? 0;
  const lastLayerCount = normalizedLayers[totalLayers - 1]?.taskIds?.length ?? 0;
  const diamondCompliant = Boolean(eligible && firstLayerCount >= 1 && lastLayerCount === 1);
  const parallelRatio = list.length ? Number((parallelTaskCount / list.length).toFixed(2)) : 0;

  return {
    eligible,
    diamondCompliant,
    executionMode,
    maxSuggestedConcurrency,
    totalTasks: list.length,
    parallelTaskCount,
    parallelRatio,
    taskRolesById,
    parallelEligibleGroups,
    layerBreakdown,
    warnings,
    summary: summarizeParallelPlan({
      eligible, diamondCompliant, parallelEligibleGroups,
      parallelTaskCount, totalTasks: list.length, maxSuggestedConcurrency, warnings,
    }),
  };
}

/**
 * Analyze a PM task plan for diamond-topology compliance and safe parallelizable layers.
 */
export function analyzeParallelPlan(options = {}) {
  const { tasks = [], layers = null, stackProfile = null, executionMode = 'layered', maxParallelDevs = MAX_PARALLEL_DEVS_CAP } = options;
  const list = Array.isArray(tasks) ? tasks.filter(t => t?.id) : [];
  const byId = new Map(list.map(t => [String(t.id), t]));
  const normalizedLayers = normalizeLayersInput(list, layers);
  const totalLayers = normalizedLayers.length;

  if (executionMode === 'single_dev' || list.length < 3 || totalLayers < 3) {
    return buildSerialOnlyAnalysis({ list, normalizedLayers, byId, stackProfile, executionMode });
  }

  const taskRolesById = {};
  const warnings = [];
  const parallelEligibleGroups = [];
  const layerBreakdown = [];
  for (const [idx, layerDef] of normalizedLayers.entries()) {
    const out = classifySingleLayer({ idx, layerDef, totalLayers, byId, stackProfile, maxParallelDevs, taskRolesById });
    warnings.push(...out.warnings);
    layerBreakdown.push(out.breakdown);
    if (out.group) parallelEligibleGroups.push(out.group);
  }
  return buildAnalyzedPlanReport({ list, normalizedLayers, executionMode, taskRolesById, parallelEligibleGroups, layerBreakdown, warnings });
}

function parseRawParallelOption(raw) {
  if (raw === undefined || raw === null || raw === '') return { kind: 'unset' };
  if (typeof raw === 'boolean') return { kind: 'fixed', value: raw ? 2 : 1 };
  const text = String(raw).trim().toLowerCase();
  if (!text || text === 'auto') return { kind: 'auto' };
  if (text === 'off' || text === 'false' || text === 'single') return { kind: 'fixed', value: 1 };
  if (text === 'true') return { kind: 'fixed', value: 2 };
  const num = Number(text);
  if (Number.isFinite(num)) return { kind: 'fixed', value: clampConcurrency(num) };
  return { kind: 'unset' };
}

/**
 * Resolve effective greenfield `maxParallelDevs` (1..3) with safe single-dev defaults
 * for light/medium apps and automatic graduated parallelism (2) for complex apps.
 */
export function normalizeMaxParallelDevs(requested, { scopeProfile = null, env = process.env } = {}) {
  const direct = parseRawParallelOption(requested);
  if (direct.kind === 'fixed') return direct.value;
  if (direct.kind === 'auto') return clampConcurrency(scopeProfile?.recommendedMaxParallelDevs ?? 1);

  const fromEnv = parseRawParallelOption(env?.TASKFLOW_MAX_PARALLEL_DEVS);
  if (fromEnv.kind === 'fixed') return fromEnv.value;
  return clampConcurrency(scopeProfile?.recommendedMaxParallelDevs ?? 1);
}

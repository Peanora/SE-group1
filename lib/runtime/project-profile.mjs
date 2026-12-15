export const DEFAULT_PROJECT_PROFILE_ID = 'small-zero-dep';

const COMMON_ROOTS = Object.freeze(['src', 'public', 'migrations', 'tests', 'docs']);
const COMMON_EXTENSIONS = Object.freeze(['.mjs', '.js', '.cjs', '.html', '.css', '.json', '.sql', '.md', '.txt', '.svg']);

export const PROJECT_PROFILES = Object.freeze({
  'small-zero-dep': Object.freeze({
    id: 'small-zero-dep',
    label: '轻量零依赖档（默认）',
    entryFile: 'src/app.mjs',
    allowExternalDependencies: false,
    maxFiles: 60,
    maxFileBytes: 128 * 1024,
    maxTotalBytes: 2 * 1024 * 1024,
    allowedRoots: COMMON_ROOTS,
    allowedExtensions: COMMON_EXTENSIONS,
    budget: Object.freeze({
      base: Object.freeze({
        maxSpecCalls: 6,
        maxCodeAttempts: 3,
        maxCoderTurnsPerAttempt: 26,
        maxTestRoundsPerCandidate: 2,
        maxTotalCalls: 80,
        timeoutMs: 1_800_000,
      }),
      perTaskScaling: Object.freeze({
        baselineTasks: 4,
        turnsPerExtraTask: 0,
        callsPerExtraTask: 0,
        timeoutMsPerExtraTask: 0,
      }),
      hardCap: Object.freeze({
        maxSpecCalls: 6,
        maxCodeAttempts: 5,
        maxCoderTurnsPerAttempt: 26,
        maxTestRoundsPerCandidate: 3,
        maxTotalCalls: 80,
        timeoutMs: 1_800_000,
      }),
    }),
  }),
  'medium-modular': Object.freeze({
    id: 'medium-modular',
    label: '中型多模块零依赖档',
    entryFile: 'src/app.mjs',
    allowExternalDependencies: false,
    maxFiles: 160,
    maxFileBytes: 256 * 1024,
    maxTotalBytes: 6 * 1024 * 1024,
    allowedRoots: COMMON_ROOTS,
    allowedExtensions: COMMON_EXTENSIONS,
    budget: Object.freeze({
      base: Object.freeze({
        maxSpecCalls: 12,
        maxCodeAttempts: 5,
        maxCoderTurnsPerAttempt: 56,
        maxTestRoundsPerCandidate: 3,
        maxTotalCalls: 260,
        timeoutMs: 3_600_000,
      }),
      perTaskScaling: Object.freeze({
        baselineTasks: 4,
        turnsPerExtraTask: 6,
        callsPerExtraTask: 25,
        timeoutMsPerExtraTask: 180_000,
      }),
      hardCap: Object.freeze({
        maxSpecCalls: 20,
        maxCodeAttempts: 8,
        maxCoderTurnsPerAttempt: 120,
        maxTestRoundsPerCandidate: 5,
        maxTotalCalls: 600,
        timeoutMs: 7_200_000,
      }),
    }),
  }),
});

export const PROJECT_PROFILE_IDS = Object.freeze(Object.keys(PROJECT_PROFILES));

/**
 * Resolve a controlled ProjectProfile by id or object (defaults to `small-zero-dep`).
 * @param {string | { id?: string } | null} [profileOrId]
 */
export function resolveProjectProfile(profileOrId = DEFAULT_PROJECT_PROFILE_ID) {
  if (!profileOrId) return PROJECT_PROFILES[DEFAULT_PROJECT_PROFILE_ID];
  if (typeof profileOrId === 'string') {
    const key = profileOrId.trim();
    if (!key) return PROJECT_PROFILES[DEFAULT_PROJECT_PROFILE_ID];
    if (Object.hasOwn(PROJECT_PROFILES, key)) return PROJECT_PROFILES[key];
    throw new Error(`未知的 ProjectProfile 档位：${key}（允许：${PROJECT_PROFILE_IDS.join(', ')}）。`);
  }
  if (typeof profileOrId === 'object' && typeof profileOrId.id === 'string' && Object.hasOwn(PROJECT_PROFILES, profileOrId.id)) {
    return PROJECT_PROFILES[profileOrId.id];
  }
  throw new Error(`无效的 ProjectProfile 配置（允许：${PROJECT_PROFILE_IDS.join(', ')}）。`);
}

function clampPositiveInt(value, fallback, cap) {
  const num = Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(cap, num));
}

export function computeProfileBudget(profileOrId = DEFAULT_PROJECT_PROFILE_ID, { taskCount = 0, overrides = null } = {}) {
  const profile = resolveProjectProfile(profileOrId);
  const { base, perTaskScaling, hardCap } = profile.budget;
  const safeTasks = Number.isFinite(taskCount) ? Math.max(0, Math.floor(taskCount)) : 0;
  const extraTasks = Math.max(0, safeTasks - perTaskScaling.baselineTasks);

  const scaled = {
    maxSpecCalls: base.maxSpecCalls,
    maxCodeAttempts: base.maxCodeAttempts,
    maxCoderTurnsPerAttempt: base.maxCoderTurnsPerAttempt + extraTasks * perTaskScaling.turnsPerExtraTask,
    maxTestRoundsPerCandidate: base.maxTestRoundsPerCandidate,
    maxTotalCalls: base.maxTotalCalls + extraTasks * perTaskScaling.callsPerExtraTask,
    timeoutMs: base.timeoutMs + extraTasks * perTaskScaling.timeoutMsPerExtraTask,
  };
  const src = overrides && typeof overrides === 'object' ? { ...scaled, ...overrides } : scaled;
  return {
    maxSpecCalls: clampPositiveInt(src.maxSpecCalls, scaled.maxSpecCalls, hardCap.maxSpecCalls),
    maxCodeAttempts: clampPositiveInt(src.maxCodeAttempts, scaled.maxCodeAttempts, hardCap.maxCodeAttempts),
    maxCoderTurnsPerAttempt: clampPositiveInt(src.maxCoderTurnsPerAttempt, scaled.maxCoderTurnsPerAttempt, hardCap.maxCoderTurnsPerAttempt),
    maxTestRoundsPerCandidate: clampPositiveInt(src.maxTestRoundsPerCandidate, scaled.maxTestRoundsPerCandidate, hardCap.maxTestRoundsPerCandidate),
    maxTotalCalls: clampPositiveInt(src.maxTotalCalls, scaled.maxTotalCalls, hardCap.maxTotalCalls),
    timeoutMs: clampPositiveInt(src.timeoutMs, scaled.timeoutMs, hardCap.timeoutMs),
  };
}

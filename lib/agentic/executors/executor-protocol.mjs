const SECRET_ENV_KEY_RE = /(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE_KEY|COOKIE|AUTH)/iu;
const CODING_HEAVY_ROLES = new Set(['coding', 'debugging', 'refactor', 'brownfield_coding']);
const API_LIGHT_ROLES = new Set(['meeting', 'spec', 'planning', 'review', 'testing', 'materials', 'light_fix']);

export const EXECUTOR_CAPABILITIES = Object.freeze({
  'codex-app-server': Object.freeze({
    id: 'codex-app-server',
    kind: 'native',
    supportsResume: true,
    worktreeIsolated: true,
    usageVisibility: 'turn_tokens_only',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: true,
    recommendedRoles: Object.freeze(['coding', 'debugging', 'recon', 'planning', 'review']),
  }),
  'antigravity-native': Object.freeze({
    id: 'antigravity-native',
    kind: 'native',
    supportsResume: true,
    worktreeIsolated: true,
    usageVisibility: 'turn_tokens_only',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: true,
    recommendedRoles: Object.freeze(['coding', 'debugging', 'recon', 'planning', 'review', 'testing']),
  }),
  'opencode-native': Object.freeze({
    id: 'opencode-native',
    kind: 'native',
    supportsResume: true,
    worktreeIsolated: true,
    usageVisibility: 'turn_tokens_only',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: true,
    recommendedRoles: Object.freeze(['coding', 'debugging', 'recon', 'planning', 'review', 'testing']),
  }),
  'claude-code-cli': Object.freeze({
    id: 'claude-code-cli',
    kind: 'native',
    supportsResume: true,
    worktreeIsolated: true,
    usageVisibility: 'turn_tokens_only',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: true,
    recommendedRoles: Object.freeze(['coding', 'debugging', 'recon', 'review']),
  }),
  'pi-cli': Object.freeze({
    id: 'pi-cli',
    kind: 'native',
    supportsResume: true,
    worktreeIsolated: true,
    usageVisibility: 'turn_tokens_only',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: true,
    recommendedRoles: Object.freeze(['coding', 'debugging', 'recon', 'review']),
  }),
  'gemini-cli': Object.freeze({
    id: 'gemini-cli',
    kind: 'native',
    supportsResume: true,
    worktreeIsolated: true,
    usageVisibility: 'turn_tokens_only',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: true,
    recommendedRoles: Object.freeze(['coding', 'debugging', 'recon', 'planning', 'review']),
  }),
  'managed-api': Object.freeze({
    id: 'managed-api',
    kind: 'api',
    supportsResume: false,
    worktreeIsolated: true,
    usageVisibility: 'exact_per_call',
    toolTraceAvailable: true,
    largeRepoCodingRecommended: false,
    recommendedRoles: Object.freeze(['meeting', 'spec', 'planning', 'review', 'testing', 'materials', 'light_fix']),
  }),
});

export function getExecutorCapability(id) {
  return EXECUTOR_CAPABILITIES[String(id || '')] || null;
}

function firstAvailableNative(available) {
  for (const id of available) {
    const cap = getExecutorCapability(id);
    if (cap && cap.kind === 'native') return cap;
  }
  return null;
}

function pickPreferredExecutor(preferred, available, role, complexity) {
  if (!preferred || !available.includes(preferred.id)) return null;
  const needsWarn = CODING_HEAVY_ROLES.has(role) && complexity === 'complex' && !preferred.largeRepoCodingRecommended;
  const warning = needsWarn ? '托管 API Agent 不推荐用于大型复杂仓库长程编码，建议切回原生执行器' : null;
  return { executorId: preferred.id, capability: preferred, reason: '遵循显式指定的执行器配置', boundaryNote: warning };
}

function buildFallbackSelection(available, role) {
  const fallback = getExecutorCapability(available[0]) || EXECUTOR_CAPABILITIES['managed-api'];
  const boundaryNote = CODING_HEAVY_ROLES.has(role) ? '大型仓库长程编码在纯 API 降级模式下受上下文与工具边界限制' : null;
  return { executorId: fallback.id, capability: fallback, reason: '当前环境未检测到可用原生 CLI，降级至托管 API 执行器', boundaryNote };
}

/**
 * Select the most suitable executor for a given role and complexity tier while
 * enforcing a clear capability boundary between native coding executors and managed API agents.
 * @param {any} [input]
 */
export function selectExecutorForRole(input = {}) {
  const role = String(input.role || 'coding');
  const complexity = String(input.taskComplexity || 'medium');
  const available = Array.isArray(input.availableExecutors) && input.availableExecutors.length
    ? input.availableExecutors
    : ['managed-api'];
  const preferred = input.preferredExecutor ? getExecutorCapability(input.preferredExecutor) : null;

  const explicit = pickPreferredExecutor(preferred, available, role, complexity);
  if (explicit) return explicit;

  const nativeCap = firstAvailableNative(available);
  if (CODING_HEAVY_ROLES.has(role) && nativeCap) {
    return { executorId: nativeCap.id, capability: nativeCap, reason: '编码与排错任务优先分配原生编程执行器', boundaryNote: null };
  }
  if (API_LIGHT_ROLES.has(role) && available.includes('managed-api')) {
    return {
      executorId: 'managed-api',
      capability: EXECUTOR_CAPABILITIES['managed-api'],
      reason: '轻量决策、评审、测试设计与资料任务适合使用用量完全透明的托管 API 执行器',
      boundaryNote: null,
    };
  }
  if (nativeCap) {
    return { executorId: nativeCap.id, capability: nativeCap, reason: '使用当前可用的原生执行器', boundaryNote: null };
  }
  return buildFallbackSelection(available, role);
}

/**
 * Construct an isolated child-process environment for any executor worktree,
 * stripping credentials/tokens so candidate code or untrusted tests cannot exfiltrate keys.
 * @param {Record<string, string | undefined>} baseEnv
 * @param {any} [options]
 */
export function buildIsolatedExecutorEnv(baseEnv = {}, options = {}) {
  const cleanEnv = {};
  const strippedEnvKeys = [];
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value !== 'string') continue;
    if (SECRET_ENV_KEY_RE.test(key)) {
      strippedEnvKeys.push(key);
      continue;
    }
    cleanEnv[key] = value;
  }
  cleanEnv.TASKFLOW_ISOLATED = '1';
  if (options.readOnly) cleanEnv.TASKFLOW_READ_ONLY = '1';
  return {
    env: cleanEnv,
    isolationPolicy: {
      worktreePath: options.worktreePath || null,
      role: options.role || 'coding',
      readOnly: Boolean(options.readOnly),
      enforceFrozenTestIntegrity: true,
      strippedEnvKeys,
    },
  };
}

function normPath(p) {
  return String(p || '').replace(/\\/gu, '/').replace(/^\.\//u, '');
}

function isSubfolderRelocation(cleanTarget, allowed) {
  const allowedSlash = allowed.lastIndexOf('/');
  const targetSlash = cleanTarget.lastIndexOf('/');
  if (allowedSlash <= 0 || targetSlash <= allowedSlash) return false;
  const allowedDir = allowed.slice(0, allowedSlash);
  const targetDir = cleanTarget.slice(0, targetSlash);
  return targetDir.startsWith(`${allowedDir}/`) && cleanTarget.slice(targetSlash + 1) === allowed.slice(allowedSlash + 1);
}

function isAllowedWrite(filePath, allowedWritePaths) {
  if (!Array.isArray(allowedWritePaths) || allowedWritePaths.length === 0) return true;
  const clean = normPath(filePath);
  return allowedWritePaths.some(raw => {
    const allowed = normPath(raw);
    return clean === allowed || clean.startsWith(`${allowed}/`) || isSubfolderRelocation(clean, allowed);
  });
}

function collectChangedPaths(beforeHashes, afterHashes) {
  const before = beforeHashes || {};
  const after = afterHashes || {};
  const allPaths = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [];
  for (const filePath of allPaths) {
    if (before[filePath] !== after[filePath]) changed.push(normPath(filePath));
  }
  return changed.sort();
}

/**
 * Independent platform-side post-run boundary check after ANY native or API executor finishes.
 * Never trusts the agent's self-report for write scope or frozen test integrity.
 * @param {any} [input]
 */
export function verifyExecutorPostRunBoundary(input = {}) {
  const changedPaths = collectChangedPaths(input.beforeHashes, input.afterHashes);
  const frozenSet = new Set((input.frozenTestPaths || []).map(normPath));
  const violations = [];

  if (input.readOnly && changedPaths.length > 0) {
    violations.push({ code: 'readonly_violation', paths: changedPaths, detail: `只读角色修改了文件：${changedPaths.join(', ')}` });
  }
  const tamperedFrozen = changedPaths.filter(p => frozenSet.has(p));
  if (tamperedFrozen.length > 0) {
    violations.push({ code: 'frozen_test_tampering', paths: tamperedFrozen, detail: `修改了冻结测试：${tamperedFrozen.join(', ')}` });
  }
  const outOfScope = input.readOnly
    ? []
    : changedPaths.filter(p => !isAllowedWrite(p, input.allowedWritePaths));
  if (outOfScope.length > 0) {
    violations.push({ code: 'out_of_scope_write', paths: outOfScope, detail: `越界写入了非授权文件：${outOfScope.join(', ')}` });
  }
  return { ok: violations.length === 0, changedPaths, violations };
}

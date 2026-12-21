import { HttpError } from '../../lib/core/documents.mjs';

export const ISOLATION_LEVELS = Object.freeze({
  PROJECTED_DIR_CLI_POLICY: 'projected_dir_cli_policy',
  OS_SANDBOX: 'os_sandbox',
});

/**
 * Authoritative executor capability registry decoupling "supports native mode"
 * from "legacy default executor" so newly promoted CLIs (Claude, Pi, Gemini)
 * NEVER silently escalate existing managed-only configurations (C05 / R4).
 */
export const CLI_EXECUTOR_REGISTRY = Object.freeze({
  'codex-local': Object.freeze({
    targetId: 'codex-local',
    key: 'codex',
    provider: 'Codex',
    transport: 'codex-app-server',
    supportsManaged: true,
    supportsNative: true,
    supportsResume: true,
    legacyDefaultExecutor: 'native',
    defaultIsolationLevel: ISOLATION_LEVELS.OS_SANDBOX,
  }),
  'cli-agy': Object.freeze({
    targetId: 'cli-agy',
    key: 'agy',
    provider: 'Antigravity',
    transport: 'antigravity-cli',
    supportsManaged: true,
    supportsNative: true,
    supportsResume: true,
    legacyDefaultExecutor: 'native',
    defaultIsolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
  }),
  'cli-opencode': Object.freeze({
    targetId: 'cli-opencode',
    key: 'opencode',
    provider: 'OpenCode',
    transport: 'opencode-cli',
    supportsManaged: true,
    supportsNative: true,
    supportsResume: true,
    legacyDefaultExecutor: 'native',
    defaultIsolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
  }),
  'cli-claude': Object.freeze({
    targetId: 'cli-claude',
    key: 'claude',
    provider: 'Claude Code',
    transport: 'claude-cli',
    supportsManaged: true,
    supportsNative: true,
    supportsResume: true,
    legacyDefaultExecutor: 'managed',
    defaultIsolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
  }),
  'cli-pi': Object.freeze({
    targetId: 'cli-pi',
    key: 'pi',
    provider: 'Pi',
    transport: 'pi-cli',
    supportsManaged: true,
    supportsNative: true,
    supportsResume: true,
    legacyDefaultExecutor: 'managed',
    defaultIsolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
  }),
  'cli-gemini': Object.freeze({
    targetId: 'cli-gemini',
    key: 'gemini',
    provider: 'Gemini CLI',
    transport: 'gemini-cli',
    supportsManaged: true,
    supportsNative: true,
    supportsResume: true,
    legacyDefaultExecutor: 'managed',
    defaultIsolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
  }),
});

const BY_KEY = new Map(Object.values(CLI_EXECUTOR_REGISTRY).map(entry => [entry.key, entry]));

export function getExecutorDescriptor(targetId) {
  return CLI_EXECUTOR_REGISTRY[String(targetId || '')] || null;
}

export function getExecutorDescriptorByKey(key) {
  return BY_KEY.get(String(key || '')) || null;
}

export function supportsNativeTarget(targetId) {
  return Boolean(getExecutorDescriptor(targetId)?.supportsNative);
}

export function resolveLegacyDefaultExecutor(targetId) {
  return getExecutorDescriptor(targetId)?.legacyDefaultExecutor || 'managed';
}

export function resolveRequestedExecutor(targetId, requestedExecutor) {
  const executor = requestedExecutor ?? resolveLegacyDefaultExecutor(targetId);
  if (!['managed', 'native'].includes(executor)) {
    throw new HttpError(400, '模型、推理强度或执行模式无效。');
  }
  assertExecutorSupported(targetId, executor);
  return executor;
}

export function assertExecutorSupported(targetId, executor) {
  if (executor !== 'native') return true;
  const desc = getExecutorDescriptor(targetId);
  if (!desc || !desc.supportsNative) {
    throw new HttpError(
      400,
      '原生 Agent 模式需要本机 Codex、Antigravity、OpenCode、Claude Code、Pi 或 Gemini CLI。',
    );
  }
  return desc;
}

/**
 * Enforce the frozen C02 isolation trust boundary matrix:
 * - Unattended / automated / protected Bash execution REQUIRES `os_sandbox`.
 * - Low-isolation (`projected_dir_cli_policy`) manual write requires explicit
 *   `hostAccessRiskConfirmed` when strict risk gating is enabled.
 * - Independent trusted verification / automatic merge cannot rely solely on
 *   `projected_dir_cli_policy` self-reports.
 * @param {any} input
 */
function assertWriteIsolationAllowed(isOsSandbox, opts) {
  if (isOsSandbox) return;
  if (opts.unattended || opts.requireOsSandboxForNativeBash) {
    throw new HttpError(
      403,
      '当前策略禁止在无 OS 级沙箱隔离（projected_dir_cli_policy）下执行无人值守或受保护的原生写入任务。',
    );
  }
  if (opts.requireExplicitHostRiskConsent && opts.hostAccessRiskConfirmed !== true) {
    throw new HttpError(
      403,
      '低隔离原生写入模式需要明确的宿主访问风险确认（hostAccessRiskConfirmed: true）。',
    );
  }
}

export function evaluateNativeIsolationPolicy(input = {}) {
  const isolationLevel = input.isolationLevel || ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY;
  const isOsSandbox = isolationLevel === ISOLATION_LEVELS.OS_SANDBOX;
  if (input.readOnly) {
    return {
      allowed: true,
      isolationLevel,
      requiresTrustedReverification: !isOsSandbox,
      note: isOsSandbox ? 'OS 沙箱只读分析' : '受限投影目录 + CLI 只读策略（非 OS 级进程隔离）',
    };
  }
  assertWriteIsolationAllowed(isOsSandbox, input);
  return {
    allowed: true,
    isolationLevel,
    requiresTrustedReverification: !isOsSandbox,
    note: isOsSandbox
      ? 'OS 沙箱原生写入'
      : '受限投影目录 + CLI 策略模式（产出须在独立受信任环境中重新验收后方可发布或合并）',
  };
}

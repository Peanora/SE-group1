import { ARCHETYPE_MAP } from './archetypes.mjs';
import { STACK_CATALOG } from './catalog.mjs';
import { parseSafeStartCommand } from '../runtime/native-http-runtime.mjs';

const SUPPORTED_ADAPTERS = new Set([
  'stdio-node-worker',
  'http-process',
  'static-web',
  'cli-process',
  'package-contract',
  'browser-extension',
]);

function checkNativeAdapterCompatibility(stack, issues) {
  if (!stack.supportsNative) return;
  if (stack.requiresDocker) {
    issues.push('supportsNative=true 与 requiresDocker=true 冲突');
  }
  if (stack.runtimeAdapter === 'http-process') {
    if (!stack.commands?.start) {
      issues.push('本机 http-process 缺少 commands.start');
      return;
    }
    try {
      parseSafeStartCommand(stack.commands.start, stack.commands.defaultPort || 3000);
    } catch (err) {
      issues.push(`本机 http-process 启动命令不兼容：${err.message}`);
    }
  }
}

function checkRequiredCommands(stack, issues) {
  const cmd = stack.commands || {};
  if (stack.runtimeAdapter === 'http-process' && !cmd.start) issues.push('缺少 commands.start');
  if (stack.runtimeAdapter === 'cli-process' && !cmd.cliEntry) issues.push('缺少 commands.cliEntry');
  if (stack.runtimeAdapter === 'package-contract' && !cmd.packageCmd) issues.push('缺少 commands.packageCmd');
  if (stack.runtimeAdapter === 'static-web' && !cmd.staticDir) issues.push('缺少 commands.staticDir');
  if (stack.runtimeAdapter === 'browser-extension' && !cmd.manifestPath) issues.push('缺少 commands.manifestPath');
}

function resolveSupportedLevel(stack, archetype) {
  const engines = archetype?.verificationEngines || [];
  if (stack.id === 'node-zero-dep-web') return 'L3_DOMAIN_ACCEPTANCE';
  if (engines.includes('cli') || engines.includes('package')) return 'L3_DOMAIN_ACCEPTANCE';
  if (engines.includes('http') && !engines.includes('browser')) return 'L3_DOMAIN_ACCEPTANCE';
  if (engines.includes('browser')) {
    return stack.runtimeAdapter === 'browser-extension' ? 'L2_ENGINEERING' : 'L3_DOMAIN_ACCEPTANCE';
  }
  return 'L2_ENGINEERING';
}

export function auditSingleStack(stack) {
  const issues = [];
  if (!SUPPORTED_ADAPTERS.has(stack.runtimeAdapter)) {
    issues.push(`未知 runtimeAdapter：${stack.runtimeAdapter}`);
  }
  const archetype = ARCHETYPE_MAP[stack.defaultArchetype];
  if (!archetype) issues.push(`默认应用形态不存在：${stack.defaultArchetype}`);
  for (const id of stack.archetypes || []) {
    if (!ARCHETYPE_MAP[id]) issues.push(`声明了不存在的应用形态：${id}`);
  }
  checkNativeAdapterCompatibility(stack, issues);
  checkRequiredCommands(stack, issues);

  const engines = archetype?.verificationEngines || [];
  return {
    stackId: stack.id,
    name: stack.name,
    ecosystem: stack.ecosystem,
    defaultArchetype: stack.defaultArchetype,
    runtimeAdapter: stack.runtimeAdapter,
    supportsNative: Boolean(stack.supportsNative),
    requiresDocker: Boolean(stack.requiresDocker),
    supportsRealPlaywright: engines.includes('browser') && stack.runtimeAdapter !== 'browser-extension',
    supportsStageCoordination: true,
    supportedVerificationLevel: resolveSupportedLevel(stack, archetype),
    issues,
  };
}

/**
 * Audit all 19 registered stacks for runtime/command/archetype contradictions.
 */
export function auditStackCatalog() {
  const matrix = STACK_CATALOG.map(auditSingleStack);
  const contradictions = matrix.filter(entry => entry.issues.length > 0);
  return {
    ok: contradictions.length === 0,
    totalStacks: matrix.length,
    nativeStacks: matrix.filter(e => e.supportsNative).length,
    dockerStacks: matrix.filter(e => e.requiresDocker).length,
    contradictions,
    matrix,
  };
}

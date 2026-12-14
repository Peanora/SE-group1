/**
 * Unified Stack & App Archetype Registry.
 * Single source of truth for resolving project profiles, validating stack/archetype pairs,
 * computing effective runtime mode (dual-mode: native vs docker), and generating prompt contracts.
 */

import { APP_ARCHETYPES, ARCHETYPE_MAP, DEFAULT_ARCHETYPE_ID, VERIFICATION_ENGINES } from './archetypes.mjs';
import { DEFAULT_STACK_ID, DOCKER_BASE_IMAGES, STACK_CATALOG, STACK_MAP } from './catalog.mjs';
import { PLATFORM_INCREMENT_CONTRACT, PLATFORM_RUNTIME_CONTRACT_SUMMARY } from '../agentic/prompts/contract.mjs';

export {
  APP_ARCHETYPES,
  ARCHETYPE_MAP,
  DEFAULT_ARCHETYPE_ID,
  DEFAULT_STACK_ID,
  DOCKER_BASE_IMAGES,
  STACK_CATALOG,
  STACK_MAP,
  VERIFICATION_ENGINES,
};

export const RUNTIME_MODES = Object.freeze(['auto', 'native', 'docker']);

export function getArchetype(id) {
  return ARCHETYPE_MAP[String(id || '')] ?? null;
}

export function getStack(id) {
  return STACK_MAP[String(id || '')] ?? null;
}

export function listArchetypes() {
  return APP_ARCHETYPES;
}

export function listStacks(filter = {}) {
  const archetypeId = filter?.archetypeId ? String(filter.archetypeId).trim() : '';
  const nativeOnly = Boolean(filter?.nativeOnly);
  return STACK_CATALOG.filter(stack => {
    if (archetypeId && !stack.archetypes.includes(archetypeId)) return false;
    if (nativeOnly && !stack.supportsNative) return false;
    return true;
  });
}

function trimmedOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolveArchetypeAndStack(requestedArchetype, requestedStack) {
  const stack = requestedStack ? getStack(requestedStack) : null;
  if (requestedStack && !stack) throw new Error(`不支持的技术栈标识：${requestedStack}`);

  const archetype = requestedArchetype ? getArchetype(requestedArchetype) : null;
  if (requestedArchetype && !archetype) throw new Error(`不支持的应用类型：${requestedArchetype}`);

  const resolvedArchetype = archetype ?? ARCHETYPE_MAP[stack?.defaultArchetype ?? DEFAULT_ARCHETYPE_ID];
  const resolvedStack = stack ?? STACK_MAP[resolvedArchetype.defaultStackId] ?? STACK_MAP[DEFAULT_STACK_ID];
  if (!resolvedStack.archetypes.includes(resolvedArchetype.id)) {
    throw new Error(`技术栈「${resolvedStack.name}」不兼容应用类型「${resolvedArchetype.name}」。`);
  }
  return { archetype: resolvedArchetype, stack: resolvedStack };
}

/**
 * Normalize and validate an incoming project appProfile payload.
 * Missing fields fall back to the legacy zero-dependency Node Web profile for 100% backward compatibility.
 */
export function normalizeAppProfile(input = null) {
  const raw = input && typeof input === 'object' ? input : {};
  const requestedRuntime = trimmedOrNull(raw.runtimeMode);
  const runtimeMode = requestedRuntime && RUNTIME_MODES.includes(requestedRuntime) ? requestedRuntime : 'auto';
  const { archetype, stack } = resolveArchetypeAndStack(trimmedOrNull(raw.archetypeId), trimmedOrNull(raw.stackId));
  return {
    archetypeId: archetype.id,
    stackId: stack.id,
    runtimeMode,
    effectiveRuntimeMode: resolveEffectiveRuntimeMode(stack, runtimeMode),
  };
}

export function resolveEffectiveRuntimeMode(stack, requestedMode = 'auto') {
  if (requestedMode === 'docker') return 'docker';
  if (requestedMode === 'native') {
    if (!stack.supportsNative) {
      throw new Error(`技术栈「${stack.name}」依赖 Docker 容器沙盒，不支持纯本机免 Docker 模式。`);
    }
    return 'native';
  }
  return stack.supportsNative ? 'native' : 'docker';
}

/**
 * Resolve full runtime/policy profile for a project or run.
 */
export function resolveProjectProfile(appProfile = null) {
  const normalized = normalizeAppProfile(appProfile);
  const archetype = ARCHETYPE_MAP[normalized.archetypeId];
  const stack = STACK_MAP[normalized.stackId];
  const isLegacyNodeWeb = stack.id === DEFAULT_STACK_ID && archetype.id === DEFAULT_ARCHETYPE_ID && normalized.effectiveRuntimeMode === 'native';

  return {
    ...normalized,
    archetype,
    stack,
    isLegacyNodeWeb,
    verificationEngines: archetype.verificationEngines,
    pipelineNodes: archetype.pipelineNodes,
    releaseGates: archetype.releaseGates,
    filePolicy: stack.filePolicy,
    auditRules: stack.auditRules,
    commands: stack.commands,
    runtimeAdapter: stack.runtimeAdapter,
    dockerBaseImage: DOCKER_BASE_IMAGES[stack.dockerBaseId] ?? null,
    promptContract: formatStackContractPrompt({ archetype, stack, isLegacyNodeWeb }),
    incrementContract: formatIncrementContractPrompt({ archetype, stack, isLegacyNodeWeb }),
  };
}

export function formatStackContractPrompt({ archetype, stack, isLegacyNodeWeb }) {
  if (isLegacyNodeWeb || !stack?.promptContract) {
    return PLATFORM_RUNTIME_CONTRACT_SUMMARY;
  }
  const engines = (archetype?.verificationEngines || []).map(id => VERIFICATION_ENGINES[id]?.label || id).join('、');
  return [
    `Application Archetype: ${archetype.name} (${archetype.id}) — Verification Engines: ${engines}`,
    stack.promptContract,
    `- File Limits: up to ${stack.filePolicy.maxFiles} files, allowed extensions: ${stack.filePolicy.allowedExtensions.slice(0, 12).join(', ')}.`,
  ].join('\n');
}

export function formatIncrementContractPrompt({ archetype, stack, isLegacyNodeWeb }) {
  if (isLegacyNodeWeb || !stack?.promptContract) {
    return PLATFORM_INCREMENT_CONTRACT;
  }
  return [
    formatStackContractPrompt({ archetype, stack, isLegacyNodeWeb }),
    `- Unit test command: ${stack.commands.unitTest || 'N/A'}; syntax check: ${stack.commands.syntaxCheck || 'N/A'}.`,
  ].join('\n');
}

export function getCatalogSnapshot() {
  return {
    defaultArchetypeId: DEFAULT_ARCHETYPE_ID,
    defaultStackId: DEFAULT_STACK_ID,
    verificationEngines: Object.values(VERIFICATION_ENGINES),
    archetypes: APP_ARCHETYPES,
    stacks: STACK_CATALOG.map(s => ({
      id: s.id,
      name: s.name,
      shortName: s.shortName,
      language: s.language,
      ecosystem: s.ecosystem,
      archetypes: s.archetypes,
      defaultArchetype: s.defaultArchetype,
      supportsNative: s.supportsNative,
      requiresDocker: s.requiresDocker,
      dockerBaseId: s.dockerBaseId,
      runtimeAdapter: s.runtimeAdapter,
      summary: s.summary,
    })),
    dockerBaseImages: Object.values(DOCKER_BASE_IMAGES).map(img => ({
      id: img.id,
      tag: img.tag,
      upstream: img.upstream,
      label: img.label,
    })),
  };
}

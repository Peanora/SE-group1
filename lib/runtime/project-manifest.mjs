import { normalizeExternalAssetsConfig as normalizeExternalAssets } from './external-asset-pool.mjs';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { computeManifestCommandsFingerprint } from './command-trust.mjs';
import { computeDependencyPolicyFingerprint, normalizeSharedPaths } from './worktree-deps.mjs';

export { computeManifestCommandsFingerprint };
export const PROJECT_MANIFEST_VERSION = 1;
export const PROJECT_MANIFEST_REL_PATH = '.taskflow/project.json';

function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeVisualPolishConfig(raw) {
  const src = raw || {};
  const clamp = (value, min, max, fallback) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  return {
    enabled: src.enabled === true,
    ...(src.requireMilestoneScreenshots === true && {requireMilestoneScreenshots:true}),
    minPasses: Math.floor(clamp(src.minPasses, 0, 4, 0)),
    maxPasses: Math.floor(clamp(src.maxPasses, 1, 5, 3)),
    targetStyle: cleanStr(src.targetStyle),
    ...(src.allowDarkTheme === true && {allowDarkTheme:true}),
    ...(src.forbidShadowCrush === false && {forbidShadowCrush:false}),
    ...(Number.isFinite(src.maxCrushedBlackRatio) && {maxCrushedBlackRatio:clamp(src.maxCrushedBlackRatio,0,1,0.62)}),
    ...(Number.isFinite(src.minMeanLuma) && {minMeanLuma:clamp(src.minMeanLuma,0,255,52)}),
    forbidLightPollution: src.forbidLightPollution !== false,
    maxClippedWhiteRatio: clamp(src.maxClippedWhiteRatio, 0.05, 0.9, 0.18),
    maxHyperSatRatio: clamp(src.maxHyperSatRatio, 0.05, 0.9, 0.22),
  };
}

function cleanStrList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(cleanStr).filter(Boolean))];
}

function normalizeCommands(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    install: cleanStr(src.install),
    build: cleanStr(src.build),
    typecheck: cleanStr(src.typecheck),
    test: cleanStr(src.test),
    e2e: cleanStr(src.e2e),
    e2eType: src.e2eType === 'browser' || src.e2eType === 'command' ? src.e2eType : null,
    start: cleanStr(src.start),
    cliEntry: cleanStr(src.cliEntry),
    healthcheckPath: cleanStr(src.healthcheckPath) || '/',
    portEnv: cleanStr(src.portEnv) || 'PORT',
    defaultPort: Number.isInteger(src.defaultPort) && src.defaultPort > 0 ? src.defaultPort : null,
  };
}

function normalizeMcpVerifiers(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const serverId = cleanStr(item.serverId);
    const tool = cleanStr(item.tool);
    if (!serverId || !tool) continue;
    const level = item.level === 'L3_DOMAIN_ACCEPTANCE' ? 'L3_DOMAIN_ACCEPTANCE' : 'L2_ENGINEERING';
    out.push({
      id: cleanStr(item.id) || `${serverId}:${tool}`,
      serverId,
      tool,
      arguments: item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments : {},
      expectOkField: cleanStr(item.expectOkField),
      expectZeroField: cleanStr(item.expectZeroField),
      level,
    });
  }
  return out;
}

function normalizeCapabilities(raw, commands, staticDir) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const canRunWeb = Boolean(commands.start || staticDir);
  return {
    gitWorktree: src.gitWorktree !== false,
    nativeStart: Boolean(src.nativeStart ?? canRunWeb),
    dockerRequired: Boolean(src.dockerRequired),
    supportsBrowserE2e: Boolean(src.supportsBrowserE2e),
    supportsStageCoordination: src.supportsStageCoordination !== false,
    verificationEngines: cleanStrList(src.verificationEngines),
  };
}

function normalizeDryRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    checkedAt: cleanStr(raw.checkedAt) || new Date().toISOString(),
    buildOk: raw.buildOk === null || raw.buildOk === undefined ? null : Boolean(raw.buildOk),
    buildError: cleanStr(raw.buildError),
    testOk: raw.testOk === null || raw.testOk === undefined ? null : Boolean(raw.testOk),
    testError: cleanStr(raw.testError),
    startVerified: raw.startVerified === null || raw.startVerified === undefined ? null : Boolean(raw.startVerified),
  };
}

function normalizeWorktreePolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let sharedPaths = [];
  try {
    sharedPaths = normalizeSharedPaths(src.sharedPaths);
  } catch {
    sharedPaths = [];
  }
  return {
    sharedPaths,
    allowDeleteRename: src.allowDeleteRename === true,
    useStreamingProjection: src.useStreamingProjection !== false,
  };
}

function normalizeComposeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const file = cleanStr(raw.file) || 'docker-compose.yml';
  const primaryService = cleanStr(raw.primaryService);
  if (!primaryService) return null;
  const primaryPort = Number.isInteger(raw.primaryPort) && raw.primaryPort > 0 && raw.primaryPort <= 65535
    ? raw.primaryPort
    : 3000;
  const healthchecks = Array.isArray(raw.healthchecks)
    ? raw.healthchecks
      .filter(item => item && typeof item === 'object' && cleanStr(item.service))
      .map(item => ({
        service: cleanStr(item.service),
        port: Number.isInteger(item.port) && item.port > 0 ? item.port : null,
        path: cleanStr(item.path) || '/',
      }))
    : [];
  return {
    file,
    primaryService,
    primaryPort,
    healthchecks,
    startupTimeoutMs: Number.isInteger(raw.startupTimeoutMs) && raw.startupTimeoutMs >= 5000
      ? Math.min(raw.startupTimeoutMs, 300_000)
      : 60_000,
  };
}

function clampNum(raw, fallback, { min = 0, max = Infinity, integer = false } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  const bounded = Math.min(n, max);
  return integer ? Math.floor(bounded) : bounded;
}

function normalizePerfConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    scenarios: Array.isArray(raw.scenarios) ? raw.scenarios.filter(Boolean) : [],
    requests: clampNum(raw.requests, 40, { min: 1, max: 5000, integer: true }),
    concurrency: clampNum(raw.concurrency, 4, { min: 1, max: 64, integer: true }),
    warmup: clampNum(raw.warmup, 4, { min: 0, max: 200, integer: true }),
    maxP95Ms: clampNum(raw.maxP95Ms, null, { min: 0.001 }),
    maxErrorRate: clampNum(raw.maxErrorRate, 0.01, { min: 0, max: 1 }),
    maxRegressionPct: clampNum(raw.maxRegressionPct, 25, { min: 0.001 }),
  };
}

function safeRelative(value) {
  const name = cleanStr(value)?.replaceAll('\\', '/');
  if (!name || name.startsWith('/') || name.includes(':') || name.includes('\0')) return null;
  return name.split('/').some(part => !part || part === '.' || part === '..') ? null : name;
}

function runtimeOptions(src) {
  const { runtimeProof: proof, buildCache: cache } = src;
  const isGameArchetype = /^(?:unreal|unity)-game$/iu.test(cleanStr(src.archetype) || '');
  return {
    ...(src.deliveryStrategy==='unity_repository_build' && {deliveryStrategy:src.deliveryStrategy}),
    ...(proof && { runtimeProof: {
      required: proof.required === true, runtime: cleanStr(proof.runtime), target: cleanStr(proof.target),
      ...(proof.requireUprightCharacter===true && {requireUprightCharacter:true}),
      ...(proof.deliveryStrategy==='unity_repository_build' && {deliveryStrategy:proof.deliveryStrategy}),
      ...(proof.requireCompositedFrame === true && {requireCompositedFrame:true}),
      requirePlayerExperience: proof.requirePlayerExperience === true || (proof.requirePlayerExperience !== false && isGameArchetype),
      report: safeRelative(proof.report) || 'visual-qa/runtime-proof.json',
      requiredFlowIds: [...new Set(cleanStrList(proof.requiredFlowIds))],
    } }),
    ...(cache && { buildCache: {
      persistentStage: cache.persistentStage === true,
      preserveDirs: cleanStrList(cache.preserveDirs).map(safeRelative).filter(Boolean),
    } }),
  };
}

/**
 * Normalize a declarative `.taskflow/project.json` project manifest.
 * @param {any} [raw]
 */
export function normalizeProjectManifest(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const commands = normalizeCommands(src.commands);
  const staticDir = cleanStr(src.staticDir);
  const worktree = normalizeWorktreePolicy(src.worktree);
  const compose = normalizeComposeConfig(src.compose);
  const perf = normalizePerfConfig(src.perf);
  return {
    ...runtimeOptions(src),
    version: PROJECT_MANIFEST_VERSION,
    name: cleanStr(src.name) || 'unknown-project',
    archetype: cleanStr(src.archetype) || 'generic-repo',
    externalAssets: normalizeExternalAssets(src.externalAssets),
    visualPolish: normalizeVisualPolishConfig(src.visualPolish),
    stackPreset: cleanStr(src.stackPreset),
    languages: cleanStrList(src.languages),
    frameworks: cleanStrList(src.frameworks),
    packageManager: cleanStr(src.packageManager),
    staticDir,
    localOrigins: cleanStrList(src.localOrigins),
    commands,
    commandsFingerprint: computeManifestCommandsFingerprint(commands),
    worktree,
    worktreeFingerprint: computeDependencyPolicyFingerprint(worktree.sharedPaths),
    compose,
    composeFingerprint: compose ? createHash('sha256').update(JSON.stringify(compose)).digest('hex') : null,
    perf,
    mcpTools: cleanStrList(src.mcpTools),
    mcpVerifiers: normalizeMcpVerifiers(src.mcpVerifiers),
    contractFiles: cleanStrList(src.contractFiles),
    contractChecks: cleanStrList(src.contractChecks),
    e2eScenarios: Array.isArray(src.e2eScenarios) ? src.e2eScenarios.filter(Boolean) : [],
    artifacts: cleanStrList(src.artifacts),
    capabilities: normalizeCapabilities(src.capabilities, commands, staticDir),
    unverifiedScopes: cleanStrList(src.unverifiedScopes),
    dryRun: normalizeDryRun(src.dryRun),
    source: cleanStr(src.source) || 'onboarded',
  };
}

export async function readProjectManifest(repoRoot) {
  const filePath = path.join(path.resolve(repoRoot), PROJECT_MANIFEST_REL_PATH);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8'));
    return normalizeProjectManifest({ ...raw, source: 'project_file' });
  } catch {
    return null;
  }
}

export async function writeProjectManifest(repoRoot, manifest) {
  const normalized = normalizeProjectManifest(manifest);
  const filePath = path.join(path.resolve(repoRoot), PROJECT_MANIFEST_REL_PATH);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return { path: filePath, manifest: normalized };
}

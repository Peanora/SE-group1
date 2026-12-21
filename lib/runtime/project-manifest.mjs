import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { computeManifestCommandsFingerprint } from './command-trust.mjs';

export { computeManifestCommandsFingerprint };
export const PROJECT_MANIFEST_VERSION = 1;
export const PROJECT_MANIFEST_REL_PATH = '.taskflow/project.json';

function cleanStr(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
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

/**
 * Normalize a declarative `.taskflow/project.json` project manifest.
 * @param {any} [raw]
 */
export function normalizeProjectManifest(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const commands = normalizeCommands(src.commands);
  const staticDir = cleanStr(src.staticDir);
  return {
    version: PROJECT_MANIFEST_VERSION,
    name: cleanStr(src.name) || 'unknown-project',
    archetype: cleanStr(src.archetype) || 'generic-repo',
    stackPreset: cleanStr(src.stackPreset),
    languages: cleanStrList(src.languages),
    frameworks: cleanStrList(src.frameworks),
    packageManager: cleanStr(src.packageManager),
    staticDir,
    localOrigins: cleanStrList(src.localOrigins),
    commands,
    commandsFingerprint: computeManifestCommandsFingerprint(commands),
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

/**
 * Unified 4-Engine Verification Dispatcher:
 * - http: HTTP / REST / Webhook / MCP acceptance
 * - browser: Playwright Edge E2E (web apps, SPAs, web games, MV3 browser extensions)
 * - cli: Isolated CLI & ETL pipeline black-box contract tests
 * - package: Clean-room SDK / library install & consumer import contract tests
 */

import { runCliVerificationEngine } from './cli-engine.mjs';
import { runPackageVerificationEngine } from './package-engine.mjs';
import {
  buildExtensionEdgeLaunchOptions,
  validateBrowserExtensionWorkspace,
} from './extension-engine.mjs';
import { resolveProjectProfile } from '../../../stacks/registry.mjs';
import { verifyGodotProjectHeadless } from '../../../runtime/blender-godot.mjs';

export {
  runCliVerificationEngine,
  runPackageVerificationEngine,
  validateBrowserExtensionWorkspace,
  buildExtensionEdgeLaunchOptions,
};

async function verifyGodotContract(workspace, timeoutMs, signal) {
  const res = await verifyGodotProjectHeadless({ projectPath: workspace, timeoutMs, signal });
  const ok = Boolean(res.ok);
  return {
    engine: 'godot4-headless',
    ok,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    skipped: 0,
    notRun: 0,
    cases: [{ name: 'Godot 4 headless compile & quit', passed: ok, skipped: false, durationMs: res.durationMs || 0 }],
    failures: ok ? [] : [{ name: 'godot4-headless', message: res.error || res.stderr || 'Godot headless verification failed' }],
  };
}

/**
 * Execute the non-HTTP/non-browser contract verification engines required by an app archetype.
 */
export async function runContractVerificationForProfile({
  workspace,
  profile,
  cliCases = [],
  consumerScript = null,
  consumerCommand = null,
  timeoutMs = 30_000,
  signal,
  runCmd,
}) {
  const resolved = profile?.stack ? profile : resolveProjectProfile(profile);
  const engines = resolved.verificationEngines || [];

  if (resolved.stack?.id === 'godot4-3d-game') {
    return verifyGodotContract(workspace, timeoutMs, signal);
  }

  if (engines.includes('cli')) {
    return runCliVerificationEngine({
      workspace,
      profile: resolved,
      cases: cliCases,
      timeoutMs,
      signal,
      runCmd,
    });
  }

  if (engines.includes('package')) {
    return runPackageVerificationEngine({
      workspace,
      profile: resolved,
      consumerScript,
      consumerCommand,
      timeoutMs,
      signal,
      runCmd,
    });
  }

  if (resolved.archetypeId === 'browser-extension') {
    const extCheck = await validateBrowserExtensionWorkspace(workspace);
    return {
      engine: 'browser-extension-manifest',
      ok: extCheck.ok,
      passed: extCheck.ok ? 1 : 0,
      failed: extCheck.ok ? 0 : extCheck.errors.length,
      skipped: 0,
      notRun: 0,
      manifest: extCheck.manifest,
      cases: [{ name: 'MV3 manifest & CSP check', passed: extCheck.ok, skipped: false, durationMs: 0 }],
      failures: extCheck.errors.map(message => ({ name: 'mv3-manifest', message })),
    };
  }

  return {
    engine: 'none',
    ok: true,
    passed: 0,
    failed: 0,
    skipped: 0,
    notRun: 0,
    cases: [],
    failures: [],
  };
}

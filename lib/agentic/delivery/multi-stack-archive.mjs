import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { startRuntimeForProfile } from '../../runtime/runtime-router.mjs';
import { createZip } from '../../core/zip.mjs';
import { resolveProjectProfile } from '../../stacks/registry.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import {
  runCliVerificationEngine,
  runContractVerificationForProfile,
  runPackageVerificationEngine,
  validateBrowserExtensionWorkspace,
} from '../acceptance/engines/index.mjs';
import { runHttpProcessVerification, closeVerificationRuntime, checkedSourceHash } from '../acceptance/http-process.mjs';
import { validateBusinessContract } from '../acceptance/http-business-contract.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;
export const MULTISTACK_ARCHIVE_FORMAT = 'taskflow-multistack-delivery-v2';
export const CONTRACT_ARCHIVE_PATH = 'delivery/acceptance/contract.json';

export function checkedContractForSeal(acceptance, profile) {
  const contractCode = acceptance.scripts?.contractScriptCode ?? jsonPretty({ engine: 'none' });
  if (profile.runtimeAdapter === 'http-process') {
    if (hash(contractCode) !== acceptance.scripts?.contractHash) throw new Error('Cannot seal HTTP delivery ZIP: contract hash mismatch.');
    const contract = JSON.parse(contractCode);
    const problem = validateBusinessContract(contract);
    if (problem) throw new Error('Cannot seal HTTP delivery ZIP: ' + problem);
    requireVerifiedContract(acceptance.execution, contract);
  }
  return contractCode;
}

function requireVerifiedContract(execution, contract) {
  const http = execution?.http;
  const verified = (http?.cases ?? []).filter(c => c.evidencePurpose === 'business' && c.passed && !c.skipped);
  const valid = execution?.allPassed && execution.terminationConfirmed && execution.sourceUnchanged && http?.ok
    && verified.length === contract.businessCases.length
    && contract.businessCases.every(item => verified.some(c => c.id === item.id));
  if (!valid) throw new Error('Cannot seal HTTP delivery ZIP: incomplete contract evidence.');
}

export function sealMultiStackDeliveryArchive({
  options,
  profile,
  documents,
  acceptanceSummary,
  policyHash,
}) {
  const { projectId, runId, requirements, spec, taskPlan, files, candidateCommit, acceptance } = options;
  const policy = profile.filePolicy;
  const sources = validateProjectFiles(files, policy);
  const sourceHash = computeSourceHash(sources, policy);
  if (sourceHash !== acceptance?.sourceHash || candidateCommit !== acceptance?.candidateCommit) {
    throw new Error('Cannot seal delivery ZIP: candidate sourceHash or commit does not match accepted result.');
  }
  if (acceptance.status !== 'passed' || acceptance.routing !== 'accepted' || acceptance.review?.openBlockingIssues !== 0) {
    throw new Error('Cannot seal delivery ZIP: candidate has not passed independent acceptance and review.');
  }

  const contractCode = checkedContractForSeal(acceptance, profile);
  const payload = [
    ...sources,
    ...documents,
    { path: 'delivery/requirements.md', content: requirements },
    { path: 'delivery/spec.json', content: jsonPretty(spec) },
    ...(taskPlan?.tasks ? [{ path: 'delivery/tasks.json', content: jsonPretty({ architecture: taskPlan.architecture, tasks: taskPlan.tasks, schedule: taskPlan.schedule ?? null }) }] : []),
    { path: CONTRACT_ARCHIVE_PATH, content: contractCode },
    { path: 'delivery/evidence-index.md', content: acceptance.evidenceIndex || '' },
    { path: 'delivery/acceptance.json', content: acceptanceSummary },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = {
    format: MULTISTACK_ARCHIVE_FORMAT,
    projectId,
    runId,
    appProfile: {
      archetypeId: profile.archetypeId,
      stackId: profile.stackId,
      runtimeMode: profile.runtimeMode,
      effectiveRuntimeMode: profile.effectiveRuntimeMode,
    },
    verificationEngines: [...profile.verificationEngines],
    candidateCommit,
    sourceHash,
    shellHash: null,
    requirementHash: hash(requirements),
    contractHash: hash(contractCode),
    policyHash,
    createdAt: new Date().toISOString(),
    files: payload.map(file => ({
      path: file.path,
      sha256: hash(file.content),
      bytes: Buffer.byteLength(file.content, 'utf8'),
    })),
  };

  const zipBytes = createZip(
    [...payload, { path: 'delivery/manifest.json', content: jsonPretty(manifest) }].map(file => ({
      name: file.path,
      content: file.content,
    })),
  );
  return { zipBytes, sha256: hash(zipBytes), bytes: zipBytes.length, manifest };
}

async function replayStaticWeb(workspace, profile, signal) {
  const rt = await startRuntimeForProfile({ profile, workspace, signal });
  let res;
  let receipt;
  try {
    res = await rt.request({ method: 'GET', path: '/' });
  } finally {
    receipt = await closeVerificationRuntime(rt);
  }
  const ok = res.status === 200 && String(res.body || '').trim().length > 0;
  return {
    coldStart: { command: 'static-web', skipped: false, passed: ok, httpStatus: res.status, ...receipt },
    browserSuite: { runner: 'static-web', ok, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: false, notRun: 0, cases: [{ name: 'static-home', passed: ok, skipped: false, durationMs: 0 }], failures: [] },
  };
}

async function replayHttpProcess(workspace, profile, contract, startRuntime, signal) {
  const http = await runHttpProcessVerification({ workspace, stackProfile: profile, contract, startRuntime, signal });
  return {
    coldStart: {
      command: profile.commands?.start || 'start', skipped: false, passed: http.readinessOk,
      httpStatus: http.cases[0]?.requestLog?.[0]?.status ?? null,
      terminationConfirmed: http.terminationConfirmed,
      sourceUnchanged: http.sourceUnchanged,
    },
    http,
  };
}

async function replayExtension(workspace) {
  const ext = await validateBrowserExtensionWorkspace(workspace);
  const suite = {
    runner: 'browser-extension-mv3', ok: ext.ok, passed: ext.ok ? 1 : 0, failed: ext.ok ? 0 : ext.errors.length, skipped: false, notRun: 0,
    cases: [{ name: 'MV3 manifest & CSP check', passed: ext.ok, skipped: false, durationMs: 0 }],
    failures: ext.errors.map(message => ({ name: 'mv3-manifest', message })),
  };
  return {
    coldStart: { command: 'mv3-validate', skipped: false, passed: ext.ok, httpStatus: null, terminationConfirmed: true },
    browserSuite: suite,
  };
}

function isStaticWebReplay(engine, profile) {
  return engine === 'static-web' || engine === 'playwright-universal' || profile.runtimeAdapter === 'static-web';
}

async function replayFrozenEngine({ workspace, profile, contract, startRuntime, signal }) {
  if (profile.runtimeAdapter === 'http-process') return replayHttpProcess(workspace, profile, contract, startRuntime, signal);
  const engine = contract?.engine || 'none';
  if (engine === 'godot4-headless' || profile.stackId === 'godot4-3d-game') {
    const suite = await runContractVerificationForProfile({ workspace, profile, timeoutMs: 120_000, signal });
    return {
      coldStart: { command: 'godot --headless', skipped: false, passed: suite.ok, httpStatus: null, terminationConfirmed: true },
      browserSuite: suite,
      contractSuite: suite,
    };
  }
  if (engine === 'cli') {
    const suite = await runCliVerificationEngine({ workspace, profile, cases: contract.cases || [], signal });
    return { coldStart: { command: profile.commands?.cliEntry || 'cli', skipped: false, passed: suite.ok, httpStatus: null, terminationConfirmed: true }, contractSuite: suite };
  }
  if (engine === 'package') {
    const suite = await runPackageVerificationEngine({ workspace, profile, consumerScript: contract.consumerScript ?? null, consumerCommand: contract.consumerCommand ?? null, signal });
    return { coldStart: { command: profile.commands?.packageCmd || 'package', skipped: false, passed: suite.ok, httpStatus: null, terminationConfirmed: true }, contractSuite: suite };
  }
  if (engine === 'browser-extension') return replayExtension(workspace);
  if (isStaticWebReplay(engine, profile)) return replayStaticWeb(workspace, profile, signal);
  return replayHttpProcess(workspace, profile, contract, startRuntime, signal);
}

function readVerifiedContract(entries, manifest) {
  const rawContract = entries.get(CONTRACT_ARCHIVE_PATH)?.content;
  if (!rawContract) return { engine: 'none' };
  if (manifest.contractHash && hash(rawContract) !== manifest.contractHash) {
    throw new Error('Archive contract verification spec hash mismatch.');
  }
  return JSON.parse(rawContract);
}

const SKIPPED_EMPTY = Object.freeze({ ok: true, skipped: true, passed: 0, failed: 0, notRun: 0, cases: [], failures: [] });

export async function verifyMultiStackDeliveryArchive({
  entries,
  archiveHash,
  manifest,
  outputDir,
  isPlatformDeliveryFile,
  startRuntime = null,
  policyHash,
  signal,
  startedAt,
}) {
  const profile = resolveProjectProfile(manifest.appProfile);
  const policy = profile.filePolicy;
  const candidateFiles = validateProjectFiles(
    [...entries].filter(([name]) => !isPlatformDeliveryFile(name)).map(([name, file]) => ({ path: name, content: file.content })),
    policy,
  );
  if (computeSourceHash(candidateFiles, policy) !== manifest.sourceHash) {
    throw new Error('Archive candidate sources do not match manifest sourceHash.');
  }
  const contract = readVerifiedContract(entries, manifest);

  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const unpackDir = await mkdtemp(path.join(await realpath(outputDir), 'agentic-ms-verify-'));
  const workspace = path.join(unpackDir, 'project');

  try {
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await applyProjectFiles({ workspace, files: candidateFiles, policy });
    const replay = await replayFrozenEngine({ workspace, profile, contract, startRuntime, signal });
    const sourceUnchanged = replay.coldStart?.sourceUnchanged !== false && await checkedSourceHash(workspace, policy, manifest.sourceHash);
    const suites = [replay.http, replay.browserSuite, replay.contractSuite].filter(Boolean);
    const passed = Boolean(replay.coldStart?.passed && replay.coldStart.terminationConfirmed && sourceUnchanged && suites.length > 0 && suites.every(s => s.ok === true));

    return {
      status: passed ? 'checks_passed' : 'checks_failed',
      archiveHash,
      candidateCommit: manifest.candidateCommit,
      sourceHash: manifest.sourceHash,
      appProfile: manifest.appProfile,
      fileCount: entries.size,
      archivePolicyHash: manifest.policyHash,
      verificationPolicyHash: policyHash,
      coldStart: replay.coldStart,
      http: replay.http ?? { ...SKIPPED_EMPTY },
      browserSuite: replay.browserSuite ?? { ...SKIPPED_EMPTY },
      ...(replay.contractSuite ? { contractSuite: replay.contractSuite } : {}),
      sourceUnchanged,
      terminationConfirmed: Boolean(replay.coldStart?.terminationConfirmed),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await rm(unpackDir, { recursive: true, force: true }).catch(() => {});
  }
}

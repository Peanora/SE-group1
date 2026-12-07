import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { applyProjectFiles, readProjectFiles } from './project-files.mjs';
import { readWebArchiveEntries } from './web-archive.mjs';
import { getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from './web-delivery.mjs';
import { startWebRuntime } from './web-runtime.mjs';
import { createZip } from './zip.mjs';
import { createAgenticLlm, extractJsonObject, summarizeReceipts } from './agentic-llm.mjs';
import { cleanupWorkspace, computeSourceHash, runAgenticCoder } from './agentic-coder.mjs';
import {
  ACCEPTANCE_POLICY_HASH,
  runAcceptanceSuiteOnWorkspace,
  runAgenticAcceptance,
} from './agentic-acceptance.mjs';

const SHA256 = /^[a-f0-9]{64}$/u;
const SHA1 = /^[a-f0-9]{40}$/u;
const MANIFEST_PATH = 'delivery/manifest.json';
const HTTP_TEST_ARCHIVE_PATH = 'delivery/acceptance/http.test.mjs';
const BROWSER_TEST_ARCHIVE_PATH = 'delivery/acceptance/browser.test.mjs';
const EVIDENCE_ARCHIVE_PATH = 'delivery/evidence-index.md';
const hash = value => createHash('sha256').update(value).digest('hex');
const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

export const AGENTIC_BUDGET = Object.freeze({
  maxSpecCalls: 2,
  maxCodeAttempts: 3,
  maxCoderTurnsPerAttempt: 18,
  maxTestRoundsPerCandidate: 2,
  maxTotalCalls: 45,
  timeoutMs: 600_000,
});

async function generateFastSpec({ llm, requirements, signal }) {
  const res = await llm.chat({
    signal,
    role: 'spec',
    purpose: 'fast_spec',
    jsonMode: true,
    maxOutputTokens: 2048,
    messages: [
      {
        role: 'system',
        content: [
          'You are a concise Software Requirements Analyst.',
          'Convert the raw user requirements into a compact, unambiguous implementation specification JSON object.',
          'Preserve EVERY functional rule, validation, state transition, conflict rule, persistence need, and responsive UI requirement from the raw text. Never drop requirements.',
          'Return ONLY a JSON object with keys:',
          '{ "title": string, "summary": string, "persistenceRequired": boolean, "features": string[], "dataModel": string[], "apiRoutes": string[], "uiFlows": string[], "edgeCases": string[] }',
        ].join('\n'),
      },
      { role: 'user', content: requirements.trim() },
    ],
  });
  const parsed = extractJsonObject(res.content);
  const spec = {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : 'Web Application',
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
    persistenceRequired: Boolean(parsed.persistenceRequired),
    features: Array.isArray(parsed.features) ? parsed.features.map(String) : [],
    dataModel: Array.isArray(parsed.dataModel) ? parsed.dataModel.map(String) : [],
    apiRoutes: Array.isArray(parsed.apiRoutes) ? parsed.apiRoutes.map(String) : [],
    uiFlows: Array.isArray(parsed.uiFlows) ? parsed.uiFlows.map(String) : [],
    edgeCases: Array.isArray(parsed.edgeCases) ? parsed.edgeCases.map(String) : [],
  };
  return { spec, specHash: hash(JSON.stringify(spec)), receipt: res.receipt };
}

function probeClosed(port) {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(false));
    socket.once('error', err => done(err.code === 'ECONNREFUSED'));
    socket.setTimeout(2000, () => done(false));
  });
}

async function waitForExit(done, ms) {
  const ac = new AbortController();
  try { await Promise.race([done, delay(ms, undefined, { signal: ac.signal })]); }
  finally { ac.abort(); }
}

async function coldStartArchive(workspace, executable, signal) {
  signal?.throwIfAborted();
  if (!executable) {
    return {
      command: 'npm start',
      skipped: true,
      passed: true,
      started: false,
      httpStatus: null,
      stopAcknowledged: false,
      portClosed: false,
      forced: false,
      terminationConfirmed: true,
      exitCode: 0,
    };
  }
  const env = minimalEnv();
  const cmd = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const child = spawn(cmd, ['/d', '/s', '/c', 'npm start'], {
    cwd: workspace,
    env: { ...env, EXECUTION_SANDBOX_EXE: executable },
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exit = null;
  let stdout = '';
  let port = null;
  const done = new Promise(resolve => {
    const finish = (exitCode, spawnError) => { exit = { exitCode, spawnError }; resolve(exit); };
    child.once('error', err => finish(null, err.code));
    child.once('close', exitCode => { if (!exit) finish(exitCode, null); });
  });
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-16384); });
  child.stderr.resume();
  child.stdin.on('error', () => {});

  const result = {
    command: 'npm start',
    skipped: false,
    pid: child.pid ?? null,
    started: false,
    httpStatus: null,
    stopAcknowledged: false,
    portClosed: false,
    forced: false,
    terminationConfirmed: false,
    exitCode: null,
    passed: false,
    error: null,
  };

  try {
    const deadline = Date.now() + 25_000;
    while (!exit && Date.now() < deadline) {
      const match = /^Preview URL: (http:\/\/localhost:(\d{1,5}))\r?$/mu.exec(stdout);
      if (match && Number(match[2]) > 0 && Number(match[2]) <= 65535) {
        port = Number(match[2]);
        const response = await fetch(new URL('/', match[1]), { redirect: 'manual', signal });
        result.httpStatus = response.status;
        await response.body?.cancel();
        result.started = result.httpStatus >= 200 && result.httpStatus < 400;
        if (!result.started) result.error = `Protected launcher homepage returned HTTP ${result.httpStatus}.`;
        break;
      }
      await delay(50, undefined, { signal });
    }
    if (!result.started && !result.error) {
      result.error = 'Protected launcher did not print Preview URL within 25s.';
    }
  } catch {
    result.error = signal?.aborted ? 'Cold start cancelled or timed out.' : 'Failed to probe cold-started server.';
  } finally {
    if (!exit) child.stdin.end('STOP\n');
    await waitForExit(done, 7000);
    if (!exit && child.pid) {
      result.forced = true;
      await runProcess(path.join(path.dirname(cmd), 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
        env,
        timeoutMs: 3000,
        maxOutputBytes: 4096,
      }).catch(() => {});
      await waitForExit(done, 3000);
    }
    if (!exit) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }
    result.exitCode = exit?.exitCode ?? null;
    result.stopAcknowledged = /^STOP_CONFIRMED\r?$/mu.test(stdout);
    result.portClosed = port !== null && await probeClosed(port);
    result.terminationConfirmed = Boolean(exit && ((result.stopAcknowledged && result.portClosed) || !child.pid));
    result.passed = Boolean(result.started && !result.forced && result.terminationConfirmed && result.exitCode === 0);
    if (!result.passed && !result.error) {
      result.error = exit?.spawnError || 'Protected launcher did not complete clean startup and STOP confirmation.';
    }
  }
  return result;
}

export async function sealAgenticDeliveryArchive({
  projectId,
  runId,
  requirements,
  spec,
  files,
  candidateCommit,
  acceptance,
} = {}) {
  const sources = validateWebDeliverySources(files);
  const sourceHash = computeSourceHash(sources);
  if (sourceHash !== acceptance?.sourceHash || candidateCommit !== acceptance?.candidateCommit) {
    throw new Error('Cannot seal delivery ZIP: candidate sourceHash or commit does not match accepted result.');
  }
  if (acceptance.status !== 'passed' || acceptance.routing !== 'accepted' || acceptance.review?.openBlockingIssues !== 0) {
    throw new Error('Cannot seal delivery ZIP: candidate has not passed independent acceptance and review.');
  }
  const shell = await getWebShellFiles();
  const shellHash = hash(JSON.stringify(shell));
  const requirementHash = hash(requirements);
  const specText = jsonPretty(spec);
  const acceptanceSummary = jsonPretty({
    status: 'passed',
    candidateCommit,
    sourceHash,
    policyHash: ACCEPTANCE_POLICY_HASH,
    http: {
      passed: acceptance.execution.http.passed,
      failed: acceptance.execution.http.failed,
      cases: acceptance.execution.http.cases,
    },
    browser: {
      passed: acceptance.execution.browserSuite.passed,
      failed: acceptance.execution.browserSuite.failed,
      cases: acceptance.execution.browserSuite.cases,
      version: acceptance.execution.browser?.version ?? null,
    },
    review: {
      verdict: acceptance.review.verdict,
      openBlockingIssues: acceptance.review.openBlockingIssues,
      advisoryCount: acceptance.review.advisories.length,
      summary: acceptance.review.summary,
    },
    terminationConfirmed: acceptance.execution.terminationConfirmed,
    sourceUnchanged: acceptance.execution.sourceUnchanged,
  });

  const payload = [
    ...sources,
    ...shell,
    { path: 'delivery/requirements.md', content: requirements },
    { path: 'delivery/spec.json', content: specText },
    { path: HTTP_TEST_ARCHIVE_PATH, content: acceptance.scripts.httpTestCode },
    { path: BROWSER_TEST_ARCHIVE_PATH, content: acceptance.scripts.browserTestCode },
    { path: EVIDENCE_ARCHIVE_PATH, content: acceptance.evidenceIndex },
    { path: 'delivery/acceptance.json', content: acceptanceSummary },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = {
    format: 'taskflow-agentic-delivery-v1',
    projectId,
    runId,
    candidateCommit,
    sourceHash,
    shellHash,
    requirementHash,
    httpTestHash: acceptance.scripts.httpHash,
    browserTestHash: acceptance.scripts.browserHash,
    policyHash: ACCEPTANCE_POLICY_HASH,
    createdAt: new Date().toISOString(),
    files: payload.map(file => ({
      path: file.path,
      sha256: hash(file.content),
      bytes: Buffer.byteLength(file.content, 'utf8'),
    })),
  };

  const zipBytes = createZip(
    [...payload, { path: MANIFEST_PATH, content: jsonPretty(manifest) }].map(file => ({
      name: file.path,
      content: file.content,
    })),
  );
  return {
    zipBytes,
    sha256: hash(zipBytes),
    bytes: zipBytes.length,
    manifest,
  };
}

/**
 * Clean-directory independent re-verification of a sealed agentic delivery ZIP.
 * Unpacks to a brand-new temp folder, checks all hashes + shell integrity,
 * cold-starts `npm start` (when MXC executable is set), and re-runs the frozen
 * independent HTTP + Desktop/Mobile Edge acceptance test scripts.
 */
export async function verifyAgenticDeliveryArchive({
  zipBytes,
  expectedSha256 = null,
  outputDir,
  executable = process.env.EXECUTION_SANDBOX_EXE,
  startRuntime = startWebRuntime,
  launchBrowser,
  runBrowser = true,
  coldStartCheck = Boolean(executable),
  signal,
  timeoutMs = 180_000,
} = {}) {
  const startedAt = Date.now();
  const { archiveHash, entries } = readWebArchiveEntries(zipBytes);
  if (expectedSha256 && archiveHash !== expectedSha256) {
    throw new Error('Archive SHA-256 does not match expected delivery digest.');
  }

  let manifest;
  try {
    manifest = JSON.parse(entries.get(MANIFEST_PATH)?.content ?? '');
  } catch {
    throw new Error('Delivery ZIP is missing a valid delivery/manifest.json.');
  }
  if (
    manifest?.format !== 'taskflow-agentic-delivery-v1'
    || !SHA1.test(manifest.candidateCommit ?? '')
    || !SHA256.test(manifest.sourceHash ?? '')
    || !Array.isArray(manifest.files)
  ) {
    throw new Error('Delivery manifest format or bindings are invalid.');
  }

  for (const item of manifest.files) {
    const entry = entries.get(item.path);
    if (!entry || hash(entry.content) !== item.sha256) {
      throw new Error(`Archive integrity mismatch for ${item.path}.`);
    }
  }

  const shell = await getWebShellFiles();
  const shellHash = hash(JSON.stringify(shell));
  if (manifest.shellHash !== shellHash || shell.some(file => entries.get(file.path)?.content !== file.content)) {
    throw new Error('Archive protected web shell does not match trusted platform shell.');
  }
  const shellPaths = new Set(shell.map(file => file.path));
  const candidateFiles = validateWebDeliverySources(
    [...entries]
      .filter(([name]) => !name.startsWith('delivery/') && !shellPaths.has(name))
      .map(([name, file]) => ({ path: name, content: file.content })),
  );
  if (computeSourceHash(candidateFiles) !== manifest.sourceHash) {
    throw new Error('Archive candidate sources do not match manifest sourceHash.');
  }

  const httpTestCode = entries.get(HTTP_TEST_ARCHIVE_PATH)?.content ?? '';
  const browserTestCode = entries.get(BROWSER_TEST_ARCHIVE_PATH)?.content ?? '';
  if (hash(httpTestCode) !== manifest.httpTestHash || hash(browserTestCode) !== manifest.browserTestHash) {
    throw new Error('Archived acceptance scripts do not match manifest hashes.');
  }

  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const canonicalOut = await realpath(outputDir);
  const unpackDir = await mkdtemp(path.join(canonicalOut, 'agentic-archive-verify-'));
  const workspace = path.join(unpackDir, 'project');

  try {
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: candidateFiles });
    await verifyWebShell({ workspace });

    const coldStart = coldStartCheck
      ? await coldStartArchive(workspace, executable, signal)
      : { command: 'npm start', skipped: true, passed: true, terminationConfirmed: true };

    const suite = await runAcceptanceSuiteOnWorkspace({
      workspace,
      httpTestCode,
      browserTestCode,
      executable,
      startRuntime,
      ...(launchBrowser ? { launchBrowser } : {}),
      runBrowser,
      timeoutMs,
      signal,
    });

    const passed = Boolean(coldStart.passed && suite.allPassed && suite.terminationConfirmed && suite.sourceUnchanged);
    return {
      status: passed ? 'checks_passed' : 'checks_failed',
      archiveHash,
      candidateCommit: manifest.candidateCommit,
      sourceHash: manifest.sourceHash,
      fileCount: entries.size,
      coldStart,
      http: suite.http,
      browserSuite: suite.browserSuite,
      browser: suite.browser,
      processes: suite.processes,
      sourceUnchanged: suite.sourceUnchanged,
      terminationConfirmed: Boolean(coldStart.terminationConfirmed && suite.terminationConfirmed),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await rm(unpackDir, { recursive: true, force: true }).catch(() => {});
  }
}

function defectSignature(acceptance) {
  const keys = (acceptance?.review?.blockingCodeDefects ?? []).map(item => item.key).sort();
  if (keys.length) return `code:${keys.join('|')}`;
  const httpFails = (acceptance?.execution?.http?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
  const browserFails = (acceptance?.execution?.browserSuite?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
  return `fail:${[...httpFails, ...browserFails].join('|')}`;
}

/**
 * Full single-authorization end-to-end delivery pipeline:
 * Raw Requirements -> Fast Spec (1 call) -> Controlled Tool-Loop Coder ->
 * Independent Standard Test Script & Review Acceptance -> Sealed ZIP -> Clean-Dir Re-verification.
 */
export async function runAgenticDelivery({
  projectId = 'project',
  runId = randomUUID(),
  requirements,
  llmForRole,
  rootDir,
  executable = process.env.EXECUTION_SANDBOX_EXE,
  useSandbox = Boolean(executable),
  startRuntime = startWebRuntime,
  launchBrowser,
  runTests = null,
  runBrowser = true,
  verifyArchive = true,
  coldStartCheck = Boolean(executable),
  budget = AGENTIC_BUDGET,
  signal,
  onProgress = () => {},
} = {}) {
  const limits = { ...AGENTIC_BUDGET, ...budget };
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('delivery_timeout')), limits.timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const combinedSignal = controller.signal;

  const allReceipts = [];
  let totalCalls = 0;

  const guardedLlm = role => {
    const base = llmForRole(role);
    return {
      async chat(opts) {
        if (totalCalls >= limits.maxTotalCalls) {
          throw Object.assign(new Error(`Exceeded delivery call budget (${limits.maxTotalCalls}).`), { code: 'budget_exceeded' });
        }
        totalCalls += 1;
        const res = await base.chat({ ...opts, signal: combinedSignal });
        if (res.receipt) allReceipts.push(res.receipt);
        return res;
      },
    };
  };

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const workspacesToClean = [];
  const attempts = [];
  let specResult = null;
  let lastDefectSig = null;

  try {
    onProgress({ phase: 'spec', message: 'Generating compact implementation specification.' });
    specResult = await generateFastSpec({
      llm: guardedLlm('spec'),
      requirements,
      signal: combinedSignal,
    });

    let previousFiles = [];
    let previousCommit = null;
    let previousWorkspace = null;
    let previousScripts = null;
    let reworkFeedback = null;

    for (let attemptNumber = 1; attemptNumber <= limits.maxCodeAttempts; attemptNumber += 1) {
      combinedSignal.throwIfAborted();
      const attemptId = `attempt-${attemptNumber}`;
      onProgress({ phase: 'coding', attempt: attemptNumber, maxAttempts: limits.maxCodeAttempts });

      const coding = await runAgenticCoder({
        llm: guardedLlm('coding'),
        requirements,
        spec: specResult.spec,
        feedback: reworkFeedback,
        rootDir,
        initialFiles: previousFiles,
        baseCommit: previousCommit,
        baseWorkspace: previousWorkspace,
        executable,
        useSandbox,
        startRuntime,
        runTests,
        browserSmoke: runBrowser,
        maxTurns: limits.maxCoderTurnsPerAttempt,
        signal: combinedSignal,
        onProgress: detail => onProgress({ phase: 'coding', attempt: attemptNumber, ...detail }),
      });
      if (coding.workspace) workspacesToClean.push(coding.workspace);

      if (coding.status !== 'completed') {
        attempts.push({
          attemptId,
          status: 'coding_failed',
          turns: coding.turns,
          candidateCommit: null,
          sourceHash: null,
          lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
          error: coding.error,
        });
        return {
          status: 'failed',
          phase: 'coding',
          projectId,
          runId,
          spec: specResult.spec,
          attempts,
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          usage: summarizeReceipts(allReceipts),
          receipts: allReceipts,
          durationMs: Date.now() - startedAt,
          error: coding.error || 'Coding agent failed to produce a working candidate.',
        };
      }

      onProgress({ phase: 'acceptance', attempt: attemptNumber, candidateCommit: coding.candidateCommit });
      const acceptance = await runAgenticAcceptance({
        llm: {
          async chat(opts) {
            return guardedLlm(opts.role || 'verification').chat(opts);
          },
        },
        requirements,
        spec: specResult.spec,
        candidateFiles: coding.files,
        candidateCommit: coding.candidateCommit,
        rootDir,
        executable,
        startRuntime,
        ...(launchBrowser ? { launchBrowser } : {}),
        runBrowser,
        maxTestRounds: limits.maxTestRoundsPerCandidate,
        previousScripts,
        signal: combinedSignal,
        onProgress: detail => onProgress({ phase: 'acceptance', attempt: attemptNumber, ...detail }),
      });

      attempts.push({
        attemptId,
        status: acceptance.status,
        routing: acceptance.routing,
        turns: coding.turns,
        candidateCommit: coding.candidateCommit,
        sourceHash: coding.sourceHash,
        http: { passed: acceptance.execution?.http?.passed ?? 0, failed: acceptance.execution?.http?.failed ?? 0 },
        browser: { passed: acceptance.execution?.browserSuite?.passed ?? 0, failed: acceptance.execution?.browserSuite?.failed ?? 0 },
        review: {
          verdict: acceptance.review?.verdict ?? 'fail',
          openBlockingIssues: acceptance.review?.openBlockingIssues ?? 0,
          advisoryCount: acceptance.review?.advisories?.length ?? 0,
          summary: acceptance.review?.summary ?? '',
        },
      });

      if (acceptance.status === 'passed' && acceptance.routing === 'accepted') {
        onProgress({ phase: 'sealing', attempt: attemptNumber });
        const sealed = await sealAgenticDeliveryArchive({
          projectId,
          runId,
          requirements,
          spec: specResult.spec,
          files: coding.files,
          candidateCommit: coding.candidateCommit,
          acceptance,
        });

        let releaseVerification = null;
        if (verifyArchive) {
          onProgress({ phase: 'verifying_archive', attempt: attemptNumber });
          releaseVerification = await verifyAgenticDeliveryArchive({
            zipBytes: sealed.zipBytes,
            expectedSha256: sealed.sha256,
            outputDir: rootDir,
            executable,
            startRuntime,
            ...(launchBrowser ? { launchBrowser } : {}),
            runBrowser,
            coldStartCheck,
            signal: combinedSignal,
          });
          if (releaseVerification.status !== 'checks_passed') {
            return {
              status: 'failed',
              phase: 'verifying_archive',
              projectId,
              runId,
              spec: specResult.spec,
              attempts,
              delivery: null,
              releaseVerification,
              zipBytes: null,
              usage: summarizeReceipts(allReceipts),
              receipts: allReceipts,
              durationMs: Date.now() - startedAt,
              error: 'Sealed delivery ZIP failed clean-directory independent re-verification.',
            };
          }
        }

        return {
          status: 'completed',
          phase: 'completed',
          projectId,
          runId,
          spec: specResult.spec,
          attempts,
          delivery: {
            format: sealed.manifest.format,
            filename: `${projectId}-${runId.slice(0, 8)}-delivery.zip`,
            sha256: sealed.sha256,
            bytes: sealed.bytes,
            candidateCommit: coding.candidateCommit,
            sourceHash: coding.sourceHash,
            httpTestHash: acceptance.scripts.httpHash,
            browserTestHash: acceptance.scripts.browserHash,
            manifest: sealed.manifest,
          },
          releaseVerification,
          zipBytes: sealed.zipBytes,
          usage: summarizeReceipts(allReceipts),
          receipts: allReceipts,
          durationMs: Date.now() - startedAt,
          error: null,
        };
      }

      if (acceptance.stalled || acceptance.routing === 'stalled') {
        return {
          status: 'failed',
          phase: 'acceptance',
          projectId,
          runId,
          spec: specResult.spec,
          attempts,
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          usage: summarizeReceipts(allReceipts),
          receipts: allReceipts,
          durationMs: Date.now() - startedAt,
          error: 'Acceptance stalled on the same unresolved verification issue across 2 consecutive rounds.',
        };
      }

      const sig = defectSignature(acceptance);
      if (lastDefectSig && lastDefectSig === sig) {
        return {
          status: 'failed',
          phase: 'acceptance',
          projectId,
          runId,
          spec: specResult.spec,
          attempts,
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          usage: summarizeReceipts(allReceipts),
          receipts: allReceipts,
          durationMs: Date.now() - startedAt,
          error: `Stalled: identical blocking defects repeated across 2 consecutive attempts (${sig}).`,
        };
      }
      lastDefectSig = sig;
      previousFiles = coding.files;
      previousCommit = coding.candidateCommit;
      previousWorkspace = coding.workspace;
      // Only carry forward previousScripts if there were no blocking verification_gap issues in the test scripts themselves.
      previousScripts = (acceptance.review?.blockingVerificationGaps?.length ?? 0) > 0 ? null : acceptance.scripts;
      reworkFeedback = {
        attempt: attemptNumber,
        blockingIssues: acceptance.review?.blockingCodeDefects ?? [],
        httpFailures: acceptance.execution?.http?.failures ?? [],
        browserFailures: acceptance.execution?.browserSuite?.failures ?? [],
      };
    }

    return {
      status: 'failed',
      phase: 'acceptance',
      projectId,
      runId,
      spec: specResult.spec,
      attempts,
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      usage: summarizeReceipts(allReceipts),
      receipts: allReceipts,
      durationMs: Date.now() - startedAt,
      error: `Reached max coding attempts (${limits.maxCodeAttempts}) without passing independent acceptance.`,
    };
  } catch (cause) {
    return {
      status: 'failed',
      phase: 'error',
      projectId,
      runId,
      spec: specResult?.spec ?? null,
      attempts,
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      usage: summarizeReceipts(allReceipts),
      receipts: allReceipts,
      durationMs: Date.now() - startedAt,
      error: cause?.message ?? 'Agentic delivery failed.',
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await Promise.allSettled(workspacesToClean.map(dir => cleanupWorkspace(dir)));
  }
}

/**
 * Stateful server service wrapper for server.mjs (engine: 'agentic').
 */
export function createAgenticDeliveryService({
  store,
  dataDir,
  agentSettings = null,
  llmForRole = null,
  executable = process.env.EXECUTION_SANDBOX_EXE,
  useSandbox = Boolean(executable),
  startRuntime = startWebRuntime,
  launchBrowser,
  runTests = null,
  runBrowser = true,
  verifyArchive = true,
  coldStartCheck = Boolean(executable),
  budget = AGENTIC_BUDGET,
} = {}) {
  const deliveriesDir = path.join(path.resolve(dataDir), 'agentic-deliveries');
  const scratchWorkDir = path.join(os.tmpdir(), 'taskflow-agentic-work');
  const activeRuns = new Map();

  const resolveLlm = role => {
    if (llmForRole) return llmForRole(role);
    const config = agentSettings ? agentSettings.resolve(role) : undefined;
    return createAgenticLlm({ config });
  };

  const archivePaths = runId => ({
    dir: path.join(deliveriesDir, runId),
    zip: path.join(deliveriesDir, runId, 'delivery.zip'),
    report: path.join(deliveriesDir, runId, 'report.json'),
  });

  const persistRunState = async (projectId, runId, patch) => {
    try {
      const { project, run } = store.getRun(projectId, runId);
      run.status = patch.status === 'completed'
        ? 'completed'
        : patch.status === 'failed' || patch.status === 'stopped'
          ? 'failed'
          : 'running';
      run.updatedAt = new Date().toISOString();
      run.automaticDelivery = {
        ...(run.automaticDelivery ?? {}),
        engine: 'agentic',
        ...patch,
        updatedAt: run.updatedAt,
      };
      project.updatedAt = run.updatedAt;
      await store.save(project);
    } catch { /* ignore if project deleted during test cleanup */ }
  };

  return {
    async init() {
      for (const project of store.projects.values()) {
        let changed = false;
        for (const run of project.runs) {
          if (run.automaticDelivery?.engine !== 'agentic') continue;
          if (['running', 'stopping'].includes(run.automaticDelivery.status)) {
            const now = new Date().toISOString();
            run.status = 'failed';
            run.updatedAt = now;
            run.automaticDelivery.status = 'interrupted';
            run.automaticDelivery.phase = 'interrupted';
            run.automaticDelivery.error = '上次运行因服务重启中断。';
            run.automaticDelivery.updatedAt = now;
            project.updatedAt = now;
            changed = true;
          }
        }
        if (changed) await store.save(project);
      }
    },

    readiness() {
      const configured = (() => {
        try { resolveLlm('coding'); return true; } catch { return false; }
      })();
      return {
        engine: 'agentic',
        ready: configured && (!useSandbox || Boolean(executable)),
        modelConfigured: configured,
        sandboxConfigured: Boolean(executable),
        budget,
      };
    },

    async start(projectId, input = {}, _subject = null) {
      const automatic = input?.automaticDelivery;
      if (!automatic || typeof automatic !== 'object' || automatic.modelUsageConfirmed !== true) {
        throw Object.assign(new Error('启动自动交付需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
      }
      const project = store.get(projectId);
      const rawSource = project.source?.content ?? project.source?.text;
      const requirements = typeof rawSource === 'string' && rawSource.trim()
        ? rawSource
        : '';
      if (!requirements) {
        throw Object.assign(new Error('项目缺少需求正文，无法启动自动交付。'), { status: 400 });
      }
      const runId = randomUUID();
      const now = new Date().toISOString();
      const initialRun = {
        id: runId,
        projectId,
        mode: 'model',
        status: 'running',
        sourceRevision: input.expectedSourceRevision ?? project.currentSourceRevision ?? hash(requirements),
        sourceGeneration: Number.isSafeInteger(input.expectedSourceGeneration)
          ? input.expectedSourceGeneration
          : (project.sourceGeneration ?? 0),
        createdAt: now,
        updatedAt: now,
        automaticDelivery: {
          engine: 'agentic',
          status: 'running',
          phase: 'spec',
          progress: { phase: 'spec', message: 'Starting agentic delivery.' },
          attempts: [],
          usage: { calls: 0, inputTokens: 0, outputTokens: 0, unknownUsageCalls: 0, totalDurationMs: 0, byRole: {} },
          delivery: null,
          releaseVerification: null,
          error: null,
          startedAt: now,
          updatedAt: now,
        },
      };
      project.runs.push(initialRun);
      project.updatedAt = now;
      await store.save(project);

      const ac = new AbortController();
      const paths = archivePaths(runId);
      const task = (async () => {
        await mkdir(paths.dir, { recursive: true, mode: 0o700 });
        await mkdir(scratchWorkDir, { recursive: true, mode: 0o700 });
        const result = await runAgenticDelivery({
          projectId,
          runId,
          requirements,
          llmForRole: resolveLlm,
          rootDir: scratchWorkDir,
          executable,
          useSandbox,
          startRuntime,
          launchBrowser,
          runTests,
          runBrowser,
          verifyArchive,
          coldStartCheck,
          budget,
          signal: ac.signal,
          onProgress: progress => {
            void persistRunState(projectId, runId, {
              status: 'running',
              phase: progress.phase,
              progress,
            });
          },
        });

        if (result.status === 'completed' && result.zipBytes) {
          await writeFile(paths.zip, result.zipBytes);
        }
        const { zipBytes: _omit, ...storable } = result;
        await writeFile(paths.report, jsonPretty(storable), 'utf8');

        await persistRunState(projectId, runId, {
          status: ac.signal.aborted && result.status !== 'completed' ? 'stopped' : result.status,
          phase: result.phase,
          spec: result.spec,
          attempts: result.attempts,
          usage: result.usage,
          delivery: result.delivery,
          releaseVerification: result.releaseVerification,
          durationMs: result.durationMs,
          error: result.error,
        });
      })().catch(async cause => {
        await persistRunState(projectId, runId, {
          status: 'failed',
          phase: 'error',
          error: cause?.message ?? 'Agentic delivery crashed.',
        });
      }).finally(() => {
        activeRuns.delete(runId);
      });

      activeRuns.set(runId, { controller: ac, promise: task, projectId });
      return store.getRun(projectId, runId).run;
    },

    async status(_project, run, { mayStop = true } = {}) {
      const ad = run.automaticDelivery ?? {};
      const status = ad.status ?? 'unknown';
      const phase = ad.phase ?? null;
      const canRequestStop = Boolean(mayStop && activeRuns.has(run.id));
      const downloadAvailable = Boolean(status === 'completed' && ad.delivery?.sha256);
      const stageMap = {
        spec: 'spec',
        coding: 'coding',
        coding_turn: 'coding',
        self_check: 'coding',
        acceptance: 'testing',
        generate_tests: 'testing',
        execute_tests: 'testing',
        independent_review: 'testing',
        sealing: 'delivery',
        verifying_archive: 'delivery',
        completed: 'delivery',
      };
      const phaseLabel = {
        spec: '正在生成精简规格…',
        coding: '正在受控工具循环编码与自检…',
        coding_turn: `正在编码与自检（第 ${ad.progress?.attempt ?? 1} 轮 · Turn ${ad.progress?.turn ?? 1}）…`,
        self_check: '正在执行沙盒测试与前端冒烟自检…',
        acceptance: '正在启动独立验收…',
        generate_tests: '正在生成独立 HTTP 与 Edge 测试脚本…',
        execute_tests: '正在执行独立 HTTP、SQLite 重启与桌面/窄屏 Edge 验收…',
        independent_review: '正在执行独立代码审查与三分类路由…',
        sealing: '正在封存交付 ZIP…',
        verifying_archive: '正在干净目录解包复验 ZIP（npm start + 独立脚本）…',
        completed: '已通过全部独立验收与干净目录 ZIP 复验，可下载正式源码。',
        interrupted: ad.error || '上次运行因服务重启中断。',
      };
      const message = status === 'failed'
        ? (ad.error || 'Agentic 自动交付失败。')
        : status === 'stopped'
          ? '已停止 Agentic 自动交付。'
          : (phaseLabel[phase] || phaseLabel[status] || '正在推进 Agentic 自动交付…');
      return {
        enabled: true,
        engine: 'agentic',
        runId: run.id,
        status,
        stage: stageMap[phase] ?? (status === 'completed' ? 'delivery' : 'source'),
        phase,
        message,
        progress: ad.progress ?? null,
        spec: ad.spec ?? null,
        attempts: ad.attempts ?? [],
        usage: ad.usage ?? null,
        delivery: ad.delivery ?? null,
        releaseVerification: ad.releaseVerification ?? null,
        durationMs: ad.durationMs ?? null,
        error: ad.error ?? null,
        mayStop: canRequestStop,
        canRequestStop,
        downloadReady: downloadAvailable,
        downloadAvailable,
      };
    },

    async stop(projectId, runId) {
      const active = activeRuns.get(runId);
      if (active) {
        active.controller.abort(new Error('stopped_by_user'));
        await persistRunState(projectId, runId, { status: 'stopping', phase: 'stopping' });
      }
      const { run } = store.getRun(projectId, runId);
      return this.status(null, run, { mayStop: false });
    },

    async download(_project, run) {
      const ad = run.automaticDelivery;
      if (!ad || ad.status !== 'completed' || !ad.delivery?.sha256) {
        throw Object.assign(new Error('该交付尚未通过完整验收，不能下载正式源码包。'), { status: 409 });
      }
      const paths = archivePaths(run.id);
      const info = await lstat(paths.zip).catch(() => null);
      if (!info || !info.isFile()) {
        throw Object.assign(new Error('交付源码包不存在。'), { status: 404 });
      }
      const bytes = await readFile(paths.zip);
      if (hash(bytes) !== ad.delivery.sha256) {
        throw Object.assign(new Error('交付源码包校验和与记录不一致。'), { status: 409 });
      }
      return {
        filename: ad.delivery.filename || `delivery-${run.id.slice(0, 8)}.zip`,
        bytes,
        sha256: ad.delivery.sha256,
      };
    },

    async verifyArchive(_project, run) {
      const file = await this.download(null, run);
      await mkdir(scratchWorkDir, { recursive: true, mode: 0o700 });
      return verifyAgenticDeliveryArchive({
        zipBytes: file.bytes,
        expectedSha256: file.sha256,
        outputDir: scratchWorkDir,
        executable,
        startRuntime,
        launchBrowser,
        runBrowser,
        coldStartCheck,
      });
    },

    async shutdown() {
      for (const active of activeRuns.values()) {
        active.controller.abort(new Error('server_shutdown'));
      }
      await Promise.allSettled([...activeRuns.values()].map(active => active.promise));
    },
  };
}

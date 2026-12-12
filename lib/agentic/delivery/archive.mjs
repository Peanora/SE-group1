import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { resolveProjectProfile } from '../../runtime/project-profile.mjs';
import { readWebArchiveEntries } from '../../runtime/web-archive.mjs';
import { getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { createZip } from '../../core/zip.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { compileChecks, freezeScenarios, runFrozenChecks } from '../acceptance/scenarios.mjs';
import { ACCEPTANCE_POLICY_HASH } from '../acceptance/validation.mjs';
import { batchPlan, checkedBatches, runAcceptanceBatches } from '../acceptance/batches.mjs';
import { acceptanceSuiteJunit } from '../acceptance/junit.mjs';
import { MAX_PNG_BYTES } from '../acceptance/harness-source.mjs';

const SHA256 = /^[a-f0-9]{64}$/u;
const SHA1 = /^[a-f0-9]{40}$/u;
const MANIFEST_PATH = 'delivery/manifest.json';
const BATCH_PATH = 'delivery/acceptance/batches.json';
const HTTP_TEST_ARCHIVE_PATH = 'delivery/acceptance/http.test.mjs';
const BROWSER_TEST_ARCHIVE_PATH = 'delivery/acceptance/browser.test.mjs';
const EVIDENCE_ARCHIVE_PATH = 'delivery/evidence-index.md';
export const GENERATED_DELIVERY_DOC_PATHS = new Set([
  'docs/rtm-matrix.md',
  'docs/integration-test-report.md',
  'docs/psp-postmortem.md',
]);
const hash = value => createHash('sha256').update(value).digest('hex');
const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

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

function spawnColdStart(workspace, executable) {
  const env = minimalEnv();
  const cmd = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const child = spawn(cmd, ['/d', '/s', '/c', 'npm start'], {
    cwd: workspace,
    env: { ...env, EXECUTION_SANDBOX_EXE: executable },
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const session = { child, cmd, env, exit: null, stdout: '', port: null };
  const done = new Promise(resolve => {
    const finish = (exitCode, spawnError) => {
      session.exit = { exitCode, spawnError };
      resolve(session.exit);
    };
    child.once('error', err => finish(null, err.code));
    child.once('close', exitCode => { if (!session.exit) finish(exitCode, null); });
  });
  child.stdout.on('data', chunk => { session.stdout = (session.stdout + chunk).slice(-16384); });
  child.stderr.resume();
  child.stdin.on('error', () => {});

  session.done = done;
  return session;
}

async function probeColdStart(session, result, signal) {
  try {
    const deadline = Date.now() + 25_000;
    while (!session.exit && Date.now() < deadline) {
      const match = /^Preview URL: (http:\/\/localhost:(\d{1,5}))\r?$/mu.exec(session.stdout);
      if (match && Number(match[2]) > 0 && Number(match[2]) <= 65535) {
        session.port = Number(match[2]);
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
  }
}

async function stopColdStart(session, result) {
  const { child, cmd, done, env } = session;
  if (!session.exit) child.stdin.end('STOP\n');
  await waitForExit(done, 7000);
  if (!session.exit && child.pid) {
    result.forced = true;
    await runProcess(path.join(path.dirname(cmd), 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      env,
      timeoutMs: 3000,
      maxOutputBytes: 4096,
    }).catch(() => {});
    await waitForExit(done, 3000);
  }
  if (!session.exit) {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

async function assessColdStart(session, result) {
  result.exitCode = session.exit?.exitCode ?? null;
  result.stopAcknowledged = /^STOP_CONFIRMED\r?$/mu.test(session.stdout);
  result.portClosed = session.port !== null && await probeClosed(session.port);
  result.terminationConfirmed = Boolean(session.exit && ((result.stopAcknowledged && result.portClosed) || !session.child.pid));
  result.passed = Boolean(result.started && !result.forced && result.terminationConfirmed && result.exitCode === 0);
  if (!result.passed && !result.error) {
    result.error = session.exit?.spawnError || 'Protected launcher did not complete clean startup and STOP confirmation.';
  }
}

export async function coldStartArchive(workspace, executable, signal) {
  signal?.throwIfAborted();
  const result = {
    command: 'npm start',
    skipped: false,
    status: 'failed',
    pid: null,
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
  if (!executable) {
    result.error = 'Cold start requires a configured execution sandbox.';
    return result;
  }
  const session = spawnColdStart(workspace, executable);
  result.pid = session.child.pid ?? null;
  try {
    await probeColdStart(session, result, signal);
  } finally {
    await stopColdStart(session, result);
    await assessColdStart(session, result);
  }
  result.status = result.passed ? 'passed' : 'failed';
  return result;
}

function serializeAcceptanceSummary(acceptance, candidateCommit, sourceHash) {
  return jsonPretty({
    status: acceptance.review.skipped || acceptance.execution.skippedSuites?.length ? 'conditional_passed' : 'passed',
    candidateCommit,
    sourceHash,
    policyHash: ACCEPTANCE_POLICY_HASH,
    skippedSuites: acceptance.execution.skippedSuites ?? [],
    http: {
      skipped: acceptance.execution.http.skipped === true,
      passed: acceptance.execution.http.passed,
      failed: acceptance.execution.http.failed,
      cases: acceptance.execution.http.cases,
    },
    browser: {
      skipped: acceptance.execution.browserSuite.skipped === true,
      passed: acceptance.execution.browserSuite.passed,
      failed: acceptance.execution.browserSuite.failed,
      cases: acceptance.execution.browserSuite.cases,
      version: acceptance.execution.browser?.version ?? null,
    },
    review: {
      skipped: acceptance.review.skipped === true,
      verdict: acceptance.review.verdict,
      openBlockingIssues: acceptance.review.openBlockingIssues,
      advisoryCount: acceptance.review.advisories.length,
      summary: acceptance.review.summary,
    },
    terminationConfirmed: acceptance.execution.terminationConfirmed,
    sourceUnchanged: acceptance.execution.sourceUnchanged,
  });
}

function buildArchiveDocuments(options) {
  const { taskPlan } = options;
  const tasks = taskPlan?.tasks ? jsonPretty({
    architecture: taskPlan.architecture, tasks: taskPlan.tasks, schedule: taskPlan.schedule ?? null,
  }) : null;
  const optionalDocs = {
    'delivery/meeting-minutes.md': options.meetingMinutesMarkdown,
    'delivery/prd.md': options.prdMarkdown,
    'delivery/spec.md': options.specMarkdown,
    'delivery/architecture.md': options.architectureMarkdown,
    'delivery/task.md': options.tasksMarkdown,
    'delivery/schedule-plan.md': options.scheduleMarkdown,
    'delivery/design-review-report.md': options.designReviewMarkdown,
    'delivery/test-plan.md': options.testPlanMarkdown,
    'delivery/test-cases.json': Array.isArray(options.testCases) ? jsonPretty(options.testCases) : null,
    'delivery/risk-register.md': options.riskRegisterMarkdown,
    'delivery/tasks.json': tasks,
    'delivery/review-report.md': options.reviewReportMarkdown,
    'delivery/executive-summary.md': options.executiveSummaryMarkdown,
    'docs/rtm-matrix.md': options.rtmMarkdown,
    'docs/integration-test-report.md': options.integrationTestReportMarkdown,
    'docs/psp-postmortem.md': options.pspPostmortemMarkdown,
  };
  return [
    { path: 'delivery/requirements.md', content: options.requirements },
    { path: 'delivery/spec.json', content: jsonPretty(options.spec) },
    ...Object.entries(optionalDocs).filter(([, content]) => content).map(([path, content]) => ({ path, content })),
  ];
}

function collectArchiveScreenshots({ acceptance, screenshotArtifacts = [] }) {
  const images = new Map(screenshotArtifacts
    .filter(artifact => artifact.kind === 'image' && /^e2e-failure-a\d+-r\d+-[1-4]\.png$/u.test(artifact.name))
    .map(artifact => [artifact.name, artifact.content]));
  if (!images.size) {
    for (const { round, execution } of acceptance.rounds ?? []) {
      for (const [index, screenshot] of (execution?.browserSuite?.screenshots ?? []).entries()) {
        images.set('e2e-failure-a1-r' + round + '-' + (index + 1) + '.png', screenshot.bytesBase64);
      }
    }
    if (!images.size) {
      for (const screenshot of acceptance.execution.browserSuite?.screenshots ?? []) {
        if (/^failure-[1-4]\.png$/u.test(screenshot.filename)) images.set(screenshot.filename, screenshot.bytesBase64);
      }
    }
  }
  return [...images].flatMap(([name, base64]) => {
    const content = Buffer.from(base64, 'base64');
    if (content.length > MAX_PNG_BYTES || content.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return [];
    return [{ path: 'delivery/acceptance/screenshots/' + name, content }];
  });
}

function buildArchivedAcceptanceEvidence(options) {
  const { execution } = options.acceptance;
  const reports = [['api', execution.http], ['e2e', execution.browserSuite]].flatMap(([kind, suite]) => {
    const content = acceptanceSuiteJunit(kind, suite);
    return content ? [{ path: 'delivery/acceptance/junit-' + kind + '.xml', content }] : [];
  });
  return [...reports, ...collectArchiveScreenshots(options)];
}

function sealScenarioEvidence({ acceptance, testCases, spec }) {
  if (acceptance.execution.skippedSuites?.includes('api_test')) return {};
  const plan = freezeScenarios(testCases ?? [], spec?.apiContract);
  const proof = acceptance.frozenChecks;
  if (!plan.length && !proof) return {};
  if (!plan.length || !proof?.ok || proof.candidateCommit !== acceptance.candidateCommit
    || proof.sourceHash !== acceptance.sourceHash || proof.scriptHash !== hash(compileChecks(plan))) {
    throw new Error('Cannot seal delivery ZIP: frozen scenario evidence is stale or missing.');
  }
  return { frozenScriptHash: proof.scriptHash };
}

function archiveBatches(options) {
  if (!options.sliceTests?.length) return null;
  const plan = batchPlan(options.sliceTests);
  checkedBatches(plan, options.acceptance.scripts);
  return JSON.stringify(plan);
}

export async function sealAgenticDeliveryArchive(options = {}) {
  const { projectId, runId, requirements, files, candidateCommit, acceptance, projectProfile } = options;
  const profile = resolveProjectProfile(projectProfile);
  const sources = validateWebDeliverySources(files, { profile });
  const sourceHash = computeSourceHash(sources, { profile });
  if (sourceHash !== acceptance?.sourceHash || candidateCommit !== acceptance?.candidateCommit) {
    throw new Error('Cannot seal delivery ZIP: candidate sourceHash or commit does not match accepted result.');
  }
  if (acceptance.status !== 'passed' || acceptance.routing !== 'accepted' || acceptance.review?.openBlockingIssues !== 0) {
    throw new Error('Cannot seal delivery ZIP: candidate has not passed independent acceptance and review.');
  }
  const shell = await getWebShellFiles();
  const batches = archiveBatches(options);
  const payload = [
    ...(batches ? [{ path: BATCH_PATH, content: batches }] : []),
    ...sources,
    ...shell,
    ...buildArchiveDocuments(options),
    ...buildArchivedAcceptanceEvidence(options),
    { path: HTTP_TEST_ARCHIVE_PATH, content: acceptance.scripts.httpTestCode },
    { path: BROWSER_TEST_ARCHIVE_PATH, content: acceptance.scripts.browserTestCode },
    { path: EVIDENCE_ARCHIVE_PATH, content: acceptance.evidenceIndex },
    { path: 'delivery/acceptance.json', content: serializeAcceptanceSummary(acceptance, candidateCommit, sourceHash) },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = {
    format: 'taskflow-agentic-delivery-v1',
    projectProfile: profile.id,
    projectId,
    runId,
    candidateCommit,
    sourceHash,
    shellHash: hash(JSON.stringify(shell)),
    requirementHash: hash(requirements),
    ...sealScenarioEvidence(options),
    ...(batches && { batchHash: hash(batches) }),
    ...(options.requireViewports && { requireViewports: true }),
    httpTestHash: acceptance.scripts.httpHash,
    browserTestHash: acceptance.scripts.browserHash,
    skippedSuites: acceptance.execution.skippedSuites ?? [],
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

export function sealFinalDeliveryReports(sealed, { executiveSummaryMarkdown, pspPostmortemMarkdown }) {
  const { entries, archiveHash } = readWebArchiveEntries(sealed.zipBytes);
  if (archiveHash !== sealed.sha256) throw new Error('Delivery archive changed before finalizing reports.');
  const manifest = readVerifiedManifest(entries);
  const documents = {
    'delivery/executive-summary.md': executiveSummaryMarkdown,
    'docs/psp-postmortem.md': pspPostmortemMarkdown,
  };
  const files = new Map(manifest.files.map(file => [file.path, file]));
  for (const [name, content] of Object.entries(documents)) {
    if (!content) continue;
    const sha256 = hash(content);
    const bytes = Buffer.byteLength(content);
    files.set(name, { path: name, sha256, bytes });
    entries.set(name, { content, sha256, bytes });
  }
  manifest.files = [...files.values()].sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
  const payload = manifest.files.map(file => ({ name: file.path, content: entries.get(file.path).content }));
  const zipBytes = createZip([...payload, { name: MANIFEST_PATH, content: jsonPretty(manifest) }]);
  readWebArchiveEntries(zipBytes);
  return { zipBytes, sha256: hash(zipBytes), bytes: zipBytes.length, manifest };
}

function formatBrowserFailure(browserSuite) {
  const first = browserSuite.failures?.[0];
  const msg = first?.message ? String(first.message).split('\n')[0].slice(0, 120) : '';
  return `Edge 浏览器复验失败（${first?.name || `${browserSuite.failed ?? 1} 项`}${msg ? `：${msg}` : ''}）`;
}

function formatSuiteFailures({ http, browserSuite }) {
  const reasons = [];
  if (http?.ok === false) {
    const first = http.failures?.[0];
    reasons.push(`HTTP 验收失败（${http.failed ?? 1} 项${first?.name ? `：${first.name}` : ''}）`);
  }
  if (browserSuite?.ok === false) reasons.push(formatBrowserFailure(browserSuite));
  return reasons;
}

export function formatArchiveVerificationFailure(rv) {
  if (!rv || typeof rv !== 'object') {
    return '干净目录 ZIP 复验未通过，请点击「重新复验 ZIP」再次检查。';
  }
  const reasons = formatSuiteFailures(rv);
  if (rv.coldStart?.passed === false) {
    reasons.unshift(`冷启动 npm start 未通过（${rv.coldStart.error || `HTTP ${rv.coldStart.httpStatus ?? '未知'}`}）`);
  }
  if (rv.sourceUnchanged === false) reasons.push('复验期间源码发生非预期变更');
  if (rv.terminationConfirmed === false) reasons.push('复验子进程未确认干净退出');
  const detail = reasons.length ? reasons.join('；') : (rv.error || '复验检查未全部通过');
  return `干净目录 ZIP 复验未通过：${detail}。前面编码、独立验收与审查均已通过，可直接点击「重新复验 ZIP」重试（不产生新增模型调用）。`;
}

export function isArchiveVerificationPassed(rv) {
  return rv?.status === 'checks_passed' || rv?.status === 'checks_passed_cold_start_skipped';
}

function readVerifiedManifest(entries) {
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
    if (!entry || entry.sha256 !== item.sha256) {
      throw new Error(`Archive integrity mismatch for ${item.path}.`);
    }
  }
  return manifest;
}

async function readCandidateSources(entries, manifest, profile) {
  const shell = await getWebShellFiles();
  const shellHash = hash(JSON.stringify(shell));
  if (manifest.shellHash !== shellHash || shell.some(file => entries.get(file.path)?.content !== file.content)) {
    throw new Error('Archive protected web shell does not match trusted platform shell.');
  }
  const shellPaths = new Set(shell.map(file => file.path));
  const candidateFiles = validateWebDeliverySources(
    [...entries]
      .filter(([name]) => !name.startsWith('delivery/') && !GENERATED_DELIVERY_DOC_PATHS.has(name) && !shellPaths.has(name))
      .map(([name, file]) => ({ path: name, content: file.content })),
    { profile },
  );
  if (computeSourceHash(candidateFiles, { profile }) !== manifest.sourceHash) {
    throw new Error('Archive candidate sources do not match manifest sourceHash.');
  }
  return candidateFiles;
}

function readAcceptanceScripts(entries, manifest) {
  const httpTestCode = entries.get(HTTP_TEST_ARCHIVE_PATH)?.content ?? '';
  const browserTestCode = entries.get(BROWSER_TEST_ARCHIVE_PATH)?.content ?? '';
  if (hash(httpTestCode) !== manifest.httpTestHash || hash(browserTestCode) !== manifest.browserTestHash) {
    throw new Error('Archived acceptance scripts do not match manifest hashes.');
  }
  return { httpTestCode, browserTestCode };
}

function readBatches(entries, manifest, scripts) {
  const text = entries.get(BATCH_PATH)?.content;
  if (!manifest.batchHash && text === undefined) return null;
  if (!text || hash(text) !== manifest.batchHash) throw new Error('Archived batch plan is missing or changed.');
  const plan = JSON.parse(text);
  checkedBatches(plan, scripts);
  return plan;
}

async function replayArchivedScenarios(entries, manifest, files, ctx) {
  if (!manifest.frozenScriptHash || !ctx.enabled) return;
  const cases = JSON.parse(entries.get('delivery/test-cases.json')?.content ?? '[]');
  const spec = JSON.parse(entries.get('delivery/spec.json')?.content ?? '{}');
  const plan = freezeScenarios(cases, spec?.apiContract);
  if (!plan.length || hash(compileChecks(plan)) !== manifest.frozenScriptHash) {
    throw new Error('Archived frozen scenario digest changed.');
  }
  return runFrozenChecks(ctx, plan, files, 'final');
}

function assertColdStart(coldStart, stopOnFirstFailure) {
  if (stopOnFirstFailure && coldStart.passed === false) {
    throw new Error('Archive cold start failed: ' + (coldStart.error ?? coldStart.httpStatus));
  }
}

function summarizeArchiveChecks(coldStart, suite) {
  const coldStartOk = coldStart.skipped ? true : Boolean(coldStart.passed);
  const suiteOk = Boolean(suite.allPassed && suite.terminationConfirmed && suite.sourceUnchanged);
  const status = !(coldStartOk && suiteOk) ? 'checks_failed' : (coldStart.skipped ? 'checks_passed_cold_start_skipped' : 'checks_passed');
  return {
    status,
    coldStart,
    coldStartSkipped: Boolean(coldStart.skipped),
    coldStartVerified: Boolean(!coldStart.skipped && coldStart.passed),
    http: suite.http,
    browserSuite: suite.browserSuite,
    browser: suite.browser,
    skippedSuites: suite.skippedSuites,
    processes: suite.processes,
    sourceUnchanged: suite.sourceUnchanged,
    terminationConfirmed: Boolean((coldStart.skipped ? true : coldStart.terminationConfirmed) && suite.terminationConfirmed),
  };
}

/**
 * Clean-directory independent re-verification of a sealed agentic delivery ZIP.
 * Unpacks to a brand-new temp folder, checks all hashes + shell integrity,
 * cold-starts `npm start` when requested, and re-runs the frozen acceptance scripts.
 */
export async function verifyAgenticDeliveryArchive({
  zipBytes,
  expectedSha256 = null,
  outputDir,
  executable = process.env.EXECUTION_SANDBOX_EXE,
  startRuntime = startWebRuntime,
  launchBrowser,
  runBrowser = true,
  runApiTest = true,
  coldStartCheck = Boolean(executable),
  stopOnFirstFailure,
  signal,
  timeoutMs = 180_000,
} = {}) {
  const startedAt = Date.now();
  const { archiveHash, entries } = readWebArchiveEntries(zipBytes);
  if (expectedSha256 && archiveHash !== expectedSha256) {
    throw new Error('Archive SHA-256 does not match expected delivery digest.');
  }
  const manifest = readVerifiedManifest(entries);
  const profile = resolveProjectProfile(manifest.projectProfile);
  const candidateFiles = await readCandidateSources(entries, manifest, profile);
  const scripts = readAcceptanceScripts(entries, manifest);
  const batches = readBatches(entries, manifest, scripts);
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const canonicalOut = await realpath(outputDir);
  const unpackDir = await mkdtemp(path.join(canonicalOut, 'agentic-archive-verify-'));
  const workspace = path.join(unpackDir, 'project');

  try {
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: candidateFiles, profile });
    await verifyWebShell({ workspace });

    const coldStart = coldStartCheck
      ? await coldStartArchive(workspace, executable, signal)
      : { command: 'npm start', skipped: true, passed: null, status: 'skipped', terminationConfirmed: null };

    assertColdStart(coldStart, stopOnFirstFailure);
    const skipped = new Set(manifest.skippedSuites);
    const apiEnabled = runApiTest && !skipped.has('api_test');
    const frozenChecks = await replayArchivedScenarios(entries, manifest, candidateFiles, {
      rootDir: canonicalOut, projectProfile: profile, startRuntime, executable, combinedSignal: signal,
      lastCoding: { candidateCommit: manifest.candidateCommit }, enabled: apiEnabled, stopOnFirstFailure,
    });
    const suite = await runAcceptanceBatches({
      workspace,
      profile,
      ...scripts,
      executable,
      startRuntime,
      ...(launchBrowser ? { launchBrowser } : {}),
      runBrowser: runBrowser && !skipped.has('e2e_test'),
      runApiTest: apiEnabled,
      requireViewports: manifest.requireViewports === true,
      stopOnFirstFailure,
      timeoutMs,
      signal,
    }, batches);

    return {
      ...summarizeArchiveChecks(coldStart, suite),
      frozenChecks,
      archiveHash,
      candidateCommit: manifest.candidateCommit,
      sourceHash: manifest.sourceHash,
      fileCount: entries.size,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await rm(unpackDir, { recursive: true, force: true }).catch(() => {});
  }
}

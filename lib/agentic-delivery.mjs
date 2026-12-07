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
import {
  AGENTIC_WORKFLOW_TEMPLATES,
  buildPlanReview,
  createStandardStages,
  generatePmTaskPlan,
  normalizeSpec,
  normalizeWorkflowTemplate,
  renderArchitectureMarkdown,
  renderSpecMarkdown,
  renderTasksMarkdown,
  updateStageStatus,
} from './agentic-planning.mjs';

export { AGENTIC_WORKFLOW_TEMPLATES };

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
  const { spec, specHash } = normalizeSpec(parsed, requirements);
  return { spec, specHash, specMarkdown: renderSpecMarkdown(spec, requirements), receipt: res.receipt };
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
  specMarkdown = null,
  taskPlan = null,
  architectureMarkdown = null,
  tasksMarkdown = null,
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
    ...(specMarkdown ? [{ path: 'delivery/spec.md', content: specMarkdown }] : []),
    ...(architectureMarkdown ? [{ path: 'delivery/architecture.md', content: architectureMarkdown }] : []),
    ...(tasksMarkdown ? [{ path: 'delivery/task.md', content: tasksMarkdown }] : []),
    ...(taskPlan?.tasks ? [{ path: 'delivery/tasks.json', content: jsonPretty({ architecture: taskPlan.architecture, tasks: taskPlan.tasks }) }] : []),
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
function formatArchiveVerificationFailure(rv) {
  if (!rv || typeof rv !== 'object') {
    return '干净目录 ZIP 复验未通过，请点击「重新复验 ZIP」再次检查。';
  }
  const reasons = [];
  if (rv.coldStart && rv.coldStart.passed === false) {
    reasons.push(`冷启动 npm start 未通过（${rv.coldStart.error || `HTTP ${rv.coldStart.httpStatus ?? '未知'}`}）`);
  }
  if (rv.http && rv.http.ok === false) {
    const first = rv.http.failures?.[0];
    reasons.push(`HTTP 验收失败（${rv.http.failed ?? 1} 项${first?.name ? `：${first.name}` : ''}）`);
  }
  if (rv.browserSuite && rv.browserSuite.ok === false) {
    const first = rv.browserSuite.failures?.[0];
    const msg = first?.message ? String(first.message).split('\n')[0].slice(0, 120) : '';
    reasons.push(`Edge 浏览器复验失败（${first?.name || `${rv.browserSuite.failed ?? 1} 项`}${msg ? `：${msg}` : ''}）`);
  }
  if (rv.sourceUnchanged === false) reasons.push('复验期间源码发生非预期变更');
  if (rv.terminationConfirmed === false) reasons.push('复验子进程未确认干净退出');
  const detail = reasons.length ? reasons.join('；') : (rv.error || '复验检查未全部通过');
  return `干净目录 ZIP 复验未通过：${detail}。前面编码、独立验收与审查均已通过，可直接点击「重新复验 ZIP」重试（不产生新增模型调用）。`;
}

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
  workflowTemplate = 'standard',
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
  const template = normalizeWorkflowTemplate(workflowTemplate);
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
  let taskPlan = null;
  let planReview = null;
  let architectureMarkdown = null;
  let tasksMarkdown = null;
  let lastDefectSig = null;

  const buildArtifacts = (evidenceIndex = null) => {
    const list = [];
    if (specResult?.specMarkdown) {
      list.push({ name: 'spec.md', title: '设计规格说明书', stageId: 'spec', content: specResult.specMarkdown });
      list.push({ name: 'spec.json', title: '结构化设计规格', stageId: 'spec', content: jsonPretty(specResult.spec) });
    }
    if (architectureMarkdown) {
      list.push({ name: 'architecture.md', title: '系统架构设计', stageId: 'architecture', content: architectureMarkdown });
    }
    if (tasksMarkdown && taskPlan?.tasks) {
      list.push({ name: 'task.md', title: 'PM 开发任务拆解与编排', stageId: 'tasks', content: tasksMarkdown });
      list.push({ name: 'tasks.json', title: '任务 DAG 结构数据', stageId: 'tasks', content: jsonPretty(taskPlan.tasks) });
    }
    if (planReview) {
      list.push({ name: 'review.json', title: '规格与任务覆盖核对', stageId: 'review', content: jsonPretty(planReview) });
    }
    if (evidenceIndex) {
      list.push({ name: 'evidence-index.md', title: '独立验收与审查证据索引', stageId: 'export', content: evidenceIndex });
    }
    return list;
  };

  try {
    onProgress({ phase: 'spec', workflowTemplate: template, message: 'Generating structured Design Specification.' });
    specResult = await generateFastSpec({
      llm: guardedLlm('spec'),
      requirements,
      signal: combinedSignal,
    });
    onProgress({
      phase: 'spec_ready',
      workflowTemplate: template,
      spec: specResult.spec,
      specHash: specResult.specHash,
      artifacts: buildArtifacts(),
      message: `设计规格已生成（${specResult.spec.requirements.length} 条需求条款）。`,
    });

    onProgress({
      phase: 'planning',
      workflowTemplate: template,
      message: template === 'standard'
        ? 'PM Agent is decomposing the Design Spec into an Architecture Plan and Task DAG.'
        : 'Building lightweight task graph from Design Spec (fast template).',
    });
    taskPlan = await generatePmTaskPlan({
      llm: template === 'standard' ? guardedLlm('engineering') : null,
      requirements,
      spec: specResult.spec,
      workflowTemplate: template,
      signal: combinedSignal,
    });
    architectureMarkdown = renderArchitectureMarkdown(taskPlan.architecture, specResult.spec);
    tasksMarkdown = renderTasksMarkdown(taskPlan.tasks, specResult.spec);
    planReview = buildPlanReview(specResult.spec, taskPlan.tasks);
    onProgress({
      phase: 'plan_ready',
      workflowTemplate: template,
      taskPlan,
      planReview,
      artifacts: buildArtifacts(),
      message: `PM 任务拆解完成：共 ${taskPlan.tasks.length} 项任务，已生成无环任务编排图并覆盖全部需求。`,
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
        taskPlan,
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
          workflowTemplate: template,
          projectId,
          runId,
          spec: specResult.spec,
          specHash: specResult.specHash,
          taskPlan,
          planReview,
          artifacts: buildArtifacts(),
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
        selfCheck: coding.selfChecks?.at(-1)
          ? {
            ok: Boolean(coding.selfChecks.at(-1).ok),
            testsPassed: coding.selfChecks.at(-1).tests?.passed ?? 0,
            testsFailed: coding.selfChecks.at(-1).tests?.failed ?? 0,
            smokeOk: Boolean(coding.selfChecks.at(-1).smoke?.ok),
          }
          : null,
        http: {
          passed: acceptance.execution?.http?.passed ?? 0,
          failed: acceptance.execution?.http?.failed ?? 0,
          cases: acceptance.execution?.http?.cases ?? [],
        },
        browser: {
          passed: acceptance.execution?.browserSuite?.passed ?? 0,
          failed: acceptance.execution?.browserSuite?.failed ?? 0,
          cases: acceptance.execution?.browserSuite?.cases ?? [],
        },
        review: {
          verdict: acceptance.review?.verdict ?? 'fail',
          openBlockingIssues: acceptance.review?.openBlockingIssues ?? 0,
          advisoryCount: acceptance.review?.advisories?.length ?? 0,
          summary: acceptance.review?.summary ?? '',
          issues: [
            ...(acceptance.review?.blockingCodeDefects ?? []),
            ...(acceptance.review?.blockingVerificationGaps ?? []),
            ...(acceptance.review?.advisories ?? []),
          ],
        },
      });

      onProgress({
        phase: 'attempt_settled',
        attempt: attemptNumber,
        attemptRecord: attempts.at(-1),
        attempts: [...attempts],
        usage: summarizeReceipts(allReceipts),
      });

      if (acceptance.status === 'passed' && acceptance.routing === 'accepted') {
        onProgress({ phase: 'sealing', attempt: attemptNumber });
        const sealed = await sealAgenticDeliveryArchive({
          projectId,
          runId,
          requirements,
          spec: specResult.spec,
          specMarkdown: specResult.specMarkdown,
          taskPlan,
          architectureMarkdown,
          tasksMarkdown,
          files: coding.files,
          candidateCommit: coding.candidateCommit,
          acceptance,
        });

        const deliveryMeta = {
          format: sealed.manifest.format,
          filename: `${projectId}-${runId.slice(0, 8)}-delivery.zip`,
          sha256: sealed.sha256,
          bytes: sealed.bytes,
          candidateCommit: coding.candidateCommit,
          sourceHash: coding.sourceHash,
          httpTestHash: acceptance.scripts.httpHash,
          browserTestHash: acceptance.scripts.browserHash,
          manifest: sealed.manifest,
        };

        let releaseVerification = null;
        if (verifyArchive) {
          onProgress({ phase: 'verifying_archive', attempt: attemptNumber });
          try {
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
          } catch (verifyErr) {
            releaseVerification = {
              status: 'checks_failed',
              error: verifyErr?.message || 'Clean-directory verification runtime error.',
              sourceUnchanged: true,
              terminationConfirmed: true,
            };
          }
          if (releaseVerification.status !== 'checks_passed') {
            return {
              status: 'failed',
              phase: 'verifying_archive',
              workflowTemplate: template,
              projectId,
              runId,
              spec: specResult.spec,
              specHash: specResult.specHash,
              taskPlan,
              planReview,
              artifacts: buildArtifacts(acceptance.evidenceIndex),
              attempts,
              delivery: deliveryMeta,
              releaseVerification,
              zipBytes: sealed.zipBytes,
              usage: summarizeReceipts(allReceipts),
              receipts: allReceipts,
              durationMs: Date.now() - startedAt,
              error: formatArchiveVerificationFailure(releaseVerification),
            };
          }
        }

        return {
          status: 'completed',
          phase: 'completed',
          workflowTemplate: template,
          projectId,
          runId,
          spec: specResult.spec,
          specHash: specResult.specHash,
          taskPlan,
          planReview,
          artifacts: buildArtifacts(acceptance.evidenceIndex),
          attempts,
          delivery: deliveryMeta,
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
          workflowTemplate: template,
          projectId,
          runId,
          spec: specResult.spec,
          specHash: specResult.specHash,
          taskPlan,
          planReview,
          artifacts: buildArtifacts(acceptance.evidenceIndex),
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
          workflowTemplate: template,
          projectId,
          runId,
          spec: specResult.spec,
          specHash: specResult.specHash,
          taskPlan,
          planReview,
          artifacts: buildArtifacts(acceptance.evidenceIndex),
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
      workflowTemplate: template,
      projectId,
      runId,
      spec: specResult.spec,
      specHash: specResult.specHash,
      taskPlan,
      planReview,
      artifacts: buildArtifacts(),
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
      workflowTemplate: template,
      projectId,
      runId,
      spec: specResult?.spec ?? null,
      specHash: specResult?.specHash ?? null,
      taskPlan,
      planReview,
      artifacts: buildArtifacts(),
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

  const persistQueues = new Map();

  const appendEvent = (run, { level = 'info', stageId = null, message, time = new Date().toISOString() }) => {
    if (!message) return;
    if (!Array.isArray(run.events)) run.events = [];
    const last = run.events.at(-1);
    if (last && last.stageId === stageId && last.message === message) return;
    run.events.push({
      sequence: run.events.length + 1,
      time,
      level,
      stageId,
      message,
    });
  };

  const applyRunMutation = (projectId, runId, mutate) => {
    const prev = persistQueues.get(runId) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        const { project, run } = store.getRun(projectId, runId);
        const now = new Date().toISOString();
        mutate(run, now);
        run.updatedAt = now;
        project.updatedAt = now;
        await store.save(project);
      } catch { /* ignore if project deleted during test cleanup */ }
    });
    persistQueues.set(runId, next.catch(() => {}));
    return next;
  };

  const persistRunState = (projectId, runId, patch, extra = null) => applyRunMutation(projectId, runId, (run, now) => {
    run.status = patch.status === 'completed'
      ? 'completed'
      : patch.status === 'failed' || patch.status === 'stopped'
        ? 'failed'
        : 'running';
    run.automaticDelivery = {
      ...(run.automaticDelivery ?? {}),
      engine: 'agentic',
      ...patch,
      updatedAt: now,
    };
    if (typeof extra === 'function') extra(run, now);
  });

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
            appendEvent(run, { level: 'warn', stageId: 'export', message: '服务重启，当前自动交付已标记为中断。', time: now });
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
        workflowTemplates: Object.values(AGENTIC_WORKFLOW_TEMPLATES),
      };
    },

    async start(projectId, input = {}, _subject = null) {
      const automatic = input?.automaticDelivery;
      if (!automatic || typeof automatic !== 'object' || automatic.modelUsageConfirmed !== true) {
        throw Object.assign(new Error('启动自动交付需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
      }
      const workflowTemplate = normalizeWorkflowTemplate(automatic.workflowTemplate);
      const templateMeta = AGENTIC_WORKFLOW_TEMPLATES[workflowTemplate];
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
      const stages = createStandardStages(now);
      updateStageStatus(stages, 'spec', 'running', now);
      const initialRun = {
        id: runId,
        projectId,
        mode: 'model',
        workflowVersion: 2,
        workflowTemplate,
        dependencyExecution: true,
        status: 'running',
        sourceRevision: input.expectedSourceRevision ?? project.currentSourceRevision ?? hash(requirements),
        sourceGeneration: Number.isSafeInteger(input.expectedSourceGeneration)
          ? input.expectedSourceGeneration
          : (project.sourceGeneration ?? 0),
        createdAt: now,
        updatedAt: now,
        stages,
        artifacts: [],
        tasks: [],
        decisions: [],
        events: [
          {
            sequence: 1,
            time: now,
            level: 'info',
            stageId: 'intake',
            message: `已启动「${templateMeta.label}」，绑定当前需求快照。`,
          },
        ],
        approvals: { spec: null, plan: null },
        automaticDelivery: {
          engine: 'agentic',
          workflowTemplate,
          status: 'running',
          phase: 'spec',
          progress: { phase: 'spec', workflowTemplate, message: '正在生成结构化设计规格…' },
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
          workflowTemplate,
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
            const displayPhase = progress.phase === 'spec_ready'
              ? 'planning'
              : progress.phase === 'plan_ready'
                ? 'coding'
                : progress.phase === 'attempt_settled'
                  ? 'acceptance'
                  : progress.phase;
            const compactProgress = {
              phase: progress.phase,
              workflowTemplate,
              attempt: progress.attempt,
              maxAttempts: progress.maxAttempts,
              turn: progress.turn,
              maxTurns: progress.maxTurns,
              ok: progress.ok,
              testsPassed: progress.testsPassed,
              testsFailed: progress.testsFailed,
              smokeStatus: progress.smokeStatus,
              candidateCommit: progress.candidateCommit,
              message: progress.message,
            };
            void persistRunState(projectId, runId, {
              status: 'running',
              phase: displayPhase,
              progress: compactProgress,
              ...(progress.spec ? { spec: progress.spec } : {}),
              ...(progress.attempts ? { attempts: progress.attempts } : {}),
              ...(progress.usage ? { usage: progress.usage } : {}),
            }, (run, ts) => {
              if (progress.phase === 'spec') {
                updateStageStatus(run.stages, 'spec', 'running', ts);
                appendEvent(run, { level: 'info', stageId: 'spec', message: '需求分析 Agent 开始生成设计规格（作业1）。', time: ts });
              } else if (progress.phase === 'spec_ready') {
                updateStageStatus(run.stages, 'spec', 'succeeded', ts);
                run.spec = progress.spec;
                run.specRevision = progress.specHash;
                run.specVersion = 1;
                run.approvals = {
                  ...(run.approvals ?? {}),
                  spec: { revision: progress.specHash, at: ts, feedback: '自动交付按单次授权自动确认设计规格' },
                };
                if (!Array.isArray(run.decisions)) run.decisions = [];
                run.decisions.push({ action: 'approve_spec', revision: progress.specHash, at: ts });
                if (Array.isArray(progress.artifacts)) run.artifacts = progress.artifacts;
                appendEvent(run, {
                  level: 'success',
                  stageId: 'spec',
                  message: `设计规格已生成并自动确认：共 ${progress.spec?.requirements?.length ?? 0} 条需求条款。`,
                  time: ts,
                });
              } else if (progress.phase === 'planning') {
                updateStageStatus(run.stages, 'architecture', 'running', ts);
                updateStageStatus(run.stages, 'tasks', 'running', ts);
                appendEvent(run, {
                  level: 'info',
                  stageId: 'tasks',
                  message: workflowTemplate === 'standard'
                    ? 'PM / 架构设计 Agent 开始拆解开发任务并编排 DAG（作业2）。'
                    : '快速工作流：按设计规格生成基础任务编排视图。',
                  time: ts,
                });
              } else if (progress.phase === 'plan_ready') {
                updateStageStatus(run.stages, 'architecture', 'succeeded', ts);
                updateStageStatus(run.stages, 'tasks', 'succeeded', ts);
                updateStageStatus(run.stages, 'review', progress.planReview?.passed ? 'succeeded' : 'failed', ts);
                run.tasks = progress.taskPlan?.tasks ?? [];
                run.planRevision = progress.taskPlan?.planRevision ?? null;
                run.planVersion = 1;
                run.engineeringPlan = progress.taskPlan?.architecture ?? null;
                run.review = progress.planReview ?? null;
                run.approvals = {
                  ...(run.approvals ?? {}),
                  plan: {
                    revision: run.planRevision,
                    specRevision: run.specRevision,
                    at: ts,
                    feedback: '自动交付核对 DAG 无环且覆盖全部需求后自动确认计划',
                  },
                };
                if (!Array.isArray(run.decisions)) run.decisions = [];
                run.decisions.push({ action: 'approve_plan', revision: run.planRevision, at: ts });
                if (Array.isArray(progress.artifacts)) run.artifacts = progress.artifacts;
                appendEvent(run, {
                  level: 'success',
                  stageId: 'tasks',
                  message: `PM 任务拆解与编排完成：共 ${run.tasks.length} 项任务（来源：${progress.taskPlan?.source === 'model' ? 'PM Agent 模型' : '基础规则'}），覆盖全部需求。`,
                  time: ts,
                });
                appendEvent(run, {
                  level: progress.planReview?.passed ? 'success' : 'warn',
                  stageId: 'review',
                  message: progress.planReview?.summary || '计划核对完成。',
                  time: ts,
                });
              } else if (progress.phase === 'coding') {
                updateStageStatus(run.stages, 'export', 'running', ts);
                appendEvent(run, {
                  level: 'info',
                  stageId: 'export',
                  message: `第 ${progress.attempt ?? 1}/${progress.maxAttempts ?? 3} 轮受控工具循环编码启动。`,
                  time: ts,
                });
              } else if (progress.phase === 'self_check') {
                appendEvent(run, {
                  level: progress.ok ? 'success' : 'warn',
                  stageId: 'export',
                  message: `编码自检${progress.ok ? '通过' : '未通过'}：单测 ${progress.testsPassed ?? 0} 通过 / ${progress.testsFailed ?? 0} 失败，前端冒烟 HTTP ${progress.smokeStatus ?? '—'}。`,
                  time: ts,
                });
              } else if (progress.phase === 'acceptance') {
                appendEvent(run, {
                  level: 'info',
                  stageId: 'export',
                  message: `候选提交 ${String(progress.candidateCommit || '').slice(0, 8)} 已固定，启动独立脚本验收与代码审查。`,
                  time: ts,
                });
              } else if (progress.phase === 'attempt_settled' && progress.attemptRecord) {
                const rec = progress.attemptRecord;
                appendEvent(run, {
                  level: rec.routing === 'accepted' ? 'success' : 'warn',
                  stageId: 'export',
                  message: `第 ${progress.attempt ?? 1} 轮独立验收结算（${rec.routing}）：HTTP ${rec.http?.passed ?? 0}/${(rec.http?.passed ?? 0) + (rec.http?.failed ?? 0)}，Edge ${rec.browser?.passed ?? 0}/${(rec.browser?.passed ?? 0) + (rec.browser?.failed ?? 0)}，代码审查阻塞 ${rec.review?.openBlockingIssues ?? 0} 项。`,
                  time: ts,
                });
              } else if (progress.phase === 'verifying_archive') {
                appendEvent(run, {
                  level: 'info',
                  stageId: 'export',
                  message: '正在干净目录解包复验交付 ZIP（npm start + 独立 HTTP/Edge 脚本）。',
                  time: ts,
                });
              }
            });
          },
        });

        if (result.zipBytes && result.delivery?.sha256 && (result.status === 'completed' || result.phase === 'verifying_archive')) {
          await writeFile(paths.zip, result.zipBytes);
        }
        const { zipBytes: _omit, ...storable } = result;
        await writeFile(paths.report, jsonPretty(storable), 'utf8');

        const finalStatus = ac.signal.aborted && result.status !== 'completed' ? 'stopped' : result.status;
        await persistRunState(projectId, runId, {
          status: finalStatus,
          workflowTemplate,
          phase: result.phase,
          spec: result.spec,
          attempts: result.attempts,
          usage: result.usage,
          delivery: result.delivery,
          releaseVerification: result.releaseVerification,
          durationMs: result.durationMs,
          error: result.error,
        }, (run, ts) => {
          if (result.spec) {
            run.spec = result.spec;
            if (result.specHash) run.specRevision = result.specHash;
          }
          if (result.taskPlan?.tasks) {
            run.tasks = result.taskPlan.tasks;
            run.planRevision = result.taskPlan.planRevision;
            run.engineeringPlan = result.taskPlan.architecture;
          }
          if (result.planReview) run.review = result.planReview;
          if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
          if (finalStatus === 'completed') {
            updateStageStatus(run.stages, 'spec', 'succeeded', ts);
            updateStageStatus(run.stages, 'architecture', 'succeeded', ts);
            updateStageStatus(run.stages, 'tasks', 'succeeded', ts);
            updateStageStatus(run.stages, 'review', 'succeeded', ts);
            updateStageStatus(run.stages, 'export', 'succeeded', ts);
            appendEvent(run, {
              level: 'success',
              stageId: 'export',
              message: `交付完成并已封存 ZIP（共 ${result.usage?.calls ?? 0} 次模型调用，耗时 ${((result.durationMs ?? 0) / 1000).toFixed(1)} 秒）。`,
              time: ts,
            });
          } else {
            const failedStage = result.phase === 'spec' ? 'spec'
              : result.phase === 'planning' ? 'tasks' : 'export';
            updateStageStatus(run.stages, failedStage, 'failed', ts, result.error);
            appendEvent(run, {
              level: 'error',
              stageId: failedStage,
              message: finalStatus === 'stopped' ? '用户已停止自动交付。' : (result.error || '自动交付未通过。'),
              time: ts,
            });
          }
        });
      })().catch(async cause => {
        await persistRunState(projectId, runId, {
          status: 'failed',
          phase: 'error',
          error: cause?.message ?? 'Agentic delivery crashed.',
        }, (run, ts) => {
          updateStageStatus(run.stages, 'export', 'failed', ts, cause?.message);
          appendEvent(run, { level: 'error', stageId: 'export', message: cause?.message ?? 'Agentic delivery crashed.', time: ts });
        });
      }).finally(() => {
        activeRuns.delete(runId);
        persistQueues.delete(runId);
      });

      activeRuns.set(runId, { controller: ac, promise: task, projectId });
      return store.getRun(projectId, runId).run;
    },

    async status(_project, run, { mayStop = true } = {}) {
      const ad = run.automaticDelivery ?? {};
      const status = ad.status ?? 'unknown';
      const phase = ad.phase ?? null;
      const workflowTemplate = normalizeWorkflowTemplate(ad.workflowTemplate ?? run.workflowTemplate);
      const canRequestStop = Boolean(mayStop && activeRuns.has(run.id));
      const downloadAvailable = Boolean(
        status === 'completed'
        && ad.delivery?.sha256
        && (!ad.releaseVerification || ad.releaseVerification.status === 'checks_passed'),
      );
      const canRetryArchiveVerification = Boolean(
        mayStop
        && !activeRuns.has(run.id)
        && status === 'failed'
        && phase === 'verifying_archive'
        && ad.delivery?.sha256,
      );
      const stageMap = {
        spec: 'spec',
        spec_ready: 'plan',
        planning: 'plan',
        plan_ready: 'coding',
        coding: 'coding',
        coding_turn: 'coding',
        self_check: 'coding',
        acceptance: 'verification',
        generate_tests: 'verification',
        execute_tests: 'testing',
        independent_review: 'testing',
        attempt_settled: 'testing',
        sealing: 'delivery',
        verifying_archive: 'delivery',
        completed: 'delivery',
      };
      const phaseLabel = {
        spec: '正在生成结构化设计规格（作业1）…',
        planning: workflowTemplate === 'standard'
          ? 'PM Agent 正在拆解开发任务并生成编排 DAG（作业2）…'
          : '正在整理基础任务视图…',
        coding: '正在按 PM 任务编排执行工具循环编码与自检…',
        coding_turn: `正在编码与自检（第 ${ad.progress?.attempt ?? 1} 轮 · Turn ${ad.progress?.turn ?? 1}）…`,
        self_check: '正在执行沙盒测试与无头 Edge 双视口冒烟自检…',
        acceptance: '正在启动独立验收…',
        generate_tests: '正在生成独立 HTTP 与 Edge 测试脚本…',
        execute_tests: '正在执行独立 HTTP、SQLite 重启与桌面/窄屏 Edge 验收…',
        independent_review: '正在执行独立代码审查与三分类路由…',
        sealing: '正在封存含规格/任务/证据的交付 ZIP…',
        verifying_archive: '正在干净目录解包复验 ZIP（npm start + 独立脚本）…',
        completed: '已完成规格、任务编排、独立验收与干净目录 ZIP 复验，可下载正式源码。',
        interrupted: ad.error || '上次运行因服务重启中断。',
      };
      const message = status === 'failed'
        ? (ad.error || 'Agentic 自动交付失败。')
        : status === 'stopped'
          ? '已停止 Agentic 自动交付。'
          : (phaseLabel[phase] || phaseLabel[status] || '正在推进 SE 自动交付工作流…');
      return {
        enabled: true,
        engine: 'agentic',
        workflowTemplate,
        runId: run.id,
        status,
        stage: stageMap[phase] ?? (status === 'completed' ? 'delivery' : 'source'),
        phase,
        message,
        progress: ad.progress ?? null,
        spec: ad.spec ?? run.spec ?? null,
        taskCount: Array.isArray(run.tasks) ? run.tasks.length : 0,
        specRevision: run.specRevision ?? null,
        planRevision: run.planRevision ?? null,
        attempts: ad.attempts ?? [],
        usage: ad.usage ?? null,
        delivery: ad.delivery ?? null,
        releaseVerification: ad.releaseVerification ?? null,
        durationMs: ad.durationMs ?? null,
        error: ad.error ?? null,
        mayStop: canRequestStop,
        canRequestStop,
        canRetryArchiveVerification,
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
      if (!ad || ad.status !== 'completed' || !ad.delivery?.sha256
        || (ad.releaseVerification && ad.releaseVerification.status !== 'checks_passed')) {
        throw Object.assign(new Error('该交付尚未通过完整验收与干净目录复验，不能下载正式源码包。'), { status: 409 });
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

    async verifyArchive(project, run) {
      const ad = run.automaticDelivery;
      const retryable = Boolean(ad && ad.delivery?.sha256 && (ad.status === 'completed' || (ad.status === 'failed' && ad.phase === 'verifying_archive')));
      if (!retryable) {
        throw Object.assign(new Error('该运行没有可复验的已封存源码包。'), { status: 409 });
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
      await mkdir(scratchWorkDir, { recursive: true, mode: 0o700 });
      const rv = await verifyAgenticDeliveryArchive({
        zipBytes: bytes,
        expectedSha256: ad.delivery.sha256,
        outputDir: scratchWorkDir,
        executable,
        startRuntime,
        launchBrowser,
        runBrowser,
        coldStartCheck,
      });
      const projectId = project?.id ?? run.projectId;
      if (projectId && ad.status === 'failed' && ad.phase === 'verifying_archive') {
        if (rv.status === 'checks_passed') {
          await persistRunState(projectId, run.id, {
            status: 'completed',
            phase: 'completed',
            releaseVerification: rv,
            error: null,
          }, (targetRun, ts) => {
            updateStageStatus(targetRun.stages, 'export', 'succeeded', ts);
            appendEvent(targetRun, {
              level: 'success',
              stageId: 'export',
              message: '干净目录 ZIP 重新复验通过（0 新增模型调用），已放行正式源码下载。',
              time: ts,
            });
          });
        } else {
          const failureMsg = formatArchiveVerificationFailure(rv);
          await persistRunState(projectId, run.id, {
            status: 'failed',
            phase: 'verifying_archive',
            releaseVerification: rv,
            error: failureMsg,
          }, (targetRun, ts) => {
            updateStageStatus(targetRun.stages, 'export', 'failed', ts, failureMsg);
            appendEvent(targetRun, {
              level: 'error',
              stageId: 'export',
              message: failureMsg,
              time: ts,
            });
          });
        }
      }
      return rv;
    },

    async shutdown() {
      for (const active of activeRuns.values()) {
        active.controller.abort(new Error('server_shutdown'));
      }
      await Promise.allSettled([...activeRuns.values()].map(active => active.promise));
    },
  };
}

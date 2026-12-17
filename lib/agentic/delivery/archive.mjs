import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { readWebArchiveEntries } from '../../runtime/web-archive.mjs';
import { getTrustedWebShellVariants, getWebShellFiles, installWebShell, validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { convertLfToCrlf, matchTrustedWebShell, normalizeLineEndingsToLf } from '../../runtime/web-shell-variants.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { createZip } from '../../core/zip.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { invalidMetricOutputs } from '../display-integrity.mjs';
import { observeSessionReads } from '../session-observer.mjs';
import { ACCEPTANCE_POLICY_HASH, PREVIOUS_POLICY_HASH, V8_POLICY_HASH } from '../acceptance/validation.mjs';
import { playwrightSupportFiles } from '../acceptance/playwright-native.mjs';
import { runAcceptanceSuiteOnWorkspace } from '../acceptance/runner.mjs';
import { resolveProjectProfile } from '../../stacks/registry.mjs';
import {
  MULTISTACK_ARCHIVE_FORMAT,
  sealMultiStackDeliveryArchive,
  verifyMultiStackDeliveryArchive,
} from './multi-stack-archive.mjs';

const SHA256 = /^[a-f0-9]{64}$/u;
const SHA1 = /^[a-f0-9]{40}$/u;
const MANIFEST_PATH = 'delivery/manifest.json';
const HTTP_TEST_ARCHIVE_PATH = 'delivery/acceptance/http.test.mjs';
const BROWSER_TEST_ARCHIVE_PATH = 'delivery/acceptance/browser.test.mjs';
const EVIDENCE_ARCHIVE_PATH = 'delivery/evidence-index.md';
const FIXTURES_ARCHIVE_PATH = 'delivery/acceptance/fixtures.mjs';
const LEGACY_V6_FIXTURE_HASH = 'e472c0b37da6c2aff84dd466dcec3f0e02412f591ae0fc7440cbfadd5b7ec32b';
// Only the LF and interpolated-CRLF fixtures from the v8 controller.
const V8_FIXTURES = new Set([
  'f33e58b2bf313cebd4c837c883fe20804d20e2cac69e1f2da722024b5e203adb',
  'a3996355c7e8951ad98ddc970c242529254425d8b52ac37f4de6aa37df36ca68',
]);
const ORIGINAL_FIXTURES = new Set([
  // v9 readDelivery before the source-bound HTTP receipt (mixed Windows and LF).
  'e442f8547d563bd03f6e74177a0557c003079af4ceb704f633e02f1d8faeddc8',
  '2b002c1645be7f0650c503be5dbc0f6033392321be61d7171180d8b074e87ac1',
  // Original v9, prior to the optional readDelivery fixture (mixed Windows and LF).
  '519f58bc0f1a1335ec39b02cddf25765a5fd654baee38cbef4dd593b8e81322c',
  '145d2003b06b43579e553037cc726685511d8f2d37b3835522c3c60c52b72196',
  '1f8921ace8ea356ce90f6ce6ddeac4942ce96c1ce3b00077633a932f1bff67f7',
  '93289b4c0232d066cd9063a395f9456f493514de7c5b4a57ae0417d724f7119c',
]);
export const GENERATED_DELIVERY_DOC_PATHS = new Set([
  'docs/DELIVERY-SUMMARY.md',
  'docs/appendix-requirements-design.md',
  'docs/appendix-verification-rtm.md',
  'docs/appendix-review-metrics.md',
  'docs/rtm-matrix.md',
  'docs/integration-test-report.md',
  'docs/psp-postmortem.md',
]);

/**
 * Shared classifier distinguishing platform-generated delivery reports/manifests
 * from candidate application source files across sealing, verification, iteration, and preview.
 * @param {string} entryPath
 */
export function isPlatformDeliveryFile(entryPath) {
  const clean = String(entryPath ?? '').trim();
  return clean.startsWith('delivery/') || GENERATED_DELIVERY_DOC_PATHS.has(clean);
}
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

function spawnColdStartLauncher(workspace, executable, env) {
  const isWin = process.platform === 'win32';
  const nodeBinDir = path.dirname(process.execPath);
  const childEnv = {
    ...env,
    ...(isWin ? {} : { PATH: `${nodeBinDir}${path.delimiter}${env.PATH || ''}` }),
    EXECUTION_SANDBOX_EXE: executable,
  };
  if (isWin) {
    const cmd = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const child = spawn(cmd, ['/d', '/s', '/c', 'npm start'], {
      cwd: workspace,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { child, cmd, isWin };
  }
  const npmBin = path.join(nodeBinDir, 'npm');
  const cmd = existsSync(npmBin) ? npmBin : 'npm';
  const child = spawn(cmd, ['start'], {
    cwd: workspace,
    env: childEnv,
    shell: false,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, cmd, isWin };
}

async function forceKillLauncher({ child, cmd, isWin, env }) {
  if (isWin) {
    await runProcess(path.join(path.dirname(cmd), 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      env,
      timeoutMs: 3000,
      maxOutputBytes: 4096,
    }).catch(() => {});
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

export async function coldStartArchive(workspace, executable, signal) {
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
  const launcher = spawnColdStartLauncher(workspace, executable, env);
  const { child } = launcher;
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

  async function probeLauncher() {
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
  }

  async function stopLauncher() {
    if (!exit) child.stdin.end('STOP\n');
    await waitForExit(done, 7000);
    if (!exit && child.pid) {
      result.forced = true;
      await forceKillLauncher({ ...launcher, env });
      await waitForExit(done, 3000);
    }
    if (!exit) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    }
  }

  async function checkLauncherExit() {
    result.exitCode = exit?.exitCode ?? null;
    result.stopAcknowledged = /^STOP_CONFIRMED\r?$/mu.test(stdout);
    result.portClosed = port !== null && await probeClosed(port);
    result.terminationConfirmed = Boolean(exit && ((result.stopAcknowledged && result.portClosed) || !child.pid));
    result.passed = Boolean(result.started && !result.forced && result.terminationConfirmed && result.exitCode === 0);
    if (!result.passed && !result.error) {
      result.error = exit?.spawnError || 'Protected launcher did not complete clean startup and STOP confirmation.';
    }
  }

  try {
    await probeLauncher();
  } catch {
    result.error = signal?.aborted ? 'Cold start cancelled or timed out.' : 'Failed to probe cold-started server.';
  } finally {
    await stopLauncher();
    await checkLauncherExit();
  }
  return result;
}

const documentPaths = {
  deliverySummaryMarkdown: 'docs/DELIVERY-SUMMARY.md',
  appendixRequirementsDesignMarkdown: 'docs/appendix-requirements-design.md',
  appendixVerificationRtmMarkdown: 'docs/appendix-verification-rtm.md',
  appendixReviewMetricsMarkdown: 'docs/appendix-review-metrics.md',
  meetingMinutesMarkdown: 'delivery/meeting-minutes.md',
  prdMarkdown: 'delivery/prd.md',
  requirementsSpecJson: 'delivery/srs.json',
  designBaseJson: 'delivery/design-base.json',
  specMarkdown: 'delivery/spec.md',
  architectureMarkdown: 'delivery/architecture.md',
  tasksMarkdown: 'delivery/task.md',
  scheduleMarkdown: 'delivery/schedule-plan.md',
  designReviewMarkdown: 'delivery/design-review-report.md',
  testPlanMarkdown: 'delivery/test-plan.md',
  riskRegisterMarkdown: 'delivery/risk-register.md',
  reviewReportMarkdown: 'delivery/review-report.md',
  rtmMarkdown: 'docs/rtm-matrix.md',
  integrationTestReportMarkdown: 'docs/integration-test-report.md',
  pspPostmortemMarkdown: 'docs/psp-postmortem.md',
};

const APPENDIX_ZIP_SPECS = Object.freeze({
  appendixRequirementsDesignMarkdown: {
    heading: '附录 A · 需求基线、架构与前置设计评审（交付包索引）',
    parts: [
      ['prdMarkdown', '多角色会议 PRD 基线', '../delivery/prd.md'],
      ['specMarkdown', '设计规格说明书', '../delivery/spec.md'],
      ['architectureMarkdown', '系统架构设计', '../delivery/architecture.md'],
      ['tasksMarkdown', 'PM 任务拆解清单', '../delivery/task.md'],
      ['designReviewMarkdown', '前置设计评审报告', '../delivery/design-review-report.md'],
      ['riskRegisterMarkdown', 'RMMM 风险登记册', '../delivery/risk-register.md'],
    ],
  },
  appendixVerificationRtmMarkdown: {
    heading: '附录 B · 需求追踪矩阵与四层验收明细（交付包索引）',
    parts: [
      ['rtmMarkdown', '全链路需求追踪矩阵（RTM）', './rtm-matrix.md'],
      ['integrationTestReportMarkdown', '集成测试报告（4 层验收）', './integration-test-report.md'],
    ],
  },
  appendixReviewMetricsMarkdown: {
    heading: '附录 C · 独立代码审查与 PSP 过程度量（交付包索引）',
    parts: [
      ['reviewReportMarkdown', '独立代码审查报告', '../delivery/review-report.md'],
      ['pspPostmortemMarkdown', 'PSP 过程度量与 Postmortem 复盘', './psp-postmortem.md'],
    ],
  },
});

function extractUniqueTelemetryTail(markdown) {
  const marker = '## 上下文预算与 Token 治理遥测';
  const idx = String(markdown || '').indexOf(marker);
  return idx >= 0 ? String(markdown).slice(idx).trim() : '';
}

function buildCompactArchiveAppendix(key, rawAppendix, options) {
  const spec = APPENDIX_ZIP_SPECS[key];
  if (!spec) return rawAppendix;
  const present = spec.parts.filter(([optKey]) => typeof options[optKey] === 'string' && options[optKey].trim());
  if (!present.length) return rawAppendix;
  const title = options.spec?.title || 'Web 应用';
  const lines = [
    `# ${spec.heading}：${title}`,
    '',
    '> 为避免交付包内重复打包同一份完整正文，本附录以索引方式指向同包内的权威文档正文（含字节数与 SHA-256 校验摘要）。',
    '',
    '| 文档 | 包内路径 | 大小 | SHA-256（前 12 位） |',
    '| --- | --- | --- | --- |',
  ];
  for (const [optKey, label, relPath] of present) {
    const content = options[optKey];
    const bytes = Buffer.byteLength(content, 'utf8');
    lines.push(`| ${label} | [${relPath}](${relPath}) | ${bytes} B | \`${hash(content).slice(0, 12)}\` |`);
  }
  const telemetryTail = key === 'appendixReviewMetricsMarkdown' ? extractUniqueTelemetryTail(rawAppendix) : '';
  if (telemetryTail) lines.push('', telemetryTail);
  lines.push('');
  return lines.join('\n');
}

function deliveryDocuments(options) {
  return Object.entries(documentPaths)
    .filter(([key]) => options[key])
    .map(([key, filePath]) => ({
      path: filePath,
      content: buildCompactArchiveAppendix(key, options[key], options),
    }));
}

function summarizeAcceptance(acceptance, candidateCommit, sourceHash) {
  return jsonPretty({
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
      titles: acceptance.scripts.browserTitles,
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

}

function canonicalSupportFiles() {
  return playwrightSupportFiles.map(file => ({
    path: file.path,
    content: normalizeLineEndingsToLf(file.content),
  }));
}

function assertSealableCandidate(sourceHash, candidateCommit, acceptance) {
  if (sourceHash !== acceptance?.sourceHash || candidateCommit !== acceptance?.candidateCommit) {
    throw new Error('Cannot seal delivery ZIP: candidate sourceHash or commit does not match accepted result.');
  }
  if (acceptance.status !== 'passed' || acceptance.routing !== 'accepted' || acceptance.review?.openBlockingIssues !== 0) {
    throw new Error('Cannot seal delivery ZIP: candidate has not passed independent acceptance and review.');
  }
}

export async function sealAgenticDeliveryArchive(options = {}) {
  const { projectId, runId, requirements, spec, taskPlan, files, candidateCommit, acceptance } = options;
  const profile = options.appProfile ? resolveProjectProfile(options.appProfile) : null;
  if (profile && !profile.isLegacyNodeWeb) {
    return sealMultiStackDeliveryArchive({
      options,
      profile,
      documents: deliveryDocuments(options),
      acceptanceSummary: summarizeAcceptance(acceptance, candidateCommit, acceptance?.sourceHash),
      policyHash: ACCEPTANCE_POLICY_HASH,
    });
  }
  const sources = validateWebDeliverySources(files);
  const sourceHash = computeSourceHash(sources);
  assertSealableCandidate(sourceHash, candidateCommit, acceptance);
  const shell = await getWebShellFiles();
  const shellHash = hash(JSON.stringify(shell));
  const requirementHash = hash(requirements);
  const specText = jsonPretty(spec);
  const acceptanceSummary = summarizeAcceptance(acceptance, candidateCommit, sourceHash);
  const payload = [
    ...sources,
    ...shell,
    ...deliveryDocuments(options),
    { path: 'delivery/requirements.md', content: requirements },
    { path: 'delivery/spec.json', content: specText },
    ...(taskPlan?.tasks ? [{ path: 'delivery/tasks.json', content: jsonPretty({ architecture: taskPlan.architecture, tasks: taskPlan.tasks, schedule: taskPlan.schedule ?? null }) }] : []),
    { path: HTTP_TEST_ARCHIVE_PATH, content: acceptance.scripts.httpTestCode },
    { path: BROWSER_TEST_ARCHIVE_PATH, content: acceptance.scripts.browserTestCode },
    ...(acceptance.execution.browserSuite.runner === 'playwright-test' ? canonicalSupportFiles() : []),
    { path: EVIDENCE_ARCHIVE_PATH, content: acceptance.evidenceIndex },
    { path: 'delivery/acceptance.json', content: acceptanceSummary },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = {
    format: 'taskflow-agentic-delivery-v1',
    projectId,
    runId,
    ...(options.appProfile ? { appProfile: options.appProfile } : {}),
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

function firstFailureMessage(failure) {
  return failure?.message ? String(failure.message).split('\n')[0].slice(0, 120) : '';
}

function appendSuiteFailures(rv, reasons) {
  if (rv.http && rv.http.ok === false) {
    const first = rv.http.failures?.[0];
    reasons.push(`HTTP 验收失败（${rv.http.failed ?? 1} 项${first?.name ? `：${first.name}` : ''}）`);
  }
  if (rv.browserSuite && rv.browserSuite.ok === false) {
    const first = rv.browserSuite.failures?.[0];
    const msg = firstFailureMessage(first);
    reasons.push(`Edge 浏览器复验失败（${first?.name || `${rv.browserSuite.failed ?? 1} 项`}${msg ? `：${msg}` : ''}）`);
  }
}

export function formatArchiveVerificationFailure(rv) {
  if (!rv || typeof rv !== 'object') {
    return '干净目录 ZIP 复验未通过，请点击「重新复验 ZIP」再次检查。';
  }
  const reasons = [];
  if (rv.coldStart && rv.coldStart.passed === false) {
    reasons.push(`冷启动 npm start 未通过（${rv.coldStart.error || `HTTP ${rv.coldStart.httpStatus ?? '未知'}`}）`);
  }
  appendSuiteFailures(rv, reasons);
  if (rv.sourceUnchanged === false) reasons.push('复验期间源码发生非预期变更');
  if (rv.terminationConfirmed === false) reasons.push('复验子进程未确认干净退出');
  const detail = reasons.length ? reasons.join('；') : (rv.error || '复验检查未全部通过');
  return `干净目录 ZIP 复验未通过：${detail}。前面编码、独立验收与审查均已通过，可直接点击「重新复验 ZIP」重试（不产生新增模型调用）。`;
}

function hasValidManifestBindings(manifest) {
  const isLegacy = manifest?.format === 'taskflow-agentic-delivery-v1';
  const isMultiStack = manifest?.format === MULTISTACK_ARCHIVE_FORMAT;
  return (isLegacy || isMultiStack)
    && SHA1.test(manifest.candidateCommit ?? '')
    && SHA256.test(manifest.sourceHash ?? '')
    && (isMultiStack || SHA256.test(manifest.shellHash ?? ''))
    && (manifest.policyHash === undefined || SHA256.test(manifest.policyHash))
    && Array.isArray(manifest.files);
}

function matchesManifestEntry(entry, item) {
  if (!entry || !SHA256.test(item.sha256 ?? '')) return false;
  if (entry.sha256 !== item.sha256 || hash(entry.content) !== item.sha256) return false;
  return item.bytes === undefined || (Number.isSafeInteger(item.bytes) && entry.bytes === item.bytes);
}

function validateManifestFileItem(item, entries, seen) {
  const validPath = typeof item?.path === 'string' && item.path.length > 0 && item.path !== MANIFEST_PATH;
  if (!validPath || seen.has(item.path)) {
    throw new Error(`Delivery manifest file entry is invalid or duplicated: ${item?.path ?? ''}.`);
  }
  seen.add(item.path);
  if (!matchesManifestEntry(entries.get(item.path), item)) {
    throw new Error(`Archive integrity mismatch for ${item.path}.`);
  }
}

function checkedManifest(entries) {
  let manifest;
  try {
    manifest = JSON.parse(entries.get(MANIFEST_PATH)?.content ?? '');
  } catch {
    throw new Error('Delivery ZIP is missing a valid delivery/manifest.json.');
  }
  if (!hasValidManifestBindings(manifest)) {
    throw new Error('Delivery manifest format or bindings are invalid.');
  }

  const seen = new Set();
  for (const item of manifest.files) {
    validateManifestFileItem(item, entries, seen);
  }
  if (seen.size !== entries.size - 1) {
    throw new Error('Delivery ZIP contains files not listed in delivery/manifest.json.');
  }
  return manifest;
}

async function verifiedSources(entries, manifest) {
  const variants = await getTrustedWebShellVariants();
  const matchedShell = matchTrustedWebShell(entries, manifest.shellHash, variants);
  if (!matchedShell) {
    throw new Error('Archive protected web shell does not match trusted platform shell.');
  }
  const shellPaths = new Set(matchedShell.files.map(file => file.path));
  const candidateFiles = validateWebDeliverySources(
    [...entries]
      .filter(([name]) => !isPlatformDeliveryFile(name) && !shellPaths.has(name))
      .map(([name, file]) => ({ path: name, content: file.content })),
  );
  if (computeSourceHash(candidateFiles) !== manifest.sourceHash) {
    throw new Error('Archive candidate sources do not match manifest sourceHash.');
  }
  return { candidateFiles, matchedShell };
}

function trustedSupportVariants(file) {
  const canonical = normalizeLineEndingsToLf(file.content);
  if (file.path !== FIXTURES_ARCHIVE_PATH) {
    return [canonical];
  }
  const observerLf = normalizeLineEndingsToLf(observeSessionReads.toString());
  const metricsLf = normalizeLineEndingsToLf(invalidMetricOutputs.toString());
  const legacyWindows = canonical
    .replace(observerLf, convertLfToCrlf(observerLf))
    .replace(metricsLf, convertLfToCrlf(metricsLf));
  return legacyWindows === canonical ? [canonical] : [canonical, legacyWindows];
}

// Only exact trusted support file variants (canonical LF, known historical
// Windows autocrlf interpolated functions, or the unmodified v6 fixture under
// PREVIOUS_POLICY_HASH) are accepted. Always execute the current host fixture,
// never ZIP JS in place of the protected fixture. A changed config is rejected.
function trustedSupportFile(entries, manifest, file) {
  const entry = entries.get(file.path);
  if (!entry) return false;
  for (const candidate of trustedSupportVariants(file)) {
    if (entry.content === candidate && entry.bytes === Buffer.byteLength(candidate, 'utf8') && entry.sha256 === hash(candidate)) {
      return true;
    }
  }
  if (file.path !== FIXTURES_ARCHIVE_PATH || entry.sha256 !== hash(entry.content)) return false;
  if (manifest.policyHash === PREVIOUS_POLICY_HASH) return entry.sha256 === LEGACY_V6_FIXTURE_HASH;
  if (manifest.policyHash === V8_POLICY_HASH) return V8_FIXTURES.has(entry.sha256);
  return manifest.policyHash === ACCEPTANCE_POLICY_HASH && ORIGINAL_FIXTURES.has(entry.sha256);
}

function verifiedScripts(entries, manifest, runBrowser) {
  const httpTestCode = entries.get(HTTP_TEST_ARCHIVE_PATH)?.content ?? '';
  const browserTestCode = entries.get(BROWSER_TEST_ARCHIVE_PATH)?.content ?? '';
  if (runBrowser && playwrightSupportFiles.some(file => !trustedSupportFile(entries, manifest, file))) {
    throw new Error('This ZIP lacks the matching native Playwright fixtures. Regenerate browser acceptance for this revision.');
  }
  if (hash(httpTestCode) !== manifest.httpTestHash || hash(browserTestCode) !== manifest.browserTestHash) {
    throw new Error('Archived acceptance scripts do not match manifest hashes.');
  }
  const summary = JSON.parse(entries.get('delivery/acceptance.json').content);
  const recorded = runBrowser ? summary.browser : null;
  const browserTitles = recorded?.titles ?? [...new Set((recorded?.cases ?? []).sort((a, b) => a.line - b.line).map(c => c.title))];
  return { httpTestCode, browserTestCode, browserTitles, replayCases: summary.http?.cases };
}

function passesAllChecks(coldStart, suite) {
  return Boolean(coldStart.passed && suite.allPassed && suite.terminationConfirmed && suite.sourceUnchanged);
}

async function runArchiveColdStart(workspace, executable, coldStartCheck, signal) {
  if (!coldStartCheck) return { command: 'npm start', skipped: true, passed: true, terminationConfirmed: true };
  const checkStart = typeof coldStartCheck === 'function' ? coldStartCheck : coldStartArchive;
  return checkStart(workspace, executable, signal);
}

/**
 * Clean-directory independent re-verification of a sealed agentic delivery ZIP.
 * Unpacks to a brand-new temp folder, checks all hashes + shell integrity,
 * cold-starts `npm start` (when MXC executable is set), and re-runs the frozen
 * independent HTTP + Desktop Edge acceptance test scripts.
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
  timeoutMs,
} = {}) {
  const startedAt = Date.now();
  const { archiveHash, entries } = readWebArchiveEntries(zipBytes);
  if (expectedSha256 && archiveHash !== expectedSha256) {
    throw new Error('Archive SHA-256 does not match expected delivery digest.');
  }

  const manifest = checkedManifest(entries);
  if (manifest.format === MULTISTACK_ARCHIVE_FORMAT) {
    return verifyMultiStackDeliveryArchive({
      entries, archiveHash, manifest, outputDir, isPlatformDeliveryFile,
      startRuntime: startRuntime === startWebRuntime ? null : startRuntime,
      policyHash: ACCEPTANCE_POLICY_HASH, signal, startedAt,
    });
  }
  const { candidateFiles, matchedShell } = await verifiedSources(entries, manifest);
  const scripts = verifiedScripts(entries, manifest, runBrowser);

  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const canonicalOut = await realpath(outputDir);
  const unpackDir = await mkdtemp(path.join(canonicalOut, 'agentic-archive-verify-'));
  const workspace = path.join(unpackDir, 'project');

  try {
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: candidateFiles });
    await verifyWebShell({ workspace });
    const coldStart = await runArchiveColdStart(workspace, executable, coldStartCheck, signal);
    await verifyWebShell({ workspace });

    const suite = await runAcceptanceSuiteOnWorkspace({
      workspace, ...scripts, executable, startRuntime,
      ...(launchBrowser ? { launchBrowser } : {}),
      runBrowser, timeoutMs, signal,
    });
    const sourceUnchanged = Boolean(suite.sourceUnchanged && suite.sourceHash === manifest.sourceHash);
    const passed = passesAllChecks(coldStart, { ...suite, sourceUnchanged });
    return {
      status: passed ? 'checks_passed' : 'checks_failed',
      archiveHash,
      candidateCommit: manifest.candidateCommit,
      sourceHash: manifest.sourceHash,
      fileCount: entries.size,
      archivePolicyHash: manifest.policyHash,
      verificationPolicyHash: ACCEPTANCE_POLICY_HASH,
      shellVariant: matchedShell.id,
      coldStart,
      http: suite.http,
      browserSuite: suite.browserSuite,
      browser: suite.browser,
      processes: suite.processes,
      sourceUnchanged,
      terminationConfirmed: Boolean(coldStart.terminationConfirmed && suite.terminationConfirmed),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await rm(unpackDir, { recursive: true, force: true }).catch(() => {});
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'acorn';
import { replaceFileAtomically } from './atomic-file.mjs';
import { minimalEnv, runProcess } from './managed-process.mjs';
import { createWindowsSandbox } from './windows-sandbox.mjs';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from './project-files.mjs';
import { getWebShellFiles, installWebShell, verifyWebShell } from './web-delivery.mjs';
import { assertCompiledManifest, compiledManifestDefinition, isTaskCompiledManifest, canonicalJSON } from './verification-contract.mjs';
import { verificationArtifactPaths } from './verification-artifacts.mjs';
import { runHttpScenarios } from './http-scenarios.mjs';
import { runBrowserScenarios } from './browser-scenarios.mjs';
import { browserScenarioChecks, browserScenarioExpectedProcesses, browserScenarioGroups, browserScenarioPolicyHash, copyBrowserScenarioData } from './browser-scenario-contract.mjs';
import { scopedStartupRouteHint } from './browser-repair-diagnostics.mjs';
import { validateTaskWriteConflicts } from './task-write-validation.mjs';
import { createProjectReviewRuntimeEvidence, projectReviewPolicy, validateProjectReviewResponse, decodeProjectReviewResponseV2, getProjectReviewResponseFeedback, projectReviewEvidenceOrigin, PROJECT_REVIEW_HISTORY_LIMIT, PROJECT_REVIEW_HISTORY_VERSION } from './project-review-model.mjs';
import { approvedBrowserPercentageText, httpPageControlHint, decodeProjectCodeResponse, getProjectCodeProposalPaths, getProjectCodeTransportFailure } from './project-code-model.mjs';
import { getModelRequestEvidence } from './model-request-evidence.mjs';
import { hasCompletePlannedModelReceipt } from './planned-call-history.mjs';
import { mergePlannedReviewHistory, reconcilePlannedReviewIssues } from './planned-review-issues.mjs';
import { classifyVerificationFailure, classifyArtifactVerificationFailure, guardVerificationRework } from './verification-failure-routing.mjs';
import { verificationBehaviorResults } from './verification-behavior-witnesses.mjs';
import { resolveReviewIssueOwner } from './planned-review-ownership.mjs';
import { resolvePlannedTaskBase } from './planned-task-merge.mjs';
import { assertPlannedCheckpoint } from './planned-checkpoint.mjs';
import { previousWorkerDeliveryPolicies } from './planned-worker-delivery-policy.mjs';
import { retryReviewEvidenceHash, validTaskRepairAdvice } from './planned-retry-sources.mjs';
import { numericHttpOwner } from './planned-http-owner.mjs';
import { assertPlannedTaskSeed } from './planned-task-base.mjs';
import { assertPlannedEvolutionSeed, assertPlannedEvolutionSeedCurrent, describePlannedEvolutionSeed } from './planned-evolution-source.mjs';
import { createPlannedVerificationDataset, assertPlannedVerificationDatasetReceipt } from './planned-verification-dataset.mjs';
import { assertMigrationPlan, normalizeMigrationPlan } from './planned-migration-contract.mjs';
import { findMissingBrowserLogin } from './planned-failure-help.mjs';
import { httpTaskOwnedRouteTargets } from './verification-task-scope-inference.mjs';
import { approvedParentCardDeletion } from './planned-browser-delete-contract.mjs';
export { approvedParentCardDeletion } from './planned-browser-delete-contract.mjs';
import { diagnosePlannedNodeTests } from './planned-node-test-diagnostic.mjs';
import { verifyArtifact } from './verification-artifacts.mjs';

export const PLANNED_EXECUTION_TIMEOUT_MS = 3_600_000;
export const PLANNED_VERIFICATION_EVIDENCE_PATH = 'delivery/verification.json';

const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const sourceHash = files => hash(validateProjectFiles(files));
const need = (condition, message) => { if (!condition) throw new Error(message); };
const executionError = (code, message) => Object.assign(new Error(message), { code });
const errorCodes = new Set(['proposal_invalid', 'proposal_outside_scope', 'entrypoint_missing', 'retry_exhausted', 'verification_failed', 'unchanged_candidate', 'integration_rework_required', 'integration_mixed_rework_required', 'review_continuation_conflict', 'transport_unknown', 'credential_response', 'credential_input', 'receipt_failed', 'receipt_mismatch', 'cancelled', 'timed_out', 'browser_dependency_unavailable', 'execution_failed']);
export async function assertPlannedBrowserDependency(load = () => import('playwright-core')) {
  try {
    const { chromium } = await load();
    if (typeof chromium?.launchServer === 'function' && typeof chromium.connect === 'function') return;
  } catch { /* Report the supported recovery action without leaking loader paths. */ }
  throw executionError('browser_dependency_unavailable', '缺少可用的浏览器验收依赖，请在项目目录运行 npm ci 后重试。');
}

const safeErrorCode = error => getProjectCodeTransportFailure(error)?.code
  ?? (errorCodes.has(error?.code) ? error.code : error?.code === 'invalid_model_response' ? 'proposal_invalid' : 'execution_failed');
const baseKeys = ['projectId', 'runId', 'specRevision', 'planRevision'];
const candidateKeys = [...baseKeys, 'taskId', 'attemptId', 'candidateCommit', 'sourceHash', 'manifestHash', 'browserPolicyHash', 'reviewPolicyHash'];
const verifiedExecutions = new WeakMap(), integrationReworks = new WeakMap(), historicalEvolutionProof = new WeakMap();
const recordHash = value => hash(copyBrowserScenarioData(value, 32 * 1024 * 1024, { maxNodes: 250000 }));
const freezeData = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freezeData); Object.freeze(value); } return value; };
const stopped = item => item?.terminationConfirmed === true && item.status === 'stopped' && item.exitCode === 0 && item.sourceUnchanged === true && item.stopAcknowledged === true;
export const plannedExecutionPolicyHash = hash(['planned-web-executor.mjs', 'atomic-file.mjs', 'planned-call-history.mjs', 'planned-source.mjs', 'planned-task-base.mjs', 'planned-task-merge.mjs', 'planned-task-executor.mjs', '../public/planned-task-limits.js', 'task-store.mjs', 'planned-checkpoint.mjs', 'planned-worker-delivery-policy.mjs', 'planned-execution-service.mjs', 'planned-preview.mjs', 'planned-command-evidence.mjs', 'planner.mjs', 'project-code-model.mjs', 'project-review-model.mjs', 'project-review-module-entries.mjs', 'model-request-evidence.mjs',
  'planned-failure-help.mjs', 'verification-browser-item-text.mjs', 'verification-failure-routing.mjs', 'browser-repair-diagnostics.mjs', 'planned-review-issues.mjs', 'planned-review-ownership.mjs', 'planned-node-test-diagnostic.mjs', 'planned-retry-sources.mjs', 'planned-http-owner.mjs', 'verification-http-state-dependencies.mjs', 'codex-provider.mjs',
  'planned-browser-delete-contract.mjs', 'verification-browser-delete-repair.mjs',
  'planned-evolution-source.mjs', 'planned-verification-dataset.mjs', 'planned-dataset.mjs', 'planned-migration-contract.mjs', 'planned-migration-worker.cjs',
  'browser-scenarios.mjs', 'browser-scenario-contract.mjs', 'browser-network-diagnostics.mjs', 'verification-behavior-witnesses.mjs', 'http-scenarios.mjs', 'verification-contract.mjs', 'web-delivery.mjs', 'planned-delivery.mjs',
  'web-runtime.mjs', 'web-worker.cjs', 'web-protocol.mjs', 'windows-sandbox.mjs', 'managed-process.mjs', 'project-files.mjs'].map(name => ({ name, hash: hash(readFileSync(new URL(name, import.meta.url))) }))
  .concat({ name: 'acorn', hash: hash(readFileSync(new URL(import.meta.resolve('acorn')))) }));

async function directory(raw) {
  need(typeof raw === 'string' && path.isAbsolute(raw) && !raw.includes('\0') && path.resolve(raw) !== path.parse(raw).root, '执行目录必须是专用绝对路径。');
  const absolute = path.resolve(raw); let current = path.parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = await lstat(current), actual = await realpath(current);
    need(info.isDirectory() && !info.isSymbolicLink() && (process.platform === 'win32' ? actual.toLowerCase() === current.toLowerCase() : actual === current), '执行目录及父链不可使用链接。');
  }
  return absolute;
}

function boundHttp(test, binding, manifest) {
  return test && test.sourceHash === binding.sourceHash && test.manifestHash === manifest.manifestHash && test.policyHash === manifest.policyHash
    && [...baseKeys, 'taskId', 'attemptId', 'candidateCommit'].every(key => test.binding?.[key] === binding[key])
    && test.checks?.length === manifest.checks.length && manifest.checks.every(rule => test.checks.filter(item => item.id === rule.id).length === 1);
}
function confirmedHttp(test, binding, manifest) {
  return boundHttp(test, binding, manifest) && test.terminationConfirmed === true
    && Array.isArray(test.processes) && test.processes.length > 0 && test.processes.every(stopped)
    && (!test.artifactProcesses || Array.isArray(test.artifactProcesses) && test.artifactProcesses.every(process => process.terminationConfirmed === true));
}
function completeHttp(test, binding, manifest) {
  const suites = manifest.steps.filter(step => step.type === 'artifact' && step.artifact.kind === 'node-tests');
  return test?.status === 'passed' && confirmedHttp(test, binding, manifest) && test.checks.every(item => item.passed === true)
    && suites.every(step => test.artifactProcesses?.filter(process => process.stepId === step.id && stopped(process)).length === 1);
}
// A bridge that exits while handling a request cannot acknowledge a clean stop.
// This is evidence for repairing a new candidate only. Acceptance still needs confirmedHttp.
export function httpRequestExitDiagnostic(report, binding, manifest) {
  if (report?.status !== 'failed' || !boundHttp(report, binding, manifest) || report.terminationConfirmed !== true
    || !report.checks.some(check => check.id === 'SYS_START' && check.passed === true)
    || !report.checks.some(check => check.id === 'SYS_FINAL' && check.passed === false)
    || !Array.isArray(report.processes) || !report.processes.length || !report.processes.slice(0, -1).every(stopped)
    || report.artifactProcesses?.some(item => item.terminationConfirmed !== true)) return null;
  const exit = report.processes.at(-1);
  if (exit.status !== 'failed' || exit.stopReason !== 'unexpected_exit' || exit.errorCode !== 'unexpected_exit'
    || exit.exitCode !== 2 || exit.signal !== null || exit.terminationConfirmed !== true || exit.sourceUnchanged !== true
    || exit.stopAcknowledged !== false) return null;
  const failedIds = new Set(report.checks.filter(check => check.passed === false
    && check.actual === '请求未完成、响应无效或预算已耗尽').map(check => check.id));
  const step = manifest.steps.find(item => item.type === 'request' && item.request.assertions.some(rule => failedIds.has(rule.id)));
  if (!step || step.request.assertions.length !== failedIds.size || !step.request.assertions.every(rule => failedIds.has(rule.id))) return null;
  return { code: 'http_request_process_exit', stepId: step.id, requestId: step.request.id, method: step.request.method,
    hint: '受控应用已启动。此请求未获得有效响应，应用进程随后异常退出且已确认终止。按批准的请求检查 handle 各分支的返回值，包括状态码、字符串或 Buffer 正文，以及静态路由和资源映射的路径。' };
}
function boundBrowserReport(test, binding, manifest, policyHash) {
  const checks = browserScenarioChecks(manifest.browser);
  const expected = browserScenarioExpectedProcesses(manifest.browser);
  return test && test.manifestHash === manifest.manifestHash && test.sourceHash === binding.sourceHash && test.browserPolicyHash === policyHash
    && candidateKeys.every(key => test.binding?.[key] === binding[key]) && test.terminationConfirmed === true && test.browser?.closed === true && !!test.browser.version
    && test.checks?.length === checks.length && checks.every(rule => test.checks.filter(item => item.id === rule.id).length === 1)
    && test.processes?.length === expected.browser + expected.runtime && test.processes.filter(item => item.kind === 'browser').length === expected.browser
    && test.processes.every(item => item.kind === 'browser' ? item.terminationConfirmed === true && item.status === 'stopped' && item.exitCode === 0 : stopped(item));
}
function confirmedBrowser(test, binding, manifest) {
  return boundBrowserReport(test, binding, manifest, browserScenarioPolicyHash);
}
// A settled worker's historical browser policy identifies its failed observation for repair advice only.
export function confirmedHistoricalBrowserFailure(record, version, manifest) {
  const report = version?.acceptance?.browser;
  return report?.status === 'failed' && version.commit === record.candidateCommit && /^[a-f0-9]{64}$/u.test(record.browserPolicyHash)
    && boundBrowserReport(report, { ...record, candidateCommit: version.commit, sourceHash: version.sourceHash }, manifest, record.browserPolicyHash);
}
function completeBrowser(test, binding, manifest, policyHash = browserScenarioPolicyHash) {
  return test?.status === 'passed' && boundBrowserReport(test, binding, manifest, policyHash) && test.checks.every(item => item.passed === true);
}

function projectReviewRuntimeEvidence(gate, candidate, manifest) {
  // Only call after both independently verified reports match the fixed whole-project candidate.
  const suites = manifest.steps.filter(step => step.type === 'artifact' && step.artifact.kind === 'node-tests');
  const checks = new Map(gate.test.checks.map(check => [check.id, check]));
  const suiteCounts = suites.map(step => {
    const actual = checks.get(`ARTIFACT_${step.id}`).actual;
    if (typeof actual !== 'string' || Buffer.byteLength(actual) > 512) return null;
    try {
      const counts = JSON.parse(actual);
      if (counts?.files === step.artifact.paths.length && Number.isSafeInteger(counts.tests) && counts.tests > 0
        && counts.passed === counts.tests && ['failed', 'cancelled', 'skipped', 'todo'].every(key => counts[key] === 0)) return counts;
    } catch { /* Older execution records may not contain individual test counts. */ }
    return null;
  });
  const summed = suiteCounts.every(Boolean) ? suiteCounts : [];
  return createProjectReviewRuntimeEvidence({ candidateCommit: candidate.candidateCommit, sourceHash: candidate.sourceHash, manifestHash: manifest.manifestHash,
    httpChecks: checks.size, artifactChecks: gate.test.checks.filter(check => check.id.startsWith('ARTIFACT_')).length,
    browserChecks: gate.browser.checks.length, desktopChecks: gate.browser.checks.filter(check => check.id.startsWith('BROWSER-DESKTOP-')).length,
    narrowChecks: gate.browser.checks.filter(check => check.id.startsWith('BROWSER-MOBILE-')).length, projectNodeSuites: suites.length,
    projectNodeFiles: summed.reduce((total, counts) => total + counts.files, 0), projectNodeCases: summed.reduce((total, counts) => total + counts.tests, 0),
  });
}

function repeatedEvidence(checks) {
  const failures = checks.filter(item => item.passed === false && typeof item.actual === 'string' && !item.actual.includes('未执行'));
  return failures.length ? { passed: checks.filter(item => item.passed === true).map(item => item.id), failures: failures.map(({ id, actual }) => [id, actual]) } : null;
}
const startupCodes = new Set(['sqlite_transaction_unsupported', 'application_module_failed', 'application_initialization_failed', 'invalid_application_factory', 'invalid_application_handler']);
const localNamedImports = /^[\t ]*import\b\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([\s\w$,]+)\}\s*from\s*(["'])((?:\.{1,2}\/|\/)[A-Za-z0-9_./-]+)\2[\t ]*;?[\t ]*\r?$/gmu;
const staticLocalModuleImports = /^[\t ]*import\b\s*(?:(?:[A-Za-z_$][\w$]*\s*,\s*)?(?:\{[\s\w$,]*\}|\*\s+as\s+[A-Za-z_$][\w$]*)\s*from\s*|[A-Za-z_$][\w$]*\s+from\s*)?(["'])((?:\.{1,2}\/|\/)[A-Za-z0-9_./-]{1,128}\.m?js)\1[\t ]*;?[\t ]*(?:\/\/[^\r\n]*)?\r?$/gmu;
const jsSource = /^(?:src|public)\/.+\.m?js$/u;
const withoutBlockComments = content => content.replace(/\/\*[\s\S]*?\*\//gu, '');

function resolveLocalModule(importer, specifier) {
  if (specifier.startsWith('/')) return importer.startsWith('public/') ? `public${path.posix.normalize(specifier)}` : null;
  return path.posix.join(path.posix.dirname(importer), specifier);
}

function missingLocalModules(files, root) {
  const paths = new Set(files.map(file => file.path));
  const modules = files.filter(file => file.path.startsWith(`${root}/`) && jsSource.test(file.path));
  const seen = new Set(), missing = [];
  for (const { path: importer, content } of modules) {
    for (const [, , specifier] of withoutBlockComments(content).matchAll(staticLocalModuleImports)) {
      const resolvedPath = resolveLocalModule(importer, specifier);
      if (!resolvedPath?.startsWith(`${root}/`) || paths.has(resolvedPath) || seen.has(`${importer}\0${specifier}`)) continue;
      seen.add(`${importer}\0${specifier}`);
      const basename = path.posix.basename(resolvedPath);
      const matches = modules.filter(file => path.posix.basename(file.path) === basename);
      missing.push({ importer, specifier, resolvedPath, ...(matches.length === 1 && matches[0].path !== importer ? { existingPath: matches[0].path } : {}) });
      if (missing.length === 8) return missing;
    }
  }
  return missing;
}

function readonlyModuleExports(files, writable) {
  const modules = [];
  for (const { path: file, content } of files) {
    if (!jsSource.test(file) || writable.has(file)) continue;
    const source = withoutBlockComments(content), names = new Set();
    for (const [, name] of source.matchAll(/^[\t ]*export\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]{0,63})(?![\w$])/gmu)) names.add(name);
    for (const [, group] of source.matchAll(/^[\t ]*export\s*\{([\s\w$,]{1,2048})\}/gmu)) {
      for (const part of group.split(',')) {
        const match = /^([A-Za-z_$][\w$]{0,63})(?:\s+as\s+([A-Za-z_$][\w$]{0,63}))?$/u.exec(part.trim());
        if (match) names.add(match[2] ?? match[1]);
      }
    }
    if (/^[\t ]*export\s+default\b/mu.test(source)) names.add('default');
    if (names.size) modules.push({ file, exports: [...names].sort().slice(0, 20) });
    if (modules.length === 12) break;
  }
  return modules;
}

// Only ordinary static named imports in the fixed candidate are considered.
// A wildcard re-export or escaped identifier can make a spelling check inconclusive.
function missingLocalNamedExports(files, scope) {
  const frontend = scope === 'frontend', modulePath = frontend ? /^public\/.+\.m?js$/u : /^src\/.+\.mjs$/u;
  const modules = new Map(files.filter(file => modulePath.test(file.path)).map(file => [file.path, file.content]));
  const symbols = new Map(), missing = [];
  for (const [importer, content] of modules) {
    const imports = content.matchAll(localNamedImports);
    for (const [, names, , specifier] of imports) {
      const module = resolveLocalModule(importer, specifier);
      const source = modules.get(module);
      if (source === undefined || /\bexport\s*\*|\\u(?:\{|[0-9a-f]{4})/iu.test(source)) continue;
      if (!symbols.has(module)) symbols.set(module, new Set(source.match(/[A-Za-z_$][\w$]*/gu) ?? []));
      for (const part of names.split(',')) {
        const name = /^([A-Za-z_$][\w$]{0,127})(?:\s+as\s+[A-Za-z_$][\w$]*)?$/u.exec(part.trim())?.[1];
        if (!name || symbols.get(module).has(name) || missing.some(entry => entry.importer === importer && entry.module === module && entry.name === name)) continue;
        missing.push({ importer, module, name });
        if (missing.length === 8) return missing;
      }
    }
  }
  return missing;
}

// Infer ordinary local resources from a matching fixed HTML file, never from console text.
function localAssetReferences(files, destination, stylesheetsOnly = false) {
  if (typeof destination !== 'string' || !/^(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\/?$/u.test(destination)) return { missing: [], present: [] };
  const pagePaths = destination.endsWith('/') ? [`public${destination}index.html`]
    : destination.endsWith('.html') ? [`public${destination}`] : [`public${destination}.html`, `public${destination}/index.html`];
  const pages = files.filter(file => pagePaths.includes(file.path));
  if (pages.length !== 1) return { missing: [], present: [] };
  const [page] = pages;
  const html = page.content.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  // Skip ambiguous base URLs and inert markup. The diagnostic only claims ordinary literal references.
  if (/<base(?=[\s/>])/iu.test(html) || (!stylesheetsOnly && /<template(?=[\s/>])/iu.test(html))) return { missing: [], present: [] };
  const prefix = stylesheetsOnly ? html.split(/<template(?=[\s/>])/iu, 1)[0] : html;
  const visible = prefix.replace(/<(style|title|textarea|noscript)(?=[\s/>])[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, '');
  const tags = /<script(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>[\s\S]*?(?:<\/script\s*>|$)|<link(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/giu;
  const sourcePaths = new Set(files.map(file => file.path)), seen = new Set();
  const results = { missing: [], present: [] };
  const base = destination.endsWith('/') ? destination : `${path.posix.dirname(destination).replace(/\/$/u, '')}/`;
  for (const [, script, link] of visible.matchAll(tags)) {
    const attributes = new Map();
    for (const [, name, dquote, squote, bare] of (script ?? link).matchAll(/(?:^|\s)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
      const key = name.toLowerCase();
      if (!attributes.has(key)) attributes.set(key, dquote ?? squote ?? bare ?? '');
    }
    const stylesheet = script === undefined && attributes.get('rel')?.toLowerCase().split(/\s+/u).includes('stylesheet');
    if (stylesheetsOnly && !stylesheet) continue;
    if (!stylesheet && (script === undefined || attributes.has('nomodule')
      || !/^(?:|module|(?:application|text)\/javascript)$/iu.test(attributes.get('type') ?? ''))) continue;
    const reference = attributes.get(stylesheet ? 'href' : 'src')?.replace(/^\.\//u, '');
    if (!reference || reference.length > 128 || !/^\/?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:m?js|css)$/iu.test(reference)) continue;
    const assetPath = `public${reference.startsWith('/') ? reference : `${base}${reference}`}`;
    if (seen.has(assetPath)) continue;
    seen.add(assetPath);
    const group = sourcePaths.has(assetPath) ? results.present : results.missing;
    if (group.length < 8) group.push({ htmlPath: page.path, assetPath });
    if (results.present.length === 8 && results.missing.length === 8) break;
  }
  return results;
}

export function browserCssDataImageHint(step, observation, files) {
  const target = step?.expectedPath ?? step?.path;
  if (step?.op !== 'goto' || observation?.operation !== 'goto' || observation.expected !== target
    || observation.observed?.status !== 200 || observation.observed.sameTarget !== true
    || observation.currentGuardSatisfied !== false || !Number.isSafeInteger(observation.guardFailures?.console_error)
    || observation.guardFailures.console_error < 1) return '';
  const styles = localAssetReferences(files, target, true).present;
  // Consume strings and comments before considering a literal image declaration at a CSS boundary.
  const tokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|\x27(?:\\[\s\S]|[^\x27\\])*\x27|(?:^|[;{])\s*(background(?:-image)?|border-image(?:-source)?|list-style-image|mask-image|cursor)\s*:\s*url\(\s*["']?data:image\/[a-z0-9.+-]+[;,]/giu;
  for (const { assetPath } of styles) {
    if (!/\.css$/iu.test(assetPath)) continue;
    const css = files.find(file => file.path === assetPath).content;
    for (const found of css.matchAll(tokens)) {
      if (!found[1]) continue;
      const line = css.slice(0, found.index + found[0].indexOf(found[1])).split('\n').length;
      return `页面返回 HTTP 200，但真实 Edge 报告控制台错误。此页引用的 ${assetPath} 第 ${line} 行在 ${found[1]} 使用 data: 图片，可能触发 img-src 'self'。下拉箭头可用原生外观或 CSS 边框绘制，其他图片请用已交付的同源文件。`;
    }
  }
  return '';
}

function possibleDomBindingMismatch(files, testId) {
  if (typeof testId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(testId)) return null;
  const markup = files.filter(file => /^public\/.+\.html$/u.test(file.path))
    .map(file => ({ path: file.path, content: file.content.replace(/<!--[\s\S]*?(?:-->|$)/gu, '') }));
  const testIdAttribute = new RegExp(`\\sdata-testid\\s*=\\s*(["'])${testId}\\1`, 'u');
  const idAttribute = new RegExp(`\\sid\\s*=\\s*(["'])${testId}\\1`, 'u');
  const pages = markup.filter(file => testIdAttribute.test(file.content)).slice(0, 8).map(file => file.path);
  if (!pages.length || markup.some(file => idAttribute.test(file.content))) return null;
  const literalArgument = `\\s*\\(\\s*(["'])${testId}\\1\\s*\\)`;
  const lookup = new RegExp(`\\bdocument\\.getElementById${literalArgument}`, 'u');
  const wrappers = /\bfunction\s+([A-Za-z_$][\w$]{0,63})\s*\(\s*([A-Za-z_$][\w$]{0,63})\s*\)\s*\{\s*return\s+document\.getElementById\s*\(\s*\2\s*\)\s*;?\s*\}/gu;
  const scripts = files.filter(file => /^public\/.+\.m?js$/u.test(file.path)).filter(file => {
    const code = withoutBlockComments(file.content).replace(/^[\t ]*\/\/[^\r\n]*/gmu, '');
    if (lookup.test(code)) return true;
    return [...code.matchAll(wrappers)].some(([, name]) =>
      new RegExp(`(?:^|[^\\w$.])${name.replace(/\$/gu, '\\$')}${literalArgument}`, 'u').test(code));
  }).slice(0, 8).map(file => file.path);
  return scripts.length ? { testId, pages, scripts,
    hint: '固定 HTML 声明了 data-testid，候选脚本却通过 getElementById 查找。核对是否应使用实际 id 或 data-testid 选择器，并确认业务数据确实更新可见元素。' } : null;
}

export function browserMissingMembershipEvidence(step, observation, files) {
  const { observed, expected } = observation ?? {};
  if (step?.op !== 'containsItem' || observation?.operation !== step.op || observation.testId !== step.testId
    || observation.currentGuardSatisfied !== true || observed?.itemCount !== 0 || observed.targetCount !== 1
    || observed.targetVisible !== true || observed.withinTarget !== false || expected?.container !== step.testId
    || expected.item !== step.itemTestId || expected.label !== step.value) return null;
  const binding = possibleDomBindingMismatch(files, step.testId);
  return {
    missingMembership: { containerTestId: step.testId, itemTestId: step.itemTestId, targetCount: 1, itemCount: 0,
      hint: 'Edge 找到了唯一可见的目标容器，但找不到具有批准标题的卡片。核对保存请求、读回响应与页面渲染的实际衔接。仅通过按钮点击检查不能证明保存成功。' },
    ...(binding ? { possibleDomBindingMismatch: binding } : {}),
  };
}

export function browserMissingPercentageSuffix(step, observation) {
  const expected = approvedBrowserPercentageText(step), observed = observation?.observed;
  if (!expected || observation?.operation !== 'text' || observation.testId !== step.testId || observation.expected !== expected
    || observation.currentGuardSatisfied !== true || observed?.count !== 1 || observed.visible !== true
    || observed.text !== expected.slice(0, -1)) return null;
  return { testId: step.testId, expected, observed: observed.text,
    hint: `Edge 找到了唯一可见的 data-testid="${step.testId}"，数字正确但元素自身的文本少了百分号。初始化和每次更新都在该元素内部显示由实际数据计算的数字和一个 %。保留实际计算及 HTTP 数值类型。` };
}

export function browserZeroPercentage(step, observation) {
  const expected = approvedBrowserPercentageText(step), observed = observation?.observed;
  if (!expected || Number.parseFloat(expected.replace(',', '.')) <= 0 || observation?.operation !== 'text'
    || observation.testId !== step.testId || observation.expected !== expected || observation.currentGuardSatisfied !== true
    || observed?.count !== 1 || observed.visible !== true || typeof observed.text !== 'string' || !/^0(?:[.,]0{1,6})?%$/u.test(observed.text)
    || !observation.guardFailures || typeof observation.guardFailures !== 'object' || Array.isArray(observation.guardFailures)
    || Object.values(observation.guardFailures).some(value => value !== 0)) return null;
  return { testId: step.testId, expected, observed: observed.text };
}

export function statsRenderCallSiteHint({ testId, observed }, files, writablePaths) {
  const sources = files.filter(file => /^public\/[A-Za-z0-9_./-]{1,128}\.(?:html|m?js)$/u.test(file.path));
  if (!Array.isArray(writablePaths) || sources.reduce((size, file) => size + file.content.length, 0) > 256 * 1024) return '';
  const scripts = sources.filter(file => /\.m?js$/u.test(file.path)).map(file => ({ ...file,
    content: withoutBlockComments(file.content).replace(/^[\t ]*\/\/[^\r\n]*/gmu, '') }));
  const importsFrom = (file, name, target) => [...file.content.matchAll(localNamedImports)].some(([, names, , specifier]) =>
    names.split(',').some(item => item.trim() === name) && resolveLocalModule(file.path, specifier) === target);
  const board = scripts.find(file => writablePaths.includes(file.path) && /export\s+function\s+computeStats\s*\(tasks\)/u.test(file.content)
    && /export\s+function\s+createBoardRenderer\s*\(\s*\{\s*document:\s*doc\b[\s\S]*?function\s+render\(tasks\)[\s\S]*?return\s*\{\s*render\s*\}/u.test(file.content));
  if (!board) return '';
  const view = scripts.find(file => writablePaths.includes(file.path) && importsFrom(file, 'computeStats', board.path)
    && /export\s+function\s+createStatsView\s*\(\s*\{\s*document:\s*doc\s*\}\s*\)/u.test(file.content)
    && file.content.includes(`[data-testid="${testId}"]`) && /function\s+render\(tasks\)[\s\S]*?computeStats\(tasks\)[\s\S]*?return\s*\{\s*render\s*\}/u.test(file.content));
  if (!view || view.content.match(/\bcreateStatsView\b/gu)?.length !== 1 || scripts.some(file => file !== view && /\bcreateStatsView\b/u.test(file.content))) return '';
  const main = scripts.find(file => {
    if (!importsFrom(file, 'createBoardRenderer', board.path)) return false;
    const receiver = file.content.match(/\bconst\s+([A-Za-z_]\w{0,40})\s*=\s*createBoardRenderer\s*\(\s*\{/u)?.[1];
    return receiver && new RegExp(`\\b${receiver}\\.render\\(tasks\\)`, 'u').test(file.content);
  });
  if (!main) return '';
  const page = sources.some(file => {
    if (!file.path.endsWith('.html')) return false;
    const html = file.content.replace(/<!--[\s\S]*?-->|<(template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '');
    const target = new RegExp(`<[^<>]*\\bdata-testid=["']${testId}["'][^<>]*>\\s*([^<>\\s]+)\\s*<`, 'u');
    return target.exec(html)?.[1] === observed && [...html.matchAll(/<script\s+[^<>]*?\bsrc=["'](\/[A-Za-z0-9_./-]+)["'][^<>]*>/giu)]
      .some(([, src]) => `public${src}` === main.path);
  });
  if (!page) return '';
  return `${main.path} 已将 tasks 传给看板。${view.path} 定义了 createStatsView，当前源码未见调用，并从 ${path.posix.basename(board.path)} 导入 computeStats。` +
    `在可写的 ${board.path} 导入 createStatsView，在 createBoardRenderer 内创建一次 statsView = createStatsView({document: doc, computeStats})，在其 render(tasks) 中调用 statsView.render(tasks)。` +
    '在统计模块接收传入的 computeStats 并去掉反向导入，或迁移计算函数以避免循环依赖。用完整任务集合更新全局统计，保留列表筛选。仅改公式无法更新页面。';
}

export function browserFailedDragMove(step, observation, files) {
  const { expected, observed } = observation ?? {};
  if (step?.op !== 'drag' || step.expect === 'stay' || typeof step.sourceText !== 'string'
    || observation?.operation !== 'drag' || observation.testId !== step.testId || observation.currentGuardSatisfied !== true
    || expected?.source !== step.testId || expected.target !== step.targetTestId || expected.sourceText !== step.sourceText
    || observed?.sourceCount !== 1 || observed.sourceVisible !== true || observed.targetCount !== 1
    || observed.targetVisible !== true || observed.movedIntoTarget !== false) return null;
  const pages = files.filter(file => /^public\/.+\.(?:html|m?js)$/u.test(file.path));
  const hasScript = pages.some(file => /\.m?js$/u.test(file.path));
  const wiring = /draggable|dragstart|dragover|ondrop|\bdrop\b|pointerdown|mousedown|touchstart/iu;
  const noDragMarkers = hasScript && !pages.some(file => wiring.test(file.content));
  for (const file of pages.filter(file => /\.m?js$/u.test(file.path))) {
    const script = withoutBlockComments(file.content);
    for (const use of script.matchAll(/\.addEventListener\(\s*['"]drop['"]\s*,\s*([A-Za-z_]\w{0,63})\s*[,)]/gu)) {
      const name = use[1];
      const before = script.slice(0, use.index);
      // Require an enclosing function with a literal shorthand callback parameter,
      // its local event-handler declaration and a two-argument call to the same name.
      const setup = [...before.matchAll(/(?:^|\n)(export\s+)?(?:async\s+)?function\s+\w+\s*\(\s*\{([^{}\n]{1,240})\}\s*\)\s*\{/gu)].at(-1);
      if (!setup || !setup[2].split(',').some(param => param.trim() === name)) continue;
      const body = before.slice(setup.index + setup[0].length);
      const handler = new RegExp('(?:^|\\n)([ \\t]+)(?:async\\s+)?function\\s+' + name + '\\s*\\(\\s*\\w+\\s*\\)\\s*\\{', 'u').exec(body);
      if (!handler) continue;
      const lines = body.slice(handler.index + handler[0].length).split('\n');
      const end = lines.findIndex(line => line.trimEnd() === handler[1] + '}');
      if (end < 0 || !new RegExp('\\b' + name + '\\s*\\(\\s*\\w+\\s*,\\s*\\w+\\s*\\)', 'u').test(lines.slice(0, end).join('\n'))) continue;
      return { source: step.testId, target: step.targetTestId, movedIntoTarget: false, cause: 'shadowed_drop_callback',
        hint: `${file.path} 中注册 drop 的本地函数 ${name} 与传入的业务回调同名。监听函数传入任务 ID 和目标状态时又调用了自己。把监听函数改为 handleDrop，并更新注册和移除处，保留对业务回调的调用。用原清单确认 PATCH 和刷新读回。` };
    }
  }
  return { source: step.testId, target: step.targetTestId, movedIntoTarget: false,
    ...(noDragMarkers ? { cause: 'missing_drag_wiring' } : {}),
    hint: (noDragMarkers ? '封存候选的 public 页面和脚本未见原生拖放或指针起始事件标记。' : '') +
      '核对卡片的 draggable 和 dragstart、目标区域在 dragover 中调用 preventDefault() 以及 drop 的监听。用真实记录 ID 和目标列状态调用已有更新接口，等待持久化成功再按读回结果渲染；刷新后卡片仍应位于目标列。' };
}

function hiddenEditIdentityMismatch(files) {
  const input = /<input\b[^>]*>/giu;
  const id = /\sid\s*=\s*["']task-edit-id["']/iu, hidden = /\stype\s*=\s*["']hidden["']/iu;
  const testId = /\sdata-testid\s*=\s*["']task-edit-id["']/iu;
  const pages = files.filter(file => /^public\/.+\.html$/u.test(file.path));
  if (pages.some(file => testId.test(file.content))) return null;
  const page = pages.find(file => [...file.content.replace(/<!--[\s\S]*?-->/gu, '').matchAll(input)]
    .some(([tag]) => id.test(tag) && hidden.test(tag)));
  if (!page) return null;
  const selector = /\bquerySelector\s*\(\s*["'`]\[data-testid=["']task-edit-id["']\]["'`]\s*\)/u;
  const wrapper = /\bfunction\s+(byTestId|getByTestId|qs)\([^)]{1,64}\)\s*\{\s*return\s+document\.querySelector\s*\(\s*["'`]\[data-testid=/gu;
  const scripts = files.filter(file => /^public\/.+\.m?js$/u.test(file.path)).filter(file => {
    const code = withoutBlockComments(file.content);
    return selector.test(code) || [...code.matchAll(wrapper)].some(([, name]) =>
      new RegExp(`\\b${name}\\s*\\(\\s*["']task-edit-id["']\\s*\\)`, 'u').test(code));
  }).slice(0, 6).map(file => file.path);
  return scripts.length ? { page: page.path, scripts, id: 'task-edit-id', missingAttribute: 'data-testid' } : null;
}

const fixedQueryEndpoints = { getTasks: '/api/tasks', getStats: '/api/stats' };
const querySerializerNames = new Set(['querySuffix', 'buildQueryString', 'getQueryParams']);
const queryKeys = ['q', 'priority', 'sort', 'order'];

function fixedQueryExports(content) {
  return Object.entries(fixedQueryEndpoints).flatMap(([name, endpoint]) => {
    const pattern = new RegExp(`^[\\t ]*export[\\t ]+(?:async[\\t ]+)?function[\\t ]+${name}\\s*\\(\\s*\\)\\s*\\{\\s*return\\s+(?:await\\s+)?requestJson\\(\\s*(['"])${endpoint}\\1\\s*\\)\\s*;?\\s*\\}`, 'mu');
    return pattern.test(content) ? [{ name, endpoint }] : [];
  });
}

function querySuffixExports(content) {
  const declaration = /^[\t ]*export[\t ]+(?:async[\t ]+)?function[\t ]+(getTasks|getStats)\s*\(\s*([A-Za-z_$][\w$]*)\s*(?:=\s*(['"])\3\s*)?\)\s*\{\s*return\s+(?:await\s+)?requestJson\(\s*([^\r\n;)]+)\s*\)\s*;?\s*\}/gmu;
  return [...content.matchAll(declaration)].flatMap(([, name, argument, , source]) => {
    const endpoint = fixedQueryEndpoints[name], expression = source.trim();
    const template = '`' + endpoint + '${' + argument + '}`';
    const joined = expression.replace(/[\t ]/gu, '');
    return expression === template || joined === `'${endpoint}'+${argument}` || joined === `"${endpoint}"+${argument}`
      ? [{ name, endpoint, convention: 'query_suffix' }] : [];
  });
}

function buildsQuery(content) {
  return /\bnew\s+URLSearchParams\s*\(/u.test(content) && /\.set\s*\(\s*(['"])(?:q|priority|sort|order)\1\s*,/u.test(content);
}

function queryArgumentEvidence(caller, content, modules, imports) {
  const serializers = new Set(buildsQuery(content) ? querySerializerNames : []);
  for (const [, names, , specifier] of imports) {
    const source = modules.get(resolveLocalModule(caller, specifier));
    if (!source || !buildsQuery(source)) continue;
    for (const part of names.split(',')) {
      const match = /^(querySuffix|buildQueryString|getQueryParams)(?:\s+as\s+([A-Za-z_$][\w$]{0,63}))?$/u.exec(part.trim());
      if (match && new RegExp(`^[\\t ]*export\\s+function\\s+${match[1]}\\s*\\(`, 'mu').test(source)) serializers.add(match[2] ?? match[1]);
    }
  }
  const assignments = [...content.matchAll(/^[\t ]*const\s+([A-Za-z_$][\w$]{0,63})[\t ]*=[\t ]*([^\r\n;]{1,384});?/gmu)];
  const call = /^([A-Za-z_$][\w$]{0,63})\s*\([^\r\n;]{0,128}\)$/u;
  const queried = new Set(assignments.filter(([, , value]) => serializers.has(call.exec(value.trim())?.[1])).map(([, name]) => name));
  const isQuery = value => queried.has(value.trim()) || serializers.has(call.exec(value.trim())?.[1]);
  return (argument, endpoint) => {
    if (isQuery(argument)) return true;
    const appended = value => {
      const match = /^(?:([A-Za-z_$][\w$]{0,63})\s*\?\s*)?(['"])(\/api\/(?:tasks|stats))\??\2\s*\+\s*(.+?)(?:\s*:\s*(['"])(\/api\/(?:tasks|stats))\5)?$/u.exec(value.trim());
      if (match) return match[3] === endpoint && (!match[1] && !match[6] || queried.has(match[1]) && match[6] === endpoint) && isQuery(match[4]);
      const template = /^`(\/api\/(?:tasks|stats))\??\$\{([^{}\r\n]{1,128})\}`$/u.exec(value.trim());
      return template?.[1] === endpoint && isQuery(template[2]);
    };
    if (appended(argument)) return true;
    const builderNames = new Set([...content.matchAll(/^[\t ]*function\s+([A-Za-z_$][\w$]{0,63})\s*\(\s*\)\s*\{([^{}]{0,768})\}/gmu)]
      .filter(([, , body]) => { const result = /\breturn\s+([^\r\n;]{1,384})[\t ]*;?\s*$/u.exec(body); return result && appended(result[1]); })
      .map(([, name]) => name));
    const isBuilder = value => builderNames.has(call.exec(value.trim())?.[1]);
    return isBuilder(argument) || assignments.some(([, name, value]) => name === argument && (appended(value) || isBuilder(value)));
  };
}

// Report only recognized call and export relationships from the fixed source.
function possibleDroppedQueryArguments(files) {
  const modules = new Map(files.filter(file => /^public\/.+\.m?js$/u.test(file.path)).map(file => [file.path, withoutBlockComments(file.content)]));
  const dropped = [];
  for (const [caller, content] of modules) {
    const imports = [...content.matchAll(localNamedImports)];
    const isQueryArgument = queryArgumentEvidence(caller, content, modules, imports);
    for (const [, names, , specifier] of imports) {
      const helper = resolveLocalModule(caller, specifier);
      const source = modules.get(helper);
      if (source === undefined) continue;
      const exports = fixedQueryExports(source);
      for (const part of names.split(',')) {
        const match = /^(getTasks|getStats)(?:\s+as\s+([A-Za-z_$][\w$]{0,63}))?$/u.exec(part.trim());
        if (!match) continue;
        const [, name, alias = name] = match;
        const endpoint = exports.find(entry => entry.name === name)?.endpoint;
        if (!endpoint) continue;
        const local = alias.replaceAll('$', '\\$');
        const calls = new RegExp(`(?<![\\w$.])${local}\\s*\\(\\s*((?:[^()\\r\\n;]|\\([^()\\r\\n;]{0,128}\\)){1,384}?)\\s*\\)`, 'gu');
        if (![...content.matchAll(calls)].some(([, argument]) => isQueryArgument(argument.trim(), endpoint))) continue;
        if (dropped.some(item => item.caller === caller && item.helper === helper && item.name === name)) continue;
        dropped.push({ caller, helper, name, endpoint });
        if (dropped.length === 4) return dropped;
      }
    }
  }
  return dropped;
}

function readonlyQueryHelpers(files, writable, definition) {
  const endpoints = new Set(definition.steps.flatMap(step => {
    if (step.type !== 'request' || step.request.method !== 'GET') return [];
    const [endpoint, query] = step.request.path.split('?', 2);
    if (!query || !Object.values(fixedQueryEndpoints).includes(endpoint)) return [];
    const params = new URLSearchParams(query);
    return queryKeys.some(key => params.has(key)) ? [endpoint] : [];
  }));
  if (!endpoints.size || !definition.browser.steps.some(step => step.op === 'fill' && step.testId === 'search-input'
    || step.op === 'select' && ['priority-filter', 'sort-direction'].includes(step.testId))) return [];
  return files.filter(file => /^public\/.+\.m?js$/u.test(file.path) && !writable.has(file.path))
    .flatMap(file => {
      const content = withoutBlockComments(file.content);
      return [...fixedQueryExports(content), ...querySuffixExports(content)].filter(item => endpoints.has(item.endpoint))
        .map(item => ({ file: file.path, ...item }));
    }).slice(0, 4);
}

// Contract examples for the author of a read endpoint. They never add a scoped check.
export function approvedHttpReadbacks(task, activeTask, scoped, parent) {
  const writers = (task.tasks ?? []).filter(item => item.writePaths?.some(file => /^src\/.+\.[cm]?js$/u.test(file)));
  if (!writers.some(item => item.id === activeTask?.id)) return [];
  const routes = (task.engineeringContract?.routes ?? []).filter(route => route?.method === 'GET' && typeof route.path === 'string');
  const declaredOwners = httpTaskOwnedRouteTargets(task, task.engineeringContract);
  const scopedIds = new Set(scoped.steps.map(step => step.id));
  const examples = [];
  let bytes = 2;
  for (const step of parent.steps) {
    if (scopedIds.has(step.id) || step.type !== 'request' || step.request.method !== 'GET') continue;
    const request = step.request, resource = request.path.split('?')[0], parts = resource.split('/');
    const exact = routes.filter(item => item.path === resource);
    const matches = exact.length ? exact : routes.filter(item => {
      const pattern = item.path.split('/');
      return pattern.length === parts.length && pattern.every((part, i) => part === parts[i]
        || /^(?::[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/u.test(part) && parts[i].length > 0);
    });
    const statuses = request.assertions.flatMap(a => a.op === 'status' ? [a.value] : a.op === 'statusIn' ? a.value : []);
    if (matches.length !== 1 || !statuses.length || !statuses.every(code => code >= 200 && code < 300)) continue;
    const [route] = matches;
    const requirements = step.requirementIds.filter(id => route.requirementIds?.includes(id));
    if (!requirements.some(id => activeTask.requirementIds?.includes(id))) continue;
    // With a prose-only plan, require exactly one backend writer for these requirements.
    const declared = declaredOwners.filter(owner => owner.method === route.method && owner.path === route.path).map(owner => owner.taskId);
    const owners = declared.length ? declared : writers
      .filter(item => requirements.some(id => item.requirementIds?.includes(id))).map(item => item.id);
    if (owners.length !== 1 || owners[0] !== activeTask.id) continue;
    const fields = request.assertions.filter(a => a.op === 'jsonEquals'
      && (a.value === null || ['boolean', 'number'].includes(typeof a.value)
        || typeof a.value === 'string' && a.value.length <= 128 && !/\$\{/u.test(a.value)))
      .map(a => ({ path: a.path, type: a.value === null ? 'null' : typeof a.value, value: a.value }));
    if (!fields.length) continue;
    const example = { stepId: step.id, requestId: request.id, method: request.method, path: request.path, fields };
    const size = Buffer.byteLength(JSON.stringify(example)) + 1;
    if (bytes + size > 8192) continue;
    examples.push(example);
    bytes += size;
  }
  return examples;
}

function approvedBrowserSelectOptions(scoped, parent) {
  function selects(browser) {
    const pages = new Map();
    return browser.steps.flatMap(step => {
      if (step.op === 'goto') pages.set(step.session, step.expectedPath ?? step.path);
      const path = pages.get(step.session);
      return step.op === 'select' && path ? [{ testId: step.testId, path, value: step.value }] : [];
    });
  }
  const key = ({ testId, path }) => `${path}\0${testId}`;
  const relevant = new Set(selects(scoped.browser).map(key)), options = new Map();
  for (const { testId, path, value } of selects(parent.browser)) {
    const id = key({ testId, path });
    if (!relevant.has(id)) continue;
    if (!options.has(id)) options.set(id, { testId, path, values: new Set() });
    options.get(id).values.add(value);
  }
  let bytes = 2;
  const result = [];
  for (const option of options.values()) {
    const next = { ...option, values: [...option.values] }, size = Buffer.byteLength(JSON.stringify(next)) + 1;
    if (bytes + size > 8192) continue;
    result.push(next); bytes += size;
  }
  return result;
}

function approvedRepeatedCardDelete(scoped, parent) {
  const scope = parent.taskScopes.find(item => item.taskId === scoped.executionScope.taskId);
  const ownedDelete = parent.steps.some(step => scope.httpStepIds.includes(step.id) && step.request?.method === 'DELETE');
  if (!ownedDelete) return null;
  const pages = new Map(), counts = new Map(), pending = new Map();
  for (const step of parent.browser.steps) {
    const { session } = step;
    if (step.op === 'goto') pages.set(session, step.expectedPath ?? step.path);
    const path = pages.get(session), open = pending.get(session);
    if (path && step.op === 'click' && step.testId === 'task-delete-button' && step.itemTestId && step.sourceText) {
      if (open?.retained && !open.confirm && open.step.itemTestId === step.itemTestId && open.step.sourceText === step.sourceText) {
        open.confirm = step.id;
      } else {
        pending.set(session, { step, before: counts.get(session), retained: false });
      }
      counts.delete(session);
    } else if (open && !open.confirm && step.op === 'containsItem' && step.itemTestId === open.step.itemTestId && step.value === open.step.sourceText) {
      open.retained = true;
    } else if (step.op === 'count' && step.testId === 'task-card') {
      if (open?.confirm && Number.isInteger(open.before) && step.value === open.before - 1) {
        return { path, testId: open.step.testId, itemTestId: open.step.itemTestId, openStepId: open.step.id, confirmStepId: open.confirm };
      }
      counts.set(session, step.value);
    } else if (['goto', 'click', 'select', 'fill', 'drag', 'createWithDelayedLoad'].includes(step.op)) {
      pending.delete(session);
      counts.delete(session);
    }
  }
  return null;
}

const cardFormFields = new Set(['task-title-input', 'task-desc-input', 'task-priority-select', 'task-due-input']);

const cardMutation = new Set(['goto', 'click', 'drag', 'createWithDelayedLoad']);

function cardFormSave(steps) {
  const clicks = steps.filter(step => step.op === 'click');
  if (clicks.length !== 1 || clicks[0].testId !== 'task-save-button' || clicks[0].itemTestId
    || steps.some(step => ['fill', 'select'].includes(step.op) && !cardFormFields.has(step.testId))) return null;
  const submit = clicks[0];
  const title = steps.slice(0, steps.indexOf(submit)).findLast(step => step.op === 'fill' && step.testId === 'task-title-input');
  return title?.value.trim() ? { submit, title: title.value } : null;
}

function approvedDirectCardActions(scoped, parent, engineeringContract, deleteConfirmation) {
  const scope = parent.taskScopes.find(item => item.taskId === scoped.executionScope.taskId);
  const methods = new Set(parent.steps.filter(step => scope.httpStepIds.includes(step.id)).map(step => step.request?.method));
  if (!methods.has('PUT') || !Array.isArray(engineeringContract?.views)) return null;
  const selected = new Set(scope.browserStepIds);
  for (const session of scoped.browser.sessions) {
    const steps = scoped.browser.steps.filter(step => step.session === session);
    for (const [index, open] of steps.entries()) {
      if (open.op !== 'click' || open.itemTestId || open.sourceText) continue;
      const prior = steps.slice(0, index), following = steps.slice(index + 1);
      const navigation = prior.findLast(step => step.op === 'goto');
      const path = navigation?.expectedPath ?? navigation?.path;
      const view = engineeringContract.views.find(view => view.path === path?.split('?')[0]);
      if (!view?.selectors?.some(selector => selector.testId === open.testId && ['listitem', 'row'].includes(selector.role))) continue;
      const baseline = prior.findLastIndex(step => step.op === 'count' && step.testId === open.testId);
      if (baseline < 0 || prior[baseline].value !== 0) continue;
      const preparation = prior.slice(baseline + 1);
      if (preparation.some(step => ['drag', 'createWithDelayedLoad'].includes(step.op)
        || step.op === 'goto' && (step.expectedPath ?? step.path) !== path)) continue;
      const prepared = cardFormSave(preparation);
      const original = prior.findLast(step => step.op === 'containsItem' && step.itemTestId === open.testId);
      if (!prepared || !original || original.value !== prepared.title || prior.indexOf(original) <= prior.indexOf(prepared.submit)) continue;
      const next = following.findIndex(step => cardMutation.has(step.op));
      const edited = next < 0 ? null : cardFormSave(following.slice(0, next + 1));
      if (!edited || edited.title === prepared.title) continue;
      const afterSave = following.slice(next + 1);
      const nextAction = afterSave.findIndex(step => cardMutation.has(step.op) || ['fill', 'select'].includes(step.op));
      const editResult = (nextAction < 0 ? afterSave : afterSave.slice(0, nextAction)).find(step => selected.has(step.id)
        && step.op === 'containsItem' && step.itemTestId === open.testId && step.value === edited.title);
      if (!editResult) continue;
      const edit = { path, itemTestId: open.testId, openStepId: open.id, submitStepId: edited.submit.id, resultStepId: editResult.id };
      if (!methods.has('DELETE') || deleteConfirmation) return { edit };
      const rest = steps.slice(steps.indexOf(editResult) + 1);
      const deleteIndex = rest.findIndex(step => step.op === 'click' && step.testId === 'task-delete-button'
        && step.itemTestId === open.testId && step.sourceText);
      if (deleteIndex < 0) return { edit };
      const deletion = rest[deleteIndex], nextCardSteps = rest.slice(0, deleteIndex);
      const nextCard = cardFormSave(nextCardSteps);
      const afterDelete = rest.slice(deleteIndex + 1);
      const nextMutation = afterDelete.findIndex(step => ['click', 'fill', 'select', 'drag', 'createWithDelayedLoad'].includes(step.op));
      const outcome = nextMutation < 0 ? afterDelete : afterDelete.slice(0, nextMutation);
      const reload = outcome.find(step => step.op === 'goto' && (step.expectedPath ?? step.path) === path);
      const deleteResult = reload && outcome.slice(outcome.indexOf(reload) + 1).find(step => selected.has(step.id) && step.op === 'count'
        && step.testId === open.testId && step.value === 1);
      if (!nextCard || nextCard.title !== deletion.sourceText || nextCard.title === edited.title || !deleteResult
        || nextCardSteps.some(step => ['goto', 'createWithDelayedLoad'].includes(step.op))
        || outcome.some(step => step.op === 'goto' && (step.expectedPath ?? step.path) !== path)) return { edit };
      const survivor = outcome.slice(outcome.indexOf(reload) + 1, outcome.indexOf(deleteResult)).some(step => step.op === 'containsItem'
        && step.itemTestId === open.testId && step.value === edited.title);
      if (survivor) return { edit, remove: { path, itemTestId: open.testId, testId: deletion.testId,
        deleteStepId: deletion.id, resultStepId: deleteResult.id } };
      return { edit };
    }
  }
  return null;
}

function scopedReviewContext(task, activeTask, definition) {
  const byId = new Map(task.tasks.map(item => [item.id, item]));
  const ancestors = item => {
    const found = new Set(), remaining = [...item.dependsOn];
    while (remaining.length) {
      const id = remaining.pop();
      if (found.has(id)) continue;
      found.add(id);
      remaining.push(...byId.get(id).dependsOn);
    }
    return found;
  };
  const predecessors = ancestors(activeTask);
  const currentTaskIds = task.tasks.filter(item => item.id === activeTask.id || predecessors.has(item.id)).map(item => item.id);
  const laterTaskIds = task.tasks.filter(item => ancestors(item).has(activeTask.id)).map(item => item.id);
  const later = new Set(laterTaskIds);
  const alreadyDue = new Set([...definition.requirements, ...task.tasks.filter(item => !later.has(item.id)).flatMap(item => item.requirementIds)]);
  const deferredRequirementIds = [...new Set(task.tasks.filter(item => later.has(item.id)).flatMap(item => item.requirementIds))]
    .filter(id => !alreadyDue.has(id));
  const scopedRequests = definition.steps.flatMap(step => step.type === 'request' ? [step.request] : step.type === 'concurrent' ? step.requests : []);
  function sameRoute(route, request) {
    if (request.method !== route.method) return false;
    const declared = route.path.split('/'), actual = request.path.split('?')[0].split('/');
    return declared.length === actual.length && declared.every((part, index) => part === actual[index]
      || part.startsWith(':') || /^\$\{[A-Za-z0-9_]+\}$/u.test(actual[index]));
  }
  const routes = httpTaskOwnedRouteTargets(task, task.engineeringContract);
  const deferredRoutes = routes.filter(route => later.has(route.taskId)
    && routes.filter(other => other.method === route.method && other.path === route.path).length === 1
    && !scopedRequests.some(request => sameRoute(route, request)))
    .slice(0, 20).map(({ taskId, method, path }) => ({ taskId, method, path }));
  return { currentTaskIds, laterTaskIds, deferredRequirementIds, deferredRoutes };
}

function precedingQueryControl(report, definition, step, view, observation) {
  if (!['count', 'itemOrder'].includes(step?.op) || observation?.operation !== step.op || observation.currentGuardSatisfied !== true) return null;
  const observed = observation.observed;
  if (step.op === 'count' && (!Number.isInteger(observed?.count) || observed.count === step.value)
    || step.op === 'itemOrder' && (observed?.targetCount !== 1 || !Array.isArray(observed.values))) return null;
  const lastAction = definition.steps.slice(0, definition.steps.indexOf(step)).findLast(item => item.session === step.session
    && ['goto', 'click', 'fill', 'select', 'drag', 'createWithDelayedLoad'].includes(item.op));
  const isQuery = lastAction?.op === 'fill' && lastAction.testId === 'search-input'
    || lastAction?.op === 'select' && ['priority-filter', 'sort-direction'].includes(lastAction.testId);
  return isQuery && report.checks.some(check => check.id === `BROWSER-${view}-${lastAction.id}` && check.passed === true) ? lastAction : null;
}

function orderPositions(expected, observed) {
  const labels = values => Array.isArray(values) && values.length >= 2 && values.length <= 20
    && values.every(value => typeof value === 'string' && value.length <= 512)
    ? values.map(value => value.replace(/[\u200b\u00ad]/gu, '').trim().replace(/\s+/gu, ' ')) : [];
  const wanted = labels(expected), actual = labels(observed);
  if (!wanted.length || wanted.length !== actual.length || new Set(wanted).size !== wanted.length
    || new Set(actual).size !== actual.length || wanted.some(label => !label || !actual.includes(label))) return null;
  return actual.map(label => wanted.indexOf(label) + 1);
}

// The numbered positions carry the measured permutation without forwarding item labels.
export function browserItemOrderMismatch(definition, step, observation) {
  const actual = observation?.observed;
  if (step?.op !== 'itemOrder' || observation?.operation !== 'itemOrder' || observation.testId !== step.testId
    || observation.currentGuardSatisfied !== true || actual?.targetCount !== 1 || actual.targetVisible !== true
    || !Array.isArray(step.values) || actual.count !== step.values.length
    || observation.expected?.container !== step.testId || observation.expected?.item !== step.itemTestId) return null;
  const bindingOrder = orderPositions(step.values, observation.expected.values);
  if (!bindingOrder || bindingOrder.some((position, index) => position !== index + 1)) return null;
  const observedOrder = orderPositions(step.values, actual.values);
  if (!observedOrder || observedOrder.every((position, index) => position === index + 1)) return null;
  const index = definition?.steps?.indexOf(step) ?? -1;
  if (index < 0) return null;
  const inSession = item => item.session === step.session
    && ['itemOrder', 'goto', 'click', 'fill', 'select', 'drag', 'createWithDelayedLoad'].includes(item.op);
  const isSortPair = (action, other) => ['click', 'select'].includes(action?.op) && other?.op === 'itemOrder'
    && other.testId === step.testId && other.itemTestId === step.itemTestId
    && step.requirementIds.some(id => action.requirementIds.includes(id) && other.requirementIds.includes(id))
    && orderPositions(step.values, other.values)?.some((position, index) => position !== index + 1);
  const before = definition.steps.slice(0, index).filter(inSession).slice(-2).reverse();
  const after = definition.steps.slice(index + 1).filter(inSession).slice(0, 2);
  const phase = isSortPair(...after) ? 'before_sort' : isSortPair(...before) ? 'after_sort' : 'order_assertion';
  const hint = phase === 'before_sort'
    ? '本步发生在排序控件操作前。用稳定的默认界面顺序显示这批条目，区分默认展示与已启用排序的分支，保留现有 API 契约。排序控件须仍能真实改变顺序。'
    : phase === 'after_sort'
      ? '排序操作后同一批条目仍在，但顺序不符。核对排序状态、请求参数、比较逻辑和实际渲染。'
      : '实际可见条目集合相同但顺序不符。依据原顺序断言检查实际渲染。';
  return { phase, expectedOrder: observedOrder.map((_, index) => index + 1), observedOrder, hint };
}

// A module can be loaded even though its exported control initializer has no caller.
// Report only a literal selector and listener inside that initializer, in a closed static graph.
function unusedSortInitializer(files, reachable, board, testId) {
  const flatten = root => {
    const nodes = [], pending = [root];
    while (pending.length) {
      const node = pending.pop();
      nodes.push(node);
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) pending.push(...child.filter(item => item?.type));
        else if (child?.type) pending.push(child);
      }
    }
    return nodes;
  };
  try {
    const all = [], candidates = [];
    for (const file of files.filter(file => reachable.has(file.path))) {
      const tree = parse(file.content, { ecmaVersion: 'latest', sourceType: 'module' });
      const nodes = flatten(tree);
      if (nodes.some(node => node.type === 'ImportExpression' || node.type === 'ImportNamespaceSpecifier' || node.type === 'ExportAllDeclaration'
        || node.type === 'ExportNamedDeclaration' && node.source || node.type === 'Identifier' && ['eval', 'Function'].includes(node.name))) return null;
      all.push({ file: file.path, nodes });
      if (file.path !== board) continue;
      for (const entry of tree.body) {
        const fn = entry.type === 'ExportNamedDeclaration' && entry.declaration;
        if (fn?.type !== 'FunctionDeclaration' || !/^[A-Za-z_]\w{0,47}$/u.test(fn.id?.name)) continue;
        const selectors = new Set();
        for (const statement of fn.body.body) {
          if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
          for (const { id, init } of statement.declarations) {
            if (id.type === 'Identifier' && init?.type === 'CallExpression' && init.callee.property?.name === 'querySelector'
              && [`[data-testid="${testId}"]`, `[data-testid='${testId}']`].includes(init.arguments[0]?.value)) selectors.add(id.name);
          }
        }
        if (!selectors.size) continue;
        const body = flatten(fn.body);
        const isBinding = node => node.type === 'CallExpression' && !node.callee.computed && selectors.has(node.callee.object?.name)
          && node.callee.property?.name === 'addEventListener' && node.arguments[0]?.value === 'change';
        if (body.some(isBinding)) candidates.push(fn);
      }
    }
    if (candidates.length !== 1) return null;
    const [fn] = candidates;
    for (const { file, nodes } of all) {
      for (const node of nodes) {
        if (node !== fn.id && node.type === 'Identifier' && node.name === fn.id.name) return null;
        if (file === board && node.start >= fn.start && node.end <= fn.end) continue;
        if (node.type === 'Literal' && typeof node.value === 'string' && node.value.includes(testId)) return null;
        if (node.type === 'CallExpression' && node.callee.property?.name === 'addEventListener'
          && (!node.arguments[0]?.value || ['change', 'input'].includes(node.arguments[0].value))) return null;
      }
    }
    return fn.id.name;
  } catch { return null; }
}

// Only diagnose ordinary module pages where the successful control operation and the unreachable query path are both known.
export function disconnectedSortHint(order, definition, step, report, view, files, writablePaths) {
  if (order?.phase !== 'after_sort' || !Array.isArray(writablePaths)) return '';
  const prior = definition.steps.slice(0, definition.steps.indexOf(step)).filter(item => item.session === step.session);
  const passed = action => report.checks.some(check => check.id === `BROWSER-${view}-${action.id}` && check.passed === true);
  const select = prior.findLast(item => ['select', 'click', 'fill', 'drag', 'goto', 'createWithDelayedLoad'].includes(item.op));
  const page = prior.findLast(item => item.op === 'goto');
  if (select?.op !== 'select' || !/^[A-Za-z0-9_-]{1,64}$/u.test(select.testId) || !/^[A-Za-z0-9_.-]{1,64}$/u.test(select.value)
    || !passed(select) || !page || !passed(page)) return '';
  const destination = page.expectedPath ?? page.path;
  if (!/^\/(?:[\w-]+\/)*(?:[\w-]+\.html)?$/u.test(destination)) return '';
  const pageFile = files.find(file => file.path === `public${destination}${destination.endsWith('/') ? 'index.html' : ''}`);
  if (!pageFile || pageFile.content.length > 128 * 1024) return '';
  const html = pageFile.content.replace(/<!--[\s\S]*?-->|<(template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu)];
  if (scripts.length !== 1 || [...html.matchAll(/<script(?=[\s/>])/giu)].length !== 1 || scripts[0][2].trim() || !/\btype=["']module["']/u.test(scripts[0][1])
    || /<base\b|\son(?:input|change)\s*=/iu.test(html) || !new RegExp(`<select\\b[^<>]*\\bdata-testid=["']${select.testId}["']`, 'u').test(html)) return '';
  const entryPaths = localAssetReferences([{ ...pageFile, content: html }, ...files.filter(file => file !== pageFile)], destination).present
    .filter(asset => /\.m?js$/u.test(asset.assetPath));
  if (entryPaths.length !== 1) return '';
  const raw = files.filter(file => /^public\/[A-Za-z0-9_./-]{1,128}\.m?js$/u.test(file.path));
  if (raw.reduce((size, file) => size + file.content.length, 0) > 256 * 1024) return '';
  const modules = new Map(raw.map(file => [file.path, withoutBlockComments(file.content).replace(/^[\t ]*\/\/[^\r\n]*/gmu, '')]));
  const reachable = new Set([entryPaths[0].assetPath]);
  let queryListenerPossible = false;
  for (const file of reachable) {
    const source = modules.get(file);
    if (!source || /\bimport\s*\(|\bexport\s+(?:\*|\{[^}]*\})\s*from\b|\bon(?:input|change)\b|\bcreateElement\(\s*['"]script['"]|\beval\s*\(/u.test(source)) return '';
    if (source.includes(select.testId)) queryListenerPossible = true;
    for (const [, event] of source.matchAll(/\baddEventListener\b(?:\s*\(\s*['"]([A-Za-z0-9_-]+)['"]\s*,)?/gu)) {
      if (!event) return '';
      if (event === 'change' || event === 'input') queryListenerPossible = true;
    }
    const imports = [...source.matchAll(staticLocalModuleImports)];
    if (imports.length !== [...source.matchAll(/^\s*import\b/gmu)].length) return '';
    for (const [, , specifier] of imports) reachable.add(resolveLocalModule(file, specifier));
  }
  const main = modules.get(entryPaths[0].assetPath);
  const named = [...main.matchAll(localNamedImports)];
  const sourceOf = name => {
    const found = named.find(([, names]) => names.split(',').some(item => item.trim() === name));
    return found && resolveLocalModule(entryPaths[0].assetPath, found[3]);
  };
  const apiPath = sourceOf('getTasks'), api = modules.get(apiPath), board = sourceOf('createBoardRenderer');
  if (!api || !fixedQueryExports(api).some(item => item.name === 'getTasks') || !/export\s+(?:async\s+)?function\s+requestJson\(path\b/u.test(api)
    || !/\bfetch\(path\b/u.test(api) || !/\bawait\s+getTasks\(\)/u.test(main) || !/\bcreateBoardRenderer\(\s*\{/u.test(main)
    || !writablePaths.includes(board) || !/export\s+function\s+createBoardRenderer\s*\(\s*\{\s*document\b/u.test(modules.get(board))) return '';
  if (queryListenerPossible) {
    const setup = unusedSortInitializer(raw, reachable, board, select.testId);
    if (!setup) return '';
    return `${select.id} 已选中 ${select.testId}=${select.value}。${entryPaths[0].assetPath} 调用 createBoardRenderer 和零参 getTasks()；` +
      `${board} 的 ${setup} 内注册了该控件的 change 监听，页面的静态模块中未找到对 ${setup} 的引用。` +
      `请在可写的 ${board} 的 createBoardRenderer 初始化时接入该监听，根据当前查询条件发请求并重绘；保留全量统计和增删、拖放后的刷新。`;
  }
  for (const [file, content] of modules) {
    if (reachable.has(file) || !buildsQuery(content)) continue;
    const builder = content.match(/^\s*export\s+function\s+(\w{1,48})\((\w{1,48})\)\s*\{\s*return\s+`\/api\/tasks\$\{(\w{1,48})\(\2\)\}\s*`\s*;?\s*\}/mu);
    if (!builder || !new RegExp(`export\\s+function\\s+${builder[3]}\\s*\\(`, 'u').test(content)) continue;
    return `${select.id} 已选中 ${select.testId}=${select.value}。${entryPaths[0].assetPath} 仍调用零参 getTasks()，静态加载的模块中未见 change/input 监听，${file} 的 ${builder[1]} 未被加载。` +
      `在可写的 ${board} 的 createBoardRenderer 初始化时接上控件，按当前搜索、筛选及排序组合调用 ${path.posix.basename(apiPath)} 的 requestJson(${builder[1]}(state))，用返回列表重绘。保留全量数据供全局统计，处理新增或拖放后的重绘。`;
  }
  return '';
}

function delayedSearchReset(report, definition, step, view, observation, files) {
  const observedCount = observation?.observed?.count;
  if (step?.op !== 'itemOrder' || observation?.currentGuardSatisfied !== true || !Number.isSafeInteger(observedCount) || observedCount >= step.values.length) return null;
  const earlier = definition.steps.slice(0, definition.steps.indexOf(step)).filter(item => item.session === step.session);
  const actions = earlier.filter(item => ['goto', 'click', 'fill', 'select', 'drag'].includes(item.op));
  const [clear, sort] = actions.slice(-2);
  if (clear?.op !== 'fill' || clear.testId !== 'search-input' || clear.value !== '' || sort?.op !== 'select' || sort.testId !== 'sort-direction'
    || ![clear, sort].every(item => report.checks.some(check => check.id === `BROWSER-${view}-${item.id}` && check.passed === true))) return null;
  const delayed = /\bsetTimeout\s*\(\s*\(\s*\)\s*=>\s*\{\s*state\.q\s*=\s*search\.value\.trim\(\)/u;
  const writeback = /\bsearch\.value\s*=\s*state\.q\b/u;
  const syncOnChange = /\baddEventListener\s*\(\s*["']change["'][^}]{0,500}\bsyncControls\s*\(/u;
  const scripts = files.filter(file => /^public\/.+\.m?js$/u.test(file.path) && delayed.test(file.content)
    && writeback.test(file.content) && syncOnChange.test(file.content)).map(file => file.path).slice(0, 4);
  return scripts.length ? { scripts, clearStepId: clear.id, sortStepId: sort.id } : null;
}

function brokenQueryStartup(files) {
  const api = files.find(file => file.path === 'public/scripts/api.js');
  const query = files.find(file => file.path === 'public/scripts/query.js');
  const board = files.find(file => file.path === 'public/scripts/board.js');
  const fixes = {};
  if (api && query) {
    const helpers = querySuffixExports(withoutBlockComments(api.content));
    const source = withoutBlockComments(query.content);
    const bareQuery = /\bfunction\s+buildQueryString\([^\n]{0,96}\)\s*\{[^]{0,600}\breturn\s+[A-Za-z_$][\w$]*\.toString\(\)\s*;/u;
    const queryBinding = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*buildQueryString\(\)\s*;/u.exec(source);
    const argument = queryBinding?.[1].replace(/\$/gu, '\\$');
    const mismatched = argument && bareQuery.test(source) ? helpers.filter(helper => new RegExp(`\\b${helper.name}\\(\\s*${argument}\\s*\\)`, 'u').test(source)) : [];
    if (mismatched.length) fixes.querySuffix = { file: query.path, api: api.path, helpers: mismatched.map(item => item.name) };
  }
  const disabled = /\bfunction\s+initBoard\s*\(\)\s*\{[^]{0,800}\bsetSubmitDisabled\(true\)\s*;\s*return\s+Promise\.resolve\(\)\s*;\s*\}/u;
  if (board && disabled.test(withoutBlockComments(board.content))) fixes.formReadiness = { file: board.path, function: 'initBoard' };
  return fixes;
}

function browserRepairEvidence(report, definition, files, includeObservedValues, confirmedResult, writablePaths, startupContext) {
  const inlineStyles = files.filter(file => /^public\/.+\.html$/u.test(file.path)
    && /<[a-z][^>]*\sstyle\s*=|<style\b/iu.test(file.content)).map(file => file.path);
  const inlineStyleScripts = new Set(files.filter(file => /^public\/.+\.m?js$/u.test(file.path)
    && /\bdocument\.createElement\s*\(\s*(["'])style\1\s*\)/u.test(withoutBlockComments(file.content))
    && /\bdocument\.head\.(?:append|appendChild|prepend)\s*\(/u.test(file.content)).map(file => file.path));
  let namedExports, missingModules, droppedQueryArguments, bootstrap;
  const assetsByPage = new Map();
  return ['DESKTOP', 'MOBILE'].flatMap(view => {
    const failure = report?.checks?.find(check => check.passed === false && check.id.startsWith(`BROWSER-${view}-`) && check.actual !== '未执行，未获得通过结论');
    if (!failure) {
      const guardId = `BROWSER-${view}-GUARD`;
      const actions = report?.checks?.filter(check => check.id.startsWith(`BROWSER-${view}-`) && check.id !== guardId) ?? [];
      if (actions.length && actions.every(check => check.passed) && report.checks.some(check => check.id === guardId && !check.passed)) {
        return [{ id: guardId, view, hint: '本视口的页面操作已通过，但最终浏览器守卫未通过。检查是否横向溢出、产生控制台错误或发生非预期导航；不要关闭守卫。' }];
      }
      return [];
    }
    const step = definition.steps.find(item => failure.id === `BROWSER-${view}-${item.id}`);
    let observation;
    try { observation = JSON.parse(failure.actual); } catch { /* A non-action failure has no browser observation. */ }
    const { observed, guardFailures } = observation ?? {};
    const guards = ['console_error', 'page_error', 'navigation', 'external_request', 'websocket', 'dialog', 'download']
      .filter(reason => Number.isInteger(guardFailures?.[reason]) && guardFailures[reason] > 0);
    const loadedPage = step?.op === 'goto' && observed?.status === 200 && observed?.sameTarget === true;
    const cssDataImageHint = confirmedResult ? browserCssDataImageHint(step, observation, files) : '';
    const startupRouteHint = confirmedResult && startupContext && guards.includes('console_error')
      ? scopedStartupRouteHint({ step, observation, manifest: { browser: definition }, files, writablePaths, ...startupContext }) : '';
    const missingNamedExports = loadedPage && guards.includes('page_error')
      ? namedExports ??= missingLocalNamedExports(files, 'frontend') : [];
    const unresolvedImports = confirmedResult && loadedPage && (guards.includes('page_error') || guards.includes('console_error'))
      ? missingModules ??= missingLocalModules(files, 'public') : [];
    const destination = loadedPage && guards.includes('console_error') ? step.expectedPath ?? step.path : null;
    if (destination && !assetsByPage.has(destination)) assetsByPage.set(destination, localAssetReferences(files, destination));
    const assets = assetsByPage.get(destination);
    const styleSources = [...inlineStyles, ...(assets?.present ?? []).filter(item => inlineStyleScripts.has(item.assetPath)).map(item => item.assetPath)].slice(0, 12);
    const delayedLoad = step?.op === 'createWithDelayedLoad' ? { listTestId: step.listTestId, countTestId: step.countTestId,
      initialStatus: observed?.initialStatus ?? null, beforeCountRead: observed?.beforeCount != null, createResponseReceived: observed?.postStatus != null,
      note: '首次加载期间，输入、提交、列表和纯数字总数元素必须各有且只有一个。未读到初始总数时先检查定位元素和初始可见性。' } : undefined;
    const observedValue = ['text', 'value'].includes(step?.op) ? observed?.[step.op] : undefined;
    const interactionConsoleFailure = confirmedResult && ['text', 'value'].includes(step?.op)
      && guards.includes('console_error') && observation?.currentGuardSatisfied === false;
    const priorControl = interactionConsoleFailure && definition.steps.slice(0, definition.steps.indexOf(step))
      .findLast(action => action.session === step.session && ['click', 'goto'].includes(action.op));
    const browserControl = priorControl?.op === 'click'
      && report.checks.some(check => check.id === `BROWSER-${view}-${priorControl.id}` && check.passed === true) ? priorControl : null;
    const itemOrder = confirmedResult && includeObservedValues ? browserItemOrderMismatch(definition, step, observation) : null;
    const sortHint = itemOrder && disconnectedSortHint(itemOrder, definition, step, report, view, files, writablePaths);
    if (sortHint) itemOrder.hint = sortHint;
    const bindingMismatch = observed?.count === 1 && typeof observedValue === 'string' ? possibleDomBindingMismatch(files, step.testId) : null;
    const membership = confirmedResult ? browserMissingMembershipEvidence(step, observation, files) : null;
    if (membership) {
      const previous = definition.steps.slice(0, definition.steps.indexOf(step)).findLast(action => action.session === step.session
        && ['click', 'drag', 'goto', 'createWithDelayedLoad'].includes(action.op));
      if (['click', 'drag'].includes(previous?.op) && report.checks.some(check => check.id === `BROWSER-${view}-${previous.id}` && check.passed === true)) {
        membership.missingMembership.afterAction = { id: previous.id, operation: previous.op, testId: previous.testId };
      }
    }
    const percentageSuffix = confirmedResult ? browserMissingPercentageSuffix(step, observation) : null;
    const zeroPercentage = confirmedResult && includeObservedValues ? browserZeroPercentage(step, observation) : null;
    const statsRenderHint = zeroPercentage ? statsRenderCallSiteHint(zeroPercentage, files, writablePaths) : '';
    const queryControl = confirmedResult && precedingQueryControl(report, definition, step, view, observation);
    const queryArguments = queryControl ? droppedQueryArguments ??= possibleDroppedQueryArguments(files) : [];
    const searchReset = confirmedResult ? delayedSearchReset(report, definition, step, view, observation, files) : null;
    const queryStartup = confirmedResult && (guards.includes('console_error') || step?.op === 'click' && step.testId === 'task-save-button')
      ? bootstrap ??= brokenQueryStartup(files) : {};
    const afterEdit = confirmedResult && step?.op === 'count' && step.testId === 'task-card' && observed?.count > step.value
      && definition.steps.slice(0, definition.steps.indexOf(step)).some(action => action.session === step.session
        && action.op === 'click' && action.testId === 'task-edit-button'
        && report.checks.some(check => check.id === `BROWSER-${view}-${action.id}` && check.passed === true));
    const editIdentity = afterEdit ? hiddenEditIdentityMismatch(files) : null;
    const selectOption = confirmedResult && includeObservedValues && step?.op === 'select' && observation?.currentGuardSatisfied === true
      && observed?.count === 1 && observed.visible === true && Buffer.byteLength(step.value) <= 256 ? { testId: step.testId, value: step.value } : null;
    const failedMove = confirmedResult ? browserFailedDragMove(step, observation, files) : null;
    const drag = failedMove ?? (confirmedResult && step?.op === 'drag' && observation?.currentGuardSatisfied === true
      && observed?.sourceCount === 1 && observed.sourceVisible === true && observed.targetCount === 1 && observed.targetVisible === true
      ? { source: step.testId, target: step.targetTestId, movedIntoTarget: typeof observed.movedIntoTarget === 'boolean' ? observed.movedIntoTarget : null,
        hint: observed.movedIntoTarget === undefined
          ? '找到两个元素，但未取得放下后的归属观察。先核对目标 data-testid 自身的实际命中区域，尤其是空列表是否高度为零。只给外层列高度无法修复空列表。也核对源卡片可拖动及原生指针路径。'
          : '实际拖放后卡片没有进入目标。核对目标监听、请求路径和状态持久化，以及刷新后卡片实际渲染在哪一列。' } : null);
    return [{ id: failure.id, view, ...(step ? { operation: step.op, session: step.session, path: step.path, testId: step.testId } : {}),
      ...(includeObservedValues && typeof observedValue === 'string' ? { expected: step.value, actual: observedValue.slice(0, 512) } : {}),
      ...(browserControl ? { interactionBeforeConsoleError: { stepId: browserControl.id, testId: browserControl.testId },
        interactionRepairHint: '已触发控件，控制台错误发生在结果稳定之前。核对当前操作的页面脚本和真实同源请求。若输入按已批准规则可在本地判断为无效，让此操作直接显示精确约定的业务错误且可继续输入，保留独立 HTTP 错误响应。保留通过的正常操作和浏览器守卫。' } : {}),
      ...(itemOrder ? { itemOrder } : {}),
      ...(cssDataImageHint ? { cssDataImageHint } : {}),
      ...(startupRouteHint ? { startupRouteHint } : {}),
      guards, ...(delayedLoad ? { delayedLoad } : {}), ...(Number.isInteger(observed?.status) ? { status: observed.status } : {}),
      ...(Number.isInteger(observed?.count) ? { matches: observed.count, visible: observed.visible === true } : {}),
      ...(step?.op === 'click' && step.itemTestId ? { scopedControl: { itemTestId: step.itemTestId, sourceText: step.sourceText,
        itemCount: Number.isInteger(observed?.itemCount) ? observed.itemCount : null,
        controlCount: Number.isInteger(observed?.controlCount) ? observed.controlCount : null } } : {}),
      ...(bindingMismatch ? { possibleDomBindingMismatch: bindingMismatch } : {}),
      ...(membership ?? {}),
      ...(percentageSuffix ? { completionUnitMissing: true, repairCompletionHint: percentageSuffix.hint } : {}),
      ...(statsRenderHint ? { statsRenderHint } : {}),
      ...(editIdentity ? { editIdentity, repairEditHint: '固定 HTML 的隐藏编辑 ID 只有 id，脚本按 data-testid 查找它。检查编辑保存是否因 ID 丢失走了新增 POST。让填入和读取共用实际可定位的字段或状态，保存编辑只更新原记录。' } : {}),
      ...(queryArguments.length ? { possibleDroppedQueryArguments: queryArguments, queryControl: queryControl.testId,
        repairQueryHint: '固定候选的调用方传入查询后缀或完整同源查询路径，已导入的零参数辅助函数却始终请求固定路径。可写调用方应把完整路径传给已有的 requestJson(fullPath)，或由可写辅助函数使用 requestJson(path + suffix)。保留现有响应处理以及验收操作和断言。' } : {}),
      ...(searchReset ? { searchReset, repairSearchResetHint: '输入清空和排序两个操作都已触发，固定脚本却延迟更新关键词并在排序时把旧词写回输入框。输入事件立即同步关键词（含空值），只延迟请求。排序和筛选不重写关键词；发请求时读取当前组合条件。' } : {}),
      ...(queryStartup.querySuffix ? { querySuffix: queryStartup.querySuffix,
        repairQuerySuffixHint: '固定查询方法把实参拼在 API 路径后，调用方直接传入了裸查询串。为每个非空查询串添加一个 ?，空条件继续传空字符串，避免请求到 /api/taskssort= 等路径。' } : {}),
      ...(queryStartup.formReadiness ? { formReadiness: queryStartup.formReadiness,
        repairFormReadinessHint: '固定 initBoard 禁用了提交后直接返回。保留真实初次加载回调，实际数据加载成功后须恢复创建和编辑的表单就绪状态。' } : {}),
      ...(selectOption ? { selectOption,
        repairSelectHint: '已找到唯一可见的选择控件，但未能选中批准值。核对可选项的精确 value 和启用状态，并保留该值对应的业务行为。' } : {}),
      ...(drag ? { drag } : {}),
      ...(Number.isInteger(observed?.scroll) && observed.scroll > observed.width + 1 ? { width: observed.width, scrollWidth: observed.scroll } : {}),
      ...(missingNamedExports.length ? { possibleMissingNamedExports: missingNamedExports } : {}),
      ...(unresolvedImports.length ? { possibleMissingLocalModules: unresolvedImports } : {}),
      ...(missingNamedExports.length || unresolvedImports.length ? {
        repairModuleHint: '核对固定候选的普通本地导入、相对路径、公开资源路由及目标模块的实际导出。如目标模块只读，在允许的调用方使用已有接口，保留启动及页面错误检查。',
      } : {}),
      ...(assets?.missing.length ? { possibleMissingLocalAssets: assets.missing } : {}),
      ...(assets?.present.length ? { localAssetsToCheck: assets.present } : {}),
      ...(assets?.missing.length ? { repairMissingAssetMountHint: '实际 HTML 已加载固定源码中缺失的文件。若文件由后继任务交付，在报告列出的 htmlPath 移除该 script、link 或预加载；服务器可保留准确路径的预登记。先修复实际标记，单独修改已存在的脚本无法消除这些请求。' } : {}),
      ...(assets && (assets.missing.length || assets.present.length) ? {
        repairAssetHint: '该页面返回成功但报告控制台错误。请核对当前 HTML 的这些本地脚本和样式是否存在，并由应用实际以正确类型返回。提示按常规 public 路径推断，应用也可提供虚拟资源。后续任务尚未产出的资源应等到文件和路由都可用再引用；只读入口无法提供新路径时，使用本次可写且已提供的模块。',
      } : {}),
      ...(guards.includes('console_error') && styleSources.length ? { possibleInlineStyleSources: styleSources,
        hint: '浏览器报告了控制台错误，这些固定文件可能提供 HTML 内联样式或由脚本插入 style 节点。平台 style-src 只允许同源样式。使用已批准的外部样式表，或用外部脚本修改单个真实元素的样式属性。保留平台 CSP。' } : {}),
    }];
  });
}

function missingPageRoutes(report, definition) {
  const failed = new Set(report?.checks?.filter(check => !check.passed && check.actual === 'HTTP 404').map(check => check.id));
  const pages = new Set(definition.browser.steps.filter(step => step.op === 'goto').map(step => step.path));
  return definition.steps.filter(step => step.type === 'request' && step.request.method === 'GET' && pages.has(step.request.path)
    && step.request.assertions.some(assertion => assertion.op === 'status' && assertion.value === 200 && failed.has(assertion.id))).map(step => step.request.path);
}

export function httpPageControlFeedback(report, binding, manifest, engineeringContract) {
  if (report?.status !== 'failed' || !manifest || !confirmedHttp(report, binding, manifest)) return {};
  const hint = httpPageControlHint(manifest.steps, engineeringContract, report.checks);
  return hint ? { pageControlHint: hint } : {};
}

function httpIngressFeedback(report, definition) {
  const failed = new Set(report?.checks?.filter(check => check.passed === false && check.actual === 'HTTP 404').map(check => check.id));
  if (!failed.size) return {};
  const routes = new Map();
  for (const step of definition.steps) {
    const requests = step.type === 'concurrent' ? step.requests : step.type === 'request' ? [step.request] : [];
    for (const request of requests) {
      const mismatch = request.assertions.some(assertion => failed.has(assertion.id)
        && (assertion.op === 'status' && assertion.value !== 404 || assertion.op === 'statusIn' && !assertion.value.includes(404)));
      if (!mismatch) continue;
      const pathname = request.path.split('?', 1)[0];
      if (pathname.length > 192 || !/^(?:\/(?:[A-Za-z0-9_.-]+|\$\{[A-Za-z][A-Za-z0-9_]{0,31}\}))*\/?$/u.test(pathname)) continue;
      const path = pathname.split('/').map(segment => /^(?:\d+|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.test(segment) ? ':id' : segment).join('/');
      routes.set(`${request.method} ${path}`, { method: request.method, path });
      if (routes.size >= 8) break;
    }
    if (routes.size >= 8) break;
  }
  return routes.size ? { unexpectedHttp404: [...routes.values()],
    httpIngressHint: '当前清单在以下方法和路径上得到非预期 404。先检查共享应用入口是否将请求转发给实际处理该方法及路径的模块，再核对记录存在性和参数校验。' } : {};
}

function approvedQueryIngressPaths(engineeringContract) {
  const routes = Array.isArray(engineeringContract?.routes) ? engineeringContract.routes : [];
  return [...new Set(routes.filter(route => route?.method === 'GET' && typeof route.path === 'string'
    && /^\/(?:[A-Za-z0-9_.:-]+(?:\/[A-Za-z0-9_.:-]+)*)?$/u.test(route.path)
    && typeof route.request === 'string' && /查询(?:字符串)?参数|查询串|\bquery(?:[ -]+string)?[ -]+param(?:eter)?s?\b/iu.test(route.request))
    .map(route => route.path))].sort().slice(0, 24);
}

// Recognize the fixed app handoff that explicitly replaces the request target
// after stripping its query. Other ingress styles rely on normal verification.
function queryIngressLoss(app) {
  const content = app?.content;
  if (typeof content !== 'string') return null;
  const source = withoutBlockComments(content).replace(/^[\t ]*\/\/[^\r\n]*/gmu, '');
  const stripsSearch = /\bfunction\s+splitPath\s*\(\s*rawPath\s*\)\s*\{\s*const\s+qIndex\s*=\s*rawPath\.indexOf\(\s*(['"])\?\1\s*\)\s*;\s*if\s*\(\s*qIndex\s*===\s*-1\s*\)\s*return\s+rawPath\s*;\s*return\s+rawPath\.slice\(\s*0\s*,\s*qIndex\s*\)\s*;?\s*\}/u;
  const binding = /\bconst\s+rawPath\s*=\s*(?:typeof\s+request\.path\s*===\s*(['"])string\1\s*\?\s*)?request\.path(?:\s*:\s*(['"])\/\2)?\s*;\s*const\s+pathname\s*=\s*splitPath\(\s*rawPath\s*\)\s*;/u;
  const overwrite = /\bconst\s+normalized\s*=\s*\{\s*\.\.\.request\s*,\s*method\s*,\s*path\s*:\s*rawPath\s*,\s*pathname\s*\}\s*;\s*const\s+routeRequest\s*=\s*\{\s*\.\.\.normalized\s*,\s*path\s*:\s*pathname\s*\}\s*;/u;
  if (!stripsSearch.test(source) || !binding.test(source) || !overwrite.test(source)
    || /(?:\.(?:query|rawPath|rawUrl|searchParams)\b|\b(?:query|rawPath|rawUrl|searchParams)\s*:)/u.test(source)) return null;
  const endpoints = ['/api/tasks', '/api/stats'].filter((_, index) => index === 0
    ? /\bhandleTasks\(\s*db\s*,\s*routeRequest\s*\)/u.test(source)
    : /\bhandleStats\(\s*db\s*,\s*routeRequest\s*\)/u.test(source));
  return endpoints.length ? { file: app.path, endpoints } : null;
}

function httpQueryIngressFeedback(report, definition, files) {
  const loss = queryIngressLoss(files.find(file => file.path === 'src/app.mjs'));
  if (!loss) return {};
  const checks = new Map(report.checks.map(check => [check.id, check]));
  const routes = definition.steps.filter(step => {
    const request = step.request;
    if (step.type !== 'request' || request.method !== 'GET') return false;
    const separator = request.path.indexOf('?');
    if (separator < 0 || !loss.endpoints.includes(request.path.slice(0, separator))) return false;
    const params = new URLSearchParams(request.path.slice(separator + 1));
    return ['q', 'priority', 'sort', 'order'].some(key => params.has(key))
      && request.assertions.some(rule => ['status', 'statusIn'].includes(rule.op) && checks.get(rule.id)?.passed === true)
      && request.assertions.some(rule => ['jsonLength', 'jsonEquals'].includes(rule.op) && checks.get(rule.id)?.passed === false);
  }).map(step => step.request.path.split('?', 1)[0]);
  return routes.length ? { queryIngressLoss: { file: loss.file, paths: [...new Set(routes)],
    hint: '入口从原 path 切掉查询串用于匹配，转发时又把处理模块收到的 path 覆盖成 pathname，未携带任何原始查询。核对入口的写权限；在已授权的入口中保留原 path，或显式传递原始查询参数。保留全部 HTTP 和浏览器验收。',
  } } : {};
}

function artifactFailureCounts(checks, step) {
  const actual = checks.find(check => check.id === `ARTIFACT_${step.id}` && check.passed === false && check.executed === true)?.actual;
  if (typeof actual !== 'string' || actual.length > 4096) return null;
  try { return JSON.parse(actual); } catch { return null; }
}

function missingReadmeDirectories(artifact, files) {
  const readme = files.get(artifact.readme);
  if (!readme) return [];
  const visible = readme.replace(/<!--[\s\S]*?-->/gu, value => value.replace(/[^\r\n]/gu, ' '));
  const roots = /(?<![\p{L}\p{N}_:/\\.-])(src|public|migrations|tests|docs)\/(?![\p{L}\p{N}_./-])/gu;
  const seen = new Set(), missing = [];
  for (const [index, line] of visible.split(/\r?\n/u).entries()) {
    for (const [, root] of line.matchAll(roots)) {
      const directory = `${root}/`;
      if (seen.has(directory) || [...files.keys()].some(file => file.startsWith(directory))) continue;
      seen.add(directory);
      missing.push({ file: artifact.readme, line: index + 1, directory });
    }
  }
  return missing;
}

async function confirmedReadmeTreeDescriptions(artifact, source, counts) {
  const readme = source.find(file => file.path === artifact.readme);
  if (!readme) return [];
  const baseline = await verifyArtifact({ artifact, files: source });
  if (baseline.actual.invalidReferenceCount !== counts.invalidReferenceCount) return [];
  const lines = readme.content.split(/\r?\n/u), findings = [];
  const annotatedEntry = /^([ \t]*(?:[│|][ \t]+)*(?:(?:[├└]─{1,3}|[|`+\\]--)[ \t]+)?[\p{L}\p{M}\p{N}_.-]+\/?)[ \t]{2,}(\S.*)$/u;
  let fence, probes = 0;
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (!fence) continue;
    const found = annotatedEntry.exec(line);
    if (!found || /^(?:#|\/\/|—|–|←)/u.test(found[2]) || !/[\\%:]|\/api\//u.test(found[2])) continue;
    const copy = [...lines]; copy[index] = `${found[1]} # ${found[2]}`;
    const result = await verifyArtifact({ artifact, files: source.map(file => file === readme ? { ...file, content: copy.join('\n') } : file) });
    if (result.actual.invalidReferenceCount < counts.invalidReferenceCount) findings.push({ file: artifact.readme, line: index + 1 });
    if (++probes >= 12 || findings.length >= 4) break;
  }
  return findings;
}

function literalAsyncExportMismatches(artifact, files) {
  const mismatches = [];
  for (const file of artifact.paths) {
    const source = files.get(file)?.replace(/\/\*[\s\S]*?\*\//gu, value => value.replace(/[^\r\n]/gu, ' '));
    if (!source || !/^[\t ]*async function readText\(([A-Za-z_$][\w$]*)\)\s*\{\s*return readFile\(new URL\(`\.\.\/\$\{\1\}`,\s*import\.meta\.url\),\s*['"]utf8['"]\);\s*\}/mu.test(source)) continue;
    const reads = [...source.matchAll(/^[\t ]*const ([A-Za-z_$][\w$]{0,63}) = await readText\((['"])(public\/[A-Za-z0-9_.\/-]{1,180}\.m?js)\2\);[\t ]*$/gmu)];
    for (const [index, line] of source.split(/\r?\n/u).entries()) {
      const tested = /^[\t ]*assert\.ok\(([A-Za-z_$][\w$]{0,63})\.includes\((['"])(export function ([A-Za-z_$][\w$]{0,63}))\2\)\);[\t ]*$/u.exec(line);
      if (!tested) continue;
      const [, variable, , literal, name] = tested, bindings = reads.filter(read => read[1] === variable);
      if (bindings.length !== 1) continue;
      const modulePath = bindings[0][3], module = files.get(modulePath);
      if (!module || module.includes(literal)) continue;
      const exports = withoutBlockComments(module).matchAll(/^[\t ]*export[\t ]+async[\t ]+function[\t ]+([A-Za-z_$][\w$]{0,63})[\t ]*\(/gmu);
      if (![...exports].some(exported => exported[1] === name)) continue;
      mismatches.push({ file, line: index + 1, module: modulePath, name, actualExport: 'async function' });
      if (mismatches.length === 4) return mismatches;
    }
  }
  return mismatches;
}

async function artifactRepairFeedback(checks, definition, source) {
  if (!Array.isArray(checks) || !checks.some(check => check.id?.startsWith('ARTIFACT_') && check.passed === false && check.executed === true)) return {};
  const files = new Map(source.map(file => [file.path, file.content]));
  const absentReadmeDirectories = [], candidateTestLiteralExports = [], ambiguousReadmeTreeLines = [], readmeTechnology = [];
  for (const step of definition.steps.filter(step => step.type === 'artifact')) {
    const counts = artifactFailureCounts(checks, step);
    if (step.artifact.kind === 'layout' && Number.isSafeInteger(counts?.invalidReferenceCount) && counts.invalidReferenceCount > 0) {
      absentReadmeDirectories.push(...missingReadmeDirectories(step.artifact, files));
      ambiguousReadmeTreeLines.push(...await confirmedReadmeTreeDescriptions(step.artifact, source, counts));
    }
    if (step.artifact.kind === 'node-tests' && Number.isSafeInteger(counts?.failed) && counts.failed > 0) {
      candidateTestLiteralExports.push(...literalAsyncExportMismatches(step.artifact, files));
    }
    if (step.artifact.kind === 'readme' && counts?.technology === false) {
      const text = files.get(step.artifact.path)?.replace(/<!--[\s\S]*?-->/gu, '') ?? '';
      const terms = [['Node.js', /\bNode(?:\.js)?\b/iu], ['SQLite', /\bSQLite\b/iu], ['HTML', /\bHTML\b/iu], ['CSS', /\bCSS\b/iu], ['JavaScript', /\bJavaScript\b/iu]];
      const missing = terms.filter(([, pattern]) => !pattern.test(text)).map(([label]) => label);
      if (missing.length) readmeTechnology.push({ file: step.artifact.path, missing });
    }
  }
  if (!absentReadmeDirectories.length && !candidateTestLiteralExports.length && !ambiguousReadmeTreeLines.length && !readmeTechnology.length) return {};
  return { artifactRepair: { absentReadmeDirectories: absentReadmeDirectories.slice(0, 4), candidateTestLiteralExports: candidateTestLiteralExports.slice(0, 4),
    ...(ambiguousReadmeTreeLines.length ? { ambiguousReadmeTreeLines: ambiguousReadmeTreeLines.slice(0, 4),
      readmeHint: '这些 README 目录树行把无分隔的说明误当成路径。用 # 明确分隔注释，或改为在代码块外列出实际完整相对路径及其说明。真实目录和文件必须继续完整列出。' } : {}),
    ...(readmeTechnology.length ? { readmeTechnology: readmeTechnology.slice(0, 4),
      technologyHint: 'README 应解释真实技术栈，并写出列出的技术名称。HTML5、CSS3 或 ES Modules 的写法仍可保留，但须同时写清 HTML、CSS 和 JavaScript 的职责。' } : {}),
    hint: 'README 只记录确实交付的目录。候选项目测试若用同步函数声明的字面字符串检查现有异步导出，保留真实断言，改用准确的导出约定或可验证的实际行为。保持业务代码和平台批准清单的已有验收条件。' } };
}

function safeStartupDiagnostic(report, files) {
  const value = report?.startupDiagnostic;
  if (!value || value.phase !== 'startup' || !startupCodes.has(value.code) || Object.keys(value).some(key => !['phase', 'code', 'sourceLocation'].includes(key))) return undefined;
  let sourceLocation;
  if (value.sourceLocation !== undefined) {
    const location = value.sourceLocation, file = files.find(file => file.path === location?.name);
    if (!file || Object.keys(location).some(key => !['name', 'line'].includes(key)) || !Number.isInteger(location.line) || location.line < 1
      || !file.content.split(/\r?\n/u)[location.line - 1]?.trim()) return undefined;
    sourceLocation = { name: location.name, line: location.line };
  }
  return { phase: 'startup', code: value.code, ...(sourceLocation ? { sourceLocation } : {}) };
}

function startupModuleFeedback(startup, files) {
  if (startup?.code !== 'application_module_failed') return startup;
  const possibleMissingNamedExports = missingLocalNamedExports(files, 'server')
    .sort((left, right) => canonicalJSON(left).localeCompare(canonicalJSON(right)));
  const possibleMissingLocalModules = missingLocalModules(files, 'src');
  if (!possibleMissingNamedExports.length && !possibleMissingLocalModules.length) return startup;
  return { ...startup, ...(possibleMissingNamedExports.length ? { possibleMissingNamedExports } : {}),
    ...(possibleMissingLocalModules.length ? { possibleMissingLocalModules } : {}),
    repairModuleHint: '先核对固定候选的相对导入路径、同名文件和目标模块的实际导出。模块只读时，在本次可写的调用方使用其已有接口。保留原启动和验收规则。',
  };
}

function datasetPhases(definition) {
  return ['DESKTOP', 'MOBILE'].flatMap(view => browserScenarioGroups(definition.browser).map(group => `browser-${view}${group.id ? `-${group.id}` : ''}`))
    .concat(definition.browser.steps.filter(step => step.op === 'createWithDelayedLoad').flatMap(step => [`race-DESKTOP-${step.id}`, `race-MOBILE-${step.id}`]));
}
function completeEvolutionDatasets(record, version, binding, definition) {
  if (record.evolutionSource === undefined) return record.evolutionSeedHash === undefined && record.evolutionHistory === undefined;
  const source = record.evolutionSource, expected = datasetPhases(definition), web = version.acceptance?.browser?.dataset;
  if (source.version !== 1 || source.kind !== 'evolution_source_only' || source.reuseValidation !== false || record.evolutionSeedHash !== hash(canonicalJSON(source)) || !completeEvolutionRecipe(record)
    || !baseKeys.every(key => source.targetBinding?.[key] === record[key]) || !Array.isArray(web) || web.length !== expected.length) return false;
  const matches = (receipt, phase) => receipt?.version === 1 && receipt.kind === 'planned_verification_dataset' && receipt.phase === phase && receipt.seedHash === record.evolutionSeedHash
    && candidateKeys.every(key => receipt.binding?.[key] === binding[key]) && receipt.inputSnapshotHash === source.snapshot?.snapshotHash
    && receipt.migrationRevision === source.migration?.revision && receipt.operationsHash === source.migration?.operationsHash
    && ['migrationReceiptHash', 'databaseHash', 'schemaHash', 'rowsHash'].every(key => /^[a-f0-9]{64}$/u.test(receipt[key] ?? ''))
    && /^[A-Za-z0-9_-]{1,128}$/u.test(receipt.migrationId ?? '') && receipt.terminationConfirmed === true && Array.isArray(receipt.processes) && receipt.processes.length > 0
    && receipt.processes.every(process => process.kind === 'dataset_migration' && process.status === 'stopped' && process.exitCode === 0 && process.terminationConfirmed === true);
  return matches(version.selfCheck?.dataset, 'self_check') && matches(version.acceptance?.test?.dataset, 'http')
    && expected.every(phase => web.filter(receipt => matches(receipt, phase)).length === 1)
    && new Set([version.selfCheck.dataset, version.acceptance.test.dataset, ...web].map(receipt => receipt.migrationId)).size === expected.length + 2;
}
function completeEvolutionRecipe(record) {
  try { const normalized = normalizeMigrationPlan(record.evolutionMigration); return canonicalJSON(normalized) === canonicalJSON(record.evolutionMigration)
    && hash(JSON.stringify(normalized)) === record.evolutionSource.migration.operationsHash && hash(canonicalJSON(record.evolutionInputSchema)) === record.evolutionSource.inputSchemaMetadataHash; } catch { return false; }
}
function historicalSummary(record) {
  const version = record.versions.at(-1), origin = record.evolutionSource;
  return freezeData({ version: 1, purpose: 'taskflow/evolution-validation-history/v1', seedHash: record.evolutionSeedHash, candidateCommit: record.candidateCommit,
    sourceHash: version.sourceHash, manifestHash: record.manifestHash, inputSnapshotHash: origin.snapshot.snapshotHash, inputSchemaHash: origin.snapshot.schemaHash,
    migrationRevision: origin.migration.revision, operationsHash: origin.migration.operationsHash,
    datasetReceiptsHash: hash(canonicalJSON([version.selfCheck.dataset, version.acceptance.test.dataset, ...version.acceptance.browser.dataset])) });
}
function regularHistoricalFile(filename) {
  for (let parent = path.dirname(filename);; parent = path.dirname(parent)) { const stat = lstatSync(parent); need(stat.isDirectory() && !stat.isSymbolicLink() && path.resolve(realpathSync(parent)).toLowerCase() === path.resolve(parent).toLowerCase(), '历史源码目录已变化。'); if (parent === path.dirname(parent)) break; }
  const stat = lstatSync(filename); need(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 2 * 1024 * 1024, '历史源码文件已变化。'); const bytes = readFileSync(filename); need(bytes.length === stat.size, '历史源码文件读取不完整。'); return bytes;
}
function historicalCodeAudit(record, expectedFiles, shell) {
  const files = []; let entries = 0;
  const walk = (directory, relative) => { const stat = lstatSync(directory); need(stat.isDirectory() && !stat.isSymbolicLink(), '历史源码目录无效。'); for (const entry of readdirSync(directory, { withFileTypes: true })) { need(++entries <= 512 && !entry.isSymbolicLink(), '历史源码目录超限或包含链接。'); const name = `${relative}/${entry.name}`, filename = path.join(directory, entry.name); if (entry.isDirectory()) walk(filename, name); else { need(entry.isFile(), '历史源码不是普通文件。'); files.push({ path: name, content: new TextDecoder('utf-8', { fatal: true }).decode(regularHistoricalFile(filename)) }); } } };
  for (const relative of ['src', 'public', 'migrations', 'tests', 'docs']) { try { walk(path.join(record.workspace, relative), relative); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  try { files.push({ path: 'README.md', content: new TextDecoder('utf-8', { fatal: true }).decode(regularHistoricalFile(path.join(record.workspace, 'README.md'))) }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  need(sourceHash(files) === sourceHash(expectedFiles) && sourceHash(files) === record.versions.at(-1).sourceHash, '历史候选源码已变化。');
  for (const file of shell) need(hash(regularHistoricalFile(path.join(record.workspace, file.path))) === hash(file.content), '历史保护运行文件已变化。');
  const head = regularHistoricalFile(path.join(record.workspace, '.git/HEAD')).toString('utf8').trim(); let commit = head;
  if (head.startsWith('ref: ')) { const ref = head.slice(5); need(/^refs\/[A-Za-z0-9_./-]+$/u.test(ref) && !ref.split('/').some(part => !part || part === '.' || part === '..'), '历史Git引用无效。'); try { commit = regularHistoricalFile(path.join(record.workspace, '.git', ...ref.split('/'))).toString('utf8').trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; commit = regularHistoricalFile(path.join(record.workspace, '.git/packed-refs')).toString('utf8').split('\n').find(line => line.endsWith(` ${ref}`))?.split(' ')[0]; } }
  need(commit === record.candidateCommit, '历史Git提交已变化。');
}

/** Frozen past validation only: no fresh task, seed, data, merge or execution authority. */
export function assertPlannedEvolutionAcceptance(record, manifest) {
  const proof = historicalEvolutionProof.get(record);
  need(proof && proof.manifest === manifest && proof.recordHash === recordHash(record) && proof.manifestHash === hash(canonicalJSON(manifest)) && completeEvolutionRecipe(record), '没有对应原始演进验收历史证明。');
  historicalCodeAudit(record, proof.files, proof.shell); need(canonicalJSON(historicalSummary(record)) === canonicalJSON(proof.summary), '演进验收历史内容已变化。'); return proof.summary;
}

function completeAcceptedRecord(record, manifest, executionPolicy = plannedExecutionPolicyHash, reviewPolicy = projectReviewPolicy.hash, browserPolicy = browserScenarioPolicyHash) {
  try {
    assertCompiledManifest(manifest, Object.fromEntries(baseKeys.map(key => [key, record?.[key]])));
    const definition = compiledManifestDefinition(manifest), version = record?.versions?.at(-1), gate = version?.acceptance, binding = gate?.binding;
    return (!isTaskCompiledManifest(manifest) || record.taskExecution?.taskId === definition.executionScope.taskId && record.taskId === definition.executionScope.taskId
      && record.taskExecution.taskDefinitionHash === definition.executionScope.taskDefinitionHash && record.taskExecution.taskSetHash === definition.taskSetHash)
      && record.status === 'accepted' && record.profileId === 'planned-web-v1' && record.providerKind === 'model' && record.reviewerKind === 'model'
      && record.terminationConfirmed === true && [...baseKeys, 'taskId', 'attemptId'].every(key => record[key] === binding?.[key])
      && record.executorPolicyHash === executionPolicy && record.acceptanceStatus === 'passed' && gate?.status === 'passed'
      && record.manifestHash === definition.manifestHash && /^[a-f0-9]{64}$/u.test(browserPolicy) && record.browserPolicyHash === browserPolicy
      && /^[a-f0-9]{64}$/u.test(reviewPolicy) && record.reviewPolicyHash === reviewPolicy
      && binding?.candidateCommit === record.candidateCommit && binding.candidateCommit === version.commit && binding.sourceHash === version.sourceHash
      && /^[a-f0-9]{40}$/u.test(binding.candidateCommit) && binding.manifestHash === definition.manifestHash && binding.browserPolicyHash === browserPolicy
      && binding.reviewPolicyHash === reviewPolicy && completeHttp(version.selfCheck, binding, definition) && completeHttp(gate.test, binding, definition)
      && completeBrowser(gate.browser, binding, definition, browserPolicy) && completeEvolutionDatasets(record, version, binding, definition) && gate.review?.status === 'completed' && gate.review.policyHash === reviewPolicy
      && candidateKeys.every(key => gate.review.binding?.[key] === binding[key]) && gate.review.openBlockingIssues === 0
      && Array.isArray(gate.review.issues) && !gate.review.issues.some(item => item.severity === 'blocking')
      && Array.isArray(gate.issues) && gate.issues.every(item => item.severity !== 'blocking' || item.status === 'resolved' && item.checkedCommit === binding.candidateCommit)
      && candidateOriginsMatch(record)
      && completeCurrentReviewCalls(record, gate.review, binding)
      && record.modelCalls.length > 0 && record.modelCalls.every(item => hasCompletePlannedModelReceipt(item)
        && [...baseKeys, 'taskId', 'attemptId'].every(key => item[key] === record[key]))
      && record.totalModelCalls === record.modelCalls.filter(item => item.kind === 'model' && item.dispatched !== false).length;
  } catch { return false; }
}

function candidateOriginsMatch(record) {
  const versions = record.versions, replay = record.sourceReplay, revalidation = record.candidateRevalidation;
  if (revalidation && (replay || record.revalidatedBase || versions.length !== 1 || versions[0].attempt !== 0
    || versions[0].commit !== revalidation.candidateCommit || versions[0].sourceHash !== revalidation.sourceHash
    || record.modelCalls.some(call => call.role === 'coding'))) return false;
  if (replay && !(record.taskExecution?.integration === false && replay.version === 1 && replay.taskId === record.taskId
    && versions[0]?.attempt === 0 && versions[0].sourceHash === replay.sourceHash && replay.shellHash === record.shellHash
    && replay.sourceTaskManifestHash === record.manifestHash && replay.baseSourceHash === (record.initialSource ?? record.taskSeed)?.sourceHash
    && typeof replay.sourceReportPath === 'string' && path.isAbsolute(replay.sourceReportPath)
    && /^[a-f0-9]{40}$/u.test(replay.candidateCommit) && [replay.sourceReportHash, replay.filesHash].every(value => /^[a-f0-9]{64}$/u.test(value)))) return false;
  const inherited = record.revalidatedBase === true;
  if (inherited && (replay || !record.taskExecution || !record.initialSource || versions[0]?.attempt !== 0
    || versions[0].sourceHash !== record.initialSource.sourceHash || record.baseCommit !== record.initialSource.sourceCommit)) return false;
  return versions.every((version, index) => version.attempt === 0 ? (Boolean(replay) || inherited || Boolean(revalidation)) && index === 0
    : record.modelCalls.filter(call => call.role === 'coding' && call.attempt === version.attempt && call.finishReason === 'stop').length === 1);
}

function completeCurrentReviewCalls(record, review, binding) {
  const calls = record.modelCalls.filter(call => call.role === 'review' && call.candidateCommit === binding.candidateCommit && call.inputSourceHash === binding.sourceHash);
  const primary = calls.at(-1);
  return calls.length > 0 && primary.id === review.primaryCallId && primary.errorCode === null && primary.finishReason === 'stop'
    && (primary.reviewWireVersion !== 2 || review.evidenceOrigin === projectReviewEvidenceOrigin)
    && calls.slice(0, -1).every(call => call.reviewWireVersion === 2 && call.errorCode === 'proposal_invalid' && call.finishReason === 'stop' && hasCompletePlannedModelReceipt(call)
      && call.reviewRejection?.version === 1 && call.reviewRejection.code === 'invalid_model_response' && call.reviewRejection.callId === call.id && call.reviewRejection.receiptHash === call.receiptHash
      && call.reviewRejection.candidateCommit === binding.candidateCommit && call.reviewRejection.inputSourceHash === binding.sourceHash);
}

function resolvedReviewBehavior(gate, candidateCommit, priorIssues) {
  if (gate?.review?.status !== 'completed' || gate.binding?.candidateCommit !== candidateCommit
    || gate.review.binding?.candidateCommit !== candidateCommit) return [];
  const knownIds = new Set(priorIssues.map(issue => issue.id));
  return gate.issues.filter(issue => issue.severity === 'blocking' && issue.status === 'resolved' && issue.checkedCommit === candidateCommit
    && knownIds.has(issue.id) && gate.review.resolutions.some(item => item.id === issue.id && item.status === 'resolved' && item.reason === issue.resolution))
    .map(({ id, file, message, resolution, checkedCommit }) => ({ id, file, message, resolution, checkedCommit, status: 'resolved' }));
}

// Diagnostic evidence from a signed historical worker. This does not issue an acceptance capability.
export function historicalReviewedGate(record, version, manifest) {
  try {
    const gate = version.acceptance, review = gate.review, binding = { ...record, candidateCommit: version.commit, sourceHash: version.sourceHash };
    return record.profileId === 'planned-web-v1' && record.providerKind === 'model' && record.reviewerKind === 'model' && record.terminationConfirmed === true
      && manifest.manifestHash === record.manifestHash && /^[a-f0-9]{40}$/u.test(version.commit)
      && [version.sourceHash, record.reviewPolicyHash, record.browserPolicyHash].every(value => /^[a-f0-9]{64}$/u.test(value))
      && review.status === 'completed' && review.policyHash === record.reviewPolicyHash && gate.errors.length === 0
      && candidateKeys.every(key => gate.binding[key] === binding[key] && review.binding[key] === binding[key])
      && completeHttp(version.selfCheck, binding, manifest) && completeHttp(gate.test, binding, manifest)
      && gate.browser.status === 'passed' && boundBrowserReport(gate.browser, binding, manifest, record.browserPolicyHash)
      && gate.browser.checks.every(check => check.passed === true) && completeCurrentReviewCalls(record, review, binding)
      && record.modelCalls.every(call => hasCompletePlannedModelReceipt(call) && call.manifestHash === record.manifestHash
        && [...baseKeys, 'taskId', 'attemptId'].every(key => call[key] === record[key]));
  } catch { return false; }
}

/** A parsed report or model completion statement cannot replace the original execution identity. */
export function isPlannedWebTaskAccepted(record, manifest) {
  try { const proof = verifiedExecutions.get(record); proof?.assertDataset?.(); return proof?.manifest === manifest && proof.hash === recordHash(record) && completeAcceptedRecord(record, manifest); }
  catch { return false; }
}

/** The original failed integration alone can ask its controller to rework exact upstream owners. */
export function plannedIntegrationRework(record, manifest) {
  try {
    const proof = integrationReworks.get(record);
    if (!proof || proof.manifest !== manifest || proof.hash !== recordHash(record) || record.status !== 'failed'
      || record.errorCode !== 'integration_rework_required' || record.terminationConfirmed !== true) return null;
    proof.assertCurrent(); return proof.value;
  } catch { return null; }
}

/** Recovery authorizes the same historical delivery; it never recreates a new task pass or original brand. */
export function isPlannedWebDeliveryAccepted({ record, manifest, checkpoint, executionId } = {}) {
  if (isTaskCompiledManifest(manifest)) return false;
  if (previousWorkerDeliveryPolicies.some(policy => policy.executor === record?.executorPolicyHash)) {
    const purpose = record.evolutionSource ? 'taskflow/planned-worker-evolution-accepted/v1' : 'taskflow/planned-worker-accepted/v1';
    try {
      assertPlannedCheckpoint(checkpoint, { executionId, record, manifest, policyHash: record.executorPolicyHash, purpose });
      return completeAcceptedRecord(record, manifest, record.executorPolicyHash, record.reviewPolicyHash, record.browserPolicyHash);
    } catch { return false; }
  }
  if (record?.evolutionSource !== undefined) {
    if (!completeAcceptedRecord(record, manifest)) return false;
    const evidence = { executionId, record, manifest, policyHash: plannedExecutionPolicyHash };
    for (const purpose of ['taskflow/planned-evolution-accepted/v1', 'taskflow/planned-worker-evolution-accepted/v1']) {
      try { return assertPlannedCheckpoint(checkpoint, { ...evidence, purpose }); } catch { /* Try the other trusted publication format. */ }
    }
    return false;
  }
  if (isPlannedWebTaskAccepted(record, manifest)) return true;
  try { assertPlannedCheckpoint(checkpoint, { executionId, record, manifest, policyHash: plannedExecutionPolicyHash }); return completeAcceptedRecord(record, manifest); }
  catch { return false; }
}

/** Trusted controller only: the manifest must be approved before any model or candidate code starts. */
export function startPlannedWebExecution({ outputDir, binding, task, manifest, parentManifest, provider, reviewer, executable = process.env.EXECUTION_SANDBOX_EXE,
  providerKind = 'model', reviewerKind = 'model', signal, initialSource, initialTaskBase, evolutionSeed, taskExecution, completedTaskHistory = [], repairNote, priorDiagnosis, taskRepairAdvice, retrySource, verifiedRetryGrant, candidateRevalidationPermit, revalidateBase = false, maxCalls = 3, maxReviewCalls = 3, timeoutMs = PLANNED_EXECUTION_TIMEOUT_MS, assertCurrent, onEvent = () => {} } = {}) {
  need(binding && typeof binding === 'object' && typeof assertCurrent === 'function', '执行必须绑定当前规划和可信同步门禁。');
  const identity = Object.fromEntries([...baseKeys, 'taskId'].map(key => [key, binding[key]]));
  need(['projectId', 'runId', 'taskId'].every(key => /^[A-Za-z0-9_-]{1,128}$/u.test(identity[key] ?? '')) && ['specRevision', 'planRevision'].every(key => /^[a-f0-9]{64}$/u.test(identity[key] ?? '')), '规划执行身份无效。');
  const planBinding = Object.fromEntries(baseKeys.map(key => [key, identity[key]]));
  assertCompiledManifest(manifest, planBinding);
  const definition = compiledManifestDefinition(manifest); need(definition.browser, '通用执行须先认可联合HTTP与浏览器清单。');
  need(typeof provider === 'function' && typeof reviewer === 'function' && ['model', 'trusted_fixture'].includes(providerKind) && ['model', 'diagnostic'].includes(reviewerKind), '缺少受控编码和独立Review。');
  need(signal === undefined || signal instanceof AbortSignal, '取消信号无效。');
  need(Number.isInteger(maxCalls) && maxCalls >= (revalidateBase === true || candidateRevalidationPermit ? 0 : 1) && maxCalls <= 5
    && Number.isInteger(maxReviewCalls) && maxReviewCalls >= 1 && maxReviewCalls <= 5
    && Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= PLANNED_EXECUTION_TIMEOUT_MS, '执行预算无效。');
  const taskData = structuredClone(task);
  need(taskData && Array.isArray(taskData.tasks) && taskData.tasks.length > 0 && Buffer.byteLength(JSON.stringify(taskData)) <= 96000, '确认工程任务无效或超限。');
  delete taskData.browserSelectOptions;
  delete taskData.httpReadbackExamples;
  delete taskData.browserDeleteConfirmation;
  delete taskData.browserCardActions;
  delete taskData.editIdentityBinding;
  delete taskData.reviewScope;
  delete taskData.deliveryShell;
  delete taskData.currentPackageEvidence;
  delete taskData.requiredRepositoryPaths;
  validateTaskWriteConflicts(taskData.tasks);
  const allPaths = new Set(taskData.tasks.flatMap(item => item.writePaths ?? item.suggestedFiles));
  need(allPaths.has('src/app.mjs'), '规划须包含平台约定的src/app.mjs入口。');
  validateProjectFiles([...allPaths].map(path => ({ path, content: '' })));
  let executionTask = null;
  if (taskExecution !== undefined) {
    const selected = copyBrowserScenarioData(taskExecution, 4096);
    need(Object.keys(selected).every(key => ['attemptId', 'integration'].includes(key)) && /^[A-Za-z0-9_-]{1,128}$/u.test(selected.attemptId ?? '')
      && (selected.integration === undefined || typeof selected.integration === 'boolean'), '逐任务执行必须绑定控制器认领的尝试。');
    need(hash(canonicalJSON(taskData.tasks)) === definition.taskSetHash, '逐任务执行的完整任务集合与批准文件范围不同。');
    executionTask = taskData.tasks.find(item => item.id === identity.taskId);
    need(executionTask, '逐任务执行未绑定确认计划中的任务。');
    if (selected.integration === true) {
      need(!isTaskCompiledManifest(manifest), '集成验收必须使用完整批准清单。');
      const byId = new Map(taskData.tasks.map(item => [item.id, item])), ancestors = new Set();
      const visit = item => { for (const id of item.dependsOn) if (!ancestors.has(id)) { ancestors.add(id); visit(byId.get(id)); } };
      visit(executionTask);
      need(ancestors.size === taskData.tasks.length - 1, '最终集成任务必须依赖所有开发任务。');
    } else need(isTaskCompiledManifest(manifest) && definition.executionScope.taskId === identity.taskId, '开发任务必须使用该任务的批准派生清单。');
    taskExecution = { attemptId: selected.attemptId, integration: selected.integration === true, taskId: identity.taskId,
      taskSetHash: definition.taskSetHash, taskDefinitionHash: hash(canonicalJSON(executionTask)) };
  } else need(!isTaskCompiledManifest(manifest), '局部清单不能作为整项目执行。');
  const reviewedTaskHistory = new Map(completedTaskHistory.map(({ id, baseCommit, candidateCommit }) => [id, { baseCommit, candidateCommit }]));
  let browserSelectOptions = [], readbackExamples = [], browserDeleteConfirmation, browserCardActions;
  if (parentManifest !== undefined) {
    const parent = assertCompiledManifest(parentManifest, planBinding);
    need(taskExecution && !taskExecution.integration && !isTaskCompiledManifest(parent) && parent.browser
      && parent.manifestHash === definition.executionScope?.parentHash && parent.taskSetHash === definition.taskSetHash,
    '编码引用的父清单与当前批准的局部清单不一致。');
    browserSelectOptions = approvedBrowserSelectOptions(definition, parent);
    readbackExamples = approvedHttpReadbacks(taskData, executionTask, definition, parent);
    browserDeleteConfirmation = approvedRepeatedCardDelete(definition, parent);
    browserCardActions = approvedDirectCardActions(definition, parent, taskData.engineeringContract, browserDeleteConfirmation);
    if (!browserDeleteConfirmation && !browserCardActions?.remove) {
      const remove = approvedParentCardDeletion(parent, taskData, identity.taskId);
      if (remove) browserCardActions = { ...browserCardActions, remove };
    }
  }
  const writable = new Set(executionTask ? executionTask.writePaths ?? executionTask.suggestedFiles : allPaths);
  need(writable.size > 0, '当前开发任务没有明确可写文件。');
  need([initialSource, initialTaskBase, evolutionSeed].filter(value => value !== undefined).length <= 1 && (initialTaskBase === undefined || taskExecution), '初始任务基础、同版修复来源与跨版演进来源不能混用。');
  need(revalidateBase === false || revalidateBase === true && taskExecution && initialSource && !retrySource && !priorDiagnosis && !taskRepairAdvice,
    '复验保留源码需要已核对的当前任务基础及明确的任务范围。');
  need(repairNote === undefined || initialSource !== undefined && !taskExecution && typeof repairNote === 'string' && repairNote.length <= 2000 && repairNote.trim() === repairNote && repairNote.length > 0, '修复说明只能用于保留源码的整项目修复。');
  need(priorDiagnosis === undefined || taskExecution && typeof priorDiagnosis === 'string' && priorDiagnosis.length <= 500 && priorDiagnosis.trim() === priorDiagnosis
    && priorDiagnosis.length > 0 && priorDiagnosis.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(priorDiagnosis), '上次诊断必须属于本次逐任务执行。');
  need(taskRepairAdvice === undefined || taskExecution && validTaskRepairAdvice(taskRepairAdvice, true)
    && taskRepairAdvice.taskId === identity.taskId && taskRepairAdvice.planRevision === identity.planRevision
    && taskRepairAdvice.manifestHash === (parentManifest ?? manifest).manifestHash, '诊断建议必须绑定同一任务和联合清单。');
  let source = initialTaskBase !== undefined ? assertPlannedTaskSeed(initialTaskBase, identity) : initialSource === undefined ? null : resolvePlannedTaskBase(initialSource, identity, [...allPaths]), evolution = null, evolutionContext = null;
  need(writable.has('src/app.mjs') || source?.files.some(file => file.path === 'src/app.mjs') || evolutionSeed !== undefined, '非入口任务必须先取得已核对的基础程序。');
  const sharedIngressAssets = executionTask ? [...allPaths].filter(file => /^public\/.+\.(?:m?js|css)$/u.test(file))
    .sort().map(file => ({ file, url: file.slice('public'.length) })) : [];
  const delegatedRouteTasks = new Set(taskData.tasks.filter(item => item.id !== executionTask?.id
    && !(item.writePaths ?? item.suggestedFiles).includes('src/app.mjs')).map(item => item.id));
  const sharedIngressRoutes = executionTask && writable.has('src/app.mjs')
    ? httpTaskOwnedRouteTargets(taskData, taskData.engineeringContract).filter(route => delegatedRouteTasks.has(route.taskId))
      .map(({ taskId, method, path }) => ({ taskId, method, path }))
    : [];
  const sharedIngressQueryPaths = writable.has('src/app.mjs') ? approvedQueryIngressPaths(taskData.engineeringContract) : [];
  const repositoryPaths = new Set((parentManifest ?? manifest).steps.filter(step => step.type === 'artifact')
    .flatMap(step => verificationArtifactPaths(step.artifact)));
  const requiredRepositoryPaths = executionTask ? [...writable].filter(file => repositoryPaths.has(file)
    && taskData.tasks.filter(task => (task.writePaths ?? task.suggestedFiles).includes(file)).length === 1) : [];
  let confirmedTask = JSON.stringify({ ...taskData, ...(executionTask ? { activeTask: executionTask, executionScope: taskExecution.integration ? { kind: 'integration', parentHash: definition.manifestHash } : definition.executionScope } : {}),
    ...(browserDeleteConfirmation ? { browserDeleteConfirmation } : {}),
    ...(browserCardActions ? { browserCardActions } : {}),
    ...(sharedIngressAssets.length ? { sharedIngressAssets } : {}),
    ...(sharedIngressRoutes.length ? { sharedIngressRoutes } : {}),
    ...(sharedIngressQueryPaths.length ? { sharedIngressQueryPaths } : {}),
    ...(requiredRepositoryPaths.length ? { requiredRepositoryPaths, repositoryPathRole: '这些路径来自父清单的交付检查，当前任务是唯一允许写入的任务。保留已有文件，并补齐尚缺的实际实现。' } : {}),
    writablePaths: [...writable], readonlyPaths: [...allPaths].filter(item => !writable.has(item)), acceptedVerification: Object.fromEntries(['version', 'id', 'name', 'sessions', 'steps', 'limits', 'browser'].map(key => [key, definition[key]])),
    interface: 'src/app.mjs exports async createApp({databasePath}) -> {handle({method,path,headers,body}),close?}; SQLite只使用传入路径；原生前端放public；平台拥有server/package/runtime；禁止额外路径、Shell、网络、子进程和端口。acceptedVerification是编码前已认可的精确验收条件，含浏览器文本与选择器约定；不得改写该定义。它不包含当前测试结果。' });
  need(Buffer.byteLength(confirmedTask) <= 131072, '确认任务与完整验收约定超过模型上下文上限；须重新拆分，不能截断条件。');
  const scopedReview = executionTask && !taskExecution.integration
    ? JSON.stringify({ ...JSON.parse(confirmedTask), reviewScope: scopedReviewContext(taskData, executionTask, definition) }) : null;
  const scopedReviewTask = scopedReview && Buffer.byteLength(scopedReview) <= 131072 ? scopedReview : null;
  const controller = new AbortController(), cancel = () => controller.abort();
  let expired = false, uncertain = false, directoryPath, rework, queue = Promise.resolve();
  signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
  const deadline = Date.now() + timeoutMs, timer = setTimeout(() => { expired = true; cancel(); }, timeoutMs);
  const record = { id: randomUUID(), ...identity, attemptId: taskExecution?.attemptId ?? randomUUID(), profileId: 'planned-web-v1', providerKind, reviewerKind, executorPolicyHash: plannedExecutionPolicyHash,
    manifestHash: definition.manifestHash, browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: projectReviewPolicy.hash, reviewHistoryVersion: PROJECT_REVIEW_HISTORY_VERSION,
    status: 'preparing', acceptanceStatus: 'not_checked', startedAt: new Date().toISOString(), finishedAt: null,
    budget: { maxCalls, maxReviewCalls, maxModelCalls: maxCalls + maxReviewCalls, timeoutMs }, modelCalls: [], totalModelCalls: 0, usage: { inputTokens: null, outputTokens: null },
    versions: [], events: [], gitCommands: [], candidateCommit: null, baseCommit: null, diff: '', error: null, errorCode: null, terminationConfirmed: false, writablePaths: [...writable],
    ...(source ? initialTaskBase !== undefined ? { taskSeed: source.provenance } : { initialSource: source.provenance } : {}), ...(taskExecution ? { taskExecution } : {}),
    ...(repairNote === undefined ? {} : { repairNote }) };
  const proposalErrors = new WeakMap(), completedProposals = new WeakMap(), datasetCaps = new Map(), candidateSources = new Map(); let protectedFiles;
  async function prepareSourceReplay(previousIssues) {
    const proof = retrySource?.replay;
    if (!proof || !verifiedRetryGrant || taskExecution?.integration !== false || !source || evolution || repairNote || priorDiagnosis || taskRepairAdvice
      || providerKind !== 'model' || reviewerKind !== 'model' || previousIssues.some(issue => issue.severity === 'blocking' && issue.status !== 'resolved')
      || Object.values(source.previousFailures ?? {}).some(checks => checks.length)
      || retrySource.taskId !== identity.taskId || proof.sourceTaskManifestHash !== definition.manifestHash || proof.shellHash !== record.shellHash
      || proof.baseSourceHash !== source.provenance.sourceHash) return null;
    const { assertVerifiedWorkerReplay } = await import('./planned-worker-seals.mjs');
    const { sourceReportPath } = assertVerifiedWorkerReplay(verifiedRetryGrant, { retrySource, binding, manifestHash: definition.manifestHash });
    const input = await readProjectFiles(record.workspace);
    if (sourceHash(input) !== proof.baseSourceHash) return null;
    const merged = new Map(input.map(file => [file.path, file.content]));
    const updates = validateProjectFiles(retrySource.files);
    if (!updates.length || !retrySource.files.every(file => writable.has(file.path) && hash(file.content) === file.contentHash
      && file.baseHash !== file.contentHash && file.baseHash === (merged.has(file.path) ? hash(merged.get(file.path)) : null))) return null;
    for (const file of updates) merged.set(file.path, file.content);
    if (!merged.has('src/app.mjs') || sourceHash([...merged].map(([path, content]) => ({ path, content }))) !== proof.sourceHash) return null;
    return { updates, provenance: { version: 1, taskId: identity.taskId, sourceExecutionId: retrySource.sourceExecutionId, sourceReportPath,
      candidateCommit: retrySource.candidateCommit, baseSourceHash: proof.baseSourceHash, sourceHash: proof.sourceHash, shellHash: proof.shellHash,
      sourceReportHash: proof.sourceReportHash, sourceTaskManifestHash: proof.sourceTaskManifestHash, filesHash: hash(canonicalJSON(retrySource.files)) } };
  }
  async function reviewContinuationHistory() {
    const proof = retrySource?.reviewContinuation;
    if (!proof) return null;
    need(taskExecution && verifiedRetryGrant && source
      && record.shellHash === proof.shellHash && proof.sourceTaskManifestHash === definition.manifestHash, '失败候选的基础、清单或审查授权已变化。');
    const { assertVerifiedWorkerReviewContinuation } = await import('./planned-worker-seals.mjs');
    const { sourceRootDir, sourceReportPath, record: oldRecord } = assertVerifiedWorkerReviewContinuation(verifiedRetryGrant, { retrySource, binding, manifestHash: definition.manifestHash });
    const { inspectPlannedSource, assertPlannedSource, plannedSourceReferenceFiles, PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS } = await import('./planned-source.mjs');
    const paths = [...allPaths];
    const handle = await inspectPlannedSource({ rootDir: sourceRootDir, reportPath: sourceReportPath, expectedRecord: oldRecord, binding: identity,
      writablePaths: paths, signal: controller.signal, timeoutMs: Math.max(1, Math.min(taskExecution.integration ? PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS : 60000, deadline - Date.now())) });
    current();
    const audited = assertPlannedSource(handle, identity, paths), { provenance } = audited;
    need(provenance.sourceCommit === retrySource.candidateCommit && provenance.sourceHash === proof.sourceHash && provenance.sourceReportHash === proof.sourceReportHash
      && audited.previousIssues.length > 0 && retryReviewEvidenceHash(audited) === proof.sourceEvidenceHash
      && canonicalJSON(plannedSourceReferenceFiles(handle, [...writable])) === canonicalJSON(retrySource.files), '失败候选的源码或原始审查意见无法复核。');
    const live = new Map(source.files.map(file => [file.path, hash(file.content)]));
    need(retrySource.files.every(file => (live.get(file.path) ?? null) === file.baseHash), '已核对的上游改变了修复所需文件的前置版本，请从新的候选诊断。');
    record.reviewContinuation = { ...proof, currentBaseSourceHash: source.provenance.sourceHash, sourceReportPath,
      sourceExecutionId: retrySource.sourceExecutionId, candidateCommit: retrySource.candidateCommit };
    event('已复核原失败候选和全部历史阻塞，继续定点修改并沿用原问题编号。', { type: 'review_continuation', issueCount: audited.previousIssues.length });
    const version = oldRecord.versions.at(-1);
    const exactReview = version?.commit === retrySource.candidateCommit && historicalReviewedGate(oldRecord, version, definition);
    const resolvedOnReference = exactReview ? resolvedReviewBehavior(version.acceptance, version.commit, audited.previousIssues) : [];
    const reviewRecheck = exactReview ? version.acceptance.issues.flatMap(issue => issue.severity === 'blocking' && issue.status === 'open'
      && issue.checkedCommit === version.commit && writable.has(issue.file) && typeof issue.resolution === 'string'
      ? [{ id: issue.id, file: issue.file, checkedCommit: version.commit, remainingReason: issue.resolution.slice(0, 500).toWellFormed() }] : []) : [];
    const rejectedReferenceHash = exactReview && version.acceptance.review.openBlockingIssues > 0 ? proof.sourceHash : null;
    return { issues: audited.previousIssues, resolvedOnReference, reviewRecheck, rejectedReferenceHash };
  }
  function current() {
    need(!controller.signal.aborted && Date.now() < deadline, '执行已取消或超时。');
    const value = assertCurrent(structuredClone(identity)); need(value !== false && (!value || typeof value.then !== 'function'), '当前版本门禁必须同步通过，不能在发布窗口返回Promise。');
    assertCompiledManifest(manifest, Object.fromEntries(baseKeys.map(key => [key, identity[key]])));
    if (evolution) assertPlannedEvolutionSeedCurrent(evolutionSeed, evolutionContext);
  }
  function event(message, detail = {}) {
    const item = { sequence: record.events.length + 1, at: new Date().toISOString(), status: record.status, message, ...detail };
    if (record.events.length < 500) record.events.push(item);
    try { const pending = onEvent(structuredClone(item)); if (pending?.catch) void pending.catch(() => {}); } catch { /* An observer cannot grant completion. */ }
  }
  function save() {
    if (!directoryPath) return Promise.resolve(); const body = JSON.stringify(record, null, 2);
    queue = queue.then(async () => {
      const target = path.join(directoryPath, 'execution.json'), temp = `${target}.${randomUUID()}.tmp`;
      await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
      await replaceFileAtomically(temp, target, { deadlineAt: deadline });
    });
    return queue;
  }
  async function git(args, trim = true) {
    current(); const result = await runProcess('git', ['-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], {
      cwd: record.workspace, signal: controller.signal, timeoutMs: Math.max(1, Math.min(15000, deadline - Date.now())), maxOutputBytes: 2 * 1024 * 1024,
      env: { ...minimalEnv({ PATH: process.env.PATH || '' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(record.workspace, '.platform', 'gitconfig'), GIT_TERMINAL_PROMPT: '0' },
    }); record.gitCommands.push({ args, ...result }); uncertain ||= result.terminationConfirmed !== true;
    current(); need(result.exitCode === 0 && !result.stopReason && !result.truncated && result.terminationConfirmed, 'Git版本操作没有完整正常结束。'); return trim ? result.stdout.trim() : result.stdout;
  }
  async function fixed(candidate) {
    current(); need(await git(['rev-parse', 'HEAD']) === candidate.candidateCommit && !(await git(['status', '--porcelain', '--untracked-files=all'])), '候选代码版本或工作区变化。');
    const files = await readProjectFiles(record.workspace);
    need(sourceHash(files) === candidate.sourceHash && (await verifyWebShell({ workspace: record.workspace })).hash === record.shellHash, '候选源码或保护外壳变化。');
    const tree = new Map((await git(['ls-tree', '-rz', '--full-tree', candidate.candidateCommit], false)).split('\0').filter(Boolean).map(line => {
      const found = line.match(/^([0-7]{6}) blob ([a-f0-9]{40})\t(.+)$/su); need(found, 'Git树包含非普通文件。'); return [found[3], found[2]];
    }));
    for (const file of files) {
      const contents = Buffer.from(file.content, 'utf8'), blob = createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex');
      need(tree.get(file.path) === blob, '被检文件与固定Git提交的blob不一致。');
    }
    current();
  }
  async function modelCall(role, callback, input) {
    current(); const kind = role === 'coding' ? providerKind : reviewerKind, attempt = record.modelCalls.filter(item => item.role === role).length + 1;
    need(attempt <= (role === 'coding' ? maxCalls : maxReviewCalls), '模型调用预算已用尽。');
    const call = { id: randomUUID(), role, kind, attempt, ...identity, attemptId: record.attemptId, startedAt: new Date().toISOString(), finishedAt: null,
      candidateCommit: role === 'review' ? record.candidateCommit : null, inputSourceHash: sourceHash(input.files), manifestHash: definition.manifestHash,
      sourceRevision: evolution?.targetBinding.sourceRevision ?? binding.sourceRevision ?? null,
      usage: { inputTokens: null, outputTokens: null }, receiptConfirmed: false, requestState: 'prepared', errorCode: null };
    if (role === 'coding' && input.literalFiles) call.codeWireVersion = 2;
    const advice = role === 'coding' && attempt === 1 ? taskRepairAdvice : undefined;
    if (advice) call.repairAdviceHash = hash(advice);
    if (input.referenceFiles) {
      need(role === 'coding' && taskExecution && call.codeWireVersion === 2, '参考源码只适用于逐任务编码。');
      call.referenceSource = { executionId: retrySource.sourceExecutionId, candidateCommit: retrySource.candidateCommit, hash: sourceHash(input.referenceFiles) };
    }
    if (role === 'review' && input.responseFeedback) call.responseFeedback = structuredClone(input.responseFeedback);
    record.modelCalls.push(call); record.totalModelCalls = record.modelCalls.filter(item => item.kind === 'model').length;
    let accepting = true, seen = false, violated = false, receipt, writing, writerSettled = true, settled = false, requestError, interrupt, request, requestStarted = false;
    const onReceipt = async value => {
      try {
        current(); need(accepting && !seen, '回执不属于当前调用或重复。'); seen = true;
        need(value && typeof value.model === 'string' && value.model.length <= 200 && typeof value.content === 'string' && Buffer.byteLength(value.content) <= (role === 'coding' ? 512 : 128) * 1024, '回执结构无效。');
        need(value.reviewWireVersion === undefined || role === 'review' && value.reviewWireVersion === 2, '回执wire版本无效。');
        if (role === 'review') { const wireVersion = value.reviewWireVersion ?? 1; need(record.reviewWireVersion === undefined || record.reviewWireVersion === wireVersion, '同次执行的Review wire版本不能改变。'); record.reviewWireVersion = wireVersion; }
        receipt = { model: value.model, finishReason: value.finishReason, usage: Object.fromEntries(['inputTokens', 'outputTokens'].map(key => [key, Number.isSafeInteger(value.usage?.[key]) && value.usage[key] >= 0 ? value.usage[key] : null])), content: value.content,
          ...(value.reviewWireVersion === 2 ? { reviewWireVersion: 2 } : {}),
          ...(advice ? { repairAdvice: advice } : {}),
          ...(input.referenceFiles ? { referenceFiles: input.referenceFiles } : {}) };
        if (receipt.reviewWireVersion === 2) call.reviewWireVersion = 2;
        call.dispatched = true;
        call.usage = receipt.usage; call.finishReason = receipt.finishReason; call.model = receipt.model;
        for (const key of ['inputTokens', 'outputTokens']) {
          const total = record.modelCalls.reduce((sum, item) => sum + (item.usage[key] ?? 0), 0);
          record.usage[key] = record.modelCalls.every(item => item.usage[key] !== null) && Number.isSafeInteger(total) ? total : null;
        }
        const contents = JSON.stringify(receipt), filename = path.join(directoryPath, `model-${role}-${attempt}.json`);
        writerSettled = false; writing = writeFile(filename, contents, { flag: 'wx', mode: 0o600 }); writing.then(() => { writerSettled = true; }, () => { writerSettled = true; });
        await writing; current(); need(accepting, '回执已过期。');
        const bytes = await readFile(filename); need(bytes.equals(Buffer.from(contents)), '私有回执内容不一致。');
        call.receiptHash = hash(bytes); call.receiptPath = filename; call.receiptConfirmed = true;
        current(); return freezeData({ callId: call.id, receiptHash: call.receiptHash, usage: { ...call.usage }, model: call.model, finishReason: call.finishReason });
      } catch (error) { violated = true; throw error; }
    };
    try {
      // Persist the full request identity before any provider callback can send.
      await save(); current();
      const sourceRevision = call.sourceRevision;
      need(sourceRevision === null || /^[a-f0-9]{64}$/u.test(sourceRevision), '可信请求的来源版本无效。');
      const requestIdentity = freezeData({ version: 1, id: call.id, role: call.role, kind: call.kind, attempt: call.attempt, ...Object.fromEntries([...baseKeys, 'taskId', 'attemptId'].map(key => [key, call[key]])), sourceRevision, manifestHash: call.manifestHash, inputSourceHash: call.inputSourceHash, candidateCommit: call.candidateCommit });
      request = Promise.resolve().then(() => { current(); requestStarted = true; call.requestState = 'in_flight'; return callback({ ...input, requestIdentity, signal: controller.signal, onReceipt }); });
      request.then(() => { settled = true; }, error => { settled = true; requestError = error; });
      const stoppedRequest = new Promise((_, reject) => { interrupt = () => reject(new Error('模型本地请求已停止。')); controller.signal.addEventListener('abort', interrupt, { once: true }); });
      const response = await Promise.race([request, stoppedRequest]); if (writing) await writing; current();
      need(!violated && call.receiptConfirmed && receipt?.finishReason === 'stop', '缺少正常且完整的私有模型回执。');
      if (role === 'coding') {
        const returned = decodeProjectCodeResponse(receipt.content, { literalFiles: call.codeWireVersion === 2, referenceFiles: receipt.referenceFiles });
        if (sourceHash(response.files) !== sourceHash(returned)) throw executionError('receipt_mismatch', '编码返回内容与私有回执不一致。');
      } else {
        const returned = receipt.reviewWireVersion === 2 ? decodeProjectReviewResponseV2(receipt.content, input) : JSON.parse(receipt.content);
        need(hash(validateProjectReviewResponse(response, input)) === hash(validateProjectReviewResponse(returned, input)), 'Review返回与私有回执不一致。');
      }
      call.terminationConfirmed = true; call.requestState = 'completed';
      if (role === 'coding' && kind === 'model') completedProposals.set(call, { receiptHash: call.receiptHash });
      await save(); return response;
    } catch (error) {
      let cleanupTimer;
      try { await Promise.race([Promise.allSettled([request, writing]), new Promise(resolve => { cleanupTimer = setTimeout(resolve, 250); })]); }
      finally { clearTimeout(cleanupTimer); }
      const evidence = getModelRequestEvidence(requestError ?? error), remoteKnown = !requestStarted || !!receipt || evidence && (!evidence.dispatched || evidence.responseComplete);
      call.terminationConfirmed = !requestStarted || settled && writerSettled && !!remoteKnown;
      uncertain ||= !call.terminationConfirmed;
      call.dispatched = !requestStarted ? false : receipt ? true : evidence ? evidence.dispatched : true;
      if (!requestStarted || evidence && !evidence.dispatched) call.usage = { inputTokens: 0, outputTokens: 0 };
      call.requestState = call.dispatched === false ? 'not_dispatched' : call.terminationConfirmed ? 'completed' : 'unknown'; call.errorCode = safeErrorCode(error);
      const failure = role === 'coding' ? getProjectCodeTransportFailure(requestError ?? error) : null;
      if (failure) call.transportFailure = failure;
      record.totalModelCalls = record.modelCalls.filter(item => item.kind === 'model' && item.dispatched !== false).length;
      if (role === 'coding' && kind === 'model' && error?.code === 'invalid_model_response' && evidence?.dispatched === true && evidence.responseComplete === true
        && call.terminationConfirmed && !uncertain && !violated && call.receiptConfirmed && receipt?.finishReason === 'stop') proposalErrors.set(error, call);
      const responseFeedback = role === 'review' && getProjectReviewResponseFeedback(error);
      if (kind === 'model' && error?.code === 'invalid_model_response' && responseFeedback && evidence?.dispatched === true && evidence.responseComplete === true
        && call.terminationConfirmed && !uncertain && !violated && call.receiptConfirmed && receipt?.finishReason === 'stop' && receipt.reviewWireVersion === 2) {
        call.reviewRejection = { ...responseFeedback, code: 'invalid_model_response', callId: call.id, candidateCommit: call.candidateCommit, inputSourceHash: call.inputSourceHash, receiptHash: call.receiptHash };
      }
      throw error;
    } finally { call.finishedAt = new Date().toISOString(); accepting = false; if (interrupt) controller.signal.removeEventListener('abort', interrupt); }
  }
  function assertDatasets(version, candidate, all = true) {
    if (!evolution) return;
    const cap = datasetCaps.get(candidate.candidateCommit); need(cap, '当前候选缺少可信数据集验证能力。');
    assertPlannedVerificationDatasetReceipt(cap, version.selfCheck?.dataset, { manifest, binding: candidate, phase: 'self_check' });
    if (!all) return;
    assertPlannedVerificationDatasetReceipt(cap, version.acceptance?.test?.dataset, { manifest, binding: candidate, phase: 'http' });
    const expected = datasetPhases(definition), receipts = version.acceptance?.browser?.dataset;
    need(Array.isArray(receipts) && receipts.length === expected.length && expected.every(phase => receipts.filter(receipt => receipt.phase === phase).length === 1), '浏览器检查没有逐副本覆盖同一旧数据快照。');
    for (const receipt of receipts) assertPlannedVerificationDatasetReceipt(cap, receipt, { manifest, binding: candidate, phase: receipt.phase });
    need(completeEvolutionDatasets(record, version, candidate, definition), '数据迁移回执与当前候选、旧快照或迁移确认不一致。');
  }
  function modelFailures(checks, historical = false) {
    const failed = (Array.isArray(checks) ? checks : []).filter(check => check.passed !== true);
    if (!evolution) return failed;
    return failed.map(check => ({ id: typeof check.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(check.id) ? check.id : 'unidentified_check', passed: false,
      ...(!historical ? { name: [...definition.checks, ...browserScenarioChecks(definition.browser)].find(rule => rule.id === check.id)?.name ?? '批准断言', message: '断言未满足' } : {}) }));
  }
  function httpAssertionFailures(report, previousPass = null) {
    if (evolution) return [];
    const failed = new Set((report?.checks ?? []).filter(check => check.passed === false
      && check.actual === '响应未满足固定断言').map(check => check.id));
    return definition.steps.flatMap(step => (step.type === 'request' ? [step.request] : step.type === 'concurrent' ? step.requests : [])
      .flatMap(request => request.assertions.filter(assertion => failed.has(assertion.id)).map(assertion => ({
        stepId: step.id, requestId: request.id, assertion: { id: assertion.id, op: assertion.op, path: assertion.path },
        ...(previousPass?.has(assertion.id) ? { regression: true } : {}),
      })))).filter(item => Buffer.byteLength(JSON.stringify(item)) <= 512).slice(0, 8);
  }
  async function rejectBeforeApply(call, reason, inputFiles, deniedPaths = [], retry = call.attempt < maxCalls) {
    current(); need(call === record.modelCalls.at(-1) && call.role === 'coding' && call.kind === 'model' && call.terminationConfirmed === true && call.receiptConfirmed === true && call.finishReason === 'stop', '提案不满足可信写入前拒绝条件。');
    const bytes = await readFile(call.receiptPath);
    if (hash(bytes) !== call.receiptHash) throw executionError('receipt_mismatch', '写入前回执指纹已变化，停止自动修复。');
    const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    need(receipt.model === call.model && receipt.finishReason === 'stop' && canonicalJSON(receipt.usage) === canonicalJSON(call.usage), '写入前回执归属或用量不同。');
    need(sourceHash(await readProjectFiles(record.workspace)) === call.inputSourceHash && call.inputSourceHash === sourceHash(inputFiles)
      && (await verifyWebShell({ workspace: record.workspace })).hash === record.shellHash, '提案拒绝前源码或保护文件已变化。');
    const beforeCommit = record.versions.at(-1)?.commit ?? record.baseCommit;
    need(await git(['rev-parse', 'HEAD']) === beforeCommit && !(await git(['status', '--porcelain', '--untracked-files=all'])), '提案拒绝前Git或文件状态已变化。'); current();
    call.errorCode = reason; call.proposalRejection = { version: 1, stage: 'before_apply', reason, callId: call.id, baseCommit: beforeCommit,
      inputSourceHash: call.inputSourceHash, receiptHash: call.receiptHash, applied: false, terminationConfirmed: true };
    record.status = 'proposal_rejected'; record.errorCode = retry || reason === 'unchanged_candidate' ? reason : 'retry_exhausted';
    const paths = deniedPaths.length ? `未授权路径：${deniedPaths.join('、')}。` : reason === 'entrypoint_missing' ? '缺少必需应用入口 src/app.mjs。' : '';
    const reasonText = { proposal_invalid: 'JSON或文件字段格式不符', proposal_outside_scope: '超出当前精确可写范围', entrypoint_missing: '缺少必需应用入口', unchanged_candidate: '与已证实失败的候选逐字相同' }[reason];
    record.error = paths ? `编码建议${reasonText}。${paths}` : null;
    event(`第${call.attempt}/${maxCalls}次编码建议在应用任何文件前被拒绝（${reasonText}）；${retry ? '仅在原调用预算和时限内重试' : '停止自动修复'}。${paths}`,
      retry ? { type: 'automatic_rework', cause: 'proposal', nextRound: call.attempt + 1 } : {}); await save();
    if (!retry) throw reason === 'unchanged_candidate' ? executionError(reason, '返工未改变已证实失败的源码，原候选和回执保留。')
      : executionError('retry_exhausted', '编码建议重试次数已用尽，原失败回执和费用保留。');
  }
  async function nodeTestEvidence(report, files, candidate, version) {
    const failures = new Set(report.checks.filter(check => check.passed === false && check.executed === true && typeof check.actual === 'string'
      && check.actual.startsWith('{')).map(check => check.id));
    const stoppedFailures = new Set((report.artifactProcesses ?? []).filter(process => process.terminationConfirmed === true
      && process.sourceUnchanged === true && process.exitCode === 1 && process.stopReason === null).map(process => process.stepId));
    const steps = definition.steps.filter(step => step.type === 'artifact' && step.artifact.kind === 'node-tests'
      && failures.has(`ARTIFACT_${step.id}`) && stoppedFailures.has(step.id));
    if (!steps.length) return [];
    const sandbox = createWindowsSandbox({ executable }), diagnostics = [];
    for (const step of steps) {
      if (deadline - Date.now() <= 0) break;
      await fixed(candidate);
      try {
        const found = await diagnosePlannedNodeTests({ artifact: step.artifact, files, workspace: directoryPath, sandbox,
          signal: controller.signal, timeoutMs: Math.max(1, Math.min(60000, definition.limits.timeoutMs, deadline - Date.now())) });
        if (found) diagnostics.push({ checkId: `ARTIFACT_${step.id}`, ...found });
      } catch (error) {
        if (error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false) {
          const { pid, startedAt, stopReason } = error.result ?? {};
          version.nodeTestDiagnosticProcess = { terminationConfirmed: false, pid: Number.isSafeInteger(pid) ? pid : null,
            ...(startedAt ? { startedAt } : {}), ...(stopReason ? { stopReason } : {}) };
        }
        throw error;
      }
      await fixed(candidate);
    }
    if (diagnostics.length) version.nodeTestDiagnostics = diagnostics;
    return diagnostics;
  }
  async function upstreamRework(candidate, version, files, previousIssues) {
    const gate = version.acceptance;
    if (!taskExecution?.integration || isTaskCompiledManifest(manifest) || providerKind !== 'model' || reviewerKind !== 'model'
      || !completeHttp(version.selfCheck, candidate, definition) || !completeHttp(gate?.test, candidate, definition) || !completeBrowser(gate?.browser, candidate, definition)
      || gate.review?.status !== 'completed' || gate.review.policyHash !== projectReviewPolicy.hash || gate.errors.length
      || !candidateKeys.every(key => gate.review.binding?.[key] === candidate[key])) return null;
    const issues = gate.issues.filter(issue => issue.severity === 'blocking' && issue.status === 'open'), outside = issues.filter(issue => !writable.has(issue.file));
    if (!outside.length) return null;
    const targets = new Map(), ancestors = new Set(), byId = new Map(taskData.tasks.map(item => [item.id, item]));
    const visit = item => { for (const id of item.dependsOn) if (!ancestors.has(id)) { ancestors.add(id); visit(byId.get(id)); } }; visit(executionTask);
    for (const issue of outside) {
      const eligibleOwners = taskData.tasks.filter(item => item.id !== executionTask.id && ancestors.has(item.id)
        && (item.writePaths ?? item.suggestedFiles).includes(issue.file)).map(({ id }) => ({ id, ...reviewedTaskHistory.get(id) }));
      const ownership = await resolveReviewIssueOwner({ issue, candidateCommit: candidate.candidateCommit, eligibleOwners, git });
      current(); need(!uncertain, '上游归属核对的 Git 进程停止尚未确认。');
      if (!ownership) return null;
      const owner = byId.get(ownership.id);
      if (!targets.has(owner.id)) targets.set(owner.id, { taskId: owner.id, taskDefinitionHash: hash(canonicalJSON(owner)), requiredPaths: [] });
      const target = targets.get(owner.id);
      if (!target.requiredPaths.includes(issue.file)) target.requiredPaths.push(issue.file);
      if (ownership.originCommit) {
        target.sharedFileProofs ??= [];
        target.sharedFileProofs.push({ issueId: issue.id, originCommit: ownership.originCommit, baseCommit: ownership.baseCommit,
          candidateCommit: ownership.candidateCommit });
      }
    }
    const calls = record.modelCalls;
    if (!calls.length || calls.some(call => !hasCompletePlannedModelReceipt(call)
      || ![...baseKeys, 'taskId', 'attemptId'].every(key => call[key] === record[key]) || call.manifestHash !== definition.manifestHash)) return null;
    if (!candidateOriginsMatch(record)) return null;
    const reviewCall = calls.filter(call => call.role === 'review' && call.candidateCommit === candidate.candidateCommit && call.inputSourceHash === candidate.sourceHash).at(-1);
    if (!reviewCall || reviewCall.id !== gate.review.primaryCallId || reviewCall.finishReason !== 'stop') return null;
    let originalReview;
    for (const call of calls) {
      current(); const filename = path.join(directoryPath, `model-${call.role}-${call.attempt}.json`);
      const stat = await lstat(filename);
      if (filename !== call.receiptPath || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw executionError('receipt_mismatch', '返工前私有模型回执无法核对。');
      const bytes = await readFile(filename);
      if (hash(bytes) !== call.receiptHash) throw executionError('receipt_mismatch', '返工前私有模型回执指纹已变化。');
      const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (receipt.model !== call.model || receipt.finishReason !== call.finishReason || canonicalJSON(receipt.usage) !== canonicalJSON(call.usage)) throw executionError('receipt_mismatch', '返工前私有模型回执归属或用量不同。');
      if (call.role === 'review' && receipt.reviewWireVersion !== call.reviewWireVersion) throw executionError('receipt_mismatch', '返工前Review wire版本不同。');
      if (call === reviewCall) originalReview = validateProjectReviewResponse(receipt.reviewWireVersion === 2 ? decodeProjectReviewResponseV2(receipt.content, { files, previousIssues }) : JSON.parse(receipt.content), { files, previousIssues });
    }
    if (hash(originalReview) !== hash(Object.fromEntries(['summary', 'issues', 'resolutions'].map(key => [key, gate.review[key]])))) throw executionError('receipt_mismatch', '返工前原始Review意见与本轮门禁不同。');
    await fixed(candidate); current();
    const ordered = [...targets.values()].sort((a, b) => a.taskId.localeCompare(b.taskId)); ordered.forEach(target => target.requiredPaths.sort());
    const remainingIntegrationIssueIds = issues.filter(issue => writable.has(issue.file)).map(issue => issue.id);
    if (ordered.length === 1 && ordered[0].sharedFileProofs?.length && remainingIntegrationIssueIds.length) {
      return freezeData({ kind: 'settled_integration_review', taskId: ordered[0].taskId, candidateCommit: candidate.candidateCommit,
        sharedFileProofs: ordered[0].sharedFileProofs, remainingIntegrationIssueIds });
    }
    return freezeData(structuredClone({ kind: 'integration_rework', taskId: identity.taskId, attemptId: record.attemptId,
      manifestHash: definition.manifestHash, taskSetHash: definition.taskSetHash, candidateCommit: candidate.candidateCommit, sourceHash: candidate.sourceHash,
      taskIds: ordered.map(target => target.taskId), targets: ordered, issues }));
  }
  async function upstreamHttpRework(candidate, version, files, previousIssues) {
    const test = version.selfCheck;
    if (!taskExecution?.integration || isTaskCompiledManifest(manifest) || providerKind !== 'model' || reviewerKind !== 'model'
      || test?.status !== 'failed' || !confirmedHttp(test, candidate, definition) || previousIssues.some(issue => issue.status === 'open' && issue.severity === 'blocking')) return null;
    const observation = numericHttpOwner({ definition, tasks: taskData.tasks, integration: executionTask,
      routes: taskData.engineeringContract?.routes, checks: test.checks, files });
    if (!observation || writable.has(observation.file)) return null;
    const owner = taskData.tasks.find(item => item.id === observation.taskId);
    const calls = record.modelCalls;
    if (!candidateOriginsMatch(record)) return null;
    for (const call of calls) {
      if (!hasCompletePlannedModelReceipt(call) || call.manifestHash !== definition.manifestHash
        || ![...baseKeys, 'taskId', 'attemptId'].every(key => call[key] === record[key])) return null;
      const bytes = await readFile(call.receiptPath);
      if (hash(bytes) !== call.receiptHash) throw executionError('receipt_mismatch', '上游返工前模型回执与原始指纹不符。');
    }
    await fixed(candidate); current();
    return freezeData({ kind: 'integration_http_rework', taskId: identity.taskId, attemptId: record.attemptId,
      manifestHash: definition.manifestHash, taskSetHash: definition.taskSetHash, candidateCommit: candidate.candidateCommit, sourceHash: candidate.sourceHash,
      taskIds: [owner.id], targets: [{ taskId: owner.id, taskDefinitionHash: hash(canonicalJSON(owner)), requiredPaths: [observation.file] }],
      issues: [], httpObservation: observation });
  }
  const done = (async () => {
    try {
      let candidateRevalidation;
      if (candidateRevalidationPermit) {
        const { assertVerifiedCandidateRevalidation } = await import('./planned-worker-seals.mjs');
        candidateRevalidation = assertVerifiedCandidateRevalidation(candidateRevalidationPermit, manifest);
        need(candidateRevalidation.descriptor.taskId === identity.taskId && candidateRevalidation.record.manifestHash === definition.manifestHash
          && candidateRevalidation.record.baseCommit === source?.provenance.sourceCommit && maxCalls === 0
          && !retrySource && !priorDiagnosis && !taskRepairAdvice && !revalidateBase, '原候选复验范围或基础已变化。');
        record.candidateRevalidation = { ...candidateRevalidation.descriptor, sourceReportPath: candidateRevalidation.record.reportPath,
          sourceReportHash: hash(await readFile(candidateRevalidation.record.reportPath)), sourceHash: candidateRevalidation.record.versions.at(-1).sourceHash };
      }
      current(); await assertPlannedBrowserDependency(); current();
      if (evolutionSeed !== undefined) {
        current(); const summary = await describePlannedEvolutionSeed(evolutionSeed, { signal: controller.signal, timeoutMs: Math.max(1, Math.min(60000, deadline - Date.now())) }); current();
        need(baseKeys.every(key => summary.targetBinding[key] === identity[key]) && (binding.sourceRevision === undefined || summary.targetBinding.sourceRevision === binding.sourceRevision), '跨版来源没有绑定本次新确认规划。');
        evolutionContext = { targetBinding: summary.targetBinding, requirements: summary.requirements, tasks: taskData.tasks, approvedTaskSetHash: definition.taskSetHash ?? hash(canonicalJSON(taskData.tasks)), retainedPaths: summary.retainedPaths };
        evolution = await assertPlannedEvolutionSeed(evolutionSeed, evolutionContext, { signal: controller.signal, timeoutMs: Math.max(1, Math.min(60000, deadline - Date.now())) }); current();
        need(evolution.retainedPaths.every(file => allPaths.has(file)), '新确认计划必须覆盖全部保留旧源码。');
        source = { files: evolution.files, provenance: evolution.provenance.source, previousIssues: evolution.previousIssues, previousFailures: evolution.previousFailures };
        record.evolutionSource = evolution.provenance; record.evolutionSeedHash = evolution.seedHash; record.evolutionHistory = evolution.historicalCosts;
        const approvedMigration = assertMigrationPlan(evolution.compiledMigrationPlan, evolution.targetBinding).plan;
        record.evolutionMigration = structuredClone(approvedMigration); record.evolutionInputSchema = structuredClone(evolution.inputSchema);
        need(completeEvolutionRecipe(record), '已确认迁移配方或schema指纹不一致。');
        confirmedTask = JSON.stringify({ ...JSON.parse(confirmedTask), evolution: { kind: 'evolution', platformPreMigration: true, inputSchema: evolution.inputSchema,
          operations: approvedMigration.operations.map(operation => Object.fromEntries(['op', 'table', 'column', 'type', 'nullable'].filter(key => Object.hasOwn(operation, key)).map(key => [key, operation[key]]))),
          inputSchemaHash: evolution.provenance.snapshot.schemaHash, inputSnapshotHash: evolution.provenance.snapshot.snapshotHash,
          migrationRevision: evolution.provenance.migration.revision, operationsHash: evolution.provenance.migration.operationsHash,
          instruction: '平台在每个已有数据验证副本启动前完成已确认迁移，应用不得重复ALTER；业务规则以新确认规格和工程为准，兼容已迁移库。空库可用完整新schema的CREATE IF NOT EXISTS初始化。提示不含旧行或迁移值字面量。' } });
        need(Buffer.byteLength(confirmedTask) <= 131072, '确认任务和安全迁移上下文超过模型上限；拒绝截断。');
      }
      current(); directoryPath = await mkdtemp(path.join(await directory(outputDir), 'planned-web-'));
      record.reportPath = path.join(directoryPath, 'execution.json'); record.workspace = path.join(directoryPath, 'workspace'); await mkdir(record.workspace);
      if (source && (taskExecution || evolution)) {
        const cloneSource = candidateRevalidation ? resolvePlannedTaskBase(candidateRevalidation.source, identity, [...allPaths]) : source;
        need(typeof cloneSource.provenance.sourceWorkspace === 'string' && path.isAbsolute(cloneSource.provenance.sourceWorkspace), '任务基础缺少受控Git来源。');
        await git(['clone', '--no-local', '--no-hardlinks', '--', cloneSource.provenance.sourceWorkspace, '.']);
        need(await git(['rev-parse', 'HEAD']) === cloneSource.provenance.sourceCommit && sourceHash(await readProjectFiles(record.workspace)) === cloneSource.provenance.sourceHash, '克隆基础与已核对提交不一致。');
        record.shellHash = (await verifyWebShell({ workspace: record.workspace })).hash;
        event('从已核对候选克隆独立Git仓库，保留真实基础提交和祖先链。');
      } else record.shellHash = (await installWebShell({ workspace: record.workspace })).hash;
      if (evolution) { protectedFiles = await getWebShellFiles(); current(); }
      await mkdir(path.join(record.workspace, '.platform', 'tmp'), { recursive: true }); await writeFile(path.join(record.workspace, '.platform', 'gitconfig'), '', { flag: 'wx' });
      record.status = 'checking_environment'; event('检查隔离环境，尚未请求编码。'); await save();
      record.environment = await createWindowsSandbox({ executable }).preflight({ workspace: record.workspace, signal: controller.signal }); current();
      if (source && !taskExecution && !evolution) { await applyProjectFiles({ workspace: record.workspace, files: source.files }); event('已核对原代码来源并复制到新工作区；不继承历史验收。'); current(); }
      if (!source || !taskExecution && !evolution) { await git(['init', '--quiet']); await git(['add', '--', '.']); await git(['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@localhost', 'commit', '--quiet', '-m', 'base: confirmed plan and protected web shell']); }
      record.baseCommit = candidateRevalidation ? candidateRevalidation.record.baseCommit : await git(['rev-parse', 'HEAD']);
      if (taskExecution?.integration) {
        const shell = await getWebShellFiles(); current();
        const startup = JSON.parse(shell.find(file => file.path === 'package.json').content).scripts.start;
        const withDeliveryShell = JSON.stringify({ ...JSON.parse(confirmedTask), deliveryShell: {
          sha256: record.shellHash, platformOwnedFiles: shell.map(file => file.path),
          command: 'npm start', entry: startup, environment: 'Windows, Node.js >=22.21.0, 配置可用的 EXECUTION_SANDBOX_EXE（Windows MXC）',
          guide: 'START-HERE.md', sourceEntry: 'src/app.mjs 导出 createApp',
          verificationRecord: PLANNED_VERIFICATION_EVIDENCE_PATH,
          verificationNote: '交付说明应引用包内 verificationRecord。平台封入同一源码包：binding 是本候选的提交和哈希；startup 是受控启动命令与成功输出；http、browser 是逐项实测，检查编号与 delivery/verification-definition.json 对照。清除上轮提交、哈希、尝试号及旧运行值，只引用稳定相对路径。解包执行 npm start 由后续门禁独立核验。',
          note: '平台已核对这些文件与当前候选同在，并会在通过验收后封入源码包。files 清单只列业务源码和候选文档。请按实际入口审查 README，并独立核对应用导出、配置和说明。',
        } });
        if (Buffer.byteLength(withDeliveryShell) <= 131072) confirmedTask = withDeliveryShell;
      }
      const continuity = await reviewContinuationHistory().catch(error => {
        if (error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false) throw error;
        current();
        throw executionError('review_continuation_conflict', '原审查证据或返工目标文件的前置版本无法与当前候选核对，已停止模型调用。');
      });
      let previousIssues = candidateRevalidation ? structuredClone(resolvePlannedTaskBase(candidateRevalidation.source, identity, [...allPaths]).previousIssues)
        : continuity ? mergePlannedReviewHistory(source?.previousIssues ?? [], continuity.issues) : structuredClone(source?.previousIssues ?? []);
      need(previousIssues.length <= PROJECT_REVIEW_HISTORY_LIMIT, '历史审查意见超过完整复验范围。');
      let resolvedOnReference = continuity?.resolvedOnReference ?? [];
      const repairable = issue => !resolvedOnReference.some(closed => closed.id === issue.id);
      const preserveReviewedBehavior = () => resolvedOnReference.length ? { resolvedOnReference,
        reviewRepairScope: '保留 resolvedOnReference 中在 checkedCommit 核对通过的行为。优先处理开放问题和当前失败证据，独立审查会在新候选复核所有原编号。' } : {};
      const codingReviewFeedback = () => ({ previousIssues: previousIssues.filter(issue => repairable(issue)
        && (!taskExecution?.integration || writable.has(issue.file))), ...preserveReviewedBehavior() });
      let feedback = source ? JSON.stringify({ message: '保留已核对的原代码，按完整批准定义修复并在新版本复验所有历史阻塞。',
        ...codingReviewFeedback(), ...(continuity?.reviewRecheck.length ? { reviewRecheck: continuity.reviewRecheck } : {}),
        previousFailures: evolution ? Object.fromEntries(Object.entries(source.previousFailures).map(([phase, checks]) => [phase, modelFailures(checks, true)])) : source.previousFailures,
        ...(!evolution ? await artifactRepairFeedback([...(source.previousFailures?.self ?? []), ...(source.previousFailures?.http ?? [])], definition, source.files) : {}) }) : '';
      let verificationFeedback = feedback, literalFiles = Boolean(taskExecution && !taskExecution.integration && writable.size >= 3);
      let previousFailureFingerprint = null, previousNodeFingerprint = null, lastCandidate;
      let previousPassedHttpChecks = null, previousMissingRepositoryPaths = '';
      const reworkHistory = [];
      function stopWithoutRepairEvidence(report) {
        const unsupported = report?.toolCapability;
        const scope = `${identity.taskId}:verification`;
        record.failureClassification = classifyVerificationFailure(unsupported
          ? { reason: 'unsupported_operation', scope, evidence: { state: 'unsupported', operation: unsupported } }
          : { reason: 'run_error', scope, evidence: { state: report?.terminationConfirmed === false ? 'unconfirmed' : 'error' } });
        record.status = 'failed';
        record.errorCode = 'verification_failed';
        record.error = '检查未获得属于当前候选的完整可返工证据，已保留本轮记录。';
        event(record.error, { type: 'automatic_rework_blocked', cause: 'verification_failed' });
      }
      function artifactInfrastructure(report, candidate) {
        return boundHttp(report, candidate, definition) ? classifyArtifactVerificationFailure({
          scope: `${identity.taskId}:verification`, report, definition,
        }) : null;
      }
      function stopOnArtifactInfrastructure(report, candidate) {
        const failure = artifactInfrastructure(report, candidate);
        if (!failure) return false;
        record.failureClassification = failure;
        record.errorCode = 'verification_infrastructure_failed';
        record.error = '项目测试未取得有效运行结论，已保留当前代码；修复验收环境后复验同一候选。';
        event(record.error, { type: 'automatic_rework_blocked', cause: record.errorCode });
        if (failure.requiresSettlement) { uncertain = true; throw executionError('verification_run_unconfirmed', record.error); }
        record.status = 'failed';
        return true;
      }
      function stopOnStalledBehaviorRepair(phase, attempt, candidate, { failed, passed }) {
        if (!definition.behaviorCoverage && !parentManifest?.behaviorCoverage && !candidateRevalidation) return false;
        const current = { scope: `${identity.taskId}:${phase}`, checkIds: failed, verifiedCheckIds: passed };
        if (failed.length) record.failureClassification = classifyVerificationFailure({ reason: 'observed_mismatch',
          scope: current.scope, checkIds: failed, evidence: { id: candidate.candidateCommit, state: 'completed', outcome: 'mismatch' } });
        if (candidateRevalidation) return false; // This node never codes; the controller routes genuine mismatches afterwards.
        const decision = guardVerificationRework({ current, history: reworkHistory, maxAttempts: maxCalls, remainingBudget: Math.max(0, maxCalls - attempt) });
        if (decision.allowed) { reworkHistory.push(current); return false; }
        record.status = 'failed';
        record.errorCode = decision.code;
        record.error = '本轮证据未支持继续自动返工，已保留原候选及当前检查记录。';
        event(record.error, { type: 'automatic_rework_blocked', cause: decision.code, verificationRework: decision });
        return true;
      }
      function stopIfUnchanged(phase, evidence, nodeTests = []) {
        const fingerprint = hash(canonicalJSON({ phase, evidence }));
        const nodeFingerprint = nodeTests.length ? hash(canonicalJSON(nodeTests.map(({ checkId, missingReports, diagnostics }) => ({
          checkId, missingReports: [...missingReports].sort(), diagnostics: diagnostics.map(item => canonicalJSON(item)).sort(),
        })).sort((left, right) => left.checkId.localeCompare(right.checkId)))) : null;
        const repeated = fingerprint === previousFailureFingerprint
          && (!nodeFingerprint || !previousNodeFingerprint || nodeFingerprint === previousNodeFingerprint);
        previousFailureFingerprint = fingerprint;
        previousNodeFingerprint = nodeFingerprint;
        if (!repeated) return false;
        record.status = 'failed';
        record.errorCode = 'rework_no_progress';
        record.error = '自动返工后复验再次得到相同的失败结果，请先查看卡住的检查或调整修复方向。';
        event(record.error, { type: 'automatic_rework_blocked', cause: 'rework_no_progress' });
        return true;
      }
      async function proposeUpdates(attempt, inputFiles) {
        let proposal, rejection;
        // A freshly built predecessor may have changed a shared file. Only offer
        // reference changes whose base still matches this exact workspace.
        let referenceFiles;
        if (retrySource && !lastCandidate) {
          need(taskExecution && retrySource.taskId === identity.taskId, '参考源码不属于当前任务。');
          const liveFiles = new Map(inputFiles.map(file => [file.path, hash(file.content)]));
          const eligible = retrySource.files.filter(file => writable.has(file.path)
            && (liveFiles.get(file.path) ?? null) === file.baseHash && hash(file.content) === file.contentHash);
          if (eligible.length) referenceFiles = freezeData(validateProjectFiles(eligible));
        }
        const readonlyExports = readonlyModuleExports(inputFiles, writable);
        const queryHelpers = taskExecution && !taskExecution.integration ? readonlyQueryHelpers(inputFiles, writable, definition) : [];
        const editIdentityBinding = executionTask && !taskExecution.integration && definition.browser.steps.some(step => step.op === 'click' && step.testId === 'task-edit-button')
          ? hiddenEditIdentityMismatch(inputFiles) : null;
        const withSelect = browserSelectOptions.length ? JSON.stringify({ ...JSON.parse(confirmedTask), browserSelectOptions }) : confirmedTask;
        let codingBase = Buffer.byteLength(withSelect) <= 131072 ? withSelect : confirmedTask;
        if (readbackExamples.length) {
          const withReadbacks = JSON.stringify({ ...JSON.parse(codingBase), httpReadbackExamples: readbackExamples });
          if (Buffer.byteLength(withReadbacks) <= 131072) codingBase = withReadbacks;
        }
        const withExports = readonlyExports.length || queryHelpers.length || editIdentityBinding ? JSON.stringify({ ...JSON.parse(codingBase),
          ...(readonlyExports.length ? { readonlyModuleExports: readonlyExports } : {}),
          ...(queryHelpers.length ? { readonlyQueryHelpers: queryHelpers } : {}),
          ...(editIdentityBinding ? { editIdentityBinding } : {}),
        }) : codingBase;
        const codingTask = Buffer.byteLength(withExports) <= 131072 ? withExports : codingBase;
        let codingFeedback = feedback;
        if (repairNote !== undefined) codingFeedback = JSON.stringify({ ...JSON.parse(feedback), operatorDiagnosis: repairNote });
        if (attempt === 1 && priorDiagnosis !== undefined) codingFeedback = JSON.stringify({ ...(feedback ? JSON.parse(feedback) : {}), priorDiagnosis });
        if (attempt === 1 && taskRepairAdvice) codingFeedback = JSON.stringify({ ...JSON.parse(codingFeedback ?? '{}'),
          operatorDiagnosis: taskRepairAdvice.message, diagnosedCandidate: taskRepairAdvice.candidateCommit });
        // The final funded repair of a multi-file candidate has no later slot to re-encode a malformed JSON envelope.
        if (lastCandidate && attempt === maxCalls && inputFiles.filter(file => writable.has(file.path)).length > 1) literalFiles = true;
        try { proposal = await modelCall('coding', provider, { task: codingTask, files: inputFiles, feedback: codingFeedback,
          ...(literalFiles || referenceFiles ? { literalFiles: true } : {}), ...(referenceFiles ? { referenceFiles } : {}) }); }
        catch (error) { const call = proposalErrors.get(error); if (!call) throw error; rejection = { call, reason: 'proposal_invalid' }; }
        let updates;
        if (!rejection) {
          updates = validateProjectFiles(proposal.files);
          const outsideScope = !updates.every(file => writable.has(file.path));
          const missingEntrypoint = writable.has('src/app.mjs') && !inputFiles.some(file => file.path === 'src/app.mjs')
            && !updates.some(file => file.path === 'src/app.mjs');
          const canRejectUnchanged = !outsideScope && !missingEntrypoint && lastCandidate && previousFailureFingerprint !== null;
          let unchangedRepair = canRejectUnchanged && updates.every(update => inputFiles.some(file => file.path === update.path && file.content === update.content));
          if (!outsideScope && !missingEntrypoint && !lastCandidate && continuity?.rejectedReferenceHash) {
            const merged = new Map(inputFiles.map(file => [file.path, file.content]));
            for (const update of updates) merged.set(update.path, update.content);
            unchangedRepair = sourceHash([...merged].map(([path, content]) => ({ path, content }))) === continuity.rejectedReferenceHash;
          }
          if (outsideScope || missingEntrypoint || unchangedRepair) {
            const call = record.modelCalls.at(-1); need(completedProposals.get(call)?.receiptHash === call.receiptHash, '没有正常匹配回执，不允许自动修复编码建议。');
            rejection = outsideScope ? { call, reason: 'proposal_outside_scope', deniedPaths: getProjectCodeProposalPaths(proposal).filter(file => !writable.has(file)).slice(0, 8) }
              : { call, reason: missingEntrypoint ? 'entrypoint_missing' : 'unchanged_candidate' };
          }
        }
        if (rejection) {
          const unchanged = rejection.reason === 'unchanged_candidate';
          const rejectedBase = lastCandidate?.candidateCommit ?? record.baseCommit;
          const priorNoOp = unchanged && record.modelCalls.some(call => call.proposalRejection?.reason === 'unchanged_candidate'
            && call.proposalRejection.baseCommit === rejectedBase);
          await rejectBeforeApply(rejection.call, rejection.reason, inputFiles, rejection.deniedPaths, attempt < maxCalls && !priorNoOp);
          literalFiles ||= rejection.reason === 'proposal_invalid';
          feedback = JSON.stringify({ ...(unchanged ? JSON.parse(verificationFeedback) : {}),
            stage: 'before_apply', reason: rejection.reason, applied: false, remainingCodingCalls: maxCalls - attempt,
            message: unchanged ? '上次文件与已证实失败的版本逐字相同，未写入。依据下列原失败证据改正实际实现，再提交已授权的变化。'
              : '上次文件建议未应用。按当前系统提示的文件格式重新提交完整文件。只能修改allowedPaths中的精确文件；不能输出未来任务文件、额外字段授权、命令或修改验收定义。',
            allowedPaths: [...writable], ...(rejection.deniedPaths?.length ? { deniedPaths: rejection.deniedPaths } : {}),
            ...(rejection.reason === 'entrypoint_missing' ? { requiredPaths: ['src/app.mjs'],
              entrypointHint: '当前工作区没有应用入口。请在完整文件建议中提供 src/app.mjs，并按既有接口导出 createApp。' } : {}),
            ...codingReviewFeedback(), ...(!unchanged ? { previousVerificationFeedback: verificationFeedback } : {}) });
          return null;
        }
        return updates;
      }
      const replay = await prepareSourceReplay(previousIssues);
      for (let attempt = replay || revalidateBase || candidateRevalidation ? 0 : 1; attempt <= maxCalls; attempt++) {
        if (record.modelCalls.filter(item => item.role === 'review').length >= maxReviewCalls) break;
        current(); record.status = 'generating';
        if (candidateRevalidation) event('已核对原签名失败及冻结清单，在原Git提交重新执行验收；本节点不派发编码。', { type: 'same_candidate_revalidation', candidateCommit: record.candidateRevalidation.candidateCommit });
        else if (attempt === 0 && revalidateBase) event('保留已交付的任务文件，直接复验当前集成版本。', { type: 'source_revalidation' });
        else if (attempt === 0) event('从已核对的同计划候选重放源码，准备重新运行自检、接口、浏览器和独立审查。', { type: 'source_replay' });
        else event(`根据当前确认规格进行第${attempt}次编码。`, { type: 'coding_round', round: attempt });
        await save();
        const inputFiles = await readProjectFiles(record.workspace);
        if (lastCandidate) need(sourceHash(inputFiles) === lastCandidate.sourceHash, '返工输入已偏离失败候选。');
        let updates;
        if (attempt === 0) {
          need(sourceHash(inputFiles) === (candidateRevalidation ? record.candidateRevalidation.sourceHash : revalidateBase ? source.provenance.sourceHash : replay.provenance.baseSourceHash)
            && (await verifyWebShell({ workspace: record.workspace })).hash === record.shellHash
            && await git(['rev-parse', 'HEAD']) === (candidateRevalidation ? record.candidateRevalidation.candidateCommit : record.baseCommit) && !(await git(['status', '--porcelain', '--untracked-files=all'])), '源码重放基础发生变化。');
          updates = revalidateBase || candidateRevalidation ? [] : replay.updates;
        } else updates = await proposeUpdates(attempt, inputFiles);
        if (!updates) continue;
        record.errorCode = null; record.error = null;
        if (lastCandidate) await fixed(lastCandidate);
        const ingressRisk = sharedIngressQueryPaths.length && queryIngressLoss(updates.find(file => file.path === 'src/app.mjs'));
        if (ingressRisk) {
          const paths = sharedIngressQueryPaths.filter(route => ingressRisk.endpoints.includes(route));
          if (paths.length) event('候选共享入口可能在转发时丢弃已确认接口的查询参数，仍按原规则验收。',
            { type: 'source_diagnostic', stage: 'before_apply', code: 'query_ingress_loss', file: ingressRisk.file, paths });
        }
        const revalidating = (revalidateBase || Boolean(candidateRevalidation)) && attempt === 0;
        current(); const changed = revalidating ? { changed: [] } : await applyProjectFiles({ workspace: record.workspace, files: updates });
        const inspectInherited = changed.changed.length === 0 && attempt > 0 && !lastCandidate
          && taskExecution?.integration === false && initialSource !== undefined;
        if (!revalidating && !inspectInherited && !changed.changed.length) throw executionError('unchanged_candidate', '本轮返工没有改变代码。');
        await verifyWebShell({ workspace: record.workspace });
        if (changed.changed.length) await git(['add', '--', ...changed.changed]);
        if (inspectInherited) event('本轮文件与已核对的上游源码一致，固定当前版本并运行本任务的完整独立验收。', { type: 'verify_inherited_candidate' });
        if (!candidateRevalidation) await git(['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@localhost', 'commit', '--quiet',
          ...(revalidating || inspectInherited ? ['--allow-empty'] : []), '-m', `candidate: planned attempt ${attempt}`,
          ...(attempt === 0 ? ['-m', `Revalidated by task attempt ${record.attemptId} (${record.id})`] : [])]);
        const files = await readProjectFiles(record.workspace), commit = await git(['rev-parse', 'HEAD']); record.candidateCommit = commit; record.diff = await git(['diff', record.baseCommit, commit, '--'], false);
        const candidate = { ...identity, attemptId: record.attemptId, candidateCommit: commit, sourceHash: sourceHash(files), manifestHash: definition.manifestHash, browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: projectReviewPolicy.hash };
        if (candidateRevalidation) {
          need(commit === record.candidateRevalidation.candidateCommit && candidate.sourceHash === record.candidateRevalidation.sourceHash, '原候选提交或源码发生变化。');
        } else if (revalidating) {
          need(commit !== record.baseCommit && candidate.sourceHash === source.provenance.sourceHash, '复验候选与当前已核对源码不一致。');
          record.revalidatedBase = true;
        } else if (attempt === 0) {
          need(commit !== replay.provenance.candidateCommit && candidate.sourceHash === replay.provenance.sourceHash, '新候选归属或完整源码与授权重放版本不一致。');
          record.sourceReplay = replay.provenance;
        }
        lastCandidate = candidate;
        const version = { attempt, commit, sourceHash: candidate.sourceHash, selfCheck: null, acceptance: null }; record.versions.push(version); if (evolution) candidateSources.set(commit, freezeData(structuredClone(files))); await fixed(candidate);
        const missingRepositoryPaths = requiredRepositoryPaths.filter(file => !files.some(item => item.path === file));
        if (missingRepositoryPaths.length) {
          const identity = JSON.stringify(missingRepositoryPaths);
          const repeated = identity === previousMissingRepositoryPaths;
          previousMissingRepositoryPaths = identity;
          record.errorCode = 'verification_failed';
          record.error = `当前任务尚未交付父清单明确要求的文件：${missingRepositoryPaths.join('、')}。`;
          feedback = JSON.stringify({ message: record.error, failedCandidate: candidate, missingRepositoryPaths, ...codingReviewFeedback() });
          verificationFeedback = feedback;
          event(record.error, { type: 'required_repository_paths_missing', paths: missingRepositoryPaths });
          await save();
          if (repeated) break;
          continue;
        }
        previousMissingRepositoryPaths = '';
        const datasetSeed = evolution ? await createPlannedVerificationDataset({ evolutionSeed, context: evolutionContext, manifest, binding: candidate }) : undefined; current();
        if (datasetSeed) datasetCaps.set(commit, datasetSeed);
        const http = phase => runHttpScenarios({ manifest, rootDir: directoryPath, files, binding: candidate, signal: controller.signal, executable, timeoutMs: Math.max(1, Math.min(definition.limits.timeoutMs, deadline - Date.now())), ...(datasetSeed ? { datasetSeed, phase } : {}) });
        async function runVerificationPhase(role, run) {
          const first = await run();
          const artifactRetry = artifactInfrastructure(first, candidate)?.retrySameCandidate === true;
          if ((!artifactRetry && ((!definition.behaviorCoverage && !parentManifest?.behaviorCoverage) || first?.status !== 'error'))
            || artifactRetry && !confirmedHttp(first, candidate, definition)
            || first.terminationConfirmed !== true || first.toolCapability || first.processes?.some(process => process.sourceUnchanged === false)
            || first.artifactProcesses?.some(process => process.sourceUnchanged === false || process.terminationConfirmed !== true)
            || (!artifactRetry && first.checks?.some(check => check.executed === true && check.passed === false)) || Date.now() >= deadline) return first;
          await fixed(candidate);
          version.verificationRetries ??= [];
          version.verificationRetries.push({ role, first });
          event('受控检查未取得结果，在同一候选上复跑一次。', { type: 'verification_infrastructure_retry', role, candidateCommit: commit });
          await save();
          return run();
        }
        record.status = 'self_check'; event('固定候选后运行自检。'); await save(); version.selfCheck = await runVerificationPhase('self_check', () => http('self_check')); await fixed(candidate);
        if (completeHttp(version.selfCheck, candidate, definition)) assertDatasets(version, candidate, false);
        if (!completeHttp(version.selfCheck, candidate, definition)) {
          const report = version.selfCheck;
          if (stopOnArtifactInfrastructure(report, candidate)) break;
          uncertain ||= report?.status === 'reconciliation_required'; if (uncertain) throw new Error('自检进程停止待核对。');
          const failed = report?.status === 'failed' && confirmedHttp(report, candidate, definition);
          // An application that fails to initialize can exit before acknowledging a graceful stop.
          const failedStartup = report?.status === 'error' && boundHttp(report, candidate, definition) && report.terminationConfirmed === true
            && report.checks.some(check => check.id === 'SYS_START' && check.passed === false && check.executed === true)
            && Array.isArray(report.processes) && report.processes.length > 0
            && report.processes.every(process => process.terminationConfirmed === true && process.sourceUnchanged === true);
          const startupDiagnostic = failed || failedStartup ? safeStartupDiagnostic(report, files) : undefined;
          const requestExit = httpRequestExitDiagnostic(report, candidate, definition);
          const evidence = failed ? repeatedEvidence(report.checks) : null;
          if (failed && (rework = await upstreamHttpRework(candidate, version, files, previousIssues))) {
            record.status = 'failed'; record.errorCode = 'integration_rework_required';
            record.error = '完整清单的 HTTP 数值断言失败，结果字段来自上游任务的专属模块，正在核对原候选以退回修复。';
            event(record.error); await save(); break;
          }
          if (!startupDiagnostic && !evidence && !requestExit) { stopWithoutRepairEvidence(report); break; }
          if (stopOnStalledBehaviorRepair('self_check', attempt, candidate, {
            failed: evidence?.failures.map(([id]) => id) ?? [requestExit?.stepId ?? 'SYS_START'], passed: evidence?.passed ?? [],
          })) break;
          const startupFeedback = startupModuleFeedback(startupDiagnostic, files);
          const nodeTestDiagnostics = failed ? await nodeTestEvidence(report, files, candidate, version) : [];
          if (stopIfUnchanged('self_check', { startupDiagnostic: startupFeedback ?? null, checks: evidence, ...(requestExit ? { requestExit } : {}) }, nodeTestDiagnostics)) break;
          if (startupDiagnostic) record.error = `候选启动失败：${startupDiagnostic.code}${startupDiagnostic.sourceLocation ? ` (${startupDiagnostic.sourceLocation.name}:${startupDiagnostic.sourceLocation.line})` : ''}`;
          const missingRoutes = missingPageRoutes(version.selfCheck, definition);
          const failedAssertions = failed ? httpAssertionFailures(report, previousPassedHttpChecks) : [];
          feedback = JSON.stringify({ message: '修复自检失败，不能改变验收定义。', failedCandidate: candidate, checks: modelFailures(report.checks),
            ...preserveReviewedBehavior(), ...(startupFeedback ? { startupDiagnostic: startupFeedback } : {}),
            ...(failedAssertions.length ? { failedAssertions } : {}),
            ...(requestExit ? { httpRequestExit: requestExit } : {}),
            ...httpIngressFeedback(report, definition), ...httpPageControlFeedback(report, candidate, definition, taskData.engineeringContract), ...(failed ? { ...httpQueryIngressFeedback(report, definition, files), ...await artifactRepairFeedback(report.checks, definition, files) } : {}),
            ...(nodeTestDiagnostics.length ? { nodeTestDiagnostics, nodeTestHint: '在同一固定源码的独立进程重现了项目测试失败。沿测试行和夹具查明业务或测试缺陷，保留原实际断言。' } : {}),
            ...(missingRoutes.length ? { missingRoutes, routeHint: '这些已确认页面返回了404。平台不会自动托管public目录，应用handle需要按既定映射返回页面和它引用的静态资源。' } : {}) }); verificationFeedback = feedback;
          if (attempt < maxCalls) event('自检未通过，已安排修改代码并重新检查。', { type: 'automatic_rework', cause: 'self_check', nextRound: attempt + 1 });
          await save(); continue;
        }
        record.status = 'validating';
        const gate = version.acceptance = { binding: candidate, status: 'checking', phase: 'testing', test: null, browser: null, review: null, issues: structuredClone(previousIssues), errors: [] };
        event('在固定代码版本运行独立接口及浏览器测试。'); await save();
        const reviewCandidate = async (responseFeedback, runtimeEvidence) => {
          await fixed(candidate);
          let reviewTask = scopedReviewTask ?? confirmedTask;
          if (taskExecution?.integration && runtimeEvidence && gate.startup) {
            const behaviorResults = verificationBehaviorResults(definition, gate.test, gate.browser);
            const withRecord = JSON.stringify({ ...JSON.parse(reviewTask), currentPackageEvidence: {
              archiveEntry: PLANNED_VERIFICATION_EVIDENCE_PATH, candidateCommit: candidate.candidateCommit, sourceHash: candidate.sourceHash,
              manifestHash: definition.manifestHash, startup: gate.startup, fields: ['binding', 'startup', 'http', 'browser', ...(behaviorResults ? ['behaviorResults'] : [])],
              ...(behaviorResults ? { behaviorResults } : {}),
              note: '本候选的独立实测记录将由平台封入此相对路径。复核交付说明能否定位记录，以及启动说明和所有实测与源码是否一致。后续仍独立核验实际 ZIP。',
            } });
            if (Buffer.byteLength(withRecord) <= 131072) reviewTask = withRecord;
          }
          const response = await modelCall('review', reviewer, { task: reviewTask, files: structuredClone(files), previousIssues: structuredClone(previousIssues),
            ...(runtimeEvidence ? { runtimeEvidence } : {}), ...(responseFeedback ? { responseFeedback } : {}) });
          const primary = record.modelCalls.filter(call => call.role === 'review').at(-1);
          const result = validateProjectReviewResponse(response, { files, previousIssues });
          const { issues, openBlockingIssues } = reconcilePlannedReviewIssues({ result, previousIssues, commit });
          gate.issues = issues;
          gate.review = { ...result, status: 'completed', binding: candidate, policyHash: projectReviewPolicy.hash, primaryCallId: primary.id,
            ...(primary.reviewWireVersion === 2 ? { evidenceOrigin: projectReviewEvidenceOrigin } : {}), openBlockingIssues };
        };
        const formatFeedback = error => {
          const failed = record.modelCalls.filter(call => call.role === 'review').at(-1), feedback = getProjectReviewResponseFeedback(error);
          return feedback && failed?.reviewRejection && failed.reviewRejection.callId === failed.id && failed.candidateCommit === commit && failed.inputSourceHash === candidate.sourceHash ? feedback : null;
        };
        const branchResults = await Promise.allSettled([
          (async () => { gate.test = await runVerificationPhase('http', () => http('http')); })(),
          (async () => { gate.browser = await runVerificationPhase('browser', () => runBrowserScenarios({ manifest, files, rootDir: directoryPath, binding: candidate, signal: controller.signal, executable, timeoutMs: Math.max(1, Math.min(definition.browser.limits.timeoutMs, deadline - Date.now())), ...(datasetSeed ? { datasetSeed } : {}) })); })(),
        ]);
        for (const [index, outcome] of branchResults.entries()) if (outcome.status === 'rejected') {
          const role = ['test', 'browser'][index], error = outcome.reason;
          uncertain ||= error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false;
          gate[role] = { status: uncertain ? 'reconciliation_required' : 'error', binding: candidate, error: '该独立检查未获得完整有效结论。' };
          gate.errors.push({ role, code: error?.code === 'invalid_model_response' ? 'invalid_model_response' : 'verification_failed', terminationConfirmed: !uncertain });
        }
        await fixed(candidate); uncertain ||= [gate.test, gate.browser].some(item => item?.status === 'reconciliation_required');
        need(!uncertain, '独立进程或模型停止待核对。');
        if (stopOnArtifactInfrastructure(gate.test, candidate)) { gate.status = record.acceptanceStatus = 'incomplete'; break; }
        const httpPassed = completeHttp(gate.test, candidate, definition);
        if (httpPassed) previousPassedHttpChecks = new Set(gate.test.checks.filter(check => check.passed === true).map(check => check.id));
        const browserPassed = completeBrowser(gate.browser, candidate, definition);
        const httpEvidence = gate.test?.status === 'failed' && confirmedHttp(gate.test, candidate, definition) ? repeatedEvidence(gate.test.checks) : null;
        const requestExit = httpRequestExitDiagnostic(gate.test, candidate, definition);
        const browserEvidence = gate.browser?.status === 'failed' && confirmedBrowser(gate.browser, candidate, definition) ? repeatedEvidence(gate.browser.checks) : null;
        if (!(httpPassed || httpEvidence || requestExit) || !(browserPassed || browserEvidence)) {
          gate.status = record.acceptanceStatus = 'incomplete'; stopWithoutRepairEvidence(!(browserPassed || browserEvidence) ? gate.browser : gate.test); break;
        }
        const observed = httpPassed && browserPassed;
        if (observed) {
          assertDatasets(version, candidate);
          if (!isTaskCompiledManifest(manifest) && gate.test.checks.some(check => check.id === 'SYS_START'
            && check.passed === true && check.actual === '受控应用已启动')) {
            // The bound HTTP runner publishes SYS_START only after the protected worker's validated ready frame.
            // A stable archive receipt records the normalized invocation without local paths or output from the app.
            gate.startup = { runner: 'taskflow_controlled_runtime',
              command: 'node --preserve-symlinks --preserve-symlinks-main .platform/web-worker.cjs',
              output: '{"type":"ready"}', checkId: 'SYS_START' };
          }
          const runtimeEvidence = !isTaskCompiledManifest(manifest) ? projectReviewRuntimeEvidence(gate, candidate, definition) : undefined;
          gate.phase = 'review'; event('测试已通过，开始独立审查同一代码版本。'); await save();
          let responseFeedback;
          while (true) {
            try { await reviewCandidate(responseFeedback, runtimeEvidence); gate.errors = gate.errors.filter(item => item.role !== 'review'); break; }
            catch (error) {
              responseFeedback = formatFeedback(error);
              const detail = responseFeedback?.reason === 'duplicate_issue' ? '审查返回了重复意见。'
                : responseFeedback?.reason === 'retracted_issue' ? '审查意见与其末句撤回结论冲突。'
                  : responseFeedback ? '审查回执的格式或源码位置无效。' : '审查未获得完整有效的结论。';
              gate.review = { status: uncertain ? 'reconciliation_required' : 'error', binding: candidate, error: detail, ...(responseFeedback ? { diagnostic: responseFeedback } : {}) };
              gate.errors = [...gate.errors.filter(item => item.role !== 'review'), { role: 'review', code: error?.code === 'invalid_model_response' ? 'invalid_model_response' : 'verification_failed', terminationConfirmed: !uncertain }];
              if (!responseFeedback) throw error;
              if (record.modelCalls.filter(call => call.role === 'review').length >= maxReviewCalls) break;
              event(`${detail}正在同一版本重新审查。`, { type: 'review_retry' }); await save();
            }
          }
          await fixed(candidate);
        }
        const passed = observed && completeEvolutionDatasets(record, version, candidate, definition) && gate.review?.status === 'completed' && gate.review.openBlockingIssues === 0;
        gate.status = passed ? 'passed' : observed && gate.review?.status !== 'completed' ? 'incomplete' : 'changes_requested';
        record.acceptanceStatus = gate.status;
        if (passed) { current(); delete record.failureClassification; record.status = providerKind === 'model' && reviewerKind === 'model' ? 'accepted' : 'diagnostic_passed'; break; }
        rework = await upstreamRework(candidate, version, files, previousIssues);
        if (rework) {
          if (rework.kind === 'settled_integration_review') {
            record.status = 'failed'; record.errorCode = 'integration_mixed_rework_required';
            record.integrationReviewRouting = rework;
            record.error = '集成审查同时发现上游和本任务的阻塞，已保留同版意见供控制器按各自写入范围返工。';
            event(record.error, { type: 'integration_review_handoff' }); await save(); break;
          }
          record.status = 'failed'; record.errorCode = 'integration_rework_required'; record.error = '最终集成发现属于上游任务的阻塞问题，当前任务无权修改对应文件，已停止并保留返工证据。';
          event('完整同版本检查发现当前任务范围外的阻塞，停止继续集成编码，由控制器核对后退回精确上游任务；原回执和费用保留。'); await save(); break;
        }
        const loginIssue = httpPassed && browserEvidence && findMissingBrowserLogin({ definition, browserReport: gate.browser, files });
        if (loginIssue) {
          record.status = 'failed';
          record.errorCode = 'checklist_needs_revision';
          record.failureDiagnosis = loginIssue;
          const step = definition.browser.steps.find(item => item.id === loginIssue.checkId);
          record.failureClassification = classifyVerificationFailure({ reason: 'coverage_omission', scope: `${identity.taskId}:browser`,
            checkIds: [loginIssue.checkId], obligationIds: step.requirementIds });
          record.error = '验收清单漏了此测试账号的登录步骤，请先补上登录步骤，再重新执行。';
          event(record.error, { type: 'automatic_rework_blocked', cause: 'browser_login_missing' });
          break;
        }
        const blockers = gate.issues.filter(item => item.severity === 'blocking');
        const unresolved = blockers.filter(item => item.status !== 'resolved');
        need(blockers.length <= PROJECT_REVIEW_HISTORY_LIMIT, '阻塞意见超过完整复验预算，停止且不截断。');
        // A closure is evidence for this commit only. Recheck every historical ID
        // on the next commit, even when a different blocker prompted the repair.
        previousIssues = blockers.map(({ resolution, checkedCommit, ...issue }) => ({ ...issue, status: 'open' }));
        if (gate.review?.status === 'completed') resolvedOnReference = resolvedReviewBehavior(gate, commit, previousIssues);
        const reviewEvidence = observed && gate.review?.status === 'completed' && unresolved.length
          ? [...new Set(unresolved.map(({ file, line, message, evidence }) => canonicalJSON({ file, line, message, evidence })))].sort() : null;
        if (!httpEvidence && !browserEvidence && !reviewEvidence && !requestExit) { stopWithoutRepairEvidence(gate.review); break; }
        if (stopOnStalledBehaviorRepair('acceptance', attempt, candidate, {
          failed: [...(httpEvidence?.failures ?? []).map(([id]) => `http:${id}`), ...(browserEvidence?.failures ?? []).map(([id]) => id),
            ...(reviewEvidence ? unresolved.map(issue => issue.id) : []), ...(requestExit ? [`http:${requestExit.stepId}`] : [])],
          passed: [...(gate.test?.checks ?? []).filter(check => check.passed).map(({ id }) => `http:${id}`),
            ...(gate.browser?.checks ?? []).filter(check => check.passed).map(({ id }) => id), ...blockers.filter(issue => issue.status === 'resolved').map(issue => issue.id)],
        })) break;
        const nodeTestDiagnostics = httpEvidence ? await nodeTestEvidence(gate.test, files, candidate, version) : [];
        const browserFeedback = browserRepairEvidence(gate.browser, definition.browser, files, !evolution, Boolean(browserEvidence), record.writablePaths,
          parentManifest ? { parentDefinition: parentManifest, tasks: taskData.tasks, engineeringContract: taskData.engineeringContract, taskId: record.taskId } : null);
        const dragCauses = browserFeedback.map(item => item.drag?.cause).filter(Boolean);
        if (stopIfUnchanged('acceptance', { httpEvidence, browserEvidence, reviewEvidence, ...(requestExit ? { requestExit } : {}),
          ...(dragCauses.length ? { dragCauses } : {}) }, nodeTestDiagnostics)) break;
        const startup = safeStartupDiagnostic(gate.test, files);
        const startupDiagnostic = httpEvidence ? startupModuleFeedback(startup, files) : startup;
        const failedAssertions = httpEvidence ? httpAssertionFailures(gate.test, previousPassedHttpChecks) : [];
        feedback = JSON.stringify({ message: '依据失败证据和未关闭的阻塞意见修复；新版本重新检查，不更改清单。', failedCandidate: candidate,
          issues: unresolved.filter(repairable), ...preserveReviewedBehavior(), test: modelFailures(gate.test?.checks),
          ...(failedAssertions.length ? { failedAssertions } : {}),
          ...(requestExit ? { httpRequestExit: requestExit } : {}),
          ...httpIngressFeedback(gate.test, definition), ...httpPageControlFeedback(gate.test, candidate, definition, taskData.engineeringContract), ...(httpEvidence ? { ...httpQueryIngressFeedback(gate.test, definition, files), ...await artifactRepairFeedback(gate.test?.checks, definition, files) } : {}),
          ...(nodeTestDiagnostics.length ? { nodeTestDiagnostics } : {}),
          browser: browserFeedback,
          reviewStatus: gate.review?.status ?? 'not_started', ...(startupDiagnostic ? { startupDiagnostic } : {}) }); verificationFeedback = feedback;
        if (attempt < maxCalls && record.modelCalls.filter(call => call.role === 'review').length < maxReviewCalls) {
          const cause = observed ? 'review' : 'testing';
          event(observed ? '审查发现待修复的问题，已安排修改代码并重新验收。' : '测试发现待修复的问题，已安排修改代码并重新验收。',
            { type: 'automatic_rework', cause, nextRound: attempt + 1 });
        }
        await save();
      }
      current(); if (!['accepted', 'diagnostic_passed'].includes(record.status)) { record.status = 'failed'; record.errorCode ??= 'verification_failed'; }
    } catch (error) {
      const gate = record.versions.at(-1)?.acceptance;
      if (gate?.status === 'checking') {
        gate.status = 'incomplete';
        record.acceptanceStatus = gate.status;
      }
      uncertain ||= error?.reconciliationRequired === true || error?.result?.terminationConfirmed === false;
      if (error?.code === 'browser_dependency_unavailable') record.failureClassification = classifyVerificationFailure({
        reason: 'unsupported_operation', scope: `${identity.taskId}:browser`, evidence: { state: 'unsupported', operation: 'edge_browser_runtime' },
      });
      if (error?.code === 'review_continuation_conflict') record.error = error.message;
      else if (error?.code !== 'retry_exhausted' || !record.error) record.error = '执行未获得当前版本完整有效结论，请保留证据。';
      record.status = uncertain ? 'reconciliation_required' : expired ? 'timed_out' : controller.signal.aborted ? 'stopped' : 'failed';
      record.errorCode = uncertain ? 'transport_unknown' : expired ? 'timed_out' : controller.signal.aborted ? 'cancelled' : safeErrorCode(error);
    }
    finally {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel); record.finishedAt = new Date().toISOString(); record.terminationConfirmed = !uncertain;
      for (const key of ['inputTokens', 'outputTokens']) {
        const total = record.modelCalls.reduce((sum, item) => sum + (item.usage[key] ?? 0), 0);
        record.usage[key] = record.modelCalls.every(item => item.usage[key] !== null) && Number.isSafeInteger(total) ? total : null;
      }
      try { await save(); } catch { record.status = 'reconciliation_required'; record.terminationConfirmed = false; }
    }
    let evolutionHistory;
    if (['accepted', 'diagnostic_passed'].includes(record.status)) {
      try { current(); const version = record.versions.at(-1); assertDatasets(version, version.acceptance.binding);
        if (record.status === 'accepted' && evolution) { need(completeAcceptedRecord(record, manifest), '演进最终验收不完整。'); const files = candidateSources.get(record.candidateCommit); historicalCodeAudit(record, files, protectedFiles); current(); assertDatasets(version, version.acceptance.binding);
          evolutionHistory = { manifest, files, shell: freezeData(structuredClone(protectedFiles)), summary: historicalSummary(record), manifestHash: hash(canonicalJSON(manifest)) }; }
      }
      catch { record.status = 'failed'; record.acceptanceStatus = 'invalidated'; record.error = '最终发布前规划或验收许可已失效。'; try { await save(); } catch { record.status = 'reconciliation_required'; record.terminationConfirmed = false; } }
    }
    const result = structuredClone(record);
    if (record.status === 'accepted') verifiedExecutions.set(result, { manifest, hash: recordHash(result), ...(evolution ? { assertDataset: () => { const version = record.versions.at(-1); assertDatasets(version, version.acceptance.binding); } } : {}) });
    if (record.status === 'accepted' && evolutionHistory) historicalEvolutionProof.set(result, { ...evolutionHistory, recordHash: recordHash(result) });
    if (record.status === 'failed' && record.errorCode === 'integration_rework_required' && record.terminationConfirmed === true && rework) {
      try { current(); integrationReworks.set(result, { manifest, hash: recordHash(result), value: rework, assertCurrent: current }); } catch { /* A stale, cancelled or expired integration never authorizes rework. */ }
    }
    return result;
  })();
  return { id: record.id, cancel, done, snapshot: () => structuredClone(record) };
}

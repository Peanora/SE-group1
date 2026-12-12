import { createHash } from 'node:crypto';
import { compileChecks } from './scenarios.mjs';
import { mergeHttpTestChunks } from './generation-context.mjs';
import { validateAcceptanceScript } from './validation.mjs';
import { runAcceptanceSuiteOnWorkspace } from './runner.mjs';
import { computeLatencyStats } from '../reports.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const fail = msg => { throw new Error('Frozen acceptance batch: ' + msg); };

// New work runs first. Only the test data and immutable scripts travel to the
// runner and the ZIP, never the coding workspace, prompts, or review notes.
export function batchPlan(units) {
  return [...units].reverse().map(unit => ({
    taskId: unit.taskId,
    api: unit.api,
    browser: unit.browserScenarios ?? (unit.browserTestCode
      ? [{ ids: unit.browserIds, code: unit.browserTestCode }] : []),
  }));
}

// Keep the historical script representation for evidence, diff and anti-relaxation
// checks. It is never launched as a single process for a batch-enabled run.
export function canonicalScripts(plan) {
  const api = plan.flatMap(row => row.api);
  const browser = plan.flatMap(row => row.browser.map(test => test.code));
  return {
    httpTestCode: api.length ? compileChecks(api) : '',
    browserTestCode: browser.length ? mergeHttpTestChunks(browser) : '',
  };
}

function checkedBatch(taskId, kind, ids, code, seen) {
  const check = validateAcceptanceScript(code, kind, { requiredTestCaseIds: ids });
  if (!check.ok || !ids.length || check.tcIds.length !== ids.length || check.testCount !== ids.length) {
    fail(taskId + ' coverage differs for ' + ids.join(', ') + '. ' + check.errors.join(' '));
  }
  for (const id of ids) {
    if (seen.has(id)) fail('duplicate case ' + id);
    seen.add(id);
  }
  return { taskId, kind, ids, code, scriptHash: hash(code), names: check.testNames };
}

export function checkedBatches(plan, scripts) {
  if (!Array.isArray(plan) || !plan.length) fail('missing plan');
  const canonical = canonicalScripts(plan);
  for (const [key, code] of Object.entries(canonical)) {
    if (code !== (scripts[key] ?? '')) fail('archived ' + key + ' differs from the plan');
  }
  const api = [], browser = [];
  const seen = new Set();
  for (const { taskId, api: cases, browser: journeys } of plan) {
    if (!taskId || !Array.isArray(cases) || !Array.isArray(journeys)) fail('invalid task');
    if (cases.length) api.push(checkedBatch(taskId, 'http', cases.map(item => item.id), compileChecks(cases), seen));
    for (const { ids, code } of journeys) browser.push(checkedBatch(taskId, 'browser', ids, code, seen));
  }
  return [...api, ...browser];
}

function emptySuite() {
  return {
    ok: null, skipped: true, passed: 0, failed: 0, cases: [], failures: [], batches: [],
    screenshots: [], durationMs: 0, terminationConfirmed: true,
  };
}

function completeRun(result, names) {
  const executed = result.cases?.filter(row => row.passed && !row.skipped).map(row => row.name) ?? [];
  return result.passed === names.length && result.cases.length === names.length
    && executed.length === names.length && names.every((name, i) => name === executed[i]);
}

function absorb(suite, result, batch, run) {
  const { taskId, ids, scriptHash, names } = batch;
  const complete = completeRun(result, names);
  suite.skipped = false;
  suite.ok = Boolean(run.ok && result.ok && complete && !result.skipped && result.terminationConfirmed);
  suite.passed += result.passed;
  suite.failed += result.failed;
  suite.cases.push(...result.cases.map(row => ({ ...row, taskId, batchHash: scriptHash })));
  suite.durationMs += result.durationMs ?? 0;
  suite.failures.push(...result.failures.map(row => ({ ...row, taskId, batchHash: scriptHash })));
  suite.screenshots.push(...(result.screenshots ?? []));
  if (result.viewports) suite.viewports = [...new Set([...(suite.viewports ?? []), ...result.viewports])];
  suite.terminationConfirmed &&= result.terminationConfirmed === true;
  if (!suite.ok && !suite.failures.length) {
    suite.failed++;
    suite.failures.push({ taskId, name: ids.join(', '), message: 'Incomplete batch, changed source or unconfirmed process exit.' });
  }
  suite.batches.push({ taskId, ids, scriptHash, sourceHash: run.sourceHash, passed: result.passed, ok: suite.ok });
}

function selectBatches(options, plan) {
  const api = options.runApiTest !== false;
  const browser = options.runBrowser !== false;
  const batches = checkedBatches(plan, options).filter(batch => batch.kind === 'http' ? api : browser);
  if (!api && !browser) return [];
  if (api && !batches.some(batch => batch.kind === 'http')) fail('no HTTP batches');
  if (browser && !batches.some(batch => batch.kind === 'browser')) fail('no browser journeys');
  return batches;
}

function collectBatch(total, batch, run) {
  const http = batch.kind === 'http';
  const suite = http ? total.http : total.browserSuite;
  total.sourceHash ??= run.sourceHash;
  total.sourceUnchanged &&= run.sourceUnchanged && run.sourceHash === total.sourceHash;
  total.terminationConfirmed &&= run.terminationConfirmed;
  total.processes.push(...run.processes);
  total.scriptSyntaxError ||= run.scriptSyntaxError;
  if (!http) total.browser = run.browser;
  absorb(suite, http ? run.http : run.browserSuite, batch, run);
  total.ok &&= suite.ok && total.sourceUnchanged && total.terminationConfirmed;
}

function finishBatches(total) {
  total.allPassed = total.ok;
  total.skippedSuites = [total.http.skipped && 'api_test', total.browserSuite.skipped && 'e2e_test'].filter(Boolean);
  if (!total.http.skipped) total.http.latencyStats = computeLatencyStats(total.http.cases);
  return total;
}

export async function runAcceptanceBatches(options, plan) {
  const batches = plan ? selectBatches(options, plan) : [];
  if (!batches.length) return runAcceptanceSuiteOnWorkspace(options);
  const total = {
    ok: true, allPassed: true, sourceUnchanged: true, terminationConfirmed: true,
    processes: [], browser: { version: null, closed: true }, http: emptySuite(), browserSuite: emptySuite(),
    scriptSyntaxError: false,
  };
  for (const batch of batches) {
    options.signal?.throwIfAborted();
    const http = batch.kind === 'http';
    const run = await runAcceptanceSuiteOnWorkspace({
      ...options, runApiTest: http, runBrowser: !http, stopOnFirstFailure: true,
      httpTestCode: http ? batch.code : '', browserTestCode: http ? '' : batch.code,
    });
    collectBatch(total, batch, run);
    if (!total.ok) break;
  }
  return finishBatches(total);
}

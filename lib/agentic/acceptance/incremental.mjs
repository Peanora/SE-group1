import { digestText } from '../context.mjs';
import { hashAcceptanceScripts, parseSingleScriptResponse } from '../acceptance.mjs';
import { buildAcceptanceTestUserPrompt, buildSingleScriptUserPrompt, buildSliceBrowserPrompt } from '../prompts/acceptance.mjs';
import { mergeHttpTestChunks, projectSpec } from './generation-context.mjs';
import { prepareSliceApi, sliceCases } from './slice-cases.mjs';
import { compileChecks, runIsolatedChecks } from './scenarios.mjs';
import { assertNoScriptRelaxation, validateAcceptanceScript } from './validation.mjs';

const digest = data => digestText(JSON.stringify(data));
const apiPlan = units => units.flatMap(unit => unit.api);
const browserIds = units => units.flatMap(unit => unit.browserIds);

function planKey(ctx) {
  return digest([ctx.taskPlan.planRevision, ctx.specResult.spec, ctx.testCases, ctx.runApiTest, ctx.runE2eTest]);
}

// Code recovery and independent tests share a checkpoint. Never silently
// regenerate old tests from a newer implementation when a checkpoint is stale.
export function verifySliceHistory(ctx, units, entries) {
  if (units.length !== entries.length) throw new Error('Missing independent test checkpoint for previously committed slice.');
  const key = planKey(ctx);
  for (const [i, unit] of units.entries()) {
    const entry = entries[i];
    const proof = entry.checkEvidence?.independent;
    if (!proof?.ok || unit.planKey !== key || proof.unitHash !== digest(unit)
      || entry.taskId !== unit.taskId || entry.sourceHash !== unit.sourceHash) {
      throw new Error('Independent test checkpoint mismatch at ' + entry.taskId);
    }
  }
}

export function sliceScripts(units) {
  // Newest first. The last gate and final replay must use byte-identical suites.
  const order = [...units].reverse();
  const api = apiPlan(order);
  const browser = order.map(unit => unit.browserTestCode).filter(Boolean);
  return hashAcceptanceScripts(api.length ? compileChecks(api) : '', browser.length ? mergeHttpTestChunks(browser) : '');
}

function checkScript(code, kind, ids, previous) {
  if (!code && !ids.length && !previous) return 0;
  const report = validateAcceptanceScript(code, kind, { requiredTestCaseIds: ids });
  if (!report.ok) throw new Error('Independent ' + kind + ' checks: ' + report.errors.join(' '));
  if (previous) assertNoScriptRelaxation(previous, code, kind);
  return report.testCount;
}

function sliceChat(ctx, task, sourceHash, signal) {
  return async options => {
    const purpose = options.purpose;
    ctx.onProgress({ phase: 'slice_tests', taskId: task.id, purpose, sourceHash });
    const previous = ctx.receiptBinding;
    ctx.receiptBinding = { phase: 'coding', taskId: task.id, sourceHash };
    try {
      const response = await ctx.guardedLlm('verification').chat({ ...options, role: 'verification', signal });
      const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
      ctx.tracer.recordPrompt('coding', {
        role: 'verification', purpose, model, messages: options.messages, responsePreview: response.content,
        durationMs, inputTokens, outputTokens,
      });
      if (response.finishReason === 'length') throw new Error('Truncated independent test plan for ' + task.id);
      return response;
    } finally {
      ctx.receiptBinding = previous;
    }
  };
}

async function prepareBrowser(ctx, slice, cases, chat) {
  if (!cases.length) return '';
  const { task, files, probeStates, sourceHash } = slice;
  const ids = [...new Set(cases.flatMap(item => item.reqIds))];
  const spec = projectSpec(ctx.specResult.spec, ids, cases);
  const base = buildAcceptanceTestUserPrompt({
    requirements: ctx.effectiveRequirements, spec, layer: 'e2e', candidateFiles: files.filter(file => !file.path.startsWith('tests/')),
    testCases: cases, browserObservation: { transitions: probeStates.filter(item => item.sourceHash === sourceHash) },
  });
  const response = await chat({
    purpose: 'slice_browser_' + task.id, jsonMode: false, maxOutputTokens: 12288,
    messages: [
      { role: 'system', content: buildSliceBrowserPrompt() },
      { role: 'user', content: buildSingleScriptUserPrompt(base, 'browser') },
    ],
  });
  const { code } = parseSingleScriptResponse(response, 'browser');
  const report = validateAcceptanceScript(code, 'browser', {
    requiredTestCaseIds: cases.map(item => item.id), requiredReqIds: ids.filter(id => id.startsWith('REQ-')), requireReqTags: true,
  });
  if (!report.ok) throw new Error('Independent browser test: ' + report.errors.join(' '));
  return code;
}

async function generateUnit(ctx, slice) {
  const { task, tasks, units, sourceHash, signal, files } = slice;
  const assigned = layer => sliceCases(tasks, ctx.testCases, task, layer);
  const apiCases = ctx.runApiTest ? assigned('api') : [];
  const uiCases = ctx.runE2eTest ? assigned('e2e') : [];
  const chat = sliceChat(ctx, task, sourceHash, signal);
  const saved = Object.assign({}, ...units.map(unit => unit.fixtures));
  const { api, fixtures } = await prepareSliceApi({ ctx, task, cases: apiCases, saved, files, chat });
  const browserTestCode = await prepareBrowser(ctx, slice, uiCases, chat);
  return {
    taskId: task.id, sourceHash, planKey: planKey(ctx), api, fixtures,
    browserTestCode, browserIds: uiCases.map(item => item.id),
  };
}

function expectedCounts(previous, scripts, units) {
  const apiIds = apiPlan(units).map(item => item.id);
  return {
    api: checkScript(scripts.httpTestCode, 'http', apiIds, previous.httpTestCode),
    browser: checkScript(scripts.browserTestCode, 'browser', browserIds(units), previous.browserTestCode),
  };
}

function testSummary(unit, current, scripts, run, counts) {
  const { http, browserSuite } = run;
  const failure = http.failures[0] ?? browserSuite.failures[0];
  const ok = run.ok && run.sourceHash === unit.sourceHash && http.passed === counts.api && browserSuite.passed === counts.browser;
  return {
    stage: unit.taskId, sourceHash: unit.sourceHash, unitHash: digest(unit), ok,
    ...(failure && { scriptHash: http.failures.length ? scripts.httpHash : scripts.browserHash }),
    added: [...unit.api.map(item => item.id), ...unit.browserIds],
    regressed: [...apiPlan(current).map(item => item.id), ...browserIds(current)],
    api: http.passed, browser: browserSuite.passed, httpHash: scripts.httpHash, browserHash: scripts.browserHash,
    sourceUnchanged: run.sourceUnchanged, terminationConfirmed: run.terminationConfirmed,
    results: [...http.cases, ...browserSuite.cases], viewports: browserSuite.viewports ?? [], failure: failure ?? null,
  };
}

function recordSlice(ctx, summary) {
  const { stage, ok, added, regressed } = summary;
  const message = stage + ' 独立验证' + (ok ? '通过' : '失败') + '，新增 ' + added.length + ' 个场景，回归 ' + regressed.length + ' 个已有场景。';
  ctx.tracer.registerArtifact({
    nodeId: 'coding', name: 'independent-' + stage + '-' + summary.sourceHash.slice(0, 12) + '.json',
    kind: 'json', title: message, content: JSON.stringify(summary),
  });
  ctx.tracer.log('coding', ok ? 'success' : 'error', 'slice_acceptance', message, JSON.stringify(summary));
  ctx.onProgress({ phase: 'slice_acceptance', taskId: stage, ok, added, regressed });
}

export async function verifyIncrement(ctx, slice) {
  const unit = await generateUnit(ctx, slice);
  const order = [...slice.units, unit];
  const scripts = sliceScripts(order);
  const counts = expectedCounts(sliceScripts(slice.units), scripts, order);
  unit.counts = { http: counts.api, browserSuite: counts.browser };
  const run = await runIsolatedChecks({ ...ctx, combinedSignal: slice.signal }, slice.files, scripts);
  const summary = testSummary(unit, slice.units, scripts, run, counts);
  recordSlice(ctx, summary);
  if (!summary.ok) {
    const reason = summary.failure?.message ?? 'coverage, integrity or termination mismatch';
    throw Object.assign(new Error(unit.taskId + ' independent test failed: ' + (summary.failure?.name ?? '') + ' ' + reason), { result: summary });
  }
  return { unit, summary };
}

export function activateSliceTests(ctx, coding) {
  if (!coding.sliceTests?.length) {
    if ((ctx.runApiTest || ctx.runE2eTest) && coding.layerCommits?.some(layer => layer.sliceId)) {
      throw new Error('Missing independent test checkpoint for vertical slices.');
    }
    return;
  }
  const units = coding.sliceTests;
  const entries = coding.layerCommits.map(layer => coding.taskLedger[layer.taskId]);
  verifySliceHistory(ctx, units, entries);
  const scripts = sliceScripts(units);
  const last = entries.at(-1).checkEvidence.independent;
  if (last.httpHash !== scripts.httpHash || last.browserHash !== scripts.browserHash) {
    throw new Error('Frozen suites differ from the last successful slice.');
  }
  if (units.length !== ctx.taskPlan.tasks.length || units.at(-1).sourceHash !== coding.sourceHash
    || (ctx.runApiTest && !scripts.httpTestCode) || (ctx.runE2eTest && !scripts.browserTestCode)) {
    throw new Error('Incomplete slice test inventory for final candidate.');
  }
  ctx.sliceTests = units;
  ctx.attemptVerification.scripts = scripts;
}

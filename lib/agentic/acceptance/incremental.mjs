import { digestText } from '../context.mjs';
import { hashAcceptanceScripts, parseSingleScriptResponse } from '../acceptance.mjs';
import { buildAcceptanceTestUserPrompt, buildSingleScriptUserPrompt, buildSliceBrowserPrompt } from '../prompts/acceptance.mjs';
import { prepareJourney } from './browser-steps.mjs';
import { projectSpec } from './generation-context.mjs';
import { batchPlan, canonicalScripts } from './batches.mjs';
import { checkReplay, diagnoseIncrement, replayUnit, reviewRepair } from '../slices/repair.mjs';
import { checkPlannedExecution } from '../slices/readiness.mjs';
import { composeSpec } from '../slices/design.mjs';
import { basicAcceptance } from './basic.mjs';
import { auditSliceSources, reviewSlice, verifyUnitDesign } from '../slices/review.mjs';
import { hashRecord } from '../slices/outline.mjs';
import { bindSliceRepair, rememberSliceBaseline, revisionEvidence } from '../slices/rework.mjs';
import { mergeFixtures } from './fixtures.mjs';
import { prepareSliceApi, sliceCases } from './slice-cases.mjs';
import { runIsolatedChecks } from './scenarios.mjs';
import { assertNoScriptRelaxation, validateAcceptanceScript } from './validation.mjs';

const digest = data => digestText(JSON.stringify(data));
const apiPlan = units => units.flatMap(unit => unit.api);
const browserIds = units => units.flatMap(unit => unit.browserIds);

function planKey(ctx) {
  return digest([ctx.taskPlan.planRevision, ctx.specResult.spec, ctx.testCases, ctx.runApiTest, ctx.runE2eTest]);
}

function basicScripts(unit) {
  // The browser journey is compiled and sealed before commit but executed by
  // the final E2E node, so it never runs against a partial implementation.
  const plan = [{ taskId: unit.taskId, api: unit.api, browser: [] }];
  const { httpTestCode } = canonicalScripts(plan);
  return { plan, scripts: hashAcceptanceScripts(httpTestCode, '') };
}

function matchesCheckpoint(ctx, unit, proof) {
  if (!basicAcceptance(ctx.specResult.spec)) return proof?.ok;
  if (!unit.api.length) return proof?.skipped === true && proof.ok === null && proof.added?.length === 0;
  return proof?.ok === true && !proof.skipped && proof.httpHash === basicScripts(unit).scripts.httpHash
    && proof.api === unit.api.length && proof.sourceUnchanged && proof.terminationConfirmed;
}

// Code recovery and independent tests share a checkpoint. Never silently
// regenerate old tests from a newer implementation when a checkpoint is stale.
export function verifySliceHistory(ctx, units, entries) {
  if (units.length !== entries.length) throw new Error('Missing independent test checkpoint for previously committed slice.');
  if (ctx.specResult.spec.sliceOutline && ctx.specResult.specHash !== hashRecord(ctx.specResult.spec)) {
    throw new Error('The frozen global outline was modified.');
  }
  const key = planKey(ctx);
  for (const [i, unit] of units.entries()) {
    const entry = entries[i];
    const proof = entry.checkEvidence?.independent;
    if (ctx.specResult.spec.sliceOutline) verifyUnitDesign(ctx, unit, units[i - 1]);
    if (!matchesCheckpoint(ctx, unit, proof) || unit.planKey !== key || proof.unitHash !== digest(unit)
      || entry.taskId !== unit.taskId || entry.sourceHash !== unit.sourceHash) {
      throw new Error('Independent test checkpoint mismatch at ' + entry.taskId);
    }
  }
}

export function sliceScripts(units) {
  // Newest first. The last gate and final replay must use byte-identical suites.
  const { httpTestCode, browserTestCode } = canonicalScripts(batchPlan(units));
  return hashAcceptanceScripts(httpTestCode, browserTestCode);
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
      const role = options.role ?? 'verification';
      const response = await ctx.guardedLlm(role).chat({ ...options, role, signal });
      const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
      ctx.tracer.recordPrompt('coding', {
        role, purpose, model, messages: options.messages, responsePreview: response.content,
        durationMs, inputTokens, outputTokens,
      });
      if (response.finishReason === 'length') throw new Error('Truncated independent test plan for ' + task.id);
      return response;
    } finally {
      ctx.receiptBinding = previous;
    }
  };
}

async function prepareBrowser(ctx, slice, cases, chat, ordinal) {
  const { task, files, probeStates, sourceHash } = slice;
  const purpose = 'slice_browser_' + task.id + (ordinal ? '_' + cases[0].id : '');
  if (ctx.taskPlan?.source === 'compiled') {
    return prepareJourney(ctx, slice, cases[0], options => chat({ ...options, jsonMode: true, maxOutputTokens: 8192 }), purpose);
  }
  const ids = [...new Set(cases.flatMap(item => item.reqIds))];
  const spec = projectSpec(ctx.specResult.spec, ids, cases);
  const base = buildAcceptanceTestUserPrompt({
    requirements: ctx.effectiveRequirements, spec, layer: 'e2e', candidateFiles: files.filter(file => !file.path.startsWith('tests/')),
    testCases: cases, browserObservation: { transitions: probeStates.filter(item => item.sourceHash === sourceHash) },
  });
  const response = await chat({
    purpose, jsonMode: false, maxOutputTokens: 12288,
    messages: [
      { role: 'system', content: buildSliceBrowserPrompt() },
      { role: 'user', content: buildSingleScriptUserPrompt(base, 'browser') },
    ],
  });
  const { code } = parseSingleScriptResponse(response, 'browser');
  const report = validateAcceptanceScript(code, 'browser', {
    requiredTestCaseIds: cases.map(item => item.id), requiredReqIds: ids.filter(id => id.startsWith('REQ-')), requireReqTags: true,
  });
  if (!report.ok || report.testCount !== 1 || report.tcIds.length !== 1) {
    throw new Error('Independent browser test ' + cases[0].id + ' requires exactly one scenario. ' + report.errors.join(' '));
  }
  return code;
}

async function generateUnit(ctx, slice, scoped) {
  const { task, tasks, units, sourceHash, signal, files } = slice;
  const assigned = layer => sliceCases(tasks, ctx.testCases, task, layer, ctx.specResult.spec);
  const apiCases = ctx.runApiTest ? assigned('api') : [];
  const uiCases = ctx.runE2eTest ? assigned('e2e') : [];
  const chat = sliceChat(ctx, task, sourceHash, signal);
  const saved = mergeFixtures(...units.map(unit => unit.fixtures));
  const { api, fixtures } = await prepareSliceApi({ ctx: scoped, task, cases: apiCases, saved, files, chat });
  const browserScenarios = [];
  for (const item of uiCases) {
    const code = await prepareBrowser(scoped, slice, [item], chat, browserScenarios.length);
    browserScenarios.push({ ids: [item.id], code });
  }
  return {
    taskId: task.id, sourceHash, planKey: planKey(ctx), api, fixtures,
    browserScenarios, browserIds: uiCases.map(item => item.id),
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
    added: [...unit.api.map(item => item.id), ...(counts.browser ? unit.browserIds : [])],
    regressed: [...apiPlan(current).map(item => item.id), ...browserIds(current)],
    api: http.passed, browser: browserSuite.passed, httpHash: scripts.httpHash, browserHash: scripts.browserHash,
    batches: [...http.batches ?? [], ...browserSuite.batches ?? []],
    sourceUnchanged: run.sourceUnchanged, terminationConfirmed: run.terminationConfirmed,
    results: [...http.cases, ...browserSuite.cases], viewports: browserSuite.viewports ?? [], failure: failure ?? null,
  };
}

function recordSlice(ctx, summary) {
  const { stage, ok, added, regressed } = summary;
  const message = summary.skipped ? stage + ' 无新增接口用例，已保留自检证据，独立验证未执行。'
    : stage + ' 独立验证' + (ok ? '通过' : '失败') + '，新增 ' + added.length + ' 个场景，回归 ' + regressed.length + ' 个已有场景。';
  ctx.tracer.registerArtifact({
    nodeId: 'coding', name: 'independent-' + stage + '-' + summary.sourceHash.slice(0, 12) + '.json',
    kind: 'json', title: message, content: JSON.stringify(summary),
  });
  ctx.tracer.log('coding', summary.skipped ? 'info' : ok ? 'success' : 'error', 'slice_acceptance', message, JSON.stringify(summary));
  ctx.onProgress({ phase: 'slice_acceptance', taskId: stage, ok, added, regressed, skipped: summary.skipped });
}

async function reviewCheckedUnit(ctx, slice, unit, run, scripts, summary) {
  if (ctx.runReview && basicAcceptance(ctx.specResult.spec)) {
    const { audit } = await auditSliceSources(slice);
    unit.staticCheck = { sourceHash: unit.sourceHash, lint: audit.lint.status, errors: audit.lint.errorCount };
    summary.staticCheck = unit.staticCheck;
    summary.unitHash = digest(unit);
  } else if (ctx.runReview) {
    try {
      unit.review = await reviewSlice(ctx, slice, unit, run);
    } catch (cause) {
      cause.repair = reviewRepair(ctx, slice, unit, scripts, cause.result?.review);
      throw cause;
    }
    summary.unitHash = digest(unit);
    summary.review = { verdict: unit.review.verdict, taskId: unit.taskId, designHash: unit.design.digest };
  }
  verifyUnitDesign(ctx, unit, slice.units.at(-1));
}

async function finishChecks(ctx, slice, unit, run, scripts, summary) {
  if (unit.repair) summary.repair = unit.repair;
  if (summary.ok || summary.skipped) {
    if (slice.draft) await reviewCheckedUnit(ctx, slice, unit, run, scripts, summary);
    recordSlice(ctx, summary);
    return { unit, summary };
  }
  const repair = await diagnoseIncrement(ctx, slice, unit, run, summary, scripts);
  recordSlice(ctx, summary);
  const reason = summary.failure?.message ?? 'coverage, integrity or termination mismatch';
  throw Object.assign(new Error(unit.taskId + ' independent test failed: ' + (summary.failure?.name ?? '') + ' ' + reason), { result: summary, repair });
}

async function verifyBasicIncrement(ctx, slice, unit, frozenSuite) {
  const { scripts, plan } = basicScripts(unit);
  const frozen = { httpHash: frozenSuite.httpHash, browserHash: frozenSuite.browserHash };
  const pendingBrowser = unit.browserIds;
  if (!unit.api.length) {
    if (slice.repair) throw new Error('Missing original API checks for repair.');
    return finishChecks(ctx, slice, unit, null, scripts, {
      stage: unit.taskId, sourceHash: unit.sourceHash, unitHash: digest(unit),
      ok: null, skipped: true, reason: 'no_new_api', added: [], regressed: [], pendingBrowser, frozen,
    });
  }
  checkReplay(slice.repair?.proof, scripts);
  const run = await runIsolatedChecks({ ...ctx, combinedSignal: slice.signal }, slice.files, scripts, plan);
  const summary = testSummary(unit, [], scripts, run, { api: unit.api.length, browser: 0 });
  return finishChecks(ctx, slice, unit, run, scripts, { ...summary, pendingBrowser, frozen });
}

export async function verifyIncrement(ctx, slice) {
  if (ctx.specResult.spec.sliceOutline && !slice.draft) throw new Error('Missing approved slice design.');
  // Keep the model's prompt local, but validate reused fixture steps against
  // every operation already approved at this point, including prerequisites.
  const basic = basicAcceptance(ctx.specResult.spec);
  const scoped = slice.draft ? {
    ...ctx, basicAcceptance: basic, specResult: { spec: slice.draft.spec },
    frozenApiContract: { version: 1, endpoints: [
      ...slice.units.flatMap(prior => prior.design.endpoints), ...slice.draft.design.endpoints,
    ] },
  } : ctx;
  const unit = slice.repair ? replayUnit(slice, planKey(ctx)) : await generateUnit(ctx, slice, scoped);
  if (slice.draft) unit.design = slice.draft.design;
  const order = [...slice.units, unit];
  const scripts = sliceScripts(order);
  const counts = expectedCounts(sliceScripts(slice.units), scripts, order);
  unit.counts = { http: counts.api, browserSuite: counts.browser };
  if (basic) return verifyBasicIncrement(ctx, slice, unit, scripts);
  checkReplay(slice.repair?.proof, scripts);
  const run = await runIsolatedChecks({ ...ctx, combinedSignal: slice.signal }, slice.files, scripts, batchPlan(order));
  const summary = testSummary(unit, slice.units, scripts, run, counts);
  return finishChecks(ctx, slice, unit, run, scripts, summary);
}

function checkMissingTests(ctx, coding) {
  if (ctx.specResult?.spec?.sliceOutline || ((ctx.runApiTest || ctx.runE2eTest) && coding.layerCommits?.some(layer => layer.sliceId))) {
    throw new Error('Missing independent test checkpoint for vertical slices.');
  }
}

function sliceEvidence(ctx, coding) {
  if (coding.sliceRevision) {
    const entries = revisionEvidence(coding);
    ctx.sliceBaseline = coding.sliceRevision.origin;
    ctx.sliceRevision = coding.sliceRevision;
    return entries;
  }
  const entries = coding.layerCommits.map(layer => coding.taskLedger[layer.taskId]);
  if (coding.sliceTests.at(-1).sourceHash !== coding.sourceHash) throw new Error('Incomplete slice test inventory for final candidate.');
  if (ctx.specResult.spec.sliceOutline) rememberSliceBaseline(ctx, coding, entries);
  return entries;
}

export function activateSliceTests(ctx, coding) {
  bindSliceRepair(ctx, coding);
  if (!coding.sliceTests?.length) return checkMissingTests(ctx, coding);
  const units = coding.sliceTests;
  checkPlannedExecution(ctx, units);
  const entries = sliceEvidence(ctx, coding);
  verifySliceHistory(ctx, units, entries);
  const scripts = sliceScripts(units);
  const last = entries.at(-1).checkEvidence.independent;
  const frozen = basicAcceptance(ctx.specResult.spec) ? last.frozen : last;
  if (frozen?.httpHash !== scripts.httpHash || frozen.browserHash !== scripts.browserHash) {
    throw new Error('Frozen suites differ from the last successful slice.');
  }
  if (units.length !== ctx.taskPlan.tasks.length
    || (ctx.runApiTest && !scripts.httpTestCode) || (ctx.runE2eTest && !scripts.browserTestCode)) {
    throw new Error('Incomplete slice test inventory for final candidate.');
  }
  ctx.sliceTests = units;
  if (ctx.specResult.spec.sliceOutline) {
    ctx.assembledSpec = composeSpec(ctx, units);
    const { spec, specMarkdown } = ctx.assembledSpec;
    for (const [name, content, kind] of [['spec-complete.json', JSON.stringify(spec), 'json'], ['spec-complete.md', specMarkdown, 'markdown']]) {
      ctx.tracer.registerArtifact({ nodeId: 'coding', stageId: 'spec', name, title: '完整设计规格', content, kind });
    }
  }
  ctx.attemptVerification.scripts = scripts;
}

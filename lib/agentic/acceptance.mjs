import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { basicAcceptance } from './acceptance/basic.mjs';
import { applyProjectFiles } from '../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { computeSourceHash } from './coder.mjs';
import { REVIEW_SEATS } from './prompts/review.mjs';
import { buildHandoffContract } from './context.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import {
  buildFragmentRepairPrompt,
  buildAcceptanceTestSystemPrompt,
  buildAcceptanceTestUserPrompt,
  buildSingleScriptUserPrompt,
} from './prompts/acceptance.mjs';
import {
  ACCEPTANCE_POLICY_HASH,
  ACCEPTANCE_POLICY_VERSION,
  assertNoScriptRelaxation,
  extendCoverageBaseline,
  suiteCoverageBaseline,
  validateAcceptanceScript,
} from './acceptance/validation.mjs';
import { httpGenerationBatches, mergeHttpTestChunks, needsChunkedGeneration, projectSpec } from './acceptance/generation-context.mjs';
import {
  checkFragmentRepairBaseline, expectedFragmentCases, fragmentValidationOptions, generationCoverageContract,
  inspectAcceptanceFragments, localizeRuntimeFailure, partialRepairState, pendingFragments, spliceAcceptanceRepair,
} from './acceptance/fragments.mjs';
import { registerBlockedAcceptance, saveFragmentUnit, storedFragments, writeAcceptanceSnapshot } from './acceptance/fragment-store.mjs';
import { acceptanceSuiteJunit } from './acceptance/junit.mjs';
import { launchEdgeBrowser, runAcceptanceSuiteOnWorkspace } from './acceptance/runner.mjs';
import {
  buildEvidenceIndexMarkdown,
  buildReviewReportMarkdown,
  markBugTrackerResolvedForRework,
  reviewCandidateAndTests,
  updateBugTracker,
} from './acceptance/review.mjs';

export {
  ACCEPTANCE_POLICY_HASH,
  ACCEPTANCE_POLICY_VERSION,
  assertNoScriptRelaxation,
  buildEvidenceIndexMarkdown,
  buildReviewReportMarkdown,
  markBugTrackerResolvedForRework,
  parseFragmentRepairResponse,
  parseSingleScriptResponse,
  reviewCandidateAndTests,
  runAcceptanceSuiteOnWorkspace,
  updateBugTracker,
  validateAcceptanceScript,
};

function appendObservations(lines, row) {
  if (row.observations?.length) lines.push(JSON.stringify(row.observations));
}

function formatTestRawLog(label, suite) {
  if (!suite) return '';
  if (suite.skipped) return `=== ${label} (SKIPPED) ===`;
  const lines = [`=== ${label} (${suite.ok ? 'PASSED' : 'FAILED'}: ${suite.passed ?? 0} passed / ${suite.failed ?? 0} failed) ===`];
  for (const c of suite.cases || []) {
    lines.push(`${c.passed ? '[PASS]' : '[FAIL]'} ${c.name} (${c.durationMs ?? 0}ms)`);
    appendObservations(lines, c);
  }
  for (const f of suite.failures || []) {
    lines.push(`\n--- FAILURE: ${f.name} ---\n${f.message}\n${f.stack || ''}`.trimEnd());
    appendObservations(lines, f);
  }
  if (suite.stderr?.trim()) {
    lines.push(`\n--- STDERR ---\n${suite.stderr.trim()}`);
  }
  return lines.join('\n');
}

function createVerificationChat(llm, signal, tracer, receipts, nodeId) {
  return async opts => {
    signal?.throwIfAborted();
    const res = await llm.chat({ ...opts, signal, role: 'verification' });
    if (res.receipt) receipts.push(res.receipt);
    tracer?.recordPrompt(nodeId, {
      role: 'verification',
      purpose: opts.purpose || 'generate_tests',
      model: res.receipt?.model,
      messages: opts.messages,
      responsePreview: res.content,
      durationMs: res.receipt?.durationMs,
      inputTokens: res.receipt?.inputTokens,
      outputTokens: res.receipt?.outputTokens,
    });
    return res;
  };
}

export class AcceptanceGenerationError extends Error {
  name = 'AcceptanceGenerationError';
}

function parseAcceptanceResponse(response) {
  if (response.finishReason === 'length') throw new AcceptanceGenerationError('Truncated acceptance script response.');
  try {
    return extractJsonObject(response.content);
  } catch (error) {
    throw new AcceptanceGenerationError(error.message);
  }
}

function suiteCodeKey(kind) {
  return kind === 'http' ? 'httpTestCode' : 'browserTestCode';
}

function readSuiteDraft(parsed, kind) {
  const code = parsed[suiteCodeKey(kind)];
  return {
    code: typeof code === 'string' ? code : '',
    coverageSummary: typeof parsed.coverageSummary === 'string' ? parsed.coverageSummary : '',
  };
}

function tryParseJsonObject(raw) {
  try {
    return extractJsonObject(raw);
  } catch {
    return null;
  }
}

function extractCodeFences(raw) {
  const blocks = [];
  const lines = String(raw ?? '').replace(/\r\n/gu, '\n').split('\n');
  let active = null;
  for (const line of lines) {
    if (!active) {
      const open = line.match(/^\s*```([a-zA-Z0-9_-]*)\s*$/u);
      if (open) active = { lang: open[1].toLowerCase(), lines: [] };
      continue;
    }
    if (/^\s*```\s*$/u.test(line)) {
      blocks.push({ lang: active.lang, code: active.lines.join('\n').trim() });
      active = null;
      continue;
    }
    active.lines.push(line);
  }
  return blocks;
}

function extractFencedJsCode(raw) {
  const blocks = extractCodeFences(raw).filter(block => block.code && (!block.lang || ['js', 'javascript', 'mjs', 'cjs'].includes(block.lang)));
  if (blocks.length) {
    const withTests = blocks.filter(block => /\b(?:test|it|import)\b/u.test(block.code));
    const pool = withTests.length ? withTests : blocks;
    return pool.sort((a, b) => b.code.length - a.code.length)[0].code;
  }
  const trimmed = String(raw ?? '').trim();
  if (/^(?:import\b|(?:test|it)\s*\(|async\s+function\b|function\b|const\b|let\b|\/\/|\/\*)/u.test(trimmed) && /\b(?:test|it)\s*\(/u.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function extractCoverageLine(raw) {
  const head = String(raw ?? '').split(/^\s*```/mu)[0] ?? '';
  const match = head.match(/^\s*(?:coverage(?:\s+summary)?)\s*[:：]\s*(.+)$/imu);
  return match ? match[1].trim() : '';
}

function parseSingleScriptResponse(response, kind) {
  if (response.finishReason === 'length') throw new AcceptanceGenerationError('Truncated acceptance script response.');
  const raw = String(response.content ?? '');
  const key = suiteCodeKey(kind);
  const parsed = tryParseJsonObject(raw);
  if (parsed && typeof parsed[key] === 'string') return readSuiteDraft(parsed, kind);
  const code = extractFencedJsCode(raw);
  if (!code) throw new AcceptanceGenerationError('Acceptance script response did not contain valid JavaScript code or JSON object.');
  return { code, coverageSummary: extractCoverageLine(raw) };
}

function parseFragmentRepairResponse(response, kind) {
  if (response.finishReason === 'length') throw new AcceptanceGenerationError('Truncated acceptance script response.');
  const raw = String(response.content ?? '');
  const key = suiteCodeKey(kind);
  const parsed = tryParseJsonObject(raw);
  const jsonFragment = parsed ? (parsed.fragmentCode ?? parsed[key]) : null;
  if (typeof jsonFragment === 'string' || Array.isArray(jsonFragment)) return jsonFragment;
  const code = extractFencedJsCode(raw);
  if (!code) throw new AcceptanceGenerationError('Fragment repair response did not contain replacement JavaScript code.');
  return code;
}

async function generateSingleAcceptanceScript(chat, systemPrompt, options, kind, repair) {
  const baseUserPrompt = buildAcceptanceTestUserPrompt({
    ...options, layer: kind === 'http' ? 'api' : 'e2e', ...repair,
  });
  const res = await chat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildSingleScriptUserPrompt(baseUserPrompt, kind) },
    ],
    jsonMode: false,
    maxOutputTokens: 12288,
    purpose: `generate_${kind}_script`,
  });
  return parseSingleScriptResponse(res, kind);
}

function checkGeneratedSuite(code, kind, options) {
  const contract = generationCoverageContract(kind, options);
  const check = validateAcceptanceScript(code, kind, fragmentValidationOptions(contract, options.chunk));
  if (check.syntaxError && options.allowSyntaxRepair) return [];
  if (!check.ok) return check.errors;
  // Individual HTTP batches cover a subset; the merged script owns the full baseline.
  if (options.chunk) return options.checkMerged?.(code) ?? [];
  const baseline = suiteCoverageBaseline(options.coverageBaseline, kind);
  const previous = options.previousScripts?.[suiteCodeKey(kind)];
  if (previous || baseline) {
    try {
      assertNoScriptRelaxation(previous, code, kind, baseline);
    } catch (error) {
      return [error.message];
    }
  }
  return [];
}

export function hashAcceptanceScripts(httpTestCode, browserTestCode) {
  return {
    httpTestCode,
    browserTestCode,
    httpHash: createHash('sha256').update(httpTestCode).digest('hex'),
    browserHash: createHash('sha256').update(browserTestCode).digest('hex'),
  };
}

export function acceptanceScriptsForExecution(scripts) {
  return {
    httpTestCode: scripts.syntaxDrafts?.httpTestCode ?? scripts.httpTestCode,
    browserTestCode: scripts.syntaxDrafts?.browserTestCode ?? scripts.browserTestCode,
  };
}

function scopeTestPrompt(prompt, { runApiTest, runE2eTest }) {
  if (runApiTest && runE2eTest) return prompt;
  const disabledField = runApiTest ? 'browserTestCode' : 'httpTestCode';
  return `${prompt}\nThe workflow has disabled ${disabledField}. Return an empty string for that field and cover requirements with the enabled suite.`;
}

function failedGeneration(errors) {
  return new AcceptanceGenerationError('Independent Test Agent failed to produce valid test scripts: ' + errors.join('; '));
}

function reportFailedDraft(options, kind, attempt, failedDraft, staticValidationErrors) {
  options.tracer?.log(options.nodeId, 'warn', 'static_guard',
    `${kind} acceptance script validation (${attempt}/3): ${staticValidationErrors.join('; ')}`);
  return { failedDraft, staticValidationErrors };
}

function repairPromptEntries(options, kind, inspection, errors) {
  const { tcIds } = generationCoverageContract(kind, options);
  const missing = tcIds.filter(id => !inspection.check.tcIds.includes(id));
  const missingCases = options.testCases.filter(item => missing.includes(item.id));
  return pendingFragments(inspection).map(({ name, startLine, code, diagnostics, tcIds, reqIds, chunkId }) => ({
    name, startLine, code, diagnostics, tcIds, reqIds, ...(chunkId && { chunkId }),
    expectedCases: [...new Set([...expectedFragmentCases(options.testCases, { tcIds, reqIds }), ...(!chunkId ? missingCases : [])])],
    errors: errors.filter(error => !inspection.check.diagnostics.some(item => item.message === error)),
  }));
}

function suiteFeedbackFailures(options, kind) {
  return options.feedback?.[kind === 'http' ? 'httpFailures' : 'browserFailures'] ?? [];
}

async function generateFragmentRepair(chat, options, kind, unit, inspection) {
  const pending = repairPromptEntries(options, kind, inspection, unit.errors);
  const ids = pending.flatMap(fragment => [...fragment.reqIds, ...fragment.expectedCases.flatMap(item => item.reqIds)]);
  const spec = options.chunk || kind !== 'http' ? options.spec : projectSpec(options.spec, ids, pending);
  const res = await chat({
    messages: [
      { role: 'system', content: 'Repair independent Node.js acceptance tests. Use the supplied preamble unchanged. Assert actual HTTP or DOM behavior against each locked expected result. Pair browser harness checks with real DOM assertions.' },
      { role: 'user', content: [buildFragmentRepairPrompt({
        kind, preamble: inspection.preamble.code, pending, spec,
        chunks: inspection.chunks.filter(chunk => pending.some(item => item.chunkId === chunk.id)),
        candidateFiles: options.runtimeTriage || (kind === 'http' && spec?.apiContract?.endpoints.length) ? options.candidateFiles : undefined,
        browserObservation: kind === 'browser' ? options.browserObservation : null,
        locked: inspection.runtimeFailures
          ? inspection.fragments.filter(item => !inspection.runtimeFailures.includes(item)).map(({ name, tcIds }) => ({ name, tcIds }))
          : storedFragments(options.fragmentStore).map(({ name, tcIds }) => ({ name, tcIds })),
      }), options.runtimeTriage ? JSON.stringify(options.feedback) : ''].filter(Boolean).join('\n') },
    ],
    jsonMode: false,
    maxOutputTokens: 12288,
    purpose: `generate_${kind}_fragment_repair`,
  });
  const replacementCode = parseFragmentRepairResponse(res, kind);
  try {
    return spliceAcceptanceRepair(unit.code, inspection, replacementCode, kind, options);
  } catch (error) {
    throw new AcceptanceGenerationError(error.message);
  }
}

async function rememberDraft(options, kind, part, errors, anchor = null) {
  const inspection = partialRepairState(part.code, kind, options);
  if (!inspection && !errors.length && validateAcceptanceScript(part.code, kind).syntaxError) return null;
  return saveFragmentUnit(options, kind, part, {
    anchor: inspection && errors.length ? (anchor ?? part.code) : null, complete: !errors.length, errors,
  });
}

async function blockedGeneration(options, kind, unit, repair, attempts = 3, reason = null) {
  const code = unit?.code ?? repair.failedDraft ?? '';
  const coverageContract = generationCoverageContract(kind, options);
  const inspection = inspectAcceptanceFragments(code, kind, fragmentValidationOptions(coverageContract, options.chunk));
  const errors = repair.staticValidationErrors;
  const runtimeInspection = options.runtimeTriage
    && localizeRuntimeFailure(inspection, options.runtimeTriage, suiteFeedbackFailures(options, kind), kind);
  const entries = !reason && unit?.anchor && inspection.fragments.length
    ? repairPromptEntries(options, kind, runtimeInspection || inspection, errors)
    : [{ code, diagnostics: inspection.check.diagnostics, expectedCases: options.testCases.filter(item => coverageContract.tcIds.includes(item.id)) }];
  const blockedState = {
    ...options.candidateIdentity,
    suite: kind === 'http' ? 'api_test' : 'e2e_test', kind,
    fragmentStore: options.fragmentStore, persistedFragments: storedFragments(options.fragmentStore),
    baselineScripts: options.previousScripts,
    ...(reason && { reason, scriptHash: inspection.scriptHash }),
    failedFragments: entries.map(item => ({ ...item, errors, attempts })),
    diagnostics: inspection.check.diagnostics, coverageContract: options.suiteCoverageContract ?? coverageContract,
  };
  const content = registerBlockedAcceptance(options.tracer, blockedState);
  await writeAcceptanceSnapshot(options.persistenceDir, 'acceptance-blocked-state.json', content);
  return Object.assign(failedGeneration(errors), { code: 'acceptance_generation_blocked', blockedState });
}

async function repairDraftAttempt(chat, systemPrompt, options, kind, unit, repair, initialDraft) {
  if (initialDraft) return { part: initialDraft, errors: checkGeneratedSuite(initialDraft.code, kind, options) };
  const partial = unit?.anchor && partialRepairState(unit.code, kind, options);
  const inspection = options.runtimeTriage
    ? localizeRuntimeFailure(partial, options.runtimeTriage, suiteFeedbackFailures(options, kind), kind)
    : partial;
  if (!inspection) {
    if (options.runtimeTriage && options.requireLocalizedRepair) {
      throw new AcceptanceGenerationError('Frozen acceptance failure does not identify exactly one test fragment.');
    }
    const part = await generateSingleAcceptanceScript(chat, systemPrompt, options, kind, repair);
    return { part, errors: checkGeneratedSuite(part.code, kind, options) };
  }
  const part = await generateFragmentRepair(chat, options, kind, unit, inspection);
  const errors = checkGeneratedSuite(part.code, kind, options);
  if (options.runtimeTriage && errors.length) return { part: null, errors };
  if (!errors.length) {
    const relaxation = checkFragmentRepairBaseline(unit.anchor, part.code, kind);
    if (relaxation.length) return { part: null, errors: relaxation };
  }
  return { part, errors };
}

async function tryRepairDraft(run, previousErrors) {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof AcceptanceGenerationError)) throw error;
    return { part: null, errors: [...new Set([...previousErrors, error.message])] };
  }
}

async function runRepairAttempts({ chat, systemPrompt, options, kind, initialDraft, initialRepair, unit }) {
  let repair = initialRepair;
  const attempts = options.llm?.stopOnFirstFailure ? 1 : 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    options.signal?.throwIfAborted();
    const { part, errors } = await tryRepairDraft(
      () => repairDraftAttempt(chat, systemPrompt, options, kind, unit, repair, attempt === 1 ? initialDraft : null),
      unit?.errors ?? repair.staticValidationErrors ?? [],
    );
    options.signal?.throwIfAborted();
    if (part) unit = await rememberDraft(options, kind, part, errors, unit?.anchor);
    else if (unit) unit.errors = errors;
    if (!errors.length) return { ...part, attempts: attempt };
    repair = reportFailedDraft(options, kind, attempt, part?.code ?? repair.failedDraft, errors);
  }
  throw await blockedGeneration(options, kind, unit, repair, attempts);
}

async function repairAcceptanceUnit(chat, systemPrompt, options, kind, initialDraft = null, initialRepair = {}) {
  const unit = options.fragmentStore[options.unitId ?? `${kind}:single`];
  if (unit?.complete && !checkGeneratedSuite(unit.code, kind, options).length) return { ...unit, attempts: 1 };
  return runRepairAttempts({
    chat, systemPrompt, options, kind, initialDraft, unit,
    initialRepair: unit ? { failedDraft: unit.code, staticValidationErrors: unit.errors } : initialRepair,
  });
}

function collectGeneratedScripts(httpTestCode, browserTestCode, parts) {
  return {
    httpTestCode,
    browserTestCode,
    coverageSummary: parts.map(part => part.coverageSummary).filter(Boolean).join(' | '),
  };
}

async function generateChunkedScripts(chat, systemPrompt, input) {
  const options = { ...input, allowSyntaxRepair: false };
  const { runApiTest, runE2eTest } = options.testSwitches;
  const httpParts = [];
  const batches = runApiTest ? httpGenerationBatches(options) : [];
  const suiteCoverageContract = generationCoverageContract('http', options);
  if (runApiTest) {
    for (const batch of batches) {
      batch.suiteCoverageContract = suiteCoverageContract;
      httpParts.push(await repairAcceptanceUnit(chat, systemPrompt, batch, 'http'));
    }
  }
  let httpTestCode = mergeHttpTestChunks(httpParts.map(part => part.code), batches);
  if (runApiTest) {
    const errors = checkGeneratedSuite(httpTestCode, 'http', options);
    if (errors.length) {
      httpTestCode = await repairMergedCoverage(chat, systemPrompt, options, httpTestCode, errors);
    }
  }
  const browserPart = runE2eTest
    ? await repairAcceptanceUnit(chat, systemPrompt, options, 'browser')
    : {};
  return collectGeneratedScripts(httpTestCode, browserPart.code ?? '', [...httpParts, browserPart]);
}

async function repairMergedCoverage(chat, systemPrompt, options, code, errors) {
  if (options.llm?.stopOnFirstFailure) throw failedGeneration(errors);
  const scriptHash = createHash('sha256').update(code).digest('hex');
  const scoped = { ...options, unitId: `http:merged:${scriptHash}` };
  const inspection = partialRepairState(code, 'http', scoped);
  const unit = await rememberDraft(scoped, 'http', { code }, errors);
  try {
    if (!inspection?.missingTcIds.length || inspection.fragments.some(fragment => !fragment.passed)
      || !pendingFragments(inspection).length) throw new Error('Merged coverage does not identify a safe insertion.');
  } catch (error) {
    throw await blockedGeneration(scoped, 'http', unit, { staticValidationErrors: [...errors, error.message] }, 0, 'missing_coverage_owner');
  }
  return (await repairAcceptanceUnit(chat, systemPrompt, scoped, 'http')).code;
}

async function generateCombinedDraft(chat, systemPrompt, options) {
  const single = options.isolated && !(options.testSwitches.runApiTest && options.testSwitches.runE2eTest);
  const kind = options.testSwitches.runApiTest ? 'http' : 'browser';
  const prompt = single
    ? buildSingleScriptUserPrompt(buildAcceptanceTestUserPrompt({ ...options, layer: kind === 'http' ? 'api' : 'e2e' }), kind)
    : scopeTestPrompt(buildAcceptanceTestUserPrompt(options), options.testSwitches);
  const response = await chat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt },
    ],
    jsonMode: !single,
    maxOutputTokens: 12288,
    purpose: options.previousScripts || options.feedback ? 'revise_tests_1' : 'generate_tests_1',
  });
  try {
    if (single && !tryParseJsonObject(response.content)?.[suiteCodeKey(kind)]) {
      const draft = parseSingleScriptResponse(response, kind);
      return { parsed: { [suiteCodeKey(kind)]: draft.code, coverageSummary: draft.coverageSummary } };
    }
    return { parsed: parseAcceptanceResponse(response) };
  } catch (error) {
    if (options.llm?.stopOnFirstFailure || !(error instanceof AcceptanceGenerationError)) throw error;
    return { repair: { staticValidationErrors: [error.message] } };
  }
}

async function firstSuiteDraft(chat, systemPrompt, options) {
  if (options.resumeFragments) return {};
  if (options.pendingBrowser && !options.feedback && !options.testSwitches.runApiTest) {
    return { parsed: { browserTestCode: options.pendingBrowser } };
  }
  const result = await generateCombinedDraft(chat, systemPrompt, options);
  // Older providers may attach both files. Do not validate, execute or count the
  // second draft until the browser node independently accepts it.
  if (options.isolated && options.testSwitches.runApiTest && !options.feedback
    && typeof result.parsed?.browserTestCode === 'string') options.pendingBrowser = result.parsed.browserTestCode;
  return result;
}

async function generateCombinedScripts(chat, systemPrompt, options) {
  const { parsed, repair } = await firstSuiteDraft(chat, systemPrompt, options);
  const { runApiTest, runE2eTest } = options.testSwitches;
  // Save browser evidence before HTTP repair can block combined generation.
  if (parsed && runApiTest && runE2eTest) {
    const browser = readSuiteDraft(parsed, 'browser');
    await rememberDraft(options, 'browser', browser, checkGeneratedSuite(browser.code, 'browser', options));
  }
  const generate = kind => repairAcceptanceUnit(chat, systemPrompt, options, kind, parsed && readSuiteDraft(parsed, kind), repair);
  const http = runApiTest ? await generate('http') : { code: '' };
  const browser = runE2eTest ? await generate('browser') : { code: '' };
  const parts = parsed && (http.attempts ?? 1) === 1 && (browser.attempts ?? 1) === 1
    ? [readSuiteDraft(parsed, 'http')]
    : [http, browser].filter(part => !parsed || part.attempts > 1);
  return collectGeneratedScripts(http.code, browser.code, parts);
}

function runtimeUnitId(kind, previous) {
  return `${kind}:runtime:${createHash('sha256').update(previous ?? '').digest('hex')}`;
}

function isMergedHttpScript(previous, kind) {
  return kind === 'http' && (previous?.includes('/* taskflow-http-chunk:') || inspectAcceptanceFragments(previous, kind).chunks.length > 0);
}

async function requireRuntimeRepairIdentity(options, kind, unit, previous, triage) {
  const hash = createHash('sha256').update(previous ?? '').digest('hex');
  const block = (reason, message) => blockedGeneration(options, kind, unit, { staticValidationErrors: [message] }, 0, reason);
  if ((options.requireLocalizedRepair && !triage.scriptHash) || (triage.scriptHash && triage.scriptHash !== hash)) {
    throw await block('stale_script_hash', 'Runtime evidence does not match the frozen acceptance script hash.');
  }
  const mismatchedCandidate = ['candidateCommit', 'sourceHash'].some(key =>
    triage[key] && options.candidateIdentity[key] && triage[key] !== options.candidateIdentity[key]);
  if (mismatchedCandidate) throw await block('stale_candidate', 'Runtime evidence does not match the frozen candidate.');
  if (options.requireLocalizedRepair) {
    const inspection = localizeRuntimeFailure(partialRepairState(previous, kind, options), triage, suiteFeedbackFailures(options, kind), kind);
    if (!inspection) throw await block('unlocalized_runtime_failure', 'Frozen acceptance failure does not identify exactly one test fragment.');
    try {
      if (!pendingFragments(inspection).length) throw new Error('No repairable frozen fragments.');
    } catch (error) {
      throw await block('missing_coverage_owner', error.message);
    }
  }
}

async function generateRuntimeRepair(chat, systemPrompt, input, kind, triage) {
  const feedback = input.feedback ?? { triage };
  const previous = input.previousScripts?.[suiteCodeKey(kind)];
  const unitId = runtimeUnitId(kind, previous);
  const options = {
    ...input, feedback, runtimeTriage: triage, allowSyntaxRepair: false, unitId,
    requireLocalizedRepair: Boolean(feedback.localizedOnly || isMergedHttpScript(previous, kind)),
  };
  const priorUnit = options.fragmentStore[unitId];
  if (previous && (!priorUnit || priorUnit.complete)) {
    await rememberDraft(options, kind, { code: previous }, [triage.failure?.message ?? 'Frozen coverage requires repair.']);
  }
  await requireRuntimeRepairIdentity(options, kind, options.fragmentStore[unitId], previous, triage);
  const part = await repairAcceptanceUnit(chat, systemPrompt, options, kind);
  return collectGeneratedScripts(kind === 'http' ? part.code : '', kind === 'browser' ? part.code : '', [part]);
}

function restoreRuntimeFeedback(options, kind) {
  const previous = options.previousScripts?.[suiteCodeKey(kind)];
  const runtime = options.fragmentStore[runtimeUnitId(kind, previous)];
  options.feedback ??= runtime?.runtimeFeedback;
  return options.feedback?.triage ?? runtime?.runtimeTriage ?? options.fragmentStore[`${kind}:single`]?.runtimeTriage;
}

const ACCEPTANCE_GENERATION_DEFAULTS = {
  spec: null,
  testPlan: null,
  previousScripts: null,
  coverageBaseline: null,
  browserObservation: null,
  feedback: null,
  allowSyntaxRepair: false,
  tracer: null,
  testSwitches: { runApiTest: true, runE2eTest: true },
  fragmentStore: {},
  resumeFragments: false,
};

function acceptanceGenerationOptions(config = {}) {
  const opts = { ...config };
  for (const [key, fallback] of Object.entries(ACCEPTANCE_GENERATION_DEFAULTS)) {
    if (opts[key] === undefined) opts[key] = key === 'fragmentStore' ? {} : fallback;
  }
  const testCases = opts.testCases ?? opts.testPlan?.testCases ?? [];
  const { candidateCommit, sourceHash, attempt, round } = opts;
  return {
    llm: opts.llm, requirements: opts.requirements, spec: opts.spec, designVersionSummary: opts.designVersionSummary,
    testPlan: opts.testPlan, testCases, candidateFiles: opts.candidateFiles, previousScripts: opts.previousScripts,
    coverageBaseline: opts.coverageBaseline, browserObservation: opts.browserObservation, feedback: opts.feedback,
    failedDraft: opts.failedDraft, staticValidationErrors: opts.staticValidationErrors, tracer: opts.tracer,
    signal: opts.signal, testSwitches: opts.testSwitches, allowSyntaxRepair: opts.allowSyntaxRepair,
    browserCoverageEnabled: opts.browserCoverageEnabled, maxCasesPerBatch: opts.maxCasesPerBatch,
    fragmentStore: opts.fragmentStore, resumeFragments: opts.resumeFragments,
    candidateIdentity: { candidateCommit, sourceHash, attempt, round },
  };
}

function collectGeneratedEvidence(parsed, allowSyntaxRepair) {
  const { coverageSummary, ...code } = parsed;
  const syntaxDrafts = {};
  if (allowSyntaxRepair) {
    for (const kind of ['http', 'browser']) {
      const key = suiteCodeKey(kind);
      if (!validateAcceptanceScript(code[key], kind).syntaxError) continue;
      syntaxDrafts[key] = code[key];
      code[key] = '';
    }
  }
  const scripts = hashAcceptanceScripts(code.httpTestCode, code.browserTestCode);
  if (Object.keys(syntaxDrafts).length) return { ...scripts, coverageSummary: '', syntaxDrafts };
  return { ...scripts, coverageSummary };
}

export async function generateAcceptanceScripts(config = {}) {
  const input = acceptanceGenerationOptions(config);
  const { llm, signal, tracer, testSwitches } = input;
  const receipts = [];
  const nodeId = testSwitches.runApiTest ? 'api_test' : 'e2e_test';
  const chat = createVerificationChat(llm, signal, tracer, receipts, nodeId);
  const systemPrompt = buildAcceptanceTestSystemPrompt();
  const options = { ...input, nodeId, isolated: config.isolated, pendingBrowser: config.pendingBrowser, persistenceDir: config.persistenceDir ?? config.rootDir };
  let parsed;
  try {
    const kind = testSwitches.runApiTest ? 'http' : 'browser';
    const triage = restoreRuntimeFeedback(options, kind);
    if (triage?.classification === 'test_defect') {
      parsed = await generateRuntimeRepair(chat, systemPrompt, options, kind, triage);
    } else {
      const generate = needsChunkedGeneration(input) ? generateChunkedScripts : generateCombinedScripts;
      parsed = await generate(chat, systemPrompt, options);
    }
  } catch (error) {
    if (error.code === 'acceptance_generation_blocked') error.receipts = receipts;
    throw error;
  }
  signal?.throwIfAborted();
  return { ...collectGeneratedEvidence(parsed, input.allowSyntaxRepair),
    ...(testSwitches.runApiTest && options.pendingBrowser && { pendingBrowser: options.pendingBrowser }), receipts, usage: summarizeReceipts(receipts),
    fragmentStore: options.fragmentStore, persistedFragments: storedFragments(options.fragmentStore) };
}

function resolveAcceptanceOptions(options = {}) {
  const defaults = {
    spec: null,
    testPlan: null,
    staticAudit: null,
    bugTracker: [],
    executable: process.env.EXECUTION_SANDBOX_EXE,
    startRuntime: startWebRuntime,
    launchBrowser: launchEdgeBrowser,
    runBrowser: true,
    runApiTest: true,
    runE2eTest: true,
    runReview: true,
    parallelReviewSeats: true,
    maxTestRounds: 2,
    previousScripts: null,
    attempt: 1,
    tracer: null,
    onProgress: () => {},
    reviewDataDir: null,
    reviewIdentity: null,
    reworkMs: null,
    reworkEvidence: {},
  };
  const resolved = { ...options };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (resolved[key] === undefined) resolved[key] = fallback;
  }
  resolved.runE2eTest = resolved.runE2eTest && resolved.runBrowser;
  return resolved;
}

function summarizeScripts(scripts) {
  if (!scripts) return null;
  return {
    httpTestCode: scripts.httpTestCode,
    browserTestCode: scripts.browserTestCode,
    httpHash: scripts.httpHash,
    browserHash: scripts.browserHash,
    coverageSummary: scripts.coverageSummary,
  };
}

export function buildAcceptanceOutcome({
  status,
  routing,
  candidateCommit,
  sourceHash,
  scripts,
  execution,
  review,
  evidenceIndex = null,
  rounds,
  stalled = false,
  receipts,
  extra = {},
}) {
  return {
    status,
    routing,
    ...extra,
    candidateCommit,
    sourceHash,
    scripts: summarizeScripts(scripts),
    execution,
    review,
    reportMarkdown: review?.reportMarkdown ?? null,
    evidenceIndex,
    rounds,
    stalled,
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

function registerArtifactVersions(tracer, names, artifact) {
  for (const name of names) tracer?.registerArtifact({ ...artifact, name });
}

export function recordSuiteArtifacts({ tracer, attempt, round, nodeId, suite }) {
  const isApi = nodeId === 'api_test';
  const label = isApi ? '自动化接口测试（HTTP + SQLite 重启持久化）' : '端到端集成验收（桌面 1280×800 + 窄屏 390×844 Edge）';
  const prefix = isApi ? 'http' : 'e2e';
  const junitKind = isApi ? 'api' : 'e2e';
  const stamp = 'a' + attempt + '-r' + round;
  const rawLog = formatTestRawLog(label, suite);
  registerArtifactVersions(tracer, [prefix + '-test-log-' + stamp + '.txt', prefix + '-test-log-r' + attempt + '.txt'], {
    nodeId, title: label + '原始日志', stageId: 'export', kind: 'log', content: rawLog,
  });

  const xml = acceptanceSuiteJunit(junitKind, suite);
  if (xml) {
    registerArtifactVersions(tracer, ['junit-' + junitKind + '-' + stamp + '.xml', 'junit-' + junitKind + '.xml'], {
      nodeId, title: label + ' JUnit', stageId: 'export', kind: 'xml', content: xml,
    });
  }
  for (const [index, screenshot] of (suite.screenshots ?? []).entries()) {
    tracer?.registerArtifact({
      nodeId, name: 'e2e-failure-' + stamp + '-' + (index + 1) + '.png',
      title: screenshot.testName + ' (' + screenshot.viewport + ')',
      stageId: 'export', kind: 'image', content: screenshot.bytesBase64,
    });
  }
  return rawLog;
}

function suiteScriptArtifact(suite, code, name) {
  return !suite.skipped && code ? name : null;
}

export function recordHttpComplete({
  tracer,
  attempt,
  round = 1,
  httpScriptName,
  browserScriptName,
  scripts,
  httpResult,
  runE2eTest,
  nodeMetrics = null,
}) {
  const rawLog = recordSuiteArtifacts({ tracer, attempt, round, nodeId: 'api_test', suite: httpResult });
  tracer?.finishNode('api_test', {
    status: httpResult.skipped ? 'skipped' : (httpResult.ok ? 'passed' : 'failed'),
    nodeMetrics,
    attempt,
    summary: httpResult.skipped
      ? '自动化接口测试已按工作流配置跳过（未验证）。'
      : `自动化接口测试${httpResult.ok ? '全部通过' : '发现失败'}：${httpResult.passed} 通过 / ${httpResult.failed} 失败。`,
    testSuite: {
      kind: 'api_http_sqlite',
      scriptArtifact: suiteScriptArtifact(httpResult, scripts.httpTestCode, httpScriptName),
      logArtifact: `http-test-log-r${attempt}.txt`,
      passed: httpResult.passed,
      failed: httpResult.failed,
      cases: httpResult.cases || [],
      failures: httpResult.failures || [],
      rawLog,
    },
    handoffToNext: !httpResult.skipped && runE2eTest ? buildHandoffContract({
      fromNode: 'api_test',
      toNode: 'e2e_test',
      summary: `自动化接口测试完成（${httpResult.passed} 通过 / ${httpResult.failed} 失败），交接至端到端集成验收（真实 Edge 双视口）。`,
      artifactHashes: { [httpScriptName]: scripts.httpHash },
      keyDecisions: (httpResult.cases || []).slice(0, 10).map(c => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}`),
      nextPromptPreview: `独立副本重新初始化 SQLite 数据库并执行 ${browserScriptName}（桌面 1280×800 + 窄屏 390×844 Microsoft Edge）。`,
    }) : null,
  });
}

export function recordBrowserComplete({
  tracer,
  attempt,
  round = 1,
  candidateCommit,
  httpScriptName,
  browserScriptName,
  scripts,
  browserResult,
  reviewEnabled,
  seatsCount,
  nodeMetrics = null,
}) {
  const rawLog = recordSuiteArtifacts({ tracer, attempt, round, nodeId: 'e2e_test', suite: browserResult });
  tracer?.finishNode('e2e_test', {
    status: browserResult.skipped ? 'skipped' : (browserResult.ok ? 'passed' : 'failed'),
    nodeMetrics,
    attempt,
    summary: browserResult.skipped
      ? '端到端浏览器测试已按配置跳过。'
      : `端到端集成验收${browserResult.ok ? '全部通过' : '发现失败'}：${browserResult.passed} 通过 / ${browserResult.failed} 失败。`,
    testSuite: {
      kind: 'e2e_browser_edge',
      scriptArtifact: suiteScriptArtifact(browserResult, scripts.browserTestCode, browserScriptName),
      logArtifact: `e2e-test-log-r${attempt}.txt`,
      passed: browserResult.passed,
      failed: browserResult.failed,
      cases: browserResult.cases || [],
      failures: browserResult.failures || [],
      rawLog,
    },
    handoffToNext: reviewEnabled ? buildHandoffContract({
      fromNode: 'e2e_test',
      toNode: 'review',
      summary: `将冻结源码与已启用的测试证据交给 ${seatsCount} 席独立代码审查 Agent。`,
      artifactHashes: {
        ...(scripts.httpTestCode ? { [httpScriptName]: scripts.httpHash } : {}),
        ...(scripts.browserTestCode ? { [browserScriptName]: scripts.browserHash } : {}),
      },
      keyDecisions: [
        `候选提交：${candidateCommit}`,
        `E2E 结果：${browserResult.skipped ? '已跳过' : summarizeSuite(browserResult)}`,
      ],
      nextPromptPreview: `向 ${seatsCount} 席独立审查 Agent 发送原始需求、冻结源码、测试脚本与实际执行结果。`,
    }) : null,
  });
}

function describeReviewNextStep(lastReview) {
  if (lastReview.complete === false || ['stalled', 'verification_failed'].includes(lastReview.routing)) return null;
  if (lastReview.routing === 'accepted') {
    return {
      target: 'release',
      preview: '全部阻塞项清零，放行至 ZIP 封存与干净目录冷启动复验。',
    };
  }
  if (lastReview.routing === 'reverify_same_candidate') {
    return {
      target: 'api_test',
      preview: `测试缺口反馈（零编码同提交复验）：${lastReview.blockingVerificationGaps.map(i => `[${i.key}] ${i.title}`).join('；')}`,
    };
  }
  return {
    target: 'coding',
    preview: `代码缺陷返工清单（发回 Coding Agent）：${lastReview.blockingCodeDefects.map(i => `[${i.key}] ${i.title} (${i.target})`).join('；')}`,
  };
}

export function recordReviewComplete({ tracer, attempt, round = 1, lastReview, nodeMetrics = null }) {
  const reportName = `review-report-r${attempt}.md`;
  registerArtifactVersions(tracer, ['review-report-a' + attempt + '-r' + round + '.md', reportName], {
    nodeId: 'review',
    title: `独立代码审查报告（第 ${attempt} 轮）`,
    stageId: 'review',
    kind: 'markdown',
    content: lastReview.reportMarkdown,
  });
  const nextStep = describeReviewNextStep(lastReview);
  tracer?.finishNode('review', {
    status: lastReview.routing === 'accepted' ? 'passed' : 'failed',
    nodeMetrics,
    attempt,
    summary: `审查裁决：${lastReview.verdict} → ${lastReview.routing}（阻塞 ${lastReview.openBlockingIssues} 项，建议 ${lastReview.advisories.length} 项），已提交 ${reportName}。`,
    reviewSeats: {
      mode: lastReview.reviewMode,
      reportArtifact: reportName,
      verdict: lastReview.verdict,
      routing: lastReview.routing,
      openBlockingIssues: lastReview.openBlockingIssues,
      metrics: lastReview.metrics ?? null,
      bugTracker: lastReview.bugTracker ?? [],
      seats: lastReview.seats,
    },
    handoffToNext: nextStep && buildHandoffContract({
      fromNode: 'review',
      toNode: nextStep.target,
      summary: nextStep.preview,
      artifactHashes: { [reportName]: createHash('sha256').update(lastReview.reportMarkdown).digest('hex') },
      keyDecisions: (lastReview.seats || []).map(s => `${s.title}: ${s.verdict}（${s.blockingCount} 阻塞）`),
      payload: { verdict: lastReview.verdict, routing: lastReview.routing, blockingIssues: lastReview.blockingCodeDefects, verificationGaps: lastReview.blockingVerificationGaps },
      nextPromptPreview: nextStep.preview,
    }),
  });
}

function canReuseScripts(scripts, { runApiTest, runE2eTest }) {
  return scripts && (!runApiTest || scripts.httpTestCode) && (!runE2eTest || scripts.browserTestCode);
}

function acceptedPreviousScripts(scripts) {
  if (!scripts) return null;
  const entries = ['http', 'browser'].flatMap(kind => {
    const key = suiteCodeKey(kind);
    return validateAcceptanceScript(scripts[key], kind).ok ? [[key, scripts[key]]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : null;
}

function previousSuiteOptions(opts, scripts) {
  const previous = opts.resumeBaselineScripts ?? acceptedPreviousScripts(scripts);
  if (!opts.isolated || !previous) return { previousScripts: previous };
  const key = opts.runApiTest ? 'httpTestCode' : 'browserTestCode';
  return { previousScripts: previous[key] ? { [key]: previous[key] } : null,
    pendingBrowser: scripts?.pendingBrowser };
}

export async function ensureRoundScripts({ opts, validatedFiles, scripts, testFeedback, round, allReceipts }) {
  const { runApiTest, runE2eTest } = opts;
  if (!runApiTest && !runE2eTest) return hashAcceptanceScripts('', '');
  if (!testFeedback && canReuseScripts(scripts, opts)) {
    return {
      ...scripts,
      ...hashAcceptanceScripts(runApiTest ? scripts.httpTestCode : '', runE2eTest ? scripts.browserTestCode : ''),
    };
  }
  const nodeId = runApiTest ? 'api_test' : 'e2e_test';
  opts.onProgress({ phase: 'generate_tests', round });
  opts.tracer?.log(
    nodeId,
    'info',
    'generate_scripts',
    testFeedback
      ? '根据审查反馈修补独立测试脚本（反放宽门禁生效）…'
      : '独立测试 Agent 正在基于原始需求为已启用的验收套件生成测试脚本…',
  );
  const generated = await generateAcceptanceScripts({
    llm: opts.llm,
    requirements: opts.requirements,
    spec: opts.spec,
    testPlan: opts.testPlan,
    testCases: opts.testCases,
    designVersionSummary: opts.designVersionSummary,
    coverageBaseline: opts.coverageBaseline,
    browserObservation: opts.browserObservation,
    allowSyntaxRepair: opts.allowSyntaxRepair,
    candidateFiles: validatedFiles,
    ...previousSuiteOptions(opts, scripts),
    feedback: testFeedback,
    failedDraft: opts.failedDraft,
    staticValidationErrors: opts.staticValidationErrors,
    tracer: opts.tracer,
    signal: opts.signal,
    testSwitches: { runApiTest, runE2eTest },
    isolated: opts.isolated,
    browserCoverageEnabled: opts.browserCoverageEnabled,
    fragmentStore: opts.fragmentStore,
    resumeFragments: opts.resumeFragments,
    persistenceDir: opts.persistenceDir,
    candidateCommit: opts.candidateCommit,
    sourceHash: opts.sourceHash,
    attempt: opts.attempt,
    round,
    maxCasesPerBatch: opts.maxCasesPerBatch,
  }).catch(error => {
    allReceipts.push(...(error.receipts ?? []));
    throw error;
  });
  allReceipts.push(...generated.receipts);
  if (generated.syntaxDrafts) {
    opts.tracer?.log(nodeId, 'warn', 'scripts_syntax_pending', 'Test script syntax requires verification-stage repair.');
    return generated;
  }
  opts.tracer?.log(
    nodeId,
    'success',
    'scripts_ready',
    `测试样例已生成并通过静态安全校验（覆盖说明：${generated.coverageSummary || '未提供覆盖说明'}）。`,
  );
  return generated;
}

export function registerScript(tracer, nodeId, name, title, content) {
  tracer?.registerArtifact({ nodeId, name, title, stageId: 'export', kind: 'code', content });
}

function summarizeSuite(suite) {
  return suite.skipped ? 'skipped (not verified)' : `${suite.passed} passed / ${suite.failed} failed`;
}

export function buildSkippedReview(routing, summary) {
  return {
    complete: true,
    skipped: true,
    reviewMode: 'skipped',
    verdict: 'skipped',
    routing,
    openBlockingIssues: 0,
    blockingCodeDefects: [],
    blockingVerificationGaps: [],
    advisories: [],
    seats: [],
    metrics: null,
    summary,
  };
}

function skipIndependentReview(tracer, execution) {
  const summary = '工作流配置已禁用独立代码审查（已跳过，0 次模型调用，未验证）。';
  tracer?.finishNode('review', { status: 'skipped', summary });
  return buildSkippedReview(execution.allPassed ? 'accepted' : 'rework_code', summary);
}

export async function executeIndependentReview({
  opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round, seatsCount,
}) {
  const { attempt, candidateCommit, tracer, parallelReviewSeats } = opts;
  opts.onProgress({ phase: 'independent_review', round, allPassed: execution.allPassed });
  tracer?.startNode('review', {
    attempt,
    summary: parallelReviewSeats
      ? `第 ${attempt} 轮候选：并发启动 ${seatsCount} 席独立审查 Agent 审计提交 ${String(candidateCommit || '').slice(0, 8)} 并生成正式审查报告。`
      : `第 ${attempt} 轮候选：启动独立审查 Agent。`,
    inputContext: {
      fromNode: 'e2e_test',
      candidateCommit,
      sourceHash,
      httpSummary: summarizeSuite(execution.http),
      e2eSummary: summarizeSuite(execution.browserSuite),
      reviewMode: parallelReviewSeats ? 'multi_agent_parallel' : 'single_agent',
    },
  });

  const review = await reviewCandidateAndTests({
    llm: opts.llm,
    reviewTopics: opts.reviewTopics,
    basicAcceptance: basicAcceptance(opts.spec),
    requirements: opts.requirements,
    candidateFiles: validatedFiles,
    httpTestCode: activeScripts.httpTestCode,
    browserTestCode: activeScripts.browserTestCode,
    executionResult: execution,
    staticAudit: opts.staticAudit,
    bugTracker: opts.bugTracker,
    previousIssues: rounds.at(-1)?.review?.issues ?? [],
    parallelSeats: parallelReviewSeats,
    attempt,
    round,
    candidateCommit,
    sourceHash,
    tracer,
    signal: opts.signal,
    reviewDataDir: opts.reviewDataDir ?? canonicalRoot,
    reviewIdentity: opts.reviewIdentity ?? {
      runId: canonicalRoot,
      reviewId: `${canonicalRoot}/${candidateCommit}/${attempt}/${round}`,
    },
    reworkMs: opts.reworkMs,
    reworkEvidence: opts.reworkEvidence,
    previousCandidateFiles: opts.previousCandidateFiles,
    baseCommit: opts.baseCommit,
    bounded: opts.bounded,
    promotedCommits: opts.promotedCommits,
  });
  return review;
}

async function executeAcceptanceRound({
  opts,
  workspace,
  canonicalRoot,
  validatedFiles,
  sourceHash,
  scripts,
  testFeedback,
  rounds,
  allReceipts,
  round,
}) {
  const { attempt, candidateCommit, tracer, runApiTest, runE2eTest, runReview } = opts;
  const httpScriptName = `http-tests-r${attempt}.test.mjs`;
  const browserScriptName = `e2e-tests-r${attempt}.test.mjs`;
  if (runApiTest) {
    tracer?.startNode('api_test', {
      attempt,
      summary: `第 ${attempt} 轮候选：准备并执行独立 HTTP/SQLite 自动化接口测试。`,
      inputContext: {
        fromNode: 'coding', candidateCommit, sourceHash,
        fileList: validatedFiles.map(f => f.path),
        reusingPreviousScripts: Boolean(scripts && !testFeedback),
      },
    });
  }
  if (runE2eTest) {
    tracer?.startNode('e2e_test', {
      attempt,
      summary: `第 ${attempt} 轮候选：准备真实 Microsoft Edge 桌面与窄屏端到端集成验收。`,
      inputContext: { fromNode: runApiTest ? 'api_test' : 'coding', candidateCommit, sourceHash, scriptArtifact: browserScriptName },
    });
  }

  const activeScripts = await ensureRoundScripts({ opts, validatedFiles, scripts, testFeedback, round, allReceipts });
  if (activeScripts.httpTestCode) registerScript(tracer, 'api_test', httpScriptName, '自动化接口测试样例', activeScripts.httpTestCode);
  if (activeScripts.browserTestCode) registerScript(tracer, 'e2e_test', browserScriptName, '端到端集成测试样例', activeScripts.browserTestCode);

  opts.onProgress({ phase: 'execute_tests', round });
  const seatsCount = opts.parallelReviewSeats ? REVIEW_SEATS.length : 1;
  const execution = await runAcceptanceSuiteOnWorkspace({
    workspace,
    ...acceptanceScriptsForExecution(activeScripts),
    executable: opts.executable,
    startRuntime: opts.startRuntime,
    launchBrowser: opts.launchBrowser,
    runBrowser: runE2eTest,
    runApiTest,
    signal: opts.signal,
    onHttpComplete: httpResult => recordHttpComplete({
      tracer, attempt, round, runE2eTest, httpScriptName, browserScriptName, scripts: activeScripts, httpResult,
    }),
    onBrowserComplete: browserResult => recordBrowserComplete({
      tracer, attempt, round, candidateCommit, httpScriptName, browserScriptName, scripts: activeScripts, browserResult,
      reviewEnabled: runReview, seatsCount,
    }),
  });

  if (execution.scriptSyntaxError) {
    const summary = '独立测试脚本语法检查失败，本轮跳过审查。';
    tracer?.finishNode('review', { attempt, status: 'skipped', summary });
    return { scripts: activeScripts, execution, review: buildSkippedReview('reverify_same_candidate', summary) };
  }
  const review = runReview
    ? await executeIndependentReview({ opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round, seatsCount })
    : skipIndependentReview(tracer, execution);
  if (runReview) recordReviewComplete({ tracer, attempt, round, lastReview: review });
  allReceipts.push(...(review.receipts ?? []));
  return { scripts: activeScripts, execution, review };
}

function resolveRoundDecision({ opts, sourceHash, scripts, execution, review, rounds, allReceipts }) {
  if (execution.scriptSyntaxError) return null;
  const base = {
    candidateCommit: opts.candidateCommit,
    sourceHash,
    scripts,
    execution,
    review,
    rounds,
    receipts: allReceipts,
  };
  if (!review.complete) {
    return buildAcceptanceOutcome({
      ...base,
      status: 'failed',
      routing: 'stalled',
      stalled: true,
      extra: {
        reviewIncomplete: true,
        error: 'Independent review incomplete: retry review after fixing missing evidence; do not regenerate code or acceptance scripts.',
      },
    });
  }
  if (review.routing === 'accepted') {
    const evidenceIndex = buildEvidenceIndexMarkdown({
      requirements: opts.requirements,
      candidateCommit: opts.candidateCommit,
      sourceHash,
      httpHash: scripts.httpHash,
      browserHash: scripts.browserHash,
      executionResult: execution,
      reviewResult: review,
    });
    return buildAcceptanceOutcome({
      ...base,
      status: 'passed',
      routing: 'accepted',
      evidenceIndex,
    });
  }
  if (review.routing === 'rework_code') {
    return buildAcceptanceOutcome({
      ...base,
      status: 'failed',
      routing: 'rework_code',
    });
  }
  return null;
}

/**
 * Full independent acceptance & 3-category routing loop on a frozen candidate snapshot.
 * Explicitly separates Automated API Testing (`api_test`), End-to-End Integration (`e2e_test`),
 * and Parallel Independent Review (`review`) with per-round Markdown review reports.
 */
export async function runAgenticAcceptance(options = {}) {
  const opts = resolveAcceptanceOptions(options);
  const validatedFiles = validateWebDeliverySources(opts.candidateFiles);
  const sourceHash = computeSourceHash(validatedFiles);
  await mkdir(opts.rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(opts.rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-verify-'));
  const allReceipts = [];

  try {
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: validatedFiles });
    await verifyWebShell({ workspace });

    let scripts = opts.previousScripts;
    let testFeedback = null;
    let lastExecution = null;
    let lastReview = null;
    let previousGapKeys = null;
    let stalledSameCandidate = false;
    const rounds = [];

    for (let round = 1; round <= opts.maxTestRounds; round += 1) {
      opts.signal?.throwIfAborted();
      const roundResult = await executeAcceptanceRound({
        opts,
        workspace,
        canonicalRoot,
        validatedFiles,
        sourceHash,
        scripts,
        testFeedback,
        rounds,
        allReceipts,
        round,
      });
      scripts = roundResult.scripts;
      opts.coverageBaseline = extendCoverageBaseline(opts.coverageBaseline, scripts);
      lastExecution = roundResult.execution;
      lastReview = roundResult.review;
      rounds.push({ round, execution: lastExecution, review: lastReview });

      const terminal = resolveRoundDecision({
        opts,
        sourceHash,
        scripts,
        execution: lastExecution,
        review: lastReview,
        rounds,
        allReceipts,
      });
      if (terminal) return terminal;

      // routing === 'reverify_same_candidate' (test script defect or verification_gap)
      const gapKeys = lastExecution.scriptSyntaxError
        ? ''
        : lastReview.blockingVerificationGaps.map(i => i.key).sort().join('|');
      if (previousGapKeys && previousGapKeys === gapKeys) {
        stalledSameCandidate = true;
        break;
      }
      previousGapKeys = gapKeys;
      testFeedback = {
        issues: lastReview.blockingVerificationGaps,
        httpFailures: lastExecution.http.failures,
        browserFailures: lastExecution.browserSuite.failures,
        rejectedSyntaxDrafts: scripts.syntaxDrafts,
      };
    }

    return buildAcceptanceOutcome({
      status: 'failed',
      routing: stalledSameCandidate ? 'stalled' : 'verification_failed',
      candidateCommit: opts.candidateCommit,
      sourceHash,
      scripts,
      execution: lastExecution,
      review: lastReview,
      rounds,
      stalled: stalledSameCandidate,
      receipts: allReceipts,
    });
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}

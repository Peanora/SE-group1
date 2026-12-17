import { updateBrowserHints } from './browser-hints.mjs';
import { createHash } from 'node:crypto';
import { buildRepoMap } from './interface-index.mjs';
import { entryRouteHint, missingBrowserCalls, missingDomIdHints } from './probe-diagnostics.mjs';
import { droppedChecks, testInventory } from '../test-inventory.mjs';
import { buildRunFactLedger, queryRunFacts } from '../fact-store.mjs';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { computeSourceHash, scrubHostPaths, validateFilePathForTool } from './workspace.mjs';
import { isPathInWriteScope } from './parallel-plan.mjs';
import { runDeclarativeBrowserProbe } from './browser-probe.mjs';

function changedFile(path, content) {
  const revision = createHash('sha256').update(content).digest('hex').slice(0, 16);
  let outline;
  try { outline = buildRepoMap([{ path, content }], { maxChars: 620 }); } catch { /* A partial draft may not parse. */ }
  return { revision, outline };
}

const MAX_READ_LINES = 240;
const MAX_READ_CHARS = 14_000;

function sliceBoundedLines(lines, startLine, requestedEnd) {
  const cappedEnd = Math.min(requestedEnd, lines.length, startLine + MAX_READ_LINES - 1);
  const selected = [];
  let chars = 0;
  let endLine = startLine - 1;
  for (let i = startLine - 1; i < cappedEnd; i += 1) {
    const line = lines[i];
    if (selected.length > 0 && chars + line.length + 1 > MAX_READ_CHARS) break;
    selected.push(line);
    chars += line.length + 1;
    endLine = i + 1;
  }
  const truncated = endLine < Math.min(requestedEnd, lines.length);
  return {
    endLine,
    content: selected.join('\n'),
    truncated,
    ...(truncated ? { nextStartLine: endLine + 1, hint: 'Output capped for context budget. Pass startLine/endLine or use grep_search.' } : {}),
  };
}

async function handleReadFile(ctx, args) {
  const check = validateFilePathForTool(args.path, ctx.filePolicy);
  if (!check.ok) return { output: check, read: false };
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  const found = files.find(file => file.path === check.path);
  if (!found) return { read: false, output: { ok: false, error: `File not found: ${check.path}` } };
  const lines = found.content.split('\n');
  const { startLine = 1, endLine = lines.length } = args;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
    || startLine < 1 || startLine > lines.length || endLine < startLine) {
    return { read: false, output: { ok: false, error: 'Invalid line range.', totalLines: lines.length } };
  }
  const sliced = sliceBoundedLines(lines, startLine, endLine);
  return {
    read: true,
    output: {
      ok: true,
      path: found.path,
      totalLines: lines.length,
      startLine,
      ...sliced,
    },
  };
}

function compileSearchMatcher(pattern) {
  try {
    const regex = new RegExp(pattern, 'iu');
    return line => regex.test(line);
  } catch {
    const needle = pattern.toLowerCase();
    return line => line.toLowerCase().includes(needle);
  }
}

function collectMatchesInFile(file, isMatch, matches, maxMatches) {
  const lines = file.content.split('\n');
  for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
    if (isMatch(lines[i])) {
      matches.push({ path: file.path, line: i + 1, text: lines[i].trim().slice(0, 200) });
    }
  }
}

async function handleGrepSearch(ctx, args) {
  const pattern = String(args?.pattern ?? '').trim();
  if (!pattern) return { read: false, output: { ok: false, error: 'pattern is required.' } };
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  const pathPrefix = typeof args?.pathPrefix === 'string' ? args.pathPrefix.trim().replace(/^\/+/u, '') : '';
  const maxMatches = Math.max(1, Math.min(40, Number(args?.maxMatches) || 25));
  const isMatch = compileSearchMatcher(pattern);
  const matches = [];
  for (const file of files) {
    if (matches.length >= maxMatches) break;
    if (pathPrefix && !file.path.startsWith(pathPrefix)) continue;
    collectMatchesInFile(file, isMatch, matches, maxMatches);
  }
  return { read: true, output: { ok: true, pattern, matches, truncated: matches.length >= maxMatches } };
}

function handleQueryFacts(ctx, args) {
  const ledger = ctx.factLedger ?? buildRunFactLedger({
    requirements: ctx.requirements,
    spec: ctx.spec,
    taskPlan: ctx.taskPlan,
    testPlan: ctx.testPlan,
  });
  ctx.factLedger = ledger;
  const facts = queryRunFacts(ledger, {
    kinds: Array.isArray(args?.kinds) ? args.kinds : undefined,
    ids: Array.isArray(args?.ids) ? args.ids : undefined,
    reqIds: Array.isArray(args?.reqIds) ? args.reqIds : undefined,
    search: typeof args?.search === 'string' ? args.search : undefined,
    limit: Number(args?.limit) || 15,
  });
  return { read: true, output: { ok: true, total: facts.length, facts } };
}

export function guardReplacement(ctx, filename, text) {
  const original = ctx.verifiedTests?.get(filename);
  if (original) {
    let issue;
    try { issue = droppedChecks(testInventory(original), testInventory(text ?? '')); }
    catch { issue = 'invalid JS module'; }
    if (!text || issue) {
      throw new Error('Protect passing regression tests in ' + filename + ': ' + (issue || 'cannot delete') +
        '. Read the file and extend existing cases without removing assertions or tags.');
    }
  }
  if (/\.[cm]?js$/u.test(filename) && text && !text.trim().includes('\n') && /\\n.*\\n/u.test(text)) {
    try { testInventory(text); }
    catch {
      throw new Error('Invalid single-line JavaScript with literal backslash-n. Use actual newline characters in the decoded content. Previous file unchanged.');
    }
  }
}

function guardLargeRepair(ctx, previous, next) {
  if (!ctx.frozenRepair && !(ctx.attempt > 1)) return;
  if (!previous || previous.content.length < 4000 || next.startsWith(previous.content)) return;
  throw new Error('Preserve existing contracts during repair. Use edit_file on ' + previous.path + ' with a short exact anchor, or append only.');
}

// Show the nearest source around an anchor. Never apply a fuzzy match.
function nearestEditContext(text, target) {
  const lines = text.split('\n');
  const anchors = target.split('\n').slice(0, 50).map(s => s.trim()).filter(s => s.length > 7)
    .sort((a, b) => b.length - a.length);
  for (const anchor of anchors) {
    const index = lines.findIndex(s => s.trim() === anchor);
    if (index < 0) continue;
    const start = Math.max(0, index - 3);
    return { startLine: start + 1, content: lines.slice(start, index + 5).join('\n').slice(0, 1100) };
  }
  return { totalLines: lines.length, suggestion: 'Call read_file with startLine and endLine.' };
}

async function handleWriteFile(ctx, args) {
  const { workspace, filePolicy } = ctx;
  const check = validateFilePathForTool(args.path, filePolicy);
  if (!check.ok) return { output: check, mutated: false };
  if (typeof args.content !== 'string') {
    return { output: { ok: false, error: 'content must be a UTF-8 string.' }, mutated: false };
  }
  try {
    const existing = await readProjectFiles(workspace, filePolicy);
    if (existing.some(file => file.path === check.path && file.content === args.content)) {
      return { output: { ok: true, path: check.path, unchanged: true }, mutated: false };
    }
    guardReplacement(ctx, check.path, args.content);
    guardLargeRepair(ctx, existing.find(file => file.path === check.path), args.content);
    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: args.content }];
    validateProjectFiles(merged, filePolicy);
    if (!filePolicy) {
      if (merged.some(file => file.path === 'src/app.mjs')) {
        validateWebDeliverySources(merged);
      } else {
        validateWebDeliverySources([...merged, { path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
      }
    }
    await applyProjectFiles({ workspace, files: [{ path: check.path, content: args.content }], policy: filePolicy });
    return { output: { ok: true, path: check.path, ...changedFile(check.path, args.content), bytes: Buffer.byteLength(args.content, 'utf8') }, mutated: true };
  } catch (cause) {
    return { output: { ok: false, path: check.path, error: scrubHostPaths(cause?.message ?? 'write_file failed', workspace) }, mutated: false };
  }
}

function hasValidEditArguments({ target, replacement }) {
  return typeof target === 'string' && target.length > 0 && typeof replacement === 'string';
}

async function handleEditFile(ctx, args) {
  const { workspace, filePolicy } = ctx;
  const check = validateFilePathForTool(args.path, filePolicy);
  if (!check.ok) return { output: check, mutated: false };
  if (!hasValidEditArguments(args)) {
    return { output: { ok: false, error: 'target (non-empty string) and replacement (string) are required.' }, mutated: false };
  }
  const existing = await readProjectFiles(workspace, filePolicy);
  const current = existing.find(file => file.path === check.path);
  if (!current) return { output: { ok: false, error: `File not found: ${check.path}` }, mutated: false };
  const parts = current.content.split(args.target);
  if (parts.length === 1) {
    return {
      output: { ok: false, error: 'Target string not found. Use a short, exact unique anchor from the current file.',
        context: nearestEditContext(current.content, args.target) },
      mutated: false,
    };
  }
  if (parts.length > 2 && args.replace_all !== true) {
    return {
      output: { ok: false, error: `Target matched ${parts.length - 1} occurrences in ${check.path}. Provide more surrounding context or set replace_all: true.` },
      mutated: false,
    };
  }
  const updated = args.replace_all === true
    ? parts.join(args.replacement)
    : current.content.replace(args.target, () => args.replacement);
  if (updated === current.content) return { output: { ok: true, path: check.path, unchanged: true }, mutated: false };
  try {
    guardReplacement(ctx, check.path, updated);
    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: updated }];
    validateProjectFiles(merged, filePolicy);
    if (!filePolicy && merged.some(file => file.path === 'src/app.mjs')) validateWebDeliverySources(merged);
    await applyProjectFiles({ workspace, files: [{ path: check.path, content: updated }], policy: filePolicy });
    return { output: { ok: true, path: check.path, ...changedFile(check.path, updated), replacements: args.replace_all ? parts.length - 1 : 1 }, mutated: true };
  } catch (cause) {
    return { output: { ok: false, path: check.path, error: scrubHostPaths(cause?.message ?? 'edit_file failed', workspace) }, mutated: false };
  }
}

async function handleDeleteFile(ctx, args) {
  const { workspace, filePolicy } = ctx;
  const check = validateFilePathForTool(args.path, filePolicy);
  if (!check.ok) return { output: check, mutated: false };
  if (ctx.verifiedTests?.has(check.path)) {
    return { output: { ok: false, error: 'Cannot delete previously passed regression tests.' }, mutated: false };
  }
  if (!filePolicy && check.path === 'src/app.mjs') {
    return { output: { ok: false, error: 'Cannot delete required entry file src/app.mjs.' }, mutated: false };
  }
  const existing = await readProjectFiles(workspace, filePolicy);
  if (!existing.some(file => file.path === check.path)) {
    return { output: { ok: false, error: `File not found: ${check.path}` }, mutated: false };
  }
  await unlink(path.join(workspace, ...check.path.split('/')));
  return { output: { ok: true, deleted: check.path }, mutated: true };
}

function buildSelfCheckErrorKey(output, pendingProbeError) {
  return JSON.stringify({
    probe: pendingProbeError ?? null,
    e: output.error ?? null,
    s: (output.syntax?.errors ?? []).map(x => `${x.file}:${x.error?.slice(0, 80)}`),
    t: (output.tests?.failures ?? []).map(x => `${x.name}:${x.message?.slice(0, 100)}`),
    m: output.smoke?.error?.slice(0, 100) ?? null,
  });
}

function buildSelfCheckFailSignature(output, pendingProbeError) {
  return JSON.stringify({
    revision: output.sourceHash ?? null,
    errorKey: buildSelfCheckErrorKey(output, pendingProbeError),
  });
}

async function finishIncrementalLayer(ctx, args, stageState, files) {
  const cached = stageState.preflight;
  const same = cached?.ok && cached.sourceHash && cached.sourceHash === computeSourceHash(files, ctx.filePolicy);
  const layerCheck = same ? cached : await ctx.executeIncrementalLayerCheck(stageState);
  stageState.preflight = null;
  if (layerCheck.ok) {
    stageState.finished = true;
    stageState.finishSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
    return { output: { ok: true, accepted: true, layerCheck }, ranCheck: true };
  }
  if (!stageState.strictWriteScope) stageState.allowPriorEdits = true;
  return {
    output: {
      ok: false,
      accepted: false,
      error: 'Cannot finish layer while syntax or regression check fails. Fix the reported issues and try again.',
      layerCheck,
    },
    ranCheck: true,
  };
}

async function finishFullSelfCheck(ctx, args, stageState, currentHash) {
  if (ctx.pendingProbeError) {
    return { output: { ok: false, accepted: false, error: 'Fix and rerun probe_browser before finish: ' + ctx.pendingProbeError } };
  }
  let checkResult = null;
  let ranCheck = false;
  if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== currentHash) {
    ranCheck = true;
    checkResult = await ctx.executeSelfCheck(stageState);
  }
  if (ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === computeSourceHash(await readProjectFiles(ctx.workspace, ctx.filePolicy), ctx.filePolicy)) {
    stageState.finished = true;
    stageState.finishSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
    return { output: { ok: true, accepted: true, ...(checkResult ? { selfCheck: checkResult } : {}) }, ranCheck };
  }
  return {
    output: {
      ok: false,
      accepted: false,
      error: 'Cannot finish while run_self_check fails. Fix the reported issues and try again.',
      selfCheck: checkResult,
    },
    ranCheck,
  };
}

async function handleFinishTool(ctx, args, stageState) {
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  if (stageState.before) {
    stageState.writtenFiles = files.filter(f => stageState.before.get(f.path) !== f.content).map(f => f.path);
    if (!stageState.writtenFiles.length) {
      return { output: { ok: false, error: 'No file content changed for the current task. Check the previous tool results and implement this task.' } };
    }
  }
  if (!stageState.requireFullSelfCheck) return finishIncrementalLayer(ctx, args, stageState, files);
  return finishFullSelfCheck(ctx, args, stageState, files.length ? computeSourceHash(files, ctx.filePolicy) : null);
}

async function handleListFilesTool(ctx) {
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  return {
    output: { ok: true, files: files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.content, 'utf8') })) },
    read: true,
  };
}

function clearStaleStepProbeError(ctx, output) {
  if (!ctx.pendingProbeError || ctx.pendingProbeHasRuntimeError) return;
  if (ctx.pendingProbeHash && output.sourceHash && output.sourceHash !== ctx.pendingProbeHash) {
    ctx.pendingProbeError = null;
    ctx.pendingProbeHash = null;
  }
}

async function handleRunSelfCheckTool(ctx, stageState) {
  const output = stageState.requireFullSelfCheck
    ? await ctx.executeSelfCheck(stageState)
    : await ctx.executeIncrementalLayerCheck(stageState);
  stageState.preflight = !stageState.requireFullSelfCheck && output.ok ? output : null;
  if (!output.ok) {
    if (!stageState.strictWriteScope) stageState.allowPriorEdits = true;
    const sig = buildSelfCheckFailSignature(output, ctx.pendingProbeError);
    const errorKey = buildSelfCheckErrorKey(output, ctx.pendingProbeError);
    if (sig === stageState.lastFailSig) {
      stageState.repeatedFailCount += 1;
      stageState.sameSourceFailCount = (stageState.sameSourceFailCount ?? 0) + 1;
    } else {
      stageState.lastFailSig = sig;
      stageState.repeatedFailCount = 1;
      stageState.sameSourceFailCount = 1;
    }
    if (errorKey === stageState.lastErrorKey) {
      stageState.ineffectiveEditCount = (stageState.ineffectiveEditCount ?? 0) + 1;
    } else {
      stageState.lastErrorKey = errorKey;
      stageState.ineffectiveEditCount = 1;
    }
  } else {
    clearStaleStepProbeError(ctx, output);
    stageState.lastFailSig = null;
    stageState.repeatedFailCount = 0;
    stageState.sameSourceFailCount = 0;
    stageState.lastErrorKey = null;
    stageState.ineffectiveEditCount = 0;
    stageState.diagnosedKey = null;
  }
  return { output, ranCheck: true };
}

function hasRuntimeProbeFailure(output) {
  return Boolean(output.pageErrors?.length || output.consoleErrors?.length || output.failedRequests?.length || output.overflow);
}

function probeCauseFingerprint(output) {
  const alerts = Array.isArray(output.alerts) ? output.alerts.slice(0, 2).join('|') : '';
  const responses = Array.isArray(output.responses) ? output.responses.slice(-4).join(',') : '';
  const pageErr = Array.isArray(output.pageErrors) ? String(output.pageErrors[0] || '').slice(0, 80) : '';
  return `${alerts}::${responses}::${pageErr}`;
}

function buildProbeStepSignature(output) {
  const failedStep = Array.isArray(output.steps) ? output.steps.find(s => s?.ok === false) : null;
  return failedStep
    ? `${failedStep.action}:${failedStep.target || ''}:${String(failedStep.error || '').slice(0, 120)}`
    : String(output.error || '').slice(0, 160);
}

function shouldIncrementSameProbeStep(stageState, stepSig, causeSig, sourceHash) {
  if (!stepSig || stepSig !== stageState.lastProbeStepSig) return false;
  const sourceChanged = Boolean(sourceHash && stageState.lastProbeSourceHash && sourceHash !== stageState.lastProbeSourceHash);
  return !(sourceChanged && causeSig !== stageState.lastProbeCauseSig);
}

export function updateProbeFailureCounters(stageState, output, sourceHash = null) {
  if (!stageState) return;
  stageState.probeFailCount = (stageState.probeFailCount ?? 0) + 1;
  const stepSig = buildProbeStepSignature(output);
  const causeSig = probeCauseFingerprint(output);
  stageState.sameProbeStepCount = shouldIncrementSameProbeStep(stageState, stepSig, causeSig, sourceHash)
    ? (stageState.sameProbeStepCount ?? 0) + 1
    : 1;
  stageState.lastProbeStepSig = stepSig;
  stageState.lastProbeCauseSig = causeSig;
  stageState.lastProbeSourceHash = sourceHash;
  const step = String(output.error || '').match(/Step #\d+ \([^)]+\)/u)?.[0];
  if (stageState.probeFailCount >= 2 && step) {
    output.error = `${output.error} | Repeated probe failure at ${step}: verify both your rendered DOM text/selectors and frontend JS event wiring; if API responses already succeeded, simplify the probe to inspect the actual rendered markup instead of repeating the same failing waitFor.`;
  }
}

function recordProbeOutcome(ctx, files, output, stageState) {
  if (output.ok) {
    ctx.pendingProbeError = null;
    ctx.pendingProbeHash = null;
    ctx.pendingProbeHasRuntimeError = false;
    if (stageState) {
      stageState.probeFailCount = 0;
      stageState.lastProbeStepSig = null;
      stageState.lastProbeCauseSig = null;
      stageState.lastProbeSourceHash = null;
      stageState.sameProbeStepCount = 0;
    }
    return;
  }
  const sourceHash = computeSourceHash(files);
  updateProbeFailureCounters(stageState, output, sourceHash);
  ctx.pendingProbeError = String(output.error || 'browser probe failed').slice(0, 800);
  ctx.pendingProbeHash = sourceHash;
  ctx.pendingProbeHasRuntimeError = hasRuntimeProbeFailure(output);
}

async function handleProbeBrowserTool(ctx, args, stageState) {
  if (!ctx.browserSmoke) {
    return { output: { ok: true, skipped: true, reason: 'Headless browser probing is disabled in this environment.' }, ranCheck: true };
  }
  const files = await readProjectFiles(ctx.workspace);
  if (!files.some(f => f.path === 'src/app.mjs')) {
    return { output: { ok: false, error: 'Missing required entry file src/app.mjs.' }, ranCheck: true };
  }
  const output = await runDeclarativeBrowserProbe({
    workspace: ctx.workspace,
    executable: ctx.executable,
    startRuntime: ctx.startRuntime,
    viewport: args.viewport,
    initialPath: args.path,
    steps: args.steps,
    signal: ctx.combinedSignal,
  });
  if (output.invalidArguments) return { output, ranCheck: false };
  if (!output.ok) await annotateFailedProbe(ctx, files, args, output);
  if (ctx.adaptive) ctx.browserMemory = updateBrowserHints(ctx.browserMemory, files, args, output);
  recordProbeOutcome(ctx, files, output, stageState);
  return { output, ranCheck: true };
}

async function annotateFailedProbe(ctx, files, args, output) {
  const hints = await missingBrowserCalls(files).catch(() => []);
  const domHints = missingDomIdHints(files);
  const last = ctx.selfCheckHistory?.at(-1);
  if ((!args.path || args.path === '/') && last?.sourceHash === computeSourceHash(files)) {
    const hint = entryRouteHint(files, last.smoke?.browserSmoke);
    if (hint) output.error = hint + ' ' + output.error;
  }
  if (domHints.length) output.error = 'Check unmatched getElementById targets (' + domHints.join('; ') + '). ' + output.error;
  if (hints.length) output.error = 'Check potentially undefined functions (' + hints.join(', ') + '). ' + output.error;
}

function buildInvalidArgsResult(call, response, flags) {
  const truncationHint = response.finishReason === 'length'
    ? ' Your response hit the max output token limit and truncated the JSON arguments. Write only 1–2 files per turn (or use targeted edit_file) so tool arguments complete cleanly.'
    : '';
  return { output: { ok: false, error: `Invalid JSON arguments: ${call.parseError || 'expected object'}.${truncationHint}` }, ...flags };
}

const TOOL_DISPATCH = {
  list_files: ctx => handleListFilesTool(ctx),
  read_file: (ctx, args) => handleReadFile(ctx, args),
  grep_search: (ctx, args) => handleGrepSearch(ctx, args),
  query_facts: (ctx, args) => handleQueryFacts(ctx, args),
  write_file: handleWriteFile,
  edit_file: handleEditFile,
  delete_file: handleDeleteFile,
  run_self_check: (ctx, _args, stageState) => handleRunSelfCheckTool(ctx, stageState),
  probe_browser: (ctx, args, stageState) => handleProbeBrowserTool(ctx, args, stageState),
  finish: (ctx, args, stageState) => handleFinishTool(ctx, args, stageState),
};

export function checkWriteScope(call, stageState, filePolicy = null) {
  if (!stageState.writePaths?.length || !['write_file', 'edit_file', 'delete_file'].includes(call.name)) return null;
  const target = validateFilePathForTool(call.arguments.path, filePolicy);
  if (!target.ok) return target;
  if (stageState.strictWriteScope) {
    if (isPathInWriteScope(target.path, stageState.writePaths)) return null;
    return {
      ok: false,
      error: 'Parallel worker strict write scope: this task may ONLY modify: ' + stageState.writePaths.join(', '),
    };
  }
  if (stageState.writePaths.includes(target.path)) return null;
  if (stageState.allowPriorEdits && call.name !== 'delete_file' && stageState.before?.has(target.path)) return null;
  return { ok: false, error: 'This task may only change: ' + stageState.writePaths.join(', ') };
}

/**
 * Execute a single tool call from the coding agent and return flags for loop stall detection.
 * @param {Object} ctx
 * @param {Object} call
 * @param {Object} response
 * @param {Object} stageState
 */
export async function dispatchCoderToolCall(ctx, call, response, stageState) {
  const flags = { mutated: false, ranCheck: false, read: false };
  if (call.parseError || !call.arguments || typeof call.arguments !== 'object') {
    return buildInvalidArgsResult(call, response, flags);
  }
  const handler = Object.hasOwn(TOOL_DISPATCH, call.name) ? TOOL_DISPATCH[call.name] : null;
  if (!handler) {
    return { output: { ok: false, error: `Unknown tool: ${call.name}` }, ...flags };
  }
  const scopeError = checkWriteScope(call, stageState, ctx.filePolicy);
  if (scopeError) {
    stageState.outOfScopeAttempts = (stageState.outOfScopeAttempts ?? 0) + 1;
    return { ...flags, output: scopeError };
  }
  const res = await handler(ctx, call.arguments, stageState);
  if (res.mutated) {
    stageState.preflight = null;
    stageState.outOfScopeAttempts = 0;
  }
  if (canSubmit(call, response, res, stageState, ctx)) {
    const finish = await handleFinishTool(ctx, { summary: 'Checked and submitted' }, stageState);
    return { ...flags, ...finish, ranCheck: true };
  }
  return { ...flags, ...res };
}

function canSubmit(call, response, res, stage, ctx) {
  if (call.arguments.submit !== true || response.toolCalls?.at(-1) !== call || stage.batchFailed) return false;
  if (!res.output?.ok || res.output.skipped || ctx.pendingProbeError) return false;
  if (call.name === 'run_self_check') return !stage.requireFullSelfCheck;
  return call.name === 'probe_browser' && stage.requireFullSelfCheck && ctx.lastSelfCheckPassed &&
    call.arguments.steps?.length > 0 && !res.output.invalidArguments;
}

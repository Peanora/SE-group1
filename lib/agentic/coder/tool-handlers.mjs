import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { resolveProjectProfile } from '../../runtime/project-profile.mjs';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { computeSourceHash, scrubHostPaths, validateFilePathForTool, validateWorkspaceDirForTool } from './workspace.mjs';
import { runDeclarativeBrowserProbe } from './browser-probe.mjs';
import { validateCodingChecklist } from '../review/self-check.mjs';
import { verifyIssueEvidence } from '../review/evidence.mjs';
import { normalizeWritePath, normalizeWriteScope } from './write-scope.mjs';
import { isActiveWritePath, issueSourceRefs, resolveChecklistSourceRefs, sourceRefOutput } from './source-refs.mjs';
import { isTaskTestFile, ownedTaskFiles } from './task-ledger.mjs';

function sliceLineRange(content, startLine, endLine) {
  const lines = content.split(/\r?\n/u);
  const totalLines = lines.length;
  if (startLine === undefined && endLine === undefined) {
    return { ok: true, totalLines, content };
  }
  const start = startLine === undefined ? 1 : Number(startLine);
  const end = endLine === undefined ? totalLines : Number(endLine);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    return { ok: false, error: 'startLine and endLine must be positive integers with startLine <= endLine.' };
  }
  const clampedEnd = Math.min(totalLines, end);
  if (start > totalLines) {
    return { ok: false, error: `startLine (${start}) exceeds file line count (${totalLines}).` };
  }
  const sliced = lines.slice(start - 1, clampedEnd).join('\n');
  return { ok: true, startLine: start, endLine: clampedEnd, totalLines, content: sliced };
}

async function handleReadFile(ctx, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, read: false };
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const found = files.find(file => file.path === check.path);
  if (!found) {
    return { read: false, output: { ok: false, error: `File not found: ${check.path}` } };
  }
  const range = sliceLineRange(found.content, args.startLine, args.endLine);
  if (!range.ok) return { read: false, output: range };
  return {
    read: true,
    output: { ok: true, path: found.path, ...sourceRefOutput(issueSourceRefs(ctx, found, range.startLine, range.endLine)), ...range },
  };
}

function compileSearchMatcher(rawPattern) {
  try {
    const regex = new RegExp(rawPattern, 'u');
    return line => regex.test(line);
  } catch {
    return line => line.includes(rawPattern);
  }
}

async function handleGrepSearch(ctx, args) {
  const rawPattern = String(args.pattern ?? '').trim();
  if (!rawPattern) return { output: { ok: false, error: 'pattern must be a non-empty string.' }, read: false };
  const dirCheck = validateWorkspaceDirForTool(args.dir);
  if (!dirCheck.ok) return { output: dirCheck, read: false };
  const cap = Math.max(1, Math.min(100, Number(args.maxMatches) || 40));
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const prefix = dirCheck.dir ? `${dirCheck.dir}/` : '';
  const matchLine = compileSearchMatcher(rawPattern);
  const matches = [];
  for (const file of files) {
    if (prefix && !file.path.startsWith(prefix) && file.path !== dirCheck.dir) continue;
    const lines = file.content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      if (matchLine(lines[i])) {
        matches.push({ path: file.path, line: i + 1, text: lines[i].slice(0, 240) });
        if (matches.length >= cap) {
          return { read: true, output: { ok: true, pattern: rawPattern, matches, truncated: true } };
        }
      }
    }
  }
  return { read: true, output: { ok: true, pattern: rawPattern, matches, truncated: false } };
}

async function handleWriteFile(ctx, args) {
  const { workspace, projectProfile } = ctx;
  const profile = resolveProjectProfile(projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (typeof args.content !== 'string') {
    return { output: { ok: false, error: 'content must be a UTF-8 string.' }, mutated: false };
  }
  try {
    const existing = await readProjectFiles(workspace, { profile });
    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: args.content }];
    validateProjectFiles(merged, { profile });
    if (merged.some(file => file.path === entryFile)) {
      validateWebDeliverySources(merged, { profile });
    } else {
      validateWebDeliverySources([...merged, { path: entryFile, content: 'export async function createApp() {}' }], { profile });
    }
    await applyProjectFiles({ workspace, files: [{ path: check.path, content: args.content }], profile });
    return { output: { ok: true, path: check.path, bytes: Buffer.byteLength(args.content, 'utf8'),
      ...sourceRefOutput(issueSourceRefs(ctx, { path: check.path, content: args.content })) }, mutated: true };
  } catch (cause) {
    return { output: { ok: false, error: scrubHostPaths(cause?.message ?? 'write_file failed', workspace) }, mutated: false };
  }
}

function applyEditReplacement(current, args, checkPath) {
  const parts = current.content.split(args.target);
  if (parts.length === 1) {
    return {
      ok: false,
      error: `Target string not found in ${checkPath}. Call read_file to inspect exact contents, or use write_file to replace the whole file cleanly.`,
    };
  }
  if (parts.length > 2 && args.replace_all !== true) {
    return {
      ok: false,
      error: `Target matched ${parts.length - 1} occurrences in ${checkPath}. Provide more surrounding context or set replace_all: true.`,
    };
  }
  const updated = args.replace_all === true
    ? parts.join(args.replacement)
    : current.content.replace(args.target, () => args.replacement);
  return { ok: true, updated, replacements: args.replace_all ? parts.length - 1 : 1 };
}

async function handleEditFile(ctx, args) {
  const { workspace, projectProfile } = ctx;
  const profile = resolveProjectProfile(projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (typeof args.target !== 'string' || !args.target || typeof args.replacement !== 'string') {
    return { output: { ok: false, error: 'target (non-empty string) and replacement (string) are required.' }, mutated: false };
  }
  const existing = await readProjectFiles(workspace, { profile });
  const current = existing.find(file => file.path === check.path);
  if (!current) return { output: { ok: false, error: `File not found: ${check.path}` }, mutated: false };
  const applied = applyEditReplacement(current, args, check.path);
  if (!applied.ok) return { output: applied, mutated: false };
  if (applied.updated === current.content) {
    return {
      output: { ok: false, error: `Replacement makes no changes to ${check.path}. Provide a replacement that changes the file.` },
      mutated: false,
    };
  }
  try {
    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: applied.updated }];
    if (merged.some(file => file.path === entryFile)) validateWebDeliverySources(merged, { profile });
    await applyProjectFiles({ workspace, files: [{ path: check.path, content: applied.updated }], profile });
    return { output: { ok: true, path: check.path, replacements: applied.replacements,
      ...sourceRefOutput(issueSourceRefs(ctx, { path: check.path, content: applied.updated })) }, mutated: true };
  } catch (cause) {
    return { output: { ok: false, error: scrubHostPaths(cause?.message ?? 'edit_file failed', workspace) }, mutated: false };
  }
}

async function handleDeleteFile(ctx, args) {
  const { workspace, projectProfile } = ctx;
  const profile = resolveProjectProfile(projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (check.path === entryFile) {
    return { output: { ok: false, error: `Cannot delete required entry file ${entryFile}.` }, mutated: false };
  }
  const existing = await readProjectFiles(workspace, { profile });
  if (!existing.some(file => file.path === check.path)) {
    return { output: { ok: false, error: `File not found: ${check.path}` }, mutated: false };
  }
  await unlink(path.join(workspace, ...check.path.split('/')));
  return { output: { ok: true, deleted: check.path }, mutated: true };
}

function buildSelfCheckFailSignature(output) {
  return JSON.stringify({
    e: output.error ?? null,
    s: (output.syntax?.errors ?? []).map(x => `${x.file}:${x.error?.slice(0, 80)}`),
    t: (output.tests?.failures ?? []).map(x => `${x.name}:${x.message?.slice(0, 100)}`),
    m: output.smoke?.error?.slice(0, 100) ?? null,
  });
}

function verifyFinishChecklist(ctx, args, files) {
  const sourceHash = files.length ? computeSourceHash(files, { profile: ctx.projectProfile }) : null;
  const { payload, error, hint } = resolveChecklistSourceRefs(ctx, args.checklistSelfCheck, files);
  const checklist = error ?? validateCodingChecklist(payload, ctx.checklistKnowledge, files);
  const taskSuffix = ctx.subWorkflow && ctx.taskPlan?.tasks?.length === 1
    ? `-${encodeURIComponent(ctx.taskPlan.tasks[0].id)}`
    : '';
  ctx.tracer?.registerArtifact({
    nodeId: 'coding',
    name: `coding-checklist-r${ctx.attempt}${ctx.recoveryIndex ? '-recovery-' + ctx.recoveryIndex : ''}${taskSuffix}-t${ctx.turns}.json`,
    kind: 'json',
    title: '编码提交前逐项自查',
    content: { ...checklist, sourceHash },
  });
  return { checklist, sourceHash, sourceRefHint: hint };
}

async function finishIncrementalLayer(ctx, args, stageState, checklist) {
  const layerCheck = await ctx.executeIncrementalLayerCheck();
  if (layerCheck.ok && ctx.activeSlice?.requireBrowserProbe && ctx.activeSlice.browserProbe?.sourceHash !== layerCheck.sourceHash) {
    return { output: { ok: false, accepted: false, error: 'Run a passing probe_browser flow on this UI slice before finish.' }, ranCheck: true };
  }
  if (layerCheck.ok) {
    stageState.finished = true;
    stageState.finishSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
    return { output: { ok: true, accepted: true, layerCheck, checklist }, ranCheck: true };
  }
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

async function finishFullSelfCheck(ctx, args, stageState, currentHash, checklist) {
  let checkResult = null;
  let ranCheck = false;
  if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== currentHash) {
    ranCheck = true;
    checkResult = await ctx.executeSelfCheck();
  }
  if (ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === computeSourceHash(await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile }), { profile: ctx.projectProfile })) {
    stageState.finished = true;
    stageState.finishSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
    return { output: { ok: true, accepted: true, checklist, ...(checkResult ? { selfCheck: checkResult } : {}) }, ranCheck };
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

function buildIncompleteChecklistHint(raw, knowledge) {
  const expectedIds = (knowledge?.items ?? []).map(item => item.id);
  const providedIds = (Array.isArray(raw?.checks) ? raw.checks : []).map(item => item?.id).filter(Boolean);
  const missing = expectedIds.filter(id => !providedIds.includes(id));
  const versionMsg = `Expected checklistVersion=${knowledge?.version} (got ${raw?.checklistVersion}).`;
  const missingMsg = missing.length ? ` Missing item IDs: ${missing.join(', ')}.` : '';
  return `${versionMsg}${missingMsg} Include every item ID once with status "pass" or "na" and a non-empty note.`;
}

function findMatchingQuoteStart(lines, quote) {
  const firstLine = typeof quote === 'string'
    ? quote.replace(/\r\n/gu, '\n').split('\n').map(line => line.trim()).find(Boolean)
    : '';
  if (!firstLine || firstLine.length < 6) return null;
  const idx = lines.findIndex(line => line.trim() === firstLine || line.includes(firstLine));
  return idx >= 0 ? idx + 1 : null;
}

function buildSingleEvidenceHint(id, ev, files, reason = 'quote_mismatch') {
  const target = files.find(f => f.path === ev?.path);
  if (!target) {
    return `Item ${id} (${reason}): evidence.path "${ev?.path ?? ''}" not found. Existing files: ${files.map(f => f.path).join(', ')}.`;
  }
  const lines = target.content.replace(/\r\n/gu, '\n').split('\n');
  const matchedStart = findMatchingQuoteStart(lines, ev?.quote);
  const start = Math.min(lines.length, matchedStart ?? Math.max(1, Number(ev?.startLine) || 1));
  const lo = Math.max(1, start - 2);
  const hi = Math.min(lines.length, start + 2);
  const snippet = lines.slice(lo - 1, hi).map((text, idx) => `${lo + idx}: ${text}`).join('\n');
  const exactLine = lines[start - 1]?.trim() ? start : (lines.findIndex(line => line.trim()) + 1 || 1);
  const example = JSON.stringify({ path: target.path, startLine: exactLine, endLine: exactLine, quote: lines[exactLine - 1] ?? '' });
  return `Item ${id} (${reason}) in ${target.path} (lines ${lo}..${hi}):\n${snippet}\nExact single-line evidence example: ${example}`;
}

function buildAllEvidenceHints(raw, files, knowledge) {
  const checks = Array.isArray(raw?.checks) ? raw.checks : [];
  const hints = [];
  for (const item of knowledge?.items ?? []) {
    const entry = checks.find(c => c?.id === item.id);
    if (!entry || !['pass', 'na'].includes(entry.status) || typeof entry.note !== 'string' || !entry.note.trim()) {
      hints.push(`Item ${item.id}: must have status "pass" or "na" and a non-empty note.`);
    } else if (entry.status === 'pass') {
      const verified = verifyIssueEvidence(entry.evidence, files);
      if (verified.status !== 'verified') hints.push(buildSingleEvidenceHint(item.id, entry.evidence, files, verified.reason));
    }
  }
  return hints.length
    ? `Fix ALL checklist issues below in one finish call (prefer single-line exact verbatim quotes with startLine === endLine):\n${hints.join('\n\n')}`
    : 'Ensure every checklist item has valid status, non-empty note, and verbatim source evidence.';
}

function buildChecklistDiagnostic(raw, checklist, files, knowledge) {
  if (checklist.reason === 'incomplete_checklist') {
    return buildIncompleteChecklistHint(raw, knowledge);
  }
  if (checklist.reason === 'all_not_applicable') {
    return 'At least one checklist item must have status "pass" with verified source evidence.';
  }
  return buildAllEvidenceHints(raw, files, knowledge);
}

function findUncoveredLayerTasks(layerTasks, files, checklist) {
  if (!Array.isArray(layerTasks) || !layerTasks.length) return [];
  const checklistPaths = new Set(
    (checklist?.checks ?? []).filter(item => item.status === 'pass').map(item => item.evidence?.path).filter(Boolean),
  );
  const uncovered = [];
  for (const task of layerTasks) {
    if (!task?.acceptance?.length) continue;
    const owned = ownedTaskFiles(task, files).filter(file => Boolean(file.content.toString().trim()));
    if (!owned.length || owned.some(file => isTaskTestFile(file.path))) continue;
    if (!owned.some(file => checklistPaths.has(file.path))) {
      uncovered.push({ taskId: task.id, files: owned.map(file => file.path) });
    }
  }
  return uncovered;
}

async function handleFinishTool(ctx, args, stageState) {
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const { checklist, sourceHash, sourceRefHint } = verifyFinishChecklist(ctx, args, files);
  if (!checklist.ok) {
    stageState.lastFinishChecklistFailed = true;
    const detail = checklist.id ? `${checklist.reason}:${checklist.id}` : checklist.reason;
    return {
      output: {
        ok: false,
        accepted: false,
        error: `Cannot submit: incomplete or unverified coding checklist (${detail}).`,
        hint: sourceRefHint
          ? 'Replace the rejected reference with evidence: { sourceRef: freshSourceRef.sourceRef } (omit startLine/endLine/quote when using sourceRef).'
          : buildChecklistDiagnostic(args.checklistSelfCheck, checklist, files, ctx.checklistKnowledge),
        ...(sourceRefHint ? { freshSourceRef: sourceRefHint } : {}),
        checklist,
      },
      ranCheck: true,
    };
  }
  const uncovered = findUncoveredLayerTasks(stageState.layerTasks, files, checklist);
  if (uncovered.length) {
    stageState.lastFinishChecklistFailed = true;
    const details = uncovered.map(item => `${item.taskId} (${item.files.join(', ')})`).join('; ');
    return {
      output: {
        ok: false,
        accepted: false,
        error: `Cannot submit: coding checklist must cite verbatim pass evidence inside each active task's owned files (${details}).`,
        hint: `Update checklistSelfCheck so at least one "pass" item cites exact verbatim lines from each listed task's owned file(s): ${details}.`,
        uncoveredTasks: uncovered,
        checklist,
      },
      ranCheck: true,
    };
  }
  stageState.lastFinishChecklistFailed = false;
  ctx.codingChecklists?.push({ turn: ctx.turns, sourceHash, checklist });
  if (ctx.activeSlice || !stageState.requireFullSelfCheck) {
    return finishIncrementalLayer(ctx, args, stageState, checklist);
  }
  return finishFullSelfCheck(ctx, args, stageState, sourceHash, checklist);
}

async function handleListFilesTool(ctx) {
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  return {
    output: { ok: true, files: files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.content, 'utf8') })) },
    read: true,
  };
}

async function handleRunSelfCheckTool(ctx, stageState) {
  const output = !stageState.requireFullSelfCheck
    ? await ctx.executeIncrementalLayerCheck()
    : await ctx.executeSelfCheck();
  if (!output.ok) {
    const sig = buildSelfCheckFailSignature(output);
    if (sig === stageState.lastFailSig) stageState.repeatedFailCount += 1;
    else { stageState.lastFailSig = sig; stageState.repeatedFailCount = 1; }
  } else {
    stageState.lastFailSig = null;
    stageState.repeatedFailCount = 0;
  }
  return { output, ranCheck: true };
}

function recordProbeStates(ctx, sourceHash, output) {
  const { viewport, steps } = output;
  if (ctx.activeSlice) ctx.activeSlice.browserProbe = { ok: true, sourceHash, viewport, steps: steps.length };
  const states = steps.filter(s => s.visibleTestIds?.length)
    .map(s => ({ action: s.action, controls: s.visibleTestIds.slice(0, 24) }));
  ctx.probeStates = [...(ctx.probeStates ?? []), { sourceHash, viewport, states: states.slice(-5) }].slice(-3);
}

async function handleProbeBrowserTool(ctx, args) {
  if (!ctx.browserSmoke) {
    return { output: { ok: true, skipped: true, reason: 'Headless browser probing is disabled in this environment.' }, ranCheck: true };
  }
  const profile = resolveProjectProfile(ctx.projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const files = await readProjectFiles(ctx.workspace, { profile });
  if (!files.some(f => f.path === entryFile)) {
    return { output: { ok: false, error: `Missing required entry file ${entryFile}.` }, ranCheck: true };
  }
  const sourceHash = computeSourceHash(files, { profile });
  const output = await runDeclarativeBrowserProbe({
    workspace: ctx.workspace,
    executable: ctx.executable,
    startRuntime: ctx.startRuntime,
    viewport: args.viewport,
    initialPath: args.path,
    steps: args.steps,
    signal: ctx.combinedSignal,
  });
  if (output.ok && !output.skipped
    && sourceHash === computeSourceHash(await readProjectFiles(ctx.workspace, { profile }), { profile })) {
    recordProbeStates(ctx, sourceHash, output);
  }
  return { output, ranCheck: true };
}

function buildInvalidArgsResult(call, response, flags) {
  const truncationHint = response.finishReason === 'length'
    ? ' Your response hit the max output token limit and truncated the JSON arguments. Write only 1–2 files per turn (or use targeted edit_file) so tool arguments complete cleanly.'
    : '';
  return { output: { ok: false, error: `Invalid JSON arguments: ${call.parseError || 'expected object'}.${truncationHint}` }, ...flags };
}

const TOOL_DISPATCH = {
  list_files: ctx => handleListFilesTool(ctx),
  grep_search: (ctx, args) => handleGrepSearch(ctx, args),
  read_file: (ctx, args) => handleReadFile(ctx, args),
  write_file: (ctx, args) => handleWriteFile(ctx, args),
  edit_file: (ctx, args) => handleEditFile(ctx, args),
  patch_file: (ctx, args) => handleEditFile(ctx, args),
  delete_file: (ctx, args) => handleDeleteFile(ctx, args),
  run_self_check: (ctx, _args, stageState) => handleRunSelfCheckTool(ctx, stageState),
  probe_browser: (ctx, args) => handleProbeBrowserTool(ctx, args),
  finish: (ctx, args, stageState) => handleFinishTool(ctx, args, stageState),
};

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'patch_file', 'delete_file']);

/**
 * Execute a single tool call from the coding agent and return flags for loop stall detection.
 * @param {Object} ctx
 * @param {Object} call
 * @param {Object} response
 * @param {Object} stageState
 */
async function dispatchToolCall(ctx, call, response, stageState) {
  const flags = { mutated: false, ranCheck: false, read: false };
  if (call.parseError || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
    return buildInvalidArgsResult(call, response, flags);
  }
  const handler = Object.hasOwn(TOOL_DISPATCH, call.name) ? TOOL_DISPATCH[call.name] : null;
  if (!handler) {
    return { output: { ok: false, error: `Unknown tool: ${call.name}` }, ...flags };
  }
  let args = call.arguments;
  const scope = normalizeWriteScope(ctx.allowedWritePaths);
  if (isProtectedRecoveryWrite(ctx, call.name, args.path)) {
    return { output: { ok: false, error: 'Cannot modify a verified task file during selective recovery.' }, ...flags };
  }
  if (scope && WRITE_TOOLS.has(call.name)) {
    const target = normalizeWritePath(args.path);
    if (ctx.activeSlice?.repair && target !== ctx.activeSlice.repair.path) {
      return { output: { ok: false, error: 'Repair scope violation. Only the evidenced implementation file is writable.' }, ...flags };
    }
    if (!isActiveWritePath({ ...ctx, allowedWritePaths: scope }, target)) {
      return { output: { ok: false, error: `Out-of-scope write rejected: "${target}" is outside allowedWritePaths ${JSON.stringify(scope)}` }, ...flags };
    }
    args = { ...args, path: target };
  }
  const res = await handler(ctx, args, stageState);
  return { ...flags, ...res };
}

function isProtectedRecoveryWrite(ctx, name, target) {
  return WRITE_TOOLS.has(name) && ctx.protectedRecoveryPaths?.has(normalizeWritePath(target));
}

export async function dispatchCoderToolCall(ctx, call, response, stageState) {
  const result = await dispatchToolCall(ctx, call, response, stageState);
  return { ...result, rejectedWrite: WRITE_TOOLS.has(call.name) && result.output?.ok === false };
}

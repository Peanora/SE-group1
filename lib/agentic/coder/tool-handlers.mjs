import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { computeSourceHash, scrubHostPaths, validateFilePathForTool } from './workspace.mjs';
import { runDeclarativeBrowserProbe } from './browser-probe.mjs';
import { validateCodingChecklist } from '../review/self-check.mjs';

async function handleReadFile(workspace, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, read: false };
  const files = await readProjectFiles(workspace);
  const found = files.find(file => file.path === check.path);
  if (!found) return { read: false, output: { ok: false, error: `File not found: ${check.path}` } };
  const lines = found.content.split('\n');
  const { startLine = 1, endLine = lines.length } = args;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
    || startLine < 1 || startLine > lines.length || endLine < startLine) {
    return { read: false, output: { ok: false, error: 'Invalid line range.', totalLines: lines.length } };
  }
  return {
    read: true,
    output: {
      ok: true, path: found.path, totalLines: lines.length, startLine,
      endLine: Math.min(endLine, lines.length), content: lines.slice(startLine - 1, endLine).join('\n'),
    },
  };
}

async function handleWriteFile(workspace, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (typeof args.content !== 'string') {
    return { output: { ok: false, error: 'content must be a UTF-8 string.' }, mutated: false };
  }
  try {
    const existing = await readProjectFiles(workspace);
    if (existing.some(file => file.path === check.path && file.content === args.content)) {
      return { output: { ok: true, path: check.path, unchanged: true }, mutated: false };
    }
    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: args.content }];
    validateProjectFiles(merged);
    if (merged.some(file => file.path === 'src/app.mjs')) {
      validateWebDeliverySources(merged);
    } else {
      validateWebDeliverySources([...merged, { path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
    }
    await applyProjectFiles({ workspace, files: [{ path: check.path, content: args.content }] });
    return { output: { ok: true, path: check.path, bytes: Buffer.byteLength(args.content, 'utf8') }, mutated: true };
  } catch (cause) {
    return { output: { ok: false, error: scrubHostPaths(cause?.message ?? 'write_file failed', workspace) }, mutated: false };
  }
}

function hasValidEditArguments({ target, replacement }) {
  return typeof target === 'string' && target.length > 0 && typeof replacement === 'string';
}

async function handleEditFile(workspace, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (!hasValidEditArguments(args)) {
    return { output: { ok: false, error: 'target (non-empty string) and replacement (string) are required.' }, mutated: false };
  }
  const existing = await readProjectFiles(workspace);
  const current = existing.find(file => file.path === check.path);
  if (!current) return { output: { ok: false, error: `File not found: ${check.path}` }, mutated: false };
  const parts = current.content.split(args.target);
  if (parts.length === 1) {
    return {
      output: { ok: false, error: `Target string not found in ${check.path}. Call read_file to inspect exact contents, or use write_file to replace the whole file cleanly.` },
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
    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: updated }];
    if (merged.some(file => file.path === 'src/app.mjs')) validateWebDeliverySources(merged);
    await applyProjectFiles({ workspace, files: [{ path: check.path, content: updated }] });
    return { output: { ok: true, path: check.path, replacements: args.replace_all ? parts.length - 1 : 1 }, mutated: true };
  } catch (cause) {
    return { output: { ok: false, error: scrubHostPaths(cause?.message ?? 'edit_file failed', workspace) }, mutated: false };
  }
}

async function handleDeleteFile(workspace, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (check.path === 'src/app.mjs') {
    return { output: { ok: false, error: 'Cannot delete required entry file src/app.mjs.' }, mutated: false };
  }
  const existing = await readProjectFiles(workspace);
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

// The Dev supplies the exact quote. Compute coordinates only for a unique
// whole-line match in that file, then use the original evidence validator.
function locateChecklistQuotes(raw, files) {
  if (!Array.isArray(raw?.checks)) return raw;
  const checks = raw.checks.map(check => {
    const evidence = check?.evidence;
    if (check?.status !== 'pass' || typeof evidence?.quote !== 'string' || !evidence.quote.trim()) return check;
    const file = files.find(f => f.path === evidence.path);
    if (!file) return check;
    const source = '\n' + file.content.replace(/\r\n/gu, '\n') + '\n';
    const quote = evidence.quote.replace(/\r\n/gu, '\n');
    const exact = '\n' + quote + '\n';
    const pos = source.indexOf(exact);
    if (pos < 0 || pos !== source.lastIndexOf(exact)) return check;
    const startLine = source.slice(0, pos).split('\n').length;
    const endLine = startLine + quote.split('\n').length - 1;
    return { ...check, evidence: { ...evidence, startLine, endLine } };
  });
  return { ...raw, checks };
}

function verifyFinishChecklist(ctx, raw, files) {
  const sourceHash = files.length ? computeSourceHash(files) : null;
  const checklist = validateCodingChecklist(raw, ctx.checklistKnowledge, files);
  ctx.tracer?.registerArtifact({
    nodeId: 'coding',
    name: `coding-checklist-r${ctx.attempt}-t${ctx.turns}.json`,
    kind: 'json',
    title: '编码提交前逐项自查',
    content: { ...checklist, sourceHash },
  });
  return { checklist, sourceHash };
}

async function finishIncrementalLayer(ctx, args, stageState, checklist) {
  const layerCheck = await ctx.executeIncrementalLayerCheck();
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
  if (ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === computeSourceHash(await readProjectFiles(ctx.workspace))) {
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

async function handleFinishTool(ctx, args, stageState) {
  const files = await readProjectFiles(ctx.workspace);
  if (stageState.before) {
    stageState.writtenFiles = files.filter(f => stageState.before.get(f.path) !== f.content).map(f => f.path);
    if (!stageState.writtenFiles.length) {
      return { output: { ok: false, error: 'No file content changed for the current task. Check the previous tool results and implement this task.' } };
    }
  }
  const raw = stageState.before ? locateChecklistQuotes(args.checklistSelfCheck, files) : args.checklistSelfCheck;
  const { checklist, sourceHash } = verifyFinishChecklist(ctx, raw, files);
  if (!checklist.ok) {
    return {
      output: {
        ok: false,
        accepted: false,
        error: 'Cannot submit: incomplete or unverified coding checklist.',
        checklist,
      },
      ranCheck: true,
    };
  }
  ctx.codingChecklists?.push({ turn: ctx.turns, sourceHash, checklist });
  if (!stageState.requireFullSelfCheck) {
    return finishIncrementalLayer(ctx, args, stageState, checklist);
  }
  return finishFullSelfCheck(ctx, args, stageState, sourceHash, checklist);
}

async function handleListFilesTool(workspace) {
  const files = await readProjectFiles(workspace);
  return {
    output: { ok: true, files: files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.content, 'utf8') })) },
    read: true,
  };
}

async function handleRunSelfCheckTool(ctx, stageState) {
  const output = stageState.requireFullSelfCheck
    ? await ctx.executeSelfCheck()
    : await ctx.executeIncrementalLayerCheck();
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

async function handleProbeBrowserTool(ctx, args) {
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
  return { output, ranCheck: true };
}

function buildInvalidArgsResult(call, response, flags) {
  const truncationHint = response.finishReason === 'length'
    ? ' Your response hit the max output token limit and truncated the JSON arguments. Write only 1–2 files per turn (or use targeted edit_file) so tool arguments complete cleanly.'
    : '';
  return { output: { ok: false, error: `Invalid JSON arguments: ${call.parseError || 'expected object'}.${truncationHint}` }, ...flags };
}

const TOOL_DISPATCH = {
  list_files: ctx => handleListFilesTool(ctx.workspace),
  read_file: (ctx, args) => handleReadFile(ctx.workspace, args),
  write_file: (ctx, args) => handleWriteFile(ctx.workspace, args),
  edit_file: (ctx, args) => handleEditFile(ctx.workspace, args),
  delete_file: (ctx, args) => handleDeleteFile(ctx.workspace, args),
  run_self_check: (ctx, _args, stageState) => handleRunSelfCheckTool(ctx, stageState),
  probe_browser: (ctx, args) => handleProbeBrowserTool(ctx, args),
  finish: (ctx, args, stageState) => handleFinishTool(ctx, args, stageState),
};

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
  if (stageState.writePaths?.length && ['write_file', 'edit_file', 'delete_file'].includes(call.name)) {
    const target = validateFilePathForTool(call.arguments.path);
    if (!target.ok) return { ...flags, output: target };
    if (!stageState.writePaths.includes(target.path)) {
      return { ...flags, output: { ok: false, error: 'This task may only change: ' + stageState.writePaths.join(', ') } };
    }
  }
  const res = await handler(ctx, call.arguments, stageState);
  return { ...flags, ...res };
}

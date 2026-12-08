import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { computeSourceHash, scrubHostPaths, validateFilePathForTool } from './workspace.mjs';
import { runDeclarativeBrowserProbe } from './browser-probe.mjs';

async function handleReadFile(workspace, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, read: false };
  const files = await readProjectFiles(workspace);
  const found = files.find(file => file.path === check.path);
  return {
    read: Boolean(found),
    output: found
      ? { ok: true, path: found.path, content: found.content }
      : { ok: false, error: `File not found: ${check.path}` },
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

async function handleEditFile(workspace, args) {
  const check = validateFilePathForTool(args.path);
  if (!check.ok) return { output: check, mutated: false };
  if (typeof args.target !== 'string' || !args.target || typeof args.replacement !== 'string') {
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

async function handleFinishTool(ctx, args, stageState) {
  const files = await readProjectFiles(ctx.workspace);
  if (!stageState.requireFullSelfCheck) {
    const layerCheck = await ctx.executeIncrementalLayerCheck();
    if (layerCheck.ok) {
      stageState.finished = true;
      stageState.finishSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
      return { output: { ok: true, accepted: true, layerCheck }, ranCheck: true };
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
  const currentHash = files.length ? computeSourceHash(files) : null;
  let checkResult = null;
  let ranCheck = false;
  if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== currentHash) {
    ranCheck = true;
    checkResult = await ctx.executeSelfCheck();
  }
  if (ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === computeSourceHash(await readProjectFiles(ctx.workspace))) {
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
    const truncationHint = response.finishReason === 'length'
      ? ' Your response hit the max output token limit and truncated the JSON arguments. Write only 1–2 files per turn (or use targeted edit_file) so tool arguments complete cleanly.'
      : '';
    return { output: { ok: false, error: `Invalid JSON arguments: ${call.parseError || 'expected object'}.${truncationHint}` }, ...flags };
  }
  switch (call.name) {
    case 'list_files': {
      const files = await readProjectFiles(ctx.workspace);
      return { output: { ok: true, files: files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.content, 'utf8') })) }, ...flags, read: true };
    }
    case 'read_file': {
      const res = await handleReadFile(ctx.workspace, call.arguments);
      return { output: res.output, ...flags, read: res.read };
    }
    case 'write_file': {
      const res = await handleWriteFile(ctx.workspace, call.arguments);
      return { output: res.output, ...flags, mutated: res.mutated };
    }
    case 'edit_file': {
      const res = await handleEditFile(ctx.workspace, call.arguments);
      return { output: res.output, ...flags, mutated: res.mutated };
    }
    case 'delete_file': {
      const res = await handleDeleteFile(ctx.workspace, call.arguments);
      return { output: res.output, ...flags, mutated: res.mutated };
    }
    case 'run_self_check': {
      const output = await ctx.executeSelfCheck();
      if (!output.ok) {
        const sig = buildSelfCheckFailSignature(output);
        if (sig === stageState.lastFailSig) stageState.repeatedFailCount += 1;
        else { stageState.lastFailSig = sig; stageState.repeatedFailCount = 1; }
      } else {
        stageState.lastFailSig = null;
        stageState.repeatedFailCount = 0;
      }
      return { output, ...flags, ranCheck: true };
    }
    case 'probe_browser': {
      if (!ctx.browserSmoke) {
        return { output: { ok: true, skipped: true, reason: 'Headless browser probing is disabled in this environment.' }, ...flags, ranCheck: true };
      }
      const files = await readProjectFiles(ctx.workspace);
      if (!files.some(f => f.path === 'src/app.mjs')) {
        return { output: { ok: false, error: 'Missing required entry file src/app.mjs.' }, ...flags, ranCheck: true };
      }
      const output = await runDeclarativeBrowserProbe({
        workspace: ctx.workspace,
        executable: ctx.executable,
        startRuntime: ctx.startRuntime,
        viewport: call.arguments.viewport,
        initialPath: call.arguments.path,
        steps: call.arguments.steps,
        signal: ctx.combinedSignal,
      });
      return { output, ...flags, ranCheck: true };
    }
    case 'finish': {
      const res = await handleFinishTool(ctx, call.arguments, stageState);
      return { output: res.output, ...flags, ranCheck: res.ranCheck };
    }
    default:
      return { output: { ok: false, error: `Unknown tool: ${call.name}` }, ...flags };
  }
}

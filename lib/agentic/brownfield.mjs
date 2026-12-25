import { publishVisualQa } from '../runtime/visual-publisher.mjs';
import { workerWriteScope } from './workflow/unity-write-scope.mjs';
import { randomUUID } from 'node:crypto';
import { visualFingerprints } from './workflow/visual-qa-loop.mjs';
import { withUnityCache } from '../runtime/unity-library-cache.mjs';
import { fastCheckUnityCSharp } from '../runtime/unity-fast-compile.mjs';
import { execFile, spawn } from 'node:child_process';
import { workerExperience, workerPaths } from './workflow/worker-context.mjs';
import { unityDiagnostics } from './workflow/unity-diagnostics.mjs';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { publishProof, withPersistentVerifyStage } from '../runtime/incremental-verify-stage.mjs';
import { readProjectManifest } from '../runtime/project-manifest.mjs';
import {
  mountExternalAssets,
  resolveEffectiveExternalAssets,
  syncExternalAssetJunctions,
  unlinkNestedJunctions,
} from '../runtime/external-asset-pool.mjs';
import { promisify } from 'node:util';
import { installedPython } from '../runtime/python-installation.mjs';
import {
  createCheckpoint,
  diffSinceCommit,
  inspectLocalGitRepo,
  provisionWorktree,
  resolveInsideWorktree,
} from '../runtime/git-worktree.mjs';
import { decodeNativeChangePayload, isAllowedBinaryAssetPath } from '../runtime/binary-assets.mjs';
import { detectLocalBlender } from '../runtime/blender-asset-pipeline.mjs';
import { detectLocalUnreal } from '../runtime/unreal-adapter.mjs';
import { summarizeReceipts } from './llm.mjs';
import {
  CONTEXT_BUDGETS,
  clipTextHeadTail,
  compactRequirementsPreservingClauses,
  estimateMessagesTokens,
} from './context-budget.mjs';
import {
  attachBrownfieldTestMetadata,
  buildFailedRepoTestResult,
  inspectWorktreeVerificationState,
  parseVerifyCommand,
} from './workflow/brownfield-verification.mjs';

const execFileAsync = promisify(execFile);

const BROWNFIELD_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files inside a subdirectory of the isolated Git worktree.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string', description: 'Relative directory path (default ".")' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search UTF-8 source files inside the isolated Git worktree for a text substring or regex pattern.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Literal substring or regex pattern to search for.' },
          dir: { type: 'string', description: 'Optional relative subdirectory (default ".")' },
          maxMatches: { type: 'number', description: 'Maximum matches to return (default 40, max 100).' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a bounded line range of a UTF-8 source file inside the isolated Git worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'integer', description: 'Optional 1-based inclusive start line (default 1).' },
          endLine: { type: 'integer', description: 'Optional 1-based inclusive end line.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a source file inside the isolated Git worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace either an exact `target` snippet OR a 1-based inclusive line range (`startLine`..`endLine`) inside an existing file in the worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string', description: 'Exact existing snippet to replace (optional if startLine & endLine are provided).' },
          startLine: { type: 'number', description: '1-based inclusive starting line number for line-range replacement.' },
          endLine: { type: 'number', description: '1-based inclusive ending line number for line-range replacement.' },
          replacement: { type: 'string' },
        },
        required: ['path', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_tests',
      description: 'Execute the target repository test command inside the isolated Git worktree.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: 'Declare incremental implementation complete after run_tests passes.',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      },
    },
  },
];

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv', '.next', 'Library', 'Temp', 'Logs', 'obj', 'bin', 'UserSettings']);

function normalizeRelPath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\/+$/u, '');
}

/** @param {boolean | ReturnType<typeof workerWriteScope>} [exact] */
export function isPathAllowed(candidatePath, allowedWritePaths, exact=false) {
  if (typeof exact === 'object' && exact) return exact.isAllowed(candidatePath);
  if(exact) return Boolean(allowedWritePaths?.includes(candidatePath));
  if (!Array.isArray(allowedWritePaths) || allowedWritePaths.length === 0) return true;
  const rel = normalizeRelPath(candidatePath);
  if (!rel) return false;
  return allowedWritePaths.some(rawRule => {
    const rule = normalizeRelPath(String(rawRule ?? '').replace(/\*+/gu, ''));
    if (!rule) return false;
    return rel === rule || rel.startsWith(`${rule}/`);
  });
}

function formatNumberedSnippet(text, target = '', maxLines = 80) {
  const lines = String(text ?? '').split(/\r?\n/u);
  let startIdx = 0;
  const firstToken = String(target ?? '')
    .split(/\r?\n/u)
    .map(l => l.trim())
    .find(l => l.length >= 4);
  if (firstToken) {
    const hit = lines.findIndex(line => line.includes(firstToken.slice(0, 24)));
    if (hit >= 0) startIdx = Math.max(0, hit - 10);
  }
  const endIdx = Math.min(lines.length, startIdx + maxLines);
  return {
    lineCount: lines.length,
    startLine: startIdx + 1,
    endLine: endIdx,
    numberedSnippet: lines
      .slice(startIdx, endIdx)
      .map((line, i) => `${startIdx + i + 1}: ${line}`)
      .join('\n'),
  };
}

/** @param {string} worktreePath @param {any} [options] */
export async function grepWorktreeFiles(worktreePath, { pattern = '', dir = '.', maxMatches = 40 } = {}) {
  const rawPattern = String(pattern ?? '').trim();
  if (!rawPattern) return { ok: false, error: 'pattern 不能为空。', matches: [] };
  const cap = Math.max(1, Math.min(100, Number(maxMatches) || 40));
  let regex = null;
  try {
    regex = new RegExp(rawPattern, 'u');
  } catch {
    regex = null;
  }
  const rootDir = resolveInsideWorktree(worktreePath, dir || '.');
  const matches = [];

  async function walk(absDir) {
    if (matches.length >= cap) return;
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (matches.length >= cap) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const childAbs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        await walk(childAbs);
      } else if (entry.isFile()) {
        let content;
        try {
          content = await readFile(childAbs, 'utf8');
        } catch {
          continue;
        }
        if (content.includes('\0') || content.length > 512_000) continue;
        const rel = path.relative(worktreePath, childAbs).replace(/\\/gu, '/');
        const lines = content.split(/\r?\n/u);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          const hit = regex ? regex.test(line) : line.includes(rawPattern);
          if (hit) {
            matches.push({ path: rel, line: i + 1, text: line.slice(0, 240) });
            if (matches.length >= cap) break;
          }
        }
      }
    }
  }

  await walk(rootDir);
  return { ok: true, pattern: rawPattern, matches, truncated: matches.length >= cap };
}

function classifyVerifyExecError(error) {
  const timedOut = Boolean(error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT');
  const rawCode = error?.code;
  const exitCode = Number.isInteger(rawCode) ? rawCode : 1;
  let errorCode = null;
  if (timedOut) {
    errorCode = 'ETIMEDOUT';
  } else if (typeof rawCode === 'string' && rawCode) {
    errorCode = rawCode;
  } else if (error?.signal) {
    errorCode = `SIGNAL_${error.signal}`;
  }
  return { timedOut, exitCode, errorCode };
}

function buildVerifyChildEnv() {
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  if (!env.UE_EDITOR_PATH) {
    const ue = detectLocalUnreal(env);
    if (ue.found && ue.editorCmdExe) env.UE_EDITOR_PATH = ue.editorCmdExe;
  }
  if (!env.BLENDER_PATH) {
    const blender = detectLocalBlender(env);
    if (blender.found && blender.path) env.BLENDER_PATH = blender.path;
  }
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_NAME_PATTERN;
  return env;
}

async function syncVisualQaFromProbe(probeDir, worktreePath, manifest, unchanged) {
  await publishProof(probeDir, worktreePath, manifest);
  await publishVisualQa(probeDir,worktreePath,unchanged);
}

async function withEphemeralVerifyWorkspace(worktreePath, fn) {
  const probeDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-verify-'));
  const gitRoot = path.resolve(worktreePath, '.git');
  const nmRoot = path.resolve(worktreePath, 'node_modules');
  const skipTop = new Set(['Library', 'Temp', 'Logs', 'UserSettings', '.utmp', 'Saved', 'Intermediate', 'DerivedDataCache'].map(name => path.resolve(worktreePath, name)));
  let links = null;
  try {
    const manifest = await readProjectManifest(worktreePath);
    const mounts = await resolveEffectiveExternalAssets({ manifest });
    links = await syncExternalAssetJunctions(worktreePath, probeDir, mounts);
    await cp(worktreePath, probeDir, {
      recursive: true,
      filter: src => {
        const resolved = path.resolve(src);
        return resolved !== gitRoot && resolved !== nmRoot && !skipTop.has(resolved) && !links.skipResolvedPaths.has(resolved);
      },
    });
    if (existsSync(nmRoot)) {
      await symlink(nmRoot, path.join(probeDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    await links.remount();
    const prior = await visualFingerprints(probeDir);
    const out = await fn(probeDir);
    const unchanged = new Set((await visualFingerprints(probeDir)).filter(key=>prior.includes(key)).map(key=>key.slice(0,key.lastIndexOf('@'))));
    await syncVisualQaFromProbe(probeDir, worktreePath, manifest, unchanged);
    return out;
  } finally {
    await links?.cleanup?.().catch(() => {});
    await unlinkNestedJunctions(probeDir).catch(() => {});
    const nmLink = path.join(probeDir, 'node_modules');
    if (existsSync(nmLink)) await unlink(nmLink).catch(() => {});
    await rm(probeDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

async function resolveVerifyExecutable(executable) {
  if (!/^python3?(?:\.exe)?$/iu.test(executable)) return executable;
  return (await installedPython().catch(() => null)) || executable;
}

function failureOutput(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return text.slice(0,limit/4)+'\n…\n'+text.slice(3-limit*3/4);
}

function killVerifyProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => { /* ignore fallback kill error */ });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch { /* process already exited */ }
}

function attachVerifyAbortKiller(child, signal) {
  if (!signal || !child?.pid) return () => {};
  const onAbort = () => killVerifyProcessTree(child.pid);
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

async function buildVerifyFailurePayload({ parsed, cwd, resolvedCommand, startedAt, childPid, error, signal }) {
  const { timedOut, exitCode, errorCode } = classifyVerifyExecError(error);
  if (signal?.aborted || timedOut) killVerifyProcessTree(childPid);
  signal?.throwIfAborted();
  const isUnityRunner = parsed.args.some(arg => /(?:^|[\\/])run-unity-tests\.mjs$/iu.test(arg));
  const diagnostics = isUnityRunner ? await unityDiagnostics(childPid, startedAt, undefined, signal, cwd) : '';
  return {
    ...(diagnostics ? { diagnostics } : {}),
    ok: false,
    exitCode,
    command: parsed.command,
    resolvedCommand,
    durationMs: Date.now() - startedAt,
    stdout: failureOutput(error?.stdout, 12_000),
    stderr: failureOutput(error?.stderr ?? error?.message ?? 'test command failed', 4000),
    errorCode,
    timedOut,
    actualExecuted: true,
  };
}

async function execParsedVerifyCommand(parsed, cwd, timeoutMs, signal, bindings = {}) {
  const startedAt = Date.now();
  const exe = await resolveVerifyExecutable(parsed.executable);
  const resolvedCommand = `${exe} ${parsed.args.join(' ')}`.trim();
  let child;
  let detachAbort = () => {};
  try {
    const execution = execFileAsync(exe, parsed.args, {
      cwd,
      signal,
      env: { ...buildVerifyChildEnv(), ...bindings },
      encoding: 'utf8',
      windowsHide: true,
      shell: parsed.useShell,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    child = execution.child;
    detachAbort = attachVerifyAbortKiller(child, signal);
    const { stdout, stderr } = await execution;
    detachAbort();
    return {
      ok: true,
      exitCode: 0,
      command: parsed.command,
      resolvedCommand,
      durationMs: Date.now() - startedAt,
      stdout: String(stdout ?? '').slice(0, 12_000),
      stderr: String(stderr ?? '').slice(0, 4000),
      errorCode: null,
      timedOut: false,
      actualExecuted: true,
    };
  } catch (error) {
    detachAbort();
    return buildVerifyFailurePayload({
      parsed, cwd, resolvedCommand, startedAt, childPid: child?.pid, error, signal,
    });
  }
}

async function detectHeadMutationDuringTest(preSnapshot, cwd, command, result) {
  if (!preSnapshot.isGitRepo || !preSnapshot.headCommitSha) return;
  const postSnapshot = await inspectWorktreeVerificationState({
    worktreePath: cwd,
    verifyCommandOverride: command,
    includeDiff: false,
  });
  if (postSnapshot.headCommitSha && postSnapshot.headCommitSha !== preSnapshot.headCommitSha) {
    result.ok = false;
    result.exitCode = result.exitCode || 1;
    result.errorCode = 'worktree_head_changed_during_test';
    result.stderr = `${result.stderr}\n测试执行期间工作区 HEAD 发生变化（${preSnapshot.headCommitSha.slice(0, 10)} → ${postSnapshot.headCommitSha.slice(0, 10)}）。`.trim();
  }
}

function cachedVerify(root,dir,opts,verify) {
  return withUnityCache(dir,opts.repoPath || root,verify,
    entry=>opts.tracer?.log?.(opts.runSource || 'api_test','info','unity_library_cache',entry));
}

async function executeVerifyInTargetDir(parsed, cwd, timeoutMs, preSnapshot, opts) {
  const manifest = await readProjectManifest(cwd);
  if (manifest?.buildCache?.persistentStage === true) {
    return withPersistentVerifyStage({
      worktreePath: cwd, manifest, signal: opts.signal,
      fn: async ({ stageDir, executionId, verifying }) => {
        await verifying();
        const result = await cachedVerify(cwd,stageDir,opts,()=>execParsedVerifyCommand(parsed, stageDir, timeoutMs, opts.signal, {
          TASKFLOW_EXECUTION_ID: executionId,
          TASKFLOW_UE_RESIDENT: process.env.TASKFLOW_UE_RESIDENT ?? '1',
          TASKFLOW_UE_DAEMON_SCRIPT: fileURLToPath(new URL('../../scripts/ue-resident-daemon.mjs', import.meta.url)),
          TASKFLOW_CANDIDATE_COMMIT: preSnapshot.headCommitSha || '',
        }));
        return { ...result, executionId };
      },
    });
  }
  const executionId = randomUUID();
  const verifyBindings = { TASKFLOW_EXECUTION_ID:executionId, TASKFLOW_CANDIDATE_COMMIT:preSnapshot.headCommitSha || '' };
  const shouldIsolate = opts.isolateCleanRun !== false && preSnapshot.isGitRepo && !preSnapshot.worktreeDirty;
  const execute = dir => execParsedVerifyCommand(parsed, dir, timeoutMs, opts.signal, verifyBindings);
  const result = await (shouldIsolate ? withEphemeralVerifyWorkspace(cwd, dir=>cachedVerify(cwd,dir,opts,execute)) : execute(cwd));
  return {...result, executionId};
}

function normalizeVerifyOptions(optionsOrTimeout, worktreePath = null) {
  const opts = typeof optionsOrTimeout === 'number' ? { timeoutMs: optionsOrTimeout } : (optionsOrTimeout || {});
  const isEngine = Boolean(worktreePath && (
    existsSync(path.join(worktreePath, 'ProjectSettings', 'ProjectVersion.txt'))
    || existsSync(path.join(worktreePath, 'scripts', 'run-unreal-verify.mjs'))
  ));
  const defaultTimeoutMs = isEngine ? 600_000 : 90_000;
  return {
    opts,
    timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
    runSource: opts.runSource || 'coding',
    baseCommitSha: opts.baseCommitSha || null,
    rollbackId: opts.rollbackId ?? null,
  };
}

async function maybeFailFastUnityCompile({ parsed, cwd, opts, preSnapshot, baseCommitSha, rollbackId, runSource }) {
  const isUnityRunner = parsed.args.some(arg => /(?:^|[\\/])run-unity-tests\.mjs$/iu.test(arg));
  if (!isUnityRunner || opts.skipFastUnityCompile === true) return null;
  const fastCompile = await fastCheckUnityCSharp({ worktreePath: cwd, repoPath: opts.repoPath || cwd, signal: opts.signal });
  if (fastCompile.skipped || fastCompile.ok) return null;
  opts.tracer?.log?.(
    runSource,
    'warn',
    'unity_fast_compile',
    `Roslyn 离线编译预检在 ${(fastCompile.durationMs / 1000).toFixed(1)}s 内拦截到 ${fastCompile.errors.length} 个 C# 错误（跳过 6 分钟 Unity 启动）。`,
  );
  return buildFailedRepoTestResult({
    command: parsed.command,
    stderr: fastCompile.errorsText,
    errorCode: 'unity_fast_compile_error',
    actualExecuted: true,
    worktreePath: cwd,
    snapshot: preSnapshot,
    baseCommitSha,
    rollbackId,
    runSource,
  });
}

export async function runRepoVerifyCommand(worktreePath, verifyCommand, optionsOrTimeout = undefined) {
  const { opts, timeoutMs, runSource, baseCommitSha, rollbackId } = normalizeVerifyOptions(optionsOrTimeout, worktreePath);
  const preSnapshot = opts.snapshot || await inspectWorktreeVerificationState({
    worktreePath,
    baseCommitSha,
    verifyCommandOverride: verifyCommand || null,
    includeDiff: false,
  });

  if (!preSnapshot.exists) {
    return buildFailedRepoTestResult({
      command: verifyCommand || '',
      stderr: preSnapshot.error || `隔离工作区目录不存在：${worktreePath}`,
      errorCode: 'missing_worktree',
      actualExecuted: false,
      worktreePath,
      snapshot: preSnapshot,
      baseCommitSha,
      rollbackId,
      runSource,
    });
  }

  const parsed = parseVerifyCommand(verifyCommand);
  if (!parsed.ok) {
    return buildFailedRepoTestResult({
      command: parsed.command,
      stderr: parsed.error,
      errorCode: parsed.errorCode,
      actualExecuted: false,
      worktreePath,
      snapshot: preSnapshot,
      baseCommitSha,
      rollbackId,
      runSource,
    });
  }

  const cwd = preSnapshot.worktreePath || worktreePath;
  const fastFailure = await maybeFailFastUnityCompile({ parsed, cwd, opts, preSnapshot, baseCommitSha, rollbackId, runSource });
  if (fastFailure) return fastFailure;
  const files = await visualFingerprints(cwd).catch(()=>null);
  const result = await executeVerifyInTargetDir(parsed, cwd, timeoutMs, preSnapshot, opts);
  await detectHeadMutationDuringTest(preSnapshot, cwd, parsed.command, result);
  return attachBrownfieldTestMetadata({...result, visualBaseline:files && {head:preSnapshot.headCommitSha,files}}, { snapshot: preSnapshot, worktreePath: cwd, baseCommitSha, rollbackId, runSource });
}

async function listWorktreeFiles(worktreePath, relDir = '.') {
  const absDir = resolveInsideWorktree(worktreePath, relDir || '.');
  const entries = await readdir(absDir, { withFileTypes: true });
  return entries
    .filter(e => e.name !== '.git' && e.name !== 'node_modules')
    .map(e => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' }));
}

const MAX_BROWNFIELD_READ_LINES = 240;
const MAX_BROWNFIELD_READ_CHARS = 14_000;

function sliceWorktreeFileContent(text, rawStart, rawEnd) {
  const lines = String(text ?? '').split(/\r?\n/u);
  const startLine = Number.isInteger(rawStart) && rawStart >= 1 ? Math.min(rawStart, Math.max(1, lines.length)) : 1;
  const reqEnd = Number.isInteger(rawEnd) && rawEnd >= startLine ? Math.min(rawEnd, lines.length) : lines.length;
  const maxEnd = Math.min(reqEnd, startLine + MAX_BROWNFIELD_READ_LINES - 1);
  const selected = [];
  let chars = 0;
  let endLine = startLine - 1;
  for (let i = startLine - 1; i < maxEnd; i += 1) {
    const line = lines[i];
    if (selected.length > 0 && chars + line.length + 1 > MAX_BROWNFIELD_READ_CHARS) break;
    selected.push(line);
    chars += line.length + 1;
    endLine = i + 1;
  }
  const truncated = endLine < reqEnd;
  return {
    totalLines: lines.length,
    startLine,
    endLine,
    content: selected.join('\n'),
    truncated,
    ...(truncated ? { nextStartLine: endLine + 1, hint: 'File output capped for context budget. Pass startLine/endLine or use grep_search.' } : {}),
  };
}

function compactBrownfieldToolCall(tc) {
  const raw = typeof tc?.function?.arguments === 'string' ? tc.function.arguments : '';
  if (raw.length <= 700 || !['write_file', 'edit_file'].includes(tc.function?.name)) return tc;
  let filePath = '';
  try { filePath = JSON.parse(raw).path || ''; } catch { filePath = ''; }
  return {
    ...tc,
    function: {
      ...tc.function,
      arguments: JSON.stringify({ path: filePath, omitted: `Earlier change (${raw.length} chars).` }),
    },
  };
}

function compactBrownfieldToolOutput(message) {
  const raw = typeof message.content === 'string' ? message.content : '';
  if (raw.length <= 900) return message;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.command) {
      return {
        ...message,
        content: JSON.stringify({
          ok: parsed.ok,
          exitCode: parsed.exitCode,
          command: parsed.command,
          stdout: clipTextHeadTail(String(parsed.stdout || ''), 480, 'test_stdout'),
          stderr: clipTextHeadTail(String(parsed.stderr || ''), 320, 'test_stderr'),
          omitted: `Earlier test log compacted (${raw.length} chars).`,
        }),
      };
    }
    return {
      ...message,
      content: JSON.stringify({
        ok: parsed?.ok,
        path: parsed?.path,
        error: parsed?.error ? String(parsed.error).slice(0, 240) : undefined,
        omitted: `Earlier worktree tool output compacted (${raw.length} chars).`,
      }),
    };
  } catch {
    return { ...message, content: clipTextHeadTail(raw, 500, 'worktree_tool') };
  }
}

/**
 * Compact multi-turn brownfield tool-loop messages to stay within CONTEXT_BUDGETS.coder_turn
 * while preserving the immutable [system, initialUser] prefix and tool_call pairing.
 */
export function compactBrownfieldMessages(messages, keepRecentMessages = 6, maxTokens = CONTEXT_BUDGETS.coder_turn) {
  if (!Array.isArray(messages) || messages.length < 4) return messages;
  if (estimateMessagesTokens(messages) <= maxTokens) return messages;
  const recentCutoff = Math.max(2, messages.length - keepRecentMessages);
  const lastBatch = messages.findLastIndex(m => m.role === 'assistant');
  return messages.map((msg, idx) => {
    if (idx < 2 || idx >= lastBatch || idx >= recentCutoff) return msg;
    if (msg.role === 'assistant') {
      let next = msg;
      if (Array.isArray(msg.tool_calls)) {
        next = { ...next, tool_calls: msg.tool_calls.map(compactBrownfieldToolCall) };
      }
      if (typeof next.content === 'string' && next.content.length > 1000) {
        next = { ...next, content: clipTextHeadTail(next.content, 600, 'assistant_note') };
      }
      return next;
    }
    if (msg.role === 'tool') return compactBrownfieldToolOutput(msg);
    return msg;
  });
}

const PRIORITY_FEEDBACK_HEADINGS = new Set(['主管自动返工', '人工补充指令', '主管交接', '自动里程碑指令']);

function splitPriorityFeedbackSections(rawText) {
  const text = String(rawText || '').trim();
  const marks = [...text.matchAll(/(?:^|\n)## ([^\n]+)\n/gu)];
  if (!marks.length) return { base: text, directives: '' };
  const baseParts = [];
  const directiveParts = [];
  let cursor = 0;
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : text.length;
    if (start > cursor) baseParts.push(text.slice(cursor, start));
    const heading = marks[i][1].trim();
    const section = text.slice(start, end).trim();
    if (PRIORITY_FEEDBACK_HEADINGS.has(heading)) directiveParts.push(section);
    else baseParts.push(section);
    cursor = end;
  }
  return { base: baseParts.join('\n\n').trim(), directives: directiveParts.join('\n\n').trim() };
}

export function stripPriorityFeedbackSections(rawText) {
  return splitPriorityFeedbackSections(rawText).base;
}

export function buildWorkerRequirements(requirements, worker) {
  const raw = String(requirements || '').trim();
  if (raw.length <= 8000) return raw;
  const { base, directives } = splitPriorityFeedbackSections(raw);
  const pinned = directives.length > 4500 ? directives.slice(-4500) : directives;
  const baseBudget = pinned ? Math.max(3000, 8000 - pinned.length - 4) : 8000;
  const compactedBase = compactRequirementsPreservingClauses(base, {
    maxChars: baseBudget,
    assignedReqIds: worker?.requirementIds,
    focusKeywords: worker ? [worker.title, ...(worker.writePaths || [])] : [],
    label: 'brownfield_requirements',
  });
  return pinned ? `${pinned}\n\n${compactedBase}` : compactedBase;
}

function buildBrownfieldMessages({ requirements, inspection, worktree, resolvedVerify, allowedWritePaths, spec, taskPlan, worker }) {
  const scopeHint = Array.isArray(allowedWritePaths) && allowedWritePaths.length
    ? [`- STRICT WRITE SCOPE: You may ONLY write/edit files under: ${allowedWritePaths.join(', ')}.`]
    : [];
  const boundedRequirements=buildWorkerRequirements(requirements,worker);
  return [
    {
      role: 'system',
      content: [
        'You are an incremental Software Engineering Coding Agent operating inside an isolated Git Worktree of an EXISTING repository.',
        '- Inspect existing code with `list_files`, `grep_search`, and `read_file` before editing.',
        '- Prefer minimal, surgical edits via `edit_file` (supporting exact `target` or 1-based `startLine`/`endLine` fallback) or `write_file` for new modules/tests.',
        '- Run `run_tests` to verify the repository test suite passes before calling `finish`.',
        ...scopeHint,
        '- Never attempt to modify `.git` or access files outside the worktree.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        incrementalRequirements: boundedRequirements,
        ...workerExperience(spec,taskPlan,{requirements,repositoryProfile:inspection}),
        targetRepo: {
          techStack: inspection.techStack,
          defaultBranch: inspection.defaultBranch,
          baseCommitSha: worktree.baseCommitSha,
          existingPaths: workerPaths(inspection.existingPaths,worker),
          entryPoints: inspection.entryPoints,
          verifyCommand: resolvedVerify,
        },
        ...(scopeHint.length ? { allowedWritePaths } : {}),
        ...(spec ? { specSummary: { title: spec.title, summary: spec.summary } } : {}),
        ...(taskPlan?.tasks ? { tasks: taskPlan.tasks.map(t => ({ id: t.id, title: t.title, writePaths: t.writePaths })) } : {}),
      }),
    },
  ];
}

function parseToolCallArguments(tc) {
  try {
    if (typeof tc.function?.arguments === 'string') return JSON.parse(tc.function.arguments);
    return tc.arguments || tc.function?.arguments || {};
  } catch {
    return {};
  }
}

async function applyWorktreeWriteFile(worktreePath, args, { allowedWritePaths, exactWrites, filesModified, tracer }) {
  if (!isPathAllowed(args.path, allowedWritePaths, exactWrites)) {
    return { ok: false, error: `写入路径「${args.path}」超出当前并行任务允许的 writePaths（${allowedWritePaths.join(', ')}）。` };
  }
  const abs = resolveInsideWorktree(worktreePath, args.path);
  await mkdir(path.dirname(abs), { recursive: true });
  const isBinary = args.encoding === 'base64' && typeof args.contentBase64 === 'string';
  await writeFile(abs, isBinary ? decodeNativeChangePayload(args) : String(args.content ?? ''), isBinary ? undefined : 'utf8');
  filesModified.add(normalizeRelPath(args.path));
  tracer?.log('coding', 'info', 'tool_write', `Worktree 写入${isBinary ? '二进制资产' : '文件'}：${args.path}`);
  return { ok: true, path: args.path };
}

async function applyLineRangeEdit(abs, prev, args, { filesModified, tracer }) {
  const lines = prev.split(/\r?\n/u);
  const start = Number(args.startLine);
  const end = Math.min(lines.length, Number(args.endLine));
  if (start > lines.length) {
    return { ok: false, error: `startLine (${start}) 超出文件总行数 (${lines.length})。`, ...formatNumberedSnippet(prev, '', 80) };
  }
  const replacementLines = String(args.replacement ?? '').split(/\r?\n/u);
  const nextLines = [...lines.slice(0, start - 1), ...replacementLines, ...lines.slice(end)];
  await writeFile(abs, nextLines.join('\n'), 'utf8');
  filesModified.add(normalizeRelPath(args.path));
  tracer?.log('coding', 'info', 'tool_edit', `Worktree 按行修改文件：${args.path} (L${start}-L${end})`);
  return { ok: true, path: args.path, mode: 'line_range', replacedLines: [start, end] };
}

async function applyWorktreeEditFile(worktreePath, args, { allowedWritePaths, exactWrites, filesModified, tracer }) {
  if (!isPathAllowed(args.path, allowedWritePaths, exactWrites)) {
    return { ok: false, error: `编辑路径「${args.path}」超出当前并行任务允许的 writePaths（${allowedWritePaths.join(', ')}）。` };
  }
  const abs = resolveInsideWorktree(worktreePath, args.path);
  const prev = await readFile(abs, 'utf8');
  const target = String(args.target ?? '');
  if (target && prev.includes(target)) {
    await writeFile(abs, prev.replace(target, String(args.replacement ?? '')), 'utf8');
    filesModified.add(normalizeRelPath(args.path));
    tracer?.log('coding', 'info', 'tool_edit', `Worktree 局部修改文件：${args.path}`);
    return { ok: true, path: args.path, mode: 'exact' };
  }
  const start = Number(args.startLine);
  const end = Number(args.endLine);
  if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
    return applyLineRangeEdit(abs, prev, args, { filesModified, tracer });
  }
  return {
    ok: false,
    error: `未在 ${args.path} 中找到精确匹配的目标片段；可参考下方带行号片段重试，或改用 startLine/endLine 行号替换。`,
    ...formatNumberedSnippet(prev, target, 80),
  };
}

async function executeBrownfieldToolCall(name, args, state) {
  const { worktreePath, resolvedVerify, allowedWritePaths, exactWrites, filesModified, tracer } = state;
  if (name === 'list_files') {
    return { payload: { ok: true, entries: await listWorktreeFiles(worktreePath, args.dir || '.') }, done: false };
  }
  if (name === 'grep_search') {
    return { payload: await grepWorktreeFiles(worktreePath, { pattern: args.pattern, dir: args.dir || '.', maxMatches: args.maxMatches }), done: false };
  }
  if (name === 'read_file') {
    const abs = resolveInsideWorktree(worktreePath, args.path);
    const text = await readFile(abs, 'utf8');
    return {
      payload: { ok: true, path: args.path, ...sliceWorktreeFileContent(text, args.startLine, args.endLine) },
      done: false,
    };
  }
  if (name === 'write_file') {
    return { payload: await applyWorktreeWriteFile(worktreePath, args, { allowedWritePaths, exactWrites, filesModified, tracer }), done: false };
  }
  if (name === 'edit_file') {
    return { payload: await applyWorktreeEditFile(worktreePath, args, { allowedWritePaths, exactWrites, filesModified, tracer }), done: false };
  }
  if (name === 'run_tests') {
    const testRes = await runRepoVerifyCommand(worktreePath, resolvedVerify, {
      baseCommitSha: state.baseCommitSha,
      runSource: 'coding',
      signal: state.signal,
    });
    state.lastTestResult = testRes;
    tracer?.log(
      'coding',
      testRes.ok ? 'success' : 'warn',
      'brownfield_test',
      `目标仓库测试（${resolvedVerify}）${testRes.ok ? '通过' : `失败 (exit ${testRes.exitCode})`} · ${testRes.durationMs}ms`,
      `${testRes.stdout}\n${testRes.stderr}`.trim().slice(0, 3000),
    );
    return { payload: testRes, done: false };
  }
  if (name === 'finish') {
    state.finishedSummary = String(args.summary || '增量开发完成。');
    return { payload: { ok: true, summary: state.finishedSummary }, done: true };
  }
  return { payload: { ok: false, error: `未知工具：${name}` }, done: false };
}

function buildSyntheticSkippedTestResult(resolvedVerify, headCommitSha) {
  return {
    ok: false,
    skipped: true,
    actualExecuted: false,
    exitCode: null,
    command: resolvedVerify,
    durationMs: 0,
    stdout: '',
    stderr: 'skipFinalVerify 已启用，待集成后执行权威仓库测试。',
    commitSha: headCommitSha,
    executedAt: new Date().toISOString(),
  };
}

function recordCodingPrompt(tracer, turn, messages, res) {
  if (!tracer) return;
  const receipt = res.receipt || {};
  tracer.recordPrompt('coding', {
    role: 'coding',
    purpose: receipt.purpose || `brownfield_turn_${turn}`,
    model: receipt.model,
    messages,
    responsePreview: res.content || JSON.stringify(res.toolCalls || []),
    durationMs: receipt.durationMs,
    inputTokens: receipt.inputTokens,
    outputTokens: receipt.outputTokens,
  });
}

async function runToolBatch(toolCalls, turn, messages, toolState) {
  let done = false;
  for (const tc of toolCalls) {
    const name = tc.function?.name || tc.name;
    const args = parseToolCallArguments(tc);
    let resultPayload;
    try {
      const out = await executeBrownfieldToolCall(name, args, toolState);
      resultPayload = out.payload;
      if (out.done) done = true;
    } catch (error) {
      resultPayload = { ok: false, error: error?.message || String(error) };
    }
    messages.push({ role: 'tool', tool_call_id: tc.id || `call_${turn}_${name}`, name, content: JSON.stringify(resultPayload) });
  }
  return done;
}

const NATIVE_WORKER_PROMPT = [
  'Work on this assigned card in the isolated snapshot. Inspect only relevant files, edit source and tests directly, preserve existing assertions and unrelated work.',
  'Do not ask for confirmation. Do not start Unity, build a player, or run the full suite. The host verifies the integrated commit.',
  'Use a focused local check if available. Limit output to failures and relevant lines. Report changes and any unverified behavior briefly.',
].join(' ');

const NATIVE_BROWNFIELD_SYSTEM_PROMPT = [
  'Inspect this existing project and implement the incremental requirements directly in the current workspace.',
  'Preserve unrelated code and existing tests. Taskflow verifies imported UTF-8 source changes in a separate Git worktree.',
  'Execution rules: this is a non-interactive automated coding turn — NEVER stop to ask clarifying questions or wait for confirmation.',
  'Keep implementations concise, clean, and directly scoped to the specification: avoid bloated boilerplate, redundant wrapper classes, and lengthy comments.',
  'Directly edit/create the required source and test files, use the existing repository verification script (never spin up ad-hoc engine/project clones in temp directories; for intermediate tasks before tests exist, run a single fast compile/syntax check if supported), and avoid leaving compiled binary artifacts (.dll/.exe/.pdb) inside source directories.',
].join(' ');

async function invokeNativeBrownfieldAttempt({ llm, request, worktreePath, allowedWritePaths, exactWrites, allowBinaryAssets = false, taskId, owner, signal, tracer, receipts, attempt }) {
  const response = await llm.chat({
    role: 'coding',
    purpose: attempt === 1 ? 'brownfield_native_coding' : `brownfield_native_coding_retry_${attempt}`,
    messages: request,
    signal,
    nativeTask: {
      workspace: worktreePath,
      writePaths: allowedWritePaths,
      allowBinaryAssets,
      taskId, owner, reuseSession:llm.reuseSession===true,
      canWrite: file => isPathAllowed(file, allowedWritePaths, exactWrites),
      onActivity: ({ commands, files }) => tracer?.log('coding', 'info', 'native_activity',
        '原生 Agent 已执行 ' + commands + ' 条命令，编辑 ' + files.length + ' 个文件'),
    },
  });
  if (response.receipt) receipts.push(response.receipt);
  recordCodingPrompt(tracer, attempt, request, response);
  signal?.throwIfAborted();
  return response;
}

function nativeTaskIdentity(plan) {
  if (plan?.tasks?.length !== 1) return { taskId: 'coding', owner: null };
  const [task] = plan.tasks;
  return { taskId: task.id, owner: task.owner };
}

function checkSplitRequest(response) {
  if (!response.changes?.length && /^TASKFLOW_SPLIT\s/u.test(response.content))
    throw Object.assign(Error(response.content.slice(0,900)), { code:'taskflow_split' });
}

function validateNativeChangePaths(worktreePath, changes, allowedWritePaths, exact) {
  for (const file of changes) {
    const allowed = typeof exact === 'object' && exact ? exact.isAllowed(file.path,{action:file.deleted?'delete':'create'}) : isPathAllowed(file.path, allowedWritePaths, exact);
    if (!allowed) {
      throw new Error(file.deleted ? '原生删除超出当前任务写入范围。' : '原生变更超出当前任务写入范围。');
    }
    resolveInsideWorktree(worktreePath, file.path);
  }
}

async function applyNativeChanges(worktreePath, changes, allowedWritePaths, toolState, tracer) {
  validateNativeChangePaths(worktreePath, changes, allowedWritePaths,toolState.exactWrites);
  for (const file of changes) {
    if (file.deleted) {
      const abs = resolveInsideWorktree(worktreePath, file.path);
      if (existsSync(abs)) {
        await rm(abs, { force: true });
        toolState.filesModified.add(file.path);
        tracer?.log('coding', 'info', 'tool_delete', `Worktree 迁移清理旧文件：${file.path}`);
      }
      continue;
    }
    const output = await applyWorktreeWriteFile(worktreePath, file, toolState);
    if (!output.ok) throw new Error(output.error);
  }
}

export function shouldSkipZeroDiffRetry(response) {
  if (typeof response.content === 'string' && /^\[\s*\]$/u.test(response.content.trim())) return false;
  return response.receipt?.commands >= 2 || response.toolCommandsCount >= 2 || response.commandCount >= 2 ||
    (Array.isArray(response.commands) && response.commands.length >= 2) ||
    /(?:超出|不在).*写入范围|outside.*allowed.*write|writePaths|只读|无法修改目标文件/iu.test(response.content);
}

function cleanRepairExit(response) {
  const text = String(response?.content || '').trim();
  if (!text || /^\[\s*\]$/u.test(text)) return false;
  const reason = response.finishReason ?? response.receipt?.finishReason;
  return Array.isArray(response.changes) && !response.error && response.ok !== false
    && !['error','length','cancelled','aborted','timeout'].includes(reason);
}

function checkZeroDiffRetry(response, tracer) {
  if (!shouldSkipZeroDiffRetry(response)) return;
  const message = '原生 Agent 首轮探查后未在允许写入范围内产生变更，转交主管重新调度。';
  tracer?.log('coding', 'warn', 'native_zero_diff_skip_retry', message);
  throw new Error(message);
}

async function maybeHealUnityCompileErrors({ llm, baseRequest, worktreePath, allowedWritePaths, toolState, taskId, owner, signal, tracer, receipts }) {
  const touchedCs = [...toolState.filesModified].filter(f => /\.(?:cs|asmdef)$/iu.test(f));
  if (!touchedCs.length) return;
  const check = await fastCheckUnityCSharp({
    worktreePath,
    repoPath: toolState.repoPath || worktreePath,
    changedFiles: touchedCs,
    signal,
  });
  if (check.skipped || check.ok) return;
  tracer?.log(
    'coding',
    'warn',
    'unity_fast_compile_heal',
    `Roslyn 离线预检在 ${(check.durationMs / 1000).toFixed(1)}s 内捕获 ${check.errors.length} 处 C# 编译错误，立即触发 1 轮极速自愈（免等 Unity 批处理）。`,
  );
  const healRequest = [
    baseRequest[0],
    {
      role: 'user',
      content: `${String(baseRequest[1]?.content || '')}\n\n[Roslyn 编译预检自愈] 刚提交的 C# 改动在离线 Roslyn 编译检查中报以下错误，请在允许的 writePaths 内立即定点修复：\n${check.errorsText}`,
    },
  ];
  const healed = await invokeNativeBrownfieldAttempt({
    llm, request: healRequest, worktreePath, allowedWritePaths,
    exactWrites: toolState.exactWrites, allowBinaryAssets: Boolean(toolState.allowBinaryAssets),
    taskId, owner, signal, tracer, receipts, attempt: 3,
  });
  if (healed.changes?.length) {
    await applyNativeChanges(worktreePath, healed.changes, allowedWritePaths, toolState, tracer);
    toolState.finishedSummary = healed.content || toolState.finishedSummary;
  }
}

export async function runNativeBrownfield({ llm, messages, signal, tracer, receipts, toolState, taskId, owner }) {
  const { worktreePath, allowedWritePaths } = toolState;
  const baseRequest = [
    { role: 'system', content: toolState.hostVerification ? NATIVE_WORKER_PROMPT : NATIVE_BROWNFIELD_SYSTEM_PROMPT },
    messages[1],
  ];
  tracer?.log('coding', 'info', 'native_start', '启动原生 Agent · 独立工作区');
  let response = await invokeNativeBrownfieldAttempt({
    llm, request: baseRequest, worktreePath, allowedWritePaths, exactWrites:toolState.exactWrites, allowBinaryAssets: Boolean(toolState.allowBinaryAssets), taskId, owner, signal, tracer, receipts, attempt: 1,
  });
  checkSplitRequest(response);
  if (!response.changes?.length) {
    if (toolState.allowUnchanged && cleanRepairExit(response)) {
      toolState.finishedSummary = response.content;
      return;
    }
    checkZeroDiffRetry(response, tracer);
    tracer?.log('coding', 'warn', 'native_zero_diff_retry', '原生 Agent 首轮未产生文件变更，正在以强执行指令自动重试 1 次。');
    const retryRequest = [
      baseRequest[0],
      {
        role: 'user',
        content: `${String(messages[1]?.content || '')}\n\n[重要纠偏] 上一轮执行未产出任何工作区文件改动。请不要提问、不要等待确认、不要仅做只读探查，请立即在当前工作目录创建或修改目标代码与测试文件，按本轮系统指令验证。`,
      },
    ];
    response = await invokeNativeBrownfieldAttempt({
      llm, request: retryRequest, worktreePath, allowedWritePaths, exactWrites:toolState.exactWrites, allowBinaryAssets: Boolean(toolState.allowBinaryAssets), taskId, owner, signal, tracer, receipts, attempt: 2,
    });
  }
  checkSplitRequest(response);
  if (!response.changes?.length) throw new Error('原生 Agent 未产生可导入的文件变更。');
  await applyNativeChanges(worktreePath, response.changes, allowedWritePaths, toolState, tracer);
  toolState.finishedSummary = response.content;
  await maybeHealUnityCompileErrors({ llm, baseRequest, worktreePath, allowedWritePaths, toolState, taskId, owner, signal, tracer, receipts });
}

async function runBrownfieldToolLoop({ llm, messages, maxTurns, signal, tracer, receipts, toolState }) {
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (signal?.aborted) throw new Error('brownfield_aborted');
    const requestMessages = compactBrownfieldMessages(messages);
    const compacted = requestMessages !== messages;
    const res = await llm.chat({
      signal,
      role: 'coding',
      purpose: `brownfield_turn_${turn}`,
      tools: BROWNFIELD_TOOLS,
      maxOutputTokens: 4096,
      messages: requestMessages,
      _compacted: compacted,
    });
    if (res.receipt) receipts.push(res.receipt);
    recordCodingPrompt(tracer, turn, requestMessages, res);

    const toolCalls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
    messages.push({ role: 'assistant', content: res.content || '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    if (!toolCalls.length) {
      toolState.finishedSummary = res.content || 'Coding agent concluded without additional tool calls.';
      break;
    }
    if (await runToolBatch(toolCalls, turn, messages, toolState)) break;
  }
}

async function finalizeBrownfieldStep({ worktree, runId, resolvedVerify, verifyCommand, skipFinalVerify, toolState, inspection, receipts, tracer, signal }) {
  const checkpoint = await createCheckpoint({
    worktreePath: worktree.worktreePath,
    runId,
    nodeId: 'coding',
    message: `feat(brownfield): incremental update for ${runId}`,
    paths: toolState.filesModified.size ? [...toolState.filesModified] : null,
  });
  const diff = await diffSinceCommit({ worktreePath: worktree.worktreePath, baseCommitSha: worktree.baseCommitSha });
  const testResult = skipFinalVerify
    ? (toolState.lastTestResult || buildSyntheticSkippedTestResult(resolvedVerify, diff.headCommitSha))
    : await runRepoVerifyCommand(worktree.worktreePath, resolvedVerify, {
      baseCommitSha: worktree.baseCommitSha,
      runSource: 'coding', repoPath:inspection.repoPath, tracer,
      signal,
    });

  tracer?.registerArtifact({
    nodeId: 'coding',
    name: 'brownfield-diff.patch',
    title: '存量仓库增量修改 Git Diff 补丁',
    stageId: 'export',
    kind: 'code',
    content: diff.patch || '# No diff generated\n',
  });

  return {
    ok: Boolean(testResult.ok),
    summary: toolState.finishedSummary || `Worktree 增量修改完成（${diff.changedFiles.length} 个文件变更）`,
    inspection,
    worktreePath: worktree.worktreePath,
    branchName: worktree.branchName,
    baseCommitSha: worktree.baseCommitSha,
    headCommitSha: diff.headCommitSha,
    verifyCommand: resolvedVerify || null,
    verifyCommandOverride: verifyCommand ? String(verifyCommand).trim() : null,
    checkpoint,
    diff,
    testResult,
    filesModified: [...toolState.filesModified],
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

async function prepareBrownfieldWorktree({ repoPath, sourceCommit, worktreesRoot, runId, existingWorktree, verifyCommand, tracer }) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: sourceCommit || undefined });
  const resolvedVerify = verifyCommand || inspection.testCommands[0]?.command || '';
  tracer?.log(
    'coding',
    'info',
    'brownfield_inspect',
    `已盘点目标 Git 仓库（${inspection.techStack}）：分支 ${inspection.defaultBranch} · 基线提交 ${inspection.sourceCommit.slice(0, 10)} · 共 ${inspection.existingPaths.length} 个跟踪文件。`,
  );
  const worktree = existingWorktree || await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId,
    baseCommit: inspection.sourceCommit,
  });
  const manifest = await readProjectManifest(inspection.repoPath);
  const repositoryProfile = { engine: inspection.existingPaths.some(file => /\.uproject$/iu.test(file)) ? 'unreal' : inspection.techStack };
  const mounts = await resolveEffectiveExternalAssets({ manifest, repositoryProfile });
  await mountExternalAssets(worktree.worktreePath, mounts);
  tracer?.log(
    'coding',
    'success',
    'worktree_ready',
    `已拉出隔离 Git Worktree：分支 ${worktree.branchName}（宿主仓库主分支零污染）。`,
    worktree.worktreePath,
  );
  return { inspection, resolvedVerify, worktree };
}

function nativeWorkerCard(llm,skipFinalVerify,taskPlan) {
  return llm.nativeAgent && skipFinalVerify && taskPlan?.tasks?.length===1 ? taskPlan.tasks[0] : null;
}

/**
 * Incremental development engine for an existing local Git repository (Contract C.2).
 * Runs inside an isolated Git Worktree so the host repository's working tree and
 * current branch remain completely untouched.
 * @param {any} [rawOptions]
 */
export function shouldAllowBinaryAssetsForStep(rawOptions = {}) {
  if (rawOptions?.allowBinaryAssets !== undefined) return Boolean(rawOptions.allowBinaryAssets);
  return Array.isArray(rawOptions?.allowedWritePaths)
    && rawOptions.allowedWritePaths.some(p => isAllowedBinaryAssetPath(p));
}

function normalizeDeliveryStepOptions(rawOptions) {
  return {
    sourceCommit: null, spec: null, taskPlan: null, verifyCommand: null,
    maxTurns: 16, allowedWritePaths: null,
    existingWorktree: null, skipFinalVerify: false, tracer: null,
    ...(rawOptions || {}),
    allowBinaryAssets: shouldAllowBinaryAssetsForStep(rawOptions),
  };
}

export async function runBrownfieldDeliveryStep(rawOptions = {}) {
  const {
    llm, repoPath, requirements, worktreesRoot, runId, signal,
    sourceCommit, spec, taskPlan, verifyCommand,
    maxTurns, allowedWritePaths, allowBinaryAssets, scopeInventory,
    existingWorktree, skipFinalVerify, tracer,
  } = normalizeDeliveryStepOptions(rawOptions);
  const { inspection, resolvedVerify, worktree } = await prepareBrownfieldWorktree({
    repoPath,
    sourceCommit,
    worktreesRoot,
    runId,
    existingWorktree,
    verifyCommand,
    tracer,
  });

  const receipts = [];
  const toolState = {
    repoPath: inspection.repoPath,
    worktreePath: worktree.worktreePath,
    baseCommitSha: worktree.baseCommitSha,
    resolvedVerify,
    allowedWritePaths,
    allowBinaryAssets,
    filesModified: new Set(),
    tracer,
    lastTestResult: null,
    exactWrites:workerWriteScope(scopeInventory || inspection,taskPlan?.tasks?.[0],allowedWritePaths) ?? (taskPlan?.tasks?.[0]?.exactWrites===true),
    hostVerification: skipFinalVerify,
    allowUnchanged: skipFinalVerify && rawOptions.isRepairPass === true,
    signal,
    finishedSummary: '',
  };
  const worker=nativeWorkerCard(llm,skipFinalVerify,taskPlan);
  const messages = buildBrownfieldMessages({ requirements, inspection, worktree, resolvedVerify, allowedWritePaths, spec, taskPlan, worker });
  appendUnityScope(messages,toolState,taskPlan);
  if (llm.nativeAgent) {
    const { taskId, owner } = nativeTaskIdentity(taskPlan);
    await runNativeBrownfield({ llm, messages, signal, tracer, receipts, toolState, taskId, owner });
  } else {
    await runBrownfieldToolLoop({ llm, messages, maxTurns, signal, tracer, receipts, toolState });
  }
  if (skipFinalVerify && !toolState.filesModified.size && /^TASKFLOW_SPLIT\s/u.test(toolState.finishedSummary)) {
    throw Object.assign(Error(toolState.finishedSummary.slice(0,900)), { code:'taskflow_split' });
  }
  return finalizeBrownfieldStep({ worktree, runId, resolvedVerify, verifyCommand, skipFinalVerify, toolState, inspection, receipts, tracer, signal });
}

function appendUnityScope(messages,toolState,taskPlan) {
  if (typeof toolState.exactWrites === 'object') {
    const scope = toolState.exactWrites;
    const companions = [...scope.exactMetaAllowlist,...scope.dirMetaAllowlist];
    messages.push({role:'user',content:'新建 Unity 资源可同步创建配套 .meta，已有 .meta 仅允许显式授权。分配给本任务的配套路径 '+JSON.stringify(companions)+'。不得创建其他任务负责的 '+JSON.stringify(taskPlan?.tasks?.[0]?.excludedMetaPaths || [])});
  }
}

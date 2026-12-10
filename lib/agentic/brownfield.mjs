import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createCheckpoint,
  diffSinceCommit,
  inspectLocalGitRepo,
  provisionWorktree,
  resolveInsideWorktree,
} from '../runtime/git-worktree.mjs';
import { summarizeReceipts } from './llm.mjs';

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
      description: 'Read a UTF-8 source file inside the isolated Git worktree.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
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

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv', '.next']);

function normalizeRelPath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\/+$/u, '');
}

function isPathAllowed(candidatePath, allowedWritePaths) {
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

export async function grepWorktreeFiles(worktreePath, { pattern, dir = '.', maxMatches = 40 } = {}) {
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

const VERIFY_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'NODE_ENV', 'CI',
];

function repoVerifyEnv() {
  const env = {};
  for (const key of VERIFY_ENV_KEYS) {
    if (process.env[key] !== undefined && !/KEY|TOKEN|SECRET|PASS|CRED|AUTH|LLM_/iu.test(key)) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function resolveRepoVerifyCommand(cmd) {
  const isWin = process.platform === 'win32';
  const npmBin = isWin ? 'npm.cmd' : 'npm';
  const npmRun = /^npm\s+run\s+([A-Za-z0-9:_-]+)$/u.exec(cmd);
  if (npmRun) return { executable: npmBin, args: ['run', npmRun[1]], shell: isWin };
  if (cmd.startsWith('node ')) {
    const tokens = cmd.slice(5).match(/"[^"]*"|'[^']*'|[^\s"']+/gu) ?? [];
    return { executable: process.execPath, args: tokens.map(token => token.replace(/^(['"])(.*)\1$/su, '$2')) };
  }
  if (/^pytest(?:\s|$)/u.test(cmd)) return { executable: 'pytest', args: cmd.split(/\s+/u).slice(1) };
  if (/^python3? -m pytest$/u.test(cmd)) return { executable: cmd.split(' ')[0], args: ['-m', 'pytest'] };
  if (cmd === 'go test ./...') return { executable: 'go', args: ['test', './...'] };
  if (cmd === 'go test') return { executable: 'go', args: ['test'] };
  if (cmd === 'cargo test') return { executable: 'cargo', args: ['test'] };
  if (cmd === 'mvn test') return { executable: isWin ? 'mvn.cmd' : 'mvn', args: ['test'], shell: isWin };
  return { executable: npmBin, args: ['test'], shell: isWin };
}

function parseTestSummary(stdout, stderr) {
  const output = [stdout, stderr].join('\n').replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, '');
  const tap = {};
  for (const [, label, count] of output.matchAll(/^# (pass|fail|skipped)[ \t]+(\d+)[ \t\r]*$/gmu)) {
    tap[label] = Number(count);
  }
  if (tap.pass !== undefined && tap.fail !== undefined) {
    return { passed: tap.pass, failed: tap.fail, skipped: tap.skipped ?? 0 };
  }
  const summary = output.split(/\r?\n/u).findLast(line =>
    /^Tests:\s.*\d+ (?:passed|failed|skipped)\b/u.test(line)
    || /^\s*(?:=+\s*)?\d+ (?:passed|failed|skipped|deselected|errors?).* in \d/u.test(line));
  if (!summary) return null;
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const [, count, label] of summary.matchAll(/(\d+) (passed|failed|skipped|errors?)\b/gu)) {
    counts[label.startsWith('error') ? 'failed' : label] += Number(count);
  }
  return counts;
}

function repoVerifyResult({ cmd, startedAt, exitCode, stdout = '', stderr = '', ok }) {
  return {
    ok,
    exitCode,
    command: cmd,
    durationMs: Date.now() - startedAt,
    sandboxed: false,
    envIsolated: true,
    parsedCounts: parseTestSummary(stdout, stderr),
    stdout: stdout.slice(0, 12_000),
    stderr: stderr.slice(0, 4000),
  };
}

export async function runRepoVerifyCommand(worktreePath, verifyCommand, timeoutMs = 120_000) {
  const cmd = String(verifyCommand || 'npm test').trim();
  const { executable, args, shell = false } = resolveRepoVerifyCommand(cmd);
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(executable, args, {
      cwd: worktreePath,
      env: repoVerifyEnv(),
      encoding: 'utf8',
      windowsHide: true,
      shell,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    return repoVerifyResult({ cmd, startedAt, exitCode: 0, stdout, stderr, ok: true });
  } catch (error) {
    return repoVerifyResult({
      cmd, startedAt, exitCode: Number.isInteger(error?.code) ? error.code : 1,
      stdout: error?.stdout, stderr: error?.stderr || error?.message, ok: false,
    });
  }
}

async function listWorktreeFiles(worktreePath, relDir = '.') {
  const absDir = resolveInsideWorktree(worktreePath, relDir || '.');
  const entries = await readdir(absDir, { withFileTypes: true });
  return entries
    .filter(e => e.name !== '.git' && e.name !== 'node_modules')
    .map(e => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' }));
}

async function executeBrownfieldWrite(name, args, ctx) {
  const { worktreePath, filesModified, allowedWritePaths, tracer } = ctx;
  if (!isPathAllowed(args.path, allowedWritePaths)) {
    const action = name === 'write_file' ? '写入' : '编辑';
    return { ok: false, error: `${action}路径「${args.path}」超出当前并行任务允许的 writePaths（${allowedWritePaths.join(', ')}）。` };
  }
  if (name === 'edit_file') return editBrownfieldFile(args, ctx);
  const abs = resolveInsideWorktree(worktreePath, args.path);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, String(args.content ?? ''), 'utf8');
  filesModified.add(normalizeRelPath(args.path));
  tracer?.log('coding', 'info', 'tool_write', `Worktree 写入文件：${args.path}`);
  return { ok: true, path: args.path };
}

async function editBrownfieldFile(args, { worktreePath, filesModified, tracer }) {
  const abs = resolveInsideWorktree(worktreePath, args.path);
  const prev = await readFile(abs, 'utf8');
  const target = String(args.target ?? '');
  const hasLineRange = Number.isInteger(Number(args.startLine)) && Number.isInteger(Number(args.endLine))
    && Number(args.startLine) >= 1 && Number(args.endLine) >= Number(args.startLine);
  if (target && prev.includes(target)) {
    const next = prev.replace(target, String(args.replacement ?? ''));
    await writeFile(abs, next, 'utf8');
    filesModified.add(normalizeRelPath(args.path));
    tracer?.log('coding', 'info', 'tool_edit', `Worktree 局部修改文件：${args.path}`);
    return { ok: true, path: args.path, mode: 'exact' };
  } else if (hasLineRange) {
    const lines = prev.split(/\r?\n/u);
    const s = Number(args.startLine);
    const e = Math.min(lines.length, Number(args.endLine));
    if (s > lines.length) {
      return {
        ok: false,
        error: `startLine (${s}) 超出文件总行数 (${lines.length})。`,
        ...formatNumberedSnippet(prev, '', 80),
      };
    } else {
      const replacementLines = String(args.replacement ?? '').split(/\r?\n/u);
      const nextLines = [...lines.slice(0, s - 1), ...replacementLines, ...lines.slice(e)];
      await writeFile(abs, nextLines.join('\n'), 'utf8');
      filesModified.add(normalizeRelPath(args.path));
      tracer?.log('coding', 'info', 'tool_edit', `Worktree 按行修改文件：${args.path} (L${s}-L${e})`);
      return { ok: true, path: args.path, mode: 'line_range', replacedLines: [s, e] };
    }
  } else {
    return {
      ok: false,
      error: `未在 ${args.path} 中找到精确匹配的目标片段；可参考下方带行号片段重试，或改用 startLine/endLine 行号替换。`,
      ...formatNumberedSnippet(prev, target, 80),
    };
  }
}

async function verifyForCodingTool(ctx) {
  const { worktreePath, resolvedVerify, tracer } = ctx;
  const lastTestResult = await runRepoVerifyCommand(worktreePath, resolvedVerify);
  tracer?.log(
    'coding',
    lastTestResult.ok ? 'success' : 'warn',
    'brownfield_test',
    `目标仓库测试（${resolvedVerify}）${lastTestResult.ok ? '通过' : `失败 (exit ${lastTestResult.exitCode})`} · ${lastTestResult.durationMs}ms`,
    `${lastTestResult.stdout}\n${lastTestResult.stderr}`.trim().slice(0, 3000),
  );
  ctx.lastTestResult = lastTestResult;
  return lastTestResult;
}

async function executeBrownfieldTool(name, args, ctx) {
  const { worktreePath } = ctx;
  let resultPayload;
  try {
    if (name === 'list_files') {
      resultPayload = { ok: true, entries: await listWorktreeFiles(worktreePath, args.dir || '.') };
    } else if (name === 'grep_search') {
      resultPayload = await grepWorktreeFiles(worktreePath, {
        pattern: args.pattern,
        dir: args.dir || '.',
        maxMatches: args.maxMatches,
      });
    } else if (name === 'read_file') {
      const abs = resolveInsideWorktree(worktreePath, args.path);
      const text = await readFile(abs, 'utf8');
      resultPayload = { ok: true, path: args.path, content: text.slice(0, 30_000) };
    } else if (name === 'write_file' || name === 'edit_file') {
      resultPayload = await executeBrownfieldWrite(name, args, ctx);
    } else if (name === 'run_tests') {
      resultPayload = await verifyForCodingTool(ctx);
    } else if (name === 'finish') {
      ctx.finishedSummary = String(args.summary || '增量开发完成。');
      resultPayload = { ok: true, summary: ctx.finishedSummary };
    } else {
      resultPayload = { ok: false, error: `未知工具：${name}` };
    }
  } catch (error) {
    resultPayload = { ok: false, error: error?.message || String(error) };
  }
  return resultPayload;
}

function buildBrownfieldMessages({ requirements, inspection, worktree, resolvedVerify, allowedWritePaths, spec, taskPlan }) {
  return [
    {
      role: 'system',
      content: [
        'You are an incremental Software Engineering Coding Agent operating inside an isolated Git Worktree of an EXISTING repository.',
        '- Inspect existing code with `list_files`, `grep_search`, and `read_file` before editing.',
        '- Prefer minimal, surgical edits via `edit_file` (supporting exact `target` or 1-based `startLine`/`endLine` fallback) or `write_file` for new modules/tests.',
        '- Run `run_tests` to verify the repository test suite passes before calling `finish`.',
        ...(Array.isArray(allowedWritePaths) && allowedWritePaths.length
          ? [`- STRICT WRITE SCOPE: You may ONLY write/edit files under: ${allowedWritePaths.join(', ')}.`]
          : []),
        '- Never attempt to modify `.git` or access files outside the worktree.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        incrementalRequirements: requirements,
        targetRepo: {
          techStack: inspection.techStack,
          defaultBranch: inspection.defaultBranch,
          baseCommitSha: worktree.baseCommitSha,
          existingPaths: inspection.existingPaths.slice(0, 120),
          entryPoints: inspection.entryPoints,
          verifyCommand: resolvedVerify,
        },
        ...(Array.isArray(allowedWritePaths) && allowedWritePaths.length ? { allowedWritePaths } : {}),
        ...(spec ? { specSummary: { title: spec.title, summary: spec.summary } } : {}),
        ...(taskPlan?.tasks ? { tasks: taskPlan.tasks.map(t => ({ id: t.id, title: t.title, writePaths: t.writePaths })) } : {}),
      }, null, 2),
    },
  ];
}

function readBrownfieldToolCall(tc) {
  const name = tc.function?.name || tc.name;
  let args = {};
  try {
    args = typeof tc.function?.arguments === 'string'
      ? JSON.parse(tc.function.arguments)
      : (tc.arguments || tc.function?.arguments || {});
  } catch {
    args = {};
  }
  return { name, args };
}

async function requestBrownfieldTurn({ llm, signal, tracer, messages, turn }) {
  const res = await llm.chat({
    signal,
    role: 'coding',
    purpose: `brownfield_turn_${turn}`,
    tools: BROWNFIELD_TOOLS,
    maxOutputTokens: 4096,
    messages,
  });
  tracer?.recordPrompt('coding', {
    role: 'coding',
    purpose: `brownfield_turn_${turn}`,
    model: res.receipt?.model,
    messages,
    responsePreview: res.content || JSON.stringify(res.toolCalls || []),
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });
  return res;
}

async function runBrownfieldToolLoop({ llm, messages, maxTurns, signal, tracer, toolContext }) {
  const receipts = [];
  let finishedSummary = '';
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (signal?.aborted) throw new Error('brownfield_aborted');
    const res = await requestBrownfieldTurn({ llm, signal, tracer, messages, turn });
    if (res.receipt) receipts.push(res.receipt);
    const toolCalls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
    messages.push({
      role: 'assistant',
      content: res.content || '',
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    });

    if (!toolCalls.length) {
      finishedSummary = res.content || 'Coding agent concluded without additional tool calls.';
      break;
    }

    for (const tc of toolCalls) {
      const { name, args } = readBrownfieldToolCall(tc);
      const resultPayload = await executeBrownfieldTool(name, args, toolContext);

      messages.push({
        role: 'tool',
        tool_call_id: tc.id || `call_${turn}_${name}`,
        name,
        content: JSON.stringify(resultPayload),
      });
    }
    if (toolContext.finishedSummary) break;
  }

  return { receipts, finishedSummary: toolContext.finishedSummary || finishedSummary };
}

/**
 * Incremental development engine for an existing local Git repository (Contract C.2).
 * Runs inside an isolated Git Worktree so the host repository's working tree and
 * current branch remain completely untouched.
 */
export async function runBrownfieldDeliveryStep({
  llm,
  repoPath,
  sourceCommit = null,
  requirements,
  spec = null,
  taskPlan = null,
  worktreesRoot,
  runId,
  verifyCommand = null,
  maxTurns = 16,
  allowedWritePaths = null,
  existingWorktree = null,
  skipFinalVerify = false,
  tracer = null,
  signal,
} = {}) {
  return executeBrownfieldDelivery({
    llm, repoPath, sourceCommit, requirements, spec, taskPlan, worktreesRoot, runId, verifyCommand,
    maxTurns, allowedWritePaths, existingWorktree, skipFinalVerify, tracer, signal,
  });
}

async function executeBrownfieldDelivery({
  llm, repoPath, sourceCommit, requirements, spec, taskPlan, worktreesRoot, runId, verifyCommand,
  maxTurns, allowedWritePaths, existingWorktree, skipFinalVerify, tracer, signal,
}) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: sourceCommit || undefined });
  const resolvedVerify = verifyCommand
    || inspection.testCommands[0]?.command
    || 'npm test';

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

  tracer?.log(
    'coding',
    'success',
    'worktree_ready',
    `已拉出隔离 Git Worktree：分支 ${worktree.branchName}（宿主仓库主分支零污染）。`,
    worktree.worktreePath,
  );

  const filesModified = new Set();
  const toolContext = { worktreePath: worktree.worktreePath, filesModified, allowedWritePaths, tracer, resolvedVerify };
  const messages = buildBrownfieldMessages({ requirements, inspection, worktree, resolvedVerify, allowedWritePaths, spec, taskPlan });
  const { receipts, finishedSummary } = await runBrownfieldToolLoop({ llm, messages, maxTurns, signal, tracer, toolContext });

  // Always run authoritative verification test pass after tool loop ends (unless caller runs post-merge integration verify)
  const testResult = skipFinalVerify
    ? (toolContext.lastTestResult || { ok: true, exitCode: 0, command: resolvedVerify, durationMs: 0, stdout: '', stderr: '' })
    : await runRepoVerifyCommand(worktree.worktreePath, resolvedVerify);
  const checkpoint = await createCheckpoint({
    worktreePath: worktree.worktreePath,
    runId,
    nodeId: 'coding',
    message: `feat(brownfield): incremental update for ${runId}`,
  });
  const diff = await diffSinceCommit({
    worktreePath: worktree.worktreePath,
    baseCommitSha: worktree.baseCommitSha,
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
    summary: finishedSummary || `Worktree 增量修改完成（${diff.changedFiles.length} 个文件变更）`,
    inspection,
    worktreePath: worktree.worktreePath,
    branchName: worktree.branchName,
    baseCommitSha: worktree.baseCommitSha,
    headCommitSha: diff.headCommitSha,
    checkpoint,
    diff,
    testResult,
    filesModified: [...filesModified],
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

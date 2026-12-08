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

export async function runRepoVerifyCommand(worktreePath, verifyCommand, timeoutMs = 90_000) {
  const cmd = String(verifyCommand || 'npm test').trim();
  const isWin = process.platform === 'win32';
  const npmBin = isWin ? 'npm.cmd' : 'npm';
  let executable = npmBin;
  let args = ['test'];
  let useShell = isWin;

  const npmRunMatch = /^npm\s+run\s+([A-Za-z0-9:_-]+)$/u.exec(cmd);
  if (cmd === 'npm test') {
    executable = npmBin;
    args = ['test'];
    useShell = isWin;
  } else if (npmRunMatch) {
    executable = npmBin;
    args = ['run', npmRunMatch[1]];
    useShell = isWin;
  } else if (cmd.startsWith('node ')) {
    const tokens = cmd.split(/\s+/u).slice(1).filter(Boolean);
    executable = process.execPath;
    args = tokens;
    useShell = false;
  } else if (cmd === 'pytest' || cmd.startsWith('pytest ')) {
    executable = 'pytest';
    args = cmd.split(/\s+/u).slice(1).filter(Boolean);
    useShell = false;
  } else if (cmd === 'python -m pytest' || cmd === 'python3 -m pytest') {
    executable = cmd.startsWith('python3') ? 'python3' : 'python';
    args = ['-m', 'pytest'];
    useShell = false;
  } else if (cmd === 'go test ./...' || cmd === 'go test') {
    executable = 'go';
    args = cmd === 'go test' ? ['test'] : ['test', './...'];
    useShell = false;
  } else if (cmd === 'cargo test') {
    executable = 'cargo';
    args = ['test'];
    useShell = false;
  } else if (cmd === 'mvn test') {
    executable = isWin ? 'mvn.cmd' : 'mvn';
    args = ['test'];
    useShell = isWin;
  } else {
    executable = npmBin;
    args = ['test'];
    useShell = isWin;
  }

  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(executable, args, {
      cwd: worktreePath,
      encoding: 'utf8',
      windowsHide: true,
      shell: useShell,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    return {
      ok: true,
      exitCode: 0,
      command: cmd,
      durationMs: Date.now() - startedAt,
      stdout: String(stdout ?? '').slice(0, 12_000),
      stderr: String(stderr ?? '').slice(0, 4000),
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: Number.isInteger(error?.code) ? error.code : 1,
      command: cmd,
      durationMs: Date.now() - startedAt,
      stdout: String(error?.stdout ?? '').slice(0, 12_000),
      stderr: String(error?.stderr ?? error?.message ?? 'test command failed').slice(0, 4000),
    };
  }
}

async function listWorktreeFiles(worktreePath, relDir = '.') {
  const absDir = resolveInsideWorktree(worktreePath, relDir || '.');
  const entries = await readdir(absDir, { withFileTypes: true });
  return entries
    .filter(e => e.name !== '.git' && e.name !== 'node_modules')
    .map(e => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' }));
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

  const receipts = [];
  const filesModified = new Set();
  let lastTestResult = null;
  let finishedSummary = '';

  const messages = [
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

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (signal?.aborted) throw new Error('brownfield_aborted');
    const res = await llm.chat({
      signal,
      role: 'coding',
      purpose: `brownfield_turn_${turn}`,
      tools: BROWNFIELD_TOOLS,
      maxOutputTokens: 4096,
      messages,
    });
    if (res.receipt) receipts.push(res.receipt);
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

    let done = false;
    for (const tc of toolCalls) {
      const name = tc.function?.name || tc.name;
      let args = {};
      try {
        args = typeof tc.function?.arguments === 'string'
          ? JSON.parse(tc.function.arguments)
          : (tc.arguments || tc.function?.arguments || {});
      } catch {
        args = {};
      }
      let resultPayload;
      try {
        if (name === 'list_files') {
          resultPayload = { ok: true, entries: await listWorktreeFiles(worktree.worktreePath, args.dir || '.') };
        } else if (name === 'grep_search') {
          resultPayload = await grepWorktreeFiles(worktree.worktreePath, {
            pattern: args.pattern,
            dir: args.dir || '.',
            maxMatches: args.maxMatches,
          });
        } else if (name === 'read_file') {
          const abs = resolveInsideWorktree(worktree.worktreePath, args.path);
          const text = await readFile(abs, 'utf8');
          resultPayload = { ok: true, path: args.path, content: text.slice(0, 30_000) };
        } else if (name === 'write_file') {
          if (!isPathAllowed(args.path, allowedWritePaths)) {
            resultPayload = {
              ok: false,
              error: `写入路径「${args.path}」超出当前并行任务允许的 writePaths（${allowedWritePaths.join(', ')}）。`,
            };
          } else {
            const abs = resolveInsideWorktree(worktree.worktreePath, args.path);
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, String(args.content ?? ''), 'utf8');
            filesModified.add(normalizeRelPath(args.path));
            tracer?.log('coding', 'info', 'tool_write', `Worktree 写入文件：${args.path}`);
            resultPayload = { ok: true, path: args.path };
          }
        } else if (name === 'edit_file') {
          if (!isPathAllowed(args.path, allowedWritePaths)) {
            resultPayload = {
              ok: false,
              error: `编辑路径「${args.path}」超出当前并行任务允许的 writePaths（${allowedWritePaths.join(', ')}）。`,
            };
          } else {
            const abs = resolveInsideWorktree(worktree.worktreePath, args.path);
            const prev = await readFile(abs, 'utf8');
            const target = String(args.target ?? '');
            const hasLineRange = Number.isInteger(Number(args.startLine)) && Number.isInteger(Number(args.endLine))
              && Number(args.startLine) >= 1 && Number(args.endLine) >= Number(args.startLine);
            if (target && prev.includes(target)) {
              const next = prev.replace(target, String(args.replacement ?? ''));
              await writeFile(abs, next, 'utf8');
              filesModified.add(normalizeRelPath(args.path));
              tracer?.log('coding', 'info', 'tool_edit', `Worktree 局部修改文件：${args.path}`);
              resultPayload = { ok: true, path: args.path, mode: 'exact' };
            } else if (hasLineRange) {
              const lines = prev.split(/\r?\n/u);
              const s = Number(args.startLine);
              const e = Math.min(lines.length, Number(args.endLine));
              if (s > lines.length) {
                resultPayload = {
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
                resultPayload = { ok: true, path: args.path, mode: 'line_range', replacedLines: [s, e] };
              }
            } else {
              resultPayload = {
                ok: false,
                error: `未在 ${args.path} 中找到精确匹配的目标片段；可参考下方带行号片段重试，或改用 startLine/endLine 行号替换。`,
                ...formatNumberedSnippet(prev, target, 80),
              };
            }
          }
        } else if (name === 'run_tests') {
          lastTestResult = await runRepoVerifyCommand(worktree.worktreePath, resolvedVerify);
          tracer?.log(
            'coding',
            lastTestResult.ok ? 'success' : 'warn',
            'brownfield_test',
            `目标仓库测试（${resolvedVerify}）${lastTestResult.ok ? '通过' : `失败 (exit ${lastTestResult.exitCode})`} · ${lastTestResult.durationMs}ms`,
            `${lastTestResult.stdout}\n${lastTestResult.stderr}`.trim().slice(0, 3000),
          );
          resultPayload = lastTestResult;
        } else if (name === 'finish') {
          finishedSummary = String(args.summary || '增量开发完成。');
          resultPayload = { ok: true, summary: finishedSummary };
          done = true;
        } else {
          resultPayload = { ok: false, error: `未知工具：${name}` };
        }
      } catch (error) {
        resultPayload = { ok: false, error: error?.message || String(error) };
      }

      messages.push({
        role: 'tool',
        tool_call_id: tc.id || `call_${turn}_${name}`,
        name,
        content: JSON.stringify(resultPayload),
      });
    }
    if (done) break;
  }

  // Always run authoritative verification test pass after tool loop ends (unless caller runs post-merge integration verify)
  const testResult = skipFinalVerify
    ? (lastTestResult || { ok: true, exitCode: 0, command: resolvedVerify, durationMs: 0, stdout: '', stderr: '' })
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

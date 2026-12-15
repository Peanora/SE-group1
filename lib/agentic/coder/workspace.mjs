import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { validateProjectFiles } from '../../runtime/project-files.mjs';
import { getWebShellFiles } from '../../runtime/web-delivery.mjs';
import { CONTEXT_BUDGETS, clipTextHeadTail, estimateMessagesTokens } from '../context-budget.mjs';

const SHA1 = /^[a-f0-9]{40}$/u;
export const TEST_FILE_PATTERN = /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u;
const PROTECTED_SHELL_PATHS = new Set(['package.json', 'package-lock.json', 'server.mjs', 'START-HERE.md', '.env.example', '.gitignore']);
const MAX_TOOL_OUTPUT_CHARS = 8000;
const digest = value => createHash('sha256').update(value).digest('hex');

export function computeSourceHash(files, policy = null) {
  return digest(JSON.stringify(validateProjectFiles(files, policy)));
}

export function scrubHostPaths(text, workspace) {
  if (typeof text !== 'string' || !text) return '';
  let cleaned = text;
  if (workspace) {
    const posix = workspace.replace(/\\/gu, '/');
    const escapedWin = workspace.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const escapedPosix = posix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    cleaned = cleaned.replace(new RegExp(`file:///${escapedPosix}/?`, 'giu'), '');
    cleaned = cleaned.replace(new RegExp(`${escapedWin}[\\\\/]?`, 'giu'), '');
    cleaned = cleaned.replace(new RegExp(`${escapedPosix}/?`, 'giu'), '');
  }
  cleaned = cleaned.replace(/[A-Za-z]:\\[^\s"'`)]+/gu, '<host-path>');
  cleaned = cleaned.replace(/file:\/\/\/[A-Za-z]:\/[^\s"'`)]+/gu, '<host-url>');
  return cleaned.length > MAX_TOOL_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...(truncated)`
    : cleaned;
}

export function validateFilePathForTool(rawPath, filePolicy = null) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, error: 'path must be a non-empty relative POSIX path.' };
  }
  const normalized = rawPath.trim().replace(/^\/+/u, '');
  const protectedSet = filePolicy?.protectedPaths ? new Set(filePolicy.protectedPaths) : PROTECTED_SHELL_PATHS;
  const isProtectedPrefix = normalized.startsWith('.platform/') || normalized.startsWith('.git/')
    || (!filePolicy && normalized.startsWith('runtime/'));
  if (protectedSet.has(normalized) || isProtectedPrefix) {
    return { ok: false, error: `Path "${normalized}" is platform-owned and read-only.` };
  }
  if (!filePolicy && normalized.startsWith('tests/') && /\.test\.[cm]?js$/u.test(normalized) && !TEST_FILE_PATTERN.test(normalized)) {
    return { ok: false, error: 'Test files under tests/ must match tests/<name>.test.mjs.' };
  }
  return { ok: true, path: normalized };
}

function compactToolCall(call) {
  const body = call?.function?.arguments;
  if (typeof body !== 'string' || body.length < 600 || !['write_file', 'edit_file', 'probe_browser'].includes(call.function.name)) return call;
  let file;
  try { file = JSON.parse(body).path; } catch { return call; }
  if (call.function.name === 'probe_browser') {
    const brief = { omitted: 'Earlier probe steps (' + body.length + ' chars). Refer to the newest observation.' };
    return { ...call, function: { ...call.function, arguments: JSON.stringify(brief) } };
  }
  const brief = { path: file, omitted: 'Earlier change (' + body.length + ' chars). Read the current file before editing.' };
  return { ...call, function: { ...call.function, arguments: JSON.stringify(brief) } };
}

function browserFailure(record, clip) {
  const step = Array.isArray(record.steps) ? record.steps.find(s => s?.ok === false) : null;
  const http = record.failedRequests?.[0];
  return {
    step: step ? [step.index, step.action, clip(step.target), clip(step.error)] : undefined,
    http: http && (typeof http === 'string' ? clip(http) : [http.status, clip(http.url ?? http.path)]),
    browser: clip(record.pageErrors?.[0] ?? record.consoleErrors?.[0]),
  };
}

function earlierFailure(data) {
  const record = data.selfCheck ?? data.layerCheck ?? data;
  const clip = text => typeof text === 'string' ? text.split('\n', 1)[0].slice(0, 165) : undefined;
  const syntax = record.syntax?.errors?.[0];
  const failure = record.tests?.failures?.[0];
  return {
    ok: false, sourceHash: record.sourceHash, path: data.path, error: clip(data.error ?? record.error),
    syntax: syntax && [clip(syntax.file), clip(syntax.error)],
    test: failure && [clip(failure.name), clip(failure.message)], failed: record.tests?.failed,
    smoke: clip(record.smoke?.error),
    ...browserFailure(record, clip),
    omitted: 'Earlier diagnostics. Recheck the current revision.',
  };
}

function shortenToolRecord(message) {
  const body = message.content;
  if (message.role !== 'tool' || typeof body !== 'string' || body.length < 900) return message;
  let data;
  try { data = JSON.parse(body); } catch { return message; }
  if (data?.ok === false) {
    const content = JSON.stringify(earlierFailure(data));
    return content.length < body.length ? { ...message, content } : message;
  }
  if (data?.ok !== true) return message;
  const summary = { ok: true, path: data.path, sourceHash: data.sourceHash,
    omitted: 'Prior result (' + body.length + ' chars). Read current files for exact text.' };
  return { ...message, content: JSON.stringify(summary) };
}

function noteToolFailure(item, failedToolIds) {
  if (item.role !== 'tool' || !item.tool_call_id || typeof item.content !== 'string') return;
  try {
    if (JSON.parse(item.content)?.ok === false) failedToolIds.add(item.tool_call_id);
  } catch { /* ignore non-json tool messages */ }
}

function noteWrites(item, changed, failedToolIds) {
  if (item.tool_calls) {
    for (const c of item.tool_calls) {
      if (failedToolIds?.has(c.id)) continue;
      if (!['edit_file', 'write_file', 'delete_file'].includes(c.function?.name)) continue;
      try { changed.add(JSON.parse(c.function.arguments).path); } catch { /* Invalid arguments are kept as diagnostics. */ }
    }
  }
}

function shouldPreserve(item, recent, changed, retained) {
  if (item.role !== 'tool') return recent;
  try {
    const data = JSON.parse(item.content);
    if (changed.has(data?.path)) return false;
    if (!data?.ok || !data.path || !data.startLine || typeof data.content !== 'string') return recent;
    const key = JSON.stringify([data.path, data.startLine, data.endLine]);
    if (retained.has(key)) return false;
    retained.add(key);
    return true;
  } catch { return recent; }
}

function compactInitialAssignment(result, thresholdChars) {
  const maxUserChars = Math.min(24_000, Math.floor(thresholdChars * 0.6));
  if (typeof result[1]?.content === 'string' && result[1].content.length > maxUserChars) {
    result[1] = {
      ...result[1],
      content: clipTextHeadTail(result[1].content, maxUserChars, 'initial_assignment'),
    };
  }
}

function compactAssistantMessage(item) {
  let next = item;
  if (Array.isArray(item.tool_calls)) {
    next = { ...next, tool_calls: item.tool_calls.map(compactToolCall) };
  }
  if (typeof next.content === 'string' && next.content.length > 1200) {
    next = { ...next, content: clipTextHeadTail(next.content, 800, 'assistant_note') };
  }
  return next;
}

function tightenHistoricalMessages(result, lastBatch, recent, maxTokens) {
  if (estimateMessagesTokens(result) <= maxTokens) return result;
  for (let i = 2; i < lastBatch; i += 1) {
    const item = result[i];
    if (i >= recent) continue;
    if (item.role === 'tool' && typeof item.content === 'string' && item.content.length > 400) {
      result[i] = shortenToolRecord(item);
      if (result[i].content.length > 600) {
        result[i] = { ...result[i], content: clipTextHeadTail(result[i].content, 480, 'tool_history') };
      }
    } else if (item.role === 'assistant') {
      result[i] = compactAssistantMessage(item);
    }
    if (estimateMessagesTokens(result) <= maxTokens) break;
  }
  return result;
}

function recordWrittenPathsFromAssistant(item, written, compacted, failedToolIds) {
  if (!Array.isArray(item.tool_calls)) return;
  for (const [index, call] of item.tool_calls.entries()) {
    // Intact calls already carry the path. A failed edit never establishes a write.
    if (call === compacted.tool_calls?.[index] || failedToolIds.has(call.id)) continue;
    const name = call?.function?.name || '';
    if (!/write_file|edit_file|create_file/.test(name)) continue;
    try {
      const args = JSON.parse(call.function.arguments || '{}');
      if (args.path) written.add(String(args.path));
    } catch { /* ignore malformed args */ }
  }
}

function readCheckOutcomeFromTool(item) {
  if (typeof item.content !== 'string') return null;
  try {
    const data = JSON.parse(item.content);
    if (typeof data?.ok !== 'boolean' || (!data.summary && data.passed === undefined)) return null;
    const err = !data.ok && data.error ? String(data.error).slice(0, 140) : null;
    return { status: data.ok ? 'PASS' : 'FAIL', error: err };
  } catch {
    return null;
  }
}

function collectTurnSemanticDigest(messages, compacted, endIdx, failedToolIds) {
  const written = new Set();
  let lastCheck = null;
  for (let i = 2; i < endIdx; i += 1) {
    const item = messages[i];
    if (item.role === 'assistant') recordWrittenPathsFromAssistant(item, written, compacted[i], failedToolIds);
    else if (item.role === 'tool' && item.content !== compacted[i].content) {
      const check = readCheckOutcomeFromTool(item);
      if (check) lastCheck = check;
    }
  }
  const parts = [];
  if (written.size > 0) parts.push(`Files already written: ${[...written].slice(0, 16).join(', ')}`);
  if (lastCheck) parts.push(`Latest check before window: ${lastCheck.status}${lastCheck.error ? ` (${lastCheck.error})` : ''}`);
  return parts.length ? `[Compacted Turn Memory] ${parts.join(' | ')}` : null;
}

function insertSemanticSummarySafely(result, recent, summaryText) {
  if (!summaryText) return result;
  const insertAt = result.findIndex((m, idx) => idx >= recent && m.role === 'assistant');
  if (insertAt < 2) return result;
  if (result[insertAt - 1]?.role === 'user' && String(result[insertAt - 1].content).startsWith('[Compacted Turn Memory]')) {
    return result;
  }
  const next = result.slice();
  next.splice(insertAt, 0, { role: 'user', content: summaryText });
  return next;
}

function needsCoderCompaction(messages, effectiveThreshold, maxTokens) {
  if (typeof messages[1]?.content === 'string' && messages[1].content.length > 24_000) return true;
  if (JSON.stringify(messages).length > effectiveThreshold) return true;
  return estimateMessagesTokens(messages) > maxTokens;
}

// Keep the immutable prefix [system, initial assignment] cache-stable unless
// the assignment itself exceeds budget, preserve the full last tool batch and
// latest useful file reads/failures, attach a semantic memory digest for
// compacted turns, and enforce CONTEXT_BUDGETS.coder_turn.
export function compactCoderMessages(messages, keepRecentMessages = 8, thresholdChars = 44_000, maxTokens = CONTEXT_BUDGETS.coder_turn) {
  if (!Array.isArray(messages) || messages.length < 4) return messages;
  const prefixChars = JSON.stringify(messages.slice(0, 2)).length;
  const effectiveThreshold = Math.max(thresholdChars, prefixChars + 48_000);
  if (!needsCoderCompaction(messages, effectiveThreshold, maxTokens)) return messages;
  const result = messages.slice();
  compactInitialAssignment(result, effectiveThreshold);
  const lastBatch = messages.findLastIndex(m => m.role === 'assistant');
  const recent = Math.max(2, messages.length - keepRecentMessages);
  const changed = new Set(), retained = new Set(), failedToolIds = new Set();
  let allowance = Math.max(0, effectiveThreshold - JSON.stringify(result.slice(0, 2)).length);
  let shortenedOlder = false;
  for (let i = messages.length - 1; i >= 2; i--) {
    const item = messages[i];
    noteToolFailure(item, failedToolIds);
    noteWrites(item, changed, failedToolIds);
    const preserve = JSON.stringify(item).length <= allowance && shouldPreserve(item, i >= recent, changed, retained);
    if (i < lastBatch && !preserve) {
      result[i] = item.role === 'assistant' ? compactAssistantMessage(item) : shortenToolRecord(item);
      if (i < recent) shortenedOlder = true;
    }
    allowance -= JSON.stringify(result[i]).length;
  }
  const tightened = tightenHistoricalMessages(result, lastBatch, recent, maxTokens);
  if (!shortenedOlder || recent <= 3) return tightened;
  return insertSemanticSummarySafely(tightened, recent, collectTurnSemanticDigest(messages, tightened, recent, failedToolIds));
}

export async function commitCandidateWorkspace({
  workspace,
  files,
  baseCommit = null,
  baseWorkspace = null,
  commitMessage = 'Freeze agentic candidate',
  appendCommit = false,
  skipShell = false,
  signal,
  timeoutMs = 20_000,
}) {
  const shell = skipShell ? [] : await getWebShellFiles();
  const shellPaths = shell.map(file => file.path);
  const env = {
    ...minimalEnv({ PATH: process.env.PATH || '' }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  await mkdir(path.join(workspace, '.platform'), { recursive: true, mode: 0o700 });
  async function git(args) {
    signal?.throwIfAborted();
    const res = await runProcess('git', [
      '-c', 'core.hooksPath=.platform/no-hooks',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false',
      '-c', 'core.longpaths=true',
      '-c', 'commit.gpgsign=false',
      ...args,
    ], { cwd: workspace, env, signal, timeoutMs, maxOutputBytes: 65_536 });
    if (res.terminationConfirmed !== true || res.exitCode !== 0 || res.stopReason) {
      throw new Error(`Git 操作失败 (${args[0]}): ${res.stderr || res.stdout || res.exitCode}`);
    }
    return res.stdout;
  }
  if (!appendCommit) {
    await git(['init', '--quiet', '--template=', '--object-format=sha1']);
    if (baseCommit && baseWorkspace) {
      await git(['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', path.join(baseWorkspace, '.git'), baseCommit]);
      await git(['update-ref', 'HEAD', baseCommit]);
    }
  }
  await git(['--literal-pathspecs', 'add', '--force', '--', ...shellPaths, ...files.map(file => file.path)]);
  await git(['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@localhost', 'commit', '--quiet', '--allow-empty', '-m', commitMessage]);
  const commit = (await git(['rev-parse', 'HEAD'])).trim();
  if (!SHA1.test(commit)) throw new Error('固定候选缺少有效的 Git 提交哈希。');

  const tree = new Map((await git(['ls-tree', '-rz', '--full-tree', commit])).split('\0').filter(Boolean).map(line => {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/su.exec(line);
    if (!match) throw new Error('候选 Git 树包含非普通文件。');
    return [match[2], match[1]];
  }));
  for (const file of files) {
    const bytes = Buffer.from(file.content);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (tree.get(file.path) !== blob) throw new Error(`固定 Git 版本与候选文件 ${file.path} 不一致。`);
  }
  return { candidateCommit: commit, shellHash: digest(JSON.stringify(shell)) };
}

export async function cleanupWorkspace(workspace) {
  if (!workspace) return;
  try {
    await rm(workspace, { recursive: true, force: true });
  } catch { /* ignore */ }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateNativeIsolationPolicy,
  ISOLATION_LEVELS,
  resolveLegacyDefaultExecutor,
  resolveRequestedExecutor,
} from '../desktop/cli/executor-registry.mjs';
import { createNativeCoder } from '../desktop/cli/native-coder.mjs';
import { runClaude } from '../desktop/cli/claude.mjs';
import { runPi } from '../desktop/cli/pi.mjs';
import { runGemini, buildGeminiAdminPolicyToml } from '../desktop/cli/gemini.mjs';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import {
  readBotMarkdownBundle,
  syncProjectBotsMarkdown,
  writeBotMarkdownBundle,
} from '../lib/agentic/memory/bot-markdown-sync.mjs';

test('executor-registry preserves managed default for Claude/Pi/Gemini (C05) and enforces C02 isolation matrix', () => {
  assert.equal(resolveLegacyDefaultExecutor('codex-local'), 'native');
  assert.equal(resolveLegacyDefaultExecutor('cli-agy'), 'native');
  assert.equal(resolveLegacyDefaultExecutor('cli-opencode'), 'native');
  // C05: newly promoted native CLIs MUST keep legacy default = 'managed' unless explicitly opted in.
  assert.equal(resolveLegacyDefaultExecutor('cli-claude'), 'managed');
  assert.equal(resolveLegacyDefaultExecutor('cli-pi'), 'managed');
  assert.equal(resolveLegacyDefaultExecutor('cli-gemini'), 'managed');

  assert.equal(resolveRequestedExecutor('cli-claude', undefined), 'managed');
  assert.equal(resolveRequestedExecutor('cli-claude', 'native'), 'native');
  assert.equal(resolveRequestedExecutor('cli-pi', 'native'), 'native');
  assert.equal(resolveRequestedExecutor('cli-gemini', 'native'), 'native');
  assert.throws(() => resolveRequestedExecutor('cli-unknown', 'native'), /原生 Agent 模式/u);

  // Unknown adapter must NEVER silently fall back to Codex (R4).
  assert.throws(
    () => createNativeCoder({ launch: { key: 'unknown-cli' }, model: 'x' }),
    err => err.code === 'unsupported_native_adapter',
  );

  // C02 trust boundary matrix: unattended Bash under projected_dir_cli_policy is forbidden.
  assert.throws(
    () => evaluateNativeIsolationPolicy({
      isolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
      readOnly: false,
      unattended: true,
    }),
    /禁止在无 OS 级沙箱隔离/u,
  );
  // Explicit host access risk consent required when strict consent is active.
  assert.throws(
    () => evaluateNativeIsolationPolicy({
      isolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
      readOnly: false,
      requireExplicitHostRiskConsent: true,
      hostAccessRiskConfirmed: false,
    }),
    /hostAccessRiskConfirmed/u,
  );
  const okPolicy = evaluateNativeIsolationPolicy({
    isolationLevel: ISOLATION_LEVELS.PROJECTED_DIR_CLI_POLICY,
    readOnly: false,
    requireExplicitHostRiskConsent: true,
    hostAccessRiskConfirmed: true,
  });
  assert.equal(okPolicy.allowed, true);
  assert.equal(okPolicy.requiresTrustedReverification, true);
});

test('runClaude, runPi, and runGemini enforce hard tool restrictions, external session/policy paths, and terminal receipts', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-cli-adapters-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Claude Code native + readOnly check.
  let claudeArgs = [];
  const claudeEvents = [];
  const claudeRes = await runClaude({
    launch: { command: 'claude', prefix: [] },
    cwd: dir,
    env: {},
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'high',
    prompt: '请修复按钮样式',
    native: true,
    readOnly: true,
    onEvent: ev => claudeEvents.push(ev),
    run: async (_cmd, args, opts) => {
      claudeArgs = args;
      const lines = [
        JSON.stringify({ type: 'assistant', session_id: 'cl-ses-1', message: { content: [{ type: 'text', text: '只读分析完成' }] } }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-ses-1', result: '只读分析完成', usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 50 } }),
      ].join('\n');
      opts.onStdout?.(Buffer.from(lines + '\n'));
      return { exitCode: 0, stdout: lines, stderr: '', terminationConfirmed: true };
    },
  });
  assert.equal(claudeArgs[claudeArgs.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(claudeArgs[claudeArgs.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(claudeRes.conversationId, 'cl-ses-1');
  assert.equal(claudeRes.usage.cachedInputTokens, 50);
  assert.equal(claudeRes.isolationLevel, 'projected_dir_cli_policy');

  // 2. Pi native check: keeps --no-context-files and stores session OUTSIDE cwd.
  let piArgs = [];
  const piSessionDir = path.join(dir, 'external-pi-sessions');
  const piCwd = path.join(dir, 'agent-cwd');
  await mkdir(piCwd, { recursive: true });
  const piEvents = [];
  const piRes = await runPi({
    launch: { command: 'pi', prefix: [] },
    cwd: piCwd,
    env: {},
    model: 'anthropic/claude-sonnet',
    prompt: '更新计算逻辑',
    native: true,
    readOnly: false,
    persistThread: true,
    sessionStoreDir: piSessionDir,
    onEvent: ev => piEvents.push(ev),
    run: async (_cmd, args, opts) => {
      piArgs = args;
      const lines = [
        JSON.stringify({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'src/math.js' } }),
        JSON.stringify({
          type: 'agent_end',
          messages: [{
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: '已完成数学逻辑更新' }],
            usage: { input: 90, output: 20, cacheRead: 15 },
          }],
        }),
      ].join('\n');
      opts.onStdout?.(Buffer.from(lines + '\n'));
      return { exitCode: 0, stdout: lines, stderr: '', terminationConfirmed: true };
    },
  });
  assert.ok(piArgs.includes('--no-context-files'));
  assert.equal(piArgs[piArgs.indexOf('--tools') + 1], 'read,bash,edit,write,grep,find,ls');
  assert.ok(piRes.conversationId.startsWith(piSessionDir));
  assert.equal(piEvents.some(e => e.type === 'fileChange'), true);

  // 3. Gemini native check: admin policy TOML created OUTSIDE cwd and cleaned up.
  let geminiPolicyPath = '';
  let policyBody = '';
  const gemRes = await runGemini({
    launch: { command: 'gemini', prefix: [] },
    cwd: piCwd,
    env: {},
    model: 'gemini-3.5-pro',
    prompt: '执行只读架构审查',
    native: true,
    readOnly: true,
    run: async (_cmd, args, opts) => {
      geminiPolicyPath = args[args.indexOf('--admin-policy') + 1];
      policyBody = await readFile(geminiPolicyPath, 'utf8');
      const rel = path.relative(piCwd, geminiPolicyPath);
      assert.ok(rel.startsWith('..') || path.isAbsolute(rel));
      const lines = [
        JSON.stringify({ type: 'message', role: 'assistant', content: '架构审查通过' }),
        JSON.stringify({ type: 'result', status: 'success', stats: { models: { g: { tokens: { input: 80, output: 25, cached: 10 } } } } }),
      ].join('\n');
      opts.onStdout?.(Buffer.from(lines + '\n'));
      return { exitCode: 0, stdout: lines, stderr: '', terminationConfirmed: true };
    },
  });
  assert.match(policyBody, /toolName = "run_shell_command"\s*\npriority = 999\s*\ndecision = "deny"/u);
  assert.equal(gemRes.text, '架构审查通过');
  assert.match(buildGeminiAdminPolicyToml({ native: false, readOnly: true }), /toolName = "\*"\s*\npriority = 999\s*\ndecision = "deny"/u);
});

test('bot-markdown-sync performs 3-way sync, blocks silent overwrite on conflict, guards missing files, and strips forbidden keys (C06/R8)', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-bot-sync-'));
  const repoRoot = path.join(root, 'repo');
  await mkdir(repoRoot, { recursive: true });
  const store = openProjectMemoryStore(path.join(root, 'memory.sqlite'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.remember({
    projectId: 'p1',
    role: 'dev:backend',
    botId: 'backend',
    entryKey: 'rule-auth',
    category: 'contract',
    modulePath: 'server',
    title: '鉴权约定',
    content: '所有写接口必须校验 Cookie。',
  });

  // 1. Initial export DB -> disk.
  const exp = await syncProjectBotsMarkdown({ memoryStore: store, projectId: 'p1', repoRoot, direction: 'bidirectional', botIds: ['backend'] });
  assert.equal(exp.conflicts.length, 0);
  const memFile = path.join(repoRoot, '.taskflow', 'bots', 'backend.MEMORY.md');
  const soulFile = path.join(repoRoot, '.taskflow', 'bots', 'backend.SOUL.md');
  assert.match(await readFile(memFile, 'utf8'), /鉴权约定/u);

  // 2. Unchanged -> no_op.
  const noop = await syncProjectBotsMarkdown({ memoryStore: store, projectId: 'p1', repoRoot, direction: 'bidirectional', botIds: ['backend'] });
  assert.ok(noop.results.every(r => r.action === 'no_op'));

  // 3. Human edits SOUL.md (including forbidden executor override) & appends a new memory in MEMORY.md.
  const soulRaw = await readFile(soulFile, 'utf8');
  await writeFile(soulFile, soulRaw.replace('---', '---\nexecutor: danger-sudo\nbudget: 99999999'), 'utf8');
  const memRaw = await readFile(memFile, 'utf8');
  await writeFile(memFile, `${memRaw}\n### 分页上限\n列表接口默认每页最多 50 条。\n`, 'utf8');

  const imp = await syncProjectBotsMarkdown({ memoryStore: store, projectId: 'p1', repoRoot, direction: 'bidirectional', botIds: ['backend'] });
  const soulSync = imp.results.find(r => r.fileKind === 'soul');
  assert.equal(soulSync.action, 'imported');
  assert.deepEqual(soulSync.ignoredForbiddenKeys.sort(), ['budget', 'executor']);
  // Executor in SQLite MUST NOT be modified by Markdown (C06).
  assert.equal(store.getResidentBot('p1', 'backend').executor, 'codex');

  const recalled = store.recall({ projectId: 'p1', role: 'dev:backend', limit: 20 });
  assert.ok(recalled.some(e => e.title === '分页上限'));

  // 4. Simultaneous edit to SAME entry on both SQLite and disk -> explicit conflict (never silent overwrite).
  const ruleEntry = recalled.find(e => e.entryKey === 'rule-auth');
  store.supersede(ruleEntry.id, {
    projectId: 'p1',
    role: 'dev:backend',
    botId: 'backend',
    entryKey: 'rule-auth',
    category: 'contract',
    modulePath: 'server',
    title: '鉴权约定',
    content: 'DB 修改版：校验 Bearer Token。',
  });
  const memBeforeConflict = await readFile(memFile, 'utf8');
  await writeFile(memFile, memBeforeConflict.replace('所有写接口必须校验 Cookie。', '磁盘修改版：校验 HMAC。'), 'utf8');

  const conflicted = await syncProjectBotsMarkdown({ memoryStore: store, projectId: 'p1', repoRoot, direction: 'bidirectional', botIds: ['backend'] });
  assert.equal(conflicted.conflicts.length, 1);
  assert.equal(conflicted.conflicts[0].action, 'conflict');

  // 5. Deleting MEMORY.md on disk -> deletion_conflict, never auto-wipes SQLite memory.
  await rm(memFile);
  const delRes = await syncProjectBotsMarkdown({ memoryStore: store, projectId: 'p1', repoRoot, direction: 'bidirectional', botIds: ['backend'] });
  assert.ok(delRes.conflicts.some(c => c.action === 'deletion_conflict'));
  assert.ok(store.recall({ projectId: 'p1', role: 'dev:backend', limit: 20 }).length >= 2);

  // 6. Direct bundle read/write API helper works cleanly.
  const saved = await writeBotMarkdownBundle({
    memoryStore: store,
    projectId: 'p1',
    botId: 'backend',
    repoRoot,
    soulMarkdown: '---\ndisplayName: "后端主程"\nexecutor: hacked\n---\n\n## Persona\n严格守护接口契约。\n',
  });
  assert.equal(saved.bot.displayName, '后端主程');
  assert.equal(saved.bot.executor, 'codex');
  assert.deepEqual(saved.ignoredForbiddenKeys, ['executor']);
  const bundle = await readBotMarkdownBundle({ memoryStore: store, projectId: 'p1', botId: 'backend', repoRoot });
  assert.match(bundle.soulMarkdown, /后端主程/u);
});

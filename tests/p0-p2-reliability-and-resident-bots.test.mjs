import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { evaluateVerificationLevel } from '../lib/agentic/workflow/verification-level.mjs';
import { runMcpVerifiers } from '../lib/runtime/mcp-verifier.mjs';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { runUniversalBrowserProbe, runUniversalInteractiveE2e } from '../lib/agentic/acceptance/playwright-universal.mjs';
import { runAppServer } from '../desktop/cli/app-server.mjs';
import { createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import { consultResidentBot } from '../lib/agentic/roster/resident-bots.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

test('P0-1: browser health probe stays L2, non-browser repo e2e stays L2, MCP is fail-closed, and real interactive E2E achieves L3', async () => {
  // 1. Generic white-screen health probe must NEVER inflate to L3
  const probeOnlyEval = evaluateVerificationLevel({
    attempt: {
      browser: {
        runner: 'playwright-universal',
        probeOnly: true,
        realBrowserExecuted: true,
        interactionVerified: false,
        ok: true,
        passed: 1,
        failed: 0,
      },
    },
  });
  assert.equal(probeOnlyEval.level, 'L2_ENGINEERING');
  assert.equal(probeOnlyEval.realBrowserExecuted, false);
  assert.equal(probeOnlyEval.browserHealthProbeExecuted, true);
  assert.ok(probeOnlyEval.unverifiedScopes.some(s => /业务交互/u.test(s)));

  // 2. Plain repo command e2e (without browser evidence) must NEVER inflate to L3
  const repoCmdEval = evaluateVerificationLevel({
    attempt: {
      browser: {
        runner: 'repo-e2e-command',
        command: 'node --test e2e.test.mjs',
        realBrowserExecuted: false,
        interactionVerified: false,
        ok: true,
        passed: 1,
        failed: 0,
      },
    },
  });
  assert.equal(repoCmdEval.level, 'L2_ENGINEERING');
  assert.equal(repoCmdEval.realBrowserExecuted, false);

  // 3. MCP verifier is strictly fail-closed on plain text / empty / zero-test payloads
  const plainTextMcp = await runMcpVerifiers({
    verifiers: [{ id: 'unity-play', serverId: 'unity', tool: 'run_playmode', level: 'L3_DOMAIN_ACCEPTANCE' }],
    resolveServer: () => ({ id: 'unity', enabled: true }),
    callTool: async () => ({ isError: false, content: [{ type: 'text', text: 'No tests executed' }] }),
  });
  assert.equal(plainTextMcp.ok, false);
  assert.equal(plainTextMcp.highestLevel, null);

  const zeroTestsMcp = await runMcpVerifiers({
    verifiers: [{ id: 'unity-play', serverId: 'unity', tool: 'run_playmode', level: 'L3_DOMAIN_ACCEPTANCE' }],
    resolveServer: () => ({ id: 'unity', enabled: true }),
    callTool: async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, executed: 0, passed: 0 }) }] }),
  });
  assert.equal(zeroTestsMcp.ok, false);

  const validMcp = await runMcpVerifiers({
    verifiers: [{ id: 'unity-play', serverId: 'unity', tool: 'run_playmode', level: 'L3_DOMAIN_ACCEPTANCE' }],
    resolveServer: () => ({ id: 'unity', enabled: true }),
    callTool: async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, passed: 3, failed: 0 }) }] }),
  });
  assert.equal(validMcp.ok, true);
  assert.equal(validMcp.highestLevel, 'L3_DOMAIN_ACCEPTANCE');

  // 4. Real interactive cross-stack E2E executes real form fill + button click -> true L3
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-p0-l3-e2e-'));
  try {
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(
      path.join(dir, 'dist', 'index.html'),
      `<!doctype html><html><body>
        <h1>Interactive Counter</h1>
        <input id="item-name" />
        <button id="add-item" type="button">Add</button>
        <div id="list"></div>
        <script src="/app.js"></script>
      </body></html>`,
      'utf8',
    );
    await writeFile(
      path.join(dir, 'dist', 'app.js'),
      `document.getElementById('add-item').addEventListener('click', () => {
        document.getElementById('list').innerText += document.getElementById('item-name').value + ';';
      });\n`,
      'utf8',
    );
    const adapter = createProjectAdapter({ workspace: dir, manifest: { name: 'interactive-spa', staticDir: 'dist' } });
    const probe = await runUniversalBrowserProbe({ adapter, timeoutMs: 20_000 });
    assert.equal(probe.ok, true, JSON.stringify(probe.failures));
    assert.equal(probe.probeOnly, true);
    assert.equal(probe.interactionVerified, false);
    assert.equal(evaluateVerificationLevel({ attempt: { browser: probe } }).level, 'L2_ENGINEERING');

    const e2e = await runUniversalInteractiveE2e({
      adapter,
      timeoutMs: 25_000,
      scenarios: [{
        id: 'E2E-ADD',
        name: '[REQ-001] 填写并点击新增条目',
        path: '/',
        actions: [
          { type: 'fill', selector: '#item-name', value: 'Taskflow-Widget' },
          { type: 'click', selector: '#add-item' },
          { type: 'assertText', text: 'Taskflow-Widget' },
        ],
      }],
    });
    assert.equal(e2e.ok, true, JSON.stringify(e2e.failures));
    assert.equal(e2e.interactionVerified, true);
    assert.ok(e2e.interactiveActionsCount >= 2);
    const l3 = evaluateVerificationLevel({ attempt: { browser: e2e } });
    assert.equal(l3.level, 'L3_DOMAIN_ACCEPTANCE');
    assert.equal(l3.realBrowserExecuted, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-2: brownfield wires real contract-freeze gate, worker-supervisor blocking, and dynamic topology diagnostics', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-p0-wire-data-'));
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-p0-wire-repo-'));
  let app = null;
  try {
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.name', 'P0 Wiring']);
    git(repoDir, ['config', 'user.email', 'p0@local.invalid']);
    await mkdir(path.join(repoDir, '.taskflow'), { recursive: true });
    await writeFile(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
      version: 1,
      name: 'p0-wiring-repo',
      archetype: 'generic-repo',
      commands: { test: 'node --test app.test.mjs' },
      contractFiles: ['shared/missing-contract.json'],
    }, null, 2));
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'p0-wiring-repo', type: 'module', scripts: { test: 'node --test app.test.mjs' } }));
    await writeFile(path.join(repoDir, 'app.mjs'), 'export const val = 1;\n');
    await writeFile(path.join(repoDir, 'app.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { val } from "./app.mjs"; test("v", () => assert.equal(val, 2));\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init missing contract']);
    const head1 = git(repoDir, ['rev-parse', 'HEAD']);

    // 1. Missing declared contract file must fail-closed BEFORE coding!
    let llmCalls = 0;
    const dummyLlm = {
      model: 'stub',
      async chat() {
        llmCalls += 1;
        return { content: 'done', toolCalls: [], receipt: { model: 'stub', inputTokens: 10, outputTokens: 5 } };
      },
    };
    app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: () => dummyLlm });
    const project = await app.store.create({ name: 'Contract Freeze Gate', source: { content: 'Update val to 2' } });
    const blockedRun = await app.workflowEngine.startBrownfieldRun(project.id, {
      workflowPreset: 'single_dev_mvp',
      targetRepoPath: repoDir,
      sourceCommit: head1,
      enableE2e: false,
      enableReview: false,
      awaitCompletion: true,
    });
    assert.equal(blockedRun.status, 'failed');
    assert.match(blockedRun.automaticDelivery?.error || '', /公共契约冻结校验未通过/u);
    assert.equal(llmCalls, 0);

    // 2. Fix contract file -> now verify worker-supervisor actively blocks TODO placeholder submission!
    await mkdir(path.join(repoDir, 'shared'), { recursive: true });
    await writeFile(path.join(repoDir, 'shared', 'contract.json'), JSON.stringify({ version: 1, val: 2 }));
    await writeFile(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
      version: 1,
      name: 'p0-wiring-repo',
      archetype: 'generic-repo',
      commands: { test: 'node --test app.test.mjs' },
      contractFiles: ['shared/contract.json'],
    }, null, 2));
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'add valid contract']);
    const head2 = git(repoDir, ['rev-parse', 'HEAD']);

    let step = 0;
    const todoLlm = {
      model: 'stub-todo',
      async chat() {
        step += 1;
        if (step === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'w-todo',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.mjs', content: '// TODO: implement\nexport const val = 2;\n' }) },
            }],
            receipt: { model: 'stub-todo', inputTokens: 20, outputTokens: 20 },
          };
        }
        return { content: 'done', toolCalls: [], receipt: { model: 'stub-todo', inputTokens: 10, outputTokens: 5 } };
      },
    };
    await app.close();
    app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: () => todoLlm });
    const todoRun = await app.workflowEngine.startBrownfieldRun(project.id, {
      workflowPreset: 'single_dev_mvp',
      targetRepoPath: repoDir,
      sourceCommit: head2,
      enableE2e: false,
      enableReview: false,
      awaitCompletion: true,
    });
    assert.equal(todoRun.status, 'failed');
    assert.equal(todoRun.contractFreeze?.frozen, true);
    assert.match(todoRun.automaticDelivery?.error || '', /监督器拦截编码提交.*placeholder_only/u);

    // 3. Repeated identical api_test failure triggers dynamic topology diagnostic_assist!
    const prompts = [];
    let round = 0;
    let turn = 0;
    const repeatedFailLlm = {
      model: 'stub-repeat',
      async chat(opts) {
        if (turn === 0) {
          round += 1;
          prompts.push(JSON.stringify(opts.messages));
        }
        turn += 1;
        if (turn === 1) {
          const val = round < 3 ? 99 : 2;
          return {
            content: '',
            toolCalls: [{
              id: `w-${round}`,
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.mjs', content: `export const val = ${val};\n` }) },
            }],
            receipt: { model: 'stub-repeat', inputTokens: 50, outputTokens: 20 },
          };
        }
        turn = 0;
        return { content: `attempt ${round}`, toolCalls: [], receipt: { model: 'stub-repeat', inputTokens: 30, outputTokens: 10 } };
      },
    };
    await app.close();
    app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: () => repeatedFailLlm });
    const diagRun = await app.workflowEngine.startBrownfieldRun(project.id, {
      workflowPreset: 'single_dev_mvp',
      targetRepoPath: repoDir,
      sourceCommit: head2,
      maxAutoReworkRounds: 2,
      enableE2e: false,
      enableReview: false,
      awaitCompletion: true,
    });
    assert.equal(diagRun.status, 'completed', diagRun.automaticDelivery?.error || 'expected recovery on round 3');
    assert.equal(diagRun.autoReworkCount, 2);
    assert.equal(diagRun.topologyDecision?.mode, 'diagnostic_assist');
    assert.equal(diagRun.topologyDecision?.action, 'add_readonly_diagnostician');
    assert.match(prompts[2], /主管诊断指令/u);
  } finally {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('P1-1: Codex app-server supports persistent thread/start, thread/resume, and thread/fork with unified Codex role_sessions', async () => {
  const seenMethods = [];
  const stubScript = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const reply = result => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
      const notify = (method, params) => process.stdout.write(JSON.stringify({ method, params }) + '\\n');
      if (msg.method === 'initialize') return reply({ ok: true });
      if (msg.method === 'account/read') return reply({ account: { type: 'chatgpt' } });
      if (msg.method === 'config/read') return reply({ config: { mcp_servers: {} } });
      if (msg.method === 'mcpServerStatus/list') return reply({ data: [] });
      if (msg.method === 'thread/start') {
        const tid = msg.params.ephemeral ? 'thr-eph' : 'thr-persist-1';
        return reply({ model: 'gpt-6.3-astra', modelProvider: 'openai', cwd: msg.params.cwd, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [msg.params.cwd] }, thread: { id: tid } });
      }
      if (msg.method === 'thread/resume') {
        return reply({ model: 'gpt-6.3-astra', modelProvider: 'openai', cwd: msg.params.cwd, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [msg.params.cwd] }, thread: { id: msg.params.threadId } });
      }
      if (msg.method === 'thread/fork') {
        return reply({ model: 'gpt-6.3-astra', modelProvider: 'openai', cwd: msg.params.cwd, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [msg.params.cwd] }, thread: { id: msg.params.threadId + '-fork' } });
      }
      if (msg.method === 'turn/start') {
        const turnId = 'turn-1';
        reply({ turn: { id: turnId } });
        notify('turn/started', { threadId: msg.params.threadId, turnId });
        notify('item/completed', { threadId: msg.params.threadId, turnId, item: { type: 'agentMessage', text: 'ok:' + msg.params.threadId } });
        notify('turn/completed', { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed' } });
      }
    });
  `;
  const boot = () => {
    seenMethods.push('boot');
    return spawn(process.execPath, ['-e', stubScript], { stdio: ['pipe', 'pipe', 'pipe'] });
  };

  const started = await runAppServer({ cwd: process.cwd(), model: 'gpt-6.3-astra', prompt: 'first', persistThread: true, boot, timeoutMs: 5000 });
  assert.equal(started.threadId, 'thr-persist-1');
  assert.equal(started.conversationId, 'thr-persist-1');
  assert.equal(started.text, 'ok:thr-persist-1');

  const resumed = await runAppServer({ cwd: process.cwd(), model: 'gpt-6.3-astra', prompt: 'second', resumeConversationId: 'thr-persist-1', boot, timeoutMs: 5000 });
  assert.equal(resumed.threadId, 'thr-persist-1');
  assert.equal(resumed.text, 'ok:thr-persist-1');

  const forked = await runAppServer({ cwd: process.cwd(), model: 'gpt-6.3-astra', prompt: 'branch', forkFromThreadId: 'thr-persist-1', boot, timeoutMs: 5000 });
  assert.equal(forked.threadId, 'thr-persist-1-fork');
  assert.equal(forked.text, 'ok:thr-persist-1-fork');
  assert.equal(seenMethods.length, 3);

  // Unified role_sessions persistence for Codex executor
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-p1-codex-seat-'));
  let mem = null;
  try {
    mem = openProjectMemoryStore(path.join(dir, 'memory.sqlite'));
    const sessions = createNativeSessions({ memoryStore: mem, persistCodex: true });
    const s1 = sessions.acquireSeat({ projectId: 'p-codex', id: 'r1' }, 'dev:backend', { executor: 'codex', model: 'gpt-6.3-astra' });
    assert.equal(s1.persistThread, true);
    s1.release('thr-persist-1', false, '', { inputTokens: 8000 });

    const s2 = sessions.acquireSeat({ projectId: 'p-codex', id: 'r2' }, 'dev:backend', { executor: 'codex', model: 'gpt-6.3-astra' });
    assert.equal(s2.conversationId, 'thr-persist-1');
    s2.release('thr-persist-1', false, '', { inputTokens: 12000 });
  } finally {
    mem?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2 & P2: Resident Bots HTTP API, shift-handoff distillation, and Hub-and-Spoke supervisor collaboration', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-p2-roster-'));
  let app = null;
  try {
    const stubLlm = {
      model: 'stub-resident',
      async chat(opts) {
        return {
          content: `已结合项目记忆回复：${opts.messages[opts.messages.length - 1].content}`,
          conversationId: 'thr-backend-01',
          receipt: { model: 'stub-resident', inputTokens: 1500, outputTokens: 80 },
        };
      },
    };
    app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: () => stubLlm });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const project = await app.store.create({ name: 'Resident Bots Project', source: { content: '多角色长期维护项目' } });

    // 1. Auto-initialized 5-seat roster
    const rosterRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/roster`);
    assert.equal(rosterRes.status, 200);
    const rosterData = await rosterRes.json();
    assert.equal(rosterData.bots.length, 5);
    assert.ok(rosterData.bots.some(b => b.botId === 'backend'));

    // 2. Calling model without confirmed=true is rejected (explicit authorization rule)
    const unconfirmed = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/roster/backend/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '检查登录接口' }),
    });
    assert.equal(unconfirmed.status, 400);

    // 3. Confirmed direct chat updates persistent session handle and history
    const chatRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/roster/backend/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '检查 token 刷新边界', confirmed: true }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = await chatRes.json();
    assert.match(chatData.assistantMessage.content, /检查 token 刷新边界/u);
    assert.equal(chatData.bot.sessionHealth.state, 'warm');
    assert.equal(chatData.bot.sessionHealth.turnCount, 1);

    // 4. Context-rot auto-rotation via consultResidentBot distills memory and rotates thread
    const rotatedTurn = await consultResidentBot({
      memoryStore: app.memoryStore,
      projectId: project.id,
      botId: 'backend',
      prompt: '继续排查重登问题',
      llm: stubLlm,
      maxTurns: 1,
    });
    assert.equal(rotatedTurn.sessionRotated, true);
    assert.equal(rotatedTurn.bot.handoffCount, 1);

    // 5. Manual shift-handoff API clears matching dev:* sessions (e.g. dev:coding / dev:TASK-001) while keeping verify:qa intact
    app.memoryStore.saveRoleSession({ projectId: project.id, role: 'dev:coding', executor: 'agy', sessionId: 'conv-dev-coding', turnCount: 4 });
    app.memoryStore.saveRoleSession({ projectId: project.id, role: 'dev:TASK-001', executor: 'agy', sessionId: 'conv-dev-task1', turnCount: 2 });
    app.memoryStore.saveRoleSession({ projectId: project.id, role: 'verify:qa', executor: 'agy', sessionId: 'conv-qa-keep', turnCount: 1 });
    const handoffRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/roster/backend/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary: '退出登录必须吊销 refresh token 并清理 cookie' }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffData = await handoffRes.json();
    assert.equal(handoffData.rotated, true);
    assert.ok(handoffData.clearedRoles.includes('dev:coding'));
    assert.ok(handoffData.clearedRoles.includes('dev:TASK-001'));
    assert.equal(app.memoryStore.getRoleSession(project.id, 'dev:coding'), null);
    assert.equal(app.memoryStore.getRoleSession(project.id, 'dev:TASK-001'), null);
    assert.equal(app.memoryStore.getRoleSession(project.id, 'verify:qa')?.sessionId, 'conv-qa-keep');
    const backendAfter = handoffData.bots.find(b => b.botId === 'backend');
    assert.equal(backendAfter.sessionHealth.state, 'fresh');
    assert.equal(backendAfter.handoffCount, 2);

    // 6. Hub-and-Spoke collaboration: frontend raises blocker -> supervisor adjudicates -> wakes frontend & backend
    const raiseRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/collaboration/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fromBotId: 'frontend',
        kind: 'escalate',
        taskId: 'TASK-FE-2',
        body: '分页接口缺少 totalCount 字段，前端无法渲染总页数',
      }),
    });
    assert.equal(raiseRes.status, 201);
    const raised = await raiseRes.json();
    assert.equal(raised.ticket.toRole, 'supervisor');
    assert.equal(raised.board.blockedBots.some(b => b.botId === 'frontend'), true);

    const adjRes = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(project.id)}/collaboration/tickets/${encodeURIComponent(raised.ticket.id)}/adjudicate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ruling: 'GET /api/items 响应体补充 totalCount: number 字段',
          updatedContract: 'GET /api/items -> { items: Item[], totalCount: number }',
          affectedBotIds: ['backend', 'frontend'],
        }),
      },
    );
    assert.equal(adjRes.status, 200);
    const adj = await adjRes.json();
    assert.equal(adj.ticket.status, 'answered');
    assert.deepEqual(adj.notifiedBots.sort(), ['backend', 'frontend']);
    assert.equal(adj.board.blockedBots.length, 0);

    // Verify supervisor ruling reached frontend bot messages and shared memory
    const feMsgsRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/roster/frontend/messages`);
    assert.equal(feMsgsRes.status, 200);
    const feMsgs = await feMsgsRes.json();
    assert.ok(feMsgs.messages.some(m => m.sender === 'supervisor' && /totalCount/u.test(m.content)));
    assert.ok(feMsgs.memories.some(m => m.category === 'contract' && /totalCount/u.test(m.content)));
  } finally {
    if (app) await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { createMcpStore } from '../lib/integrations/mcp-store.mjs';
import { parseMcpNaturalLanguageIntent } from '../lib/integrations/mcp-nl-installer.mjs';
import { runBrownfieldDeliveryStep } from '../lib/agentic/brownfield.mjs';
import { parseVerifyCommand, detectWorktreeVerifyCommand } from '../lib/agentic/workflow/brownfield-verification.mjs';
import {
  computeManifestCommandsFingerprint,
  openCommandTrustStore,
  parseTrustedCustomCommand,
} from '../lib/runtime/command-trust.mjs';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { evaluateVerificationLevel } from '../lib/agentic/workflow/verification-level.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function startStubUnityMcpServer(state) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'unity-local-stub', version: '1.0.0' }, capabilities: {} },
      }));
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }
    if (body.method === 'tools/call') {
      const toolName = body.params?.name;
      const payload = toolName === 'run_editmode_tests'
        ? { ok: state.editModeFailed === 0, passed: 12, failed: state.editModeFailed, summary: 'Unity EditMode tests executed' }
        : { ok: state.playModeOk, passed: state.playModeOk ? 3 : 0, failed: state.playModeOk ? 0 : 1, summary: 'Unity PlayMode smoke executed' };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }] },
      }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('Wave 7 (Block 1): manifest command trust fingerprint blocks unapproved custom commands, allows approved, and invalidates on tamper', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-trust-'));
  try {
    const trustStore = openCommandTrustStore(path.join(dir, 'trust.json'));
    const repoDir = path.join(dir, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'check.mjs'), 'console.log("custom-ok");\n');

    // Shell injection is ALWAYS rejected even for trusted parser
    const injected = await parseTrustedCustomCommand('echo ok && whoami');
    assert.equal(injected.ok, false);

    // Custom command outside static whitelist (e.g. "custom-runner" or non-whitelisted syntax)
    const customCmd = `"${process.execPath}" check.mjs`;
    const manifest = {
      name: 'custom-cli-repo',
      commands: { test: customCmd },
    };
    const adapter = createProjectAdapter({ workspace: repoDir, manifest, commandTrustStore: trustStore });

    // Unapproved -> fail-closed
    const denied = await adapter.verify();
    assert.equal(denied.ok, false);

    // Approve exact fingerprint -> executes cleanly!
    const fp = computeManifestCommandsFingerprint(manifest.commands);
    trustStore.approve({ repoPath: repoDir, commands: manifest.commands, fingerprint: fp, approvedBy: 'tester' });
    const allowed = await adapter.verify();
    assert.equal(allowed.ok, true, allowed.stderr);
    assert.match(allowed.stdout, /custom-ok/u);

    // Tamper command after approval -> fingerprint mismatch -> fail-closed again!
    const tampered = createProjectAdapter({
      workspace: repoDir,
      manifest: { name: 'custom-cli-repo', commands: { test: `"${process.execPath}" check.mjs --tampered` } },
      commandTrustStore: trustStore,
    });
    const blockedAfterTamper = await tampered.verify();
    assert.equal(blockedAfterTamper.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 7 (Block 2): real HTTP MCP verifiers (simulated Unity EditMode/PlayMode) plug into ProjectAdapter and drive L2/L3 verification levels', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-mcp-'));
  const mcpState = { editModeFailed: 1, playModeOk: true };
  const stub = await startStubUnityMcpServer(mcpState);
  try {
    const fakeMcpStore = {
      resolve(id) {
        if (id === 'unity-local') return { id: 'unity-local', transport: 'http', url: stub.url, enabled: true };
        return null;
      },
    };
    const unityManifest = {
      name: 'unity-combat-demo',
      archetype: 'game-engine',
      languages: ['csharp'],
      mcpVerifiers: [
        { id: 'unity-editmode', serverId: 'unity-local', tool: 'run_editmode_tests', expectZeroField: 'failed', level: 'L2_ENGINEERING' },
        { id: 'unity-playmode', serverId: 'unity-local', tool: 'run_playmode_smoke', expectOkField: 'ok', level: 'L3_DOMAIN_ACCEPTANCE' },
      ],
    };
    const adapter = createProjectAdapter({ workspace: dir, manifest: unityManifest, mcpStore: fakeMcpStore });

    // Failing EditMode test -> ok=false -> stays at L1_EXECUTION!
    const failedRes = await adapter.verifyMcp();
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.failedCount, 1);
    const levelFailed = evaluateVerificationLevel({ projectManifest: unityManifest, mcpVerification: failedRes });
    assert.equal(levelFailed.level, 'L1_EXECUTION');

    // Fix EditMode tests -> both EditMode (L2) and PlayMode (L3) pass -> L3_DOMAIN_ACCEPTANCE!
    mcpState.editModeFailed = 0;
    const passedRes = await adapter.verifyMcp();
    assert.equal(passedRes.ok, true);
    assert.equal(passedRes.passedCount, 2);
    assert.equal(passedRes.highestLevel, 'L3_DOMAIN_ACCEPTANCE');
    const levelPassed = evaluateVerificationLevel({ projectManifest: unityManifest, mcpVerification: passedRes });
    assert.equal(levelPassed.level, 'L3_DOMAIN_ACCEPTANCE');
    assert.ok(levelPassed.verifiedScopes.some(s => s.includes('MCP 外部宿主领域验收通过')));
  } finally {
    await stub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 7 (Block 3): single_dev_mvp bounded auto-rework automatically fixes failed api_test and runs repo commands.e2e', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-rework-data-'));
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-rework-repo-'));
  let app = null;
  try {
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.name', 'Wave7 Test']);
    git(repoDir, ['config', 'user.email', 'wave7@local.invalid']);
    await mkdir(path.join(repoDir, '.taskflow'), { recursive: true });
    await writeFile(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
      version: 1,
      name: 'rework-repo',
      archetype: 'web-fullstack',
      languages: ['javascript'],
      commands: {
        test: 'node --test unit.test.mjs',
        e2e: 'node --test e2e.test.mjs',
      },
    }, null, 2));
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
      name: 'rework-repo',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node --test unit.test.mjs' },
    }, null, 2));
    await writeFile(path.join(repoDir, 'calc.mjs'), 'export function multiply(a, b) { return a + b; }\n');
    await writeFile(path.join(repoDir, 'unit.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { multiply } from './calc.mjs';
test('multiply works', () => assert.equal(multiply(3, 4), 12));
`);
    await writeFile(path.join(repoDir, 'e2e.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { multiply } from './calc.mjs';
test('e2e flow verifies multiply(6, 7)', () => assert.equal(multiply(6, 7), 42));
`);
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'chore: initial buggy repo']);
    const head = git(repoDir, ['rev-parse', 'HEAD']);

    // Coding call 1 introduces wrong implementation (api_test fails -> auto-rework!)
    // Coding call 2 receives failure diagnostics and fixes calc.mjs -> api_test + repo e2e pass!
    let round = 0;
    let turnInRound = 0;
    const reworkPrompts = [];
    const scriptedLlm = {
      model: 'stub-auto-rework',
      async chat(opts) {
        if (turnInRound === 0) {
          round += 1;
          reworkPrompts.push(JSON.stringify(opts.messages));
        }
        turnInRound += 1;
        if (turnInRound === 1) {
          const code = round === 1
            ? 'export function multiply(a, b) { return a * b + 1; }\n'
            : 'export function multiply(a, b) { return a * b; }\n';
          return {
            content: '',
            toolCalls: [{
              id: `w-${round}`,
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.mjs', content: code }) },
            }],
            receipt: { model: 'stub-auto-rework', inputTokens: 80, outputTokens: 40 },
          };
        }
        turnInRound = 0;
        return {
          content: round === 1 ? 'First attempt complete' : 'Fixed multiply bug after rework diagnostics',
          toolCalls: [],
          receipt: { model: 'stub-auto-rework', inputTokens: 90, outputTokens: 20 },
        };
      },
    };

    app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: () => scriptedLlm });
    const project = await app.store.create({
      name: 'Auto-Rework + Repo E2E',
      source: { content: '修复 multiply(a, b) 返回正确的乘积，并确保 unit.test.mjs 和 e2e.test.mjs 通过。' },
    });

    const run = await app.workflowEngine.startBrownfieldRun(project.id, {
      workflowPreset: 'single_dev_mvp',
      targetRepoPath: repoDir,
      sourceCommit: head,
      enableE2e: true,
      enableReview: false,
      awaitCompletion: true,
    });

    assert.equal(run.status, 'completed', run.automaticDelivery?.error || 'expected auto-rework to recover');
    assert.equal(run.autoReworkCount, 1);
    assert.equal(round, 2);
    assert.match(reworkPrompts[1], /第 1 轮自动返工诊断/u);
    assert.equal(run.nodeTraces.api_test.status, 'passed');
    assert.equal(run.nodeTraces.e2e_test.status, 'passed');
    assert.equal(run.brownfieldState.browserE2e.runner, 'repo-e2e-command');
    assert.equal(run.brownfieldState.browserE2e.realBrowserExecuted, false);
    assert.equal(run.verificationLevel.level, 'L2_ENGINEERING');
  } finally {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Wave 7 (Block 4): HTTP APIs expose commandTrust inspect/approve and project memory for Studio UI', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-api-data-'));
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-api-repo-'));
  let app = null;
  try {
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.name', 'Wave7 API']);
    git(repoDir, ['config', 'user.email', 'wave7@local.invalid']);
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'api-repo', scripts: { test: 'node --test' } }));
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    app = await createApp({ dataDir, teamEnabled: false });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const inspectRes = await fetch(`${baseUrl}/api/git-repos/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoPath: repoDir }),
    });
    assert.equal(inspectRes.status, 200);
    const inspected = await inspectRes.json();
    assert.ok(inspected.commandTrust?.currentFingerprint);
    assert.equal(inspected.commandTrust.approved, false);

    const approveRes = await fetch(`${baseUrl}/api/git-repos/approve-commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoPath: repoDir, fingerprint: inspected.commandTrust.currentFingerprint }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.approved, true);

    const project = await app.store.create({ name: 'Memory API Project', source: { content: 'Test memory API' } });
    app.memoryStore.remember({ projectId: project.id, role: 'coding', category: 'adr', title: '架构约定', content: '使用 ESM 模块' });
    app.memoryStore.saveRoleSession({ projectId: project.id, role: 'dev:coding', executor: 'agy', sessionId: 'conv-123', model: 'gemini-4-neon-medium', turnCount: 2 });

    const memRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.id)}/memory`);
    assert.equal(memRes.status, 200);
    const memBody = await memRes.json();
    assert.equal(memBody.entries.length, 1);
    assert.equal(memBody.sessions.length, 1);
    assert.equal(memBody.sessions[0].sessionId, 'conv-123');
  } finally {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Wave 7 (Unity/MCP store bridge): real createMcpStore resolves via resolveServer and dotnet/manifest test commands parse cleanly', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-unity-bridge-'));
  const stub = await startStubUnityMcpServer({ editModeFailed: 0, playModeOk: true });
  try {
    const mcpStore = await createMcpStore({ directory: path.join(dir, 'mcp') });
    await mcpStore.save({
      revision: 0,
      servers: [
        { id: 'unity-mcp', name: 'Unity MCP', transport: 'http', url: stub.url, enabled: true },
      ],
    });
    const adapter = createProjectAdapter({
      workspace: dir,
      mcpStore,
      manifest: {
        name: 'unity-fighter',
        archetype: 'game-engine',
        mcpVerifiers: [
          { id: 'unity-edit', serverId: 'unity-mcp', tool: 'run_editmode_tests', expectZeroField: 'failed', level: 'L2_ENGINEERING' },
        ],
      },
    });
    const res = await adapter.verifyMcp();
    assert.equal(res.ok, true);
    assert.equal(res.passedCount, 1);

    const parsedDotnet = parseVerifyCommand('dotnet test Tests/FighterCore.Tests/FighterCore.Tests.csproj --nologo');
    assert.equal(parsedDotnet.ok, true);
    assert.equal(parsedDotnet.executable, 'dotnet');

    await mkdir(path.join(dir, '.taskflow'), { recursive: true });
    await writeFile(path.join(dir, '.taskflow', 'project.json'), JSON.stringify({
      version: 1,
      name: 'unity-fighter',
      commands: { test: 'dotnet test Tests/FighterCore.Tests/FighterCore.Tests.csproj --nologo' },
    }));
    const detected = await detectWorktreeVerifyCommand(dir);
    assert.equal(detected.source, '.taskflow/project.json');
    assert.equal(detected.command, 'dotnet test Tests/FighterCore.Tests/FighterCore.Tests.csproj --nologo');
  } finally {
    await stub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Wave 7 (NL Chat-to-MCP & Anti-Idle Retry): parse-intent, quick-add with manifest sync, and native zero-diff 1-time retry', async () => {
  // 1. Deterministic NL parser tests (Unity, injection rejection, preset)
  const unityParsed = parseMcpNaturalLanguageIntent({
    prompt: '帮我接上本机 Unity MCP，项目在 E:\\GameDev\\TaskflowFighter3D',
    detectUnityCli: () => ({ found: true, path: 'C:/Unity/unity.exe' }),
  });
  assert.equal(unityParsed.ok, true);
  assert.equal(unityParsed.draft.id, 'unity-mcp');
  assert.equal(unityParsed.draft.command, 'C:/Unity/unity.exe');
  assert.deepEqual(unityParsed.draft.args, ['mcp', '--project-path', 'E:\\GameDev\\TaskflowFighter3D', '--no-banner']);
  assert.equal(unityParsed.suggestedManifestVerifiers.length, 3);
  assert.equal(unityParsed.requiresConfirmation, true);

  const rejectedCmd = parseMcpNaturalLanguageIntent({ prompt: 'npx -y foo && calc.exe' });
  assert.equal(rejectedCmd.ok, false);

  // Strict main-chat trigger skips normal messages while matching direct MCP connect requests
  const normalChat = parseMcpNaturalLanguageIntent({ prompt: '帮我把这个格斗游戏的跳跃高度调高一点', strictChatTrigger: true });
  assert.equal(normalChat.ok, false);
  assert.equal(normalChat.skipped, true);
  const chatUnity = parseMcpNaturalLanguageIntent({
    prompt: '帮我接一下本机 Unity 的 MCP',
    repoPath: 'E:\\GameDev\\TaskflowFighter3D',
    strictChatTrigger: true,
    detectUnityCli: () => ({ found: true, path: 'C:/Unity/unity.exe' }),
  });
  assert.equal(chatUnity.ok, true);
  assert.equal(chatUnity.draft.id, 'unity-mcp');
  assert.equal(chatUnity.syncRepoPath, 'E:\\GameDev\\TaskflowFighter3D');

  // 2. HTTP parse-intent + quick-add + live probe + manifest sync
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-nl-data-'));
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-nl-repo-'));
  const worktreesDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w7-nl-wt-'));
  const stub = await startStubUnityMcpServer({ editModeFailed: 0, playModeOk: true });
  let app = null;
  try {
    app = await createApp({ dataDir, teamEnabled: false });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const parseRes = await fetch(`${baseUrl}/api/mcp-servers/parse-intent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: `帮我接上 ${stub.url}` }),
    });
    assert.equal(parseRes.status, 200);
    const parsedHttp = await parseRes.json();
    assert.equal(parsedHttp.ok, true);
    assert.equal(parsedHttp.draft.transport, 'http');
    assert.equal(parsedHttp.draft.url, stub.url);

    const addRes = await fetch(`${baseUrl}/api/mcp-servers/quick-add`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        server: { ...parsedHttp.draft, id: 'unity-mcp', name: 'Unity Local HTTP' },
        runProbe: true,
        syncManifestRepoPath: repoDir,
        manifestVerifiers: unityParsed.suggestedManifestVerifiers,
      }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.equal(added.ok, true);
    assert.equal(added.server.id, 'unity-mcp');
    assert.equal(added.manifestSynced.ok, true);
    const syncedManifest = JSON.parse(await readFile(path.join(repoDir, '.taskflow', 'project.json'), 'utf8'));
    assert.ok(syncedManifest.mcpTools.includes('unity-mcp'));
    assert.equal(syncedManifest.mcpVerifiers.length, 3);

    // 3. Native brownfield zero-diff automatic 1-time retry
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.name', 'Retry Test']);
    git(repoDir, ['config', 'user.email', 'retry@local.invalid']);
    await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'retry-repo', scripts: { test: 'node --test' } }));
    await writeFile(path.join(repoDir, 'app.mjs'), 'export const v = 1;\n');
    await writeFile(path.join(repoDir, 'app.test.mjs'), 'import test from "node:test"; import assert from "node:assert/strict"; import { v } from "./app.mjs"; test("v", () => assert.equal(v, 2));\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    let calls = 0;
    const flakyNativeLlm = {
      nativeAgent: true,
      async chat({ messages }) {
        calls += 1;
        assert.match(messages[0].content, /non-interactive/iu);
        if (calls === 1) return { content: 'checked repo', changes: [] };
        assert.match(messages[1].content, /重要纠偏/u);
        return { content: 'updated app.mjs', changes: [{ path: 'app.mjs', content: 'export const v = 2;\n' }] };
      },
    };
    const bf = await runBrownfieldDeliveryStep({
      llm: flakyNativeLlm,
      repoPath: repoDir,
      requirements: 'Update v from 1 to 2',
      worktreesRoot: worktreesDir,
      runId: 'retry-check-1',
    });
    assert.equal(calls, 2);
    assert.equal(bf.ok, true);
    assert.ok(bf.diff.changedFiles.includes('app.mjs'));
  } finally {
    if (app) await app.close();
    await stub.close();
    await rm(worktreesDir, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

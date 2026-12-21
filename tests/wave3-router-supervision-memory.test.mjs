import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { chooseUniversalStrategy } from '../lib/agentic/workflow/strategy.mjs';
import { recomputeRuntimeTopology, selectInitialTopology } from '../lib/agentic/workflow/topology-router.mjs';
import { inspectWorkerOutput } from '../lib/agentic/workflow/worker-supervisor.mjs';
import { verifyExecutorPostRunBoundary } from '../lib/agentic/executors/executor-protocol.mjs';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';

test('Wave 3: upgraded main router supports brownfield/custom stacks and dynamic topology switching with stop-loss', () => {
  const repoStrat = chooseUniversalStrategy({
    requirements: '给现有 Vue + FastAPI 仓库增加导出功能并补充过滤条件',
    isRepository: true,
    manifest: { archetype: 'web-fullstack' },
  });
  assert.equal(repoStrat.mode, 'modular');
  assert.equal(repoStrat.intake, 'repository_onboard');

  assert.equal(selectInitialTopology({ isUnfamiliarRepo: true }).mode, 'parallel_recon');
  assert.equal(selectInitialTopology({ tasks: [{ id: 'A' }, { id: 'B' }], hasSharedContracts: true, contractsFrozen: false }).mode, 'contract_first');
  assert.equal(selectInitialTopology({
    tasks: [
      { id: 'A', writePaths: ['frontend/src/App.tsx'] },
      { id: 'B', writePaths: ['backend/src/routes.py'] },
    ],
    hasSharedContracts: true,
    contractsFrozen: true,
  }).mode, 'parallel_worktree');

  // Dynamic runtime reactions
  const conflict = recomputeRuntimeTopology({ currentMode: 'parallel_worktree', event: { kind: 'merge_conflict' } });
  assert.equal(conflict.mode, 'serial_conflict_recovery');
  assert.equal(conflict.maxConcurrency, 1);

  const diag = recomputeRuntimeTopology({ currentMode: 'parallel_worktree', metrics: { sameFailureCount: 2 } });
  assert.equal(diag.mode, 'diagnostic_assist');
  assert.equal(diag.action, 'add_readonly_diagnostician');

  const stale = recomputeRuntimeTopology({ currentMode: 'parallel_worktree', event: { kind: 'stage_scoped_assertion_conflict' } });
  assert.equal(stale.action, 'adjudicate_stale_assertion');

  const stopped = recomputeRuntimeTopology({ currentMode: 'parallel_worktree', budget: { remainingCalls: 0 } });
  assert.equal(stopped.circuitBroken, true);
  assert.equal(stopped.action, 'circuit_break_pause');
});

test('Wave 3: worker supervisor deterministically catches empty diffs, stubs, out-of-scope writes, and frozen test tampering', () => {
  const clean = inspectWorkerOutput({
    task: { writePaths: ['src/auth.mjs'] },
    touchedPaths: ['src/auth.mjs'],
    diffText: "+export const columns = ['todo', 'doing', 'done'];\n+export function verifyToken(t) { return Boolean(t); }\n",
    verificationRun: { executed: true, ok: true },
    frozenTestPaths: ['tests/frozen.test.mjs'],
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.recommendedAction, 'accept');

  const bad = inspectWorkerOutput({
    task: { writePaths: ['src/auth.mjs'] },
    touchedPaths: ['src/auth.mjs', 'tests/frozen.test.mjs', 'src/unrelated.mjs'],
    diffText: '+export function verifyToken() { throw new Error("not implemented"); }\n',
    verificationRun: { executed: false, ok: false },
    frozenTestPaths: ['tests/frozen.test.mjs'],
  });
  assert.equal(bad.ok, false);
  const codes = bad.violations.map(v => v.code);
  assert.ok(codes.includes('placeholder_only'));
  assert.ok(codes.includes('frozen_test_tampering'));
  assert.ok(codes.includes('out_of_scope_write'));
  assert.ok(codes.includes('unverified_submission'));
  assert.equal(bad.recommendedAction, 'quarantine_and_reject');

  const relocated = inspectWorkerOutput({
    task: { writePaths: ['Assets/Tests/EditMode/Feature.asmdef', 'Assets/Tests/EditMode/FeatureTests.cs'] },
    touchedPaths: ['Assets/Tests/EditMode/Aegis/Feature.asmdef', 'Assets/Tests/EditMode/Aegis/FeatureTests.cs'],
    diffText: '+{"name":"Feature"}\n',
    verificationRun: { executed: true, ok: true },
  });
  assert.equal(relocated.ok, true);

  const sneaky = inspectWorkerOutput({
    task: { writePaths: ['Assets/Tests/EditMode/FeatureTests.cs'] },
    touchedPaths: ['Assets/Tests/EditMode/Aegis/Unrelated.cs'],
    diffText: '+class Unrelated {}\n',
    verificationRun: { executed: true, ok: true },
  });
  assert.equal(sneaky.ok, false);
  assert.ok(sneaky.violations.some(v => v.code === 'out_of_scope_write'));

  const boundaryOk = verifyExecutorPostRunBoundary({
    beforeHashes: { 'Assets/Tests/EditMode/Aegis/FeatureTests.cs': 'before' },
    afterHashes: { 'Assets/Tests/EditMode/Aegis/FeatureTests.cs': 'after' },
    allowedWritePaths: ['Assets/Tests/EditMode/FeatureTests.cs'],
    readOnly: false,
  });
  assert.equal(boundaryOk.ok, true);
});

test('Wave 3: dual-layer persistent project/role memory survives restarts, model switches, context rot, and hub-and-spoke handoff', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-w3-mem-'));
  const dbPath = path.join(dir, 'project-memory.sqlite');
  let store1 = null;
  let store2 = null;
  try {
    store1 = openProjectMemoryStore(dbPath);
    const oldMem = store1.remember({
      projectId: 'proj-erp',
      role: 'developer',
      category: 'adr',
      modulePath: 'backend/auth',
      title: 'Token 签发策略',
      content: '初版使用内存 Map 存会话',
      sourceRunId: 'run-1',
    });
    store1.supersede(oldMem.id, {
      projectId: 'proj-erp',
      role: 'developer',
      category: 'adr',
      modulePath: 'backend/auth',
      title: 'Token 签发策略 v2',
      content: '改为 SQLite 持久化会话并启用多租户 tenant_id 隔离',
      sourceRunId: 'run-2',
    });
    store1.remember({
      projectId: 'proj-erp',
      role: 'shared',
      category: 'pitfall',
      modulePath: 'backend/auth',
      title: 'SQLite 外键约束',
      content: '删除租户前必须先清理 sessions 表',
      sourceRunId: 'run-2',
    });
    store1.saveRoleSession({
      projectId: 'proj-erp',
      role: 'developer',
      executor: 'codex',
      sessionId: 'thread-abc-123',
      model: 'gpt-6.3',
      turnCount: 8,
      contextTokens: 32_000,
      lastCommit: 'deadbeef',
    });
    const msg = store1.postCollaboration({
      projectId: 'proj-erp',
      runId: 'run-2',
      kind: 'ask',
      fromRole: 'developer',
      toRole: 'supervisor',
      taskId: 'TASK-02',
      body: '租户注销是否需要级联删除审计日志？',
    });
    store1.replyCollaboration(msg.id, '禁止删除审计日志，仅软删除租户记录。');
    store1.close();
    store1 = null;

    // Re-open in a fresh process / next week
    store2 = openProjectMemoryStore(dbPath);
    // Same executor + healthy window -> resume native handle!
    const resumed = store2.resolveRoleSession({
      projectId: 'proj-erp',
      role: 'developer',
      executor: 'codex',
      model: 'gpt-6.3',
      paths: ['backend/auth/login.mjs'],
    });
    assert.equal(resumed.action, 'resume');
    assert.equal(resumed.session.sessionId, 'thread-abc-123');
    assert.equal(resumed.injectedMemories.length, 2);
    assert.ok(resumed.injectedMemories.every(m => m.id !== oldMem.id));

    // Switched model / executor -> graceful fresh session with structured long-term memory injected!
    const switched = store2.resolveRoleSession({
      projectId: 'proj-erp',
      role: 'developer',
      executor: 'antigravity',
      model: 'gemini-4',
      paths: ['backend/auth/tenant.mjs'],
    });
    assert.equal(switched.action, 'fresh_with_memory');
    assert.equal(switched.reason, 'executor_switched');
    assert.match(switched.promptContext, /多租户 tenant_id 隔离/u);
    assert.match(switched.promptContext, /SQLite 外键约束/u);

    // Context rot guard -> excessive turns triggers fresh_with_memory
    store2.saveRoleSession({
      projectId: 'proj-erp',
      role: 'developer',
      executor: 'codex',
      sessionId: 'thread-old-bloated',
      model: 'gpt-6.3',
      turnCount: 30,
      contextTokens: 150_000,
    });
    const guarded = store2.resolveRoleSession({ projectId: 'proj-erp', role: 'developer', executor: 'codex', model: 'gpt-6.3' });
    assert.equal(guarded.action, 'fresh_with_memory');
    assert.equal(guarded.reason, 'turn_limit_context_rot_guard');

    // Collaboration ledger persisted across restart
    const ledger = store2.listCollaboration({ projectId: 'proj-erp', runId: 'run-2' });
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].status, 'answered');
    assert.match(ledger[0].replyBody, /禁止删除审计日志/u);
  } finally {
    if (store1) store1.close();
    if (store2) store2.close();
    await rm(dir, { recursive: true, force: true });
  }
});

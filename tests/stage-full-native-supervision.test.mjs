import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import { createNativeCoder, createNativeReader, createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { chooseStrategy } from '../lib/agentic/workflow/strategy.mjs';
import { captureRequirements } from '../lib/agentic/spec/intake.mjs';
import { findUnmappedPrdItems } from '../lib/agentic/nodes/spec.mjs';
import { normalizeTaskDag } from '../lib/agentic/planning.mjs';
import { buildRtmMatrix } from '../lib/agentic/reports/rtm.mjs';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { adviseInterruptedTask, reviewMilestoneTransition } from '../lib/agentic/review/stage-supervision.mjs';
import { reviewStageDiff } from '../lib/agentic/review/stage-diff-review.mjs';
import { stageConflict, analyzeStageImpact } from '../lib/agentic/review/impact.mjs';
import { runDesignReviewGate } from '../lib/agentic/design-review.mjs';
import { generateAcceptanceScripts } from '../lib/agentic/acceptance.mjs';
import { ACCEPTANCE_POLICY_HASH } from '../lib/agentic/acceptance/validation.mjs';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';

test('all-role native routing enables Antigravity native mode for every step and reuses per-seat conversations', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-all-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'a.js'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'b.js'), 'export const b = 2;\n');

  const registry = {
    view: () => [{ id: 'cli-agy', key: 'agy', configured: true, role: true, defaultModel: 'gemini-4-neon-medium', supportedEfforts: ['medium'] }],
    resolve: (_id, { model }) => ({ model, baseUrl: 'https://agy.local.invalid', cliKey: 'agy' }),
    requireLaunch: () => ({ key: 'agy', command: 'agy.exe', prefix: [] }),
  };
  const sessions = createNativeSessions();
  const routes = createDesktopWorkflows(registry, {}, sessions);
  const sel = routes.select({ targetId: 'cli-agy', model: 'gemini-4-neon-medium', reasoningEffort: 'medium' });
  assert.equal(sel.executor, 'native');

  for (const [role, nodeId, expectReadOnly] of [
    ['spec', 'meeting', true],
    ['spec', 'spec', true],
    ['engineering', 'planning', true],
    ['review', 'design_review', true],
    ['coding', 'coding', false],
    ['verification', 'api_test', true],
    ['verification', 'e2e_test', true],
    ['review', 'review', true],
  ]) {
    const provider = routes.resolve(role, sel, { id: 'run-1', projectId: 'proj-1' }, { nodeId });
    assert.equal(provider.nativeAgent, true, `${nodeId} must be native`);
    assert.equal(Boolean(provider.readOnly), expectReadOnly, `${nodeId} readOnly mismatch`);
  }

  // Verify per-owner conversation memory on native coder and supervisor reader
  const seenCoderResumes = [];
  let seq = 0;
  const coder = createNativeCoder({
    launch: { key: 'agy', command: 'agy.exe', prefix: [] },
    model: 'gemini-4-neon-medium',
    run: { id: 'run-1', projectId: 'proj-1' },
    nativeSessions: sessions,
    execute: async ({ cwd, resumeConversationId }) => {
      seenCoderResumes.push(resumeConversationId ?? null);
      await writeFile(path.join(cwd, 'a.js'), `export const a = ${++seq};\n`);
      return { text: 'ok', conversationId: resumeConversationId || `cid-dev-${seq}`, usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 8 } };
    },
  });
  await coder.chat({
    purpose: 't1', messages: [{ role: 'user', content: 'card 1' }],
    nativeTask: { workspace: root, taskId: 'TASK-001', owner: '开发01', writePaths: ['a.js'], canWrite: p => p === 'a.js' },
  });
  await coder.chat({
    purpose: 't2', messages: [{ role: 'user', content: 'card 2' }],
    nativeTask: { workspace: root, taskId: 'TASK-002', owner: '开发01', writePaths: ['a.js'], canWrite: p => p === 'a.js' },
  });
  await coder.chat({
    purpose: 't3', messages: [{ role: 'user', content: 'card 3' }],
    nativeTask: { workspace: root, taskId: 'TASK-003', owner: '开发02', writePaths: ['a.js'], canWrite: p => p === 'a.js' },
  });
  assert.deepEqual(seenCoderResumes, [null, 'cid-dev-1', null]);

  const seenSupResumes = [];
  const supervisor = createNativeReader({
    launch: { key: 'agy', command: 'agy.exe', prefix: [] },
    model: 'gemini-4-neon-medium',
    role: 'engineering',
    scope: { nodeId: 'planning', files: [{ path: 'a.js', content: 'export const a = 1;' }] },
    run: { id: 'run-1', projectId: 'proj-1' },
    nativeSessions: sessions,
    execute: async ({ resumeConversationId, readOnly }) => {
      assert.equal(readOnly, true);
      seenSupResumes.push(resumeConversationId ?? null);
      return { text: '{"ok":true}', conversationId: resumeConversationId || 'cid-sup-1', usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 7 } };
    },
  });
  await supervisor.chat({ purpose: 'plan', jsonMode: true, messages: [{ role: 'user', content: 'plan' }] });
  await supervisor.chat({ purpose: 'triage', jsonMode: true, messages: [{ role: 'user', content: 'triage' }] });
  assert.deepEqual(seenSupResumes, [null, 'cid-sup-1']);
});

test('adaptive strategy routes clear requirements to source baseline and strips post-release handoff tail', () => {
  const clearReq = [
    '交付本机社团器材借用台 Web 应用，免登录，SQLite 持久化。',
    '器材按编号唯一登记，借用按公历日期闭区间防冲突，支持取消与归还。',
    '请用实际操作和测试确认。交付后在原会话给我一份含实际检查结果、版本和仍未验证事项的交接说明。',
  ].join('');
  const strat = chooseStrategy({ adaptive: true, requirements: clearReq });
  assert.equal(strat.intake, 'source');
  const cap = captureRequirements(clearReq);
  assert.equal(cap.prd.inScope.length, 1);
  assert.ok(!cap.prd.inScope[0].requirement.includes('交接说明'));

  const spec = {
    requirements: [
      { id: 'REQ-001', title: '底座', sourceQuote: '交付本机社团器材借用台 Web 应用，免登录，SQLite 持久化。' },
      { id: 'REQ-002', title: '借用', sourceQuote: '器材按编号唯一登记，借用按公历日期闭区间防冲突，支持取消与归还。' },
    ],
  };
  assert.deepEqual(findUnmappedPrdItems(spec, cap), []);

  const riskyReq = '建设多用户权限隔离审批系统，含支付退款流程，权限细则待确认？';
  const riskyStrat = chooseStrategy({ adaptive: true, requirements: riskyReq });
  assert.equal(riskyStrat.intake, 'focused_roundtable');
});

test('RTM marks system-inferred task links explicitly, blocks unverified inferred status, and renders decisions', () => {
  const spec = {
    title: 'Demo',
    requirements: [
      { id: 'REQ-001', title: '已规划需求', description: 'A' },
      { id: 'REQ-002', title: '遗漏被自动挂靠需求', description: 'B' },
    ],
  };
  const tasks = normalizeTaskDag([
    { id: 'TASK-001', title: '实现 A', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] },
  ], spec);
  assert.deepEqual(tasks[0].inferredRequirementIds, ['REQ-002']);
  assert.equal(tasks[0].requirementSources['REQ-001'], 'explicit_plan');
  assert.equal(tasks[0].requirementSources['REQ-002'], 'system_inferred');

  const rtm = buildRtmMatrix({
    spec,
    tasks,
    candidateFiles: [{ path: 'src/app.mjs', content: 'export {}' }],
    decisions: [{ id: 'D-001', topic: '需求分流', ruling: '原文基线', rationale: '需求清晰', owner: '主 Agent' }],
  });
  const row2 = rtm.rows.find(r => r.reqId === 'REQ-002');
  assert.equal(row2.linkProvenance, 'system_inferred');
  assert.equal(row2.status, 'untested');
  assert.match(row2.executionSummary, /系统推断/u);
  assert.match(rtm.markdown, /关键决策追踪/u);
  assert.match(rtm.markdown, /D-001/u);
});

test('fault injection: active supervisor dynamically splits a stalled multi-file card and replays cleanly', async () => {
  const config = stageFixture();
  // Give T1 two files so supervisor can dynamically split one file onto Bob.
  config.plan.tasks[1].writePaths = ['src/f1.mjs', 'src/f1-helper.mjs'];
  config.plan.tasks[1].outputs = ['src/f1.mjs', 'src/f1-helper.mjs'];
  const io = stageAdapters();
  const decisions = [];
  const baseDevelop = io.develop;
  let t1Attempts = 0;
  io.develop = async job => {
    if (job.task.id === 'T1' && ++t1Attempts === 1) {
      return { ok: false, stall: 'native_timeout', turns: 1, error: 'Antigravity CLI 执行超时。' };
    }
    return baseDevelop(job);
  };
  io.supervise = job => adviseInterruptedTask(job, {
    async chat() {
      return {
        content: JSON.stringify({
          action: 'split',
          splitPath: 'src/f1-helper.mjs',
          title: '先独立实现辅助模块 f1-helper',
          owner: 'Bob',
          note: '先交付 src/f1-helper.mjs，降低 T1 单卡复杂度',
          reason: '原卡含两文件且单轮超时，拆出辅助文件由空闲开发并行推进',
        }),
      };
    },
  });
  io.onDecision = d => decisions.push(d);

  const { state, candidate } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  assert.equal(state.status, 'completed');
  assert.ok(state.events.some(e => e.type === 'supervisor_split'));
  assert.ok(decisions.some(d => d.ruling.includes('动态拆卡')));
  assert.ok(candidate.files.some(f => f.path === 'src/f1-helper.mjs'));
  assert.ok(candidate.files.some(f => f.path === 'src/f1.mjs'));
});

test('fault injection: cross-stage defect recall triggers milestone check-in and preserves independent work', async () => {
  const config = stageFixture();
  config.plan.tasks.push({
    ...config.plan.tasks[2],
    id: 'T3',
    title: 'Independent V2 module',
    owner: 'Lin',
    dependsOn: ['T0'],
    sharedEntities: [],
    writePaths: ['src/f3.mjs'],
    requirementIds: ['R3'],
  });
  const io = stageAdapters();
  const decisions = [];
  let v1FailedOnce = false;
  const baseVerify = io.verify;
  io.verify = async job => {
    if (job.base.version === 'V1' && !v1FailedOnce) {
      v1FailedOnce = true;
      return { ok: false, digest: job.base.digest, error: 'V1 business bug', issue: { paths: ['src/f1.mjs'] }, suite: { id: 'V1' } };
    }
    return baseVerify(job);
  };
  io.milestoneCheck = job => reviewMilestoneTransition(job, {
    async chat() {
      return {
        content: JSON.stringify({
          summary: 'V1 修复完成，同步防踩坑说明给 V2 待派任务',
          handoffNotes: [{ taskId: 'T2', note: '复用 V1.1 最新边界校验逻辑' }],
          rebalance: [],
        }),
      };
    },
  });
  io.onDecision = d => decisions.push(d);

  const { state } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  assert.equal(state.status, 'completed');
  assert.ok(state.events.some(e => e.type === 'recall'));
  assert.ok(state.events.some(e => e.type === 'supervisor_checkin'));
  assert.ok(decisions.some(d => d.topic.includes('精准召回')));
  assert.ok(decisions.some(d => d.topic.includes('阶段交接复盘')));
});

test('final HTTP acceptance reuses verified stage suites with zero redundant calls when matrix is covered', async () => {
  const stageCode = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson, resetApp, restartApp } from "./harness.mjs";',
    'test("[REQ-001][TM-001] create and persist", async () => {',
    '  await resetApp();',
    '  const r = await requestJson("/api/items", { method: "POST", body: { name: "x" } });',
    '  assert.equal(r.status, 201);',
    '  await restartApp();',
    '  const g = await requestJson("/api/items");',
    '  assert.equal(g.status, 200);',
    '});',
  ].join('\n');
  let llmCalls = 0;
  const res = await generateAcceptanceScripts({
    llm: {
      verificationNative: true,
      async chat() {
        llmCalls++;
        throw new Error('Should not regenerate already-covered HTTP tests');
      },
    },
    reuseStageHttp: true,
    stageSuites: [{ id: 'V0', policyHash: ACCEPTANCE_POLICY_HASH, httpTestCode: stageCode, requirementIds: ['REQ-001'] }],
    requirements: 'Create items and persist across restart',
    spec: {
      title: 'Items',
      persistenceRequired: true,
      requirements: [{ id: 'REQ-001', title: 'Create items', description: 'Create items' }],
      apiRoutes: ['GET /api/items', 'POST /api/items'],
    },
    testPlan: {
      testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: 'create', expectedResult: '201' }],
    },
    candidateFiles: [{ path: 'src/app.mjs', content: 'export async function createApp(){}' }],
  });
  assert.equal(llmCalls, 0);
  assert.ok(res.httpTestCode.includes('[TM-001]'));
});

test('native read-only review consolidates multi-file candidate into 1 shard instead of 8 fragments', async () => {
  const candidateFiles = Array.from({ length: 12 }, (_, i) => ({
    path: `src/mod-${i}.mjs`,
    content: `export function fn${i}(x) {\n  return x + ${i};\n}\n`.repeat(20),
  }));
  let calls = 0;
  const record = await runReviewSeat({
    seat: null,
    llm: {
      nativeAgent: true,
      async chat() {
        calls++;
        return { content: JSON.stringify({ verdict: 'pass', summary: '全部模块检查通过', issues: [] }) };
      },
    },
    requirements: 'Demo app',
    candidateFiles,
    httpTestCode: 'import test from "node:test"; test("ok", () => {});',
    browserTestCode: 'import { test } from "./fixtures.mjs"; test("ok", () => {});',
    executionResult: { allPassed: true, http: { ok: true, passed: 1, failed: 0, cases: [] }, browserSuite: { ok: true, passed: 1, failed: 0, cases: [] } },
    resolvedStaticAudit: { passed: true, errorCount: 0, warnCount: 0, findings: [], metrics: { totalFiles: 12, totalSloc: 240, kloc: 0.24 }, lint: { status: 'completed', errorCount: 0, warnCount: 0, findings: [] } },
    previousIssues: [],
    bugTracker: [],
    reviewScope: { mode: 'full', files: candidateFiles, changes: [] },
    knowledge: null,
    attempt: 1,
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    receipts: [],
  });
  assert.equal(record.verdict, 'pass');
  assert.equal(calls, 1);
});

test('stage diff review downgrades out-of-scope defects, blocks verified P0 defects, and forwards P1 advisories to next stage', async () => {
  const ctx = {
    spec: {
      requirements: [
        { id: 'R0', title: 'Base', description: 'Base setup' },
        { id: 'R1', title: 'Loans', description: 'Loan booking' },
      ],
    },
    taskPlan: {
      stages: [
        { id: 'V0', index: 0, goal: 'Base', requirementIds: ['R0'], taskIds: ['T0'] },
        { id: 'V1', index: 1, goal: 'Loans', requirementIds: ['R1'], taskIds: ['T1'] },
      ],
      tasks: [
        { id: 'T0', stageIndex: 0, writePaths: ['src/app.mjs'] },
        { id: 'T1', stageIndex: 1, writePaths: ['src/loans.mjs'] },
      ],
    },
  };
  const job = {
    stage: ctx.taskPlan.stages[0],
    previousFiles: [],
    base: { commit: 'a'.repeat(40), digest: 'b'.repeat(64), files: [{ path: 'src/app.mjs', content: 'export const ok = true;\n' }] },
    signal: AbortSignal.timeout(5000),
  };

  // 1) Out-of-scope defect targeting R1 / non-existent file is downgraded to advisory (zero false recall)
  const safeRes = await reviewStageDiff(ctx, job, {
    reviewer: () => ({
      async chat() {
        return {
          content: JSON.stringify({
            verdict: 'fail',
            summary: '未来阶段功能尚未实现',
            blockingDefects: [{ key: 'future_gap', title: '缺少 V1 借用模块', detail: 'V1 还没写', paths: ['src/loans.mjs'], requirementIds: ['R1'] }],
            advisories: [{ title: '补齐注释', detail: '建议补充导出说明', targetPath: 'src/app.mjs' }],
          }),
        };
      },
    }),
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.diffReview.verdict, 'pass');
  assert.equal(safeRes.diffReview.advisories.length, 2);

  // 2) Verified in-scope P0 defect on src/app.mjs blocks promotion cleanly
  const p0Res = await reviewStageDiff(ctx, job, {
    reviewer: () => ({
      async chat() {
        return {
          content: JSON.stringify({
            verdict: 'fail',
            summary: 'V0 接口未校验重复编号',
            blockingDefects: [{ key: 'dup_code', title: '缺少唯一性检查', detail: 'src/app.mjs 未捕获唯一约束', paths: ['src/app.mjs'], requirementIds: ['R0'] }],
            advisories: [],
          }),
        };
      },
    }),
  });
  assert.equal(p0Res.ok, false);
  assert.deepEqual(p0Res.issue.paths, ['src/app.mjs']);
  assert.deepEqual(p0Res.issue.requirementIds, ['R0']);

  // 3) P1 advisories from V0 diffReview are forwarded to V1 pending tasks during promote
  const config = stageFixture({ maxDevelopers: 2, allowMvpOverlap: true });
  const io = stageAdapters();
  const baseVerify = io.verify;
  io.verify = async verifyJob => {
    const res = await baseVerify(verifyJob);
    if (verifyJob.base.version === 'V0') {
      return {
        ...res,
        diffReview: {
          stageId: 'V0', commit: verifyJob.base.commit, digest: verifyJob.base.digest,
          verdict: 'pass', summary: 'V0 diff 审查通过', reviewedPaths: ['src/app.mjs'],
          advisories: [{ title: '统一错误码', detail: '409 错误体统一返回 error 字段', targetPath: 'src/app.mjs' }],
        },
      };
    }
    return res;
  };
  const { state } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  assert.equal(state.status, 'completed');
  assert.ok(state.events.some(e => e.type === 'stage_diff_reviewed'));
});

test('seat session context soft-cap resets conversation above threshold and passes concise handoff summary', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-seat-cap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'a.js'), 'export const a = 1;\n');
  const sessions = createNativeSessions();
  const seen = [];
  let callIndex = 0;
  const coder = createNativeCoder({
    launch: { key: 'agy', command: 'agy.exe', prefix: [] },
    model: 'gemini-4-neon-medium',
    reasoningEffort: 'medium',
    run: { projectId: 'p-cap', id: 'r-cap' },
    nativeSessions: sessions,
    seatContextSoftCap: 1000,
    execute: async opts => {
      callIndex++;
      seen.push({ resumeConversationId: opts.resumeConversationId ?? null, prompt: opts.prompt });
      return {
        text: `completed turn ${callIndex} with key endpoint /api/equipment`,
        conversationId: `conv-${callIndex}`,
        usage: { inputTokens: callIndex === 2 ? 1500 : 400, outputTokens: 100 },
      };
    },
  });
  const baseTask = {
    taskId: 'TASK-001', owner: '开发01', workspace: root, writePaths: ['a.js'], canWrite: p => p === 'a.js',
  };
  await coder.chat({ purpose: 'coding_1', messages: [{ role: 'user', content: 'turn 1' }], nativeTask: baseTask });
  await coder.chat({ purpose: 'coding_2', messages: [{ role: 'user', content: 'turn 2' }], nativeTask: { ...baseTask, taskId: 'TASK-002' } });
  await coder.chat({ purpose: 'coding_3', messages: [{ role: 'user', content: 'turn 3' }], nativeTask: { ...baseTask, taskId: 'TASK-003' } });

  assert.equal(seen[0].resumeConversationId, null);
  assert.equal(seen[1].resumeConversationId, 'conv-1'); // reused under cap (400 < 1000)
  assert.equal(seen[2].resumeConversationId, null); // reset after cap hit (1500 >= 1000)
  assert.ok(seen[2].prompt.includes('Prior seat handoff'));
  assert.ok(seen[2].prompt.includes('/api/equipment'));
});

test('adaptive design review skips redundant pre-repair QA audit when deterministic coverage already flags exact gaps', async () => {
  const purposes = [];
  const report = await runDesignReviewGate({
    adaptive: true,
    requirements: 'Create items',
    spec: {
      title: 'Items',
      persistenceRequired: false,
      requirements: [{ id: 'REQ-001', title: 'Create item', description: 'POST /api/items' }],
      apiRoutes: ['POST /api/items'],
      uiFlows: ['打开页面创建条目'],
    },
    taskPlan: {
      source: 'supervised-stages',
      architecture: { overview: 'simple', persistence: 'none', layers: [] },
      tasks: [{ id: 'TASK-001', title: 'Build', description: 'Build', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/a.test.mjs'], acceptance: ['ok'] }],
    },
    llm: {
      async chat({ purpose }) {
        purposes.push(purpose);
        if (purpose === 'design_review_gate') {
          return {
            content: JSON.stringify({
              verdict: 'pass',
              summary: '结构通过',
              checklist: [
                { id: 'DR-01', item: '覆盖', status: 'pass', evidence: 'ok' },
                { id: 'DR-02', item: '数据', status: 'pass', evidence: 'ok' },
                { id: 'DR-03', item: 'API', status: 'pass', evidence: 'ok' },
                { id: 'DR-04', item: 'UI', status: 'pass', evidence: 'ok' },
                { id: 'DR-05', item: '路径', status: 'pass', evidence: 'ok' },
                { id: 'DR-06', item: '安全', status: 'deferred', evidence: '未编码' },
              ],
              blockingFindings: [],
              testPlan: {
                testStrategy: { unit: 'u', api: 'a', e2e: 'e' },
                testMatrix: [
                  { id: 'TM-001', reqId: 'REQ-001', dimension: '创建', scenario: '正常创建', inputType: 'positive', viewport: 'api', expectedResult: '201' },
                  { id: 'TM-002', reqId: 'REQ-001', dimension: '非法', scenario: '空名称拒绝', inputType: 'negative', viewport: 'api', expectedResult: '400' },
                ],
                exitCriteria: [{ key: 'p0_verified', criterion: 'P0' }],
              },
              risks: [],
            }),
          };
        }
        if (purpose === 'design_review_test_plan_repair') {
          return {
            content: JSON.stringify({
              additions: [
                { id: 'TM-003', reqId: 'REQ-001', dimension: '边界', scenario: '超长名称边界', inputType: 'boundary', viewport: 'api', expectedResult: '400' },
              ],
            }),
          };
        }
        throw new Error('Unexpected purpose: ' + purpose);
      },
    },
  });
  assert.equal(report.verdict, 'pass');
  assert.deepEqual(purposes, ['design_review_gate', 'design_review_test_plan_repair']);
});

test('same-stage backend and frontend tasks run in parallel against frozen api:* contract while cross-stage recall remains intact', () => {
  const backend = {
    id: 'TASK-002', stageIndex: 1, owner: '开发02', dependsOn: ['TASK-001'],
    writePaths: ['src/loans.mjs'], reads: ['src/db.mjs'], sharedEntities: ['api:loans-create'], consumes: ['db:loans'],
    requirementIds: ['REQ-003'],
  };
  const frontend = {
    id: 'TASK-003', stageIndex: 1, owner: '开发03', dependsOn: ['TASK-001'],
    writePaths: ['public/loans.js'], reads: ['public/index.html'], sharedEntities: ['ui:loans-form'], consumes: ['api:loans-create'],
    requirementIds: ['REQ-003'],
  };
  const v2Consumer = {
    id: 'TASK-005', stageIndex: 2, owner: '开发03', dependsOn: ['TASK-003'],
    writePaths: ['public/ledger.js'], reads: [], sharedEntities: ['ui:ledger'], consumes: ['api:loans-create'],
    requirementIds: ['REQ-005'],
  };
  assert.equal(stageConflict(backend, frontend), null);
  assert.equal(stageConflict(frontend, backend), null);
  const impact = analyzeStageImpact({ tasks: [backend, frontend, v2Consumer], index: 1, issue: { paths: ['src/loans.mjs'] } });
  assert.deepEqual(impact.recalled, ['TASK-005']);
});

test('native incremental review consolidates 40+ function hunks into 1 single shard', async () => {
  const files = Array.from({ length: 45 }, (_, i) => ({
    path: `src/mod-${i % 10}.mjs`,
    startLine: i * 10 + 1,
    endLine: i * 10 + 8,
    content: `${i * 10 + 1}: export function fn${i}(x) { return x + ${i}; }`,
  }));
  const changes = Array.from({ length: 10 }, (_, i) => ({
    path: `src/mod-${i}.mjs`, startLine: 1, endLine: 20, patch: `@@ -1,2 +1,2 @@\n+export const v${i} = ${i};`, deleted: false,
  }));
  let calls = 0;
  const record = await runReviewSeat({
    seat: null,
    llm: {
      nativeAgent: true,
      async chat() {
        calls++;
        return { content: JSON.stringify({ verdict: 'pass', summary: '增量审查 1 分片通过', issues: [] }) };
      },
    },
    requirements: 'Demo incremental app',
    candidateFiles: Array.from({ length: 10 }, (_, i) => ({ path: `src/mod-${i}.mjs`, content: `export const v${i} = ${i};\n` })),
    httpTestCode: 'import test from "node:test"; test("ok", () => {});',
    browserTestCode: 'import { test } from "./fixtures.mjs"; test("ok", () => {});',
    executionResult: { allPassed: true, http: { ok: true, passed: 1, failed: 0, cases: [] }, browserSuite: { ok: true, passed: 1, failed: 0, cases: [] } },
    resolvedStaticAudit: { passed: true, errorCount: 0, warnCount: 0, findings: [], metrics: { totalFiles: 10, totalSloc: 200, kloc: 0.2 }, lint: { status: 'completed', errorCount: 0, warnCount: 0, findings: [] } },
    previousIssues: [],
    bugTracker: [],
    reviewScope: { mode: 'incremental', baseCommit: 'c'.repeat(40), candidateCommit: 'a'.repeat(40), files, changes },
    knowledge: null,
    attempt: 1,
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    receipts: [],
  });
  assert.equal(record.verdict, 'pass');
  assert.equal(calls, 1);
});

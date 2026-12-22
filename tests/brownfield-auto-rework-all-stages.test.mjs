import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { detectWorktreeVerifyCommand, parseVerifyCommand } from '../lib/agentic/workflow/brownfield-verification.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { runRepoVerifyCommand } from '../lib/agentic/brownfield.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createSampleRepo(prefix = 'tf-all-rework-') {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Rework Test']);
  git(repoDir, ['config', 'user.email', 'rework@local.invalid']);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'all-rework-repo',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test calc.test.mjs' },
  }, null, 2));
  await writeFile(path.join(repoDir, 'calc.mjs'), 'export function compute(a, b) { return a + b; }\n');
  await writeFile(path.join(repoDir, 'calc.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { compute } from './calc.mjs';
test('compute returns product', () => assert.equal(compute(3, 4), 12));
`);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return { repoDir, head: git(repoDir, ['rev-parse', 'HEAD']) };
}

function makeReceipt(role, purpose) {
  return {
    role,
    purpose,
    model: 'stub-all-rework',
    finishReason: 'stop',
    inputTokens: 40,
    outputTokens: 30,
    usageKnown: true,
    durationMs: 2,
    error: null,
  };
}

function buildMeetingResponse(purpose) {
  if (purpose.startsWith('meeting_seat_')) {
    return JSON.stringify({
      stanceSummary: '统一修改 compute 函数实现乘法并返回整数乘积',
      proposals: [{ topic: '乘法计算', detail: '实现 compute(a, b) 返回 a * b 并在参数非数字时抛出 TypeError', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
      risksAndQuestions: [],
      nonGoals: [],
    });
  }
  if (purpose.startsWith('meeting_critique_')) return JSON.stringify({ critiques: [] });
  if (purpose === 'meeting_moderator_converge') {
    return JSON.stringify({
      projectTitle: '乘法计算修复',
      executiveSummary: '修复 compute(a, b) 乘法逻辑并校验参数类型',
      inScope: [{
        id: 'PRD-001',
        title: '修复 compute 乘法实现与参数校验',
        priority: 'P0',
        requirement: 'compute(a, b) 返回 a * b，并在参数非有限数字时抛出 TypeError',
        sourceBasis: 'SRC-01',
        sourceIds: ['SRC-01'],
      }],
    });
  }
  if (purpose.startsWith('meeting_vote_')) {
    return JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree', reason: '无异议' }] });
  }
  return null;
}

function buildFullDesignReviewPayload(pass) {
  return JSON.stringify({
    verdict: pass ? 'pass' : 'revise',
    summary: pass ? '修订后计划仅修改 calc.mjs，设计评审通过' : 'TASK-001 不应写入 package.json',
    checklist: [{ id: 'DR-05', item: '安全写入边界', status: pass ? 'pass' : 'fail', evidence: pass ? '仅包含 calc.mjs' : 'TASK-001 包含 package.json' }],
    blockingFindings: pass ? [] : [{
      id: 'DRF-01',
      title: '移除受保护文件 package.json',
      detail: '请从 TASK-001 的 writePaths 中移除 package.json，仅保留 calc.mjs。',
      target: 'TASK-001',
    }],
    testPlan: {
      testMatrix: [
        { id: 'TM-001', reqId: 'REQ-001', dimension: 'unit', scenario: '正常相乘', inputType: 'positive', viewport: 'api', expectedResult: '返回 12' },
        { id: 'TM-002', reqId: 'REQ-001', dimension: 'unit', scenario: '非法参数', inputType: 'negative', viewport: 'api', expectedResult: '抛出 TypeError' },
      ],
      exitCriteria: ['npm test 通过'],
    },
    risks: [{ id: 'R-01', category: 'technical', description: '参数类型异常', probability: 0.3, impact: 2, mitigation: '显式校验 Number.isFinite', monitoring: '单测', contingency: '回退' }],
  });
}

function buildReviewSeatPayload(shouldReject) {
  if (!shouldReject) {
    return JSON.stringify({
      verdict: 'pass',
      summary: '代码与测试均已通过审查',
      checklist: [{ item: 'edge_cases', status: 'pass', note: '已校验' }],
      issues: [],
    });
  }
  return JSON.stringify({
    verdict: 'fail',
    summary: '缺少非数字参数 TypeError 防护',
    checklist: [{ item: 'edge_cases', status: 'fail', note: '未校验参数类型' }],
    issues: [{
      severity: 'blocking',
      category: 'code_defect',
      title: 'MISSING_TYPE_GUARD',
      target: 'brownfield-diff.patch',
      detail: 'compute(a, b) 未检查 Number.isFinite，请在非有限数字时抛出 TypeError。',
      evidence: {
        path: 'brownfield-diff.patch',
        startLine: 1,
        endLine: 1,
        quote: 'diff --git a/calc.mjs b/calc.mjs',
      },
    }],
  });
}

function nextCodingTurn(counters, opts, codingPrompts, receipt) {
  if (counters.codingTurn === 0) {
    counters.codingRound += 1;
    codingPrompts.push(JSON.stringify(opts.messages));
  }
  counters.codingTurn += 1;
  if (counters.codingTurn === 1) {
    const code = counters.codingRound === 1
      ? 'export function compute(a, b) { return a * b + 1; }\n'
      : counters.codingRound === 2
        ? 'export function compute(a, b) { return a * b; }\n'
        : 'export function compute(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite numbers required");\n  return a * b;\n}\n';
    return {
      content: '',
      toolCalls: [{
        id: `write-${counters.codingRound}`,
        type: 'function',
        function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.mjs', content: code }) },
      }],
      receipt,
    };
  }
  counters.codingTurn = 0;
  return { content: `coding round ${counters.codingRound} done`, toolCalls: [], receipt };
}

function createFullPipelineLlm(counters, planningPrompts, codingPrompts) {
  return role => ({
    model: 'stub-all-rework',
    async chat(opts) {
      const purpose = opts.purpose || '';
      const receipt = makeReceipt(role, purpose);
      const meetingText = buildMeetingResponse(purpose);
      if (meetingText) return { content: meetingText, receipt };
      if (purpose === 'design_spec') {
        counters.spec += 1;
        return {
          content: JSON.stringify({
            title: '乘法计算修复',
            summary: '修复 calc.mjs 的 compute(a, b) 乘法实现并补充参数校验',
            requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: '修复 compute 乘法并校验参数', description: 'compute(a, b) 返回 a * b，若任一参数不是有限数字则抛出 TypeError', acceptance: ['compute(3, 4) 返回 12', '非数字参数抛出 TypeError'] }],
            apiRoutes: [],
            dataModel: [],
            edgeCases: ['非有限数字抛出 TypeError'],
          }),
          receipt,
        };
      }
      if (purpose.startsWith('pm_task_plan')) {
        counters.planning += 1;
        planningPrompts.push(JSON.stringify(opts.messages));
        const writePaths = counters.planning === 1 ? ['package.json', 'calc.mjs'] : ['calc.mjs'];
        return {
          content: JSON.stringify({
            architecture: { overview: '仅修改 calc.mjs 导出函数', layers: [{ name: 'core', files: writePaths }] },
            tasks: [{ id: 'TASK-001', title: '实现 compute 乘法与校验', ownerRole: 'coding', writePaths, dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['compute(3, 4) === 12'], optimisticHours: 0.5, mostLikelyHours: 1, pessimisticHours: 1.5 }],
          }),
          receipt,
        };
      }
      if (purpose === 'design_review_gate') {
        counters.designReview += 1;
        return { content: buildFullDesignReviewPayload(counters.designReview > 1), receipt };
      }
      if (purpose === 'design_review_test_plan_audit') {
        return { content: JSON.stringify({ verdict: 'pass', summary: '测试矩阵完整', findings: [] }), receipt };
      }
      if (role === 'review' || purpose.startsWith('review_') || purpose.includes('review')) {
        counters.review += 1;
        return { content: buildReviewSeatPayload(counters.codingRound < 3), receipt };
      }
      return nextCodingTurn(counters, opts, codingPrompts, receipt);
    },
  });
}

test('standard brownfield auto-reworks design_review -> planning, api_test -> coding, and review -> coding end-to-end', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-all-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-all-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const counters = { spec: 0, planning: 0, designReview: 0, codingRound: 0, codingTurn: 0, review: 0 };
  const planningPrompts = [];
  const codingPrompts = [];
  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: createFullPipelineLlm(counters, planningPrompts, codingPrompts) });
  const project = await app.store.create({
    name: '标准棕地全阶段自动返工测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });

  // Standard brownfield workflow (no workflowPreset='single_dev_mvp', no explicit enableAutoRework)
  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'completed', run.automaticDelivery?.error || 'expected full-pipeline auto-rework to complete');
  assert.equal(run.designReworkCount, 1);
  assert.equal(run.autoReworkCount, 2);
  assert.equal(counters.planning, 2);
  assert.equal(counters.designReview, 2);
  assert.equal(counters.codingRound, 3);
  assert.match(planningPrompts[1], /DRF-01|package\.json/u, 'planning rework prompt must receive design_review blocking findings');
  assert.match(codingPrompts[1], /第 1 轮自动返工诊断.*api_test/u, 'coding rework 1 must include api_test diagnostics');
  assert.match(codingPrompts[2], /第 2 轮自动返工诊断.*review/u, 'coding rework 2 must include review diagnostics');
  assert.match(codingPrompts[2], /MISSING_TYPE_GUARD|Number\.isFinite/u, 'coding rework 2 must include concrete review blocking issues');
  assert.equal(run.nodeTraces.design_review.status, 'passed');
  assert.equal(run.nodeTraces.api_test.status, 'passed');
  assert.equal(run.nodeTraces.review.status, 'passed');
  assert.equal(run.nodeTraces.release.status, 'passed');
});

test('brownfield auto-rework respects explicit enableAutoRework=false opt-out on design_review failure', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-optout-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-optout-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const counters = { spec: 0, planning: 0, designReview: 0, codingRound: 0, codingTurn: 0, review: 0 };
  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: createFullPipelineLlm(counters, [], []) });
  const project = await app.store.create({
    name: '禁用自动返工测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });

  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    enableAutoRework: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'failed');
  assert.equal(counters.planning, 1);
  assert.equal(counters.designReview, 1);
  assert.match(run.automaticDelivery?.error || '', /前置设计评审未通过/u);
});

function createSpecReworkLlm(state, specPrompts) {
  return role => ({
    model: 'stub-spec-rw',
    async chat(opts) {
      const purpose = opts.purpose || '';
      const receipt = makeReceipt(role, purpose);
      const meetingText = buildMeetingResponse(purpose);
      if (meetingText) return { content: meetingText, receipt };
      if (purpose === 'design_spec') {
        state.specCalls += 1;
        specPrompts.push(JSON.stringify(opts.messages));
        const body = state.specCalls === 1
          ? { title: '残缺规格', summary: '仅包含少量无关文本', requirements: [{ id: 'REQ-001', title: '占位', description: '无关描述', acceptance: ['无'] }], apiRoutes: [], dataModel: [], edgeCases: [] }
          : {
            title: '乘法计算修复与边界校验',
            summary: '修复 calc.mjs 的 compute(a, b) 返回乘积，并在非有限数字时抛出 TypeError。',
            requirements: [
              { id: 'REQ-001', prdId: 'PRD-001', title: '修复 compute(a, b) 返回两数乘积', description: 'calc.mjs 的 compute(a, b) 必须返回 a * b，确保 compute(3, 4) 返回 12', acceptance: ['compute(3, 4) === 12'] },
              { id: 'REQ-002', prdId: 'PRD-001', title: '非有限数字参数抛出 TypeError', description: '当 a 或 b 非有限数字（NaN/Infinity/非 number）时必须抛出 TypeError', acceptance: ['非数字输入抛出 TypeError'] },
            ],
            apiRoutes: [],
            dataModel: [],
            edgeCases: ['NaN 或 Infinity 抛出 TypeError'],
          };
        return { content: JSON.stringify(body), receipt };
      }
      if (purpose.startsWith('pm_task_plan')) {
        return {
          content: JSON.stringify({
            architecture: { overview: 'update calc', layers: [{ name: 'core', files: ['calc.mjs'] }] },
            tasks: [{ id: 'TASK-001', title: '修复 compute', ownerRole: 'coding', writePaths: ['calc.mjs'], dependsOn: [], requirementIds: ['REQ-001', 'REQ-002'], acceptance: ['compute(3, 4) === 12'], optimisticHours: 1, mostLikelyHours: 1, pessimisticHours: 1 }],
          }),
          receipt,
        };
      }
      if (purpose === 'design_review_gate') {
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '通过',
            checklist: [{ id: 'DR-01', item: '完整性', status: 'pass', evidence: 'ok' }],
            blockingFindings: [],
            testPlan: {
              testMatrix: [
                { id: 'TM-001', reqId: 'REQ-001', dimension: 'unit', scenario: '乘法', inputType: 'positive', viewport: 'api', expectedResult: '12' },
                { id: 'TM-002', reqId: 'REQ-002', dimension: 'unit', scenario: '非数字', inputType: 'negative', viewport: 'api', expectedResult: 'TypeError' },
              ],
              exitCriteria: ['npm test 通过'],
            },
            risks: [],
          }),
          receipt,
        };
      }
      if (purpose === 'design_review_test_plan_audit') {
        return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }), receipt };
      }
      if (role === 'review' || purpose.startsWith('review_') || purpose.includes('review')) {
        return { content: buildReviewSeatPayload(false), receipt };
      }
      state.codingTurn += 1;
      if (state.codingTurn === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'w-spec-rw',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.mjs', content: 'export function compute(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite");\n  return a * b;\n}\n' }) },
          }],
          receipt,
        };
      }
      return { content: 'done', toolCalls: [], receipt };
    },
  });
}

test('brownfield spec missing clause coverage triggers automatic spec rework and succeeds on retry', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-spec-rw-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-spec-rw-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const state = { specCalls: 0, codingTurn: 0 };
  const specPrompts = [];
  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: createSpecReworkLlm(state, specPrompts) });
  const project = await app.store.create({
    name: '规格漏条自动返工测试',
    source: {
      content: [
        '# 需求清单',
        '1. 修复 calc.mjs 中的 compute(a, b) 函数，使其返回两数乘积（compute(3, 4) === 12）。',
        '2. 当任意参数为 NaN、Infinity 或非数字类型时，compute 必须抛出 TypeError 异常。',
      ].join('\n'),
    },
  });

  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'completed', run.automaticDelivery?.error || 'expected spec auto-rework to recover');
  assert.equal(state.specCalls, 2);
  assert.match(specPrompts[1], /未覆盖|条款/u, 'second spec call should receive uncovered clause feedback');
  assert.equal(run.nodeTraces.spec.status, 'passed');
  assert.equal(run.nodeTraces.release.status, 'passed');
});

test('retrying from design_review still rewinds to planning on design_review revise', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-retry-dr-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-retry-dr-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const counters = { spec: 0, planning: 0, designReview: 0, codingRound: 0, codingTurn: 0, review: 0 };
  const planningPrompts = [];
  const codingPrompts = [];
  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: createFullPipelineLlm(counters, planningPrompts, codingPrompts) });
  const project = await app.store.create({
    name: '从 design_review 重试退回 planning 测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });

  // First run fails at design_review with auto-rework disabled (simulating pre-fix failed run)
  const initial = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    enableAutoRework: false,
    awaitCompletion: true,
  });
  assert.equal(initial.status, 'failed');
  assert.equal(initial.currentNodeId, 'design_review');
  assert.equal(counters.planning, 1);

  // Re-enable default auto-rework and retry directly from design_review
  const { run: stored } = app.store.getRun(project.id, initial.id);
  delete stored.enableAutoRework;
  await app.store.save(app.store.get(project.id));
  // Make the first retry design_review call still return revise, then pass after planning re-runs
  counters.designReview = 0;

  const retried = await app.workflowEngine.retryNode(project.id, initial.id, {
    nodeId: 'design_review',
    awaitCompletion: true,
  });

  assert.equal(retried.status, 'completed', retried.automaticDelivery?.error || 'expected retryNode(design_review) to rewind to planning');
  assert.equal(counters.planning, 2, 'design_review failure during retryNode(design_review) must rewind to planning');
  assert.equal(retried.designReworkCount, 1);
  assert.equal(retried.brownfieldState.reworkHistory[0].targetNodeId, 'planning');
  assert.equal(retried.nodeTraces.planning.attempt, 2);
  assert.equal(retried.nodeTraces.design_review.status, 'passed');
});

test('detectWorktreeVerifyCommand discovers standalone node test files without package.json and stays fail-closed when empty', async t => {
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'tf-detect-empty-'));
  const nodeTestDir = await mkdtemp(path.join(os.tmpdir(), 'tf-detect-nodetest-'));
  t.after(async () => {
    await rm(emptyDir, { recursive: true, force: true });
    await rm(nodeTestDir, { recursive: true, force: true });
  });

  git(emptyDir, ['init', '-b', 'main']);
  git(emptyDir, ['config', 'user.name', 'Test']);
  git(emptyDir, ['config', 'user.email', 'test@local.invalid']);
  git(emptyDir, ['commit', '--allow-empty', '-m', 'empty init']);
  const emptyHead = git(emptyDir, ['rev-parse', 'HEAD']);
  assert.deepEqual(await detectWorktreeVerifyCommand(emptyDir, emptyHead), { command: null, source: null });

  git(nodeTestDir, ['init', '-b', 'main']);
  git(nodeTestDir, ['config', 'user.name', 'Test']);
  git(nodeTestDir, ['config', 'user.email', 'test@local.invalid']);
  await mkdir(path.join(nodeTestDir, 'test'), { recursive: true });
  await writeFile(path.join(nodeTestDir, 'test', 'api.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n");
  await writeFile(path.join(nodeTestDir, 'test', 'ui.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok2', () => assert.equal(2 + 2, 4));\n");
  git(nodeTestDir, ['add', '-A']);
  git(nodeTestDir, ['commit', '-m', 'add standalone node tests without package.json']);
  const head = git(nodeTestDir, ['rev-parse', 'HEAD']);

  const detected = await detectWorktreeVerifyCommand(nodeTestDir, head);
  assert.equal(detected.source, 'node-test-files');
  assert.equal(detected.command, 'node --test test/api.test.mjs test/ui.test.mjs');
  assert.equal(parseVerifyCommand(detected.command).ok, true);
  const res = await runRepoVerifyCommand(nodeTestDir, detected.command, { baseCommitSha: head, runSource: 'api_test' });
  assert.equal(res.ok, true, res.stderr || res.stdout);
});

test('brownfield spec prompt does not impose greenfield Node/Web sandbox package.json ban', () => {
  const messages = buildSpecMessages({
    requirements: '使用 Unity 6 和 C# 构建海上工程船 6-DOF 吊装仿真工具。',
    executionMode: 'brownfield',
  });
  const sys = messages[0].content;
  assert.doesNotMatch(sys, /NEVER plan or modify `package\.json`/u);
  assert.doesNotMatch(sys, /ZERO third-party npm packages/u);
  assert.match(sys, /repository|目标仓库|技术栈/iu);
});

test('explicit retryNode grants fresh token budget headroom when prior receipts exceeded default cap', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-budget-retry-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-budget-retry-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const counters = { spec: 0, planning: 0, designReview: 0, codingRound: 0, codingTurn: 0, review: 0 };
  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: createFullPipelineLlm(counters, [], []) });
  const project = await app.store.create({
    name: '历史高消耗重试预算测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });

  const first = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    awaitCompletion: true,
  });
  assert.equal(first.status, 'completed');

  // Simulate a prior run whose accumulated historical receipts already exceeded 8M tokens
  const { run: stored } = app.store.getRun(project.id, first.id);
  stored.status = 'failed';
  stored.nodeTraces.review.status = 'failed';
  stored.brownfieldState.receipts = [
    ...(stored.brownfieldState.receipts || []),
    { role: 'coding', purpose: 'prior_heavy', model: 'stub', inputTokens: 8_500_000, outputTokens: 1000 },
  ];
  stored.brownfieldState.tokenBudgetLedger = null;
  await app.store.save(app.store.get(project.id));

  const retried = await app.workflowEngine.retryNode(project.id, first.id, {
    nodeId: 'review',
    awaitCompletion: true,
  });
  assert.equal(retried.status, 'completed', retried.automaticDelivery?.error || 'explicit retry should not fail on historical token cap');
});

function buildParallelPreCodingResponse(purpose) {
  const meetingText = buildMeetingResponse(purpose);
  if (meetingText) return meetingText;
  if (purpose === 'design_spec') {
    return JSON.stringify({
      title: '双模块并行修复',
      summary: '修复 calc.mjs 的 compute(a, b) 并补充 helper.mjs，非有限数字抛出 TypeError。',
      requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: '修复 compute 与 helper', description: 'compute 返回乘积并校验有限数字', acceptance: ['compute(3,4)===12'] }],
      apiRoutes: [],
      dataModel: [],
      edgeCases: ['非有限数字抛出 TypeError'],
    });
  }
  if (purpose.startsWith('pm_task_plan')) {
    return JSON.stringify({
      architecture: { overview: '双模块并行', layers: [{ name: 'mod', files: ['calc.mjs', 'helper.mjs'] }] },
      tasks: [
        { id: 'TASK-001', title: '修复 calc.mjs', ownerRole: 'coding', writePaths: ['calc.mjs'], dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['compute(3,4)===12'], optimisticHours: 1, mostLikelyHours: 1, pessimisticHours: 1 },
        { id: 'TASK-002', title: '新增 helper.mjs', ownerRole: 'coding', writePaths: ['helper.mjs'], dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['导出 checkFinite'], optimisticHours: 1, mostLikelyHours: 1, pessimisticHours: 1 },
      ],
    });
  }
  if (purpose === 'design_review_gate') return buildFullDesignReviewPayload(true);
  if (purpose === 'design_review_test_plan_audit') return JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] });
  return null;
}

function buildRealFileReviewFailure() {
  return JSON.stringify({
    verdict: 'fail',
    summary: 'calc.mjs 缺少有限数字校验',
    checklist: [{ item: 'edge_cases', status: 'fail', note: 'calc.mjs 缺校验' }],
    issues: [{
      severity: 'blocking',
      category: 'code_defect',
      title: 'CALC_REAL_FILE_EVIDENCE',
      target: 'calc.mjs',
      detail: '请在 calc.mjs 校验 Number.isFinite 并在非法输入时抛出 TypeError。',
      evidence: { path: 'calc.mjs', startLine: 1, endLine: 1, quote: 'export function compute(a, b) { return a * b; }' },
    }],
  });
}

function createParallelReworkLlm(state, codingPrompts) {
  return (role, scope) => {
    let turn = 0;
    return {
      model: 'stub-parallel-rework',
      async chat(opts) {
        const purpose = opts.purpose || '';
        const receipt = makeReceipt(role, purpose);
        const preCoding = buildParallelPreCodingResponse(purpose);
        if (preCoding) return { content: preCoding, receipt };
        if (role === 'review' || purpose.includes('review')) {
          if (state.codingDispatches <= 2) {
            state.reviewFirstSeen = true;
            return { content: buildRealFileReviewFailure(), receipt };
          }
          return { content: buildReviewSeatPayload(false), receipt };
        }
        const userText = JSON.stringify(opts.messages);
        if (turn === 0) {
          state.codingDispatches += 1;
          codingPrompts.push(userText);
        }
        turn += 1;
        if (turn === 1) {
          const isHelper = /TASK-002/u.test(userText) && !/自动返工诊断/u.test(userText);
          const file = isHelper
            ? { path: 'helper.mjs', content: 'export const helperVersion = 1;\n' }
            : {
              path: 'calc.mjs',
              content: state.reviewFirstSeen
                ? 'export function compute(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite");\n  return a * b;\n}\n'
                : 'export function compute(a, b) { return a * b; }\n',
            };
          return {
            content: '',
            toolCalls: [{ id: `w-${scope?.nodeId || 'c'}-${state.codingDispatches}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify(file) } }],
            receipt,
          };
        }
        turn = 0;
        return { content: 'done', toolCalls: [], receipt };
      },
    };
  };
}

test('brownfield review verifies real changed file evidence and reworks incrementally on existing worktree', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-realfiles-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-realfiles-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const state = { codingDispatches: 0, reviewFirstSeen: false };
  const codingPrompts = [];
  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: createParallelReworkLlm(state, codingPrompts) });
  const project = await app.store.create({
    name: '审查真实文件证据与增量返工测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });

  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'completed', run.automaticDelivery?.error || 'expected real-file review + incremental rework to succeed');
  // Round 1 parallel: 2 workers (TASK-001 + TASK-002). Round 2 rework: 1 incremental serial fix on existing worktree (total 3, NOT 4!)
  assert.equal(state.codingDispatches, 3, 'rework after parallel coding must run 1 incremental fix on existingWorktree instead of rerunning all parallel workers');
  assert.equal(run.brownfieldState.reworkHistory[0].failedNodeId, 'review');
  assert.doesNotMatch(run.brownfieldState.reworkHistory[0].reason, /incomplete/u, 'real file evidence path calc.mjs must verify instead of causing incomplete');
  assert.match(codingPrompts[2], /CALC_REAL_FILE_EVIDENCE/u, 'incremental coding rework must receive verified blocking issue');
  assert.ok(run.brownfieldDiff.changedFiles.includes('helper.mjs'), 'existing worktree file helper.mjs must be preserved across incremental rework');
});

test('pure incomplete review with zero blocking issues retries review in-place without re-running coding', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-rev-retry-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-rev-retry-repo-');
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  let codingRounds = 0;
  let codingTurn = 0;
  let reviewCalls = 0;
  const llmForRole = role => ({
    model: 'stub-rev-only',
    async chat(opts) {
      const purpose = opts.purpose || '';
      const receipt = makeReceipt(role, purpose);
      const meetingText = buildMeetingResponse(purpose);
      if (meetingText) return { content: meetingText, receipt };
      if (purpose === 'design_spec') {
        return {
          content: JSON.stringify({
            title: '乘法修复',
            summary: '修复 compute(a, b) 并校验有限数字',
            requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: '修复 compute', description: '返回乘积', acceptance: ['12'] }],
            apiRoutes: [],
            dataModel: [],
            edgeCases: [],
          }),
          receipt,
        };
      }
      if (purpose.startsWith('pm_task_plan')) {
        return {
          content: JSON.stringify({
            architecture: { overview: 'update calc', layers: [{ name: 'core', files: ['calc.mjs'] }] },
            tasks: [{ id: 'TASK-001', title: '修复', ownerRole: 'coding', writePaths: ['calc.mjs'], dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['ok'], optimisticHours: 1, mostLikelyHours: 1, pessimisticHours: 1 }],
          }),
          receipt,
        };
      }
      if (purpose === 'design_review_gate') return { content: buildFullDesignReviewPayload(true), receipt };
      if (purpose === 'design_review_test_plan_audit') return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }), receipt };
      if (role === 'review' || purpose.startsWith('review_') || purpose.includes('review')) {
        reviewCalls += 1;
        // First review attempt returns malformed JSON (pure incomplete, zero blocking defects)
        if (reviewCalls <= 4) return { content: 'NOT_VALID_JSON{{{', receipt };
        return { content: buildReviewSeatPayload(false), receipt };
      }
      if (codingTurn === 0) codingRounds += 1;
      codingTurn += 1;
      if (codingTurn === 1) {
        return {
          content: '',
          toolCalls: [{ id: `w-${codingRounds}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.mjs', content: 'export function compute(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite");\n  return a * b;\n}\n' }) } }],
          receipt,
        };
      }
      codingTurn = 0;
      return { content: 'done', toolCalls: [], receipt };
    },
  });

  app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole: llmForRole });
  const project = await app.store.create({
    name: '纯 incomplete 审查原地重试测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });

  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'completed', run.automaticDelivery?.error || 'expected review-only retry to pass');
  assert.equal(codingRounds, 1, 'pure incomplete review with 0 blocking defects must NOT re-run coding');
  assert.equal(run.brownfieldState.reworkHistory[0].targetNodeId, 'review');
  assert.equal(run.nodeTraces.review.attempt, 2);
});

async function startUnityMcpStub({ tools = [], callErrorText = 'Error: No Unity Editor instances found with reachable Pipeline servers.' } = {}) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      let result = {};
      if (msg.method === 'initialize') result = { serverInfo: { name: 'unity-mcp', version: '1.0.0-beta.12' } };
      else if (msg.method === 'tools/list') result = { tools };
      else if (msg.method === 'tools/call') result = { isError: true, content: [{ type: 'text', text: callErrorText }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: msg.id, result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('brownfield intake fails fast before LLM calls when declared mcpVerifiers host is unavailable', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-mcp-preflight-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-mcp-preflight-repo-');
  const stub = await startUnityMcpStub({ tools: [] });
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await stub.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  await mkdir(path.join(repoDir, '.taskflow'), { recursive: true });
  await writeFile(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
    version: 1,
    name: 'unity-preflight-repo',
    mcpTools: ['unity-mcp'],
    mcpVerifiers: [
      { id: 'unity-editor-ready', serverId: 'unity-mcp', tool: 'editor.status', level: 'L2_ENGINEERING' },
    ],
  }, null, 2));
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: declare unity mcp verifier']);
  const nextHead = git(repoDir, ['rev-parse', 'HEAD']);
  assert.notEqual(nextHead, head);

  let llmCalls = 0;
  app = await createApp({
    dataDir,
    teamEnabled: false,
    agenticLlmForRole: () => ({
      model: 'should-not-run',
      async chat() {
        llmCalls += 1;
        throw new Error('LLM should not be called when MCP preflight fails');
      },
    }),
  });
  await app.mcpStore.save({
    revision: 0,
    servers: [{ id: 'unity-mcp', name: 'Unity 6 Live Editor MCP', presetId: 'unity-mcp', transport: 'http', enabled: true, url: stub.url }],
  });

  const project = await app.store.create({
    name: 'Unity MCP 预检拦截测试',
    source: { content: '做一个 Unity 工程演示' },
  });
  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: nextHead,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'failed');
  assert.equal(run.currentNodeId, 'intake');
  assert.equal(llmCalls, 0);
  assert.match(run.automaticDelivery?.error || '', /运行前预检拦截.*unity-mcp.*No Unity Editor instances found/u);
});

test('brownfield api_test skips wasted coding rework when repo tests pass and MCP host is unavailable', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-mcp-norework-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-mcp-norework-repo-');
  // Intake preflight sees tools (Editor open), then tools/call fails (Editor closed mid-run)
  const stub = await startUnityMcpStub({ tools: [{ name: 'editor.status' }] });
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await stub.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  await mkdir(path.join(repoDir, '.taskflow'), { recursive: true });
  await writeFile(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
    version: 1,
    name: 'unity-norework-repo',
    commands: { test: 'npm test' },
    mcpTools: ['unity-mcp'],
    mcpVerifiers: [
      { id: 'unity-editor-ready', serverId: 'unity-mcp', tool: 'editor.status', level: 'L2_ENGINEERING' },
    ],
  }, null, 2));
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: declare unity mcp verifier']);
  const nextHead = git(repoDir, ['rev-parse', 'HEAD']);
  assert.notEqual(nextHead, head);

  let codingRounds = 0;
  let codingTurn = 0;
  app = await createApp({
    dataDir,
    teamEnabled: false,
    agenticLlmForRole: role => ({
      model: 'stub-norework',
      async chat(opts) {
        const purpose = opts.purpose || '';
        const receipt = makeReceipt(role, purpose);
        const meetingText = buildMeetingResponse(purpose);
        if (meetingText) return { content: meetingText, receipt };
        if (purpose === 'design_spec') {
          return {
            content: JSON.stringify({
              title: '乘法修复',
              summary: '修复 compute(a, b)',
              requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: '修复 compute', description: '返回乘积并校验参数', acceptance: ['12'] }],
              apiRoutes: [],
              dataModel: [],
              edgeCases: [],
            }),
            receipt,
          };
        }
        if (purpose.startsWith('pm_task_plan')) {
          return {
            content: JSON.stringify({
              architecture: { overview: 'update calc', layers: [{ name: 'core', files: ['calc.mjs'] }] },
              tasks: [{ id: 'TASK-001', title: '修复', ownerRole: 'coding', writePaths: ['calc.mjs'], dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['ok'], optimisticHours: 1, mostLikelyHours: 1, pessimisticHours: 1 }],
            }),
            receipt,
          };
        }
        if (purpose === 'design_review_gate') return { content: buildFullDesignReviewPayload(true), receipt };
        if (purpose === 'design_review_test_plan_audit') return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }), receipt };
        if (codingTurn === 0) codingRounds += 1;
        codingTurn += 1;
        if (codingTurn === 1) {
          return {
            content: '',
            toolCalls: [{ id: `w-${codingRounds}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.mjs', content: 'export function compute(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite");\n  return a * b;\n}\n' }) } }],
            receipt,
          };
        }
        codingTurn = 0;
        return { content: 'done', toolCalls: [], receipt };
      },
    }),
  });
  await app.mcpStore.save({
    revision: 0,
    servers: [{ id: 'unity-mcp', name: 'Unity 6 Live Editor MCP', presetId: 'unity-mcp', transport: 'http', enabled: true, url: stub.url }],
  });

  const project = await app.store.create({
    name: 'Unity MCP 中途断线不盲目返工测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });
  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: nextHead,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'failed');
  assert.equal(run.currentNodeId, 'api_test');
  assert.equal(codingRounds, 1, 'host_unavailable MCP failure must not trigger wasted coding rework rounds');
  assert.equal(run.autoReworkCount ?? 0, 0);
  const apiGate = run.deliverySummary?.gates?.find(g => g.id === 'api_test');
  assert.equal(apiGate?.status, 'failed');
});

test('brownfield api_test skips wasted coding rework when no verify command is detected', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-nocmd-data-'));
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-nocmd-repo-'));
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'NoCmd Test']);
  git(repoDir, ['config', 'user.email', 'nocmd@local.invalid']);
  await writeFile(path.join(repoDir, 'README.md'), '# empty repo\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: init without tests']);
  const head = git(repoDir, ['rev-parse', 'HEAD']);

  let codingRounds = 0;
  let codingTurn = 0;
  app = await createApp({
    dataDir,
    teamEnabled: false,
    agenticLlmForRole: role => ({
      model: 'stub-nocmd',
      async chat(opts) {
        const purpose = opts.purpose || '';
        const receipt = makeReceipt(role, purpose);
        const meetingText = buildMeetingResponse(purpose);
        if (meetingText) return { content: meetingText, receipt };
        if (purpose === 'design_spec') {
          return {
            content: JSON.stringify({
              title: '无测试命令仓库',
              summary: '修改 README.md',
              requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: '更新说明', description: '更新 README.md', acceptance: ['ok'] }],
              apiRoutes: [],
              dataModel: [],
              edgeCases: [],
            }),
            receipt,
          };
        }
        if (purpose.startsWith('pm_task_plan')) {
          return {
            content: JSON.stringify({
              architecture: { overview: 'docs', layers: [{ name: 'docs', files: ['README.md'] }] },
              tasks: [{ id: 'TASK-001', title: '更新文档', ownerRole: 'coding', writePaths: ['README.md'], dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['ok'], optimisticHours: 1, mostLikelyHours: 1, pessimisticHours: 1 }],
            }),
            receipt,
          };
        }
        if (purpose === 'design_review_gate') return { content: buildFullDesignReviewPayload(true), receipt };
        if (purpose === 'design_review_test_plan_audit') return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }), receipt };
        if (codingTurn === 0) codingRounds += 1;
        codingTurn += 1;
        if (codingTurn === 1) {
          return {
            content: '',
            toolCalls: [{ id: `w-${codingRounds}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'README.md', content: '# updated repo\n\nadded details\n' }) } }],
            receipt,
          };
        }
        codingTurn = 0;
        return { content: 'done', toolCalls: [], receipt };
      },
    }),
  });

  const project = await app.store.create({
    name: '无测试命令不盲目返工测试',
    source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' },
  });
  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir,
    sourceCommit: head,
    requirePrdApproval: false,
    awaitCompletion: true,
  });

  assert.equal(run.status, 'failed');
  assert.equal(run.currentNodeId, 'api_test');
  assert.equal(codingRounds, 1, 'missing_verify_command must not trigger wasted coding rework rounds');
  assert.equal(run.autoReworkCount ?? 0, 0);
  assert.match(run.automaticDelivery?.error || '', /未检测到可执行测试命令/u);
});

for (const manual of [false,true]) test('repository disputed PRD uses '+(manual?'explicit human gate':'original source automatically'),async t=>{
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'tf-prd-auto-'));
  const {repoDir,head} = await createSampleRepo();
  const counters = {spec:0,planning:0,designReview:0,codingRound:2,codingTurn:0,review:0};
  const factory = createFullPipelineLlm(counters,[],[]);
  const app = await createApp({dataDir,teamEnabled:false,agenticLlmForRole(role){
    const client=factory(role);
    return {...client,async chat(opts){
      const reply=await client.chat(opts);
      if (opts.purpose.startsWith('meeting_vote_')) reply.content=JSON.stringify({
        votes:[{prdId:'PRD-001',vote:'oppose',reason:'Node.js 需要交付 Web 界面'}],
      });
      return reply;
    }};
  }});
  t.after(async()=>{
    await app.close();
    for(const dir of [repoDir,dataDir]) await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const content='修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。';
  const project=await app.store.create({name:'auto-prd',source:{content}});
  const run=await app.workflowEngine.startBrownfieldRun(project.id,{
    targetRepoPath:repoDir,sourceCommit:head,awaitCompletion:true,...(manual?{requirePrdApproval:true}:{}),
  });
  assert.equal(run.status,manual?'awaiting_human':'completed',run.automaticDelivery?.error);
  if(manual){
    assert.equal(run.pendingHumanNodeId,'meeting');
    assert.equal(counters.spec,0);
  }else{
    assert.equal(run.brownfieldState.meeting.mode,'source');
    assert.match(run.brownfieldState.meeting.prdMarkdown,/compute/u);
    assert.match(run.brownfieldState.meetingDecision.blockers.join(' '),/反对票/u);
    assert.equal(run.releaseReceipt.candidateCommit,run.brownfieldState.brownfield.headCommitSha);
  }
});

test('continuous supervisor repairs compile, behavior and review defects in the same run', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-progress-'));
  const { repoDir, head } = await createSampleRepo();
  const counters = { spec: 0, planning: 0, designReview: 0, codingRound: 0, codingTurn: 0, review: 0 };
  const factory = createFullPipelineLlm(counters, [], []);
  const app = await createApp({ dataDir, teamEnabled: false, agenticLlmForRole(role) {
    const client = factory(role);
    return { ...client, async chat(opts) {
      const reply = await client.chat(opts);
      const write = reply.toolCalls?.[0]?.function;
      if (write?.name === 'write_file' && counters.codingRound <= 3) {
        const body = JSON.parse(write.arguments);
        body.content = ['','export function compute( {','export function compute(a,b){ return a-b; }',
          'export function compute(a,b){ return a*b; }'][counters.codingRound];
        write.arguments = JSON.stringify(body);
      }
      if (opts.purpose.startsWith('review_') && counters.codingRound === 3) reply.content = buildReviewSeatPayload(true);
      return reply;
    }};
  }});
  t.after(async () => {
    await app.close();
    for (const dir of [repoDir, dataDir]) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const project = await app.store.create({ name: 'continuous', source: { content: '修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。' } });
  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir, sourceCommit: head, requirePrdApproval: false, awaitCompletion: true,
  });
  assert.equal(run.status, 'completed', run.automaticDelivery?.error);
  assert.equal(counters.codingRound, 4);
  assert.equal(run.autoReworkCount, 3);
  assert.deepEqual(run.brownfieldState.recoveryLog.map(d => d.node), ['api_test','api_test','review']);
  assert.equal(run.releaseReceipt.candidateCommit, run.brownfieldState.brownfield.headCommitSha);
  assert.equal(git(repoDir, ['rev-parse', 'HEAD']), head);
});

test('continuous supervisor rechecks transient failure on the same commit without coding again',async t=>{
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'tf-recheck-'));
  const {repoDir} = await createSampleRepo();
  const marker = JSON.stringify(path.join(dataDir,'once'));
  await writeFile(path.join(repoDir,'calc.test.mjs'),`import {existsSync,writeFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {compute} from './calc.mjs';
test('multiply',()=>{
  if (!existsSync(${marker})) {writeFileSync(${marker},'1'); throw Error('EBUSY');}
  assert.equal(compute(3,4),12);
});`);
  git(repoDir,['commit','-am','transient fixture']);
  const counters = {spec:0,planning:0,designReview:0,codingRound:2,codingTurn:0,review:0};
  const app = await createApp({dataDir,teamEnabled:false,agenticLlmForRole:createFullPipelineLlm(counters,[],[])});
  t.after(async()=>{
    await app.close();
    for (const dir of [repoDir,dataDir]) await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const project = await app.store.create({name:'recheck',source:{content:'修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。'}});
  const run = await app.workflowEngine.startBrownfieldRun(project.id,{
    targetRepoPath:repoDir,sourceCommit:git(repoDir,['rev-parse','HEAD']),requirePrdApproval:false,awaitCompletion:true,
  });
  assert.equal(run.status,'completed',run.automaticDelivery?.error);
  assert.equal(counters.codingRound,3,JSON.stringify([run.brownfieldState.recoveryLog,run.brownfieldState.reworkHistory]));
  assert.deepEqual(run.brownfieldState.recoveryLog.map(d=>d.action),['recheck']);
  assert.equal(run.releaseReceipt.candidateCommit,run.brownfieldState.recoveryLog[0].head);
});

test('an empty write scope returns to planning without authorizing the rejected task',async t=>{
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'tf-plan-scope-'));
  const {repoDir,head} = await createSampleRepo();
  const counters = {spec:0,planning:0,designReview:1,codingRound:2,codingTurn:0,review:0};
  const prompts = [];
  const base = createFullPipelineLlm(counters,prompts,[]);
  const app = await createApp({dataDir,teamEnabled:false,agenticLlmForRole:role=>{
    const llm = base(role);
    return {...llm,async chat(opts){
      const res = await llm.chat(opts);
      if (opts.purpose?.startsWith('pm_task_plan') && counters.planning === 1) {
        const plan = JSON.parse(res.content);
        plan.tasks[0].writePaths = [];
        res.content = JSON.stringify(plan);
      }
      return res;
    }};
  }});
  t.after(async()=>{
    await app.close();
    for (const dir of [repoDir,dataDir]) await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const project = await app.store.create({name:'scope',source:{content:'修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。'}});
  const run = await app.workflowEngine.startBrownfieldRun(project.id,{
    targetRepoPath:repoDir,sourceCommit:head,requirePrdApproval:false,awaitCompletion:true,
  });
  assert.equal(run.status,'completed',run.automaticDelivery?.error);
  assert.equal(counters.planning,2);
  assert.match(prompts[1],/缺少有效写入路径/u);
  assert.deepEqual(run.brownfieldState.taskPlan.tasks[0].writePaths,['calc.mjs']);
  assert.equal(counters.codingRound,3);
});

test('snapshot-only blockers return to review once and never dispatch an unchanged planning job',async t=>{
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'tf-evidence-'));
  const {repoDir,head} = await createSampleRepo();
  const counters = {spec:0,planning:1,designReview:0,codingRound:0,codingTurn:0,review:0};
  const prompts = [];
  const base = createFullPipelineLlm(counters,prompts,[]);
  const app = await createApp({dataDir,teamEnabled:false,agenticLlmForRole:role=>{
    const llm = base(role);
    return {...llm,async chat(opts){
      const res = await llm.chat(opts);
      if (opts.purpose === 'design_review_gate') {
        const plan = JSON.parse(buildFullDesignReviewPayload(true));
        plan.verdict = 'revise';
        plan.summary = '缺少文件正文';
        plan.blockingFindings = [{id:'DRF-01',code:'snapshot_required',target:'calc.mjs',title:'缺基线',detail:'请提供快照 '+counters.designReview}];
        res.content = JSON.stringify(plan);
      }
      return res;
    }};
  }});
  t.after(async()=>{
    await app.close();
    for (const dir of [repoDir,dataDir]) await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const project = await app.store.create({name:'snapshot',source:{content:'修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。'}});
  const run = await app.workflowEngine.startBrownfieldRun(project.id,{
    targetRepoPath:repoDir,sourceCommit:head,requirePrdApproval:false,awaitCompletion:true,
  });
  assert.equal(run.status,'failed');
  assert.equal(prompts.length,1);
  assert.equal(counters.designReview,2);
  assert.equal(counters.codingRound,0);
  assert.match(run.automaticDelivery.error,/快照.*calc\.mjs/u);
  assert.equal(run.brownfieldState.reworkHistory[0].rootCause,'snapshot_required');
});

for (const pause of [false,true]) test('director selects lean route, preserves real checks and rejects deletion of the skip decision (pause='+pause+')', async t=>{
  const dataDir = await mkdtemp(path.join(os.tmpdir(),'tf-direct-path-'));
  const {repoDir,head} = await createSampleRepo();
  const counters = {spec:0,planning:1,designReview:1,codingRound:2,codingTurn:0,review:0};
  const base = createFullPipelineLlm(counters,[],[]);
  const steps=[];
  const app = await createApp({dataDir,loadEnv:false,teamEnabled:false,desktopToken:'fixture',
    desktopWorkflowModels:()=>({resolve:role=>{
      const llm=base(role);
      return {...llm,async chat(opts){
        if(opts.purpose!=='director_next') return llm.chat(opts);
        const {choices}=JSON.parse(opts.messages.at(-1).content);
        const action=choices.includes('planning')?'planning':'coding';
        steps.push(action);
        if (pause && steps.length===1) {
          const id=app.store.get(project.id).runs.at(-1).id;
          await app.workflowEngine.pauseRun(project.id,id);
        }
        return {content:JSON.stringify({action,reason:'one focused change'}),receipt:makeReceipt(role,opts.purpose)};
      }};
    }})});
  t.after(async()=>{
    await app.close();
    for (const dir of [repoDir,dataDir]) await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const project = await app.store.create({name:'director',source:{content:'修复 calc.mjs 的 compute(a, b) 返回乘积，并对非有限数字抛出 TypeError。'}});
  let run = await app.workflowEngine.startBrownfieldRun(project.id,{
    targetRepoPath:repoDir,sourceCommit:head,requirePrdApproval:false,awaitCompletion:true,
    modelSelection:{executor:'managed',targetId:'local-test',model:'fixture'},
  });
  if (pause) {
    assert.equal(run.status,'paused',run.automaticDelivery?.error);
    assert.equal(run.brownfieldState.directorAssigned,'planning');
    run=await app.workflowEngine.resumeRun(project.id,run.id,{awaitCompletion:true});
  }
  assert.equal(run.status,'completed',run.automaticDelivery?.error);
  assert.deepEqual(steps,['planning','coding']);
  assert.equal(run.nodeTraces.meeting.status,'skipped');
  assert.equal(run.nodeTraces.spec.status,'skipped');
  assert.equal(run.nodeTraces.design_review.status,'skipped');
  assert.equal(run.brownfieldState.brownfield.testResult.actualExecuted,true);
  assert.equal(run.releaseReceipt.overallPassed,true);
  assert.equal(run.brownfieldState.receipts.filter(r=>r.purpose==='director_next').length,2);
  const {evaluateNodeEvidence}=await import('../lib/agentic/workflow/evidence-policy.mjs');
  const check=()=>evaluateNodeEvidence(run,[],'brownfield',true).blockers;
  assert.deepEqual(check(),[]);
  run.brownfieldState.directorLog=[];
  assert.ok(check().some(msg=>msg.includes('meeting')));
});

test('brownfield identical spec gaps stop before a third assignment or coding', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-repeat-data-'));
  const { repoDir, head } = await createSampleRepo('tf-bf-repeat-repo-');
  const prompts = [];
  const app = await createApp({
    dataDir, teamEnabled: false, agenticLlmForRole: role => createSpecReworkLlm({ specCalls: 0, codingTurn: 0 }, prompts)(role),
  });
  t.after(async () => {
    await app.close();
    await rm(repoDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });
  const project = await app.store.create({
    name: '重复遗漏', source: { content: '禁止访客删除已支付的跨境商品订单并清空客户资料。交付后汇报测试结果。' },
  });
  const run = await app.workflowEngine.startBrownfieldRun(project.id, {
    targetRepoPath: repoDir, sourceCommit: head, requirePrdApproval: false, awaitCompletion: true,
  });
  assert.equal(run.status, 'failed');
  assert.equal(prompts.length, 2);
  assert.match(run.automaticDelivery?.error || '', /未覆盖条款未变化/u);
  assert.notEqual(run.nodeTraces.coding?.status, 'passed');
});

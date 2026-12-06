import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createVerificationControl, compileManifest } from '../lib/verification-contract.mjs';
import { browserScenarioChecks, browserScenarioPolicyHash } from '../lib/browser-scenario-contract.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';
import { classifyReviewIssueCategory, validateProjectReviewResponse, decodeProjectReviewResponseV2 } from '../lib/project-review-model.mjs';
import { reconcilePlannedReviewIssues } from '../lib/planned-review-issues.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceHash = files => hash(validateProjectFiles(files));

test('4(b) documentation_evidence review opinions auto-downgrade to non-blocking advisory and do not block delivery', () => {
  const files = [
    { path: 'src/app.mjs', content: 'export function createApp(){ return { handle(){ return { status: 200 }; } }; }' },
    { path: 'docs/delivery.md', content: '# 交付说明\n包含功能与启动方式。' },
  ];
  assert.equal(classifyReviewIssueCategory({ file: 'docs/delivery.md', message: '交付文档缺少实测日志引用' }), 'documentation_evidence');
  assert.equal(classifyReviewIssueCategory({ file: 'src/app.mjs', message: '验收清单漏测了拖拽回待办和重启持久化场景' }), 'verification_gap');
  assert.equal(classifyReviewIssueCategory({ file: 'src/app.mjs', message: '保存任务时未校验空标题导致 500 错误' }), 'code_defect');

  const decoded = decodeProjectReviewResponseV2(JSON.stringify({
    summary: '业务代码通过，仅交付文档引用不全',
    issues: [
      { severity: 'blocking', category: 'documentation_evidence', file: 'docs/delivery.md', line: 1, message: '交付说明未列出测试报告文件路径' },
      { severity: 'blocking', file: 'docs/delivery.md', line: 2, message: '缺少运行证据与日志引用' },
    ],
    resolutions: [],
  }), { files });
  assert.equal(decoded.issues.length, 2);
  assert.equal(decoded.issues[0].category, 'documentation_evidence');
  assert.equal(decoded.issues[1].category, 'documentation_evidence');

  const validated = validateProjectReviewResponse(decoded, { files });
  const reconciled = reconcilePlannedReviewIssues({
    previousIssues: [],
    result: validated,
    commit: 'a'.repeat(40),
  });
  assert.equal(reconciled.openBlockingIssues, 0);
  assert.equal(reconciled.openCodeDefectIssues, 0);
  assert.equal(reconciled.openVerificationGapIssues, 0);
  assert.equal(reconciled.documentationNotes, 2);
  assert.ok(reconciled.issues.every(item => item.severity === 'advisory' && item.category === 'documentation_evidence' && item.nonBlockingReason));
});

if (!process.env.TASKFLOW_REVIEW_ROUTING_CHILD) {
  test('4(a), 4(b), 4(d) end-to-end review routing, same-candidate re-verification and 2-round stall stop', () => {
    const env = { ...process.env, TASKFLOW_REVIEW_ROUTING_CHILD: '1' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      '--experimental-test-module-mocks', '--test', '--test-reporter=tap', import.meta.filename,
    ], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /# fail 0/u);
  });
} else {
  const stopped = { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true, stopAcknowledged: true };
  let active = { httpRuns: 0, browserRuns: 0 };

  mock.module(new URL('../lib/windows-sandbox.mjs', import.meta.url).href, {
    namedExports: {
      createWindowsSandbox: () => ({ preflight: async () => ({ kind: 'trusted-test-only-mock' }) }),
    },
  });
  mock.module(new URL('../lib/http-scenarios.mjs', import.meta.url).href, {
    namedExports: {
      runHttpScenarios: async input => {
        active.httpRuns++;
        return {
          status: 'passed',
          binding: structuredClone(input.binding),
          sourceHash: sourceHash(input.files),
          manifestHash: input.manifest.manifestHash,
          policyHash: input.manifest.policyHash,
          terminationConfirmed: true,
          processes: [stopped],
          checks: input.manifest.checks.map(check => ({ id: check.id, passed: true, executed: true, expected: 'ok', actual: 'ok' })),
        };
      },
    },
  });
  mock.module(new URL('../lib/browser-scenarios.mjs', import.meta.url).href, {
    namedExports: {
      runBrowserScenarios: async input => {
        active.browserRuns++;
        return {
          status: 'passed',
          binding: structuredClone(input.binding),
          sourceHash: sourceHash(input.files),
          manifestHash: input.manifest.manifestHash,
          browserPolicyHash: browserScenarioPolicyHash,
          terminationConfirmed: true,
          browser: { closed: true, version: 'trusted-test-only-mock' },
          coverage: 'structural_only',
          processes: [{ ...stopped, kind: 'runtime', pid: 201 }, { ...stopped, kind: 'runtime', pid: 202 }, { ...stopped, kind: 'browser', pid: 203 }],
          checks: browserScenarioChecks(input.manifest.browser).map(rule => ({ ...rule, actual: rule.expected, passed: true })),
        };
      },
    },
  });

  const { startPlannedWebExecution, isPlannedWebDeliveryAccepted } = await import('../lib/planned-web-executor.mjs');
  const { createVerificationPlanningService } = await import('../lib/verification-planning-service.mjs');
  const { createPlannedExecutionService } = await import('../lib/planned-execution-service.mjs');
  const { inspectPlannedArchive } = await import('../lib/planned-archive.mjs');
  const { createPlannedDelivery } = await import('../lib/planned-delivery.mjs');
  const { getWebShellFiles } = await import('../lib/web-delivery.mjs');
  const { verificationModelPolicy } = await import('../lib/verification-model.mjs');
  const { contentRevision, planningRevision } = await import('../lib/planning-review.mjs');
  const { validateEngineeringPlan } = await import('../lib/engineering-plan.mjs');
  const { engineeringTasks } = await import('../lib/engineering-planner.mjs');

  const verifyBinding = { projectId: 'proj-route', runId: 'run-route', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
  const baseBinding = { ...verifyBinding, taskId: 'whole-planned-project', sourceRevision: 'c'.repeat(64) };
  const baseProposal = () => ({
    version: 1,
    id: 'task-app-check',
    name: '任务应用验收',
    sessions: [],
    steps: [
      { id: 'list_tasks', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'list', method: 'GET', path: '/api/tasks', assertions: [{ id: 'list_ok', op: 'status', value: 200 }] } },
    ],
    browser: {
      version: 1,
      sessions: ['visitor'],
      steps: [
        { id: 'open_home', session: 'visitor', requirementIds: ['R1'], op: 'goto', path: '/' },
        { id: 'see_board', session: 'visitor', requirementIds: ['R1'], op: 'visible', testId: 'task-board', value: true },
      ],
    },
  });
  const extendedProposal = () => {
    const p = baseProposal();
    p.steps.push({
      id: 'search_empty',
      type: 'request',
      dependsOn: ['list_tasks'],
      requirementIds: ['R1'],
      request: { id: 'search', method: 'GET', path: '/api/tasks?q=notfound', assertions: [{ id: 'search_ok', op: 'status', value: 200 }] },
    });
    return p;
  };
  const validFiles = (version = 1) => [
    { path: 'src/app.mjs', content: `export function createApp(){ return { version: ${version}, handle(){ return { status: 200 }; } }; }\n` },
    { path: 'docs/delivery.md', content: `# 交付文档 v${version}\n说明内容。\n` },
  ];
  const makeTask = () => ({
    title: '个人任务管理系统',
    summary: '支持任务列表与搜索',
    requirements: [{ id: 'R1', title: '任务管理', description: '支持查看和筛选任务', acceptance: ['任务列表可访问'] }],
    tasks: [{ id: 'T1', title: '实现任务应用', description: '实现接口与页面', dependsOn: [], requirementIds: ['R1'], writePaths: ['src/app.mjs', 'docs/delivery.md'], suggestedFiles: ['src/app.mjs', 'docs/delivery.md'], acceptance: ['接口正常'] }],
  });

  test('4(b) executor accepts candidate when Review only raises documentation_evidence issues and ZIP includes delivery/evidence-index.md', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-doc-advisory-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const docSpec = { title: '个人任务管理系统', summary: '摘要', requirements: makeTask().requirements };
    const docVerifyBinding = { ...verifyBinding, specRevision: contentRevision(docSpec) };
    const docBaseBinding = { ...baseBinding, specRevision: docVerifyBinding.specRevision };
    const control = createVerificationControl();
    const proposal = baseProposal();
    const approval = control.approve({ proposal, requirements: ['R1'], binding: docVerifyBinding, tasks: makeTask().tasks });
    const manifest = compileManifest({ proposal, requirements: ['R1'], binding: docVerifyBinding, tasks: makeTask().tasks, approval });
    control.beginCoding(approval);
    let codingCalls = 0, reviewCalls = 0;
    const handle = startPlannedWebExecution({
      outputDir: dir,
      binding: docBaseBinding,
      task: makeTask(),
      manifest,
      executable: process.execPath,
      assertCurrent: () => true,
      provider: async ({ onReceipt }) => {
        codingCalls++;
        const files = validFiles(codingCalls);
        const value = { files, summary: '生成任务应用', model: 'mock-code', usage: { inputTokens: 10, outputTokens: 20 } };
        await onReceipt({ model: value.model, finishReason: 'stop', usage: value.usage, content: JSON.stringify(value) });
        return value;
      },
      reviewer: async ({ files, onReceipt }) => {
        reviewCalls++;
        const opinion = {
          summary: '功能已满足，仅交付说明缺少证据引用',
          issues: [{ severity: 'blocking', category: 'documentation_evidence', file: 'docs/delivery.md', line: 1, evidence: '# 交付文档 v1', message: 'docs/delivery.md 缺少实测证据路径引用' }],
          resolutions: [],
        };
        await onReceipt({ model: 'mock-review', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 10 }, content: JSON.stringify(opinion) });
        return { ...opinion, model: 'mock-review', usage: { inputTokens: 5, outputTokens: 10 } };
      },
    });
    const record = await handle.done;
    assert.equal(record.status, 'accepted', `expected accepted, got ${record.status} (${record.errorCode}): ${record.error}\nevents=${JSON.stringify(record.events)}\ncalls=${JSON.stringify(record.modelCalls)}`);
    assert.equal(codingCalls, 1);
    assert.equal(reviewCalls, 1);
    assert.equal(record.versions[0].acceptance.review.openBlockingIssues, 0);
    assert.equal(record.versions[0].acceptance.issues[0].severity, 'advisory');
    assert.equal(record.versions[0].acceptance.issues[0].category, 'documentation_evidence');
    assert.equal(isPlannedWebDeliveryAccepted({ record, manifest }), true);

    const zip = await createPlannedDelivery({
      record,
      manifest,
      files: validFiles(1),
      requirements: '个人任务管理系统',
      spec: docSpec,
      tasks: makeTask().tasks,
    });
    const inspected = await inspectPlannedArchive(zip);
    assert.equal(inspected.integrityVerified, true);
    assert.ok(Buffer.from(zip).includes('delivery/evidence-index.md'));
  });

  test('4(d) executor stops explicitly after 2 consecutive rounds with unchanged open code_defect', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-stall-stop-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const control = createVerificationControl();
    const proposal = baseProposal();
    const approval = control.approve({ proposal, requirements: ['R1'], binding: verifyBinding, tasks: makeTask().tasks });
    const manifest = compileManifest({ proposal, requirements: ['R1'], binding: verifyBinding, tasks: makeTask().tasks, approval });
    control.beginCoding(approval);
    let codingCalls = 0, reviewCalls = 0;
    const handle = startPlannedWebExecution({
      outputDir: dir,
      binding: baseBinding,
      task: makeTask(),
      manifest,
      maxCalls: 4,
      maxReviewCalls: 4,
      executable: process.execPath,
      assertCurrent: () => true,
      provider: async ({ onReceipt }) => {
        codingCalls++;
        // Change code slightly each round so unchanged_candidate does not fire before review.
        const files = validFiles(codingCalls);
        const value = { files, summary: '修改任务应用', model: 'mock-code', usage: { inputTokens: 10, outputTokens: 20 } };
        await onReceipt({ model: value.model, finishReason: 'stop', usage: value.usage, content: JSON.stringify(value) });
        return value;
      },
      reviewer: async ({ files, previousIssues, onReceipt }) => {
        reviewCalls++;
        const appLine1 = files.find(f => f.path === 'src/app.mjs').content.split('\n')[0];
        const opinion = reviewCalls === 1
          ? {
            summary: '缺少空标题校验',
            issues: [{ severity: 'blocking', category: 'code_defect', file: 'src/app.mjs', line: 1, evidence: appLine1, message: '空标题未返回 400' }],
            resolutions: [],
          }
          : {
            summary: '空标题校验仍未修复',
            issues: [],
            resolutions: previousIssues.map(item => ({ id: item.id, status: 'open', reason: '修改后仍然未返回 400' })),
          };
        await onReceipt({ model: 'mock-review', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 10 }, content: JSON.stringify(opinion) });
        return { ...opinion, model: 'mock-review', usage: { inputTokens: 5, outputTokens: 10 } };
      },
    });
    const record = await handle.done;
    assert.equal(record.status, 'failed', `got ${record.status}: ${record.error}`);
    assert.equal(record.errorCode, 'rework_no_progress', `expected rework_no_progress, got ${record.errorCode}: ${record.error}`);
    assert.equal(codingCalls, 2, 'must stop after 2 consecutive unchanged rounds instead of burning maxCalls=4');
    assert.equal(reviewCalls, 2);
    assert.equal(record.stallDetails?.repeatedRounds, 2);
    assert.equal(record.stallDetails?.phase, 'acceptance');
    assert.match(record.error, /连续两轮/u);
  });

  test('4(a) verification_gap routes to checklist extension and passes on the SAME candidate with zero new coding calls', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-gap-route-'));
    let verification, planned;
    t.after(async () => {
      if (planned) await planned.shutdown();
      if (verification) await verification.shutdown();
      await rm(dir, { recursive: true, force: true });
    });
    const fakeExe = path.join(dir, 'sandbox.exe');
    await writeFile(fakeExe, 'stub');

    const source = { filename: 'requirements.md', content: '个人任务管理系统需求' };
    const spec = {
      title: '个人任务管理系统',
      summary: '支持任务列表与搜索',
      goals: ['管理个人任务'],
      roles: [],
      constraints: ['只使用已确认API'],
      acceptanceScenarios: ['任务列表可访问'],
      assumptions: [],
      questions: [],
      stack: { frontend: '原生 HTML/CSS/JavaScript', backend: 'Node.js', storage: 'SQLite' },
      requirements: [{ id: 'R1', title: '任务管理', description: '支持查看和筛选任务', acceptance: ['任务列表可访问'], sourceQuote: '个人任务管理系统需求' }],
    };
    const specRevision = contentRevision(spec);
    const engineeringPlan = validateEngineeringPlan({
      spec,
      binding: { projectId: baseBinding.projectId, runId: baseBinding.runId, specRevision },
      proposal: {
        version: 1,
        title: '个人任务管理工程',
        summary: '实现任务接口与看板',
        entities: [],
        routes: [{ id: 'LIST', method: 'GET', path: '/api/tasks', roles: [], request: '无', response: '200列表', errors: [], requirementIds: ['R1'] }],
        views: [{ id: 'HOME', path: '/', title: '任务看板', requirementIds: ['R1'], selectors: [{ testId: 'task-board', role: 'list' }] }],
        tasks: [{ id: 'T1', title: '实现任务应用', description: '实现接口与页面', requirementIds: ['R1'], dependsOn: [], writePaths: ['src/app.mjs', 'docs/delivery.md'], inputs: ['规格'], outputs: ['应用'], acceptance: ['接口正常'] }],
      },
    });
    const run = {
      id: baseBinding.runId,
      projectId: baseBinding.projectId,
      workflowVersion: 2,
      sourceSnapshot: source,
      sourceRevision: contentRevision(source),
      sourceGeneration: 0,
      sourceSuperseded: false,
      spec,
      specRevision,
      specQuestions: [],
      engineeringPlan,
      tasks: engineeringTasks(engineeringPlan),
      artifacts: [{ name: 'architecture.md', content: 'Node HTTP + SPA 架构' }],
      review: { passed: true, issues: [] },
      stages: [],
      status: 'succeeded',
      approvals: { spec: { revision: specRevision } },
      automaticDelivery: null,
    };
    run.planRevision = planningRevision(run);
    run.approvals.plan = { revision: run.planRevision, specRevision };
    const planning = {
      project: { id: baseBinding.projectId, name: '个人任务管理系统', source, currentSourceRevision: run.sourceRevision, sourceGeneration: 0 },
      run,
    };
    const config = { baseUrl: 'http://127.0.0.1:1/v1', model: 'mock-model', apiKey: '', thinking: 'disabled', jsonMode: true };

    let verificationModelCalls = 0;
    verification = await createVerificationPlanningService({
      rootDir: path.join(dir, 'verification'),
      getPlanning: async () => structuredClone(planning),
      getPlanningSync: () => structuredClone(planning),
      config,
      dependencies: {
        createModel: () => async ({ repair, onReceipt }) => {
          verificationModelCalls++;
          const proposal = repair ? extendedProposal() : baseProposal();
          const content = JSON.stringify(proposal);
          await onReceipt({ model: config.model, finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 20 }, content });
          return { proposal, model: config.model, usage: { inputTokens: 10, outputTokens: 20 }, policyHash: verificationModelPolicy.hash, coverage: 'structural_only' };
        },
      },
    });

    let codingCalls = 0, reviewCalls = 0;
    planned = await createPlannedExecutionService({
      rootDir: path.join(dir, 'planned'),
      verificationService: verification,
      getPlanningSync: () => structuredClone(planning),
      withCheckpoint: async (_pid, work) => work(),
      config,
      executable: fakeExe,
      dependencies: {
        loadBrowserDriver: async () => ({ chromium: { launchServer: async () => {}, connect: async () => {} } }),
        createProvider: () => async ({ onReceipt }) => {
          codingCalls++;
          const files = validFiles(codingCalls);
          const value = { files, summary: '生成任务应用', model: config.model, usage: { inputTokens: 12, outputTokens: 24 } };
          await onReceipt({ model: value.model, finishReason: 'stop', usage: value.usage, content: JSON.stringify(value) });
          return value;
        },
        createReviewer: () => async ({ files, previousIssues, onReceipt }) => {
          reviewCalls++;
          const appLine1 = files.find(f => f.path === 'src/app.mjs').content.split('\n')[0];
          const opinion = reviewCalls === 1
            ? {
              summary: '代码实现正确，但验收清单漏测了空搜索场景',
              issues: [{ severity: 'blocking', category: 'verification_gap', file: 'src/app.mjs', line: 1, evidence: appLine1, message: '验收清单漏测了空搜索返回空列表场景' }],
              resolutions: [],
            }
            : {
              summary: '扩展验收清单已补测空搜索场景并全部通过',
              issues: [],
              resolutions: previousIssues.map(item => ({ id: item.id, status: 'resolved', reason: '新增 search_empty 步骤已覆盖并验证通过' })),
            };
          await onReceipt({ model: config.model, finishReason: 'stop', usage: { inputTokens: 8, outputTokens: 12 }, content: JSON.stringify(opinion) });
          return { ...opinion, model: config.model, usage: { inputTokens: 8, outputTokens: 12 } };
        },
      },
    });

    // 1. Create and approve initial verification proposal.
    const { capabilities: vCaps } = await verification.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
    const { proposal: initialDraft } = await verification.propose({ projectId: baseBinding.projectId, runId: baseBinding.runId, contractRevision: vCaps.contractRevision });
    let listed;
    for (let i = 0; i < 40; i++) {
      listed = await verification.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
      if (listed.proposals[0].status === 'draft') break;
      await new Promise(r => setTimeout(r, 25));
    }
    const baseRow = listed.proposals.find(item => item.id === initialDraft.id);
    assert.equal(baseRow.status, 'draft');
    await verification.approve({ projectId: baseBinding.projectId, runId: baseBinding.runId, proposalId: baseRow.id, revision: baseRow.revision, feedback: '批准首版清单' });

    // 2. Start initial execution -> stops with verification_gap_rework_required (1 coding call, 1 review call).
    const { capabilities: pCaps } = await planned.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
    const { execution: firstExec } = await planned.start({
      projectId: baseBinding.projectId,
      runId: baseBinding.runId,
      proposalId: baseRow.id,
      revision: baseRow.revision,
      contractRevision: pCaps.contractRevision,
    });
    let firstRow;
    for (let i = 0; i < 80; i++) {
      const { executions } = await planned.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
      firstRow = executions.find(item => item.id === firstExec.id);
      if (!firstRow.active) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(firstRow.status, 'failed');
    assert.equal(firstRow.workflow.errorCode, 'verification_gap_rework_required', `firstRow=${JSON.stringify({ status: firstRow.status, error: firstRow.error, workflow: firstRow.workflow, events: firstRow.events })}`);
    assert.equal(firstRow.verificationGapRouting.issues.length, 1);
    assert.equal(codingCalls, 1, 'verification_gap must NOT trigger pointless coding rework');
    assert.equal(reviewCalls, 1);

    // 3. Anti-relaxation check: attempting to extend by deleting the original step is rejected!
    const relaxed = baseProposal();
    relaxed.steps = [{ id: 'only_new', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'only', method: 'GET', path: '/api/tasks?q=x', assertions: [{ id: 'only_ok', op: 'status', value: 200 }] } }];
    await assert.rejects(
      verification.extendForVerificationGaps({
        projectId: baseBinding.projectId,
        runId: baseBinding.runId,
        baseProposalId: baseRow.id,
        proposal: relaxed,
        sourceExecutionId: firstRow.id,
        candidateCommit: firstRow.verificationGapRouting.candidateCommit,
        sourceHash: firstRow.verificationGapRouting.sourceHash,
        gaps: firstRow.verificationGapRouting.issues,
        feedback: '尝试删减原有断言',
      }),
      error => error.code === 'invalid_proposal' && /删除已有/u.test(error.message),
    );

    // 4. Propose gap extension, approve it, and re-verify SAME candidate with 0 new coding calls!
    const { proposal: extDraft } = await verification.proposeGapExtension({
      projectId: baseBinding.projectId,
      runId: baseBinding.runId,
      contractRevision: vCaps.contractRevision,
      baseProposalId: baseRow.id,
      sourceExecutionId: firstRow.id,
      candidateCommit: firstRow.verificationGapRouting.candidateCommit,
      sourceHash: firstRow.verificationGapRouting.sourceHash,
      gaps: firstRow.verificationGapRouting.issues,
    });
    let extRow;
    for (let i = 0; i < 40; i++) {
      const l = await verification.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
      extRow = l.proposals.find(item => item.id === extDraft.id);
      if (extRow.status === 'draft') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(extRow.status, 'draft');
    await verification.approve({ projectId: baseBinding.projectId, runId: baseBinding.runId, proposalId: extRow.id, revision: extRow.revision, feedback: '批准补测扩展清单' });

    const { capabilities: repairCaps } = await planned.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
    const { execution: secondExec } = await planned.repair({
      projectId: baseBinding.projectId,
      runId: baseBinding.runId,
      executionId: firstRow.id,
      contractRevision: repairCaps.contractRevision,
      renewedDefinition: { proposalId: extRow.id, revision: extRow.revision },
      revalidateBase: true,
    });
    let secondRow;
    for (let i = 0; i < 80; i++) {
      const { executions } = await planned.list({ projectId: baseBinding.projectId, runId: baseBinding.runId });
      secondRow = executions.find(item => item.id === secondExec.id);
      if (!secondRow.active) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(secondRow.status, 'accepted', `expected accepted after same-candidate revalidation, got ${secondRow.status}: ${secondRow.error}`);
    assert.equal(secondRow.accepted, true);
    assert.equal(secondRow.actions.canDownload, true);
    assert.equal(codingCalls, 1, 'same-candidate re-verification must make ZERO new coding calls');
    assert.equal(reviewCalls, 2);
    assert.equal(verificationModelCalls, 2);

    // 5. Verify ZIP download works and includes delivery/evidence-index.md!
    const downloaded = await planned.download({ projectId: baseBinding.projectId, runId: baseBinding.runId, executionId: secondRow.id });
    const inspected = await inspectPlannedArchive(downloaded.buffer);
    assert.equal(inspected.integrityVerified, true);
    assert.ok(Buffer.from(downloaded.buffer).includes('delivery/evidence-index.md'));
  });
}

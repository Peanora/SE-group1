import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { runRequirementsMeeting } from '../lib/agentic/meeting.mjs';
import { meetingBlockers, validatePrdDecision } from '../lib/agentic/requirements-context.mjs';
import {
  appendNfrRowsToRtm,
  buildRealDesignChecklist,
  normalizeDesignReviewOutput,
} from '../lib/agentic/design-review.mjs';
import { buildIntegrationTestReport, buildRtmMatrix } from '../lib/agentic/reports.mjs';
import { assessScopeProfile } from '../lib/agentic/spec/scope-profile.mjs';
import { assertNoHttpRelaxation, validateAcceptanceScript } from '../lib/agentic/acceptance/validation.mjs';
import { validateWorkflowGraph } from '../lib/agentic/workflow-validator.mjs';
import { assertReleasePrerequisites, evaluateReleasePrerequisites } from '../lib/agentic/workflow/node-registry.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { createServiceState } from '../lib/agentic/delivery/service-state.mjs';
import { rewindCheckpoint } from '../lib/agentic/delivery/checkpoint.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';

test('meeting parse failure, empty proposals, missing votes and unverified citations block approval', async () => {
  const llm = {
    async chat({ purpose }) {
      if (purpose === 'meeting_moderator_converge') {
        return {
          content: JSON.stringify({
            projectTitle: 'Todo',
            executiveSummary: 'Todo app',
            inScope: [
              { id: 'PRD-001', title: 'Add todo', priority: 'P0', requirement: 'Create a todo item' },
              { id: 'PRD-002', title: 'Export PDF', priority: 'P0', requirement: 'Export invoice PDF', sourceIds: ['SRC-01'] },
            ],
          }),
          receipt: { purpose },
        };
      }
      if (purpose.startsWith('meeting_vote_')) {
        return { content: JSON.stringify({ votes: [] }), receipt: { purpose } };
      }
      return { content: 'not valid json response', receipt: { purpose } };
    },
  };
  const meeting = await runRequirementsMeeting({
    llm,
    requirements: 'Build a simple personal todo list to add and check off tasks.',
    enableCritiqueRound: false,
  });
  assert.equal(meeting.seatOutputs.every(s => s.parseFailed), true);
  assert.equal(meeting.prd.inScope[0].evidenceVerified, false);
  assert.equal(meeting.prd.inScope[0].sourceIds.length, 0);
  assert.equal(meeting.prd.inScope[1].evidenceVerified, false);
  const blockers = meetingBlockers(meeting);
  assert.ok(blockers.some(b => /解析失败/u.test(b)));
  assert.ok(blockers.some(b => /缺票|不完整表决/u.test(b)));
  assert.ok(blockers.some(b => /unverified|原文依据/u.test(b)));
  assert.throws(() => validatePrdDecision({ note: '' }, { meetingResult: meeting }), /未决阻塞项/u);
});

test('RTM anchors on approved PRD items and rejects 0-request HTTP tests as verified', () => {
  const prd = {
    inScope: [
      { id: 'PRD-001', title: 'Add todo', priority: 'P0' },
      { id: 'PRD-002', title: 'Delete todo', priority: 'P0' },
    ],
  };
  const spec = {
    title: 'Todo',
    requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: 'Add todo', priority: 'P0' }],
  };
  const tasks = [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }];
  const files = [{ path: 'src/app.mjs', content: 'export {};' }];

  const droppedRtm = buildRtmMatrix({
    prd,
    spec,
    tasks,
    candidateFiles: files,
    attempts: [{
      selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] add todo', passed: true, recordedRequests: 2 }] },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] ui', passed: true }] },
      review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [] },
    }],
    review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [] },
  });
  assert.equal(droppedRtm.rows.length, 2);
  assert.equal(droppedRtm.summary.verificationPassPct, 50);
  assert.deepEqual(droppedRtm.summary.unmappedPrdIds, ['PRD-002']);
  const report = buildIntegrationTestReport({
    spec,
    rtm: droppedRtm,
    attempts: [{
      selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 0 },
      browser: { passed: 1, failed: 0, skipped: false },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 1 }, browserSuite: { passed: 1 } },
  });
  assert.equal(report.exitCriteria.p0_verified, false);
  assert.equal(report.exitCriteria.scope_complete, false);
  assert.equal(report.overallPassed, false);

  const zeroReqRtm = buildRtmMatrix({
    prd: { inScope: [{ id: 'PRD-001', title: 'Add todo', priority: 'P0' }] },
    spec,
    tasks,
    candidateFiles: files,
    attempts: [{
      http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] fake', passed: true, recordedRequests: 0 }] },
      browser: { passed: 0, failed: 0, cases: [] },
    }],
    review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [] },
  });
  assert.equal(zeroReqRtm.rows[0].status, 'untested');
});

test('design review DR-02, DR-03, empty payload, and UI vs API NFR channel guards prevent false passes', () => {
  const checks = buildRealDesignChecklist({
    spec: {
      title: 'Invoices',
      persistenceRequired: true,
      requirements: [{ id: 'REQ-001', title: 'Create invoice' }],
      dataModel: ['invoices(id, customer_email, total_cents)'],
      apiRoutes: ['GET /health'],
      uiFlows: ['Open form'],
    },
    taskPlan: {
      tasks: [{
        id: 'TASK-001',
        title: 'Setup generic SQLite helper',
        description: 'Initialize SQLite connection only',
        requirementIds: ['REQ-001'],
        writePaths: ['src/app.mjs'],
      }],
    },
  });
  assert.equal(checks.find(c => c.id === 'DR-02').status, 'warn');
  assert.equal(checks.find(c => c.id === 'DR-03').status, 'warn');

  const emptyDr = normalizeDesignReviewOutput({}, {
    spec: { title: 'App', requirements: [{ id: 'REQ-001', title: 'Home' }], uiFlows: ['Home'], apiRoutes: ['GET /'] },
    taskPlan: { tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }] },
  });
  assert.notEqual(emptyDr.verdict, 'pass');

  const nfrRtm = appendNfrRowsToRtm({ rows: [] }, {
    spec: {
      nonFunctionalRequirements: [
        { id: 'NFR-001', category: 'usability', requirement: '桌面端页面布局清晰无横向溢出', testableClause: '桌面页面渲染正确无溢出' },
      ],
    },
    testPlan: { testMatrix: [{ id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'desktop' }] },
    attempts: [{
      http: { cases: [{ name: '[NFR-001] health check', passed: true, recordedRequests: 1 }] },
      browser: { cases: [] },
    }],
  });
  assert.equal(nfrRtm.nfrRows[0].status, 'untested');
});

test('scope profile strips negated clauses while preserving positive auth requirements', () => {
  assert.equal(assessScopeProfile({ requirements: 'simple todo list' }).tier, 'light');
  assert.equal(assessScopeProfile({ requirements: 'simple todo list. No login needed.' }).tier, 'light');
  assert.equal(assessScopeProfile({ requirements: '个人待办，不需要登录、权限和多用户。' }).tier, 'light');
  assert.notEqual(assessScopeProfile({ requirements: '普通访客不需要登录，但管理员需要登录后进行权限控制。' }).tier, 'light');
});

test('HTTP AST guard rejects constant, reflexive, unreachable, and request-less tests while allowing real helpers', () => {
  const badScripts = [
    'import test from "node:test"; import assert from "node:assert/strict"; test("[REQ-001] const", () => { assert.equal(1, 1); });',
    'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] tautology", async () => { const r = await requestJson("/"); assert.ok(true); });',
    'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] const var", async () => { const ok = true; await requestJson("/"); assert.ok(ok); });',
    'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] reflexive", async () => { const r = await requestJson("/"); assert.equal(r.status, r.status); });',
    'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] dead branch", async () => { let s = 200; if (false) { s = (await requestJson("/")).status; } assert.equal(s, 200); });',
  ];
  for (const script of badScripts) {
    assert.equal(validateAcceptanceScript(script, 'http').ok, false, `Should reject: ${script}`);
  }
  const goodScript = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson as send } from "./harness.mjs";',
    'async function fetchHealth() { return send("/health"); }',
    'test("[REQ-001] real health check", async () => { const res = await fetchHealth(); assert.equal(res.status, 200); });',
  ].join('\n');
  assert.equal(validateAcceptanceScript(goodScript, 'http').ok, true);
  assert.throws(() => assertNoHttpRelaxation(goodScript, badScripts[0]), /failed validation/u);
});

test('node registry and workflow validator enforce prerequisites, release gates, custom node rejection, and release rewind', async () => {
  const badGreenfield = createDefaultWorkflowGraphDraft({ projectId: 'p1', executionMode: 'greenfield' });
  badGreenfield.nodes.find(n => n.id === 'spec').enabled = false;
  assert.equal(validateWorkflowGraph(badGreenfield).valid, false);

  const failedBrownfieldRun = {
    executionMode: 'brownfield',
    workflowGraph: createDefaultWorkflowGraphDraft({ projectId: 'p2', executionMode: 'brownfield' }),
    nodeTraces: {
      coding: { status: 'passed' },
      api_test: { status: 'failed' },
      review: { status: 'pending' },
    },
    brownfieldState: {
      brownfield: { ok: false, testResult: { ok: false, exitCode: 1 } },
    },
  };
  assert.equal(evaluateReleasePrerequisites(failedBrownfieldRun).ok, false);
  assert.throws(() => assertReleasePrerequisites(failedBrownfieldRun), /前置验收条件未满足/u);

  const tracer = createPipelineTracer();
  await assert.rejects(
    executeBrownfieldNode('custom_1', { id: 'custom_1', kind: 'task', title: 'Custom Step' }, { tracer, run: {}, store: {}, runId: 'r1' }),
    /尚未绑定执行处理器/u,
  );
  assert.equal(tracer.snapshot().custom_1.status, 'failed');

  const files = [{ path: 'src/app.mjs', content: 'export const createApp = () => ({});' }];
  const sourceHash = computeSourceHash(files);
  const candidateCommit = 'c'.repeat(40);
  const httpTestCode = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] ok", async () => { const r = await requestJson("/"); assert.equal(r.status, 200); });';
  const browserTestCode = 'import { test, expect } from "./fixtures.mjs"; test("[REQ-001] home", async ({ page }) => { await expect(page.locator("main")).toBeVisible(); });';
  const digest = value => createHash('sha256').update(value).digest('hex');
  const stage = {
    nodeId: 'review',
    routing: 'accepted',
    candidateCommit,
    scripts: { httpTestCode, httpHash: digest(httpTestCode), browserTestCode, browserHash: digest(browserTestCode) },
    execution: { sourceHash, terminationConfirmed: true, sourceUnchanged: true, http: { passed: 1 }, browserSuite: { ok: true, passed: 1, failed: 0 } },
    review: { complete: true, verdict: 'pass', routing: 'accepted', openBlockingIssues: 0 },
  };
  const execData = {
    attemptNumber: 1,
    candidate: { status: 'completed', files, candidateCommit, sourceHash },
    stage,
    policyHash: digest('agentic-acceptance-playwright-v8'),
  };
  const cp = {
    priorNodeTraces: {},
    greenfieldSnapshot: {
      attempts: [{ attemptId: 'attempt-1', routing: 'accepted' }],
      execution: { ...execData, checksum: digest(JSON.stringify(execData)) },
    },
  };
  const rewound = rewindCheckpoint(cp, 'release');
  assert.equal(rewound.greenfieldSnapshot.attempts.length, 1);
  assert.equal(rewound.greenfieldSnapshot.attempts[0].attemptId, 'attempt-1');
});

test('persistence failure rolls back in-memory run state and tracer preserves head+tail logs with mirror callback', async () => {
  const run = { id: 'r-enospc', status: 'running', events: [], automaticDelivery: { status: 'running', phase: 'coding' } };
  const project = { id: 'p-enospc', updatedAt: '2026-01-01T00:00:00.000Z', runs: [run] };
  const state = createServiceState({
    dataDir: '.',
    store: {
      getRun: () => ({ project, run }),
      async save() { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
    },
  });
  await assert.rejects(
    state.persistRunState('p-enospc', 'r-enospc', { status: 'completed', phase: 'completed' }),
    /ENOSPC/u,
  );
  assert.equal(run.status, 'running');
  assert.equal(run.automaticDelivery.status, 'running');

  const mirrored = [];
  const tracer = createPipelineTracer({ saveLog: (nodeId, entry) => mirrored.push({ nodeId, ...entry }) });
  for (let i = 1; i <= 150; i += 1) {
    tracer.log('coding', 'info', 'step', `log-${i}`);
  }
  const codingTrace = tracer.snapshot().coding;
  assert.equal(mirrored.length, 150);
  assert.equal(codingTrace.logs.length, 120);
  assert.equal(codingTrace.droppedLogs, 30);
  assert.equal(codingTrace.logs[0].message, 'log-1');
  assert.equal(codingTrace.logs[19].message, 'log-20');
  assert.equal(codingTrace.logs[20].message, 'log-51');
  assert.equal(codingTrace.logs.at(-1).message, 'log-150');
});

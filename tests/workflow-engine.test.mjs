import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { RESCUE_REF_PREFIX, createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import {
  analyzeChangeImpact,
  validateWorkflowGraph,
} from '../lib/agentic/workflow-validator.mjs';
import { startServer } from '../server.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createTempGitRepo() {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'wf-bf-repo-'));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@local.invalid']);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'wf-bf-sample',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test app.test.mjs' },
  }, null, 2));
  await writeFile(path.join(repoDir, 'app.mjs'), 'export function greet(name) { return `Hello ${name}`; }\n');
  await writeFile(
    path.join(repoDir, 'app.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from './app.mjs';\ntest('greet', () => assert.equal(greet('SE'), 'Hello SE'));\n`,
  );
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return { repoDir, head: git(repoDir, ['rev-parse', 'HEAD']) };
}

test('validateWorkflowGraph enforces 3-level structure, contract, and parallel writePaths conflict rules + Change Impact', () => {
  const base = createDefaultWorkflowGraphDraft({ projectId: 'p1' });
  const okRes = validateWorkflowGraph(base);
  assert.equal(okRes.valid, true);
  assert.equal(okRes.issues.filter(i => i.level === 'error').length, 0);

  // Layer 1: cycle detection
  const cyclic = structuredClone(base);
  cyclic.nodes.find(n => n.id === 'spec').dependsOn = ['planning'];
  const cycRes = validateWorkflowGraph(cyclic);
  assert.equal(cycRes.valid, false);
  assert.ok(cycRes.issues.some(i => i.layer === 'structure' && /循环依赖/u.test(i.message)));

  // Layer 1: disabling required core node
  const disabledCore = structuredClone(base);
  disabledCore.nodes.find(n => n.id === 'coding').enabled = false;
  const coreRes = validateWorkflowGraph(disabledCore);
  assert.equal(coreRes.valid, false);
  assert.ok(coreRes.issues.some(i => i.layer === 'structure' && i.nodeId === 'coding'));

  // Layer 2: brownfield missing targetRepoPath
  const missingRepo = createDefaultWorkflowGraphDraft({ projectId: 'p1', executionMode: 'brownfield' });
  const repoRes = validateWorkflowGraph(missingRepo);
  assert.equal(repoRes.valid, false);
  assert.ok(repoRes.issues.some(i => i.layer === 'contract' && /targetRepoPath|本地 Git 仓库路径/u.test(i.message)));

  // Layer 3: parallel same-layer writePaths overlap
  const parallelConflict = structuredClone(base);
  parallelConflict.nodes.push(
    { id: 'TASK-A', kind: 'task', title: '后端路由', enabled: true, assignedRole: 'coding', requireHumanApproval: false, dependsOn: ['planning'], writePaths: ['src/api/'] },
    { id: 'TASK-B', kind: 'task', title: '共享服务', enabled: true, assignedRole: 'coding', requireHumanApproval: false, dependsOn: ['planning'], writePaths: ['src/'] },
  );
  const conflictRes = validateWorkflowGraph(parallelConflict);
  assert.equal(conflictRes.valid, false);
  assert.ok(conflictRes.issues.some(i => i.layer === 'conflict' && /写入范围冲突/u.test(i.message)));

  // Change Impact: modifying planning impacts design_review -> coding -> api_test -> e2e_test -> review -> release
  const edited = structuredClone(base);
  edited.nodes.find(n => n.id === 'planning').title = 'PM 任务编排（已修改）';
  const impact = analyzeChangeImpact(base, edited);
  assert.deepEqual(impact.changedNodeIds, ['planning']);
  assert.ok(impact.affectedDownstreamIds.includes('design_review'));
  assert.ok(impact.affectedDownstreamIds.includes('coding'));
  assert.ok(impact.affectedDownstreamIds.includes('release'));
  assert.ok(!impact.affectedDownstreamIds.includes('intake'));
});

async function assertNeedsConsent(base, projectId, versionId) {
  const missingConsent = await fetch(`${base}/api/projects/${projectId}/runs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflowVersionId: versionId, awaitCompletion: true }),
  });
  assert.equal(missingConsent.status, 400);
  assert.match(await missingConsent.text(), /modelUsageConfirmed/u);
}

test('HTTP workflow editing, version locking, brownfield execution with human gate, skipped node, and checkpoint rollback', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wf-http-data-'));
  const { repoDir, head } = await createTempGitRepo();

  let codingTurn = 0;
  const mockLlmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-wf', finishReason: 'stop', inputTokens: 30, outputTokens: 20, usageKnown: true, durationMs: 2, error: null };
      if (purpose.startsWith('meeting_seat_')) {
        return { content: JSON.stringify({ stanceSummary: '提案通过', proposals: [{ topic: '增量需求', detail: '新增 farewell 函数', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }], risksAndQuestions: [], nonGoals: [] }), receipt };
      }
      if (purpose.startsWith('meeting_critique_')) {
        return { content: JSON.stringify({ critiques: [{ targetRole: 'product_manager', severity: 'advisory', issue: '确保保留 greet 原函数', sourceIds: ['SRC-01'], suggestedResolution: '增量追加不删旧导出' }] }), receipt };
      }
      if (purpose === 'meeting_moderator_converge') {
        return { content: JSON.stringify({ projectTitle: '增量问候库', executiveSummary: '新增 farewell 并保持 greet 兼容', inScope: [{ id: 'PRD-001', title: '新增 farewell', priority: 'P0', requirement: '新增 farewell(name)', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }] }), receipt };
      }
      if (purpose === 'design_spec') {
        return { content: JSON.stringify({ title: '增量问候库', summary: '新增 farewell 函数', requirements: [{ id: 'REQ-001', title: '新增 farewell', acceptance: 'farewell 返回 Goodbye' }] }), receipt };
      }
      if (purpose.startsWith('pm_plan')) {
        return { content: JSON.stringify({ architecture: { summary: '单模块增量扩展' }, tasks: [{ id: 'TASK-01', title: '追加 farewell 与测试', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['app.mjs', 'app.test.mjs'], estimate: { optimisticHours: 1, mostLikelyHours: 2, pessimisticHours: 3, storyPoints: 2 } }] }), receipt };
      }
      if (purpose.startsWith('brownfield_turn_')) {
        codingTurn += 1;
        if (codingTurn === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'bf1', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'app.mjs', target: 'export function greet(name) { return `Hello ${name}`; }', replacement: 'export function greet(name) { return `Hello ${name}`; }\nexport function farewell(name) { return `Goodbye ${name}`; }' }) } },
              { id: 'bf2', function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.test.mjs', content: `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet, farewell } from './app.mjs';\ntest('greet', () => assert.equal(greet('SE'), 'Hello SE'));\ntest('farewell', () => assert.equal(farewell('SE'), 'Goodbye SE'));\n` }) } },
            ],
            receipt,
          };
        }
        return { content: '', toolCalls: [{ id: 'bf3', function: { name: 'finish', arguments: JSON.stringify({ summary: '完成 farewell 增量实现' }) } }], receipt };
      }
      // 3-seat review
      return {
        content: JSON.stringify({ verdict: 'pass', summary: 'Diff 清晰无阻塞问题', checklist: [{ item: '兼容性', status: 'pass', note: '保留原 greet' }], issues: [] }),
        receipt,
      };
    },
  });

  const app = await startServer({ dataDir, port: 0, loadEnv: false, agenticLlmForRole: mockLlmForRole });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  // 1. Inspect existing local Git repo via HTTP
  const inspectRes = await fetch(`${app.url}/api/git-repos/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repoPath: repoDir }),
  });
  assert.equal(inspectRes.status, 200);
  const { repo } = await inspectRes.json();
  assert.equal(repo.sourceCommit, head);

  // 2. Create project
  const project = await app.store.create({
    name: '存量仓库流程测试',
    source: { filename: 'change.md', content: '# 增量需求\n\n为 app.mjs 新增 farewell(name) 函数并补充单测。' },
  });

  // 3. Edit workflow draft: set brownfield + disable design_review + enable human gate on meeting
  const draftRes = await fetch(`${app.url}/api/projects/${project.id}/workflow-draft`);
  assert.equal(draftRes.status, 200);
  const { draft } = await draftRes.json();
  draft.executionMode = 'brownfield';
  draft.targetRepoPath = repoDir;
  draft.sourceCommit = head;
  draft.nodes.find(n => n.id === 'meeting').requireHumanApproval = true;
  draft.nodes.find(n => n.id === 'spec').requireHumanApproval = true;
  draft.nodes.find(n => n.id === 'design_review').enabled = false;
  draft.nodes.find(n => n.id === 'e2e_test').enabled = false;
  draft.nodes.find(n => n.id === 'review').dependsOn = ['api_test'];

  const saveRes = await fetch(`${app.url}/api/projects/${project.id}/workflow-draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft, changedNodeIds: ['design_review'] }),
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.validation.valid, true);
  assert.ok(saved.impact.affectedDownstreamIds.includes('coding'));

  // 4. Lock immutable version v1.0
  const lockRes = await fetch(`${app.url}/api/projects/${project.id}/workflow-versions/lock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '存量定制流程 v1' }),
  });
  assert.equal(lockRes.status, 201);
  const { version } = await lockRes.json();
  assert.equal(version.versionTag, 'v1.0');

  await assertNeedsConsent(app.url, project.id, version.id);

  // 5. Launch brownfield run -> must pause at `meeting` waiting for human decision
  const startRes = await fetch(`${app.url}/api/projects/${project.id}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflowVersionId: version.id, awaitCompletion: true, automaticDelivery: { modelUsageConfirmed: true } }),
  });
  assert.equal(startRes.status, 201);
  const { run: pausedRun } = await startRes.json();
  assert.equal(pausedRun.status, 'awaiting_human');
  assert.equal(pausedRun.pendingHumanNodeId, 'meeting');

  const meeting = pausedRun.nodeTraces.meeting.meetingAudit;
  assert.equal(meeting.proposals.length, 3);
  assert.equal(meeting.prd.inScope[0].id, 'PRD-001');
  assert.ok(meeting.sourceSegments.length);
  assert.ok(meeting.consensusVotes.length);
  const decision = (nodeId, feedback = '') => fetch(`${app.url}/api/projects/${project.id}/runs/${pausedRun.id}/control/human-decision`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId, action: 'approve', feedback, awaitCompletion: true }),
  });
  assert.equal((await decision('planning')).status, 409);
  const firstDecision = await decision('meeting', '保留现有 greet 功能。');
  assert.equal(firstDecision.status, 200);
  const { run: nextGate } = await firstDecision.json();
  assert.equal(nextGate.status, 'awaiting_human');
  assert.equal(nextGate.pendingHumanNodeId, 'spec');
  assert.ok(nextGate.automaticDelivery.usage.calls > pausedRun.automaticDelivery.usage.calls);
  assert.match(nextGate.nodeTraces.spec.promptsSent.at(-1).userPrompt, /保留现有 greet 功能/u);
  assert.equal(nextGate.nodeTraces.meeting.attempt, pausedRun.nodeTraces.meeting.attempt);
  assert.equal((await decision('meeting')).status, 409);
  // 6. Approve the second gate -> skip disabled nodes and run tests and review.
  const approveRes = await fetch(`${app.url}/api/projects/${project.id}/runs/${pausedRun.id}/control/human-decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'spec', action: 'approve', awaitCompletion: true }),
  });
  assert.equal(approveRes.status, 200);
  const { run: finalRun } = await approveRes.json();
  assert.equal(finalRun.status, 'completed', `Brownfield run failed: ${finalRun.automaticDelivery?.error}`);
  assert.equal(finalRun.nodeTraces.design_review.status, 'skipped');
  assert.equal(finalRun.nodeTraces.e2e_test.status, 'skipped');
  assert.equal(finalRun.nodeTraces.coding.status, 'passed');
  assert.equal(finalRun.nodeTraces.api_test.status, 'passed');
  assert.equal(finalRun.nodeTraces.review.status, 'passed');
  assert.match(finalRun.brownfieldDiff.patch, /\+export function farewell/u);

  // 7. Verify checkpoints & non-destructive rollback via HTTP
  const cpRes = await fetch(`${app.url}/api/projects/${project.id}/runs/${pausedRun.id}/checkpoints`);
  assert.equal(cpRes.status, 200);
  const { checkpoints } = await cpRes.json();
  assert.ok(checkpoints.length >= 1);

  await writeFile(path.join(finalRun.worktreePath, 'app.mjs'), 'CORRUPTED {{{');
  const rbRes = await fetch(`${app.url}/api/projects/${project.id}/runs/${pausedRun.id}/control/rollback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkpointId: checkpoints[0].id }),
  });
  assert.equal(rbRes.status, 200);
  const rbData = await rbRes.json();
  assert.ok(rbData.rescueRef.startsWith(RESCUE_REF_PREFIX));
  const restoredFile = await readFile(path.join(finalRun.worktreePath, 'app.mjs'), 'utf8');
  assert.match(restoredFile, /export function farewell/u);
});

test('greenfield mode enforces locked WorkflowVersion custom human gate on planning and rejects cleanly without duplicate LLM calls', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wf-gf-gate-'));
  let specCalls = 0;
  let codingCalls = 0;

  const mockLlmForRole = role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-gf', finishReason: 'stop', inputTokens: 20, outputTokens: 15, usageKnown: true, durationMs: 2, error: null };
      if (purpose.startsWith('meeting_seat_')) {
        return { content: JSON.stringify({ stanceSummary: 'OK', proposals: [{ topic: '首页', detail: '展示欢迎页', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }], risksAndQuestions: [], nonGoals: [] }), receipt };
      }
      if (purpose.startsWith('meeting_critique_')) {
        return { content: JSON.stringify({ critiques: [] }), receipt };
      }
      if (purpose === 'meeting_moderator_converge') {
        return { content: JSON.stringify({ projectTitle: '绿地门禁测试', executiveSummary: '测试自定义门禁', inScope: [{ id: 'PRD-001', title: '首页展示', priority: 'P0', requirement: '展示欢迎页', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }] }), receipt };
      }
      if (purpose.startsWith('meeting_vote_')) {
        return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree', reason: '符合需求' }] }), receipt };
      }
      if (purpose === 'design_spec') {
        specCalls += 1;
        return { content: JSON.stringify({ title: '绿地门禁测试', summary: '展示欢迎页', persistenceRequired: false, requirements: [{ id: 'REQ-001', title: '首页展示', acceptance: '返回 200' }] }), receipt };
      }
      if (purpose.startsWith('pm_task_plan')) {
        return {
          content: JSON.stringify({
            architecture: { overview: '单模块 Web 应用' },
            tasks: [
              { id: 'TASK-001', title: '后端服务', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'], estimate: { optimisticHours: 1, mostLikelyHours: 2, pessimisticHours: 3, storyPoints: 2 } },
              { id: 'TASK-002', title: '前端界面', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], writePaths: ['public/index.html'], estimate: { optimisticHours: 1, mostLikelyHours: 2, pessimisticHours: 3, storyPoints: 2 } },
            ],
          }),
          receipt,
        };
      }
      if (role === 'coding') codingCalls += 1;
      return { content: JSON.stringify({ verdict: 'pass', summary: 'OK', checklist: [], issues: [] }), receipt };
    },
  });

  const app = await startServer({ dataDir, port: 0, loadEnv: false, agenticLlmForRole: mockLlmForRole });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const project = await app.store.create({
    name: '绿地门禁测试项目',
    source: { filename: 'req.md', content: '# 欢迎页\n\n展示一句欢迎文案即可。' },
  });

  const { draft } = await (await fetch(`${app.url}/api/projects/${project.id}/workflow-draft`)).json();
  // Enable custom human gate on `planning` in greenfield mode!
  draft.nodes.find(n => n.id === 'planning').requireHumanApproval = true;
  await fetch(`${app.url}/api/projects/${project.id}/workflow-draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft }),
  });
  const { version } = await (await fetch(`${app.url}/api/projects/${project.id}/workflow-versions/lock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '绿地 planning 人工门禁' }),
  })).json();

  const conflict = await fetch(`${app.url}/api/projects/${project.id}/runs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflowVersionId: version.id, executionMode: 'brownfield' }),
  });
  assert.equal(conflict.status, 409, 'A locked graph cannot be routed into another execution engine');
  const { run } = await (await fetch(`${app.url}/api/projects/${project.id}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'model',
      workflowVersionId: version.id,
      automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
    }),
  })).json();

  // Wait until greenfield pauses at custom `planning` human gate
  let current = null;
  for (let i = 0; i < 60; i += 1) {
    current = (await (await fetch(`${app.url}/api/projects/${project.id}/runs/${run.id}`)).json()).run;
    if (current.status === 'awaiting_human' || current.status === 'failed' || current.status === 'completed') break;
    await new Promise(r => setTimeout(r, 80));
  }
  assert.equal(current.status, 'awaiting_human');
  assert.equal(current.pendingHumanNodeId, 'planning');
  assert.equal(specCalls, 1);
  assert.equal(codingCalls, 0, 'Coding must NOT start before human approves planning gate');

  // Reject cleanly via unified control/human-decision endpoint
  const rejRes = await fetch(`${app.url}/api/projects/${project.id}/runs/${run.id}/control/human-decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'planning', action: 'reject' }),
  });
  assert.equal(rejRes.status, 200);
  const { run: stoppedRun } = await rejRes.json();
  assert.equal(stoppedRun.pendingHumanNodeId, null);
  assert.equal(stoppedRun.automaticDelivery.status, 'stopped');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { ProjectStore } from '../lib/store.mjs';
import { assertSpecApproval, contentRevision } from '../lib/planning-review.mjs';
import { OfflineSpecificationRoles, advanceSpecificationMeeting, currentMeeting, assertSpecificationMeeting, startSpecificationMeeting,
  canRecheckStageChecklist, meetingModelAdvanceLimit, getStageChecklistRepair, applyStageChecklistAmendments,
  CHECKLIST_REPAIR_PROTOCOL, checklistFindingTargets } from '../lib/specification-meeting.mjs';
import { reservationMeetingPlanner, reservationMeetingSource } from '../examples/specification-meeting.mjs';

async function until(predicate) { for (let i = 0; i < 1000; i++) { if (predicate()) return; await delay(5); } assert.fail('等待规格停点超时'); }
export async function meetingFixture(t, options = {}) {
  const { sourceContent = reservationMeetingSource, ...appOptions } = options;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-meeting-'));
  const app = await createApp({ dataDir: directory, planner: reservationMeetingPlanner, stepDelayMs: 0, ...appOptions });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const project = await app.store.create({ name: '预约规格评审', source: { filename: 'reservation.md', content: sourceContent } });
  const run = await app.orchestrator.createRun(project.id);
  await until(() => run.status === 'awaiting_spec' && !app.orchestrator.state(run).driving && !app.orchestrator.state(run).active.size);
  const action = body => app.orchestrator.action(project.id, run.id, body);
  const start = scenario => action({ action: 'start_spec_meeting', revision: run.specRevision, scenario });
  const advance = () => action({ action: 'advance_spec_meeting', revision: run.specRevision, roundId: currentMeeting(run).id });
  const drive = async () => { for (let step = 0; step < 18 && currentMeeting(run).status === 'in_progress'; step++) await advance(); };
  const answer = async () => {
    const issue = (await app.orchestrator.describeRun(project, run)).planningIssue;
    return action({ action: 'answer_planning_issue', issueId: issue.id, continue: true,
      answers: Object.fromEntries(currentMeeting(run).issues.filter(i => i.blocking).map(i => [i.id, i.options[0]])) });
  };
  return { directory, app, project, run, action, start, advance, drive, answer };
}

test('已停止自动运行的旧阶段清单可在同一规格和轮次复核，保留原阻塞并逐项关闭', async t => {
  const calls = [];
  const f = await meetingFixture(t, { agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
    async specificationMeetingModelFetch(_url, { body }) {
      const request = JSON.parse(JSON.parse(body).messages[1].content);
      calls.push([request.stage, request.role, request.requiredResolutionIds]);
      const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
        rule: item.description, exception: '拒绝违规操作。', observable: item.acceptance })) }
        : { evidence: '核对当前定义及证据应产生的阶段。', findings: [], resolutions: request.requiredResolutionIds.map(id => ({ id,
          resolved: true, evidence: '实际架构证据在规格联合确认后的架构阶段核对。' })) };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    },
  });
  await f.start('model_review');
  for (let step = 0; step < 4; step++) await f.advance();
  const round = currentMeeting(f.run);
  const oldRoles = new OfflineSpecificationRoles();
  const formerFinding = { location: 'architecture 输入与证据', impact: '尚无架构证据。', condition: '规格确认前补交架构独立 Review。', blocking: true };
  await advanceSpecificationMeeting(f.run, { revision: f.run.specRevision, roundId: round.id }, { executor: {
    async review(request) {
      const receipt = await oldRoles.review(request);
      return request.role === 'architect' ? { ...receipt, passed: false, findings: [formerFinding] } : receipt;
    },
  } });
  f.run.automaticDelivery = { status: 'failed', stage: 'spec' };
  const checklist = round.nodes.find(node => node.id === 'checklist');
  const originalAttempt = structuredClone(checklist.attempts[0]);
  const originalSpec = f.run.specRevision;
  const originalCalls = calls.length;
  assert.equal(round.status, 'blocked');
  await assert.rejects(f.action({ action: 'approve_spec', revision: originalSpec }), /规格评审|联合确认/u);
  await assert.rejects(f.action({ action: 'advance_spec_meeting', revision: originalSpec, roundId: 'other-round' }), /换版/u);
  await assert.rejects(f.action({ action: 'repair_spec_meeting', revision: originalSpec, roundId: round.id }), /规格条款/u);
  const originalLimit = currentMeeting(f.run).modelRequests.limit;
  currentMeeting(f.run).modelRequests.limit = originalCalls + 9;
  await assert.rejects(f.advance(), /预算不足/u);
  currentMeeting(f.run).modelRequests.limit = originalLimit;
  const uncertain = currentMeeting(f.run).modelRequests.attempts.at(-1).requests[0];
  const originalUsage = uncertain.usage;
  uncertain.usage = null;
  await assert.rejects(f.advance(), error => error.status === 409 && /尚未终止或通过同版复核/u.test(error.message));
  currentMeeting(f.run).modelRequests.attempts.at(-1).requests[0].usage = originalUsage;
  assert.equal(calls.length, originalCalls);

  await f.advance();
  const current = currentMeeting(f.run);
  const savedChecklist = current.nodes.find(node => node.id === 'checklist');
  assert.equal(savedChecklist.status, 'passed');
  assert.deepEqual(savedChecklist.attempts[0], originalAttempt);
  assert.equal(savedChecklist.attempts[1].definitionRecheck, true);
  assert.equal(savedChecklist.attempts[1].legacyDefinitionRecheck, true);
  assert.deepEqual(current.obligations.map(item => item.condition), [formerFinding.condition]);
  assert.deepEqual(calls.slice(originalCalls).map(([stage, role, ids]) => [stage, role, ids.length]),
    ['architect', 'pm', 'tester', 'developer', 'integrator', 'delivery', 'independent'].map((role, index) => ['checklist', role, index === 0 ? 1 : 0]));
  assert.equal(f.run.specRevision, originalSpec);
  assert.equal(f.run.specReview.rounds.length, 1);
  assert.equal(current.id, round.id);
  await f.advance();
  assertSpecificationMeeting(f.run);
  assert.equal(f.run.stages.find(stage => stage.id === 'architecture').status, 'pending');
  await f.action({ action: 'approve_spec', revision: originalSpec, meetingRevision: currentMeeting(f.run).bundleRevision });
  assert.equal(currentMeeting(f.run).confirmation.kind, 'human_confirmation_of_model_review');
});

test('检查节点从同版断点继续，只派发缺席或版本不符的审阅席', async t => {
  for (const stale of [false, true]) await t.test(stale ? '旧版本回执重新检查' : '同版通过回执直接复用', async t => {
    const f = await meetingFixture(t, { agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
      async specificationMeetingModelFetch(_url, { body }) {
        const request = JSON.parse(JSON.parse(body).messages[1].content);
        const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
          rule: item.description, exception: '拒绝违规操作。', observable: item.acceptance })) }
          : { evidence: '按同版材料核对。', findings: [], resolutions: [] };
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 } });
      } });
    await f.start('model_review');
    const { run } = f, round = currentMeeting(run), revision = run.specRevision;
    const roles = new OfflineSpecificationRoles();
    const advance = executor => advanceSpecificationMeeting(run, { revision, roundId: round.id }, { executor });
    for (let i = 0; i < 4; i++) await f.advance();
    await advance({ async review(request) {
      if (request.role === 'tester') throw Object.assign(new Error('当前席未取得回复，允许在同一节点继续。'), { retryable: true });
      return roles.review(request);
    } });
    const node = round.nodes.find(item => item.id === 'checklist');
    assert.equal(round.status, 'waiting');
    assert.equal(node.attempts[0].retryable, true);
    assert.deepEqual(node.reviews.map(item => item.role), ['architect', 'pm', 'developer', 'integrator', 'delivery', 'independent']);
    const firstAttempt = structuredClone(node.attempts[0]);
    if (stale) node.reviews[1].artifactRevision = '0'.repeat(64);

    const sent = [];
    await advance({ async review(request) { sent.push(request.role); return roles.review(request); } });
    assert.equal(node.status, 'passed');
    assert.deepEqual(node.attempts[0], firstAttempt);
    assert.deepEqual(node.attempts[1].reusedReviewRoles, ['architect', ...(stale ? [] : ['pm']), 'developer', 'integrator', 'delivery', 'independent']);
    assert.deepEqual(sent, [...(stale ? ['pm'] : []), 'tester']);
    assert.deepEqual(node.reviews.map(item => item.role), ['architect', 'pm', 'tester', 'developer', 'integrator', 'delivery', 'independent']);
    assert.ok(node.reviews.every(item => item.artifactRevision === node.selfTest.artifactRevision));
  });
});

test('同轮次清单允许再次复核未审阅的新定义，拒绝相同或退回的字段版本', async t => {
  let calls = 0, closingRequest;
  const f = await meetingFixture(t, { agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
    async specificationMeetingModelFetch(_url, { body }) {
      calls++;
      const request = JSON.parse(JSON.parse(body).messages[1].content);
      if (request.stage === 'checklist' && request.requiredResolutionIds.length) closingRequest = request;
      const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
        rule: item.description, exception: '拒绝违规操作。', observable: item.acceptance })) }
        : { evidence: '核对同版阶段清单。', findings: [], resolutions: request.requiredResolutionIds.map(id => ({ id,
          resolved: true, evidence: '任务计划交付已明确每项任务输入、产物、依赖和验收条件。' })) };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    },
  });
  await f.start('model_review');
  for (let step = 0; step < 4; step++) await f.advance();
  const initial = currentMeeting(f.run), originalSpec = f.run.specRevision, firstNodes = structuredClone(initial.nodes.slice(0, 4));
  const finding = { stageId: 'tasks', definitionField: 'deliverables', location: 'checklist[id=tasks].deliverables',
    impact: '每项任务的输入缺少定义。', condition: '列出规格条款、前置产物、上下文及其他任务交付要素。', blocking: true };
  const fixtureRoles = new OfflineSpecificationRoles();
  await advanceSpecificationMeeting(f.run, { revision: originalSpec, roundId: initial.id }, { executor: {
    async review(request) {
      const receipt = await fixtureRoles.review(request);
      return request.role === 'developer' ? { ...receipt, passed: false, findings: [finding] } : receipt;
    },
  } });
  f.run.automaticDelivery = { status: 'failed', stage: 'spec' };
  const before = calls;
  assert.equal(canRecheckStageChecklist(f.run), false);
  await assert.rejects(f.advance(), /无法执行/u);
  assert.equal(calls, before);

  // Represent a saved review of the preceding platform template and its bound receipts.
  const round = currentMeeting(f.run), checklist = round.nodes.find(node => node.id === 'checklist');
  const taskDefinitions = artifact => artifact.checklist.find(stage => stage.id === 'tasks');
  const actualArtifactRevision = checklist.selfTest.artifactRevision;
  const actualDeliverablesRevision = contentRevision(taskDefinitions(checklist.artifact).deliverables);
  const oldestDeliverables = ['带依赖、交接产物与验收条件的任务计划'];
  const formerDeliverables = ['逐项列出任务输入（承接的规格条款、所需前置产物和上下文）、交接产物、依赖和验收条件的任务计划'];
  const oldestArtifact = structuredClone(checklist.artifact);
  taskDefinitions(oldestArtifact).deliverables = oldestDeliverables;
  const oldestArtifactRevision = contentRevision(oldestArtifact);
  checklist.artifact.checklist.find(stage => stage.id === 'tasks').deliverables = formerDeliverables;
  round.checklist = structuredClone(checklist.artifact.checklist);
  const formerArtifactRevision = contentRevision(checklist.artifact);
  for (const item of [checklist.selfTest, ...checklist.reviews, checklist.attempts[0].selfTest, ...checklist.attempts[0].reviewReceipts]) {
    item.artifactRevision = formerArtifactRevision;
  }
  const secondAttempt = checklist.attempts[0];
  delete secondAttempt.checklistFieldRevisions;
  const firstAttempt = structuredClone(secondAttempt);
  for (const item of [firstAttempt.selfTest, ...firstAttempt.reviewReceipts]) item.artifactRevision = oldestArtifactRevision;
  Object.assign(secondAttempt, { attempt: 2, definitionRecheck: true, definitionChanges: [{ stageId: 'tasks', definitionField: 'deliverables',
    fromRevision: contentRevision(oldestDeliverables), revision: contentRevision(formerDeliverables) }], previousArtifactRevision: oldestArtifactRevision });
  checklist.attempts.unshift(firstAttempt);
  const formerAttempts = structuredClone(checklist.attempts);
  const otherBlocker = { ...finding, definitionField: 'condition' };
  checklist.blocking.push(otherBlocker);
  assert.equal(canRecheckStageChecklist(f.run), false);
  checklist.blocking.pop();

  const reverted = structuredClone(f.run);
  const earlier = currentMeeting(reverted).nodes.find(node => node.id === 'checklist').attempts[0];
  earlier.selfTest.artifactRevision = actualArtifactRevision;
  assert.equal(canRecheckStageChecklist(reverted), false);
  earlier.selfTest.artifactRevision = oldestArtifactRevision;
  earlier.checklistFieldRevisions = { tasks: { deliverables: actualDeliverablesRevision } };
  assert.equal(canRecheckStageChecklist(reverted), false);
  delete earlier.checklistFieldRevisions;
  earlier.definitionChanges = [{ stageId: 'tasks', definitionField: 'deliverables', fromRevision: actualDeliverablesRevision }];
  assert.equal(canRecheckStageChecklist(reverted), false);

  assert.equal(canRecheckStageChecklist(f.run), true);
  assert.equal(meetingModelAdvanceLimit(f.run), 7);
  assert.equal(meetingModelAdvanceLimit(f.run, { includeConfirmation: true }), 10);

  await f.advance();
  assert.equal(calls, before + 7);
  assert.equal(checklist.status, 'passed');
  assert.deepEqual(checklist.attempts.slice(0, 2), formerAttempts);
  assert.deepEqual(round.nodes.slice(0, 4), firstNodes);
  const acceptedAttempt = checklist.attempts[2];
  assert.equal(acceptedAttempt.definitionRecheck, true);
  assert.equal(acceptedAttempt.legacyDefinitionRecheck, false);
  assert.equal(acceptedAttempt.previousArtifactRevision, formerArtifactRevision);
  const currentDeliverables = round.checklist.find(stage => stage.id === 'tasks').deliverables;
  assert.equal(currentDeliverables.length, 5);
  assert.match(currentDeliverables[0], /inputs.*需求编号.*前置产物.*上下文/u);
  assert.ok(currentDeliverables[0].endsWith(round.coverage.map(row => row.requirementId).join('、')));
  assert.match(currentDeliverables[1], /outputs.*交接产物/u);
  assert.match(currentDeliverables[2], /直接依赖.*dependsOn/u);
  assert.match(currentDeliverables[3], /验收条件.*acceptance/u);
  assert.match(currentDeliverables[4], /writePaths.*串行依赖/u);
  assert.deepEqual(acceptedAttempt.definitionChanges, [{ stageId: 'tasks', definitionField: 'deliverables',
    fromRevision: contentRevision(formerDeliverables), revision: contentRevision(currentDeliverables) }]);
  assert.equal(acceptedAttempt.checklistFieldRevisions.tasks.deliverables, actualDeliverablesRevision);
  assert.equal(closingRequest.role, 'developer');
  assert.equal(closingRequest.requiredResolutionIds.length, 1);
  assert.equal(round.obligations.find(item => item.id === closingRequest.requiredResolutionIds[0]).condition, finding.condition);
  assert.equal(canRecheckStageChecklist(f.run), false);
  assert.equal(f.run.specRevision, originalSpec);
  assert.equal(f.run.specReview.rounds.length, 1);
  await f.advance();
  assertSpecificationMeeting(f.run);
});

test('同版架构门禁补齐有来源的模块划分与完整项目后由原席复核', async t => {
  const layout = '保持清晰的项目目录结构，合理划分模块，避免代码过度耦合。';
  const delivery = '请自主完成从需求分析、架构设计、代码编写到测试验收的完整开发流程，而非仅提供代码片段或开发建议。';
  const tests = '编写必要的测试，实际运行项目并检查功能是否正常。';
  const readme = '提供 README，说明项目结构、技术选型和启动方式。';
  const requirements = [
    { id: 'R-LAYOUT', title: '清晰的项目目录结构与模块划分', sourceQuote: layout, description: layout,
      acceptance: ['按职责划分目录、模块与文件，界面渲染和数据持久化分别承载。'], kind: 'constraint' },
    { id: 'R-RUNNABLE', title: '完整项目交付而非代码片段', sourceQuote: delivery, description: delivery,
      acceptance: ['完整可运行项目包含前端、后端或数据层及配置，按说明可启动和访问。'], kind: 'constraint' },
    { id: 'R-TESTS', title: '运行必要测试', sourceQuote: tests, description: tests,
      acceptance: ['用同一版本实际运行项目和必要测试。'], kind: 'constraint' },
    { id: 'R-README', title: '提供 README', sourceQuote: readme, description: readme,
      acceptance: ['说明项目结构、技术选型及启动方式。'], kind: 'constraint' },
    { id: 'R-UI', title: '窄屏可用', sourceQuote: '窄屏布局应保持可用。', description: '窄屏布局应保持可用。',
      acceptance: ['窄屏可访问主要操作。'], kind: 'functional' },
  ];
  const planner = { ...reservationMeetingPlanner, analyzeRequirements: () => ({
    ...reservationMeetingPlanner.analyzeRequirements(), requirements,
  }) };
  const rechecks = [];
  const f = await meetingFixture(t, { planner, sourceContent: requirements.map(item => item.sourceQuote).join('\n'),
    agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
    async specificationMeetingModelFetch(_url, { body }) {
      const request = JSON.parse(JSON.parse(body).messages[1].content);
      if (request.stage === 'checklist') rechecks.push(request);
      const currentDefinition = request.currentDefinitions?.find(item => item.stageId === 'architecture' && item.definitionField === 'independentReview');
      const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
        rule: item.description, exception: '记录失败结果。', observable: item.acceptance })) }
        : { evidence: '逐项核对当前版本。', findings: [], resolutions: request.requiredResolutionIds.map(id => ({ id,
          resolved: /目录/u.test(currentDefinition?.currentValue ?? '') && /启动/u.test(currentDefinition?.currentValue ?? ''),
          evidence: '当前架构检查已明确目录与完整可运行项目的启动边界。' })) };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    },
  });
  await f.start('model_review');
  for (let step = 0; step < 4; step++) await f.advance();
  const round = currentMeeting(f.run), revision = f.run.specRevision, spec = structuredClone(f.run.spec);
  const passedNodes = structuredClone(round.nodes.slice(0, 4)), proposals = structuredClone(round.proposals);
  const finding = { stageId: 'architecture', definitionField: 'independentReview', location: 'architecture.independentReview',
    impact: '目录职责与完整交付边界未核对。', condition: '按条款复核目录与职责、前端和数据层、配置与启动入口。', blocking: true };
  const fixture = new OfflineSpecificationRoles();
  await advanceSpecificationMeeting(f.run, { revision, roundId: round.id }, { executor: {
    async review(request) {
      const review = await fixture.review(request);
      return request.role === 'delivery' ? { ...review, passed: false, findings: [finding] } : review;
    },
  } });
  f.run.automaticDelivery = { status: 'failed', stage: 'spec' };
  const node = round.nodes.find(item => item.id === 'checklist');
  assert.equal(round.status, 'blocked');
  assert.equal(canRecheckStageChecklist(f.run), false);

  // Load the historical architecture definition and its matching sealed review evidence.
  const previous = node.artifact.checklist.find(stage => stage.id === 'architecture');
  previous.independentReview = '核对承载模块、接口责任与失败处理。';
  previous.selfTest = '每条关键需求定位承载模块、接口责任和失败行为';
  for (const rule of previous.rules) rule.reviewFocus = previous.independentReview;
  round.checklist = structuredClone(node.artifact.checklist);
  const formerArtifactRevision = contentRevision(node.artifact);
  const historical = node.attempts[0];
  for (const evidence of [node.selfTest, ...node.reviews, historical.selfTest, ...historical.reviewReceipts]) evidence.artifactRevision = formerArtifactRevision;
  for (const field of ['independentReview', 'selfTest', 'rules']) historical.checklistFieldRevisions.architecture[field] = contentRevision(previous[field]);
  const formerAttempt = structuredClone(historical);
  node.blocking.push({ ...finding, stageId: 'tasks' });
  assert.equal(canRecheckStageChecklist(f.run), false);
  node.blocking.pop();
  assert.equal(canRecheckStageChecklist(f.run), true);

  await f.advance();
  assert.equal(node.status, 'passed');
  const updated = round.checklist.find(stage => stage.id === 'architecture');
  assert.match(updated.selfTest, /目录/u);
  assert.match(updated.selfTest, /启动/u);
  assert.match(updated.rules.find(rule => rule.requirementId === 'R-LAYOUT').reviewFocus, /目录.*职责|职责.*目录/u);
  assert.match(updated.rules.find(rule => rule.requirementId === 'R-RUNNABLE').reviewFocus, /启动/u);
  for (const field of ['condition', 'selfTest', 'independentReview']) {
    assert.match(updated[field], /R-TESTS .*隔离运行入口/u);
    assert.match(updated[field], /R-README .*README 的交付位置/u);
  }
  assert.match(updated.rules.find(rule => rule.requirementId === 'R-TESTS').reviewFocus, /实际执行证据/u);
  assert.match(updated.rules.find(rule => rule.requirementId === 'R-README').reviewFocus, /README 的交付位置/u);
  assert.equal(updated.rules.find(rule => rule.requirementId === 'R-UI').reviewFocus, '核对承载模块、接口责任与失败处理。');
  assert.ok(updated.rules.every(rule => rule.executed === false));
  assert.deepEqual(node.attempts[0], formerAttempt);
  assert.deepEqual(node.attempts[1].definitionChanges, [{ stageId: 'architecture', definitionField: 'independentReview',
    fromRevision: contentRevision(previous.independentReview), revision: contentRevision(updated.independentReview) }]);
  assert.equal(rechecks.length, 7);
  assert.deepEqual(rechecks.filter(request => request.requiredResolutionIds.length).map(request => request.role), ['delivery']);
  assert.deepEqual(round.nodes.slice(0, 4), passedNodes);
  assert.deepEqual(round.proposals, proposals);
  assert.deepEqual(f.run.spec, spec);
  assert.equal(f.run.specRevision, revision);
  assert.equal(currentMeeting(f.run).id, round.id);
  await f.advance();
  assertSpecificationMeeting(f.run);
});

test('任务看板的五处清单缺陷按原规格和轮次修订，原席复核未来同版证据的归属', async t => {
  const commonSource = '编写必要的测试，实际运行项目并检查功能是否正常。';
  const requirements = [
    { id: 'R-018', title: '编写必要的测试', sourceQuote: '编写必要的测试', kind: 'constraint',
      description: '随项目交付可执行的测试。', acceptance: ['在交付仓库中可定位测试源码和执行入口。'] },
    { id: 'R-019', title: '实际运行项目并检查功能', sourceQuote: commonSource, kind: 'constraint',
      description: '实际启动交付项目并进行功能检查。', acceptance: ['可核对交付版本的实际启动命令和成功启动结果。', '可核对实际测试和运行中的网页功能检查。'] },
  ];
  const planner = { ...reservationMeetingPlanner, analyzeRequirements: () => ({ ...reservationMeetingPlanner.analyzeRequirements(), requirements }) };
  const f = await meetingFixture(t, { planner, sourceContent: commonSource,
    agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' } });
  await f.start('model_review');
  const { run } = f;
  const round = currentMeeting(run), revision = run.specRevision, spec = structuredClone(run.spec);
  const roles = new OfflineSpecificationRoles();
  const advance = executor => advanceSpecificationMeeting(run, { revision, roundId: round.id }, { executor });
  for (let i = 0; i < 4; i++) await advance(roles);
  const passed = structuredClone(round.nodes.slice(0, 4));
  const locations = [['architecture', 'rules'], ['tasks', 'deliverables'], ['development', 'inputs'],
    ['integration', 'requiredEvidence'], ['delivery', 'requiredEvidence']];
  const findings = locations.map(([stageId, definitionField]) => ({ stageId, definitionField, location: `${stageId}.${definitionField}`,
    blocking: true, impact: '旧定义缺少本阶段所需的交接或运行证据。', condition: '在本字段说明可核对的角色、输入或证据。' }));
  await advance({ async review(request) {
    const receipt = await roles.review(request);
    if (request.role === 'architect') return { ...receipt, passed: false, findings: findings.slice(0, 3) };
    if (request.role === 'delivery') return { ...receipt, passed: false, findings: findings.slice(3) };
    return receipt;
  } });
  const node = round.nodes.find(item => item.id === 'checklist');
  assert.equal(node.attempts[0].reviewReceipts.length, 7);
  assert.deepEqual(node.blocking.map(({ stageId, definitionField }) => [stageId, definitionField]), locations);
  assert.equal(canRecheckStageChecklist(run), false, '相同字段不能触发重跑');
  const old = new Map([
    ['tasks.deliverables', ['任务输出和验收条件']],
    ['development.inputs', ['当前设计规格', '已批准的验收定义', '已放行的直接前置产物']],
    ['integration.requiredEvidence', '集成提交、接口/数据库/浏览器端到端运行结果'],
    ['delivery.requiredEvidence', '交付绑定、包哈希及干净目录启动记录'],
  ]);
  for (const [stageId, field] of locations) {
    const stage = node.artifact.checklist.find(item => item.id === stageId);
    if (stageId === 'architecture') stage.rules.forEach(rule => { rule.reviewFocus = '核对测试目录和隔离运行入口。'; });
    else stage[field] = old.get(`${stageId}.${field}`);
    node.attempts[0].checklistFieldRevisions[stageId][field] = contentRevision(stage[field]);
  }
  round.checklist = structuredClone(node.artifact.checklist);
  const oldArtifactRevision = contentRevision(node.artifact);
  for (const receipt of [node.selfTest, ...node.reviews, node.attempts[0].selfTest, ...node.attempts[0].reviewReceipts]) receipt.artifactRevision = oldArtifactRevision;
  const oldAttempt = structuredClone(node.attempts[0]);
  assert.equal(canRecheckStageChecklist(run), true);

  const reviewed = [];
  await advance({ async review(request) {
    reviewed.push(request);
    const receipt = await roles.review({ ...request, obligations: [] });
    return { ...receipt, resolutions: request.obligations.map(({ id }) => ({ id, resolved: true, evidence: '夹具核对了当前定义。' })) };
  } });
  assert.equal(node.status, 'passed');
  assert.deepEqual(node.attempts[0], oldAttempt);
  assert.deepEqual(node.attempts[1].definitionChanges.map(({ stageId, definitionField }) => [stageId, definitionField]), locations);
  assert.equal(node.attempts[1].previousArtifactRevision, oldArtifactRevision);
  assert.deepEqual(round.nodes.slice(0, 4), passed);
  assert.deepEqual(run.spec, spec);
  assert.equal(run.specRevision, revision);
  assert.equal(currentMeeting(run).id, round.id);
  assert.deepEqual(reviewed.map(({ role, obligations }) => [role, obligations.length]),
    [['architect', 3], ['pm', 0], ['tester', 0], ['developer', 0], ['integrator', 0], ['delivery', 2], ['independent', 0]]);
  const stages = Object.fromEntries(round.checklist.map(stage => [stage.id, stage]));
  const byRequirement = Object.fromEntries(stages.architecture.rules.map(rule => [rule.requirementId, rule.reviewFocus]));
  assert.match(byRequirement['R-018'], /测试源码目录.*覆盖模块.*隔离运行入口/u);
  assert.match(byRequirement['R-019'], /应用启动入口.*网页.*检查范围.*取证责任/u);
  assert.doesNotMatch(byRequirement['R-019'], /测试源码目录/u);
  for (const key of ['condition', 'selfTest', 'independentReview']) assert.match(stages.architecture[key], /R-019.*同版架构.*实际执行证据由对应阶段/u);
  assert.match(stages.tasks.deliverables.at(-1), /writePaths.*重叠写入.*串行依赖/u);
  assert.match(stages.development.inputs.join(' '), /同版已审阅的任务条目.*必须执行的断言.*直接前置任务产物/u);
  assert.match(stages.integration.requiredEvidence, /同一集成提交.*浏览器端到端.*数据一致性.*适用的接口和存储层.*不适用/u);
  assert.ok(stages.architecture.deliverables.some(item => stages.integration.inputs.includes(item) && /同版已审阅架构.*接口和存储层/u.test(item)));
  assert.ok(stages.acceptance.deliverables.some(item => stages.integration.inputs.includes(item) && /批准.*任务编号和检查编号/u.test(item)));
  assert.ok(stages.development.deliverables.some(item => stages.integration.inputs.includes(item) && /转交.*任务编号、检查编号/u.test(item)));
  assert.ok(stages.integration.deliverables.some(item => stages.delivery.inputs.includes(item) && /集成提交.*交付承接/u.test(item)));
  const confirmedArchiveProof = stages.delivery.requiredEvidence.match(/在干净目录解包实际候选源码 ZIP.*README.*启动.*该 ZIP 启动的网页.*已承诺功能.*冷启动记录和网页功能检查记录均绑定该 ZIP 的 SHA-256。/u)?.[0];
  assert.ok(confirmedArchiveProof);
  assert.ok(byRequirement['R-019'].includes(confirmedArchiveProof));
  assert.match(stages.delivery.requiredEvidence, /实际测试执行记录可来自该包.*追溯至该包对应的已验收集成提交/u);
});

test('阶段评审整批重审五处放行与证据定义，按已确认检查区分源码和运行取证', async t => {
  const cases = [
    ['R-FILES', '交付目录结构', '按目录树和文件命名可找到启动入口、实现及测试文件。'],
    ['R-MODULE', '按职责划分模块', '可核对模块职责边界和模块间的调用关系。'],
    ['R-TEST', '编写自动化测试', '测试用例可查看执行入口、关键输入和断言。'],
    ['R-RUN', '实际启动应用', '保存实际启动命令、成功启动和运行中的网页功能检查结果。'],
    ['R-DOC', '提供 README', 'README 所述目录、技术选型和启动方式与实际源码相符。'],
    ['R-PACK', '交付完整可运行项目', '可定位完整项目源码及依赖配置，并追溯约定的需求、架构设计、实现及验收结果。'],
  ];
  const requirements = cases.map(([id, title, accepted]) => ({ id, title, kind: 'constraint', sourceQuote: accepted, description: title, acceptance: [accepted] }));
  const planner = { ...reservationMeetingPlanner, analyzeRequirements: () => ({ ...reservationMeetingPlanner.analyzeRequirements(), requirements }) };
  const f = await meetingFixture(t, { planner, sourceContent: requirements.map(item => item.sourceQuote).join('\n'),
    agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' } });
  await f.start('model_review');
  const { run } = f, round = currentMeeting(run), revision = run.specRevision;
  const roles = new OfflineSpecificationRoles();
  const advance = executor => advanceSpecificationMeeting(run, { revision, roundId: round.id }, { executor });
  for (let i = 0; i < 4; i++) await advance(roles);
  const passed = structuredClone(round.nodes.slice(0, 4));
  const fields = [['tasks', 'condition'], ['integration', 'requiredEvidence'], ['delivery', 'rules'],
    ['delivery', 'requiredEvidence'], ['delivery', 'independentReview']];
  await advance({ async review(request) {
    const review = await roles.review(request);
    if (request.role !== 'tester') return review;
    return { ...review, passed: false, findings: fields.map(([stageId, definitionField]) => ({ stageId, definitionField,
      location: `${stageId}.${definitionField}`, impact: '旧定义缺少适用的取证要求。', condition: '复核本阶段放行条件和可追溯证据。', blocking: true })) };
  } });
  const checklist = round.nodes.find(node => node.id === 'checklist');
  for (const [stageId, field] of fields) {
    const stage = checklist.artifact.checklist.find(item => item.id === stageId);
    if (field === 'rules') stage.rules.forEach(rule => { rule.reviewFocus = '核对启动和网页运行。'; });
    else stage[field] = '旧版阶段门禁和执行证据。';
    checklist.attempts[0].checklistFieldRevisions[stageId][field] = contentRevision(stage[field]);
  }
  round.checklist = structuredClone(checklist.artifact.checklist);
  const formerArtifactRevision = contentRevision(checklist.artifact);
  for (const receipt of [checklist.selfTest, ...checklist.reviews, checklist.attempts[0].selfTest, ...checklist.attempts[0].reviewReceipts]) receipt.artifactRevision = formerArtifactRevision;
  const original = structuredClone(checklist.attempts[0]);
  assert.equal(canRecheckStageChecklist(run), true);
  await advance({ async review(request) {
    const review = await roles.review({ ...request, obligations: [] });
    return { ...review, resolutions: request.obligations.map(({ id }) => ({ id, resolved: true, evidence: '离线夹具核对新版证据条件。' })) };
  } });
  const stages = Object.fromEntries(round.checklist.map(stage => [stage.id, stage]));
  const scope = new Map(stages.delivery.rules.map(rule => [rule.requirementId, rule.reviewFocus]));
  assert.deepEqual(checklist.attempts[0], original);
  assert.deepEqual(checklist.attempts[1].definitionChanges.map(({ stageId, definitionField }) => [stageId, definitionField]), fields);
  assert.equal(checklist.status, 'passed');
  assert.deepEqual(round.nodes.slice(0, 4), passed);
  assert.match(stages.tasks.condition, /直接依赖.*同版计划中已存在.*无环.*拓扑排序.*写入重叠.*重新核对/u);
  assert.match(stages.integration.requiredEvidence, /同一集成提交.*启动命令及启动结果.*退出码或等效运行状态.*网页.*逐项检查结果.*检查编号.*集成提交/u);
  assert.match(stages.integration.rules.find(rule => rule.requirementId === 'R-RUN').reviewFocus, /本条实际测试和网页功能检查.*检查编号.*命令、退出码.*同一集成提交/u);
  for (const field of ['requiredEvidence', 'independentReview']) assert.match(stages.delivery[field], /目录和文件路径.*调用关系的源码位置.*测试入口及关键断言.*README.*依赖配置.*检查编号.*已验收集成提交/u);
  assert.match(scope.get('R-FILES'), /R-FILES-B1.*实际 ZIP 的目录和文件路径/u);
  assert.doesNotMatch(scope.get('R-FILES'), /关键断言/u);
  assert.match(scope.get('R-MODULE'), /R-MODULE-B1.*源码路径及行号.*职责和调用关系/u);
  assert.match(scope.get('R-TEST'), /R-TEST-B1.*测试入口、源码路径及关键断言/u);
  assert.match(scope.get('R-RUN'), /启动实际 ZIP.*运行中网页.*已验收集成提交/u);
  assert.match(scope.get('R-DOC'), /R-DOC-B1.*README 路径与内容.*与交付工程相符/u);
  assert.match(scope.get('R-PACK'), /R-PACK-B1.*必要依赖配置.*需求追溯到架构、实现和验收/u);
});

test('清单返工只能逐项补充有原文依据的字段，旧证据保留至独立复核', async t => {
  const f = await meetingFixture(t, { agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
    async specificationMeetingModelFetch(_url, { body }) {
      const request = JSON.parse(JSON.parse(body).messages[1].content);
      const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
        rule: item.description, exception: '记录失败结果。', observable: item.acceptance })) }
        : { evidence: '同版资料已核对。', findings: [], resolutions: request.requiredResolutionIds.map(id => ({ id, resolved: true,
          evidence: '夹具已核对补充要求和对应版本。' })) };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    } });
  await f.start('model_review');
  for (let i = 0; i < 4; i++) await f.advance();
  const { run } = f, round = currentMeeting(run), { specRevision } = run;
  const roles = new OfflineSpecificationRoles();
  const stages = [['integration', 'requiredEvidence'], ['development', 'rules']];
  const findings = stages.map(([stageId, definitionField]) => ({ stageId, definitionField, location: `${stageId}.${definitionField}`,
    impact: '缺少同版本取消行为及并发验证证据。', condition: `记录 ${stageId} 的可观察断言和已见行为。`, blocking: true }));
  await advanceSpecificationMeeting(run, { revision: specRevision, roundId: round.id }, { executor: { async review(request) {
    const result = await roles.review(request);
    return request.role === 'integrator' ? { ...result, passed: false, findings } : result;
  } } });
  const node = round.nodes.find(item => item.id === 'checklist');
  const original = structuredClone(node.artifact), retained = structuredClone(round.nodes.slice(0, 4));
  const archivedAttempt = structuredClone(node.attempts[0]);
  const repair = getStageChecklistRepair(run);
  assert.ok(repair);
  assert.equal(repair.minimumCalls, 11);
  const findingIds = repair.findings.map(item => item.id);
  const reservation = { artifactRevision: repair.artifactRevision, findingIds, roundId: round.id, revision: specRevision };
  round.checklistRepairAttempts = [{ ...reservation, status: 'failed', retryable: true, feedback: '逐字引用本版需求。' }];
  assert.equal(getStageChecklistRepair(run).retryFeedback, '逐字引用本版需求。');
  round.checklistRepairAttempts.push({ ...reservation, status: 'running' });
  assert.equal(getStageChecklistRepair(run), null);
  const cancellation = run.spec.requirements.find(item => item.id === 'R-CANCEL');
  const additions = ['记录同一集成提交对预约和取消操作的输入、预期状态、实际状态和结论。', '单任务固定候选记录取消操作后的可见状态和独立核对结果。'];
  const valid = { amendments: findingIds.map((findingId, index) => ({ findingId, requirementIds: [cancellation.id],
    sourceQuote: cancellation.sourceQuote, addition: additions[index] })) };
  const unacceptable = [
    { ...valid, ...{ approved: true } },
    { amendments: valid.amendments.slice(0, 1) },
    { amendments: [{ ...valid.amendments[0], findingId: 'other' }, valid.amendments[1]] },
    { amendments: [{ ...valid.amendments[0], requirementIds: ['R-UNIQUE'] }, valid.amendments[1]] },
    { amendments: [{ ...valid.amendments[0], sourceQuote: '这是不存在的已批准原文' }, valid.amendments[1]] },
    { amendments: [{ ...valid.amendments[0], addition: '跳过现有验收检查。' }, valid.amendments[1]] },
    { amendments: [{ ...valid.amendments[0], addition: '按已审阅架构核对适用的接口和存储层' }, valid.amendments[1]] },
  ];
  for (const result of unacceptable) assert.equal(applyStageChecklistAmendments(run, result), false);
  assert.equal(round.checklistAmendments, undefined);
  assert.equal(applyStageChecklistAmendments(run, valid), true);
  round.checklistRepairAttempts.at(-1).status = 'revised';
  assert.deepEqual(node.artifact, original);
  assert.deepEqual(node.attempts[0], archivedAttempt);
  assert.equal(canRecheckStageChecklist(run), true);
  assert.equal(getStageChecklistRepair(run), null);
  assert.equal(applyStageChecklistAmendments(run, valid), false);

  await f.advance();
  assert.equal(node.status, 'passed');
  assert.deepEqual(node.attempts[0], archivedAttempt);
  assert.deepEqual(node.attempts[1].definitionChanges.map(({ stageId, definitionField }) => [stageId, definitionField]), stages);
  assert.deepEqual(round.nodes.slice(0, 4), retained);
  const integration = round.checklist.find(stage => stage.id === 'integration');
  assert.equal(integration.requiredEvidence, integration.evidence);
  assert.ok(integration.rules.every(rule => rule.evidence === integration.evidence && !rule.executed));
  assert.ok(integration.evidence.endsWith(additions[0]));
  const development = round.checklist.find(stage => stage.id === 'development');
  assert.ok(development.rules.find(rule => rule.requirementId === cancellation.id).reviewFocus.endsWith(additions[1]));
  assert.ok(!development.rules.find(rule => rule.requirementId === 'R-UNIQUE').reviewFocus.includes(additions[1]));
  await f.advance();
  assertSpecificationMeeting(run);
});

test('清单旧意见中的范围和简称仅绑定当前阶段中已定义的检查', () => {
  const checklist = [{ id: 'delivery', rules: [{ requirementId: 'R-015', checkDefinitionIds: ['R-015-B1', 'R-015-B2', 'R-015-B3'] },
    { requirementId: 'R-016', checkDefinitionIds: ['R-016-B1', 'R-016-B2'] }] }];
  const target = input => checklistFindingTargets({ stageId: 'delivery', definitionField: 'rules', ...input }, checklist).map(item => item.checkDefinitionId).sort();
  assert.deepEqual(target({ location: 'R-015-B1 至 R-015-B3' }), ['R-015-B1', 'R-015-B2', 'R-015-B3']);
  assert.deepEqual(target({ location: 'R-015-B1、B2、B3' }), ['R-015-B1', 'R-015-B2', 'R-015-B3']);
  assert.deepEqual(target({ location: 'R-015-B1 冲突', condition: '只修订 B1，仍按 R-016-B1 的原要求核对。' }), ['R-015-B1']);
  assert.deepEqual(target({ location: 'B2' }), []);
  assert.deepEqual(target({ checkDefinitionIds: ['R-015-B9'] }), []);
});

test('同版旧清单的空返工可升级定点替换，保留历史及未解决的审查意见', async t => {
  const original = reservationMeetingPlanner.analyzeRequirements();
  const requirements = original.requirements.map(item => item.id === 'R-CANCEL'
    ? { ...item, acceptance: [...item.acceptance, '取消成功后本人列表显示预约已取消。'] } : item);
  const planner = { ...reservationMeetingPlanner, analyzeRequirements: () => ({ ...original, requirements }) };
  const f = await meetingFixture(t, { planner, agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
    async specificationMeetingModelFetch(_url, { body }) {
      const request = JSON.parse(JSON.parse(body).messages[1].content);
      const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
        rule: item.description, exception: '拒绝违规操作。', observable: item.acceptance })) }
        : { evidence: '同版资料已核对。', findings: [], resolutions: request.requiredResolutionIds.map(id => ({ id, resolved: true, evidence: '逐项核对。' })) };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    } });
  await f.start('model_review');
  for (let i = 0; i < 4; i++) await f.advance();
  const { run } = f, round = currentMeeting(run), originalSpec = run.specRevision;
  const roles = new OfflineSpecificationRoles(), bound = { revision: originalSpec, roundId: round.id };
  let checkId;
  await advanceSpecificationMeeting(run, bound, { executor: { async review(request) {
    const result = await roles.review(request);
    checkId = request.artifact.checklist.find(stage => stage.id === 'integration').rules
      .find(rule => rule.requirementId === 'R-CANCEL').checkDefinitionIds[0];
    const finding = request.role === 'delivery' ? { stageId: 'delivery', definitionField: 'requiredEvidence', location: '交付冷启动结果',
      condition: '核对停止与再次启动的结果。' } : ['integrator', 'tester'].includes(request.role) ? { stageId: 'integration', definitionField: 'rules',
      location: `集成规则 ${checkId}`, condition: '将当前判据统一为同一集成提交的取消状态验证。' } : null;
    return finding ? { ...result, passed: false, findings: [{ ...finding, impact: '当前版本证据无法逐项判定。', blocking: true }] } : result;
  } } });
  const node = round.nodes.find(item => item.id === 'checklist'), before = structuredClone(node.artifact), attempt = structuredClone(node.attempts[0]);
  const initial = getStageChecklistRepair(run), findingIds = initial.findings.map(item => item.id);
  const reservation = { artifactRevision: initial.artifactRevision, findingIds, roundId: round.id, revision: originalSpec };
  round.checklistRepairAttempts = [{ ...reservation, status: 'no_change' }];
  assert.equal(getStageChecklistRepair(run).protocolUpgrade, true);
  round.checklistRepairAttempts[0].repairProtocol = CHECKLIST_REPAIR_PROTOCOL;
  assert.equal(getStageChecklistRepair(run), null);
  delete round.checklistRepairAttempts[0].repairProtocol;
  round.checklistRepairAttempts.push({ ...reservation, status: 'running', repairProtocol: CHECKLIST_REPAIR_PROTOCOL });
  const cancellation = run.spec.requirements.find(item => item.id === 'R-CANCEL');
  const open = initial.findings.find(item => item.stageId === 'delivery');
  const replacement = '核对同一集成提交的取消操作可见状态和最终实际结果。';
  const amendment = { findingIds: initial.findings.filter(item => item.stageId === 'integration').map(item => item.id), requirementId: cancellation.id,
    checkDefinitionId: checkId, sourceQuote: cancellation.sourceQuote, replacement };
  const unresolvedFindings = [{ findingId: open.id, reason: '不能跳过测试，需独立核对停止证据的承接字段。' }];
  assert.equal(applyStageChecklistAmendments(run, { amendments: [amendment], unresolvedFindings: [] }), false);
  assert.equal(applyStageChecklistAmendments(run, { amendments: [{ ...amendment, checkDefinitionId: 'R-OUTSIDE-B1' }], unresolvedFindings }), false);
  assert.equal(applyStageChecklistAmendments(run, { amendments: [amendment, amendment], unresolvedFindings }), false);
  assert.equal(applyStageChecklistAmendments(run, { amendments: [amendment], unresolvedFindings }), true);
  const prior = before.checklist.find(stage => stage.id === 'integration').rules.find(rule => rule.requirementId === cancellation.id);
  assert.equal(round.checklistAmendments[0].previousReviewFocus, prior.reviewFocus);
  assert.deepEqual(node.artifact, before);
  round.checklistRepairAttempts.at(-1).status = 'revised';
  assert.equal(canRecheckStageChecklist(run), true);
  await advanceSpecificationMeeting(run, bound, { executor: { async review(request) {
    const result = await roles.review(request);
    return { ...result, findings: [], passed: !request.obligations.some(item => item.id === open.id),
      resolutions: request.obligations.map(item => ({ id: item.id, resolved: item.id !== open.id,
      evidence: item.id === open.id ? '停止证据仍待核对。' : '已核对修订后的定点判据。' })) };
  } } });
  const revised = round.checklist.find(stage => stage.id === 'integration');
  const revisedChecks = revised.rules.find(rule => rule.requirementId === cancellation.id).checkCriteria;
  assert.equal(revisedChecks.find(check => check.checkDefinitionId === checkId).criterion, replacement);
  const siblings = revisedChecks.filter(check => check.checkDefinitionId !== checkId);
  assert.ok(siblings.length > 0, 'the same legacy rule has other approved checks');
  assert.ok(siblings.every(check => check.criterion === prior.reviewFocus), 'untouched checks keep their frozen integration criteria');
  assert.deepEqual(revised.rules.filter(rule => rule.requirementId !== cancellation.id),
    before.checklist.find(stage => stage.id === 'integration').rules.filter(rule => rule.requirementId !== cancellation.id));
  assert.deepEqual(round.checklist.find(stage => stage.id === 'delivery'), before.checklist.find(stage => stage.id === 'delivery'));
  assert.deepEqual(node.attempts[0], attempt);
  assert.equal(run.specRevision, originalSpec);
  assert.equal(round.status, 'blocked');
  assert.deepEqual(node.blocking.map(item => item.id), [open.id]);
});

test('六个阶段的旧清单缺口只在同一规格轮次重新审阅，规则绑定未来同版证据', async t => {
  const locationFields = [
    ['architecture', 'deliverables'],
    ['tasks', 'inputs'],
    ['acceptance', 'condition'],
    ['development', 'rules'],
    ['integration', 'condition'],
    ['delivery', 'deliverables'],
  ];
  let reviewedCorrections;
  const f = await meetingFixture(t, {
    agentEnvironment: { LLM_BASE_URL: 'http://127.0.0.1:4321', LLM_MODEL: 'fixture' },
    async specificationMeetingModelFetch(_url, { body }) {
      const request = JSON.parse(JSON.parse(body).messages[1].content);
      if (request.stage === 'checklist' && request.requiredResolutionIds.length) reviewedCorrections = request;
      const output = request.requirements ? { issues: [], rules: request.requirements.map(item => ({ requirementId: item.id,
        rule: item.description, exception: '记录失败结果。', observable: item.acceptance })) }
        : { evidence: '逐项核对当前版本。', findings: [], resolutions: request.requiredResolutionIds.map(id => ({ id,
          resolved: true, evidence: '已核对当前字段中的定义及其同版证据约定。' })) };
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    },
  });
  await f.start('model_review');
  for (let step = 0; step < 4; step++) await f.advance();
  const { run } = f, round = currentMeeting(run), revision = run.specRevision;
  const passed = structuredClone(round.nodes.slice(0, 4)), roles = new OfflineSpecificationRoles();
  const findings = locationFields.map(([stageId, definitionField]) => ({ stageId, definitionField, location: `${stageId}.${definitionField}`,
    impact: '旧定义未完整列出本阶段的同版证据约定。', condition: `具体核对当前 ${stageId} 的 ${definitionField}。`, blocking: true }));
  await advanceSpecificationMeeting(run, { revision, roundId: round.id }, { executor: {
    async review(request) {
      const receipt = await roles.review(request);
      return request.role === 'pm' ? { ...receipt, passed: false, findings } : receipt;
    },
  } });
  run.automaticDelivery = { status: 'failed', stage: 'spec' };
  const node = round.nodes.find(item => item.id === 'checklist');
  const before = structuredClone(round.featureReviews);
  assert.equal(canRecheckStageChecklist(run), false);

  const oldDefinitions = new Map([
    ['architecture.deliverables', ['架构及规格条款到承载模块的映射']],
    ['tasks.inputs', ['当前设计规格', '已审阅的架构及模块映射']],
    ['acceptance.condition', '关键规则有可执行断言，覆盖适用的正常、异常、权限及边界'],
    ['integration.condition', '同一集成提交通过跨模块端到端、数据一致性及关键回归'],
    ['delivery.deliverables', ['可运行交付包和版本证据索引']],
  ]);
  for (const stage of node.artifact.checklist) {
    stage.rules = stage.rules.map(({ evidenceBinding, checkDefinitionIds, ...rule }) => rule);
    for (const field of ['deliverables', 'inputs', 'condition']) {
      const value = oldDefinitions.get(`${stage.id}.${field}`);
      if (value) stage[field] = value;
    }
    stage.selfTest = stage.condition;
  }
  round.checklist = structuredClone(node.artifact.checklist);
  const formerRevision = contentRevision(node.artifact), old = node.attempts[0];
  for (const receipt of [node.selfTest, ...node.reviews, old.selfTest, ...old.reviewReceipts]) receipt.artifactRevision = formerRevision;
  for (const [stageId, field] of locationFields) {
    const stage = round.checklist.find(item => item.id === stageId);
    old.checklistFieldRevisions[stageId][field] = contentRevision(stage[field]);
  }
  const preserved = structuredClone(old);
  assert.equal(canRecheckStageChecklist(run), true);
  await f.advance();
  assert.equal(node.status, 'passed');
  assert.deepEqual(node.attempts[0], preserved);
  assert.deepEqual(round.nodes.slice(0, 4), passed);
  assert.deepEqual(round.featureReviews, before);
  assert.equal(run.specRevision, revision);
  assert.equal(currentMeeting(run).id, round.id);
  assert.equal(reviewedCorrections.role, 'pm');
  assert.equal(reviewedCorrections.requiredResolutionIds.length, 6);
  assert.deepEqual(reviewedCorrections.currentDefinitions.map(({ stageId, definitionField }) => [stageId, definitionField]), locationFields);
  assert.deepEqual(node.attempts[1].definitionChanges.map(({ stageId, definitionField }) => [stageId, definitionField]), locationFields);
  assert.deepEqual(round.checklist.map(stage => stage.rules[0].evidenceBinding),
    ['specification_revision', 'reviewed_architecture_revision', 'approved_plan_revision', 'candidate_commit', 'integration_commit',
      { package: 'archive_sha256', reusedEvidence: 'accepted_integration_commit', index: 'delivery_evidence_index' }]);
  for (const stage of round.checklist) {
    assert.equal(stage.definitionOnly, true);
    assert.deepEqual(stage.inputVersion, round.binding);
    for (const rule of stage.rules) {
      const definition = round.featureReviews.find(item => item.requirementId === rule.requirementId);
      assert.equal(rule.featureReviewId, definition.id);
      assert.deepEqual(rule.checkDefinitionIds, definition.checks.filter(check => check.definitionStatus !== 'pending').map(check => check.id));
      assert.equal(rule.executed, false);
    }
  }
  assert.match(round.checklist[0].deliverables.join(' '), /同版架构文档.*独立 Review.*架构版本/u);
  assert.match(round.checklist[1].inputs.join(' '), /架构.*同版.*review:/u);
  assert.match(round.checklist[2].condition, /批准门禁/u);
  assert.match(round.checklist[4].condition, /可观察断言.*同一集成提交/u);
  const integrationIndex = round.checklist[4].deliverables.find(item => item.includes('集成交接索引'));
  assert.match(integrationIndex, /已审阅架构和模块、接口映射的固定版本/u);
  assert.ok(round.checklist[5].inputs.includes(integrationIndex));
  assert.match(round.checklist[5].requiredEvidence, /实际包内容和运行证据绑定该 ZIP 的 SHA-256.*每个不同 ZIP 分别提供包内证据/u);
  assert.match(round.checklist[5].deliverables.join(' '), /按需求及 Review 定义关联同版验收证据/u);
  await f.advance();
  assertSpecificationMeeting(run);
  assert.equal(run.stages.find(stage => stage.id === 'architecture').status, 'pending');
});

test('同一异议保留各席选项和影响，后出现的阻塞不能被首个非阻塞意见掩盖', async t => {
  const roles = new OfflineSpecificationRoles();
  const f = await meetingFixture(t, { specificationMeetingExecutor: {
    async propose(request) {
      const proposal = await roles.propose(request);
      const requirementIds = request.spec.requirements.map(item => item.id);
      proposal.issues = ['interaction', 'data'].includes(request.seat) ? [{ topic: 'shared-issue',
        question: '失败后的界面反馈方式如何统一？', requirementIds: request.seat === 'data' ? requirementIds.reverse() : requirementIds,
        options: request.seat === 'data' ? ['显示字段反馈', '展示可恢复提示'] : ['显示字段反馈', '跳转详情提示'],
        impact: request.seat === 'data' ? '需要保留原记录' : '需要明确可见结果', blocking: request.seat === 'data' }] : [];
      return proposal;
    },
    review: request => roles.review(request),
  } });
  await f.start('reservation');
  await f.drive();
  const round = currentMeeting(f.run);
  assert.equal(round.status, 'awaiting_decision');
  assert.equal(round.issues.length, 1);
  const [issue] = round.issues;
  assert.equal(issue.blocking, true);
  assert.deepEqual(issue.roles, ['interaction', 'data']);
  assert.deepEqual(issue.options, ['显示字段反馈', '跳转详情提示', '展示可恢复提示']);
  assert.match(issue.impact, /需要明确可见结果\n需要保留原记录/u);
});

test('权限/数据关联异议→查看问题→裁决新版本→全席同版复核→规格和清单联合确认才规划', async t => {
  const f = await meetingFixture(t); await f.start('reservation'); const initial = f.run.specRevision;
  await f.drive(); const old = currentMeeting(f.run);
  assert.equal(old.status, 'awaiting_decision'); assert.equal(old.issues.length, 2);
  assert.deepEqual(new Set(old.issues.flatMap(i => i.roles)), new Set(['data', 'access']));
  assert.equal(new Set(old.issues.map(i => i.topic)).size, 1);
  assert.ok(old.issues.every(i => i.requirementIds.includes('R-CANCEL')));
  await assert.rejects(f.action({ action: 'approve_spec', revision: initial }), /不能绕过/);
  const issue = (await f.app.orchestrator.describeRun(f.project, f.run)).planningIssue;
  assert.equal(issue.kind, 'specification_meeting'); assert.equal(issue.autoExplain, false);
  const legacyQuestions = old.issues.map(item => ({ id: item.id,
    question: `${item.requirementIds.join('、')} / ${item.roles.map(role => old.seats[role] ?? role).join('、')}：${item.question}\n请选择并原样填写一个选项：\n${item.options.join('\n')}\n影响：${item.impact}` }));
  const legacyIssueId = contentRevision([old.id, old.binding, legacyQuestions]);
  assert.equal(issue.id, legacyIssueId);
  assert.deepEqual(issue.questions, legacyQuestions.map(item => item.question));
  assert.deepEqual(issue.qa.map(({ id, question, ...fields }) => fields), old.issues.map(item => ({
    prompt: item.question, options: item.options, impact: item.impact,
    requirementIds: item.requirementIds, roles: item.roles.map(role => old.seats[role] ?? role),
  })));
  await assert.rejects(f.action({ action: 'explain_planning_issue', issueId: issue.id }), /不请求付费/);
  await assert.rejects(f.action({ action: 'answer_planning_issue', issueId: issue.id, continue: false,
    answers: { [issue.qa[0].id]: '当前选项以外的回答' } }), /列出的业务选项/);
  const partial = { [old.issues[0].id]: old.issues[0].options[1] };
  await f.action({ action: 'answer_planning_issue', issueId: legacyIssueId, continue: false, answers: partial });
  const restored = (await f.app.orchestrator.describeRun(f.project, f.run)).planningIssue;
  assert.equal(restored.id, legacyIssueId);
  assert.deepEqual(restored.answers, partial);
  await assert.rejects(f.action({ action: 'answer_planning_issue', issueId: issue.id, continue: true, answers: {} }), /全部阻塞/);
  await f.answer(); assert.notEqual(f.run.specRevision, initial); assert.equal(f.run.specReview.rounds.length, 2);
  assert.equal(currentMeeting(f.run).nodes[0].status, 'pending'); assert.equal(f.run.approvals.spec, null);
  assert.equal(f.run.stages.find(s => s.id === 'architecture').status, 'pending');
  await f.drive(); const round = currentMeeting(f.run);
  assert.equal(round.status, 'awaiting_confirmation'); assert.ok(round.nodes.every(n => n.status === 'passed' && n.selfTest.passed));
  assert.equal(round.checklist.length, 6); assert.ok(round.checklist.every(row => row.rules.length === 2 && row.rules.every(r => r.executed === false)));
  assert.ok(round.proposals.every(proposal => proposal.status === 'passed' && proposal.artifactRevision === proposal.selfTest.artifactRevision
    && proposal.reviews.length === 2 && proposal.reviews.every(review => review.role !== proposal.seat
      && review.proposalSeat === proposal.seat && review.artifactRevision === proposal.artifactRevision)));
  assert.deepEqual(round.featureReviews.map(feature => feature.id), ['review:R-CANCEL', 'review:R-UNIQUE']);
  assert.ok(round.featureReviews.every(feature => feature.definitionOnly && !feature.executed
    && feature.checks.some(check => check.kind === 'behavior') && feature.checks.some(check => check.kind === 'format')));
  assert.equal(round.nodes.find(node => node.id === 'confirmation').artifact.featureReviewRevision, contentRevision(round.featureReviews));
  assert.equal(round.nodes.find(node => node.id === 'specification').artifact.proposalEvidence.length, round.proposals.length);
  assert.ok(round.nodes.find(n => n.id === 'specification').reviews.some(r => r.role === 'data'));
  assert.ok(round.nodes.find(n => n.id === 'specification').reviews.some(r => r.role === 'access'));
  assert.ok(round.coverage.every(row => row.owner !== row.reviewer && row.observable.length && row.specialists.includes('reliability')));
  assertSpecificationMeeting(f.run); assert.throws(() => assertSpecApproval(f.run), /联合确认/);
  await assert.rejects(f.action({ action: 'approve_spec', revision: f.run.specRevision, meetingRevision: old.bundleRevision ?? 'old' }), /确认包版本/);
  const store = await new ProjectStore(f.directory).init(); assert.equal(currentMeeting(store.get(f.project.id).runs[0]).bundleRevision, round.bundleRevision);
  await f.action({ action: 'approve_spec', revision: f.run.specRevision, meetingRevision: round.bundleRevision, feedback: '核对本版规格、会议决议及六阶段清单' });
  await until(() => f.run.status === 'awaiting_review'); assertSpecApproval(f.run);
  assert.equal(currentMeeting(f.run).confirmation.bundleRevision, round.bundleRevision);
  assert.ok(f.run.artifacts.some(a => a.name === 'spec-review-minutes.json' && a.content.includes('human_confirmation_of_offline_review')));
  assert.ok(f.run.artifacts.some(a => a.name === 'stage-review-checklist.json' && a.content.includes('definitionOnly')));
  assert.equal(f.run.revisionHistory.spec[0].revision, initial);
  await new Promise(resolve => f.app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${f.app.server.address().port}/api/projects/${f.project.id}/runs/${f.run.id}`;
  const evidence = await (await fetch(`${base}/artifacts/reviewed-design-specification.json`)).json();
  assert.equal(evidence.bundleRevision, round.bundleRevision);
  assert.equal(evidence.confirmation.specRevision, round.binding.specRevision);
  assert.equal(evidence.artifactRevision, contentRevision(evidence.specification));
  assert.equal(evidence.specification.proposalEvidence.length, round.proposals.length);
  const checklist = await (await fetch(`${base}/artifacts/stage-review-checklist.json`)).json();
  assert.equal(checklist.bundleRevision, evidence.bundleRevision);
  assert.deepEqual(checklist.featureReviews, round.featureReviews);
  await f.action({ action: 'approve_plan', revision: f.run.planRevision, specRevision: f.run.specRevision });
  await until(() => f.run.status === 'succeeded');
  const zip = await fetch(`${base}/download`);
  assert.equal(zip.status, 200);
  const archived = Buffer.from(await zip.arrayBuffer());
  assert.ok(archived.includes(Buffer.from('reviewed-design-specification.json')) && archived.includes(Buffer.from('stage-review-checklist.json')));
});

test('各专业提案锁定各自产物，忽略陈旧回执并续审缺席席位，格式规则只采纳已放行的所属业务提案', async t => {
  const base = new OfflineSpecificationRoles();
  const proposedSeats = [];
  let malformed = true, stale = true;
  const executor = {
    propose: async request => {
      proposedSeats.push(request.seat);
      const proposal = await base.propose(request);
      if (request.seat === 'business:R-UNIQUE') {
        proposal.rules[0].formatAcceptance = malformed ? ['x'.repeat(1201)] : ['拒绝须返回明确错误提示，结果保留最终占用状态。'];
      }
      if (request.seat === 'interaction') proposal.rules[0].formatAcceptance = ['非所属业务提案的格式建议保留在评审证据。'];
      return proposal;
    },
    review: async request => {
      const review = await base.review(request);
      if (stale && request.proposalSeat === 'business:R-CANCEL' && request.role === 'independent') review.artifactRevision = '1'.repeat(64);
      return review;
    },
  };
  const f = await meetingFixture(t, { specificationMeetingExecutor: executor });
  await f.start('reservation'); await f.advance(); await f.advance();
  const stopped = currentMeeting(f.run);
  assert.equal(stopped.status, 'waiting');
  assert.equal(stopped.nodes[2].status, 'pending');
  assert.ok(!stopped.proposals.some(proposal => proposal.seat === 'business:R-UNIQUE'));
  assert.equal(stopped.discussion.phase, 'collecting');
  assert.deepEqual(stopped.discussion.awaitingProposals, ['business:R-UNIQUE']);
  assert.ok(stopped.proposals.every(proposal => !proposal.reviews.length), '首轮独立稿件齐全后才共享议题');
  const afterFirst = proposedSeats.length;
  malformed = false; await f.advance();
  assert.equal(stopped.discussion.phase, 'challenging');
  assert.deepEqual(stopped.discussion.awaitingReviews, [{ seat: 'business:R-CANCEL', role: 'independent' }]);
  assert.ok(stopped.nodes[1].attempts[1].ignored.some(item => item.proposalSeat === 'business:R-CANCEL'));
  stale = false; await f.advance();
  assert.equal(currentMeeting(f.run).nodes[1].status, 'passed');
  assert.deepEqual(proposedSeats.slice(afterFirst), ['business:R-UNIQUE'], '同版本其他已冻结提案不会重新生成');
  await f.drive(); await f.answer(); await f.drive();
  const finished = currentMeeting(f.run);
  const fromProposal = finished.featureReviews.find(feature => feature.requirementId === 'R-UNIQUE').checks.find(check => check.kind === 'format');
  assert.equal(fromProposal.definitionSource, 'reviewed_business_proposal');
  assert.equal(fromProposal.expected, '拒绝须返回明确错误提示，结果保留最终占用状态。');
  assert.equal(fromProposal.proposalRevision, finished.proposals.find(proposal => proposal.seat === 'business:R-UNIQUE').artifactRevision);
  const pending = finished.featureReviews.find(feature => feature.requirementId === 'R-CANCEL').checks.find(check => check.kind === 'format');
  assert.equal(pending.definitionStatus, 'pending');
  assertSpecificationMeeting(f.run);
});

test('同一议题盲提案后交叉质疑，三类问题分流且独立席退回也能提交已收集的人工裁决', async t => {
  const base = new OfflineSpecificationRoles();
  const capturedTopics = new Map(), reviewedTopics = [];
  const question = '取消后是否需要通知值班管理员？';
  const routes = [
    { kind: 'source_rework', requirementIds: ['R-CANCEL'], location: 'R-CANCEL.acceptance', impact: '缺少原文已给出的拒绝结果', condition: '补写可观察拒绝结果' },
    { kind: 'cross_requirement_conflict', requirementIds: ['R-CANCEL', 'R-UNIQUE'], location: 'R-UNIQUE.acceptance', impact: '取消规则与占用规则需统一', condition: '修订相关两条规则并一起复核' },
    { kind: 'human_decision', requirementIds: ['R-CANCEL'], location: 'R-CANCEL.description', impact: '原文没有约定通知', condition: '用户选择通知策略', question, options: ['通知管理员', '不通知管理员'] },
  ];
  const f = await meetingFixture(t, { specificationMeetingExecutor: {
    async propose(request) {
      capturedTopics.set(request.seat, request.topics);
      assert.ok(request.topics.every(topic => !Object.hasOwn(topic, 'positions')));
      return { ...await base.propose(request), sourceResolutions: [], issues: request.seat === 'access' ? [{
        topic: 'access-notification', requirementIds: ['R-CANCEL'], question, options: ['通知管理员', '不通知管理员'],
        impact: '涉及项目通知权限', blocking: true,
      }] : [] };
    },
    async review(request) {
      const result = await base.review(request);
      if (request.proposalSeat) reviewedTopics.push(...request.artifact.discussion.topics);
      if (request.proposalSeat === 'business:R-UNIQUE' && request.role === 'independent') {
        return { ...result, artifactRevision: 'f'.repeat(64) };
      }
      if (request.proposalSeat !== 'business:R-CANCEL' || request.role !== 'independent') return result;
      const { id, sourceQuote } = request.artifact.discussion.topics[0];
      return { ...result, passed: false, findings: routes.map(finding => ({ ...finding, topicId: id, blocking: true,
        ...(finding.kind === 'source_rework' ? { sourceQuote } : {}) })) };
    },
  } });
  const specRev = f.run.specRevision;
  await f.start('reservation'); await f.drive();
  const round = currentMeeting(f.run);
  assert.equal(round.reviewProtocol, 3);
  assert.equal(round.status, 'awaiting_decision');
  assert.equal(round.nodes[1].status, 'rejected');
  assert.equal(round.nodes[3].status, 'pending');
  const clause = round.discussion.topics.find(topic => topic.requirementId === 'R-CANCEL');
  assert.equal(capturedTopics.get('business:R-CANCEL')[0].id, clause.id);
  assert.ok(capturedTopics.get('data').some(topic => topic.id === clause.id));
  assert.ok(reviewedTopics.some(topic => topic.id === clause.id
    && topic.positions.some(position => position.seat === 'business:R-CANCEL')
    && topic.positions.some(position => position.seat === 'data')));
  assert.deepEqual(round.discussion.routes.map(item => item.kind).sort(),
    ['cross_requirement_conflict', 'human_decision', 'source_rework']);
  assert.deepEqual(round.issues[0].roles, ['access', 'independent']);
  assert.deepEqual(round.discussion.awaitingReviews, [{ seat: 'business:R-UNIQUE', role: 'independent' }]);
  assert.ok(round.discussion.routes.find(item => item.kind === 'source_rework').sourceQuote);
  await assert.rejects(f.action({ action: 'approve_spec', revision: specRev, meetingRevision: round.bundleRevision }), /尚未通过|不能绕过/);
  await f.answer();
  const next = currentMeeting(f.run);
  assert.notEqual(f.run.specRevision, specRev);
  assert.ok(next.decisions.some(item => item.question === question && item.answer === '通知管理员'));
  assert.ok(next.obligations.some(item => item.kind === 'cross_requirement_conflict'));
  assert.equal(next.discussion.topics.find(topic => topic.requirementId === 'R-CANCEL').id, clause.id);
  assert.equal(next.nodes[3].status, 'pending');
});

test('协议 v2 的已冻结提案和联合包沿用原哈希，不强制补造历史讨论', async t => {
  const base = new OfflineSpecificationRoles();
  const f = await meetingFixture(t, { specificationMeetingExecutor: {
    async propose(request) { return { ...await base.propose(request), issues: [], sourceResolutions: [] }; },
    review: request => base.review(request),
  } });
  await f.start('reservation');
  const round = currentMeeting(f.run);
  round.reviewProtocol = 2;
  delete round.discussion;
  await f.drive();
  assert.equal(round.status, 'awaiting_confirmation');
  assert.ok(round.proposals.every(proposal => proposal.authorRevision === undefined));
  assertSpecificationMeeting(f.run, round.bundleRevision);
});

test('提案中的阻塞问题跨无关修订保留，遗漏和移除条款不能替代裁决', async t => {
  const base = new OfflineSpecificationRoles();
  const question = '取消是否通知值班管理员？';
  let raiseQuestion = true, stale = false;
  const f = await meetingFixture(t, { specificationMeetingExecutor: {
    async propose(request) {
      return { ...await base.propose(request), sourceResolutions: [], issues: raiseQuestion && request.seat === 'data' ? [{
        topic: 'notification', requirementIds: ['R-CANCEL'], question, options: ['通知管理员', '不通知管理员'],
        impact: '影响值班处理', blocking: true,
      }] : [] };
    },
    async review(request) {
      const result = await base.review(request);
      return stale && request.proposalSeat === 'business:R-UNIQUE' && request.role === 'independent'
        ? { ...result, artifactRevision: '0'.repeat(64) } : result;
    },
  } });
  await f.start('reservation'); await f.drive();
  const first = currentMeeting(f.run);
  assert.equal(first.status, 'awaiting_decision');
  const [issue] = first.issues;
  const updated = structuredClone(f.run.spec); updated.title += ' 说明更新';
  raiseQuestion = false; stale = true;
  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec: updated });
  await f.start('reservation'); await f.drive();
  const carried = currentMeeting(f.run);
  assert.equal(carried.status, 'awaiting_decision');
  assert.ok(carried.proposals.every(proposal => proposal.issues.length === 0));
  assert.deepEqual(carried.discussion.awaitingReviews, [{ seat: 'business:R-UNIQUE', role: 'independent' }]);
  assert.deepEqual(carried.issues[0].carriedFrom, { roundId: first.id, specRevision: first.binding.specRevision });
  assert.equal(carried.issues[0].id, issue.id);
  const visible = (await f.app.orchestrator.describeRun(f.project, f.run)).planningIssue;
  assert.equal(visible.qa[0].id, issue.id);
  await assert.rejects(f.action({ action: 'approve_spec', revision: f.run.specRevision }), /不能绕过/);

  const removed = { ...updated, title: updated.title + ' 移除条款', requirements: updated.requirements.filter(item => item.id !== 'R-CANCEL') };
  stale = false;
  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec: removed });
  await f.start('reservation'); await f.drive();
  const scopeMissing = currentMeeting(f.run);
  assert.equal(scopeMissing.status, 'blocked');
  assert.equal(scopeMissing.discussion.routes[0].kind, 'review_required');
  assert.deepEqual(scopeMissing.discussion.routes[0].requirementIds, ['R-CANCEL']);
  assert.equal((await f.app.orchestrator.describeRun(f.project, f.run)).planningIssue, undefined);

  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec: { ...updated, title: updated.title + ' 恢复条款' } });
  await f.start('reservation'); await f.drive();
  await f.answer(); await f.drive();
  const clean = currentMeeting(f.run);
  assert.ok(clean.decisions.some(item => item.issueId === issue.id && item.answer === '通知管理员'));
  assert.deepEqual(clean.carriedIssues, []);
  assert.deepEqual(clean.issues, []);
  assertSpecificationMeeting(f.run);
});

test('提案被独立 Review 退回时保持下游等待，修订后由同席位逐条关闭，模型轮不能降级为离线', async t => {
  const base = new OfflineSpecificationRoles();
  const condition = '失败时保持原记录';
  const executor = {
    propose: request => base.propose(request),
    review: async request => {
      const result = await base.review(request);
      if (request.proposalSeat !== 'business:R-UNIQUE' || request.role !== 'independent') return result;
      const satisfied = request.artifact.proposal.rules[0].observable.some(text => text.includes(condition));
      return { ...result, passed: satisfied, findings: satisfied ? [] : [{
        location: 'R-UNIQUE.acceptance', impact: '失败后未明确原记录状态', condition, blocking: true,
      }], resolutions: request.obligations.map(item => ({ id: item.id, resolved: satisfied, evidence: '已核对此席当前版本可观察结果与原条件。' })) };
    },
  };
  const f = await meetingFixture(t, { specificationMeetingExecutor: executor });
  await f.start('reservation'); await f.drive();
  const previous = currentMeeting(f.run), proposal = previous.proposals.find(item => item.seat === 'business:R-UNIQUE');
  assert.equal(proposal.selfTest.passed, true);
  assert.equal(proposal.status, 'rejected');
  assert.equal(previous.nodes[1].blocking[0].proposalSeat, proposal.seat);
  assert.equal(previous.nodes[2].status, 'pending');
  await assert.rejects(f.advance(), /实际修订/);
  const spec = structuredClone(f.run.spec); spec.requirements.find(r => r.id === 'R-UNIQUE').acceptance.push(condition);
  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec });
  await f.start('reservation'); await f.drive(); await f.answer(); await f.drive();
  const reviewed = currentMeeting(f.run);
  assertSpecificationMeeting(f.run);
  const resolved = reviewed.proposals.find(item => item.seat === proposal.seat).reviews.find(item => item.role === 'independent');
  assert.ok(reviewed.obligations.length && reviewed.obligations.every(item => resolved.resolutions.some(result => result.id === item.id && result.resolved)));

  const model = await meetingFixture(t);
  startSpecificationMeeting(model.run, { revision: model.run.specRevision, scenario: 'model_review' });
  const edited = structuredClone(model.run.spec); edited.title += ' 修订';
  await model.action({ action: 'revise_spec', revision: model.run.specRevision, spec: edited });
  await assert.rejects(model.start('reservation'), /须继续模型评审/);
});

test('自测通过但Review退回，下游保持等待；实际修订后新版本重审', async t => {
  const f = await meetingFixture(t); await f.start('reject_review'); await f.drive(); await f.answer(); await f.drive();
  const rejected = currentMeeting(f.run), node = rejected.nodes.find(n => n.id === 'specification');
  assert.equal(node.selfTest.passed, true); assert.equal(node.status, 'rejected'); assert.equal(rejected.status, 'blocked');
  assert.match(node.blocking[0].condition, /失败时保持原记录/);
  await assert.rejects(f.advance(), /实际修订/);
  await assert.rejects(f.start('reservation'), /不能原样重开/);
  await assert.rejects(f.action({ action: 'approve_spec', revision: f.run.specRevision, meetingRevision: 'fake' }), /尚未通过/);
  const spec = structuredClone(f.run.spec); spec.requirements[0].acceptance.push('失败时保持原记录，并给出反馈。');
  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec });
  assert.throws(() => assertSpecificationMeeting(f.run), /版本已变化/);
  await f.start('reject_review'); await f.drive();
  assert.equal(currentMeeting(f.run).status, 'awaiting_confirmation'); assert.equal(rejected.nodes[3].status, 'rejected');
  assert.equal(f.run.stages.find(s => s.id === 'architecture').attempt, 0);
});

test('旧版本Review迟到被保留但不计入放行，重试只接受当前版本', async t => {
  const f = await meetingFixture(t); await f.start('late_review'); await f.drive(); await f.answer(); await f.drive();
  const round = currentMeeting(f.run), node = round.nodes[3];
  assert.equal(round.status, 'waiting'); assert.equal(node.status, 'awaiting_review'); assert.equal(round.nodes[4].status, 'pending');
  assert.ok(node.attempts[0].ignored.length); assert.equal(node.attempts[0].reviewReceipts.at(-1).binding.specRevision, '0'.repeat(64));
  await assert.rejects(f.action({ action: 'approve_spec', revision: f.run.specRevision, meetingRevision: 'fake' }), /尚未通过/);
  await f.advance(); await f.drive(); assert.equal(currentMeeting(f.run).status, 'awaiting_confirmation');
  assert.equal(currentMeeting(f.run).nodes[3].attempts.length, 2); assert.ok(currentMeeting(f.run).nodes[3].reviews.every(review => review.binding.specRevision === f.run.specRevision));
});

test('缺席和超时保持等待，不能伪造Review完成；覆盖和联合清单篡改撤销放行', async t => {
  const base = new OfflineSpecificationRoles(); let missing = true;
  const executor = { propose: request => request.seat === 'data' && missing ? null : base.propose(request), review: request => base.review(request) };
  const f = await meetingFixture(t, { specificationMeetingExecutor: executor, specificationMeetingTimeoutMs: 20 });
  await f.start('reservation'); await f.advance(); await f.advance();
  assert.equal(currentMeeting(f.run).status, 'waiting'); assert.equal(currentMeeting(f.run).nodes[2].status, 'pending');
  missing = false; await f.advance(); await f.drive(); await f.answer(); await f.drive();
  const round = currentMeeting(f.run); assertSpecificationMeeting(f.run);
  const featureReviews = structuredClone(round.featureReviews);
  round.featureReviews[0].checks[0].expected = '擅改验收定义';
  assert.throws(() => assertSpecificationMeeting(f.run), /产物已变化/);
  round.featureReviews = featureReviews;
  round.checklist[0].rules = []; assert.throws(() => assertSpecificationMeeting(f.run), /产物已变化/);
  const timeout = await meetingFixture(t, { specificationMeetingExecutor: { ...executor, review: () => new Promise(() => {}) }, specificationMeetingTimeoutMs: 10 });
  await timeout.start('reservation'); await timeout.advance(); assert.equal(currentMeeting(timeout.run).status, 'waiting');
  assert.match(currentMeeting(timeout.run).nodes[0].attempts[0].reason, /超时/);
  await assert.rejects(timeout.action({ action: 'advance_spec_meeting', revision: timeout.run.specRevision, roundId: currentMeeting(timeout.run).id, passed: true }), /客户端/);
});

test('不含提案分席 Review 字段的历史轮次仍可核对原联合包并读回', async t => {
  const base = new OfflineSpecificationRoles();
  const f = await meetingFixture(t, { specificationMeetingExecutor: {
    propose: async request => ({ ...await base.propose(request), issues: [], sourceResolutions: [] }),
    review: request => base.review(request),
  } });
  await f.start('reservation');
  delete currentMeeting(f.run).reviewProtocol;
  await f.drive();
  const round = currentMeeting(f.run);
  assert.equal(round.status, 'awaiting_confirmation');
  assert.ok(round.proposals.every(proposal => !Object.hasOwn(proposal, 'reviews')));
  assert.equal(round.featureReviews, undefined);
  const bundle = round.bundleRevision;
  await f.action({ action: 'approve_spec', revision: f.run.specRevision, meetingRevision: bundle });
  await until(() => f.run.status === 'awaiting_review');
  const stored = await new ProjectStore(f.directory).init();
  const saved = stored.get(f.project.id).runs[0];
  assert.equal(currentMeeting(saved).bundleRevision, bundle);
  assertSpecApproval(saved);
});

test('保存失败不放行；服务重开保留会议与人工问题', async t => {
  const f = await meetingFixture(t); const save = f.app.store.save.bind(f.app.store);
  f.app.store.save = async () => { throw new Error('模拟磁盘失败'); };
  await assert.rejects(f.start('reservation'), /保存失败/); assert.equal(f.run.specReview, undefined);
  f.app.store.save = save; await f.start('reservation'); await f.drive();
  await f.app.close();
  const reopened = await createApp({ dataDir: f.directory, planner: reservationMeetingPlanner, stepDelayMs: 0 });
  try {
    const run = reopened.store.getRun(f.project.id, f.run.id).run;
    assert.equal(currentMeeting(run).status, 'awaiting_decision');
    assert.equal((await reopened.orchestrator.describeRun(reopened.store.get(f.project.id), run)).planningIssue.qa.length, 2);
  } finally { await reopened.close(); }
});

test('原文明确规则可裁决，但必须生成新规格并重新经过全席Review', async t => {
  const f = await meetingFixture(t, { sourceContent: `${reservationMeetingSource}\n取消后原时段立即重新可预约。仅预约本人及管理员可取消。` });
  const initial = f.run.specRevision; await f.start('reservation'); await f.drive();
  assert.equal(currentMeeting(f.run).status, 'awaiting_confirmation');
  assert.notEqual(f.run.specRevision, initial); assert.equal(f.run.specReview.rounds.length, 2);
  assert.equal(f.run.clarificationHistory?.length ?? 0, 0);
  assert.equal(f.run.spec.meetingDecisions.length, 2);
  assert.ok(f.run.spec.meetingDecisions.every(d => d.basis === '原文或已确认答复'));
  assert.ok(currentMeeting(f.run).nodes.every(n => n.reviews.every(r => r.binding.specRevision === f.run.specRevision)));
  assertSpecificationMeeting(f.run);
});

test('切换场景和无关修订不能遗忘旧阻塞，原复核条件满足后才关闭', async t => {
  const f = await meetingFixture(t); await f.start('reject_review'); await f.drive(); await f.answer(); await f.drive();
  let spec = structuredClone(f.run.spec); spec.title += ' 修订标题';
  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec });
  await f.start('reservation'); await f.drive();
  assert.equal(currentMeeting(f.run).status, 'blocked');
  assert.ok(currentMeeting(f.run).obligations.length > 0);
  assert.match(currentMeeting(f.run).nodes[3].blocking[0].condition, /失败时保持原记录/);
  spec = structuredClone(f.run.spec); spec.requirements[0].acceptance.push('失败时保持原记录');
  await f.action({ action: 'revise_spec', revision: f.run.specRevision, spec });
  await f.start('reservation'); await f.drive();
  assertSpecificationMeeting(f.run);
  const round = currentMeeting(f.run), review = round.nodes[3].reviews.find(r => r.role === 'independent');
  assert.ok(round.obligations.every(o => review.resolutions.some(r => r.id === o.id && r.resolved)));
});

test('在途Review锁拒绝并发操作；答复版本变化使已有Review作废', async t => {
  const base = new OfflineSpecificationRoles(); let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await meetingFixture(t, { specificationMeetingExecutor: {
    propose: request => base.propose(request), review: async request => { entered(); await gate; return base.review(request); },
  } });
  await f.start('reservation'); const advancing = f.advance(); await started;
  await assert.rejects(f.start('reservation'), /正在|处理中|忙/);
  release(); await advancing; assert.equal(currentMeeting(f.run).nodes[0].status, 'passed');
  f.run.clarificationHistory = [{ answers: [{ answer: '新的已确认答复' }] }];
  await assert.rejects(f.advance(), /版本已变化/);
});

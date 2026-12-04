import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { currentMeeting, OfflineSpecificationRoles } from '../lib/specification-meeting.mjs';
import { createSpecificationMeetingModels, SPECIFICATION_MEETING_MAX_CALLS } from '../lib/specification-meeting-model.mjs';
import { CODEX_MODEL_DEFAULT, CODEX_MODEL_ENDPOINT } from '../lib/codex-provider.mjs';
import { reservationMeetingPlanner, reservationMeetingSource } from '../examples/specification-meeting.mjs';

const stop = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
const start = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const upstreamEnvelope = (content, usage) => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage });

test('configured roles use independent requests and persist admission and exact-version conclusions before joint approval', { timeout: 60000 }, async t => {
  const calls = [];
  let persisted;
  let leaveUsageUnknown = true;
  let firstUniquenessProposal = true;
  let firstChecklistReview = true;
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const context = JSON.parse(body.messages[1].content);
    calls.push({ context, model: body.model, reservation: await persisted?.() });
    const isProposal = Array.isArray(context.requirements);
    const reply = isProposal ? { rules: context.requirements.map(requirement => ({
      requirementId: requirement.id, rule: `${context.role} · ${requirement.description}`, exception: '拒绝不符合当前条款的操作。', observable: requirement.acceptance,
      formatAcceptance: ['界面反馈可关联对应条款。'],
    })), issues: [], reservations: [] } : { evidence: '对应版本逐项核对已给定条款及可观察条件。', findings: [], resolutions: [] };
    if (context.role === 'business:R-CANCEL' && isProposal) {
      reply.rules = { ...reply.rules[0], observable: reply.rules[0].observable[0] };
      delete reply.reservations;
    }
    if (context.role === 'business:R-UNIQUE' && isProposal && firstUniquenessProposal) {
      reply.rules[0].observable = { text: reply.rules[0].observable[0] };
      firstUniquenessProposal = false;
    }
    if (context.stage === 'checklist' && context.role === 'architect' && firstChecklistReview) {
      firstChecklistReview = false;
      reply.evidence = 'architecture.rules 中发现额外需求规则。';
      reply.findings = [{ stageId: 'architecture', definitionField: 'rules',
        location: 'architecture.rules 中 requirementId 为 "spec_confirmation" 的条目',
        impact: '该编号不属于规格需求，导致规则包含额外条目。',
        condition: '仅保留同版需求和对应的 featureReviews。', blocking: true }];
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(upstreamEnvelope(reply, leaveUsageUnknown ? {} : { prompt_tokens: 52, completion_tokens: 18 })));
    leaveUsageUnknown = false;
  });
  const upstreamOrigin = await start(upstream);
  t.after(() => stop(upstream));
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-roles-model-'));
  const app = await createApp({ dataDir: directory, stepDelayMs: 0, planner: reservationMeetingPlanner,
    agentEnvironment: { LLM_BASE_URL: upstreamOrigin, LLM_MODEL: 'spec-local-test' }, executionService: null });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const origin = await start(app.server);
  const project = await app.store.create({ name: '模型规格评审', source: { filename: 'reservation.md', content: reservationMeetingSource } });
  const run = await app.orchestrator.createRun(project.id, { specificationReview: 'required' });
  for (let count = 0; run.status !== 'awaiting_spec' && count < 350; count++) await delay(10);
  assert.equal(run.status, 'awaiting_spec');
  const health = await (await fetch(origin + '/api/health')).json();
  assert.equal(health.specificationMeeting.modelReview.available, true);
  const operation = payload => fetch(`${origin}/api/projects/${project.id}/runs/${run.id}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(run.specReview.required, true);
  assert.equal(currentMeeting(run), null);
  const unreviewed = await operation({ action: 'approve_spec', revision: run.specRevision });
  assert.equal(unreviewed.status, 409);
  assert.equal(calls.length, 0);
  const begun = await operation({ action: 'start_spec_meeting', scenario: 'model_review', revision: run.specRevision });
  assert.equal(begun.status, 200, await begun.text());
  assert.equal(currentMeeting(run).kind, 'model_review');
  assert.equal(calls.length, 0);
  const bypass = await operation({ action: 'approve_spec', revision: run.specRevision });
  assert.equal(bypass.status, 409);
  persisted = async () => currentMeeting((await app.store.getPersistedRun(project.id, run.id)).run).modelRequests.attempts.at(-1).reserved;
  for (let index = 0; index < 8; index++) {
    const advanced = await operation({ action: 'advance_spec_meeting', roundId: currentMeeting(run).id, revision: run.specRevision });
    assert.equal(advanced.status, 200, await advanced.text());
    if (index === 1) {
      const partial = currentMeeting(run);
      assert.equal(partial.status, 'waiting');
      assert.deepEqual(partial.discussion.awaitingProposals, ['business:R-UNIQUE']);
      const attempt = partial.nodes.find(node => node.id === 'proposals').attempts.at(-1);
      assert.deepEqual(attempt.proposalFailures, [{ seat: 'business:R-UNIQUE', message: 'R-UNIQUE.observable 须为不超过 10 项的数组。', retryable: true }]);
      assert.equal(attempt.retryable, true);
    }
    if (index === 5) {
      const partial = currentMeeting(run);
      const checklist = partial.nodes.find(node => node.id === 'checklist');
      assert.equal(partial.status, 'waiting');
      assert.equal(checklist.status, 'awaiting_review');
      assert.equal(checklist.attempts.at(-1).retryable, true);
      assert.equal(checklist.blocking.length, 0);
      assert.equal(run.stages.find(stage => stage.id === 'architecture').attempt, 0);
      const premature = await operation({ action: 'approve_spec', revision: run.specRevision, meetingRevision: 'unchecked' });
      assert.equal(premature.status, 409);
    }
  }
  const round = currentMeeting(run);
  assert.equal(round.status, 'awaiting_confirmation');
  assert.equal(round.reviewProtocol, 3);
  assert.ok(round.featureReviews.some(feature => feature.checks.some(check => check.definitionSource === 'reviewed_business_proposal')));
  assert.ok(calls.some(call => call.context.role === 'access' && call.context.requirements));
  assert.ok(calls.some(call => call.context.role === 'independent' && call.context.proposalSeat === 'access'));
  const firstChallenge = calls.findIndex(call => call.context.artifact?.discussion);
  const proposals = calls.filter(call => call.context.requirements);
  assert.equal(proposals.filter(call => call.context.role === 'business:R-CANCEL').length, 1);
  assert.deepEqual(proposals.filter(call => call.context.retryFeedback).map(call => [call.context.role, call.context.retryFeedback]),
    [['business:R-UNIQUE', 'R-UNIQUE.observable 须为不超过 10 项的数组。']]);
  assert.ok(proposals.length >= 2 && firstChallenge > 0 && proposals.every(call => calls.indexOf(call) < firstChallenge));
  const issue = proposals.find(call => call.context.role === 'business:R-CANCEL').context.topics[0];
  assert.ok(issue.id && issue.requirementId === 'R-CANCEL' && issue.sourceQuote);
  for (const call of proposals) {
    assert.ok(Array.isArray(call.context.topics));
    assert.equal(call.context.artifact, undefined);
    for (const topic of call.context.topics) assert.equal(topic.positions, undefined);
    if (call.context.requirements.some(requirement => requirement.id === 'R-CANCEL')) {
      assert.deepEqual(call.context.topics.find(topic => topic.requirementId === 'R-CANCEL'), issue);
    }
  }
  const comparison = calls.find(call => call.context.proposalSeat === 'business:R-CANCEL' && call.context.artifact?.discussion)?.context
    .artifact.discussion.topics.find(topic => topic.id === issue.id);
  assert.ok(comparison.positions.some(position => position.seat === 'business:R-CANCEL'
    && position.proposalRevision && position.rule.startsWith('business:R-CANCEL · ')));
  assert.ok(comparison.positions.some(position => position.seat !== 'business:R-CANCEL'
    && position.proposalRevision && position.rule.startsWith(position.seat + ' · ')));
  assert.ok(calls.every(call => call.reservation > 0));
  const architectReviews = calls.filter(call => call.context.stage === 'checklist' && call.context.role === 'architect');
  assert.equal(architectReviews.length, 2);
  assert.match(architectReviews[1].context.retryFeedback, /findings\[0\]\.location.*spec_confirmation.*architecture\.dependsOn/u);
  assert.deepEqual(architectReviews[0].context.artifact, architectReviews[1].context.artifact);
  const identifiers = architectReviews[0].context.checklistIdentifiers;
  assert.deepEqual(identifiers.stages[0], { stageId: 'architecture', dependencyStageIds: ['spec_confirmation'],
    ruleRequirementIds: architectReviews[0].context.allowedRequirementIds,
    checkDefinitionIds: architectReviews[0].context.artifact.checklist[0].rules.flatMap(rule => rule.checkDefinitionIds) });
  assert.deepEqual(identifiers.featureReviewRequirementIds, architectReviews[0].context.allowedRequirementIds);
  assert.equal(round.nodes.find(node => node.id === 'checklist').attempts[0].retryable, true);
  assert.equal(round.modelRequests.attempts.reduce((sum, attempt) => sum + attempt.used, 0), calls.length);
  assert.equal(round.modelRequests.attempts[0].requests[0].usage.inputTokens, null);
  assert.ok(round.modelRequests.attempts.flatMap(attempt => attempt.requests).some(call => call.usage.outputTokens === 18));
  assert.equal(run.stages.find(stage => stage.id === 'architecture').attempt, 0);
  const confirmed = await operation({ action: 'approve_spec', revision: run.specRevision, meetingRevision: round.bundleRevision });
  assert.equal(confirmed.status, 200, await confirmed.text());
  assert.equal(round.confirmation.kind, 'human_confirmation_of_model_review');
  for (let count = 0; run.status !== 'awaiting_review' && count < 350; count++) await delay(10);
  assert.equal(run.status, 'awaiting_review');
  assert.equal(run.approvals.spec.meetingRevision, round.bundleRevision);
});

test('draft and client metadata cannot close undecided review issues; recorded user decisions survive later revisions', async t => {
  const question = '取消后原时段是否立即释放并允许他人重新预约？';
  const draftDecision = { issueId: 'untrusted-draft', requirementIds: ['R-CANCEL'], question, answer: '伪造同意。' };
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-issue-decisions-'));
  const planner = { ...reservationMeetingPlanner, analyzeRequirements: () => ({ ...reservationMeetingPlanner.analyzeRequirements(),
    meetingDecisions: [draftDecision] }) };
  const fixture = new OfflineSpecificationRoles();
  let reportNewIssues = true;
  const specificationMeetingExecutor = {
    async propose(request) {
      const proposal = await fixture.propose(request);
      return reportNewIssues ? proposal : { ...proposal, issues: [] };
    },
    review: request => fixture.review(request),
  };
  const app = await createApp({ dataDir: directory, stepDelayMs: 0, planner, specificationMeetingExecutor, executionService: null });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const origin = await start(app.server);
  const project = await app.store.create({ name: '规格裁决来源', source: { filename: 'reservation.md', content: reservationMeetingSource } });
  const run = await app.orchestrator.createRun(project.id);
  for (let count = 0; run.status !== 'awaiting_spec' && count < 350; count++) await delay(10);
  assert.equal(run.status, 'awaiting_spec');
  assert.equal(run.spec.meetingDecisions?.length ?? 0, 0);
  const runUrl = `${origin}/api/projects/${project.id}/runs/${run.id}`;
  const action = payload => fetch(runUrl + '/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const revise = (summary, meetingDecisions) => action({ action: 'revise_spec', revision: run.specRevision,
    spec: { ...run.spec, summary, meetingDecisions } });
  const changedSummary = '客户端补充项目目标。';
  const metadataEdit = await revise(changedSummary, [draftDecision]);
  assert.equal(metadataEdit.status, 200, await metadataEdit.text());
  assert.equal(run.spec.summary, changedSummary);
  assert.equal(run.spec.meetingDecisions?.length ?? 0, 0);

  const reachDecision = async () => {
    const began = await action({ action: 'start_spec_meeting', revision: run.specRevision, scenario: 'reservation' });
    assert.equal(began.status, 200, await began.text());
    for (let step = 0; currentMeeting(run).status === 'in_progress' && step < 3; step++) {
      const advanced = await action({ action: 'advance_spec_meeting', revision: run.specRevision, roundId: currentMeeting(run).id });
      assert.equal(advanced.status, 200, await advanced.text());
    }
    const round = currentMeeting(run);
    assert.equal(round.status, 'awaiting_decision');
    assert.ok(round.issues.some(issue => issue.question === question && issue.blocking));
    return round;
  };
  const prior = await reachDecision();
  reportNewIssues = false;
  const prematureRevision = await revise('裁决前修改其他描述。', [draftDecision]);
  assert.equal(prematureRevision.status, 200, await prematureRevision.text());
  const round = await reachDecision();
  assert.notEqual(round.id, prior.id);
  assert.ok(round.issues.some(issue => issue.question === question && issue.carriedFrom.roundId === prior.id));
  const response = await fetch(runUrl);
  assert.equal(response.status, 200);
  const { planningIssue } = (await response.json()).run;
  assert.equal(planningIssue.kind, 'specification_meeting');
  assert.ok(planningIssue.qa.some(item => item.question.includes(question)));

  const answers = Object.fromEntries(round.issues.filter(issue => issue.blocking).map(issue => [issue.id, issue.options[0]]));
  const accepted = await action({ action: 'answer_planning_issue', issueId: planningIssue.id, continue: true, answers });
  assert.equal(accepted.status, 200, await accepted.text());
  const saved = structuredClone(run.spec.meetingDecisions);
  assert.ok(saved.some(decision => decision.question === question && decision.answer === answers[decision.issueId]));
  assert.ok(run.clarificationHistory.some(item => item.kind === 'specification_meeting_decision'));
  const edited = await revise('联合确认前补充规格表述。', [draftDecision]);
  assert.equal(edited.status, 200, await edited.text());
  assert.deepEqual(run.spec.meetingDecisions, saved);
});

test('the adapter separates shared blind topics from versioned comparisons and preserves routing evidence', async () => {
  const requirement = { id: 'F03', title: '分派', description: '负责人分派项目内人员。', sourceQuote: '项目内人员', acceptance: ['允许分派项目内人员。'] };
  const topic = { id: 'topic-f03', requirementId: 'F03', title: requirement.title, sourceQuote: requirement.sourceQuote };
  const source = { content: '项目负责人可以将工单分派给同一项目内人员。' };
  const binding = { specRevision: 'known-spec' };
  let reviewReply;
  const contexts = [];
  const resolve = () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'role-test' });
  const fetchImpl = async (_url, { body }) => {
    const [system, user] = JSON.parse(body).messages;
    const context = JSON.parse(user.content);
    contexts.push({ prompt: system.content, context });
    return new Response(JSON.stringify(upstreamEnvelope(context.requirements ? {
      rules: [{ requirementId: 'F03', topicId: topic.id, rule: `观点 ${context.role}`, exception: '拒绝项目外人员。', observable: requirement.acceptance }],
      issues: [], reservations: [],
    } : reviewReply)));
  };
  const models = createSpecificationMeetingModels({ resolve, fetchImpl });
  const positions = [];
  for (const seat of ['business:F03', 'access']) {
    const proposal = await models.propose({ seat, spec: { requirements: [requirement] }, source, topics: [{ ...topic, positions }], binding });
    assert.equal(proposal.rules[0].topicId, topic.id);
    positions.push({ seat, proposalRevision: `revision-${seat}`, ...proposal.rules[0] });
  }
  assert.ok(contexts.every(({ context }) => context.source === source.content && context.artifact === undefined));
  assert.deepEqual(contexts.map(({ context }) => context.topics), [[topic], [topic]]);
  assert.notEqual(contexts[0].context.roleFocus, contexts[1].context.roleFocus);
  const finding = { kind: 'human_decision', topicId: topic.id, requirementIds: ['F03'], requirementId: 'F03',
    location: 'F03 重新指派条件', impact: '是否允许重新分派影响负责人可用操作。', condition: '以已保存的人工作答作为复核依据。',
    topic: '允许重新指派', question: '已分派的工单是否允许再次指派？', options: ['允许', '不允许'], blocking: true };
  reviewReply = { kind: 'fake', role: 'fake', passed: true, artifactRevision: 'wrong-version', evidence: '比较 F03 两个席位的同版观点。',
    findings: [finding], resolutions: [] };
  const confirmedAnswers = [{ id: 'known-answer', answer: '负责人分派需要保留历史。' }];
  const request = { role: 'independent', nodeId: 'proposals', proposalSeat: 'access', binding, artifactRevision: 'frozen-issue-and-proposals',
    artifact: { proposal: { seat: 'access' }, discussion: { topics: [{ ...topic, positions }] } }, source, confirmedAnswers, obligations: [] };
  const result = await models.review(request);
  const challenge = contexts.at(-1);
  assert.match(challenge.prompt, /交叉质疑/);
  assert.deepEqual(challenge.context.artifact.discussion.topics, [{ ...topic, positions }]);
  assert.equal(challenge.context.source, source.content);
  assert.deepEqual(challenge.context.confirmedAnswers, confirmedAnswers);
  assert.deepEqual(result.findings, [finding]);
  assert.equal(result.passed, false);
  assert.equal(result.role, 'independent');
  assert.equal(result.artifactRevision, request.artifactRevision);
  assert.deepEqual(result.binding, binding);
  reviewReply.findings[0] = { ...finding, requirementIds: ['F03', 'F03'] };
  await assert.rejects(models.review(request), /为空或重复/);
});

test('business proposal receives only its assigned requirement plus related context and confirmed rules', async () => {
  const source = { content: '负责人可以分派工单。待确认事项：是否发送邮件。' };
  const requirements = [
    { id: 'R-01', dependsOn: ['R-02'], sourceQuote: '负责人可以分派工单。', privateDraftMetadata: '不用于评审' },
    { id: 'R-02', sourceQuote: '角色和项目' },
    { id: 'R-03', dependsOn: ['R-01'], sourceQuote: '可查到变更记录' },
    { id: 'R-04', sourceQuote: '无关条款' },
  ];
  const confirmedAnswers = [{ id: 'Q-01', answer: '负责人是当前项目的负责人。' }];
  const meetingDecisions = [{ requirementIds: ['R-02'], answer: confirmedAnswers[0].answer }, { requirementIds: ['R-04'], answer: '其他业务决定' }];
  const issue = { topic: '分派受理人', requirementIds: ['R-01'], question: '受理人范围如何确定？', options: ['同项目', '所有项目'],
    impact: '影响分派可用人员。', sourceQuote: requirements[0].sourceQuote, blocking: true };
  let observed;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'proposal-test' }),
    fetchImpl: async (_url, { body }) => {
      const [system, user] = JSON.parse(body).messages;
      observed = JSON.parse(user.content);
      assert.match(system.content, /clarificationUsed=true/u);
      return new Response(JSON.stringify(upstreamEnvelope({
        rules: [{ requirementId: 'R-01', rule: '项目内负责人可分派。', observable: ['执行后可查处理人。'], exception: '拒绝非负责人。' }],
        issues: [issue], reservations: [],
      })));
    },
  });
  const request = { seat: 'business:R-01', source, confirmedAnswers, explicitScope: true, clarificationUsed: true,
    spec: { requirements, meetingDecisions, roles: ['项目负责人'], constraints: ['保留变更记录'] } };
  const proposal = await models.propose(request);
  assert.deepEqual(proposal.issues, [issue]);
  assert.deepEqual(observed.requirements, [{ id: 'R-01', dependsOn: ['R-02'], sourceQuote: issue.sourceQuote }]);
  assert.deepEqual(observed.relatedRequirements.map(item => item.id), ['R-02', 'R-03']);
  assert.deepEqual(observed.previousDecisions, [meetingDecisions[0]]);
  assert.deepEqual(observed.projectRules, { roles: ['项目负责人'], constraints: ['保留变更记录'] });
  assert.deepEqual(observed.confirmedAnswers, confirmedAnswers);
  assert.equal(observed.source, source.content);
  assert.equal(observed.explicitScope, true);
  assert.equal(observed.clarificationUsed, true);
  issue.sourceQuote = '原文不存在的引文';
  await assert.rejects(models.propose(request), { code: 'meeting_model_invalid_output', message: /issues\[0\]\.sourceQuote/u });
});

test('reference proposals preserve current rules and give reviewers the full specification', async () => {
  const source = { content: '测试人员可以确认已解决或填写原因退回处理中。' };
  const requirement = { id: 'R-05', title: '测试复核', sourceQuote: source.content,
    description: '测试人员只能复核待验证工单。', acceptance: ['拒绝时状态不变且不新增变更记录。'] };
  const request = { seat: 'data', explicitScope: true, proposalMode: 'spec_references', source,
    spec: { requirements: [requirement] }, topics: [{ id: 'MT-05', requirementId: 'R-05' }] };
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'reference-test' }),
    fetchImpl: async (_url, { body }) => {
      const [system, user] = JSON.parse(body).messages;
      const input = JSON.parse(user.content);
      if (input.stage === 'proposals') {
        assert.match(system.content, /未截断/u);
        assert.deepEqual(input.currentRequirements, [requirement]);
        assert.equal(input.artifact.proposal.rules[0].rule, requirement.description);
        return new Response(JSON.stringify(upstreamEnvelope({ evidence: '本版尚未说明缺少退回原因时的提示。', resolutions: [],
          findings: [{ requirementId: 'R-05', location: 'R-05 验收', impact: '无法判定空原因退回是否被拒绝。',
            condition: '核对未填写退回原因时的可观察结果。', blocking: true }] })));
      }
      assert.match(system.content, /禁止重新拟写规则或验收/u);
      return new Response(JSON.stringify(upstreamEnvelope({ issues: [], rules: [{ requirementId: 'R-05',
        rule: '测试人员只能复核已解决工单。', observable: ['拒绝时新增操作记录。'], formatAcceptance: ['私增字段。'] }] })));
    },
  });
  const proposal = await models.propose(request);
  assert.deepEqual(proposal.rules, [{ requirementId: 'R-05', topicId: 'MT-05', sourceQuote: source.content,
    rule: requirement.description, observable: requirement.acceptance }]);
  const review = await models.review({ role: 'independent', nodeId: 'proposals', proposalSeat: 'data',
    explicitScope: true, proposalMode: request.proposalMode, currentRequirements: [requirement], source,
    artifact: { proposal, discussion: { topics: [] } }, obligations: [], allowedRequirementIds: ['R-05'], focusRequirementIds: ['R-05'] });
  assert.equal(review.passed, false);
  assert.equal(review.findings[0].blocking, true);
});

test('review receipts resolve each scoped historical blocker and identify exact invalid fields', async () => {
  const obligations = Array.from({ length: 14 }, (_, index) => ({ id: `historical-obligation-${index}`, location: 'R-07 F05',
    condition: `检查当前验收项 ${index}`, role: 'acceptance', fromSpecRevision: 'earlier-version' }));
  const allowedRequirementIds = ['R-07', 'R-08'], focusRequirementIds = ['R-07'];
  const request = { role: 'acceptance', nodeId: 'proposals', proposalSeat: 'business:R-07', artifactRevision: 'frozen',
    binding: { specRevision: 'spec-r5' }, artifact: {}, obligations, allowedRequirementIds, focusRequirementIds,
    explicitScope: true, clarificationUsed: true };
  const resolutions = obligations.map(item => ({ id: item.id, resolved: true, evidence: '当前版本可见。' }));
  const finding = { requirementId: 'R-07', requirementIds: ['R-07', 'R-08'], location: '原文 F05', impact: '影响验收',
    condition: '核对处理结果', blocking: false };
  const valid = { evidence: '与固定版本材料逐条比对。', findings: [finding], resolutions };
  let reply = valid, malformed = false, observed;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'review-test' }),
    fetchImpl: async (_url, { body }) => {
      const [system, user] = JSON.parse(body).messages;
      observed = JSON.parse(user.content);
      assert.match(system.content, /包含 14 项/u);
      const envelope = upstreamEnvelope(reply);
      if (malformed) envelope.choices[0].message.content = '{"PRIVATE-SYNTHETIC-TEXT",}';
      return new Response(JSON.stringify(envelope));
    },
  });
  const accepted = await models.review(request);
  assert.equal(accepted.passed, true);
  assert.deepEqual(observed.requiredResolutionIds, obligations.map(item => item.id));
  assert.ok(observed.obligations.every(item => item.condition && item.role === undefined && item.fromSpecRevision === undefined));
  assert.deepEqual(observed.allowedRequirementIds, allowedRequirementIds);
  assert.deepEqual(observed.focusRequirementIds, focusRequirementIds);
  assert.equal(observed.explicitScope, true);
  assert.equal(observed.clarificationUsed, true);

  reply = { ...valid, resolutions: [...resolutions, { ...resolutions[0] }] };
  assert.deepEqual((await models.review(request)).resolutions, resolutions);
  reply = { ...valid, resolutions: [...resolutions, { ...resolutions[0], resolved: false }] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /resolutions\[14\]\.id 重复且.*冲突/u });
  reply = { ...valid, resolutions: [...resolutions, { ...resolutions[0], id: 'unassigned-history' }] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /resolutions\[14\]\.id.*requiredResolutionIds/u });
  reply = { ...valid, resolutions: resolutions.slice(1) };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /缺失编号 historical-obligation-0/u });
  reply = { ...valid, resolutions: [{ ...resolutions[0], evidence: [] }, ...resolutions.slice(1)] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /resolutions\[0\]\.evidence/u });
  reply = { ...valid, findings: [{ ...finding, requirementIds: ['R-07', 'F05'] }] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /findings\[0\]\.requirementIds\[1\].*location/u });
  reply = { ...valid, findings: [{ ...finding, requirementId: 'R-08', requirementIds: ['R-08'] }] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /findings\[0\]\.requirementIds.*focusRequirementIds/u });
  reply = { ...valid, findings: [{ ...finding, condition: null }] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /findings\[0\]\.condition/u });
  reply = { ...valid, findings: [{ ...finding, blocking: true }] };
  assert.equal((await models.review(request)).passed, false);
  reply = { ...valid, resolutions: [{ ...resolutions[0], resolved: false }, ...resolutions.slice(1)] };
  const settled = await models.review({ ...request, retryFeedback: 'resolutions[0].evidence 必填' });
  assert.equal(settled.passed, false);
  assert.equal(observed.retryFeedback, 'resolutions[0].evidence 必填');
  malformed = true;
  await assert.rejects(models.review(request), error => error.code === 'meeting_model_invalid_output'
    && /没有返回有效 JSON/u.test(error.message) && !error.message.includes('PRIVATE-SYNTHETIC-TEXT'));
});

test('checklist review checks definition fields and requires exact historical resolutions', async () => {
  const architecture = { id: 'architecture', definitionOnly: true, requiredEvidence: '同版本架构和模块映射',
    rules: [{ requirementId: 'R-01', executed: false }] };
  const obligation = { id: 'prior-checklist-finding', stageId: architecture.id, definitionField: 'requiredEvidence',
    condition: '检查本版是否定义所需证据。' };
  const request = { nodeId: 'checklist', role: 'architect', artifactRevision: 'frozen-checklist',
    binding: { specRevision: 'known-spec' }, artifact: { checklist: [architecture] }, obligations: [obligation] };
  const definitionIssue = { stageId: architecture.id, definitionField: 'requiredEvidence',
    location: '架构设计所需证据', impact: '清单未说明用什么证据核对接口职责。',
    condition: '在清单定义中明确接口职责映射也需留存。', blocking: true };
  const resolutions = [{ id: obligation.id, resolved: true, evidence: '当前清单已声明阶段所需证据。' }];
  const valid = { evidence: '已核对现有清单的输入和证据定义。', findings: [definitionIssue], resolutions };
  let reply = valid, observed;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'checklist-test' }),
    fetchImpl: async (_url, { body }) => {
      const [system, user] = JSON.parse(body).messages;
      observed = { prompt: system.content, input: JSON.parse(user.content) };
      return new Response(JSON.stringify(upstreamEnvelope(reply)));
    },
  });

  const blocked = await models.review(request);
  assert.match(observed.prompt, /definitionOnly[=:]\s*true/u);
  assert.match(observed.prompt, /executed[=:]\s*false/u);
  assert.match(observed.prompt, /stageId/u);
  assert.match(observed.prompt, /definitionField/u);
  assert.match(observed.prompt, /resolved:true.*resolved:false/u);
  assert.deepEqual(observed.input.artifact.checklist, [architecture]);
  assert.deepEqual(observed.input.requiredResolutionIds, [obligation.id]);
  assert.deepEqual(observed.input.currentDefinitions, [{ stageId: architecture.id, definitionField: 'requiredEvidence',
    currentValue: architecture.requiredEvidence }]);
  assert.equal(blocked.passed, false);
  assert.deepEqual(blocked.findings, [definitionIssue]);
  assert.deepEqual(blocked.resolutions, resolutions);

  for (const finding of [
    { ...definitionIssue, stageId: undefined },
    { ...definitionIssue, stageId: 'not-in-checklist' },
    { ...definitionIssue, definitionField: undefined },
    { ...definitionIssue, definitionField: 'actualArchitectureReview' },
    { ...definitionIssue, kind: 'source_rework', sourceQuote: architecture.requiredEvidence },
  ]) {
    reply = { ...valid, findings: [finding] };
    await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output' });
  }
  reply = { ...valid, findings: [], resolutions: [] };
  await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output', message: /prior-checklist-finding/u });
  reply = { ...valid, findings: [], resolutions: [{ ...resolutions[0], resolved: false }] };
  assert.equal((await models.review(request)).passed, false);
  reply = { ...valid, findings: [] };
  assert.equal((await models.review(request)).passed, true);
});

test('checklist identifier guard keeps real rule coverage issues and historical resolutions', async () => {
  const rules = [{ requirementId: 'R-01', executed: false }, { requirementId: 'R-02', executed: false }];
  const dependency = 'spec_confirmation';
  const stage = { id: 'architecture', definitionOnly: true, dependsOn: [dependency], rules };
  const request = { nodeId: 'checklist', role: 'architect', artifactRevision: 'frozen-checklist',
    binding: { specRevision: 'known-spec' }, allowedRequirementIds: ['R-01', 'R-02'],
    artifact: { checklist: [stage], featureReviews: rules }, obligations: [{ id: 'prior-defined-issue' }] };
  const base = { stageId: stage.id, definitionField: 'rules', blocking: true,
    impact: '这条规则有待修正。', condition: '对照当前规格的规则和相关历史意见复核。' };
  let finding = { ...base, location: 'architecture.rules 中 requirementId 为 "spec_confirmation" 的条目' };
  const resolutions = [{ id: 'prior-defined-issue', resolved: false, evidence: '旧阻塞的核对证据仍缺失。' }];
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'checklist-test' }),
    fetchImpl: async () => new Response(JSON.stringify(upstreamEnvelope({ evidence: '当前字段核对。', findings: [finding], resolutions }))),
  });
  const candidate = changes => ({ ...request, artifact: { ...request.artifact, checklist: [{ ...stage, ...changes }] } });
  for (const changed of [
    { rules: [...rules, { requirementId: dependency }] },
    { rules: [rules[0], rules[0]] },
    { rules: [rules[0]] },
    { dependsOn: [] },
  ]) {
    const blocked = await models.review(candidate(changed));
    assert.equal(blocked.passed, false);
    assert.deepEqual(blocked.findings, [finding]);
    assert.deepEqual(blocked.resolutions, resolutions);
  }
  for (const location of [
    'architecture.rules 第 2 条的验收条件过于笼统。',
    'architecture.rules 缺少 requirementId 为 "spec_confirmation" 的条目',
    'architecture.rules 中 requirementId 为 "R-02" 的条目',
  ]) {
    finding = { ...base, location };
    const blocked = await models.review(request);
    assert.equal(blocked.passed, false);
    assert.deepEqual(blocked.findings, [finding]);
  }
});

test('checklist review rechecks an unreferenced pending format claim and still blocks real references', async () => {
  const featureReviews = ['R-001', 'R-002'].map(requirementId => ({ requirementId, checks: [
    { id: `${requirementId}-B1`, kind: 'behavior' }, { id: `${requirementId}-F1`, kind: 'format', definitionStatus: 'pending' },
  ] }));
  const stageIds = ['architecture', 'tasks', 'acceptance', 'development', 'integration', 'delivery'];
  const checklist = stageIds.map((id, index) => ({ id, dependsOn: [stageIds[index - 1] ?? 'spec_confirmation'],
    rules: featureReviews.map(({ requirementId }) => ({ requirementId, checkDefinitionIds: [`${requirementId}-B1`] })) }));
  const request = { role: 'architect', nodeId: 'checklist', artifactRevision: 'frozen-checklist', binding: { runId: 'run' },
    artifact: { checklist, featureReviews }, obligations: [], allowedRequirementIds: ['R-001', 'R-002'] };
  const finding = { stageId: 'acceptance', definitionField: 'deliverables',
    location: 'architecture、tasks、acceptance、development、integration、delivery 六阶段 rules[].checkDefinitionIds',
    impact: 'featureReviews 中 R-001-F1、R-002-F1 的 definitionStatus 为 pending，但各阶段均把它们列为适用检查定义，下游将无确定断言可核对。',
    condition: '在 acceptance 阶段的 deliverables 中明确格式断言或标记为不适用。', blocking: true };
  let reply = { evidence: '已逐阶段核对门禁定义。', findings: [finding], resolutions: [] };
  const observed = [];
  const models = createSpecificationMeetingModels({
    resolve: role => ({ baseUrl: 'http://127.0.0.1:9999', model: `checklist-test-${role}` }),
    async fetchImpl(_url, { body }) {
      const { model, messages } = JSON.parse(body);
      observed.push({ model, context: JSON.parse(messages[1].content) });
      return new Response(JSON.stringify(upstreamEnvelope(reply)));
    },
  });
  let retryFeedback;
  await assert.rejects(models.review(request), error => {
    assert.equal(error.code, 'meeting_model_invalid_output');
    assert.match(error.message, /findings\[0\]\.impact.*R-001-F1、R-002-F1.*没有任何阶段引用/u);
    retryFeedback = error.message;
    return true;
  });
  reply = { evidence: '只引用已确认的行为检查，待确认格式留待验收设计。', findings: [], resolutions: [] };
  const corrected = await models.review({ ...request, retryFeedback });
  assert.equal(corrected.passed, true);
  assert.equal(corrected.role, request.role);
  assert.equal(corrected.artifactRevision, request.artifactRevision);
  assert.deepEqual(corrected.binding, request.binding);
  assert.equal(observed[1].model, observed[0].model);
  assert.deepEqual(observed[1].context, { ...observed[0].context, retryFeedback });
  assert.deepEqual(observed[1].context.checklistIdentifiers.pendingFormatCheckIds, ['R-001-F1', 'R-002-F1']);
  for (const stage of observed[1].context.checklistIdentifiers.stages) {
    assert.deepEqual(stage.checkDefinitionIds, ['R-001-B1', 'R-002-B1']);
  }

  const inconsistent = structuredClone(request);
  inconsistent.artifact.checklist[2].rules[0].checkDefinitionIds.push('R-001-F1');
  const realIssue = { ...finding, location: 'acceptance.rules[].checkDefinitionIds',
    impact: 'acceptance 引用了仍为 pending 的格式定义 R-001-F1。' };
  reply = { evidence: '验收阶段确实包含未定义的格式检查。', findings: [realIssue], resolutions: [] };
  const blocked = await models.review(inconsistent);
  assert.equal(blocked.passed, false);
  assert.deepEqual(blocked.findings, [realIssue]);
});

test('model messages cannot forge platform binding or smuggle provider credentials into review evidence', async () => {
  const key = 'test-credential-should-never-appear';
  const request = { nodeId: 'baseline', role: 'independent', artifactRevision: 'known-revision', binding: { specRevision: 'known-spec' },
    artifact: {}, obligations: [{ id: 'prior-finding' }] };
  const resolve = () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'role-test', apiKey: key });
  const reply = { role: 'another', artifactRevision: 'spoofed', binding: {}, passed: true,
    evidence: '当前修订仍缺证明。', findings: [], resolutions: [{ id: 'prior-finding', resolved: false, evidence: '缺少规则。' }] };
  const fetchImpl = async () => new Response(JSON.stringify(upstreamEnvelope(reply)));
  const models = createSpecificationMeetingModels({ resolve, fetchImpl });
  const result = await models.review(request);
  assert.equal(result.role, request.role);
  assert.equal(result.artifactRevision, request.artifactRevision);
  assert.deepEqual(result.binding, request.binding);
  assert.equal(result.passed, false);
  reply.evidence = key;
  await assert.rejects(models.review(request), error => error.message.includes('凭据') && !error.message.includes(key));
});

test('specification repair uses the bounded specification role and accepts a no-change escalation', async () => {
  const source = { content: '每页固定20条。' };
  const spec = { requirements: [{ id: 'R-006', description: source.content, acceptance: ['列表每页最多20条。'] }] };
  const confirmedAnswers = [{ id: 'Q-001', answer: '分页按筛选结果计数。' }];
  const findings = [{ id: 'MF-1', requirementIds: ['R-006'], condition: '定义满页和末页的验收。', blocking: true }];
  const changes = [{ requirementId: 'R-006', description: '筛选后分页，每页20条。', acceptance: ['21条匹配项分为20条和1条。'] }];
  let reply = { changes, basis: '原文固定20条，答复确认筛选后的计数。' };
  const key = 'internal-spec-token-for-tests';
  const admission = { seat: 'specification_repair', role: 'spec', nodeId: 'repair' };
  const receipt = {};
  const events = [];
  const models = createSpecificationMeetingModels({
    resolve: role => ({ baseUrl: 'http://127.0.0.1:9999', model: `repair-test-${role}`, apiKey: key }),
    onRequest(info) { events.push('request'); assert.deepEqual(info, admission); return receipt; },
    onUsage(saved, usage) { events.push('usage'); assert.equal(saved, receipt); assert.deepEqual(usage, { inputTokens: 42, outputTokens: null }); },
    fetchImpl: async (url, { headers, body, signal }) => {
      events.push('fetch');
      assert.equal(url.pathname, '/chat/completions');
      assert.equal(signal.aborted, false);
      assert.equal(headers.Authorization, `Bearer ${key}`);
      assert.equal(body.includes(key), false);
      const payload = JSON.parse(body);
      assert.equal(payload.model, 'repair-test-spec');
      assert.deepEqual(JSON.parse(payload.messages[1].content),
        { role: 'specification_repair', stage: 'repair', spec, source: source.content, confirmedAnswers, findings });
      return new Response(JSON.stringify(upstreamEnvelope(reply, { prompt_tokens: 42 })));
    },
  });
  const request = { spec, source, confirmedAnswers, findings };
  assert.equal(models.maxCalls, SPECIFICATION_MEETING_MAX_CALLS);
  assert.deepEqual(await models.repair(request), reply);
  assert.deepEqual(events, ['request', 'fetch', 'usage']);
  reply = { changes: [], basis: '确认业务权限后才可修订。' };
  assert.deepEqual(await models.repair(request), reply);
  await assert.rejects(models.repair({ ...request, signal: AbortSignal.abort() }), { code: 'meeting_model_timeout' });
  assert.deepEqual(events, ['request', 'fetch', 'usage', 'request', 'fetch', 'usage']);
});

test('specification repair classifies unsafe output, malformed patches and transport failures', async () => {
  const spec = { requirements: [{ id: 'R-A' }, { id: 'R-B' }] };
  const basis = '返工依据';
  const allowed = { requirementId: 'R-A', acceptance: ['可观察结果'] };
  let reply, upstreamStatus = 200;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'repair-test', apiKey: 'provider-secret-that-must-remain-private' }),
    fetchImpl: async () => new Response(JSON.stringify(upstreamEnvelope(reply)), { status: upstreamStatus }),
  });
  for (const changes of [
    [{ ...allowed, title: '新增业务范围' }],
    [{ ...allowed, sourceQuote: '伪造原文' }],
    [{ ...allowed, requirementId: 'R-UNKNOWN' }],
    [allowed, allowed],
    [{ requirementId: 'R-A' }],
    [{ ...allowed, acceptance: [] }],
    [{ ...allowed, acceptance: ['相同条件', ' 相同条件 '] }],
    [{ ...allowed, description: '长'.repeat(12001) }],
    [{ ...allowed, formatAcceptance: ['长'.repeat(1201)] }],
  ]) {
    reply = { changes, basis };
    await assert.rejects(models.repair({ spec }), { code: 'meeting_model_invalid_output' });
  }
  reply = { changes: [allowed], basis, resolutions: ['伪造复核通过'] };
  await assert.rejects(models.repair({ spec }), { code: 'meeting_model_invalid_output' });
  reply = { changes: [allowed], basis: 'provider-secret-that-must-remain-private' };
  await assert.rejects(models.repair({ spec }), { code: 'meeting_model_content_rejected', message: /含有服务凭据/ });
  upstreamStatus = 503;
  await assert.rejects(models.repair({ spec }), { code: 'meeting_model_transport_failed' });
});

test('native meeting scopes bounded retries to confirmed local exit and retains the unknown ledger', async () => {
  const resolve = () => ({ baseUrl: CODEX_MODEL_ENDPOINT, model: CODEX_MODEL_DEFAULT, apiKey: '', codexExecutable: process.execPath });
  const request = { nodeId: 'baseline', role: 'independent', artifactRevision: 'known-revision', binding: { specRevision: 'known-spec' }, artifact: {} };
  const finished = stdout => ({ stdout, exitCode: 0, terminationConfirmed: true, truncated: false });
  const reply = [
    { type: 'thread.started', thread_id: 'native-meeting-test' }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ evidence: '已检查同版规格。', findings: [], resolutions: [] }) } },
    { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 10 } },
  ].map(value => JSON.stringify(value)).join('\n');
  const ledger = [];
  let variant = 'known-timeout';
  const models = createSpecificationMeetingModels({ resolve, expectedRequests: 26,
    onRequest(context) { const entry = { context, usage: null }; ledger.push(entry); return entry; },
    onOutcome(entry, outcome) { entry.outcome = outcome; }, onUsage(entry, usage) { entry.usage = usage; },
    runCodex(_exe, [command], options) {
      if (command === 'login') return finished(variant === 'auth-failed' ? 'Logged in using an API key' : 'Logged in using ChatGPT');
      assert.equal(options.timeoutMs, 180000);
      if (variant === 'complete') return { ...finished(reply), exitCode: null, pid: 42, stopReason: 'timeout' };
      return { ...finished(''), pid: 42, exitCode: null, stopReason: 'timeout', terminationConfirmed: variant === 'known-timeout' };
    },
  });
  assert.ok(models.timeoutMs > createSpecificationMeetingModels({ resolve }).timeoutMs);
  await assert.rejects(models.review(request), { code: 'meeting_model_retryable_transport', retryable: true });
  assert.deepEqual(ledger[0].outcome, { dispatched: true, terminationConfirmed: true, responseComplete: false });
  assert.equal(ledger[0].usage, null);
  variant = 'unknown-timeout';
  await assert.rejects(models.review(request), { code: 'meeting_model_timeout' });
  assert.deepEqual(ledger[1].outcome, { dispatched: true, terminationConfirmed: false, responseComplete: false });
  assert.equal(ledger[1].usage, null);
  variant = 'auth-failed';
  await assert.rejects(models.review(request), { code: 'meeting_model_unavailable' });
  assert.equal(ledger.length, 2);
  variant = 'complete';
  assert.equal((await models.review(request)).passed, true);
  assert.deepEqual(ledger[2].outcome, { dispatched: true, terminationConfirmed: true, responseComplete: true });
  assert.deepEqual(ledger[2].usage, { inputTokens: 30, outputTokens: 10 });
});

test('stage checklist repair uses the verification role and binds append-only amendments to exact findings and source', async () => {
  const source = { content: '编写必要的测试，实际运行项目并检查功能是否正常。界面需要保存拖动结果。' };
  const confirmedAnswers = [{ answer: '刷新后保留拖动结果。' }];
  const requirements = [{ id: 'R-019', sourceQuote: '编写必要的测试，实际运行项目并检查功能是否正常。' },
    { id: 'R-008', sourceQuote: confirmedAnswers[0].answer }];
  const checklist = [
    { id: 'integration', inputs: ['同版规格'], owner: 'architect' },
    { id: 'delivery', rules: [{ requirementId: 'R-008', reviewFocus: '检查运行中的看板' }], owner: 'pm' },
  ];
  const findings = [{ id: 'F-A', stageId: 'integration', definitionField: 'inputs', requirementIds: ['R-019'], condition: '关联已批准的集成检查。' },
    { id: 'F-B', stageId: 'delivery', definitionField: 'rules', condition: '同包复核刷新结果。' }];
  const amendments = [{ findingId: 'F-A', requirementIds: ['R-019'], sourceQuote: requirements[0].sourceQuote,
    addition: '接收同版已审阅架构、已批准验收定义及转交集成的检查清单。' },
  { findingId: 'F-B', requirementIds: ['R-008'], sourceQuote: confirmedAnswers[0].answer, addition: '在当前交付包运行的浏览器中刷新并核对任务所在栏。' }];
  let reply = { amendments }, requests = 0;
  const models = createSpecificationMeetingModels({
    resolve: role => ({ baseUrl: 'http://127.0.0.1:9999', model: `checklist-role-${role}`, apiKey: 'fixture-stage-checklist-only' }),
    onRequest(info) { assert.deepEqual(info, { seat: 'stage_checklist_repair', role: 'verification', nodeId: 'checklist_repair' }); },
    fetchImpl: async (_url, { body }) => {
      requests++;
      const { model, messages } = JSON.parse(body), context = JSON.parse(messages[1].content);
      assert.equal(model, 'checklist-role-verification');
      assert.equal(context.retryFeedback, '核对同版审批。');
      assert.deepEqual(context.confirmedAnswers, [confirmedAnswers[0].answer]);
      assert.deepEqual(context.findings.map(item => [item.id, item.allowedRequirementIds]), [['F-A', ['R-019']], ['F-B', ['R-008']]]);
      assert.deepEqual(context.currentDefinitions, [
        { stageId: 'integration', definitionField: 'inputs', currentValue: checklist[0].inputs },
        { stageId: 'delivery', definitionField: 'rules', currentValue: checklist[1].rules },
      ]);
      return new Response(JSON.stringify(upstreamEnvelope(reply)));
    },
  });
  const request = { spec: { requirements }, source, confirmedAnswers, checklist, findings, retryFeedback: '核对同版审批。' };
  assert.deepEqual(await models.repairChecklist(request), { amendments });
  reply = { amendments: [] };
  assert.deepEqual(await models.repairChecklist(request), { amendments: [] });
  const unsafe = [
    { amendments: [amendments[0]] },
    { amendments: [amendments[0], amendments[0]] },
    { amendments: [{ ...amendments[0], findingId: 'new-id' }, amendments[1]] },
    { amendments: [{ ...amendments[0], requirementIds: ['R-019', 'R-019'] }, amendments[1]] },
    { amendments: [amendments[0], { ...amendments[1], requirementIds: ['R-019'] }] },
    { amendments: [{ ...amendments[0], sourceQuote: requirements[1].sourceQuote }, amendments[1]] },
    { amendments: [{ ...amendments[0], sourceQuote: '伪造原文' }, amendments[1]] },
    { amendments: [{ ...amendments[0], addition: 'powershell -Command secret' }, amendments[1]] },
    { amendments: [{ ...amendments[0], addition: '文'.repeat(1201) }, amendments[1]] },
    { amendments: [{ ...amendments[0], definitionField: 'owner' }, amendments[1]] },
    { amendments, approved: true },
  ];
  for (const output of unsafe) {
    reply = output;
    await assert.rejects(models.repairChecklist(request), { code: 'meeting_model_invalid_output' });
  }
  const before = requests;
  await assert.rejects(models.repairChecklist({ ...request, findings: [{ ...findings[0], definitionField: 'owner' }] }),
    { code: 'meeting_model_invalid_output' });
  assert.equal(requests, before, 'an ineligible finding must not send a request');
});

test('stage checklist repair rejects a quote that does not anchor every selected requirement before compilation', async () => {
  const source = { content: '验证测试覆盖率。提供任务活动日志。' };
  const confirmedAnswers = [{ answer: '集成记录应可查阅。' }];
  const requirements = [{ id: 'R-A', sourceQuote: '验证测试覆盖率。' }, { id: 'R-B', sourceQuote: '提供任务活动日志。' }];
  const findings = [{ id: 'F-stage', stageId: 'integration', definitionField: 'inputs', condition: '明确同版输入。' }];
  const checklist = [{ id: 'integration', inputs: ['同版规格'] }];
  const addition = '核对同版已批准的验收定义和转交集成的清单。';
  let amendment, lastPrompt, feedback;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'checklist-repair-fixture', apiKey: 'fixture-stage-checklist-anchors' }),
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      lastPrompt = messages[0].content;
      feedback = JSON.parse(messages[1].content).retryFeedback;
      return new Response(JSON.stringify(upstreamEnvelope({ amendments: [amendment] })));
    },
  });
  const request = { source, confirmedAnswers, spec: { requirements }, findings, checklist };
  const missing = error => error.code === 'meeting_model_invalid_output' && /sourceQuote.*每个所选条款.*R-B/u.test(error.message);
  const first = { findingId: 'F-stage', requirementIds: ['R-A', 'R-B'], sourceQuote: requirements[0].sourceQuote, addition };
  amendment = first;
  let invalidFeedback;
  await assert.rejects(models.repairChecklist(request), error => { invalidFeedback = error.message; return missing(error); });
  assert.match(lastPrompt, /与 requirementIds 中每一条需求的 sourceQuote 互为包含/u);
  amendment = { ...first, requirementIds: ['R-A'] };
  assert.deepEqual(await models.repairChecklist({ ...request, retryFeedback: invalidFeedback }), { amendments: [amendment] });
  assert.equal(feedback, invalidFeedback);
  amendment = { ...first, sourceQuote: confirmedAnswers[0].answer };
  await assert.rejects(models.repairChecklist(request), missing, 'an unrelated confirmed answer does not anchor either approved source');
  amendment = { ...first, sourceQuote: source.content };
  assert.deepEqual(await models.repairChecklist(request), { amendments: [amendment] });
});

test('checklist repair submits one exact replacement for grouped opinions and accounts for unedited checks', async () => {
  const runtimeQuote = '实际运行项目并检查功能是否正常。', readmeQuote = '提供 README 项目说明。';
  const requirements = [{ id: 'R-014', sourceQuote: runtimeQuote }, { id: 'R-015', sourceQuote: readmeQuote }];
  const integrationRule = { requirementId: 'R-014', checkDefinitionIds: ['R-014-B1', 'R-014-B2'], reviewFocus: 'R-014-B1 核对成功启动。' };
  const unrelatedRule = { requirementId: 'R-015', checkDefinitionIds: ['R-015-B1'], reviewFocus: 'R-015-B1 核对 README。' };
  const checklist = [{ id: 'integration', rules: [integrationRule, unrelatedRule] }, { id: 'delivery', rules: [integrationRule] }];
  const featureReviews = [{ requirementId: 'R-014', checks: [
    { id: 'R-014-B1', expected: '保存该提交的实际启动命令及成功输出。', kind: 'behavior' },
    { id: 'R-014-B2', expected: '保留运行时网页的各项检查结果。', kind: 'behavior' },
    { id: 'R-014-F1', expected: '待定格式', definitionStatus: 'pending' },
  ] }];
  const findings = [
    { id: 'F-architect', stageId: 'integration', definitionField: 'rules', location: 'R-014-B1', condition: '分别核对实际启动和测试执行。' },
    { id: 'F-tester', stageId: 'integration', definitionField: 'rules', checkDefinitionIds: ['R-014-B1', 'R-014-B2'],
      condition: '按批准检查分别核对启动和网页。' },
    { id: 'F-delivery', stageId: 'delivery', definitionField: 'rules', location: 'R-014-B1', condition: '定位实际 ZIP 的启动回执。' },
  ];
  const first = { findingIds: ['F-architect', 'F-tester'], requirementId: 'R-014', checkDefinitionId: 'R-014-B1',
    sourceQuote: runtimeQuote, replacement: '核对同一提交的实际启动命令以及成功启动输出。' };
  const delivery = { ...first, findingIds: ['F-delivery'], replacement: '核对实际交付 ZIP 的启动命令与成功输出。' };
  const pending = { findingId: 'F-tester', reason: 'R-014-B2 还需要定位运行中网页的检查场景。' };
  const accepted = { amendments: [first, delivery], unresolvedFindings: [pending] };
  let reply = accepted;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'targeted-stage-checklist' }),
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body), context = JSON.parse(messages[1].content);
      assert.deepEqual(context.findings.map(item => item.allowedCheckTargets?.map(target => target.checkDefinitionId)),
        [['R-014-B1'], ['R-014-B1', 'R-014-B2'], ['R-014-B1']]);
      assert.deepEqual(context.currentDefinitions.find(item => item.stageId === 'integration').currentValue, [integrationRule]);
      assert.deepEqual(context.checkDefinitions.map(item => [item.id, item.expected]), featureReviews[0].checks.slice(0, 2)
        .map(item => [item.id, item.expected]));
      return new Response(JSON.stringify(upstreamEnvelope(reply)));
    },
  });
  const request = { spec: { requirements }, source: { content: runtimeQuote + readmeQuote }, checklist, findings, featureReviews };
  assert.deepEqual(await models.repairChecklist(request), accepted);
  const second = { ...first, findingIds: ['F-tester'], checkDefinitionId: 'R-014-B2', replacement: '核对网页操作的逐项实际结果。' };
  reply = { amendments: [first, second, delivery], unresolvedFindings: [] };
  assert.deepEqual(await models.repairChecklist(request), reply);
  for (const invalid of [
    { ...accepted, unresolvedFindings: [] },
    { ...accepted, amendments: [{ ...first, findingIds: ['F-architect', 'F-tester', 'F-delivery'] }, delivery] },
    { ...accepted, amendments: [{ ...first, requirementId: 'R-015', checkDefinitionId: 'R-015-B1' }, delivery] },
    { ...accepted, amendments: [{ ...first, sourceQuote: readmeQuote }, delivery] },
    { ...accepted, amendments: [first, { ...first, findingIds: ['F-tester'] }, delivery] },
    { ...accepted, amendments: [first, { ...second, checkDefinitionId: 'R-014-F1' }, delivery] },
    { ...accepted, amendments: [{ findingId: 'F-architect', requirementIds: ['R-014'], sourceQuote: runtimeQuote,
      addition: '追加冲突判据。' }, delivery] },
    { ...accepted, unresolvedFindings: [{ ...pending, findingId: 'forged' }] },
  ]) {
    reply = invalid;
    await assert.rejects(models.repairChecklist(request), { code: 'meeting_model_invalid_output' });
  }
});

test('checklist reviewers can identify only checks referenced by the reviewed stage rules', async () => {
  const checklist = [{ id: 'integration', rules: [{ requirementId: 'R-014', checkDefinitionIds: ['R-014-B1'] }] },
    { id: 'delivery', rules: [{ requirementId: 'R-014', checkDefinitionIds: ['R-014-B2'] }] }];
  const rule = { stageId: 'integration', definitionField: 'rules', checkDefinitionIds: ['R-014-B1'], location: '启动判据',
    impact: '测试记录与实际启动输出的索引冲突。', condition: 'R-014-B1 只核对同一提交的实际启动输出。', blocking: true };
  let finding = rule;
  const models = createSpecificationMeetingModels({
    resolve: () => ({ baseUrl: 'http://127.0.0.1:9999', model: 'checklist-review-targets' }),
    fetchImpl: async () => new Response(JSON.stringify(upstreamEnvelope({ findings: [finding], resolutions: [], evidence: '逐项核对。' }))),
  });
  const request = { nodeId: 'checklist', role: 'architect', artifactRevision: 'frozen-checklist', binding: {}, artifact: { checklist } };
  assert.deepEqual((await models.review(request)).findings, [rule]);
  for (const invalid of [{ checkDefinitionIds: ['R-014-B2'] }, { checkDefinitionIds: ['R-014-B1', 'R-014-B1'] },
    { definitionField: 'inputs' }]) {
    finding = { ...rule, ...invalid };
    await assert.rejects(models.review(request), { code: 'meeting_model_invalid_output' });
  }
});

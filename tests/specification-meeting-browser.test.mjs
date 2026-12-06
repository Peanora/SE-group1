import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';
import { currentMeeting, OfflineSpecificationRoles } from '../lib/specification-meeting.mjs';
import { reservationMeetingPlanner, reservationMeetingSource } from '../examples/specification-meeting.mjs';

const until = async check => { for (let i = 0; i < 1000; i++) { if (check()) return; await delay(10); } throw new Error('等待规格评审页面超时'); };
test('Edge新建手动规划：设计规格依次通过六节点、业务裁决、重审、联合确认与同版导出', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-meeting-browser-'));
  const roles = new OfflineSpecificationRoles();
  let releaseBaseline;
  let baselineRequested = false;
  const baseline = new Promise(resolve => { releaseBaseline = resolve; });
  const specificationMeetingExecutor = {
    propose: request => roles.propose(request),
    async review(request) {
      if (request.nodeId === 'baseline' && !baselineRequested) {
        baselineRequested = true;
        await baseline;
      }
      return roles.review(request);
    },
  };
  const app = await createApp({ dataDir: directory, stepDelayMs: 0, planner: reservationMeetingPlanner,
    specificationMeetingExecutor, specificationMeetingTimeoutMs: 15000 });
  let browser;
  t.after(async () => { releaseBaseline(); await browser?.close(); await app.close(); await rm(directory, { recursive: true, force: true }); });
  const project = await app.store.create({ name: '规格多 Agent 评审', source: { filename: 'reservation.md', content: reservationMeetingSource } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const output = path.resolve('output/specification-meeting-verification'); await mkdir(output, { recursive: true });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  await page.goto(origin);
  await page.locator('#start-run').click();
  await until(() => project.runs.at(-1)?.status === 'awaiting_spec');
  const run = project.runs.at(-1);
  assert.deepEqual(run.specReview, { required: true, currentRoundId: null, rounds: [] });
  assert.equal(baselineRequested, false);
  const base = `${origin}/api/projects/${project.id}/runs/${run.id}`;
  const bypass = await fetch(`${base}/action`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'approve_spec', revision: run.specRevision }),
  });
  assert.equal(bypass.status, 409);
  assert.equal(run.stages.find(stage => stage.id === 'architecture').attempt, 0);
  const module = page.locator('#specification-meeting-module');
  const summary = module.locator(':scope > summary');
  const panel = page.locator('#specification-meeting-host');
  const heading = panel.getByRole('heading', { name: '多 Agent 规格评审', exact: true });
  const discussion = panel.getByRole('region', { name: '同议题提案与交叉质疑' });
  const collaborationHeading = panel.locator('.sm-discussion h4');
  const graph = panel.locator('.sm-collab-canvas');
  const canvas = graph.locator('.task-graph-scroll[data-plan-canvas]');
  const card = id => canvas.locator(`.task-flow-card[data-collaboration-node="${id}"]`);
  const edge = (from, to) => canvas.locator(`[data-visual-from="${from}"][data-visual-to="${to}"]`);
  const designSpec = page.locator('[data-delivery-step="spec"]');
  const specApproval = page.locator('[data-delivery-step="spec-approval"]');
  await page.getByRole('tab', { name: '规格与计划', exact: true }).click();
  await heading.waitFor();
  await canvas.waitFor();
  assert.equal(await panel.locator('.sm-map, .sm-collab-rail').count(), 0);
  assert.notEqual(await designSpec.getAttribute('data-state'), 'done');
  await page.locator('#workflow-graph [data-stage="spec"]').getByText('待启动规格评审', { exact: true }).waitFor();
  await specApproval.getByText('等待规格评审', { exact: true }).waitFor();
  assert.equal(await page.locator('#approve-button').isDisabled(), true);
  await summary.click();
  await heading.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '处理规格', exact: true }).click();
  assert.equal(await heading.evaluate(node => document.activeElement === node), true);
  await designSpec.click();
  assert.equal(await collaborationHeading.evaluate(node => document.activeElement === node), true);
  const livePhase = card('baseline').getByText('等待本次响应', { exact: true });
  const restorePositions = graph.getByRole('button', { name: '恢复节点位置', exact: true });
  await page.getByRole('button', { name: '启动离线评审演示', exact: true }).click();
  try {
    await until(() => baselineRequested);
    await livePhase.waitFor();
    assert.equal(await card('baseline').getAttribute('data-gate-state'), 'checking');
    assert.equal(await panel.getByRole('button', { name: '继续离线评审', exact: true }).isDisabled(), true);
    await card('reviews').waitFor();
    const pendingCards = canvas.locator('.task-flow-card[data-collaboration-node^="proposal:"]');
    assert.equal(await pendingCards.count(), 6);
    assert.deepEqual(await pendingCards.evaluateAll(items => Array.from(new Set(items.map(item => item.dataset.gateState)))), ['waiting']);
    assert.equal(await canvas.locator('button[data-meeting="challenge"]').count(), 0);
    assert.equal(await card('reviews').getAttribute('data-gate-state'), 'waiting');
    await restorePositions.focus();
  } finally {
    releaseBaseline();
  }
  await page.getByRole('button', { name: '查看问题并裁决', exact: true }).waitFor();
  await designSpec.getByText('等待用户裁决', { exact: true }).waitFor();
  await card('route:human_decision').waitFor();
  assert.notEqual(await designSpec.getAttribute('data-state'), 'done');
  await livePhase.waitFor({ state: 'hidden' });
  assert.equal(await restorePositions.evaluate(node => document.activeElement === node), true);
  assert.equal(currentMeeting(run).status, 'awaiting_decision');
  assert.equal(await page.getByRole('button', { name: '确认规格与阶段清单并继续', exact: true }).isDisabled(), true);
  const planLink = `${origin}/?${new URLSearchParams({ project: project.id, run: run.id, view: 'plan' })}`;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${planLink}#specification-meeting-module`);
  await page.reload();
  await collaborationHeading.waitFor();
  assert.equal(await collaborationHeading.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    return element === document.activeElement && top > 0 && top < innerHeight;
  }), true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const topic = currentMeeting(run).discussion.topics.find(item => item.requirementId === 'R-CANCEL');
  await panel.getByRole('combobox', { name: '业务议题' }).selectOption(topic.id);
  await canvas.locator('.task-flow-surface .react-flow').waitFor();
  assert.ok(await canvas.locator('[data-phase-frame]').count() > 1);
  const proposalCards = canvas.locator('.task-flow-card[data-collaboration-node^="proposal:"]');
  assert.deepEqual(await proposalCards.evaluateAll(items => items.map(item => item.dataset.collaborationNode).sort()),
    topic.positions.map(position => `proposal:${position.seat}`).sort());
  for (const position of topic.positions) {
    const id = `proposal:${position.seat}`;
    await edge('baseline', id).waitFor({ state: 'attached' });
    await edge(id, 'reviews').waitFor({ state: 'attached' });
  }
  assert.equal(await card('route:human_decision').getAttribute('data-gate-state'), 'waiting');
  await card('route:human_decision').getByText(/待裁决/u).waitFor();
  await edge('decisions', 'route:human_decision').waitFor({ state: 'attached' });
  await edge('reviews', 'decisions').waitFor({ state: 'attached' });
  await edge('decisions', 'specification').waitFor({ state: 'attached' });
  assert.equal(await edge('route:human_decision', 'specification').count(), 0);
  assert.equal(await graph.locator('[data-task-canvas="in"],[data-task-canvas="out"],[data-task-canvas="fit"]').count(), 0);
  const baselineWidth = () => card('baseline').evaluate(node => node.getBoundingClientRect().width);
  const assertWheelScroll = async () => {
    await canvas.hover({ position: { x: 20, y: 55 } });
    await canvas.evaluate(element => { element.scrollTop = 0; });
    const width = await baselineWidth();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.querySelector('.sm-collab-canvas .task-graph-scroll').scrollTop > 0);
    assert.equal(await baselineWidth(), width);
  };
  await assertWheelScroll();
  const minimap = graph.locator('.task-navigator');
  await minimap.waitFor();
  assert.ok(await minimap.locator('.task-navigator-nodes rect').count() >= topic.positions.length);
  const receipt = topic.challenges.find(challenge => challenge.proposalSeat === 'business:R-CANCEL');
  assert.ok(receipt);
  const position = topic.positions.find(item => item.seat === receipt.proposalSeat);
  const proposalId = `proposal:${receipt.proposalSeat}`;
  const proposal = card(proposalId);
  const proposalEdge = edge(proposalId, 'reviews');
  assert.ok(await proposalEdge.evaluate(path => path.getTotalLength() > 0 && getComputedStyle(path).markerEnd !== 'none'));
  const motion = proposalEdge.locator('xpath=..').locator('.task-edge-motion');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.notEqual(await motion.evaluate(path => getComputedStyle(path).animationName), 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await motion.evaluate(path => getComputedStyle(path).animationName), 'none');
  const initialPath = await proposalEdge.getAttribute('d');
  await proposal.scrollIntoViewIfNeeded();
  const positionBeforeDrag = await proposal.boundingBox();
  assert.ok(positionBeforeDrag);
  const x = positionBeforeDrag.x + positionBeforeDrag.width / 2;
  const y = positionBeforeDrag.y + positionBeforeDrag.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 14, y + 12, { steps: 8 });
  await page.mouse.up();
  assert.notEqual(await proposalEdge.getAttribute('d'), initialPath);
  await restorePositions.click();
  assert.equal(await proposalEdge.getAttribute('d'), initialPath);
  assert.equal(run.specRevision, currentMeeting(run).binding.specRevision);
  const detail = canvas.locator('.task-expanded-slot [data-specification-detail]');
  const challenge = detail.locator(`button[data-meeting="challenge"][data-seat="${receipt.proposalSeat}"][data-reviewer="${receipt.role}"]`);
  const selection = detail.locator('.sm-collab-selection');
  await proposal.click();
  await detail.waitFor();
  assert.equal(await proposal.getAttribute('aria-expanded'), 'true');
  const challenges = topic.challenges.filter(item => item.proposalSeat === receipt.proposalSeat);
  assert.deepEqual(await detail.locator('button[data-meeting="challenge"]').evaluateAll(buttons => buttons.map(button => button.dataset.reviewer).sort()),
    challenges.map(item => item.role).sort());
  assert.ok((await selection.innerText()).includes(position.proposalRevision.slice(0, 10)));
  await challenge.press('Enter');
  assert.equal(await challenge.getAttribute('aria-pressed'), 'true');
  assert.equal(await proposal.getAttribute('aria-expanded'), 'true');
  assert.equal(await challenge.evaluate(node => document.activeElement === node), true);
  const selectedEvidence = await selection.innerText();
  assert.ok(selectedEvidence.includes(receipt.evidence));
  assert.ok(selectedEvidence.includes(receipt.artifactRevision.slice(0, 10)));
  const evidenceBody = detail.locator('.sm-canvas-detail-body');
  await evidenceBody.evaluate(element => { element.style.maxHeight = '48px'; element.scrollTop = 0; });
  await evidenceBody.hover();
  const evidenceNodeWidth = await baselineWidth();
  const canvasTop = await canvas.evaluate(element => element.scrollTop);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(() => document.querySelector('.sm-canvas-detail-body').scrollTop > 0);
  assert.equal(await baselineWidth(), evidenceNodeWidth);
  assert.equal(await canvas.evaluate(element => element.scrollTop), canvasTop);
  await evidenceBody.evaluate(element => { element.style.removeProperty('max-height'); });
  await panel.screenshot({ path: path.join(output, 'design-specification-collaboration.png'),
    style: '#toast, .skip-link, .topbar, #workspace-nav { visibility: hidden; }' });
  await discussion.screenshot({ path: path.join(output, 'collaboration-1440.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await discussion.evaluate(graph => document.documentElement.scrollWidth <= innerWidth + 1 &&
    graph.scrollWidth <= graph.clientWidth + 1), true);
  await assertWheelScroll();
  await discussion.screenshot({ path: path.join(output, 'collaboration-390.png'),
    style: '#toast, .skip-link, .topbar, #workspace-nav { visibility: hidden; }' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const selectedScrollTop = await canvas.evaluate(element => { element.scrollTop = 120; return element.scrollTop; });
  assert.ok(selectedScrollTop > 0);
  const mountedCanvas = await canvas.elementHandle();
  const assertSameCanvas = async () => {
    await canvas.waitFor();
    assert.equal(await canvas.evaluate((element, previous) => element === previous, mountedCanvas), true);
    assert.equal(await canvas.evaluate(element => element.scrollTop), selectedScrollTop);
    assert.equal(await proposal.getAttribute('aria-expanded'), 'true');
    assert.equal(await challenge.getAttribute('aria-pressed'), 'true');
  };
  const routing = panel.getByRole('button', { name: '问题分流', exact: true });
  const routingHeading = panel.getByRole('heading', { name: '由用户裁决', exact: true });
  await routing.click();
  await routingHeading.waitFor();
  assert.equal(await panel.locator('[data-route-kind="human_decision"] ul > li').count(), currentMeeting(run).issues.length);
  await assertSameCanvas();
  await routing.click();
  await routingHeading.waitFor({ state: 'hidden' });
  await assertSameCanvas();
  await page.getByRole('tab', { name: /任务编排/u }).click();
  await canvas.waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: '规格与计划', exact: true }).click();
  await assertSameCanvas();
  await page.locator('[data-delivery-step="source"]').click();
  await canvas.waitFor({ state: 'hidden' });
  await designSpec.click();
  await assertSameCanvas();
  assert.equal(await collaborationHeading.evaluate(element => element === document.activeElement), true);
  await mountedCanvas.dispose();
  const original = run.specRevision;
  const openDecisions = page.getByRole('button', { name: '查看问题并裁决', exact: true });
  await openDecisions.click();
  const choices = currentMeeting(run).issues;
  assert.equal(choices.length, 2);
  const decisionPanel = page.locator('#planning-issue-host');
  const decisionGroup = issue => decisionPanel.getByRole('group', { name: issue.question, exact: true });
  const option = (issue, label) => decisionGroup(issue).getByRole('radio', { name: label, exact: true });
  const saveDecision = decisionPanel.getByRole('button', { name: '保存草稿', exact: true });
  const submitDecisions = decisionPanel.locator('[data-issue-continue]');
  assert.equal(await decisionPanel.getByRole('textbox').count(), 0);
  assert.equal(await decisionPanel.getByRole('button', { name: '一键填入推荐', exact: true }).count(), 0);
  assert.equal(await submitDecisions.isDisabled(), true);
  for (const issue of choices) {
    const group = decisionGroup(issue);
    assert.equal(await group.locator('legend').count(), 1);
    assert.equal(await group.getByRole('radio').count(), 2);
    for (const value of issue.options) assert.equal(await option(issue, value).isChecked(), false);
  }
  const [first, second] = choices;
  const impact = decisionPanel.locator('details').filter({ hasText: first.impact });
  assert.equal(await impact.evaluate(node => node.open), false);
  await impact.locator('summary').click();
  assert.equal(await impact.evaluate(node => node.open), true);
  await impact.locator('summary').click();
  await option(first, first.options[0]).check();
  await option(first, first.options[1]).check();
  assert.equal(await option(first, first.options[0]).isChecked(), false);
  assert.equal(await submitDecisions.isDisabled(), true);

  const saveResponse = page.waitForResponse(response => response.url() === `${base}/action`
    && response.request().postDataJSON()?.action === 'answer_planning_issue');
  await saveDecision.click();
  assert.equal((await saveResponse).status(), 200);
  assert.deepEqual(run.planningIssueDraft.answers, { [first.id]: first.options[1] });
  assert.equal(run.specRevision, original);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await openDecisions.click();
  assert.equal(await option(first, first.options[1]).isChecked(), true);
  assert.equal(await option(second, second.options[0]).isChecked(), false);
  assert.equal(await submitDecisions.isDisabled(), true);
  assert.equal(await decisionPanel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  await option(second, second.options[0]).check();
  assert.equal(await submitDecisions.isEnabled(), true);
  await submitDecisions.click();
  await until(() => run.specRevision !== original);
  const expectedAnswers = { [first.id]: first.options[1], [second.id]: second.options[0] };
  const decisionHistory = run.clarificationHistory.find(entry => entry.kind === 'specification_meeting_decision');
  assert.deepEqual(Object.fromEntries(decisionHistory.answers.map(answer => [answer.id, answer.answer])), expectedAnswers);
  await card('reviews').getByText(/等待.*提案固定/u).waitFor();
  await page.getByRole('button', { name: '继续离线评审', exact: true }).click();
  await until(() => currentMeeting(run).status === 'awaiting_confirmation');
  assert.equal(run.stages.find(s => s.id === 'architecture').attempt, 0);
  const bundle = currentMeeting(run).bundleRevision;
  await page.reload();
  await page.getByRole('button', { name: '确认规格与阶段清单并继续', exact: true }).waitFor();
  const meeting = currentMeeting(run);
  assert.equal(meeting.bundleRevision, bundle);
  const handoff = panel.locator('.sm-round-handoff[data-round-handoff]');
  await handoff.waitFor();
  const revisionEvidence = await handoff.innerText();
  assert.ok(revisionEvidence.includes(original.slice(0, 10)));
  assert.ok(revisionEvidence.includes(run.specRevision.slice(0, 10)));
  await panel.getByRole('button', { name: '查看设计规格', exact: true }).waitFor();
  const confirmationPhase = card('confirmation');
  await confirmationPhase.getByText('待用户联合确认', { exact: true }).waitFor();
  const specPhase = card('specification');
  await specPhase.click();
  assert.equal(await specPhase.getAttribute('aria-expanded'), 'true');
  assert.equal(await specPhase.evaluate(node => document.activeElement === node), true);
  const specNode = meeting.nodes.find(node => node.id === 'specification');
  await panel.getByRole('heading', { name: specNode.title, exact: true }).waitFor();
  const selfTest = panel.locator('.sm-measure > div').filter({ hasText: '主责自测' });
  assert.equal(await selfTest.locator('dd').textContent(), '通过');
  await panel.getByText(specNode.selfTest.artifactRevision.slice(0, 10), { exact: true }).waitFor();
  const receipts = panel.getByRole('list', { name: '同版本 Review 回执', exact: true });
  assert.equal(await receipts.locator(':scope > li').count(), specNode.reviews.length);
  await panel.getByText('同版本产物、自测及角色 Review 证据', { exact: true }).click();
  const nodeRecord = panel.locator('[data-meeting-detail="node-record"] pre');
  assert.match(await nodeRecord.textContent(), new RegExp(specNode.selfTest.artifactRevision));
  assert.equal(await nodeRecord.isVisible(), true);

  await panel.getByRole('button', { name: '逐条评审', exact: true }).click();
  const featureRecords = panel.locator('[data-meeting-detail^="feature-"]');
  assert.equal(await featureRecords.count(), run.spec.requirements.length);
  assert.equal(await featureRecords.count(), meeting.featureReviews.length);
  for (const [index, definition] of meeting.featureReviews.entries()) {
    const record = featureRecords.nth(index);
    await record.locator('summary').click();
    assert.equal(await record.locator('summary').textContent(), definition.specClause);
    assert.equal(await record.getByText('业务行为', { exact: true }).first().isVisible(), true);
    assert.equal(await record.getByText('格式与规范', { exact: true }).first().isVisible(), true);
    assert.equal(await record.getByText(definition.rework, { exact: false }).isVisible(), true);
  }
  await panel.getByRole('button', { name: '阶段门禁', exact: true }).click();
  await panel.getByRole('heading', { name: '阶段验收与 Review 清单（定义，不代表已执行）', exact: true }).waitFor();
  const gateRecords = panel.locator('[data-meeting-detail^="gate-"]');
  assert.equal(await gateRecords.count(), meeting.checklist.length);
  for (const [index, stage] of meeting.checklist.entries()) {
    const record = gateRecords.nth(index);
    await record.locator('summary').click();
    assert.equal(await record.locator('summary').textContent(), stage.title);
    assert.equal(await record.getByText(stage.requiredEvidence, { exact: false }).isVisible(), true);
    assert.equal(await record.getByText(stage.rework, { exact: false }).isVisible(), true);
  }
  await panel.getByRole('button', { name: '评审记录', exact: true }).click();
  assert.equal(await panel.locator('.sm-seats .sm-seat').count(), 6);
  await panel.screenshot({ path: path.join(output, 'review-map-1440.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await panel.evaluate(host => document.documentElement.scrollWidth <= innerWidth + 1 &&
    host.scrollWidth <= host.clientWidth + 1), true);
  await canvas.waitFor();
  await panel.screenshot({ path: path.join(output, 'review-map-390.png'),
    style: '.skip-link, .topbar, #workspace-nav { visibility: hidden; }' });
  const jointApproval = page.getByRole('button', { name: '确认规格与阶段清单并继续', exact: true });
  assert.equal(await designSpec.getAttribute('data-state'), 'done');
  assert.equal(run.stages.find(stage => stage.id === 'tasks').attempt, 0);
  await specApproval.getByText('待联合确认', { exact: true }).waitFor();
  await specApproval.click();
  assert.equal(await jointApproval.evaluate(node => document.activeElement === node), true);
  await panel.getByRole('button', { name: '前往联合确认', exact: true }).click();
  assert.equal(await jointApproval.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Enter');
  await until(() => run.status === 'awaiting_review');
  await summary.getByText('已联合确认', { exact: true }).waitFor();
  await canvas.waitFor();
  await specApproval.click();
  assert.equal(await heading.evaluate(node => document.activeElement === node), true);
  await page.getByRole('button', { name: '返回规格修订', exact: true }).click();
  await page.getByRole('heading', { name: '修订已确认规格', exact: true }).waitFor();
  const specDraft = page.locator('[data-review-field="spec.title"]');
  await specDraft.fill('未提交的规格标题');
  const openPlan = panel.getByRole('button', { name: '查看本版开发计划', exact: true });
  await openPlan.click();
  assert.equal(await page.locator('#review-heading').evaluate(node => document.activeElement === node), true);
  await page.getByRole('button', { name: '返回规格修订', exact: true }).click();
  assert.equal(await specDraft.inputValue(), '未提交的规格标题');
  await openPlan.click();
  await page.getByRole('button', { name: '确认计划并导出', exact: true }).click();
  await until(() => run.status === 'succeeded');
  assert.equal(currentMeeting(run).confirmation.bundleRevision, bundle);
  assert.equal(run.approvals.spec.meetingRevision, bundle);
  await page.getByText('本版规格与阶段清单已联合确认', { exact: true }).waitFor();
  await confirmationPhase.getByText('已联合确认', { exact: true }).waitFor();
  const minutes = await (await fetch(`${base}/artifacts/spec-review-minutes.json`)).json();
  const checklist = await (await fetch(`${base}/artifacts/stage-review-checklist.json`)).json();
  assert.equal(minutes.rounds.length, 2); assert.equal(checklist.bundleRevision, bundle);
  assert.deepEqual(Object.fromEntries(minutes.rounds[0].issues.map(issue => [issue.id, issue.resolution.answer])), expectedAnswers);
  assert.equal(checklist.confirmation.bundleRevision, bundle); assert.equal(checklist.definitionOnly, true);
  const zip = await fetch(`${base}/download`); assert.equal(zip.status, 200);
  assert.ok(Buffer.from(await zip.arrayBuffer()).includes(Buffer.from('spec-review-minutes.json')));
  await page.screenshot({ path: path.join(output, 'mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.screenshot({ path: path.join(output, 'desktop.png'), fullPage: true });
  await openPlan.click();
  await page.locator('[data-artifact="task.md"][aria-pressed="true"]').waitFor();

  const existingProject = await app.store.create({ name: '已有规格但无会议记录', source: { filename: 'reservation.md', content: reservationMeetingSource } });
  const existingRun = await app.orchestrator.createRun(existingProject.id);
  await until(() => existingRun.status === 'awaiting_spec');
  await app.orchestrator.action(existingProject.id, existingRun.id, { action: 'approve_spec', revision: existingRun.specRevision });
  await until(() => existingRun.status === 'awaiting_review');
  await page.goto(`${origin}/?${new URLSearchParams({ project: existingProject.id, run: existingRun.id, view: 'plan' })}#specification-meeting-module`);
  await panel.getByText('本次运行未进行多 Agent 评审。', { exact: true }).waitFor();
  assert.equal(await canvas.count(), 0);
  assert.equal(await panel.locator('[data-meeting="start"], [data-meeting="continue"]').count(), 0);
  assert.equal(existingRun.specReview, undefined);
  assert.deepEqual(errors, []);
});

const resourceQuote = '申请者可以查看其所属业务组的可预约资源。';
const availabilityQuote = '资源列表中的可预约状态应随所属组停用更新。';
const optionalQuote = '是否通过邮件通知申请者。';
const scopedSource = ['# 首版需求', resourceQuote, availabilityQuote, '', '## 待确认事项', optionalQuote].join('\n');
const scopedSpec = {
  title: '可预约资源列表', summary: resourceQuote, goals: [], roles: ['申请者'], constraints: [],
  assumptions: [], questions: [], acceptanceScenarios: [], stack: { frontend: 'HTML', backend: 'Node.js', storage: 'SQLite' },
  requirements: [{ title: '查看可预约资源', description: resourceQuote + availabilityQuote, sourceQuote: resourceQuote + "\n" + availabilityQuote,
    acceptance: ['申请者能看到所属业务组的可预约资源。', '组停用后，相关资源的可预约状态同步更新。'] }],
};
const scopedEngineering = {
  version: 1, title: '资源列表工程', summary: '实现首版可预约资源列表',
  entities: [{ id: 'RESOURCE', name: '资源', fields: [{ name: 'id', type: 'string', required: true }], constraints: [] }],
  routes: [{ id: 'LIST', method: 'GET', path: '/api/resources', roles: ['ROLE-001'], request: '无',
    response: '显示可预约资源', errors: [{ status: 401, reason: '未登录' }], requirementIds: ['R-001'] }],
  views: [{ id: 'HOME', path: '/', title: '资源列表', requirementIds: ['R-001'], selectors: [{ testId: 'resources', role: 'list' }] }],
  tasks: [{ id: 'RESOURCE-LIST', title: '资源列表', description: '实现可预约资源列表', requirementIds: ['R-001'], dependsOn: [],
    writePaths: ['src/app.mjs'], inputs: ['确认规格'], outputs: ['资源接口和页面'], acceptance: ['展示可预约资源。'] }],
};
const firstCoreIssue = {
  topic: '所属组范围', requirementIds: ['R-001'], question: '申请者同时属于多个业务组时，应显示哪个范围？',
  options: ['只显示当前选择的所属业务组', '显示申请者所属的所有业务组'],
  impact: '决定申请者可查看的实际数据范围。', sourceQuote: resourceQuote, blocking: true,
};
const emailIssue = {
  topic: '邮件通知', requirementIds: ['R-001'], question: '创建资源时是否发送邮件通知？',
  options: ['默认发送邮件', '不发送邮件'], impact: '涉及一项待确认的额外功能。', sourceQuote: optionalQuote, blocking: true,
};
const secondCoreIssue = {
  topic: '停用组可预约状态', requirementIds: ['R-001'], question: '所属业务组停用时，已有资源记录如何显示？',
  options: ['保留记录并显示不可预约', '列表隐藏停用组的资源'], impact: '影响已承诺的停用状态展示验收。',
  sourceQuote: availabilityQuote, blocking: true,
};

const listen = server => new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
});

for (const { name, askFirst, secondCore } of [
  { name: '未承诺扩展无需回答，首版规格、工程规划与导出可继续', askFirst: false, secondCore: false },
  { name: '回覆一次核心问题后，新增可选扩展无法打开第二轮问答', askFirst: true, secondCore: false },
  { name: '用完一轮人工裁决后，新增核心阻塞保留且没有第二轮问答', askFirst: true, secondCore: true },
]) test(`Edge 仅明确范围 · ${name}`, { timeout: 60000 }, async t => {
  const recheckChecklist = false;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-scope-browser-'));
  const upstreamErrors = [];
  let issuedSecondFinding = false, issuedChecklistFinding = false;
  const upstream = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/chat/completions');
      const input = JSON.parse(await Array.fromAsync(request).then(chunks => Buffer.concat(chunks)));
      const context = JSON.parse(input.messages[1].content);
      let reply;
      if (typeof context.document === 'string') {
        reply = askFirst ? scopedSpec : { ...scopedSpec, questions: [emailIssue.question], requirements: [
          ...scopedSpec.requirements, { title: '邮件通知', description: '创建资源后发送邮件。', sourceQuote: optionalQuote,
            acceptance: ['申请者收到邮件。'] },
        ] };
      }
      else if (context.spec && context.binding) reply = scopedEngineering;
      else if (context.requirements && context.role) {
        const issue = askFirst && !context.previousDecisions?.length ? firstCoreIssue : emailIssue;
        reply = { rules: context.requirements.map(row => ({
          requirementId: row.id, rule: row.description, exception: '拒绝未获授权的读取。', observable: row.acceptance,
        })), issues: context.role === 'business:R-001' ? [issue] : [], reservations: [] };
      } else if (context.artifact && context.role) {
        const firstCorePending = askFirst && !context.clarificationUsed && context.role === 'independent';
        const disputed = askFirst && context.clarificationUsed && context.role === 'independent'
          ? (secondCore ? secondCoreIssue : emailIssue) : null;
        issuedSecondFinding ||= Boolean(disputed);
        const chosen = firstCorePending ? firstCoreIssue : disputed;
        reply = { evidence: '已对照当前版本和条款中的可观察结果。', findings: chosen ? [{
          ...chosen, kind: 'human_decision', location: 'R-001', condition: '明确本条款中的处理方式。',
        }] : [], resolutions: context.obligations.map(item => ({
          id: item.id, resolved: true, evidence: '对照本版规则核实历史复核条件。',
        })) };
        if (recheckChecklist && context.stage === 'checklist' && context.role === 'architect' && !issuedChecklistFinding) {
          issuedChecklistFinding = true;
          reply.findings.push({ stageId: 'architecture', definitionField: 'requiredEvidence', blocking: true,
            location: '架构设计的证据定义', impact: '同版架构的输入与证据需要核对。', condition: '检查同版架构及模块映射。' });
        }
      } else throw new Error('模型夹具收到未知请求类型。');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 } }));
    } catch (error) {
      upstreamErrors.push(error.message);
      response.writeHead(500).end();
    }
  });
  let app, browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await new Promise(resolve => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const modelOrigin = await listen(upstream);
  app = await createApp({ dataDir: directory, stepDelayMs: 0, executionService: null,
    agentEnvironment: { LLM_BASE_URL: modelOrigin, LLM_MODEL: 'explicit-scope-fixture' } });
  const project = await app.store.create({ name: '首版可预约资源', source: { filename: 'scope.md', content: scopedSource } });
  const origin = await listen(app.server);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${origin}/?view=plan`);
  await page.locator('#mode-select').selectOption('model');
  await page.locator('#start-run').click();
  await until(() => project.runs.at(-1)?.status === 'awaiting_spec');
  const run = project.runs.at(-1);
  assert.equal(run.mode, 'model');
  assert.equal(run.specReview.required, true);
  assert.deepEqual(run.spec.requirements.map(row => row.id), ['R-001']);
  assert.equal(run.specQuestions.length, 0);
  const ask = page.getByRole('button', { name: '查看问题并裁决', exact: true });
  const decisionForm = page.locator('#planning-issue-host form');
  const answerHistory = () => run.clarificationHistory.filter(entry => entry.kind === 'specification_meeting_decision');
  await page.getByRole('button', { name: '启用本版模型评审', exact: true }).click();
  if (askFirst) {
    await ask.click();
    const question = decisionForm.getByRole('group', { name: firstCoreIssue.question, exact: true });
    assert.equal(await decisionForm.locator('fieldset').count(), 1);
    await question.getByRole('radio', { name: firstCoreIssue.options[0], exact: true }).check();
    await decisionForm.locator('[data-issue-continue]').click();
    await until(() => answerHistory().length === 1);
    await page.getByRole('button', { name: '继续模型评审', exact: true }).click();
  }

  const panel = page.locator('#specification-meeting-host');
  if (recheckChecklist) {
    const recheck = panel.getByRole('button', { name: '重新核对阶段清单', exact: true });
    const routing = panel.getByRole('button', { name: '问题分流', exact: true });
    const repair = panel.locator('[data-meeting="repair"], [data-meeting="revise-clause"]');
    await panel.getByText('评审发现阶段清单定义的问题，请由平台维护方核对标出的阶段和字段。', { exact: true }).waitFor();
    await routing.click();
    await panel.getByRole('heading', { name: '阶段清单需由平台修正', exact: true }).waitFor();
    assert.equal(await recheck.count(), 0);
    assert.equal(await repair.count(), 0);

    // Reproduce a persisted pre-upgrade rejection without using any user runs.
    const round = currentMeeting(run);
    const revision = run.specRevision;
    const checklist = round.nodes.find(node => node.id === 'checklist');
    const priorNodes = structuredClone(round.nodes.slice(0, round.nodes.indexOf(checklist)));
    for (const finding of [...checklist.blocking, ...checklist.reviews[0].findings, ...checklist.attempts[0].reviewReceipts[0].findings]) {
      delete finding.stageId;
      delete finding.definitionField;
    }
    const route = round.discussion.routes.find(item => item.nodeId === 'checklist');
    route.kind = 'review_required';
    delete route.stageId;
    delete route.definitionField;
    const originalAttempt = structuredClone(checklist.attempts[0]);
    const originalLimit = round.modelRequests.limit;
    const used = round.modelRequests.attempts.reduce((sum, attempt) => sum + (attempt.used ?? attempt.reserved), 0);
    round.modelRequests.limit = used + round.checklist.length + 3;
    await app.store.save(project);
    await page.reload();
    await panel.getByText('本版模型评审的剩余额度不足以核对阶段清单和联合确认材料。', { exact: true }).waitFor();
    assert.equal(await recheck.count(), 0);

    round.modelRequests.limit = originalLimit;
    await app.store.save(project);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await routing.click();
    await panel.getByRole('heading', { name: '阶段清单待复核', exact: true }).waitFor();
    assert.equal(await repair.count(), 0);
    assert.equal(await panel.evaluate(host => document.documentElement.scrollWidth <= innerWidth + 1 && host.scrollWidth <= host.clientWidth + 1), true);
    const actions = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/action')) actions.push(request.postDataJSON());
    });
    await recheck.focus();
    await page.keyboard.press('Enter');
    await panel.getByRole('button', { name: '前往联合确认', exact: true }).waitFor();
    const reopened = currentMeeting(run);
    assert.equal(reopened.id, round.id);
    assert.equal(run.specRevision, revision);
    assert.deepEqual(reopened.nodes.slice(0, priorNodes.length), priorNodes);
    assert.deepEqual(reopened.nodes.find(node => node.id === 'checklist').attempts[0], originalAttempt);
    assert.ok(actions.length > 0);
    assert.ok(actions.every(action => action.action === 'advance_spec_meeting' && action.revision === revision && action.roundId === round.id));
    assert.equal(run.stages.find(stage => stage.id === 'architecture').attempt, 0);
  }
  if (secondCore) {
    await until(() => currentMeeting(run)?.status === 'blocked');
    assert.ok(currentMeeting(run).clarificationLimitReached);
    await panel.getByText(/已提交一轮澄清.*补充明确规则/u).first().waitFor();
    assert.equal(run.stages.find(stage => stage.id === 'architecture').attempt, 0);
  } else {
    await panel.getByRole('button', { name: '前往联合确认', exact: true }).click();
    await page.getByRole('button', { name: '确认规格与阶段清单并继续', exact: true }).click();
    await page.getByRole('button', { name: '确认计划并导出', exact: true }).click();
    await until(() => run.status === 'succeeded');
    assert.ok(run.tasks.length > 0 && run.engineeringPlan);
    assert.deepEqual(run.spec.requirements.map(row => row.id), ['R-001']);
    assert.doesNotMatch(JSON.stringify(run.spec.requirements), /邮件/u);
    const download = page.waitForEvent('download');
    await page.locator('#download-bundle').click();
    assert.match((await download).suggestedFilename(), /\.zip$/u);
  }
  assert.equal(await ask.count(), 0);
  assert.equal(await decisionForm.isVisible(), false);
  assert.equal(answerHistory().length, askFirst ? 1 : 0);
  assert.equal(issuedSecondFinding, askFirst);
  assert.deepEqual(upstreamErrors, []);
  assert.deepEqual(pageErrors, []);
});


test('Edge shows saved stage checklist revisions and the reasons left open by each repair', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-checklist-receipt-browser-'));
  const app = await createApp({ dataDir: directory, stepDelayMs: 0, planner: reservationMeetingPlanner, executionService: null });
  let browser;
  t.after(async () => {
    await browser?.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const project = await app.store.create({ name: '阶段清单返工回执', source: { filename: 'reservation.md', content: reservationMeetingSource } });
  const run = await app.orchestrator.createRun(project.id);
  await until(() => run.status === 'awaiting_spec');
  await app.orchestrator.action(project.id, run.id, { action: 'start_spec_meeting', revision: run.specRevision, scenario: 'reservation' });
  const round = currentMeeting(run);
  const requirementId = run.spec.requirements[0].id;
  const checkDefinitionId = `${requirementId}-B1`;
  const firstVersion = 'a'.repeat(64);
  const secondVersion = 'b'.repeat(64);
  const thirdVersion = 'c'.repeat(64);
  const attempt = (status, artifactRevision, findingIds, extra = {}) => ({
    roundId: round.id, revision: run.specRevision, artifactRevision, status, findingIds, ...extra,
  });
  const revisionText = '以同一提交的启动输出为准 <img src=x onerror=alert(1)>';
  const unresolvedReason = '缺少对应启动日志 <b>需要补充</b>';
  round.checklist = [{ id: 'integration', title: '集成验证' }];
  round.checklistAmendments = [
    { stageId: 'integration', requirementIds: [requirementId], findingId: 'first', artifactRevision: firstVersion, addition: '历史补充保存在原回执中。' },
    { stageId: 'integration', requirementId, checkDefinitionId, findingIds: ['patched'], artifactRevision: secondVersion,
      previousCriterion: '核对文字说明。', replacement: revisionText },
  ];
  round.checklistRepairAttempts = [
    attempt('revised', firstVersion, ['first']),
    attempt('failed', secondVersion, ['patched'], { message: '历史修订校验失败。' }),
    attempt('revised', secondVersion, ['patched', 'pending'], { amendmentStart: 1, amendmentCount: 1,
      unresolvedFindings: [{ findingId: 'pending', stageId: 'integration', requirementId, checkDefinitionId, reason: unresolvedReason }] }),
  ];
  await app.store.save(project);
  const origin = await listen(app.server);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/?${new URLSearchParams({ project: project.id, run: run.id, view: 'plan' })}`);
  const section = page.getByRole('region', { name: '阶段清单返工记录', exact: true });
  await section.waitFor();
  const records = section.locator(':scope > details');
  const latest = records.nth(2);
  await latest.getByText('部分修改已保存', { exact: true }).waitFor();
  await latest.getByText(revisionText, { exact: false }).waitFor();
  assert.equal(await latest.getByText('核对文字说明。', { exact: false }).isVisible(), true);
  assert.equal(await latest.locator('img').count(), 0);
  const pending = latest.getByText('查看未解决意见（1）', { exact: true });
  await pending.focus();
  await page.keyboard.press('Enter');
  assert.equal(await pending.evaluate(element => element === document.activeElement), true);
  await latest.getByText(unresolvedReason, { exact: true }).waitFor();
  assert.equal(await latest.locator('b').count(), 0);
  await records.nth(1).locator(':scope > summary').click();
  await records.nth(1).getByText('历史修订校验失败。', { exact: true }).waitFor();
  assert.equal(await records.nth(1).getByRole('list', { name: '已保存的清单修改' }).count(), 0);
  await records.nth(0).locator(':scope > summary').click();
  await records.nth(0).getByText('历史补充保存在原回执中。', { exact: false }).waitFor();

  const checklist = round.nodes.find(node => node.id === 'checklist');
  checklist.status = 'rejected';
  checklist.selfTest = { artifactRevision: thirdVersion };
  checklist.blocking = [{ stageId: 'integration', location: '启动记录', condition: '必须绑定已验证的集成提交。' }];
  round.checklistRepairAttempts.push(attempt('no_change', thirdVersion, ['third'], { message: '本次返工未生成补充。', unresolvedFindings: [] }));
  await app.store.save(project);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const stopped = records.nth(3);
  await stopped.getByText('未返回修改', { exact: true }).waitFor();
  await stopped.getByText('本次返工未生成补充。', { exact: true }).waitFor();
  await stopped.getByText('查看未解决意见（1）', { exact: true }).click();
  await stopped.getByText('启动记录', { exact: true }).waitFor();
  await stopped.getByText('必须绑定已验证的集成提交。', { exact: true }).waitFor();
  assert.equal(await section.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.deepEqual(errors, []);
});

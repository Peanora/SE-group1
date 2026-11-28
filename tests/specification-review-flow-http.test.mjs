import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { currentMeeting, OfflineSpecificationRoles } from '../lib/specification-meeting.mjs';
import { reservationMeetingPlanner, reservationMeetingSource } from '../examples/specification-meeting.mjs';

async function fixture(t, { question } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'spec-review-flow-'));
  const roles = new OfflineSpecificationRoles();
  const calls = { review: 0, architecture: 0, tasks: 0, model: 0 };
  const planner = { ...reservationMeetingPlanner,
    analyzeRequirements(...args) {
      const spec = reservationMeetingPlanner.analyzeRequirements(...args);
      return question ? { ...spec, questions: [question] } : spec;
    },
    renderArchitecture(...args) {
      calls.architecture++;
      return reservationMeetingPlanner.renderArchitecture(...args);
    },
    generateTasks(...args) {
      calls.tasks++;
      return reservationMeetingPlanner.generateTasks(...args);
    },
  };
  let app, origin;
  const open = async () => {
    await app?.close();
    app = await createApp({ dataDir: directory, stepDelayMs: 0, planner, teamEnabled: false, executionService: null,
      agentEnvironment: { LLM_BASE_URL: 'https://model.invalid/v1', LLM_MODEL: 'specification-flow-fixture', LLM_API_KEY: 'synthetic-review-fixture-only' },
      specificationMeetingModelFetch: async () => {
        calls.model++;
        throw new Error('评审设置不可自动派发模型请求');
      },
      specificationMeetingExecutor: {
        propose: input => { calls.review++; return roles.propose(input); },
        review: input => { calls.review++; return roles.review(input); },
      },
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${app.server.address().port}`;
  };
  t.after(async () => { await app?.close(); await rm(directory, { recursive: true, force: true }); });
  await open();

  async function request(resource, payload, status = 200) {
    const response = await fetch(origin + resource, payload === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body.error ?? body.run?.status));
    return body;
  }

  const { project } = await request('/api/projects', { name: '预约规格流程', filename: 'reservation.md', content: reservationMeetingSource }, 201);
  const runs = `/api/projects/${project.id}/runs`;
  const read = async id => (await request(`${runs}/${id}`)).run;
  async function waitFor(id, status) {
    for (let attempt = 0; attempt < 500; attempt++) {
      const run = await read(id);
      if (run.status === status) return run;
      assert.notEqual(run.status, 'failed', JSON.stringify(run.stages));
      await delay(10);
    }
    assert.fail(`等待运行进入 ${status} 超时`);
  }

  return { calls, open, read, waitFor,
    createRun: async options => (await request(runs, { mode: 'local', ...options }, 201)).run,
    action: (id, payload, status) => request(`${runs}/${id}/action`, payload, status),
  };
}

test('必审运行持久阻拦普通确认，裁决后仅当前规格和联合包能放行工程规划', async t => {
  const f = await fixture(t);
  const created = await f.createRun({ specificationReview: 'required' });
  const { id } = created;
  const emptyReview = { required: true, currentRoundId: null, rounds: [] };
  assert.deepEqual(created.specReview, emptyReview);
  await f.waitFor(id, 'awaiting_spec');
  await f.open();
  let run = await f.read(id);
  assert.equal(run.status, 'awaiting_spec');
  assert.deepEqual(run.specReview, emptyReview);
  const originalRevision = run.specRevision;
  const approve = (revision, meetingRevision, status) => f.action(id, {
    action: 'approve_spec', revision, ...(meetingRevision ? { meetingRevision } : {}),
  }, status);
  await approve(originalRevision, undefined, 409);
  await approve(originalRevision, '0'.repeat(64), 409);
  assert.deepEqual(f.calls, { review: 0, architecture: 0, tasks: 0, model: 0 });

  const started = await f.action(id, { action: 'start_spec_meeting', revision: originalRevision, scenario: 'reservation' });
  run = started.run;
  const originalRound = currentMeeting(run);
  assert.deepEqual(f.calls, { review: 0, architecture: 0, tasks: 0, model: 0 });
  await approve(originalRevision, undefined, 409);

  async function advanceTo(checkpoint) {
    for (let attempt = 0; attempt < 6 && currentMeeting(run).status === 'in_progress'; attempt++) {
      ({ run } = await f.action(id, { action: 'advance_spec_meeting', revision: run.specRevision, roundId: currentMeeting(run).id }));
    }
    assert.equal(currentMeeting(run).status, checkpoint);
  }

  await advanceTo('awaiting_decision');
  const answers = Object.fromEntries(currentMeeting(run).issues.filter(issue => issue.blocking).map(issue => [issue.id, issue.options[0]]));
  assert.ok(Object.keys(answers).length > 0);
  ({ run } = await f.action(id, { action: 'answer_planning_issue', issueId: run.planningIssue.id, answers, continue: true }));
  assert.notEqual(run.specRevision, originalRevision);
  assert.notEqual(currentMeeting(run).id, originalRound.id);
  assert.equal(run.specReview.rounds[0].status, 'superseded');
  await f.action(id, { action: 'advance_spec_meeting', revision: originalRevision, roundId: originalRound.id }, 409);
  await advanceTo('awaiting_confirmation');

  const adjudicatedRound = currentMeeting(run);
  assert.ok(adjudicatedRound.bundleRevision);
  await approve(originalRevision, adjudicatedRound.bundleRevision, 409);

  const adjudicatedSpec = structuredClone(run.spec);
  const revisedSpec = { ...run.spec, summary: `${run.spec.summary} 本轮补充核对预约记录。` };
  ({ run } = await f.action(id, { action: 'revise_spec', revision: run.specRevision, spec: revisedSpec }));
  assert.notEqual(run.specRevision, adjudicatedRound.binding.specRevision);
  const rollback = await f.action(id, { action: 'use_platform_defaults', revision: run.specRevision, spec: adjudicatedSpec }, 409);
  assert.match(rollback.error, /不能恢复为旧规格版本/u);
  await approve(run.specRevision, adjudicatedRound.bundleRevision, 409);
  ({ run } = await f.action(id, { action: 'start_spec_meeting', revision: run.specRevision, scenario: 'reservation' }));
  await advanceTo('awaiting_confirmation');
  const round = currentMeeting(run);
  assert.notEqual(round.bundleRevision, adjudicatedRound.bundleRevision);
  await approve(run.specRevision, adjudicatedRound.bundleRevision, 409);
  run = await f.read(id);
  assert.equal(run.status, 'awaiting_spec');
  assert.equal(run.approvals.spec, null);
  assert.ok(run.stages.filter(stage => ['architecture', 'tasks'].includes(stage.id)).every(stage => stage.attempt === 0));
  assert.ok(f.calls.review > 0);
  assert.equal(f.calls.model, 0);
  assert.equal(f.calls.architecture, 0);
  assert.equal(f.calls.tasks, 0);

  await approve(run.specRevision, round.bundleRevision, 200);
  run = await f.waitFor(id, 'awaiting_review');
  assert.equal(run.approvals.spec.meetingRevision, round.bundleRevision);
  assert.equal(f.calls.architecture, 1);
  assert.equal(f.calls.tasks, 1);
});

test('阻塞澄清完成前不可开启规格评审，省略必审设置的运行沿用原审批', async t => {
  const f = await fixture(t, { question: '哪些用户可以取消预约？' });
  const legacy = await f.createRun({});
  let run = await f.waitFor(legacy.id, 'awaiting_spec');
  assert.equal(run.specReview, undefined);
  const answers = { [run.specQuestions[0].id]: '预约本人可以取消。' };
  ({ run } = await f.action(run.id, { action: 'revise_spec', revision: run.specRevision, answers }));
  await f.action(run.id, { action: 'approve_spec', revision: run.specRevision });
  run = await f.waitFor(run.id, 'awaiting_review');
  await f.action(run.id, { action: 'approve_plan', revision: run.planRevision, specRevision: run.specRevision });
  await f.waitFor(run.id, 'succeeded');

  const required = await f.createRun({ specificationReview: 'required' });
  run = await f.waitFor(required.id, 'awaiting_spec');
  assert.equal(run.specQuestions[0].blocking, true);
  for (const scenario of ['reservation', 'model_review']) {
    const { error } = await f.action(run.id, { action: 'start_spec_meeting', revision: run.specRevision, scenario }, 409);
    assert.match(error, /待澄清/u);
  }
  assert.deepEqual((await f.read(run.id)).specReview, { required: true, currentRoundId: null, rounds: [] });
  assert.equal(f.calls.review, 0);
  assert.equal(f.calls.model, 0);
  ({ run } = await f.action(run.id, { action: 'revise_spec', revision: run.specRevision, answers }));
  const started = await f.action(run.id, { action: 'start_spec_meeting', revision: run.specRevision, scenario: 'model_review' });
  assert.equal(currentMeeting(started.run).kind, 'model_review');
  assert.deepEqual(currentMeeting(started.run).modelRequests.attempts, []);
  await f.action(run.id, { action: 'reject_spec', revision: run.specRevision, feedback: '需要先修订预约取消说明。' });
  const rejected = await f.action(run.id, { action: 'advance_spec_meeting', revision: run.specRevision, roundId: currentMeeting(started.run).id }, 409);
  assert.match(rejected.error, /规格已退回/u);
  assert.deepEqual(currentMeeting(await f.read(run.id)).modelRequests.attempts, []);
  assert.equal(f.calls.model, 0);
});

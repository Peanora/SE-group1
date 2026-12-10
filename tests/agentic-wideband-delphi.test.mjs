import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WIDEBAND_SPREAD_THRESHOLD,
  computeSpread,
  generatePmTaskPlan,
  median,
  runWidebandDelphi,
} from '../lib/agentic/planning.mjs';
import { buildWidebandDelphiMessages } from '../lib/agentic/prompts/planning.mjs';

const metrics = (modelCalls, codingRounds = [2, 3, 4], changedLoc = [50, 100, 150]) => ({
  modelCalls: { optimistic: modelCalls[0], mostLikely: modelCalls[1], pessimistic: modelCalls[2] },
  codingRounds: { optimistic: codingRounds[0], mostLikely: codingRounds[1], pessimistic: codingRounds[2] },
  changedLoc: { optimistic: changedLoc[0], mostLikely: changedLoc[1], pessimistic: changedLoc[2] },
});

function mockLlm(calls) {
  return {
    async chat({ purpose }) {
      calls.push(purpose);
      const match = /wideband_delphi_round(\d+)_(estimator-\d)/u.exec(purpose || '');
      assert.ok(match, `unexpected purpose: ${purpose}`);
      const round = Number(match[1]);
      const seat = match[2];

      if (round === 1) {
        const bySeat = {
          'estimator-1': metrics([4, 8, 12], [2, 3, 4], [50, 100, 150]),
          'estimator-2': metrics([6, 10, 14], [2, 3, 4], [50, 100, 150]),
          'estimator-3': metrics([10, 14, 18], [3, 4, 5], [60, 120, 180]),
        };
        return {
          content: JSON.stringify({
            estimates: [
              { taskId: 'TASK-001', metrics: bySeat[seat] },
              { taskId: 'TASK-002', metrics: metrics([4, 8, 12]) },
            ],
          }),
          receipt: { model: 'mock' },
        };
      }

      const bySeatRound2 = {
        'estimator-1': metrics([6, 10, 14], [2, 3, 4], [50, 100, 150]),
        'estimator-2': metrics([6, 11, 16], [2, 3, 4], [50, 100, 150]),
        'estimator-3': metrics([8, 12, 16], [3, 4, 5], [60, 120, 180]),
      };
      return {
        content: JSON.stringify({
          estimates: [{ taskId: 'TASK-001', metrics: bySeatRound2[seat] }],
        }),
        receipt: { model: 'mock' },
      };
    },
  };
}

test('computeSpread follows the leader-confirmed formula', () => {
  assert.equal(WIDEBAND_SPREAD_THRESHOLD, 0.5);
  assert.equal(computeSpread([4, 8, 12]), 1);
  assert.equal(computeSpread([0, 0, 0]), 0);
  assert.equal(computeSpread([0, 0, 5]), Infinity);
  assert.equal(median([12, 4, 8]), 8);
});

test('runWidebandDelphi triggers round 2 only for high-spread tasks and keeps both rounds', async () => {
  const calls = [];
  const result = await runWidebandDelphi({
    tasks: [
      { id: 'TASK-001', title: '差异大的任务' },
      { id: 'TASK-002', title: '差异小的任务' },
    ],
    spec: { title: 'D2 示例' },
    llm: mockLlm(calls),
  });

  assert.equal(result.source, 'wideband_delphi');
  assert.equal(result.threshold, 0.5);
  assert.deepEqual(result.summary.secondRoundTaskIds, ['TASK-001']);
  assert.equal(result.summary.llmCalls, 6);

  const byId = new Map(result.tasks.map(t => [t.taskId, t]));
  const high = byId.get('TASK-001');
  const low = byId.get('TASK-002');

  assert.equal(high.rounds.length, 2);
  assert.equal(high.rounds[0].seats.length, 3);
  assert.equal(high.rounds[0].spreads.modelCalls, 0.6);
  assert.equal(high.rounds[0].triggered, true);
  assert.deepEqual(high.rounds[0].triggers, ['modelCalls']);
  assert.equal(high.triggeredSecondRound, true);
  assert.equal(high.final.sourceRound, 2);
  assert.equal(high.final.medians.modelCalls, 11);
  assert.equal(high.final.metrics.modelCalls.expected, 11);
  assert.equal(high.final.metrics.modelCalls.source, 'delphi');

  assert.equal(low.rounds.length, 1);
  assert.equal(low.rounds[0].triggered, false);
  assert.equal(low.triggeredSecondRound, false);
  assert.equal(low.final.sourceRound, 1);
  assert.equal(low.final.medians.modelCalls, 8);
});

test('runWidebandDelphi marks estimates unavailable when no LLM is provided', async () => {
  const result = await runWidebandDelphi({ tasks: [{ id: 'TASK-001' }], spec: {}, llm: null });

  assert.equal(result.source, 'unavailable');
  assert.deepEqual(result.summary.secondRoundTaskIds, []);
  assert.equal(result.tasks[0].final.metrics.modelCalls.source, 'omitted');
  assert.equal(result.tasks[0].final.metrics.modelCalls.expected, undefined);
});

function pmPlanWithSeats() {
  const seatMetrics = metrics([6, 8, 10], [2, 3, 4], [50, 100, 150]);
  return JSON.stringify({
    architecture: { overview: 'D2 integrated' },
    tasks: [
      { id: 'TASK-001', title: 'A', description: 'A', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/a.mjs'] },
      { id: 'TASK-002', title: 'B', description: 'B', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], writePaths: ['src/b.mjs'] },
    ],
    delphi: {
      seats: ['estimator-1', 'estimator-2', 'estimator-3'].map(seat => ({
        seat,
        perspective: `${seat} perspective`,
        estimates: [
          { taskId: 'TASK-001', metrics: seatMetrics },
          { taskId: 'TASK-002', metrics: seatMetrics },
        ],
      })),
    },
  });
}

test('runWidebandDelphi returns unavailable when every seat call fails', async () => {
  const llm = {
    async chat() {
      throw new Error('model down');
    },
  };

  const result = await runWidebandDelphi({ tasks: [{ id: 'TASK-001', title: 'A' }], spec: {}, llm });

  assert.equal(result.source, 'unavailable');
  assert.equal(result.reason, 'all_seats_failed');
});

test('runWidebandDelphi does not swallow an aborted seat call', async () => {
  const llm = {
    async chat() {
      throw new Error('aborted by caller');
    },
  };

  await assert.rejects(
    () => runWidebandDelphi({ tasks: [{ id: 'TASK-001', title: 'A' }], spec: {}, llm, signal: { aborted: true } }),
    /aborted by caller/u,
  );
});

test('empty Delphi metrics use the English omitted enum', async () => {
  const result = await runWidebandDelphi({
    tasks: [{ id: 'TASK-001', title: 'A' }],
    spec: {},
    llm: {
      async chat() {
        throw new Error('should not be called');
      },
    },
    providedSeats: [{ seat: 'estimator-1', estimates: [] }],
    allowSeatCalls: false,
  });

  assert.equal(result.tasks[0].rounds[0].seats[0].metrics.modelCalls.source, 'omitted');
});

test('round 2 prompt carries the highest and lowest seat details', () => {
  const messages = buildWidebandDelphiMessages({
    round: 2,
    seat: 'estimator-1',
    tasks: [{ id: 'TASK-001', title: 'A' }],
    spec: {},
    spreadsById: { 'TASK-001': { modelCalls: 0.5 } },
    highestLowestById: {
      'TASK-001': { modelCalls: { highSeat: 'estimator-1', lowSeat: 'estimator-2', high: 12, low: 4 } },
    },
  });

  assert.match(messages[1].content, /estimator-1 \(12\)/u);
  assert.match(messages[1].content, /estimator-2 \(4\)/u);
  assert.match(messages[1].content, /Previous round highest \/ lowest seats/u);
});

test('generatePmTaskPlan keeps the two-seat median instead of recomputing one seat PERT', async () => {
  const content = JSON.stringify({
    architecture: { overview: 'two seats' },
    tasks: [
      { id: 'TASK-001', title: 'A', description: 'A', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/a.mjs'] },
      { id: 'TASK-002', title: 'B', description: 'B', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], writePaths: ['src/b.mjs'] },
    ],
    delphi: {
      seats: [
        {
          seat: 'estimator-1',
          estimates: [
            { taskId: 'TASK-001', metrics: metrics([2, 2, 2]) },
            { taskId: 'TASK-002', metrics: metrics([4, 8, 12]) },
          ],
        },
        {
          seat: 'estimator-2',
          estimates: [
            { taskId: 'TASK-001', metrics: metrics([2, 3, 4]) },
            { taskId: 'TASK-002', metrics: metrics([4, 8, 12]) },
          ],
        },
      ],
    },
  });
  const llm = {
    async chat() {
      return { content, receipt: { model: 'mock' } };
    },
  };
  const spec = {
    title: 'D2 median',
    persistenceRequired: false,
    requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }],
  };

  const plan = await generatePmTaskPlan({ llm, requirements: 'A', spec });

  assert.equal(plan.tasks[0].delphi.final.medians.modelCalls, 2.5);
  assert.equal(plan.tasks[0].estimate.metrics.modelCalls.expected, 2.5);
  assert.equal(plan.tasks[0].estimate.metrics.modelCalls.source, 'delphi');
});

test('generatePmTaskPlan consumes PM-embedded seats without extra estimator calls', async () => {
  const calls = [];
  const llm = {
    async chat({ purpose }) {
      calls.push(purpose);
      assert.equal(purpose, 'pm_task_plan');
      return { content: pmPlanWithSeats(), receipt: { model: 'mock' } };
    },
  };
  const spec = {
    title: 'D2 integrated',
    persistenceRequired: false,
    requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }],
  };

  const plan = await generatePmTaskPlan({ llm, requirements: 'A', spec });

  assert.deepEqual(calls, ['pm_task_plan']);
  assert.equal(plan.delphi.summary.llmCalls, 0);
  assert.deepEqual(plan.delphi.summary.providedSeatIds, ['estimator-1', 'estimator-2', 'estimator-3']);
  assert.deepEqual(plan.delphi.summary.secondRoundTaskIds, []);
  assert.equal(plan.tasks[0].delphi.final.sourceRound, 1);
  assert.equal(plan.tasks[0].delphi.final.medians.modelCalls, 8);
  assert.equal(plan.tasks[0].estimate.metrics.modelCalls.expected, 8);
  assert.equal(plan.tasks[0].estimate.metrics.modelCalls.source, 'delphi');
});

test('generatePmTaskPlan records unavailable delphi instead of spending extra calls when seats are missing', async () => {
  const calls = [];
  const llm = {
    async chat({ purpose }) {
      calls.push(purpose);
      return {
        content: JSON.stringify({
          architecture: { overview: 'D2 without seats' },
          tasks: [
            { id: 'TASK-001', title: 'A', description: 'A', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/a.mjs'] },
            { id: 'TASK-002', title: 'B', description: 'B', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], writePaths: ['src/b.mjs'] },
          ],
        }),
        receipt: { model: 'mock' },
      };
    },
  };
  const spec = {
    title: 'D2 without seats',
    persistenceRequired: false,
    requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }],
  };

  const plan = await generatePmTaskPlan({ llm, requirements: 'A', spec });

  assert.deepEqual(calls, ['pm_task_plan']);
  assert.equal(plan.delphi.source, 'unavailable');
  assert.equal(plan.delphi.reason, 'seats_not_provided');
  assert.equal(plan.delphi.summary.llmCalls, 0);
  assert.deepEqual(plan.tasks[0].delphi, { taskId: 'TASK-001', source: 'unavailable', reason: 'seats_not_provided' });
  assert.equal(plan.tasks[0].estimate.metrics.modelCalls.source, 'omitted');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeEstimateDeviation } from '../lib/agentic/schedule.mjs';

const task = (id, modelCalls, codingRounds = null, changedLoc = null) => ({
  id,
  title: id,
  estimate: {
    metrics: {
      modelCalls: modelCalls === null ? { source: 'omitted' } : { expected: modelCalls, source: 'provided' },
      codingRounds: codingRounds === null ? { source: 'omitted' } : { expected: codingRounds, source: 'provided' },
      changedLoc: changedLoc === null ? { source: 'omitted' } : { expected: changedLoc, source: 'provided' },
    },
  },
});

test('deviation rate is (actual - estimated) / estimated per task', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 4), task('TASK-002', 10)],
    actuals: {
      'TASK-001': { modelCalls: 6 },
      'TASK-002': { modelCalls: 8 },
    },
  });

  const byId = new Map(result.tasks.map(row => [row.taskId, row]));
  assert.equal(byId.get('TASK-001').metrics.modelCalls.deviationRate, 0.5);
  assert.equal(byId.get('TASK-001').metrics.modelCalls.absDeviationRate, 0.5);
  assert.equal(byId.get('TASK-002').metrics.modelCalls.deviationRate, -0.2);
  assert.equal(byId.get('TASK-002').metrics.modelCalls.absDeviationRate, 0.2);
});

test('mean absolute deviation and standard deviation use only measurable samples', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 4), task('TASK-002', 10), task('TASK-003', 5)],
    actuals: {
      'TASK-001': { modelCalls: 6 },
      'TASK-002': { modelCalls: 8 },
    },
  });

  const summary = result.summary.perMetric.modelCalls;
  assert.equal(summary.sampleCount, 2);
  assert.equal(summary.mae, 0.35);
  assert.equal(summary.stdDev, 0.35);
  assert.equal(summary.meanDeviation, 0.15);
  assert.equal(result.summary.sampleCount, 2);
  assert.equal(result.summary.mae, 0.35);
  assert.equal(result.summary.stdDev, 0.35);
});

test('missing estimates or actuals are reported as 未提供 instead of zero', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 4, 3), task('TASK-002', null, 2)],
    actuals: { 'TASK-001': { modelCalls: 5 } },
  });

  const byId = new Map(result.tasks.map(row => [row.taskId, row]));
  const missingActual = byId.get('TASK-001').metrics.codingRounds;
  assert.equal(missingActual.status, '未提供');
  assert.equal(missingActual.reason, 'actual_missing');
  assert.equal(missingActual.actual, null);
  assert.equal(missingActual.deviationRate, null);

  const missingEstimate = byId.get('TASK-002').metrics.modelCalls;
  assert.equal(missingEstimate.status, '未提供');
  assert.equal(missingEstimate.reason, 'estimate_missing');
  assert.equal(missingEstimate.estimated, null);

  assert.equal(result.summary.perMetric.codingRounds.sampleCount, 0);
  assert.equal(result.summary.perMetric.codingRounds.mae, null);
});

test('zero estimate does not divide by zero', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 0), task('TASK-002', 0)],
    actuals: { 'TASK-001': { modelCalls: 3 }, 'TASK-002': { modelCalls: 0 } },
  });

  const byId = new Map(result.tasks.map(row => [row.taskId, row]));
  assert.equal(byId.get('TASK-001').metrics.modelCalls.deviationRate, null);
  assert.equal(byId.get('TASK-001').metrics.modelCalls.reason, 'estimate_zero');
  assert.equal(byId.get('TASK-002').metrics.modelCalls.deviationRate, 0);
  assert.equal(result.summary.perMetric.modelCalls.sampleCount, 1);
});

test('actuals may be supplied as a Map and as raw metric values', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 2, 2, 100)],
    actuals: new Map([['TASK-001', { modelCalls: 3, codingRounds: 2, changedLoc: 150 }]]),
  });

  const metrics = result.tasks[0].metrics;
  assert.equal(metrics.modelCalls.deviationRate, 0.5);
  assert.equal(metrics.codingRounds.deviationRate, 0);
  assert.equal(metrics.changedLoc.deviationRate, 0.5);
  assert.equal(result.summary.perMetric.changedLoc.sampleCount, 1);
});

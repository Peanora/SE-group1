import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeEstimateDeviation } from '../lib/agentic/schedule.mjs';
import {
  appendEstimateDeviationHistory,
  formatCalibrationPromptSection,
  readEstimateDeviationHistory,
} from '../lib/agentic/estimate-history.mjs';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import { generatePmTaskPlan } from '../lib/agentic/planning.mjs';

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

const pastRun = (id, meanDeviation, mae, stdDev = 0, sampleCount = 2) => ({
  id,
  summary: {
    perMetric: {
      modelCalls: { sampleCount, mae, stdDev, meanDeviation },
    },
  },
});

test('跨运行累积：用历史偏差校正下一次估算', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 4)],
    actuals: { 'TASK-001': { modelCalls: 5 } },
    history: [pastRun('run-1', 0.2, 0.3), pastRun('run-2', 0.2, 0.3)],
  });

  const accumulated = result.history.perMetric.modelCalls;
  assert.equal(result.history.runCount, 2);
  assert.equal(accumulated.sampleCount, 4);
  assert.equal(accumulated.mae, 0.3);
  assert.equal(accumulated.meanDeviation, 0.2);
  assert.equal(accumulated.stdDev, 0);
  assert.equal(accumulated.suggestedMultiplier, 1.2);
  assert.equal(result.history.overall.suggestedMultiplier, 1.2);
});

test('没有历史时不编数：累积值与校正系数都是 null', () => {
  const result = computeEstimateDeviation({ tasks: [], actuals: {} });

  assert.equal(result.history.runCount, 0);
  assert.equal(result.history.perMetric.modelCalls.sampleCount, 0);
  assert.equal(result.history.perMetric.modelCalls.mae, null);
  assert.equal(result.history.perMetric.modelCalls.suggestedMultiplier, null);
  assert.equal(result.history.overall.mae, null);
});

test('坏的历史记录被跳过，历史只统计往期运行不含本次结果', () => {
  const result = computeEstimateDeviation({
    tasks: [task('TASK-001', 2)],
    actuals: { 'TASK-001': { modelCalls: 10 } },
    history: [
      null,
      {},
      { summary: null },
      { summary: { perMetric: { modelCalls: { sampleCount: 1, mae: null, meanDeviation: null } } } },
      pastRun('ok', -0.1, 0.1, 0, 1),
    ],
  });

  assert.equal(result.history.runCount, 1);
  assert.equal(result.history.perMetric.modelCalls.sampleCount, 1);
  assert.equal(result.history.perMetric.modelCalls.meanDeviation, -0.1);
  assert.equal(result.history.perMetric.modelCalls.suggestedMultiplier, 0.9);
  assert.equal(result.summary.perMetric.modelCalls.deviationRate ?? result.tasks[0].metrics.modelCalls.deviationRate, 4);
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

test('cross-run PIP history persists in isolated temp dir, skips zero-sample runs, and calibrates next PM prompt', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-d4-history-'));
  try {
    assert.deepEqual(await readEstimateDeviationHistory(tempDir), []);
    const skipped = await appendEstimateDeviationHistory(tempDir, {
      runId: 'run-empty',
      summary: computeEstimateDeviation({ tasks: [], actuals: {} }).summary,
    });
    assert.equal(skipped, false);

    const run1 = computeEstimateDeviation({
      tasks: [task('TASK-001', 4, 2, 100)],
      actuals: { 'TASK-001': { modelCalls: 6, codingRounds: 2, changedLoc: 120 } },
    });
    const saved = await appendEstimateDeviationHistory(tempDir, {
      runId: 'run-1',
      summary: run1.summary,
    });
    assert.equal(saved, true);

    const stored = await readEstimateDeviationHistory(tempDir);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].runId, 'run-1');

    const run2 = computeEstimateDeviation({
      tasks: [task('TASK-001', 5, 2, 110)],
      actuals: { 'TASK-001': { modelCalls: 5, codingRounds: 2, changedLoc: 110 } },
      history: stored,
    });
    assert.equal(run2.history.runCount, 1);
    assert.equal(run2.history.perMetric.modelCalls.suggestedMultiplier, 1.5);
    assert.equal(run2.history.perMetric.changedLoc.suggestedMultiplier, 1.2);

    const emptySection = formatCalibrationPromptSection({ runCount: 0, perMetric: {} });
    assert.equal(emptySection, '');

    const messages = buildPmPlanMessages({
      requirements: 'Build a note app',
      spec: { title: 'Note App', persistenceRequired: true, requirements: [{ id: 'REQ-001', title: 'Notes', description: 'CRUD notes' }] },
      estimateCalibration: run2.history,
    });
    assert.match(messages[1].content, /Historical Estimate Calibration/);
    assert.match(messages[1].content, /suggestedMultiplier=1\.5x/);

    const fastPlan = await generatePmTaskPlan({
      llm: null,
      requirements: 'Build a note app',
      spec: { title: 'Note App', persistenceRequired: false, requirements: [{ id: 'REQ-001', title: 'Notes', description: 'CRUD notes' }] },
      workflowTemplate: 'fast',
      estimateCalibration: run2.history,
    });
    assert.equal(fastPlan.calibration?.runCount, 1);
    assert.equal(fastPlan.calibration?.perMetric?.modelCalls?.suggestedMultiplier, 1.5);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

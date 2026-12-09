import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCpmSchedule,
  computePertMetrics,
  normalizeTaskEstimate,
  renderSchedulePlanMarkdown,
} from '../lib/agentic/schedule.mjs';

test('computeCpmSchedule solves A-H PDM network with exact ES/EF/LS/LF/TF/FF and unique critical path A->C->G->H', () => {
  // A-H Activity Network:
  // A(3), B(3, dep A), C(6, dep A), D(2, dep B), E(3, dep B), F(2, dep C), G(5, dep C,D), H(4, dep E,F,G)
  // Unique Critical Path: A(3) -> C(6) -> G(5) -> H(4) = 18
  const tasks = [
    { id: 'A', title: '需求分析', dependsOn: [], duration: 3 },
    { id: 'B', title: '前端原型', dependsOn: ['A'], duration: 3 },
    { id: 'C', title: '核心架构', dependsOn: ['A'], duration: 6 },
    { id: 'D', title: '接口联调', dependsOn: ['B'], duration: 2 },
    { id: 'E', title: '样式美化', dependsOn: ['B'], duration: 3 },
    { id: 'F', title: '文档编写', dependsOn: ['C'], duration: 2 },
    { id: 'G', title: '业务实现', dependsOn: ['C', 'D'], duration: 5 },
    { id: 'H', title: '系统集成', dependsOn: ['E', 'F', 'G'], duration: 4 },
  ];

  const schedule = computeCpmSchedule(tasks);
  assert.equal(schedule.totalExpectedHours, 18);
  assert.deepEqual(schedule.criticalPaths, [['A', 'C', 'G', 'H']]);
  assert.deepEqual(schedule.criticalTaskIds, ['A', 'C', 'G', 'H']);
  assert.deepEqual(schedule.criticalEdges, ['A->C', 'C->G', 'G->H']);

  const byId = new Map(schedule.tasks.map(t => [t.id, t]));
  const expected = {
    A: { es: 0, ef: 3, ls: 0, lf: 3, tf: 0, ff: 0, crit: true },
    B: { es: 3, ef: 6, ls: 4, lf: 7, tf: 1, ff: 0, crit: false },
    C: { es: 3, ef: 9, ls: 3, lf: 9, tf: 0, ff: 0, crit: true },
    D: { es: 6, ef: 8, ls: 7, lf: 9, tf: 1, ff: 1, crit: false },
    E: { es: 6, ef: 9, ls: 11, lf: 14, tf: 5, ff: 5, crit: false },
    F: { es: 9, ef: 11, ls: 12, lf: 14, tf: 3, ff: 3, crit: false },
    G: { es: 9, ef: 14, ls: 9, lf: 14, tf: 0, ff: 0, crit: true },
    H: { es: 14, ef: 18, ls: 14, lf: 18, tf: 0, ff: 0, crit: true },
  };
  for (const [id, exp] of Object.entries(expected)) {
    const node = byId.get(id);
    assert.equal(node.es, exp.es, `${id}.es`);
    assert.equal(node.ef, exp.ef, `${id}.ef`);
    assert.equal(node.ls, exp.ls, `${id}.ls`);
    assert.equal(node.lf, exp.lf, `${id}.lf`);
    assert.equal(node.totalFloat, exp.tf, `${id}.totalFloat`);
    assert.equal(node.freeFloat, exp.ff, `${id}.freeFloat`);
    assert.equal(node.isCritical, exp.crit, `${id}.isCritical`);
  }
});

test('computeCpmSchedule detects multiple parallel critical paths and computes exact PERT E & stdDev', () => {
  const est1 = normalizeTaskEstimate({ optimisticHours: 2, mostLikelyHours: 5, pessimisticHours: 14, storyPoints: 5 });
  const pert1 = computePertMetrics(est1);
  assert.equal(pert1.expectedHours, 6);
  assert.equal(pert1.stdDevHours, 2);

  const schedule = computeCpmSchedule([
    { id: 'T1', title: 'Base', dependsOn: [], estimate: { optimisticHours: 1, mostLikelyHours: 4, pessimisticHours: 7, storyPoints: 3 } }, // E=4, sd=1
    { id: 'T2', title: 'Branch A', dependsOn: ['T1'], estimate: { optimisticHours: 2, mostLikelyHours: 5, pessimisticHours: 14, storyPoints: 5 } }, // E=6, sd=2
    { id: 'T3', title: 'Branch B', dependsOn: ['T1'], estimate: { optimisticHours: 3, mostLikelyHours: 6, pessimisticHours: 9, storyPoints: 5 } }, // E=6, sd=1
    { id: 'T4', title: 'Merge', dependsOn: ['T2', 'T3'], estimate: { optimisticHours: 2, mostLikelyHours: 2, pessimisticHours: 2, storyPoints: 2 } }, // E=2, sd=0
  ]);

  assert.equal(schedule.totalExpectedHours, 12);
  assert.equal(schedule.totalStoryPoints, 15);
  assert.equal(schedule.criticalPaths.length, 2);
  assert.deepEqual(schedule.criticalPaths, [['T1', 'T2', 'T4'], ['T1', 'T3', 'T4']]);
  // Primary CP variance = 1^2 + 2^2 + 0^2 = 5 => sqrt(5) ≈ 2.24
  assert.equal(schedule.criticalPathStdDev, 2.24);
  assert.deepEqual(schedule.layers, [
    { layer: 0, taskIds: ['T1'] },
    { layer: 1, taskIds: ['T2', 'T3'] },
    { layer: 2, taskIds: ['T4'] },
  ]);

  const md = renderSchedulePlanMarkdown(schedule, { title: '多路径示例' });
  assert.match(md, /PERT/u);
  assert.match(md, /T1 → T2 → T4/u);
  assert.match(md, /文本甘特图/u);
  assert.match(md, /Legend:/u);
});

test('computeCpmSchedule rejects dependency cycles explicitly', () => {
  assert.throws(
    () => computeCpmSchedule([
      { id: 'A', dependsOn: ['B'], duration: 2 },
      { id: 'B', dependsOn: ['A'], duration: 3 },
    ]),
    /cycle/iu,
  );
  assert.throws(
    () => computeCpmSchedule([{ id: 'SELF', dependsOn: ['SELF'], duration: 1 }]),
    /cycle/iu,
  );
});

test('normalizeTaskEstimate keeps measurable three-point estimates for D1 dimensions', () => {
  const estimate = normalizeTaskEstimate({
    modelCalls: { optimistic: 4, mostLikely: 8, pessimistic: 12 },
    codingRounds: { optimistic: 2, mostLikely: 3, pessimistic: 4 },
    changedLoc: { optimistic: 50, mostLikely: 100, pessimistic: 150 },
  });

  assert.equal(estimate.metrics.modelCalls.source, 'provided');
  assert.equal(estimate.metrics.modelCalls.expected, 8);
  assert.equal(estimate.metrics.modelCalls.stdDev, 1.33);
  assert.equal(estimate.metrics.codingRounds.expected, 3);
  assert.equal(estimate.metrics.changedLoc.expected, 100);
  assert.equal(estimate.metrics.changedLoc.stdDev, 16.67);
});

test('normalizeTaskEstimate does not derive story points from human hours', () => {
  const estimate = normalizeTaskEstimate({
    optimisticHours: 1,
    mostLikelyHours: 2,
    pessimisticHours: 4,
  });

  assert.equal(estimate.storyPointsProvided, false);
  assert.equal(estimate.storyPoints, undefined);
  assert.equal(estimate.hoursSource, 'provided');
});

test('normalizeTaskEstimate treats null and empty metric values as missing, not zero', () => {
  const estimate = normalizeTaskEstimate({
    metrics: { modelCalls: { optimistic: '', mostLikely: '', pessimistic: '' } },
  });

  assert.equal(estimate.metrics.modelCalls.source, 'omitted');
  assert.equal(estimate.metrics.modelCalls.expected, undefined);
});

test('measurable totals report sample counts and missing dimensions as 未提供', () => {
  const schedule = computeCpmSchedule([{ id: 'T1', title: 'T1', duration: 1 }]);

  assert.equal(schedule.measurableSampleCounts.modelCalls, 0);
  const markdown = renderSchedulePlanMarkdown(schedule, { title: 'empty metrics' });
  assert.match(markdown, /模型调用次数 `未提供`/u);
  assert.doesNotMatch(markdown, /模型调用次数 `0 次`/u);
});

test('fallback human hours render as 未提供 instead of a fabricated fallback', () => {
  const schedule = computeCpmSchedule([{ id: 'T1', title: 'T1', duration: 3 }]);
  schedule.tasks[0].estimate.hoursSource = 'fallback';

  const markdown = renderSchedulePlanMarkdown(schedule, { title: 'fallback hours' });

  assert.doesNotMatch(markdown, /\(fallback\)/u);
  assert.match(markdown, /\| 未提供 \|/u);
});

test('renderSchedulePlanMarkdown reports measurable estimates and labels hours as reference', () => {
  const schedule = computeCpmSchedule([
    {
      id: 'T1',
      title: '可度量估算任务',
      estimate: {
        modelCalls: { optimistic: 4, mostLikely: 8, pessimistic: 12 },
        codingRounds: { optimistic: 2, mostLikely: 3, pessimistic: 4 },
        changedLoc: { optimistic: 50, mostLikely: 100, pessimistic: 150 },
        optimisticHours: 1,
        mostLikelyHours: 2,
        pessimisticHours: 4,
      },
    },
  ]);
  const markdown = renderSchedulePlanMarkdown(schedule, { title: 'D1 示例' });

  assert.match(markdown, /模型调用次数/u);
  assert.match(markdown, /编码轮次/u);
  assert.match(markdown, /改动行数/u);
  assert.match(markdown, /人工等价工时.*参考/u);
  assert.doesNotMatch(markdown, /故事点由工时换算/u);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceRiskRegister } from '../lib/agentic/risk.mjs';

const risk = (id, category, description, probability, impact) => ({ id, category, description, probability, impact });

const designRisks = () => [
  risk('RSK-001', 'process_definition', '需求理解偏差导致规格反复澄清', 0.35, 4),
  risk('RSK-002', '产品规模', '功能范围过大导致任务拆分失控', 0.2, 3),
];

test('planning → 每轮返工 → review 三个时间点各留一份快照', () => {
  const planning = advanceRiskRegister({ phase: 'planning', risks: designRisks(), at: '2026-12-09T10:00:00.000Z' });
  const rework = advanceRiskRegister({ previous: planning, phase: 'rework', reworkRounds: 1, at: '2026-12-09T10:05:00.000Z' });
  const review = advanceRiskRegister({ previous: rework, phase: 'review', reworkRounds: 1, at: '2026-12-09T10:10:00.000Z' });

  assert.deepEqual(review.snapshots.map(snapshot => snapshot.phase), ['planning', 'rework', 'review']);
  assert.equal(review.snapshots.length, 3);
  assert.equal(review.snapshots[0].risks.length, 2);
  assert.equal(review.phase, 'review');
  assert.equal(review.reworkRounds, 1);
});

test('同一返工轮次重复评估不重复上调（coding 与 acceptance 传相同轮次）', () => {
  const planning = advanceRiskRegister({ phase: 'planning', risks: designRisks() });
  const afterCoding = advanceRiskRegister({ previous: planning, phase: 'rework', reworkRounds: 3 });
  const afterAcceptance = advanceRiskRegister({ previous: afterCoding, phase: 'review', reworkRounds: 3 });

  const target = id => afterAcceptance.risks.find(item => item.id === id);
  assert.equal(target('RSK-001').probability, 0.5);
  assert.equal(afterAcceptance.adjustments.length, 0);
  assert.equal(afterAcceptance.summary.total, 2);
});

test('返工轮次递增时按轮差累加，封顶 0.95', () => {
  const planning = advanceRiskRegister({ phase: 'planning', risks: designRisks() });
  const round3 = advanceRiskRegister({ previous: planning, phase: 'rework', reworkRounds: 3 });
  const round5 = advanceRiskRegister({ previous: round3, phase: 'rework', reworkRounds: 5 });

  assert.equal(round3.risks.find(item => item.id === 'RSK-001').probability, 0.5);
  assert.equal(round5.risks.find(item => item.id === 'RSK-001').probability, 0.8);
  assert.equal(round5.risks.find(item => item.id === 'RSK-001').exposure, 3.2);

  const capped = advanceRiskRegister({ previous: round5, phase: 'rework', reworkRounds: 20 });
  assert.equal(capped.risks.find(item => item.id === 'RSK-001').probability, 0.95);
});

test('不显式传 risks 时沿用上次登记册，概率不被重置回初值', () => {
  const planning = advanceRiskRegister({ phase: 'planning', risks: designRisks() });
  const escalated = advanceRiskRegister({ previous: planning, phase: 'rework', reworkRounds: 3 });
  const review = advanceRiskRegister({ previous: escalated, phase: 'review', reworkRounds: 3 });

  assert.equal(review.risks.length, 2);
  assert.equal(review.risks.find(item => item.id === 'RSK-001').probability, 0.5);
});

test('设计评审没有产出风险时不补默认风险，快照照样留痕', () => {
  const planning = advanceRiskRegister({ phase: 'planning', risks: [] });
  const review = advanceRiskRegister({ previous: planning, phase: 'review' });

  assert.equal(planning.summary.total, 0);
  assert.equal(review.snapshots.length, 2);
  assert.deepEqual(review.snapshots[1].risks, []);
});

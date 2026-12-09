import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RISK_CATEGORIES,
  RISK_PHASES,
  RISK_STATES,
  UNCLASSIFIED_CATEGORY,
  applyReworkEscalation,
  evaluateRiskRegister,
  normalizeRiskCategory,
  normalizeRisks,
  transitionRiskState,
} from '../lib/agentic/risk.mjs';

const risk = (id, category, description, probability, impact) => ({ id, category, description, probability, impact });

test('风险分类固定为 PPT09 第 7 页的 7 类，key/中文/英文写法都能归一', () => {
  assert.equal(RISK_CATEGORIES.length, 7);
  assert.equal(normalizeRiskCategory('product_size'), 'product_size');
  assert.equal(normalizeRiskCategory('产品规模'), 'product_size');
  assert.equal(normalizeRiskCategory('Product size'), 'product_size');
  assert.equal(normalizeRiskCategory('人员才干及经验'), 'staff_size_and_experience');
  assert.equal(normalizeRiskCategory('technical'), UNCLASSIFIED_CATEGORY);
  assert.equal(normalizeRiskCategory(''), UNCLASSIFIED_CATEGORY);
});

test('缺失信息不补默认风险：空输入就是空登记册', () => {
  assert.deepEqual(normalizeRisks([]), []);
  const register = evaluateRiskRegister({ risks: [], phase: 'planning' });
  assert.equal(register.summary.total, 0);
  assert.equal(register.risks.length, 0);
  assert.equal(register.summary.unclassified, 0);
});

test('状态只能按 识别 → 监控 → 发生 → 关闭 前进', () => {
  assert.deepEqual(RISK_STATES, ['identified', 'monitoring', 'occurred', 'closed']);
  const initial = risk('RSK-001', 'process_definition', '需求理解偏差导致返工', 0.35, 4);
  const toMonitoring = transitionRiskState(initial, 'monitoring');
  assert.equal(toMonitoring.ok, true);
  assert.equal(toMonitoring.risk.state, 'monitoring');
  const backward = transitionRiskState(toMonitoring.risk, 'identified');
  assert.equal(backward.ok, false);
  assert.equal(backward.reason, 'backward_transition');
  assert.equal(backward.risk.state, 'monitoring');
  assert.equal(transitionRiskState(initial, 'done').reason, 'unknown_state');
});

test('D-6：返工 3 轮上调“需求理解偏差”概率、RE 重算、排序变化', () => {
  const risks = [
    risk('RSK-001', 'customer_characteristics', '需求理解偏差导致返工', 0.35, 4),
    risk('RSK-002', 'technology_to_be_built', '接口契约不一致', 0.5, 3),
    risk('RSK-003', 'development_environment', '构建环境不稳定', 0.4, 2),
  ];
  const before = evaluateRiskRegister({ risks, phase: 'planning', at: '2026-12-09T00:00:00Z', reworkRounds: 0 });
  assert.equal(before.risks[0].id, 'RSK-002');
  assert.equal(before.risks.find(item => item.id === 'RSK-001').exposure, 1.4);

  const after = evaluateRiskRegister({
    risks: before.risks,
    phase: 'rework',
    at: '2026-12-09T01:00:00Z',
    reworkRounds: 3,
  });
  const escalated = after.risks.find(item => item.id === 'RSK-001');
  assert.equal(escalated.probability, 0.5);
  assert.equal(escalated.exposure, 2);
  assert.equal(after.risks[0].id, 'RSK-001');
  assert.deepEqual(after.adjustments, [{ riskId: 'RSK-001', from: 0.35, to: 0.5, rounds: 3 }]);
  assert.equal(escalated.history.at(-1).reason, 'rework_rounds:3');
});

test('概率上调封顶 0.95，封顶后只给警告不重复加码', () => {
  const risks = [risk('RSK-010', 'process_definition', '需求理解偏差', 0.9, 5)];
  const escalated = applyReworkEscalation(risks, 10);
  assert.equal(escalated.risks[0].probability, 0.95);
  const capped = applyReworkEscalation(escalated.risks, 11);
  assert.equal(capped.adjustments.length, 0);
  assert.deepEqual(capped.warnings, ['probability_capped:RSK-010']);
});

test('找不到“需求理解偏差”风险时只警告，不新造风险', () => {
  const risks = [risk('RSK-020', 'technology_to_be_built', '技术方案未验证', 0.4, 3)];
  const result = applyReworkEscalation(risks, 4);
  assert.equal(result.risks.length, 1);
  assert.equal(result.risks[0].probability, 0.4);
  assert.deepEqual(result.warnings, ['no_matching_risk:需求理解偏差']);
});

test('D-7：planning / rework / review 三个时间点各留一份快照', () => {
  assert.deepEqual(RISK_PHASES, ['planning', 'rework', 'review']);
  const risks = [
    risk('RSK-001', 'customer_characteristics', '需求理解偏差', 0.3, 4),
    risk('RSK-002', 'staff_size_and_experience', 'bus factor 过高', 0.4, 5),
  ];
  const planning = evaluateRiskRegister({ risks, phase: 'planning', at: 't0' });
  const rework = evaluateRiskRegister({ risks: planning.risks, phase: 'rework', at: 't1', reworkRounds: 3, previous: planning });
  const review = evaluateRiskRegister({
    risks: rework.risks,
    phase: 'review',
    at: 't2',
    reworkRounds: 3,
    previous: rework,
    riskEvents: [{ riskId: 'RSK-002', state: 'monitoring', at: 't2' }],
  });
  assert.equal(review.snapshots.length, 3);
  assert.deepEqual(review.snapshots.map(item => item.phase), ['planning', 'rework', 'review']);
  assert.deepEqual(review.snapshots.map(item => item.at), ['t0', 't1', 't2']);
  assert.equal(review.risks.find(item => item.id === 'RSK-002').state, 'monitoring');
  assert.equal(review.risks.find(item => item.id === 'RSK-002').history.at(-1).at, 't2');
});

test('非法时间点直接报错，避免把评估结果记到错误阶段', () => {
  assert.throws(() => evaluateRiskRegister({ risks: [], phase: 'release' }), /未知的风险评估时间点/u);
});

test('概率缺失的风险保持 null，不按 0 计算 RE', () => {
  const risks = [{ id: 'RSK-030', category: 'product_size', description: '范围过大', impact: 4 }];
  const register = evaluateRiskRegister({ risks, phase: 'planning' });
  assert.equal(register.risks[0].probability, null);
  assert.equal(register.risks[0].exposure, null);
  assert.equal(register.summary.missingProbability, 1);
});

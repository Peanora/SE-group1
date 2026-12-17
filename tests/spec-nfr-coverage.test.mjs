import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRequirementCoverage as evaluate } from '../lib/agentic/requirement-coverage.mjs';

const text = '4. 不需要网页界面和数据库。';
const nfr = { id: 'NFR-003', requirement: '工具通过命令行独立运行，无需网页界面和数据库。' };

test('fast workflow matches spec NFR evidence without a PRD and reports its ID once', () => {
  for (const field of ['requirement', 'metric', 'testableClause']) {
    const spec = { nonFunctionalRequirements: [{ id: nfr.id, [field]: nfr.requirement }] };
    for (const prd of [null, spec]) {
      const result = evaluate(text, { spec, prd });
      assert.equal(result.coveredCount, 1);
      assert.deepEqual(result.clauses[0].matchedIds, [nfr.id]);
    }
  }
});

test('absent, unrelated and opposite spec NFRs cannot satisfy the exclusion', () => {
  for (const requirement of ['', '导出结果包含全部记录。', '需要网页界面和数据库。']) {
    const spec = { nonFunctionalRequirements: [{ id: nfr.id, requirement }] };
    assert.equal(evaluate(text, { spec }).uncoveredCount, 1);
  }
});

test('NFR evidence must preserve numeric constraints', () => {
  const spec = { nonFunctionalRequirements: [{ id: 'NFR-007', requirement: '批量导出必须在 35 秒内完成。' }] };
  const result = evaluate('批量导出必须在 18 秒内完成。', { spec });
  assert.equal(result.partialCount, 1);
  assert.ok(result.clauses[0].missingNumbers.length);
});

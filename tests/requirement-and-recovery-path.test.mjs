import test from 'node:test';
import assert from 'node:assert/strict';
import { captureRequirements, sourceRequirements } from '../lib/agentic/spec/intake.mjs';
import { normalizeSpec } from '../lib/agentic/planning.mjs';
import { normalizeDesignReviewOutput } from '../lib/agentic/design-review.mjs';
import { requiresBrowserChannel } from '../lib/agentic/nfr-matrix-verification.mjs';
import { defectSignature } from '../lib/agentic/nodes/acceptance.mjs';
import { buildBlockerEntries, recoveryDecision, recordDecision } from '../lib/agentic/workflow/recovery.mjs';

test('supplemental rules and original anchors keep their order and source in all paragraph styles', () => {
  for (const sep of ['\n\n', '\n', '\n- ', '\n1. ']) {
    const request = '# 借用台\nREQ-009 登记器材。' + sep + '归还后必须保留借用记录。\nREQ-012 导出明细。';
    const { prd, sourceSegments } = captureRequirements(request);
    assert.deepEqual(prd.inScope.map(r => r.originalReqId), ['REQ-009', undefined, 'REQ-012']);
    assert.match(prd.inScope[1].requirement, /归还后必须保留/);
    for (const row of prd.inScope) {
      assert.ok(sourceSegments.some(s => row.sourceIds.includes(s.id) && s.text.includes(row.requirement)));
    }
  }
});

test('scope headings exclude non-goals until the next peer section, preserving actual negative requirements', () => {
  const text = [
    '需求说明', 'REQ-012 登记器材。', '## 非目标', '本期不做扫码。', '### 以后再做', 'REQ-014 批量导入。',
    '## 验收标准', '未登录者禁止更改记录。', '## 范围外', '自动发信。',
  ].join('\n\n');
  const { prd } = captureRequirements(text);
  assert.deepEqual(prd.inScope.map(row => row.requirement), ['REQ-012 登记器材。', '未登录者禁止更改记录。']);
  assert.deepEqual(prd.outOfScope, ['本期不做扫码。', 'REQ-014 批量导入。', '自动发信。']);
  assert.deepEqual([...sourceRequirements(text).keys()], ['REQ-012']);
  assert.throws(() => sourceRequirements('REQ-002 创建\nREQ-002 查询'), /Duplicate/);
});

test('continuation lines remain auditable with the parent while independent heading requirements survive', () => {
  const text = [
    '# 库存管理', '- **REQ-002 审批**：库存扣减与审批在同一事务完成。',
    '并发重复操作返回 409，不再次扣减库存。', '## 必须支持管理员导出明细', '## 非目标',
    '### 支持扫码', '客户端扫码。', '## 验收标准', '用户禁止更改他人记录。',
  ].join('\n');
  const { prd, sourceSegments } = captureRequirements(text);
  assert.equal(prd.inScope.length, 3);
  assert.equal(prd.inScope[0].originalReqId, 'REQ-002');
  assert.match(prd.inScope[0].requirement, /返回 409/);
  assert.match(sourceRequirements(text).get('REQ-002').description, /返回 409/);
  assert.match(prd.inScope[1].requirement, /必须支持管理员导出/);
  assert.equal(prd.inScope[2].requirement, '用户禁止更改他人记录。');
  for (const row of prd.inScope) {
    assert.ok(sourceSegments.some(s => row.sourceIds.includes(s.id) && s.text.includes(row.requirement)));
  }
});

test('anonymous constraints, explicit channels and access routes survive normalization', () => {
  const nfr = { id: 'NFR-001', category: 'reliability', requirement: '关闭页面后重启服务并读回记录', requiredChannel: 'http' };
  const { spec } = normalizeSpec({ publicRoutes: ['GET /catalog'], protectedRoutes: ['POST /items'], nonFunctionalRequirements: [nfr] });
  assert.equal(spec.nonFunctionalRequirements[0].requiredChannel, 'http');
  assert.deepEqual(spec.publicRoutes, ['GET /catalog']);
  const output = normalizeDesignReviewOutput({ verdict: 'pass', testPlan: {} }, { spec });
  assert.equal(output.testPlan.testMatrix[0].viewport, 'api');
  assert.deepEqual(output.frozenContract.protectedRoutes, ['POST /items']);
  assert.equal(requiresBrowserChannel({ category: 'reliability', requirement: '角色权限应限制数据可见性' }), false);
  assert.equal(requiresBrowserChannel({ category: 'reliability', requirement: '会员点击取消后当天课程应消失' }), true);
  assert.equal(requiresBrowserChannel({ category: 'reliability', requirement: '同一会员同时提交互斥的申请' }), false);
});

function history(entries) {
  const ctx = { attemptNumber: 0, limits: { maxCodeAttempts: 12 }, reqHash: 'req', recoveries: [] };
  const actions = [];
  for (const { signature, http = 'h1', browser = 'b1', req = 'r1', contract = 'c1', newEvidence = false, code } of entries) {
    ctx.reqHash = req;
    ctx.attemptNumber++;
    const acceptance = {
      routing: 'rework_code', scripts: { httpHash: http, browserHash: browser, browserTestCode: code, contractHash: contract },
      review: { complete: true, blockingCodeDefects: [{ key: 'ui', target: 'public/ui.js', title: signature, regressionTests: [{ suite: 'browserSuite', name: signature }] }] },
      execution: { http: { passed: 1, failures: [] }, browserSuite: { failed: 1, failures: [{ name: signature, message: 'missing' }] } },
    };
    const decision = recoveryDecision(ctx, acceptance, signature, ctx.attemptNumber, { newEvidence });
    actions.push(decision.action);
    recordDecision(ctx, 'review', decision, {}, acceptance);
    ctx.lastDefectSig = signature;
    ctx.lastAcceptancePassed = ctx.attemptNumber;
  }
  return { actions, ctx };
}

test('two wrong statuses at the same HTTP assertion stall, but a different target, expected status or step is new', () => {
  function failure(actual, expected = 400, path = '/api/notes', stepIndex = 1) {
    const name = 'notes CRUD + persistence across restart';
    return {
      execution: { http: {
        failures: [{ name, message: 'Expected values to be strictly equal:\n\n' + actual + ' !== ' + expected + '\n' }],
        cases: [{ name, requestLog: [{ phase: 'action', stepIndex, method: 'POST', path, status: actual }] }],
      } },
      review: { complete: true, blockingCodeDefects: [{ key: 'missing_api_notes', target: 'src/app.mjs', title: 'Missing API' }] },
    };
  }
  const before = defectSignature(failure(200));
  assert.equal(before, defectSignature(failure(404)));
  assert.notEqual(before, defectSignature(failure(404, 401)));
  assert.notEqual(before, defectSignature(failure(404, 400, '/api/users')));
  assert.notEqual(before, defectSignature(failure(404, 400, '/api/notes', 2)));
});

test('a shared review key cannot collapse distinct failing cases, channels, or steps', () => {
  function failure(name, channel = 'http', stepIndex = 1, message = '401 !== 200') {
    return {
      execution: { [channel]: { failures: [{ name, message }] } },
      review: { complete: true, blockingCodeDefects: [{ key: 'auth_contract', stepIndex }] },
    };
  }
  const original = failure('TM-001 会员约课后回读');
  const same = failure('TM-001 会员约课后回读', 'http', 1, '401  !==   200');
  const cases = [failure('TM-002 教练查询'), failure('TM-001 会员约课后回读', 'browserSuite'), failure('TM-001 会员约课后回读', 'http', 2)];
  for (const distinct of cases) {
    assert.notEqual(defectSignature(original), defectSignature(distinct));
    assert.notEqual(buildBlockerEntries(original)[0].businessKey, buildBlockerEntries(distinct)[0].businessKey);
  }
  assert.equal(defectSignature(original), defectSignature(same));
  const partial = failure('TM-001 会员约课后回读');
  delete partial.execution.http.failures[0].message;
  assert.doesNotThrow(() => defectSignature(partial));
  const sensitive = failure('TM-001', 'http', 1, 'Authorization: Bearer fixture-secret');
  assert.doesNotMatch(defectSignature(sensitive), /fixture-secret/u);
});

test('a new frozen cross-module contract is new evidence even with identical HTTP case scripts', () => {
  const ctx = { attemptNumber: 1, limits: { maxCodeAttempts: 4 }, recoveries: [], reqHash: 'req1' };
  const rejected = { routing: 'rework_code', scripts: { contractHash: 'same-http' }, review: { complete: true } };
  ctx.specResult = { frozenContract: { contractHash: 'auth-v1' } };
  const decision = recoveryDecision(ctx, rejected, 'same', 0);
  recordDecision(ctx, 'review', decision, {}, rejected);
  ctx.attemptNumber++;
  assert.equal(recoveryDecision(ctx, rejected, 'same', 0).action, 'stop_repeated');
  ctx.specResult.frozenContract.contractHash = 'auth-v2';
  assert.equal(recoveryDecision(ctx, rejected, 'same', 0).action, 'repair_code');
});

test('browser changes affect the associated failure basis, formatting-only edits cannot restart repair', () => {
  const a = { signature: 'A' };
  const { actions, ctx } = history([a, { ...a, browser: 'b2' }, { ...a, browser: 'b2' }]);
  assert.deepEqual(actions, ['repair_code', 'repair_code', 'stop_repeated']);
  assert.equal(ctx.blockerLedger.at(-1).scriptHash, 'b2');
  const first = { ...a, code: 'verify(button);' };
  const second = { ...a, browser: 'b3', code: '// unrelated note\n  verify( button );\n' };
  assert.equal(history([first, second]).actions.at(-1), 'stop_repeated');
  assert.equal(history([first, { ...second, code: 'verify(dialog);' }]).actions.at(-1), 'repair_code');
});

test('cycle detection is confined to a continuous requirement, script and contract version', () => {
  const a = { signature: 'A' };
  const b = { signature: 'B' };
  assert.equal(history([a, b, a]).actions.at(-1), 'stop_oscillation');
  for (const version of [{ http: 'h2' }, { browser: 'b2' }, { req: 'r2' }, { contract: 'c2' }]) {
    assert.equal(history([a, { ...b, ...version }, { ...a, ...version }]).actions.at(-1), 'repair_code');
    assert.equal(history([a, { ...b, ...version }, a]).actions.at(-1), 'repair_code');
  }
  assert.equal(history([a, { ...b, newEvidence: true }, a]).actions.at(-1), 'repair_code');
});

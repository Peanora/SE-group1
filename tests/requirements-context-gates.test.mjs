import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateItemEvidenceSupport } from '../lib/agentic/evidence-grounding.mjs';

function check(source, claim, title = '') {
  return evaluateItemEvidenceSupport({ item: { title, requirement: claim }, citedSegments: [{ id: 'SRC-01', text: source }] });
}
const kinds = audit => audit.reasons.map(r => r.kind);
const inventions = audit => audit.reasons.flatMap(r => r.details?.extraCapabilities ?? []);

test('evidence distinguishes a loan checkout route and the module entry point from business capabilities', () => {
  for (const route of ['/api/loans/:id/checkout', '/api/equipment/{id}/checkout', '/api/loans/checkout', '/api/loans/{loanId}/checkout']) {
    const audit = check('可以登记领用', '登记领用（POST ' + route + '）', route);
    assert.ok(!inventions(audit).includes('pay'), route);
  }
  for (const entry of ['服务模块导出 createApp({databasePath})', 'app.mjs 导出函数 createApp()', 'export async function createApp()']) {
    const audit = check('本机运行 SQLite 服务', entry, entry);
    assert.ok(!inventions(audit).includes('export'), entry);
  }
  assert.ok(inventions(check('可以登记领用', '登记领用，POST /shop/checkout')).includes('pay'));
  assert.ok(inventions(check('可以登记领用', '登记领用 /loans/:id/checkout 并支付费用')).includes('pay'));
  assert.ok(inventions(check('本机运行 SQLite 服务', '服务模块导出 createApp() 并导出借用清单')).includes('export'));
  assert.ok(inventions(check('本机运行 SQLite 服务', '导出 createApp 的数据')).includes('export'));
});

test('a prohibition in one predicate does not invert a different requirement', () => {
  for (const [source, claim] of [
    ['冲突要明确提示并拒绝', '重号返回 409 与明确中文提示且不破坏已有记录'],
    ['去掉首尾空格', '社团名（clubName）去首尾空格后不能为空'],
    ['不可重复办理', '防并发与重复办理，记录不存在返回 404'],
    ['展示当前结果数量', '无器材时展示明确引导并禁用借用提交'],
    ['错误操作不能破坏原记录', '保留用户已填表单内容且不破坏已有记录'],
  ]) {
    const audit = check(source, claim);
    assert.ok(!kinds(audit).includes('polarity_conflict'), source + JSON.stringify(audit.reasons));
  }
  assert.notEqual(check('展示当前结果数量', '无器材时展示明确引导并禁用借用提交').status, 'verified');
  assert.notEqual(check('去掉首尾空格', '去掉首尾空格后不能为空').status, 'verified');
  assert.equal(check('去掉首尾空格后不能为空', '去掉首尾空格后不能为空').status, 'verified');
  assert.notEqual(check('展示编号', '展示编号并允许重号').status, 'verified');
});

test('explicit reversals, including short duplicate-number clauses, still stop approval', () => {
  for (const [source, claim] of [
    ['错误操作不能破坏原记录', '错误操作可以破坏原记录'],
    ['不允许重复办理', '允许重复办理'],
    ['去掉空格后不能为空', '去掉空格后允许为空'],
    ['展示数量并禁用提交', '展示数量并允许提交'],
    ['冲突要明确提示并拒绝', '冲突允许继续提交'],
    ['重号拒绝', '允许重号'],
    ['允许重号', '必须拒绝重号'],
    ['允许重号', '重号返回 HTTP 409'],
  ]) assert.ok(kinds(check(source, claim)).includes('polarity_conflict'), source + ' -> ' + claim);
  assert.ok(!kinds(check('重号拒绝', '允许查看重号提示')).includes('polarity_conflict'));
});

test('different counted subjects cannot contradict or satisfy one another', () => {
  const different = check('管理员在一个工作台给社团登记器材借用', '借用记录状态固定为四个枚举及统一中文映射');
  assert.ok(!kinds(different).includes('quantity_conflict'));
  assert.notEqual(different.status, 'verified');
  assert.ok(kinds(check('最多一个工作台', '最多两个工作台')).includes('quantity_conflict'));
  assert.ok(kinds(check('一个工作台，借用记录最多四个状态', '借用记录最多一个状态')).includes('quantity_conflict'));
  assert.ok(kinds(check('四个状态', '状态固定为三个枚举')).includes('quantity_conflict'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateItemEvidenceSupport } from '../lib/agentic/evidence-grounding.mjs';
import { auditAndSanitizeEvidence } from '../lib/agentic/meeting.mjs';
import { meetingBlockers } from '../lib/agentic/requirements-context.mjs';

const source = [
  '店长负责排课，还要给会员办卡、充次、查门店的约课和退课记录。',
  '会员登录后能看最近一周的课表，挑有空位的课直接约，约成功就自动扣掉卡里的次数；',
  '如果临时去不了，提前取消预约就把次数退回卡里，但离上课不到两小时就不让自助退了。',
  '热门课不能超卖，卡里次数不够也不能约上。',
].join('');

function check(text, requirement, revisionFeedback = null) {
  return evaluateItemEvidenceSupport({ item: { requirement }, citedSegments: [{ id: 'SRC-02', text }], revisionFeedback });
}

test('the time exception overrides general early cancellation only inside the applicable interval', () => {
  assert.equal(check(source, '离上课不到两小时，禁止自助取消预约').status, 'verified');
  assert.equal(check(source, '离上课不到两小时，允许自助取消预约').status, 'conflicted');
  assert.equal(check(source, '距上课不足120分钟，不允许自助取消').status, 'verified');
  assert.notEqual(check(source, '距上课不超过120分钟，不允许自助取消').status, 'verified');
  assert.equal(check(source, '提前取消预约就把次数退回卡里').status, 'verified');
});

test('119/120/121 minutes: no unstated decision at equality or beyond a strict cutoff', () => {
  const claim = n => '离上课还有' + n + '分钟，允许自助取消预约';
  assert.equal(check(source, claim(119)).status, 'conflicted');
  for (const n of [120, 121]) assert.equal(check(source, claim(n)).status, 'needs_review');
  const approved = '经确认，距上课至少两小时，允许自助取消预约。';
  for (const n of [120, 121]) assert.equal(check(source, claim(n), approved).status, 'verified');
  assert.equal(check(source, claim(119), approved).status, 'conflicted');
});

test('receiving a service does not grant the operator’s permissions', () => {
  assert.equal(check(source, '店长查门店的约课和退课记录').status, 'verified');
  assert.equal(check(source, '会员查门店的约课和退课记录').status, 'unsupported');
  const other = '老师负责登记，为学生办证、查询借阅清单。学生可以查看课程介绍。';
  assert.equal(check(other, '老师查询借阅清单').status, 'verified');
  assert.notEqual(check(other, '学生查询借阅清单').status, 'verified');
  assert.equal(check(other, '学生可以查看课程介绍').status, 'verified');
  assert.equal(check('只有老师可以查询借阅清单。', '学生查询借阅清单').status, 'conflicted');
});

test('an affirmative outcome elsewhere cannot erase a condition on a short verb', () => {
  assert.equal(check(source, '卡里次数不够，不能约上').status, 'verified');
  assert.equal(check(source, '卡里次数不够，能约上').status, 'conflicted');
  const other = '库存充足时允许下单。库存不足时不能下单。';
  assert.equal(check(other, '库存不足时，允许下单').status, 'conflicted');
  assert.equal(check(other, '库存不足时，不允许下单').status, 'verified');
  assert.equal(check(other, '库存充足时，允许下单').status, 'verified');
});

test('an ungrounded opposite is still a meeting blocker even with self-reported support', () => {
  const prd = { inScope: [{ id: 'PRD-001', title: '退课', requirement: '离上课不到两小时，允许自助取消预约',
    sourceIds: ['SRC-02'], sourceBasis: '允许自助取消预约' }], openIssues: [], decisions: [] };
  auditAndSanitizeEvidence({ prd, sourceSegments: [{ id: 'SRC-02', text: source }] });
  assert.equal(prd.inScope[0].evidenceVerified, false);
  assert.ok(meetingBlockers({ prd, mode: 'discussion' }).some(s => s.includes('PRD-001') && s.includes('conflicted')));
});

test('bounds stay strict across units and neither decimals nor leading numbers are list markers', () => {
  const text = '出发前可以退订，但距离出发少于3小时不允许退订。';
  assert.equal(check(text, '距离出发不足180分钟，禁止退订').status, 'verified');
  assert.equal(check(text, '距离出发还有2.5小时，允许退订').status, 'conflicted');
  assert.equal(check(text, '180分钟，允许退订').status, 'needs_review');
  assert.equal(check('报名人数上限20人。', '报名少于20人').status, 'conflicted');
  assert.equal(check('报名人数上限20人。', '报名最多20人').status, 'verified');
});

test('viewing personal data does not grant an operator’s wider scope', () => {
  const text = '图书管理员负责登记，给读者办卡、查询全馆借阅记录。读者可查看本人借阅记录。';
  assert.equal(check(text, '图书管理员查询全馆借阅记录').status, 'verified');
  assert.equal(check(text, '读者查询全馆借阅记录').status, 'conflicted');
  assert.equal(check(text, '读者可查看本人借阅记录').status, 'verified');
});

test('a modal predicate outside the action dictionary stays with its time or resource condition', () => {
  const tickets = '演出票在演出前可以退票，但距开场不足45分钟不允许退票。';
  assert.equal(check(tickets, '距开场不足45分钟，禁止退票').status, 'verified');
  assert.equal(check(tickets, '距开场不足45分钟，允许退票').status, 'conflicted');
  assert.equal(check(tickets, '距开场还有44分钟，允许退票').status, 'conflicted');
  assert.equal(check(tickets, '距开场还有45分钟，允许退票').status, 'needs_review');

  const points = '用户可以兑换礼品。积分不足时不能兑换礼品。';
  assert.equal(check(points, '积分不足时，禁止兑换礼品').status, 'verified');
  assert.equal(check(points, '积分不足时，允许兑换礼品').status, 'conflicted');
  assert.notEqual(check(points, '积分不足时，禁止转赠礼品').status, 'verified');
  assert.notEqual(check(points, '库存不足时，禁止兑换礼品').status, 'verified');
});

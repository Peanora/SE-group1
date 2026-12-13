import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceEvidenceSegments } from '../lib/core/contracts.mjs';
import { auditAndSanitizeEvidence } from '../lib/agentic/meeting.mjs';
import { evaluateItemEvidenceSupport } from '../lib/agentic/evidence-grounding.mjs';
import { meetingBlockers, validatePrdDecision } from '../lib/agentic/requirements-context.mjs';

function checkSingle(sourceText, requirement, { title = '', revisionFeedback = null } = {}) {
  return evaluateItemEvidenceSupport({
    item: { title: title || requirement, requirement, sourceBasis: `SRC-01: ${sourceText}` },
    citedSegments: [{ id: 'SRC-01', text: sourceText }],
    revisionFeedback,
  });
}

function auditBatch(requirements, items, revisionFeedback = null) {
  const sourceSegments = buildSourceEvidenceSegments(requirements);
  const prd = {
    projectTitle: 'A2 Audit App',
    executiveSummary: 'A2 semantic audit regression',
    inScope: items.map((item, idx) => ({
      id: item.id || `PRD-${String(idx + 1).padStart(3, '0')}`,
      title: item.title || item.requirement,
      priority: 'P0',
      requirement: item.requirement,
      sourceBasis: 'SRC-01',
      sourceIds: ['SRC-01'],
    })),
    openIssues: [],
    decisions: [],
    acceptanceCriteria: [],
    outOfScope: [],
  };
  const { evidenceAudit } = auditAndSanitizeEvidence({ prd, sourceSegments, revisionFeedback });
  const meeting = {
    mode: 'discussion',
    round: revisionFeedback ? 2 : 1,
    prdHash: 'hash-a2',
    sourceSegments,
    seatOutputs: [
      { seatId: 'product_manager', title: 'PM', proposals: [{ topic: 't', detail: 'd' }], parseFailed: false },
      { seatId: 'architect', title: 'Arch', proposals: [{ topic: 't', detail: 'd' }], parseFailed: false },
      { seatId: 'qa_engineer', title: 'QA', proposals: [{ topic: 't', detail: 'd' }], parseFailed: false },
    ],
    consensusVotes: prd.inScope.map(item => ({
      prdId: item.id,
      title: item.title,
      votes: { product_manager: 'agree', architect: 'agree', qa_engineer: 'agree' },
      agreeCount: 3,
      reserveCount: 0,
      opposeCount: 0,
      notProvidedCount: 0,
      hasOpposition: false,
      outcome: 'agreed',
    })),
    prd,
    evidenceAudit,
  };
  return { prd, evidenceAudit, meeting, blockers: meetingBlockers(meeting) };
}

test('A2-1: data ownership & resource scope conflicts (CN & EN) with faithful paraphrases and revision override', () => {
  const cnSrc = '用户仅可查看自己的订单。';
  const expandAll = checkSingle(cnSrc, '用户可查看所有订单');
  assert.equal(expandAll.verified, false);
  assert.equal(expandAll.status, 'conflicted');
  assert.ok(expandAll.reasons.some(r => r.kind === 'scope_conflict'));

  const expandOthers = checkSingle(cnSrc, '用户可查看他人的订单');
  assert.equal(expandOthers.status, 'conflicted');
  assert.ok(expandOthers.reasons.some(r => r.kind === 'scope_conflict'));

  const exact = checkSingle(cnSrc, '用户仅可查看自己的订单');
  assert.equal(exact.status, 'verified');

  const paraphrase = checkSingle(cnSrc, '用户可以查阅本人的订单');
  assert.equal(paraphrase.status, 'verified');

  const concise = checkSingle(cnSrc, '用户查看订单');
  assert.equal(concise.status, 'verified');

  const revised = checkSingle(cnSrc, '用户可查看所有订单', { revisionFeedback: '需求变更：允许用户查看所有订单。' });
  assert.equal(revised.status, 'verified');

  // EN ownership scope
  const enSrc = 'Users can only view their own orders.';
  const enBadAll = checkSingle(enSrc, 'Users can view all orders.');
  assert.equal(enBadAll.status, 'conflicted');
  assert.ok(enBadAll.reasons.some(r => r.kind === 'scope_conflict'));

  const enBadOthers = checkSingle(enSrc, "Users can view other users' orders.");
  assert.equal(enBadOthers.status, 'conflicted');
  assert.ok(enBadOthers.reasons.some(r => r.kind === 'scope_conflict'));

  const enGood = checkSingle(enSrc, 'Users may view personal orders.');
  assert.equal(enGood.status, 'verified');

  // Role-differentiated scope & unrelated persistence sentence must not collide
  const multiSrc = '普通用户仅可查看自己的订单，管理员可查看所有订单。所有订单数据持久化到 SQLite 重启不丢失。';
  assert.equal(checkSingle(multiSrc, '管理员可查看所有订单').status, 'verified');
  assert.equal(checkSingle(multiSrc, '普通用户可查看自己的订单').status, 'verified');
  assert.equal(checkSingle(multiSrc, '所有订单数据持久化到 SQLite').status, 'verified');
  assert.equal(checkSingle(multiSrc, '普通用户可查看所有订单').status, 'conflicted');
});

test('A2-2: ordering, queue discipline, and sort direction conflicts vs synonyms and overrides', () => {
  const fifoSrc = '按先到先得顺序候补。';
  const lifoBad = checkSingle(fifoSrc, '按后到先得排序');
  assert.equal(lifoBad.verified, false);
  assert.equal(lifoBad.status, 'conflicted');
  assert.ok(lifoBad.reasons.some(r => r.kind === 'order_conflict'));

  const randomBad = checkSingle(fifoSrc, '按随机抽签顺序候补');
  assert.equal(randomBad.status, 'conflicted');
  assert.ok(randomBad.reasons.some(r => r.kind === 'order_conflict'));

  const priorityBad = checkSingle(fifoSrc, '按优先级排队候补');
  assert.equal(priorityBad.status, 'conflicted');

  assert.equal(checkSingle(fifoSrc, '按先到先得顺序候补').status, 'verified');
  assert.equal(checkSingle(fifoSrc, '按先进先出顺序候补').status, 'verified');
  assert.equal(checkSingle(fifoSrc, '按 FIFO 规则候补').status, 'verified');
  assert.equal(checkSingle(fifoSrc, '按后到先得排序', { revisionFeedback: '改为按后到先得排序。' }).status, 'verified');

  // EN queue discipline
  const enFifo = 'Waitlist must follow first-come first-served order.';
  assert.equal(checkSingle(enFifo, 'Waitlist uses last-in first-out order.').status, 'conflicted');
  assert.equal(checkSingle(enFifo, 'Waitlist follows FIFO order.').status, 'verified');

  // Sort direction & dual-direction allowed
  const descSrc = '订单列表按创建时间降序展示。';
  assert.equal(checkSingle(descSrc, '订单列表按创建时间升序展示').status, 'conflicted');
  assert.equal(checkSingle(descSrc, '订单列表按创建时间从晚到早展示').status, 'verified');

  const dualSortSrc = '商品列表支持按价格升序和降序排列。';
  assert.equal(checkSingle(dualSortSrc, '商品列表按价格升序排列').status, 'verified');
  assert.equal(checkSingle(dualSortSrc, '商品列表按价格降序排列').status, 'verified');
});

test('A2-3: Only owners / exclusive roles (known and open-vocabulary) reject unauthorized roles', () => {
  const ownerSrc = 'Only owners may edit records.';
  const guestBad = checkSingle(ownerSrc, 'Guests may edit records.');
  assert.equal(guestBad.verified, false);
  assert.equal(guestBad.status, 'conflicted');
  assert.ok(guestBad.reasons.some(r => r.kind === 'actor_conflict'));

  assert.equal(checkSingle(ownerSrc, 'Anyone can edit records.').status, 'conflicted');
  assert.equal(checkSingle(ownerSrc, 'Regular users may edit records.').status, 'conflicted');

  assert.equal(checkSingle(ownerSrc, 'Only owners may edit records.').status, 'verified');
  assert.equal(checkSingle(ownerSrc, 'Owners can modify records.').status, 'verified');
  assert.equal(checkSingle(ownerSrc, 'Guests cannot edit records.').status, 'verified');
  assert.equal(checkSingle(ownerSrc, 'Guests may edit records.', { revisionFeedback: 'Allow guests to edit records.' }).status, 'verified');

  // Open-vocabulary exclusive role
  const openSrc = 'Only librarians may edit catalog records.';
  assert.equal(checkSingle(openSrc, 'Guests may edit catalog records.').status, 'conflicted');
  assert.equal(checkSingle(openSrc, 'Patrons may edit catalog records.').status, 'conflicted');
  assert.equal(checkSingle(openSrc, 'Librarians can edit catalog records.').status, 'verified');
});

test('A2-4: partial universal negation (不是所有人都能) and non-role prohibition (非管理员不得)', () => {
  const src = '不是所有人都能导出数据，仅管理员可导出。';
  const allBad = checkSingle(src, '所有人可以导出');
  assert.equal(allBad.verified, false);
  assert.equal(allBad.status, 'conflicted');
  assert.ok(allBad.reasons.some(r => r.kind === 'polarity_conflict' || r.kind === 'actor_conflict'));

  const memberBad = checkSingle(src, '普通用户可以导出数据');
  assert.equal(memberBad.status, 'conflicted');
  assert.ok(memberBad.reasons.some(r => r.kind === 'actor_conflict'));

  const adminForbidBad = checkSingle(src, '管理员不能导出数据');
  assert.equal(adminForbidBad.status, 'conflicted');
  assert.ok(adminForbidBad.reasons.some(r => r.kind === 'polarity_conflict'));

  assert.equal(checkSingle(src, '管理员可以导出数据').status, 'verified');
  assert.equal(checkSingle(src, '仅管理员可导出数据').status, 'verified');
  assert.equal(checkSingle(src, '不是所有人都能导出数据').status, 'verified');
  assert.equal(checkSingle(src, '普通用户不能导出数据').status, 'verified');
  assert.equal(checkSingle(src, '所有人可以导出', { revisionFeedback: '放开限制：改为所有人都可以导出数据。' }).status, 'verified');

  // EN universal negation + exclusive role
  const enSrc = 'Not everyone can export data; only administrators may export data.';
  assert.equal(checkSingle(enSrc, 'Everyone can export data.').status, 'conflicted');
  assert.equal(checkSingle(enSrc, 'Administrators can export data.').status, 'verified');

  // Non-role prohibition (非管理员不得...)
  const nonAdminSrc = '非管理员不得导出数据。';
  assert.equal(checkSingle(nonAdminSrc, '所有人可以导出数据').status, 'conflicted');
  assert.equal(checkSingle(nonAdminSrc, '普通用户可以导出数据').status, 'conflicted');
  assert.equal(checkSingle(nonAdminSrc, '管理员可以导出数据').status, 'verified');
  assert.equal(checkSingle(nonAdminSrc, '非管理员不能导出数据').status, 'verified');
});

test('A2-5: distinct domain roles and anti-cross-clause subject-action stitching', () => {
  const leaveSrc = '老师可以审批请假，学生可提交请假。';
  const studentApprove = checkSingle(leaveSrc, '学生可以审批请假');
  assert.equal(studentApprove.verified, false);
  assert.equal(studentApprove.status, 'conflicted');
  assert.ok(studentApprove.reasons.some(r => r.kind === 'actor_conflict'));

  const teacherSubmit = checkSingle(leaveSrc, '老师可以提交请假');
  assert.equal(teacherSubmit.status, 'conflicted');
  assert.ok(teacherSubmit.reasons.some(r => r.kind === 'actor_conflict'));

  assert.equal(checkSingle(leaveSrc, '老师可以审批请假').status, 'verified');
  assert.equal(checkSingle(leaveSrc, '教师审核请假').status, 'verified');
  assert.equal(checkSingle(leaveSrc, '学生可提交请假').status, 'verified');
  assert.equal(checkSingle(leaveSrc, '支持请假提交与审批').status, 'verified');
  assert.equal(checkSingle(leaveSrc, '学生可以审批请假', { revisionFeedback: '规则修订：也允许学生审批请假。' }).status, 'verified');

  // EN teacher/student separation
  const enLeave = 'Teachers can approve leave requests, and students can submit leave requests.';
  assert.equal(checkSingle(enLeave, 'Students can approve leave requests.').status, 'conflicted');
  assert.equal(checkSingle(enLeave, 'Teachers can approve leave requests.').status, 'verified');
  assert.equal(checkSingle(enLeave, 'Students can submit leave requests.').status, 'verified');

  // Other domain role pairs & non-action predicate cross-clause stitching
  const schoolSrc = '老师负责批改作业，学生负责提交报告。';
  assert.equal(checkSingle(schoolSrc, '学生负责批改作业').status, 'conflicted');
  assert.equal(checkSingle(schoolSrc, '老师负责批改作业').status, 'verified');
  assert.equal(checkSingle(schoolSrc, '学生负责提交报告').status, 'verified');

  const synonymStitchSrc = '老师可以审批请假，学生可以提交作业。';
  assert.equal(checkSingle(synonymStitchSrc, '学生可以批准作业').status, 'conflicted');

  const medicalSrc = '医生可以开具处方，患者可以查看病历。';
  assert.equal(checkSingle(medicalSrc, '患者可以开具处方').status, 'conflicted');
  assert.equal(checkSingle(medicalSrc, '医生可以开具处方').status, 'verified');
  assert.equal(checkSingle(medicalSrc, '患者可以查看病历').status, 'verified');
});

test('A2-6: negated numeric bound synonyms (不能超过 == 最多) pass while true bound/value/polarity conflicts fail', () => {
  const maxCn = '报名不能超过20人。';
  assert.equal(checkSingle(maxCn, '报名最多20人').status, 'verified');
  assert.equal(checkSingle(maxCn, '报名不超过20人').status, 'verified');
  assert.equal(checkSingle(maxCn, '报名不能超过20人').status, 'verified');
  assert.equal(checkSingle(maxCn, '报名人数限制在20人以内').status, 'verified');
  assert.equal(checkSingle('报名最多20人。', '报名不能超过20人').status, 'verified');

  // True conflicts against 报名不能超过20人
  const minFlip = checkSingle(maxCn, '报名至少20人');
  assert.equal(minFlip.status, 'conflicted');
  assert.ok(minFlip.reasons.some(r => r.kind === 'quantity_conflict'));

  const exceedFlip = checkSingle(maxCn, '报名超过20人');
  assert.equal(exceedFlip.status, 'conflicted');
  assert.ok(exceedFlip.reasons.some(r => r.kind === 'quantity_conflict'));

  const valMismatch = checkSingle(maxCn, '报名最多50人');
  assert.equal(valMismatch.status, 'conflicted');
  assert.ok(valMismatch.reasons.some(r => r.kind === 'quantity_conflict'));

  const forbidAction = checkSingle(maxCn, '禁止报名');
  assert.equal(forbidAction.status, 'conflicted');
  assert.ok(forbidAction.reasons.some(r => r.kind === 'polarity_conflict'));

  // Lower bound negation synonyms (不能少于 == 至少)
  const minCn = '密码不能少于8位。';
  assert.equal(checkSingle(minCn, '密码至少8位').status, 'verified');
  assert.equal(checkSingle(minCn, '密码不少于8位').status, 'verified');
  assert.equal(checkSingle(minCn, '密码最多8位').status, 'conflicted');

  // EN negated numeric bounds
  const enMax = 'Registration cannot exceed 20 people.';
  assert.equal(checkSingle(enMax, 'Registration allows at most 20 people.').status, 'verified');
  assert.equal(checkSingle(enMax, 'Registration requires at least 20 people.').status, 'conflicted');

  const enMin = 'Password must not be less than 8 characters.';
  assert.equal(checkSingle(enMin, 'Password must be at least 8 characters.').status, 'verified');
  assert.equal(checkSingle(enMin, 'Password must be at most 8 characters.').status, 'conflicted');

  // Multiple bounds in one clause (min + max)
  const rangeSrc = '密码长度至少8位且不能超过20位。';
  assert.equal(checkSingle(rangeSrc, '密码至少8位最多20位').status, 'verified');
});

test('A2 integration: auditAndSanitizeEvidence & approval gate keep unsupported items reviewable rather than hard-banned', () => {
  const raw = '用户可以查看订单列表。';
  const res = auditBatch(raw, [
    { id: 'PRD-001', title: '查看订单列表', requirement: '用户可以查看订单列表' },
    { id: 'PRD-002', title: '导出订单PDF', requirement: '用户可以导出订单 PDF' },
    { id: 'PRD-003', title: '多级标签展示订单列表', requirement: '用户可以按多级标签和折叠卡片展示订单列表' },
  ]);

  assert.equal(res.prd.inScope[0].evidenceStatus, 'verified');
  assert.equal(res.prd.inScope[1].evidenceStatus, 'unsupported');
  assert.equal(res.prd.inScope[2].evidenceStatus, 'needs_review');
  assert.equal(res.evidenceAudit.conflictedItems, 0);
  assert.ok(res.blockers.length >= 1);
  assert.throws(() => validatePrdDecision({ note: '' }, { meetingResult: res.meeting }), /未决阻塞项/u);
  assert.equal(
    validatePrdDecision({ note: '人工确认：保留待确认条目并在下轮细化范围。' }, { meetingResult: res.meeting }),
    '人工确认：保留待确认条目并在下轮细化范围。',
  );
});

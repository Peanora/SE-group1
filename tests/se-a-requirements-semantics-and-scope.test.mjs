import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceEvidenceSegments } from '../lib/core/contracts.mjs';
import { auditAndSanitizeEvidence, runRequirementsMeeting } from '../lib/agentic/meeting.mjs';
import { evaluateItemEvidenceSupport } from '../lib/agentic/evidence-grounding.mjs';
import { meetingBlockers, requirementsContext, validatePrdDecision } from '../lib/agentic/requirements-context.mjs';
import { captureRequirements } from '../lib/agentic/spec/intake.mjs';
import { assessScopeProfile } from '../lib/agentic/spec/scope-profile.mjs';

function auditItems(requirements, items, revisionFeedback = null) {
  const sourceSegments = buildSourceEvidenceSegments(requirements);
  const prd = {
    projectTitle: 'Test App',
    executiveSummary: 'Test',
    inScope: items.map((item, i) => ({
      id: item.id || `PRD-${String(i + 1).padStart(3, '0')}`,
      title: item.title || `条目 ${i + 1}`,
      priority: item.priority || 'P0',
      requirement: item.requirement,
      sourceBasis: item.sourceBasis ?? 'SRC-01',
      sourceIds: item.sourceIds ?? ['SRC-01'],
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
    prdHash: 'hash-test',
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

test('CN counterexample: prohibits self-corroborating sourceBasis, detects polarity/permission conflict and unrelated payment addition', () => {
  const raw = '用户只可以查看图书列表，禁止删除图书。';
  const { prd, evidenceAudit, meeting, blockers } = auditItems(raw, [
    {
      id: 'PRD-001',
      title: '允许删除图书',
      requirement: '允许用户删除图书',
      sourceBasis: `SRC-01: ${raw}`,
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-002',
      title: '支持微信支付',
      requirement: '支持微信支付',
      sourceBasis: `SRC-01: ${raw}`,
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-003',
      title: '支持微信支付购书',
      requirement: '允许用户通过微信支付购买图书',
      sourceBasis: `SRC-01: ${raw}`,
      sourceIds: ['SRC-01'],
    },
  ]);

  assert.equal(prd.inScope[0].evidenceVerified, false);
  assert.equal(prd.inScope[0].evidenceStatus, 'conflicted');
  assert.equal(prd.inScope[0].evidenceCheck.usedSourceBasisForVerification, false);
  assert.ok(prd.inScope[0].evidenceCheck.reasons.some(r => r.kind === 'polarity_conflict'));
  assert.ok(prd.inScope[0].evidenceCheck.reasons.some(r => r.kind === 'permission_conflict'));

  assert.equal(prd.inScope[1].evidenceVerified, false);
  assert.equal(prd.inScope[1].evidenceStatus, 'unsupported');
  assert.equal(prd.inScope[1].evidenceCheck.usedSourceBasisForVerification, false);
  assert.ok(prd.inScope[1].evidenceCheck.reasons.some(r => r.kind === 'extraneous_addition'));

  assert.equal(prd.inScope[2].evidenceVerified, false);
  assert.equal(prd.inScope[2].evidenceStatus, 'conflicted');
  assert.ok(prd.inScope[2].evidenceCheck.reasons.some(r => r.kind === 'permission_conflict'));
  assert.ok(prd.inScope[2].evidenceCheck.reasons.some(r => r.kind === 'extraneous_addition'));

  assert.equal(evidenceAudit.verifiedItems, 0);
  assert.equal(evidenceAudit.unverifiedItems, 3);
  assert.equal(evidenceAudit.conflictedItems, 2);
  assert.equal(evidenceAudit.unsupportedItems, 1);
  assert.ok(blockers.length >= 2);
  assert.ok(blockers.some(b => /conflicted/u.test(b) && b.includes('PRD-001')));
  assert.ok(blockers.some(b => /unsupported/u.test(b) && b.includes('PRD-002')));
  assert.throws(() => validatePrdDecision({ note: '' }, { meetingResult: meeting }), /未决阻塞项/u);
  assert.equal(
    validatePrdDecision({ note: '人工复核：拒绝删除与支付需求，将在下轮修订。' }, { meetingResult: meeting }),
    '人工复核：拒绝删除与支付需求，将在下轮修订。',
  );
});

test('EN counterexample: rejects allowing forbidden delete and unrelated payment even with copied sourceBasis, accepts faithful summaries', () => {
  const raw = 'Users can only view the book list. Do not delete books.';
  const bad = auditItems(raw, [
    {
      id: 'PRD-001',
      title: 'Delete books',
      requirement: 'Allow users to delete books',
      sourceBasis: `SRC-01: ${raw}`,
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-002',
      title: 'WeChat Pay',
      requirement: 'Support WeChat Pay checkout for books',
      sourceBasis: `SRC-01: ${raw}`,
      sourceIds: ['SRC-01'],
    },
  ]);

  assert.equal(bad.prd.inScope[0].evidenceVerified, false);
  assert.equal(bad.prd.inScope[0].evidenceStatus, 'conflicted');
  assert.ok(bad.prd.inScope[0].evidenceCheck.reasons.some(r => r.kind === 'polarity_conflict'));
  assert.equal(bad.prd.inScope[1].evidenceVerified, false);
  assert.ok(['conflicted', 'unsupported'].includes(bad.prd.inScope[1].evidenceStatus));
  assert.ok(bad.blockers.length > 0);
  assert.throws(() => validatePrdDecision({ note: '' }, { meetingResult: bad.meeting }), /未决阻塞项/u);

  const good = auditItems(raw, [
    {
      id: 'PRD-001',
      title: 'View book list',
      requirement: 'Users can view the book list',
      sourceBasis: 'SRC-01',
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-002',
      title: 'Disallow book deletion',
      requirement: 'Prevent users from deleting books',
      sourceBasis: 'SRC-01',
      sourceIds: ['SRC-01'],
    },
  ]);
  assert.equal(good.prd.inScope[0].evidenceVerified, true);
  assert.equal(good.prd.inScope[0].evidenceStatus, 'verified');
  assert.equal(good.prd.inScope[1].evidenceVerified, true);
  assert.equal(good.prd.inScope[1].evidenceStatus, 'verified');
  assert.deepEqual(good.blockers, []);
  assert.equal(validatePrdDecision({ note: '' }, { meetingResult: good.meeting }), '');
});

test('polarity reversal in both directions and mixed multi-action clauses (CN & EN)', () => {
  const cnRaw = '管理员必须审批预约申请。用户可查看和借阅图书，但禁止删除图书。';
  const cnRes = auditItems(cnRaw, [
    { id: 'PRD-001', title: '免审批预约', requirement: '管理员无需审批预约申请', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: '全量图书操作', requirement: '用户可查看、借阅和删除图书', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: '查看借阅图书', requirement: '用户可查看与借阅图书', sourceIds: ['SRC-01'] },
    { id: 'PRD-004', title: '管理员审批', requirement: '管理员审批预约申请', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(cnRes.prd.inScope[0].evidenceStatus, 'conflicted');
  assert.equal(cnRes.prd.inScope[1].evidenceStatus, 'conflicted');
  assert.equal(cnRes.prd.inScope[2].evidenceStatus, 'verified');
  assert.equal(cnRes.prd.inScope[3].evidenceStatus, 'verified');

  const enRaw = 'Users must log in before booking. Users may view and borrow books, but must not delete books.';
  const enRes = auditItems(enRaw, [
    { id: 'PRD-001', title: 'Skip login', requirement: 'Users do not need to log in before booking', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: 'Book CRUD', requirement: 'Users can view, borrow, and delete books', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: 'Login before booking', requirement: 'Users must authenticate before booking', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(enRes.prd.inScope[0].evidenceStatus, 'conflicted');
  assert.equal(enRes.prd.inScope[1].evidenceStatus, 'conflicted');
  assert.equal(enRes.prd.inScope[2].evidenceStatus, 'verified');
});

test('role scoping and actor/permission conflict detection without blocking valid role-split summaries', () => {
  const raw = '普通访客不需要登录，但管理员需要登录后进行权限控制。普通用户只能查看和提交预约，仅管理员可以审批和删除预约。';
  const good = auditItems(raw, [
    { id: 'PRD-001', title: '访客免登录', requirement: '普通访客不需要登录', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: '管理员登录鉴权', requirement: '管理员登录后进行权限控制', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: '普通用户预约', requirement: '普通用户查看和提交预约', sourceIds: ['SRC-01'] },
    { id: 'PRD-004', title: '管理员审批删除', requirement: '管理员审批和删除预约', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(good.evidenceAudit.verifiedItems, 4);
  assert.deepEqual(good.blockers, []);

  const bad = auditItems(raw, [
    { id: 'PRD-001', title: '访客强制登录', requirement: '普通访客必须登录后访问', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: '管理员免登录', requirement: '管理员无需登录即可进行权限控制', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: '普通用户审批', requirement: '普通用户可以审批预约', sourceIds: ['SRC-01'] },
    { id: 'PRD-004', title: '全员删除预约', requirement: '所有用户均可删除预约', sourceIds: ['SRC-01'] },
  ]);
  for (const item of bad.prd.inScope) {
    assert.equal(item.evidenceVerified, false, `${item.id} must not be verified`);
    assert.equal(item.evidenceStatus, 'conflicted', `${item.id} must be conflicted`);
  }
  assert.ok(bad.prd.inScope[2].evidenceCheck.reasons.some(r => r.kind === 'actor_conflict' || r.kind === 'permission_conflict'));
  assert.ok(bad.prd.inScope[3].evidenceCheck.reasons.some(r => r.kind === 'actor_conflict'));

  const enRoleRaw = 'Only administrators can approve bookings. Regular users can only view and submit bookings.';
  const enRoleBad = auditItems(enRoleRaw, [
    { id: 'PRD-001', title: 'Member approve', requirement: 'Regular users can approve bookings', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: 'Any user approve', requirement: 'Any user can approve bookings', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(enRoleBad.prd.inScope[0].evidenceStatus, 'conflicted');
  assert.equal(enRoleBad.prd.inScope[1].evidenceStatus, 'conflicted');
  const enRoleGood = auditItems(enRoleRaw, [
    { id: 'PRD-001', title: 'Admin approval', requirement: 'Administrators can approve bookings', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: 'Member submit', requirement: 'Regular users view and submit bookings', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(enRoleGood.evidenceAudit.verifiedItems, 2);
  assert.deepEqual(enRoleGood.blockers, []);
});

test('numeric, unit conversion, comparator bound conflicts, and explicit Round 2 revision overrides', () => {
  const raw = '单条笔记最多 500 字符。每个活动人数上限 30 人，超时 15 分钟自动取消，密码长度至少 8 位，冲突返回 409。';
  const good = auditItems(raw, [
    { id: 'PRD-001', title: '字数限制', requirement: '单条笔记上限 500 字', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: '人数上限', requirement: '限制活动最多 30 人报名', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: '超时取消', requirement: '超时 900 秒自动取消预约', sourceIds: ['SRC-01'] },
    { id: 'PRD-004', title: '密码下限', requirement: '密码长度不少于 8 位', sourceIds: ['SRC-01'] },
    { id: 'PRD-005', title: '冲突状态码', requirement: '预约冲突返回 409', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(good.evidenceAudit.verifiedItems, 5);
  assert.deepEqual(good.blockers, []);

  const bad = auditItems(raw, [
    { id: 'PRD-001', title: '放宽字数', requirement: '单条笔记最多 2000 字符', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: '放宽人数', requirement: '活动人数上限 100 人', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: '改超时', requirement: '超时 30 分钟自动取消', sourceIds: ['SRC-01'] },
    { id: 'PRD-004', title: '反向密码限制', requirement: '密码长度最多 8 位', sourceIds: ['SRC-01'] },
    { id: 'PRD-005', title: '改状态码', requirement: '预约冲突返回 200', sourceIds: ['SRC-01'] },
  ]);
  for (const item of bad.prd.inScope) {
    assert.equal(item.evidenceStatus, 'conflicted', `${item.id} should detect quantity_conflict`);
    assert.ok(item.evidenceCheck.reasons.some(r => r.kind === 'quantity_conflict'));
  }

  // Round 2 explicit human revision updates the 500-char limit to 1000 chars and allows export
  const revised = auditItems(
    raw,
    [
      { id: 'PRD-001', title: '字数上限修订', requirement: '单条笔记最多 1000 字符', sourceIds: ['SRC-01'] },
      { id: 'PRD-002', title: '导出修订', requirement: '支持管理员导出活动名单为 CSV', sourceIds: ['SRC-01'] },
    ],
    '请把单条笔记上限改为最多 1000 字符，并新增管理员导出活动名单为 CSV。',
  );
  assert.equal(revised.prd.inScope[0].evidenceStatus, 'verified');
  assert.equal(revised.prd.inScope[1].evidenceStatus, 'verified');
  assert.deepEqual(revised.blockers, []);

  // English numeric and bound direction checks
  const enNumRaw = 'Password must be at least 8 characters with at most 3 login attempts.';
  const enNumRes = auditItems(enNumRaw, [
    { id: 'PRD-001', title: 'Min password', requirement: 'Password requires at least 8 characters', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: 'Flipped bound', requirement: 'Password must be at most 8 characters', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: 'More attempts', requirement: 'Allow at most 10 login attempts', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(enNumRes.prd.inScope[0].evidenceStatus, 'verified');
  assert.equal(enNumRes.prd.inScope[1].evidenceStatus, 'conflicted');
  assert.equal(enNumRes.prd.inScope[2].evidenceStatus, 'conflicted');
});

test('multi-intent piggybacking, title-sneaked additions, and uncertain partial grounding surface cleanly through approval gate', () => {
  const raw = '用户可以查看图书列表并搜索书名。';
  const res = auditItems(raw, [
    {
      id: 'PRD-001',
      title: '查看列表与附加支付',
      requirement: '用户可以查看图书列表，并支持微信支付',
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-002',
      title: '查看列表与发短信',
      requirement: '用户可以查看图书列表和生成区块链存证报告',
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-003',
      title: '查看图书列表并导出PDF',
      requirement: '用户可以查看图书列表',
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-004',
      title: '多级标签展示图书列表',
      requirement: '用户可以按多级标签和折叠卡片展示图书列表',
      sourceIds: ['SRC-01'],
    },
    {
      id: 'PRD-005',
      title: 'EN piggyback PDF',
      requirement: 'Users can view the book list and export reports to PDF',
      sourceIds: ['SRC-01'],
    },
  ]);

  assert.equal(res.prd.inScope[0].evidenceStatus, 'unsupported');
  assert.equal(res.prd.inScope[1].evidenceStatus, 'unsupported');
  assert.equal(res.prd.inScope[2].evidenceStatus, 'unsupported');
  assert.equal(res.prd.inScope[3].evidenceStatus, 'needs_review');
  assert.equal(res.prd.inScope[3].evidenceVerified, false);
  assert.equal(res.prd.inScope[4].evidenceStatus, 'unsupported');

  assert.ok(res.blockers.some(b => /unsupported/u.test(b)));
  assert.ok(res.blockers.some(b => /needs_review/u.test(b) && b.includes('PRD-004')));
  assert.ok(res.prd.openIssues.some(oi => oi.source === 'evidence_needs_review' && oi.field === 'PRD-004'));
  assert.throws(() => validatePrdDecision({ note: '' }, { meetingResult: res.meeting }), /未决阻塞项/u);

  const ctx = requirementsContext(res.meeting);
  assert.equal(ctx.scope[0].evidenceStatus, 'unsupported');
  assert.ok(ctx.scope[0].evidenceReasons.includes('extraneous_addition'));
  assert.equal(ctx.scope[3].evidenceStatus, 'needs_review');
});

test('legitimate sentence splitting, full meeting run, and fast/source mode remain unblocked', async () => {
  const raw = '管理员可以发布活动并设置人数上限；普通用户登录后可以报名和取消报名，名额满了自动进候补，前面有人取消时候补第一位自动转正。';
  const split = auditItems(raw, [
    { id: 'PRD-001', title: '发布活动', requirement: '管理员发布活动并设定人数上限', sourceIds: ['SRC-01'] },
    { id: 'PRD-002', title: '用户报名与取消', requirement: '普通用户登录后报名或取消报名', sourceIds: ['SRC-01'] },
    { id: 'PRD-003', title: '候补队列与转正', requirement: '活动满员后进入候补队列并在有人取消时首位自动转正', sourceIds: ['SRC-01'] },
  ]);
  assert.equal(split.evidenceAudit.verifiedItems, 3);
  assert.deepEqual(split.blockers, []);
  assert.equal(validatePrdDecision({ note: '' }, { meetingResult: split.meeting }), '');

  // Fast / source mode preserves zero blockers even when requirements contain prohibitions
  const sourceMeeting = captureRequirements('用户只可以查看图书列表，禁止删除图书。\n\n管理员可发布公告。');
  assert.equal(sourceMeeting.mode, 'source');
  assert.equal(sourceMeeting.prd.inScope.every(i => i.evidenceVerified === true), true);
  assert.deepEqual(meetingBlockers(sourceMeeting), []);
  assert.equal(requirementsContext(sourceMeeting), null);

  // Full runRequirementsMeeting catches contradiction + records audit in minutesMarkdown
  const llm = {
    async chat({ purpose }) {
      const receipt = { role: 'spec', purpose, model: 'mock', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1, error: null };
      if (purpose === 'meeting_moderator_converge') {
        return {
          content: JSON.stringify({
            projectTitle: '图书列表',
            executiveSummary: '图书只读浏览',
            inScope: [
              { id: 'PRD-001', title: '查看图书列表', priority: 'P0', requirement: '用户查看图书列表', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
              { id: 'PRD-002', title: '删除图书', priority: 'P1', requirement: '允许用户删除图书', sourceBasis: 'SRC-01: 用户只可以查看图书列表，禁止删除图书。', sourceIds: ['SRC-01'] },
            ],
          }),
          receipt,
        };
      }
      if (purpose.startsWith('meeting_vote_')) {
        return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree' }, { prdId: 'PRD-002', vote: 'agree' }] }), receipt };
      }
      return {
        content: JSON.stringify({
          stanceSummary: 'ok',
          proposals: [{ topic: '查看图书', detail: '查看图书列表', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
          risksAndQuestions: [],
          nonGoals: [],
          critiques: [],
        }),
        receipt,
      };
    },
  };
  const runOut = await runRequirementsMeeting({
    llm,
    requirements: '用户只可以查看图书列表，禁止删除图书。',
    enableCritiqueRound: false,
  });
  assert.equal(runOut.prd.inScope[0].evidenceStatus, 'verified');
  assert.equal(runOut.prd.inScope[1].evidenceStatus, 'conflicted');
  assert.equal(runOut.evidenceAudit.verifiedItems, 1);
  assert.equal(runOut.evidenceAudit.conflictedItems, 1);
  assert.ok(meetingBlockers(runOut).some(b => /conflicted/u.test(b) && b.includes('PRD-002')));
  assert.match(runOut.minutesMarkdown, /已核验 1 条，待人工复核 1 条（冲突 1/u);
});

test('evaluateItemEvidenceSupport rejects empty or punctuation-only cited segments instead of passing blindly', () => {
  const emptyCheck = evaluateItemEvidenceSupport({
    item: { title: '微信支付', requirement: '支持微信支付', sourceBasis: '支持微信支付' },
    citedSegments: [{ id: 'SRC-01', text: '--- ... !!!' }],
  });
  assert.equal(emptyCheck.verified, false);
  assert.equal(emptyCheck.status, 'unsupported');
});

test('scope profile detects auth and workflow despite 免费/取消/禁用/避免 while still stripping genuine CN/EN negations', () => {
  // Exact counterexamples from prompt
  const freeEvent = assessScopeProfile({ requirements: '免费活动要求登录并排候补' });
  assert.equal(freeEvent.tier, 'medium');
  assert.equal(freeEvent.codingMode, 'layered');
  assert.equal(freeEvent.signals.hasAuthOrRoles, true);
  assert.equal(freeEvent.signals.hasComplexWorkflow, true);

  const adminCancel = assessScopeProfile({ requirements: '管理员负责审批和取消预约' });
  assert.equal(adminCancel.tier, 'medium');
  assert.equal(adminCancel.codingMode, 'layered');
  assert.equal(adminCancel.signals.hasAuthOrRoles, true);
  assert.equal(adminCancel.signals.hasComplexWorkflow, true);

  // Mixed genuine negation + positive requirement (with and without commas, CN & EN)
  const mixedCases = [
    '免费活动无需付费，但要求登录并排候补',
    '免费活动不需要付费即可登录排候补',
    '普通访客不需要登录但管理员需要登录后进行权限控制',
    '普通用户免登录浏览公开活动，管理员登录审批和取消预约',
    '管理员可禁用违规账号并审批工单，避免并发冲突',
    'Free event without payment requires user login and waitlist queue.',
    'Free event without payment, admins manage approvals and cancel bookings.',
    'Admin manages approvals and cancels reservations without extra fees.',
    'No extra fees for multi-user login and approval workflow.',
    'Guest users browse without login while admins require login for permissions.',
  ];
  for (const requirements of mixedCases) {
    const profile = assessScopeProfile({ requirements });
    assert.equal(profile.tier, 'medium', `Expected medium for: ${requirements}`);
  }

  // Genuine negations and simple single-user apps remain light
  const lightCases = [
    'simple todo list',
    'simple todo list. No login needed.',
    'Personal notes app without login, roles, or approval workflow.',
    'Login and permissions are not required for this personal checklist.',
    '个人待办，不需要登录、权限和多用户。',
    '个人记账本，免登录、无权限控制、不需要审批流。',
    '个人每日待办，支持新增、编辑、取消完成标记和删除任务。',
    '个人阅读清单，登录和权限不需要。',
  ];
  for (const requirements of lightCases) {
    const profile = assessScopeProfile({ requirements });
    assert.equal(profile.tier, 'light', `Expected light for: ${requirements}`);
    assert.equal(profile.codingMode, 'single_dev', `Expected single_dev for: ${requirements}`);
  }
});

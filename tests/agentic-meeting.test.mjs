import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeModeratorOutput,
  renderMeetingMinutesMarkdown,
  renderPrdMarkdown,
  runRequirementsMeeting,
} from '../lib/agentic/meeting.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';

test('normalizeModeratorOutput and renderPrdMarkdown preserve full NABCD, Persona, Scenario, Priority, NFR, and AC fields', () => {
  const parsed = {
    projectTitle: '实验室设备预约系统',
    executiveSummary: '面向高校实验室的在线设备借用、冲突检测与候补调度系统。',
    roles: ['实验员', '调度员'],
    nabcd: {
      need: '人工登记本易发生时段冲突与候补遗漏。',
      approach: '基于本地 SQLite 事务锁与 FIFO 候补队列提供在线预约。',
      benefit: '冲突率降为零，设备利用率提升。',
      competitors: '相比共享表格，支持强约束防超卖与审计留痕。',
      delivery: '浏览器访问的单包本地 Web 应用。',
    },
    personas: [
      {
        id: 'PER-001',
        name: '林同学',
        role: '实验员',
        background: '研究生，每周需预约高精密显微镜。',
        painPoints: ['不清楚当前空闲时段', '别人取消后无法第一时间递补'],
        goals: ['快速提交预约', '查看候补排队位次并及时确认'],
      },
      {
        id: 'PER-002',
        name: '陈老师',
        role: '调度员',
        background: '实验室设备管理员。',
        painPoints: ['手工核对排队顺序容易出错'],
        goals: ['按 FIFO 规则提升队首候补', '审计全流程变更记录'],
      },
    ],
    scenarios: [
      {
        id: 'SCN-001',
        personaId: 'PER-001',
        title: '预约满额后加入候补并在释放后确认',
        context: '实验员登录系统查看某设备目标时段已满额。',
        steps: ['点击加入候补', '等待调度员提升队首', '点击确认预约并刷新验证'],
        expectedOutcome: '预约状态变为已确认且服务重启后数据保留。',
        relatedPrdIds: ['PRD-001', 'PRD-002'],
      },
    ],
    inScope: [
      {
        id: 'PRD-001',
        title: '设备时段预约与容量冲突拦截',
        priority: 'P0',
        personaIds: ['PER-001'],
        requirement: '同设备同时间段仅允许 1 条有效预约，冲突请求返回 409。',
        sourceBasis: '原始需求第 1 条',
      },
      {
        id: 'PRD-002',
        title: 'FIFO 候补队列与调度员提升',
        priority: 'P1',
        personaIds: ['PER-001', 'PER-002'],
        requirement: '取消释放后仅调度员可提升队首候补，禁止跳队。',
        sourceBasis: '原始需求第 2 条',
      },
    ],
    nonFunctionalRequirements: [
      {
        id: 'NFR-001',
        category: 'security',
        requirement: '普通实验员调用调度员提升接口必须返回 403。',
        metric: '权限越权测试 100% 返回 401/403',
      },
      {
        id: 'NFR-002',
        category: 'reliability',
        requirement: '所有预约与审计记录写入本地 SQLite，重启后零丢失。',
        metric: '重启前后查询记录 100% 一致',
      },
    ],
    outOfScope: ['短信与邮件推送通知'],
    decisions: [{ topic: '候补提升权限', resolution: '仅限调度员角色执行', rationale: '符合实验室安全责任制' }],
    acceptanceCriteria: [
      { id: 'AC-001', given: '时段已被占用', when: '第二名实验员提交同时间预约', then: '系统返回 409 并引导加入候补' },
    ],
  };

  const prd = normalizeModeratorOutput(parsed, '原始需求文本');
  assert.equal(prd.nabcd.need, '人工登记本易发生时段冲突与候补遗漏。');
  assert.equal(prd.personas.length, 2);
  assert.equal(prd.personas[0].painPoints.length, 2);
  assert.equal(prd.scenarios.length, 1);
  assert.deepEqual(prd.scenarios[0].relatedPrdIds, ['PRD-001', 'PRD-002']);
  assert.equal(prd.inScope[0].priority, 'P0');
  assert.equal(prd.inScope[1].priority, 'P1');
  assert.deepEqual(prd.inScope[1].personaIds, ['PER-001', 'PER-002']);
  assert.equal(prd.nonFunctionalRequirements.length, 2);
  assert.equal(prd.nonFunctionalRequirements[0].category, 'security');

  const md = renderPrdMarkdown(prd);
  assert.match(md, /NABCD/u);
  assert.match(md, /PER-001 · 林同学/u);
  assert.match(md, /核心痛点/u);
  assert.match(md, /SCN-001/u);
  assert.match(md, /\*\*P0\*\*/u);
  assert.match(md, /\*\*P1\*\*/u);
  assert.match(md, /NFR-001/u);
  assert.match(md, /Given 时段已被占用；When 第二名实验员提交同时间预约；Then 系统返回 409/u);
  assert.match(md, /短信与邮件推送通知/u);

  const specMessages = buildSpecMessages({ requirements: '原始需求文本', meeting: { prd, prdHash: 'abc123' } });
  assert.match(specMessages[1].content, /"nabcd"/u);
  assert.match(specMessages[1].content, /"personas"/u);
  assert.match(specMessages[1].content, /"scenarios"/u);
  assert.match(specMessages[1].content, /"nonFunctionalRequirements"/u);
});

test('C1/C-2: normalizeModeratorOutput marks omitted nabcd/personas/scenarios/NFR as missing, renders ⚠ 未提供, and logs Open Issues', () => {
  const prd = normalizeModeratorOutput({ title: '极简记事本', summary: '创建与查看文本笔记。' }, '支持创建和列出笔记，重启不丢失。');
  assert.equal(prd.fieldStatus.nabcd, 'missing');
  assert.equal(prd.nabcd.need, null);
  assert.equal(prd.nabcd.approach, null);
  assert.equal(prd.nabcd.competitors, null);
  assert.equal(prd.fieldStatus.personas, 'missing');
  assert.deepEqual(prd.personas, []);
  assert.equal(prd.fieldStatus.scenarios, 'missing');
  assert.deepEqual(prd.scenarios, []);
  assert.equal(prd.fieldStatus.nonFunctionalRequirements, 'missing');
  assert.deepEqual(prd.nonFunctionalRequirements, []);
  assert.ok(prd.openIssues.some(oi => oi.field === 'nabcd'), 'Open Issues must include missing nabcd');
  assert.ok(prd.openIssues.some(oi => oi.field === 'personas'), 'Open Issues must include missing personas');
  assert.ok(prd.openIssues.some(oi => oi.field === 'nonFunctionalRequirements'), 'Open Issues must include missing NFR');

  const md = renderPrdMarkdown(prd);
  assert.match(md, /一、项目定位与 NABCD 价值分析/u);
  assert.match(md, /⚠ 未提供/u);
  assert.match(md, /八、Open Issues/u);
  assert.match(md, /NABCD 价值分析未提供/u);
  assert.doesNotMatch(md, /相比零散文档|基于本地 Node\.js 原生 HTTP 服务/u);
});

test('runRequirementsMeeting injects revisionFeedback into round 2 prompts and meeting minutes', async () => {
  const captured = [];
  const llm = {
    async chat({ purpose, messages }) {
      captured.push({ purpose, userPrompt: messages[1].content });
      const receipt = { role: 'spec', purpose, model: 'mock', finishReason: 'stop', inputTokens: 50, outputTokens: 30, usageKnown: true, durationMs: 4, error: null };
      if (purpose === 'meeting_moderator_converge') {
        return {
          content: JSON.stringify({
            projectTitle: '修订版笔记系统',
            executiveSummary: '按 PO 意见补充优先级与安全要求。',
            inScope: [{ id: 'PRD-001', title: '笔记管理', priority: 'P0', requirement: '支持增删改查并拦截空标题', sourceBasis: 'PO 修订意见' }],
            decisions: [{ topic: '安全校验', resolution: '增加服务端长度限制', rationale: '响应 PO 修订' }],
          }),
          receipt,
        };
      }
      return {
        content: JSON.stringify({
          stanceSummary: '已根据修订意见更新提案',
          proposals: [{ topic: '校验强化', detail: '限制笔记长度不超过 500 字', sourceBasis: 'PO 反馈' }],
          risksAndQuestions: [],
          nonGoals: [],
        }),
        receipt,
      };
    },
  };

  const out = await runRequirementsMeeting({
    llm,
    requirements: '做一个本地笔记应用',
    round: 2,
    revisionFeedback: '请把空标题拦截设为 P0，并限制单条笔记最大 500 字符。',
    previousPrd: { projectTitle: '旧版笔记', roles: ['用户'], inScope: [{ id: 'PRD-001', title: '旧条目', priority: 'P1' }], outOfScope: [] },
  });

  assert.equal(out.round, 2);
  assert.equal(captured.length, 10);
  for (const call of captured) {
    assert.match(call.userPrompt, /请把空标题拦截设为 P0，并限制单条笔记最大 500 字符。/u);
  }
  assert.match(out.minutesMarkdown, /第 2 轮修订/u);
  assert.match(out.minutesMarkdown, /请把空标题拦截设为 P0/u);
  assert.ok(renderMeetingMinutesMarkdown(out.seatOutputs, out.prd, { round: 2, revisionFeedback: '测试意见' }).includes('测试意见'));
});

test('C3/C-5: three seats cast per-requirement consensus votes and opposed items enter Open Issues', async () => {
  const llm = {
    async chat({ purpose }) {
      const receipt = { role: 'spec', purpose, model: 'mock-vote', finishReason: 'stop', inputTokens: 20, outputTokens: 20, usageKnown: true, durationMs: 2, error: null };
      if (purpose === 'meeting_moderator_converge') {
        return {
          content: JSON.stringify({
            projectTitle: '工单系统',
            executiveSummary: '管理客户工单流转。',
            inScope: [
              { id: 'PRD-001', title: '创建工单', priority: 'P0', requirement: '用户提交工单并落库', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
              { id: 'PRD-002', title: '自动派单', priority: 'P1', requirement: '按未明确规则自动分派', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
            ],
          }),
          receipt,
        };
      }
      if (purpose === 'meeting_vote_product_manager') {
        return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree', reason: '明确' }, { prdId: 'PRD-002', vote: 'agree', reason: '业务需要' }] }), receipt };
      }
      if (purpose === 'meeting_vote_architect') {
        return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree', reason: '可行' }, { prdId: 'PRD-002', vote: 'oppose', reason: '派单规则未定义，无法建表和接口' }] }), receipt };
      }
      if (purpose === 'meeting_vote_qa_engineer') {
        return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'reserve', reason: '需补充空标题校验' }, { prdId: 'PRD-002', vote: 'oppose', reason: '缺少可测验收口径' }] }), receipt };
      }
      return { content: JSON.stringify({ stanceSummary: 'ok', proposals: [], risksAndQuestions: [], nonGoals: [], critiques: [] }), receipt };
    },
  };

  const out = await runRequirementsMeeting({
    llm,
    requirements: '支持用户创建工单，并考虑自动派单。',
    enableCritiqueRound: false,
  });

  assert.equal(out.consensusVotes.length, 2);
  assert.equal(out.consensusVotes[0].outcome, 'reserved');
  assert.equal(out.consensusVotes[1].outcome, 'opposed');
  assert.equal(out.consensusVotes[1].opposeCount, 2);
  assert.ok(out.prd.openIssues.some(oi => oi.source === 'consensus_oppose' && oi.field === 'PRD-002'));
  assert.match(out.minutesMarkdown, /逐条共识投票表/u);
  assert.match(out.minutesMarkdown, /反对/u);
  assert.match(out.minutesMarkdown, /PRD-002/u);
  assert.match(out.prdMarkdown, /PRD-002「自动派单」存在反对票/u);
});

test('runRequirementsMeeting runs Round 2 cross-seat critique, enforces fail-closed SRC-xx evidence guard, and builds immutable baseline', async () => {
  const seenPurposes = [];
  const llm = {
    async chat({ purpose }) {
      seenPurposes.push(purpose);
      const receipt = { role: 'spec', purpose, model: 'mock-critique', finishReason: 'stop', inputTokens: 40, outputTokens: 25, usageKnown: true, durationMs: 3, error: null };
      if (purpose.startsWith('meeting_seat_')) {
        return {
          content: JSON.stringify({
            stanceSummary: `${purpose} 提案完成`,
            proposals: [{ topic: '图书借阅', detail: '支持借阅和归还', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
            risksAndQuestions: [{ issue: '库存并发超借风险', recommendation: 'SQLite 事务锁', severity: 'high' }],
            nonGoals: ['短信通知'],
          }),
          receipt,
        };
      }
      if (purpose.startsWith('meeting_critique_')) {
        return {
          content: JSON.stringify({
            critiques: [{
              targetRole: purpose === 'meeting_critique_product_manager' ? 'architect' : 'product_manager',
              severity: 'blocking',
              issue: `${purpose} 质疑：必须验证库存不能减为负数`,
              sourceIds: ['SRC-02', 'SRC-99'],
              suggestedResolution: '使用事务条件更新库存',
            }],
          }),
          receipt,
        };
      }
      return {
        content: JSON.stringify({
          projectTitle: '图书借阅系统',
          executiveSummary: '支持借阅与归还并防止并发超借。',
          inScope: [
            { id: 'PRD-001', title: '借阅与归还', priority: 'P0', requirement: '用户可借阅与归还图书', sourceBasis: 'SRC-01', sourceIds: ['SRC-01', 'SRC-88'] },
            { id: 'PRD-002', title: '防超借约束', priority: 'P0', requirement: '库存为 0 返回 409', sourceBasis: 'SRC-02', sourceIds: ['SRC-02'] },
          ],
          critiqueResolutions: [{ issue: '必须验证库存不能减为负数', resolution: '已纳入 PRD-002 与 SQLite 事务约束' }],
          decisions: [{ topic: '防超借', resolution: '采用原子更新', rationale: '消除并发竞态' }],
        }),
        receipt,
      };
    },
  };

  const result = await runRequirementsMeeting({
    llm,
    requirements: '# 图书借阅\n\n用户可登录并借阅、归还图书。\n\n库存不足时必须返回 409 禁止超借。',
    parentBaselineId: 'prd-base-prev00000000',
    round: 2,
  });

  assert.equal(result.sourceSegments.length, 3);
  assert.ok(seenPurposes.includes('meeting_critique_product_manager'));
  assert.ok(seenPurposes.includes('meeting_critique_architect'));
  assert.ok(seenPurposes.includes('meeting_critique_qa_engineer'));
  assert.equal(result.critiques.length, 3);
  // SRC-88 and three SRC-99 must be stripped by fail-closed evidence guard
  assert.equal(result.evidenceAudit.invalidCitationsRemoved, 4);
  assert.ok(result.evidenceAudit.validCitations >= 5);
  assert.deepEqual(result.prd.inScope[0].sourceIds, ['SRC-01']);
  assert.equal(result.prd.inScope[0].evidenceVerified, true);
  assert.equal(result.baseline.parentBaselineId, 'prd-base-prev00000000');
  assert.equal(result.baseline.sha256, result.prdHash);
  assert.match(result.minutesMarkdown, /跨角色交叉质疑/u);
  assert.match(result.minutesMarkdown, /证据校验结果（Fail-Closed）/u);
  assert.match(result.minutesMarkdown, /拦截伪造引用 4 次/u);
});

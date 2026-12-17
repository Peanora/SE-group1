import { createHash } from 'node:crypto';
import {
  createStepEvidenceRecord,
  normalizeCrossModuleContract,
} from '../../lib/core/contracts.mjs';

const digest = text => createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

export const FIXTURE_COMMIT = 'a'.repeat(40);
export const FIXTURE_SOURCE_HASH = 'b'.repeat(64);
export const FIXTURE_ALT_COMMIT = 'c'.repeat(40);
export const FIXTURE_ALT_SOURCE_HASH = 'd'.repeat(64);

/**
 * Sanitized offline adversarial fixtures R1-R6 derived from postmortem cases.
 * Contains zero real user code, credentials, tokens, or raw cookies.
 */
export function buildR1ErrorCodeConflictFixture() {
  return {
    id: 'R1',
    title: '错误密码两层状态码冲突（401 vs 400）',
    candidateCommit: FIXTURE_COMMIT,
    sourceHash: FIXTURE_SOURCE_HASH,
    contract: normalizeCrossModuleContract({
      frozen: true,
      contractHash: digest('r1-auth-contract-v1'),
      authRoutes: ['POST /api/auth/login'],
      protectedRoutes: ['GET /api/equipment', 'POST /api/borrows'],
      errorCodeMap: {
        missingField: 400,
        invalidCredentials: 401,
        unauthenticated: 401,
        forbidden: 403,
        conflict: 409,
      },
      sharedEntities: [{ name: 'user_session', frozen: true, invariants: ['invalid password returns 401'] }],
    }),
    files: [
      {
        path: 'src/auth.mjs',
        content: [
          'export function loginUser(username, credential) {',
          '  if (!username || !credential) return { status: 400, error: "missing_field" };',
          '  if (credential !== "demo-seed-pass") return { status: 401, error: "invalid_credentials" };',
          '  return { status: 200, principal: "memberA" };',
          '}',
          '',
        ].join('\n'),
      },
      {
        path: 'src/app.mjs',
        content: [
          "import { loginUser } from './auth.mjs';",
          'export function handleLogin(body) {',
          '  const result = loginUser(body?.username, body?.password);',
          '  return { status: result.status, body: result };',
          '}',
          '',
        ].join('\n'),
      },
      {
        path: 'tests/db_auth.test.mjs',
        content: [
          "import assert from 'node:assert/strict';",
          "import { loginUser } from '../src/auth.mjs';",
          'assert.equal(loginUser("memberA", "wrong-input").status, 401);',
          '',
        ].join('\n'),
      },
      {
        path: 'tests/app.test.mjs',
        content: [
          "import assert from 'node:assert/strict';",
          "import { handleLogin } from '../src/app.mjs';",
          'assert.equal(handleLogin({ username: "memberA", password: "wrong-input" }).status, 400);',
          '',
        ].join('\n'),
      },
    ],
  };
}

export function buildR2ReadbackAuthFixture() {
  const inconsistentScript = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { resetApp, requestJson } from './harness.mjs';",
    "test('[TM-001] 预置会员登录自检', async () => {",
    '  await resetApp();',
    "  const login = await requestJson('/api/auth/login', { method: 'POST', body: { username: 'member_a', password: 'fixture_value_one' } });",
    '  assert.equal(login.status, 200);',
    '});',
    "test('[TM-002] 并发预约抢最后一席', async () => {",
    '  await resetApp();',
    "  const loginA = await requestJson('/api/auth/login', { method: 'POST', body: { username: 'member_a', password: 'fixture_value_two' } });",
    '  assert.equal(loginA.status, 200);',
    '});',
  ].join('\n');

  const readbackMissingAuthSteps = [
    createStepEvidenceRecord({ stepIndex: 0, phase: 'setup', method: 'POST', pathTemplate: '/api/auth/login', principalAlias: 'admin', hasAuth: false, status: 200 }),
    createStepEvidenceRecord({ stepIndex: 1, phase: 'setup', method: 'POST', pathTemplate: '/api/schedules', principalAlias: 'admin', hasAuth: true, status: 201 }),
    createStepEvidenceRecord({ stepIndex: 2, phase: 'setup', method: 'POST', pathTemplate: '/api/auth/login', principalAlias: 'memberA', hasAuth: false, status: 200 }),
    createStepEvidenceRecord({ stepIndex: 3, phase: 'setup', method: 'POST', pathTemplate: '/api/auth/login', principalAlias: 'memberB', hasAuth: false, status: 200 }),
    createStepEvidenceRecord({ stepIndex: 4, phase: 'action', method: 'POST', pathTemplate: '/api/reservations', principalAlias: 'memberA', hasAuth: true, status: 201 }),
    createStepEvidenceRecord({ stepIndex: 5, phase: 'action', method: 'POST', pathTemplate: '/api/reservations', principalAlias: 'memberB', hasAuth: true, status: 400 }),
    createStepEvidenceRecord({ stepIndex: 6, phase: 'readback', method: 'GET', pathTemplate: '/api/schedules', principalAlias: null, hasAuth: false, status: 401 }),
  ];

  const authenticatedRejectedSteps = [
    createStepEvidenceRecord({ stepIndex: 0, phase: 'setup', method: 'POST', pathTemplate: '/api/auth/login', principalAlias: 'memberA', hasAuth: false, status: 200 }),
    createStepEvidenceRecord({ stepIndex: 1, phase: 'readback', method: 'GET', pathTemplate: '/api/schedules', principalAlias: 'memberA', hasAuth: true, status: 401 }),
  ];

  const intentionalAnonymous401Steps = [
    createStepEvidenceRecord({ stepIndex: 0, phase: 'action', method: 'GET', pathTemplate: '/api/schedules', principalAlias: null, hasAuth: false, status: 401 }),
  ];

  return {
    id: 'R2',
    title: '测试身份准备矛盾与回读漏带身份（401 !== 200）',
    candidateCommit: FIXTURE_COMMIT,
    sourceHash: FIXTURE_SOURCE_HASH,
    scriptHash: digest(inconsistentScript),
    inconsistentScript,
    readbackMissingAuthSteps,
    authenticatedRejectedSteps,
    intentionalAnonymous401Steps,
  };
}

export function buildR3BorrowingDeskMatrixFixture() {
  const browserScript = [
    "import { test, expect } from '@playwright/test';",
    "test('[TM-020] 桌面借用登记与刷新同库持久化验证', async ({ page }) => {",
    "  await page.goto('/');",
    '  await page.reload();',
    "  await expect(page.locator('#borrow-list')).toContainText('EQ-001');",
    '});',
    '',
  ].join('\n');

  return {
    id: 'R3',
    title: '借用台同库重启、通道判定、同义改写与来源追踪',
    candidateCommit: FIXTURE_COMMIT,
    sourceHash: FIXTURE_SOURCE_HASH,
    browserScript,
    browserScriptHash: digest(browserScript),
    browserScriptWithNewline: `${browserScript}\n`,
    browserScriptWithNewlineHash: digest(`${browserScript}\n`),
    nfrConcurrencyOriginal: {
      id: 'NFR-005',
      category: 'reliability',
      requirement: '同一台器材同时提交互相冲突的预约时，仅允许一条成功，拒绝后原数据保持完整。',
      testableClause: '同时提交互相冲突的预约时仅一条成功，拒绝后数据不损坏。',
    },
    nfrConcurrencyParaphrase: {
      id: 'NFR-005',
      category: 'reliability',
      requirement: '同一台器材同时提交两条互相冲突的预约时，仅允许一条成功，拒绝后原数据保持完整。',
      testableClause: '同时提交两条互相冲突的预约时仅一条成功，拒绝后数据不损坏。',
    },
    nfrServerVisibility: {
      id: 'NFR-006',
      category: 'security',
      requirement: '服务端权限过滤决定接口返回的数据行可见性，普通成员无法查询他人记录。',
      testableClause: '服务端接口按角色过滤返回记录的可见性。',
    },
    nfrRealClickRequirement: {
      id: 'NFR-007',
      category: 'usability',
      requirement: '用户在页面点击取消按钮后，列表立即同步移除已取消预约。',
      testableClause: '页面点击取消按钮后列表立即同步更新。',
    },
  };
}

export function buildR4RecoveryOscillationFixture() {
  return {
    id: 'R4',
    title: '阻塞恢复、无关通过数干扰、A→B→A 振荡与取消约束',
    candidateCommit: FIXTURE_COMMIT,
    sourceHash: FIXTURE_SOURCE_HASH,
    blockerA: {
      businessKey: 'booking:last-seat:overbook',
      target: 'src/reservations.mjs',
      title: '并发预约最后一名额允许两人同时成功',
      firstAssertion: 'Expected 1 successful booking, received 2',
    },
    blockerB: {
      businessKey: 'booking:refund:double-credit',
      target: 'src/reservations.mjs',
      title: '重复取消同一预约导致二次退款',
      firstAssertion: 'Expected balance 3, received 4',
    },
  };
}

export function buildR5ConcurrencyLastSeatFixture() {
  return {
    id: 'R5',
    title: '最后一名额并发抢占、扣次不变量与同库重启持久化',
    candidateCommit: FIXTURE_COMMIT,
    sourceHash: FIXTURE_SOURCE_HASH,
    initialState: {
      scheduleId: 'CLS-001',
      seatsRemaining: 1,
      members: {
        memberA: { balance: 3 },
        memberB: { balance: 3 },
      },
      startsAtMinutesFromNow: 120,
    },
    cases: {
      serialOnly: {
        concurrentWrites: false,
        statuses: [201, 400],
        seatsAfter: 0,
        balancesAfter: { memberA: 2, memberB: 3 },
        activeBookings: 1,
        restartReads: 1,
      },
      bothSucceeded: {
        concurrentWrites: true,
        statuses: [201, 201],
        seatsAfter: -1,
        balancesAfter: { memberA: 2, memberB: 2 },
        activeBookings: 2,
        restartReads: 1,
      },
      failedMemberCharged: {
        concurrentWrites: true,
        statuses: [201, 400],
        seatsAfter: 0,
        balancesAfter: { memberA: 2, memberB: 2 },
        activeBookings: 1,
        restartReads: 1,
      },
      lostAfterRestart: {
        concurrentWrites: true,
        statuses: [201, 400],
        seatsAfter: 0,
        balancesAfter: { memberA: 2, memberB: 3 },
        activeBookings: 1,
        restartReads: 0,
      },
      validImplementation: {
        concurrentWrites: true,
        statuses: [201, 400],
        seatsAfter: 0,
        balancesAfter: { memberA: 2, memberB: 3 },
        activeBookings: 1,
        restartReads: 1,
      },
    },
  };
}

export function buildR6MultiStackHealthVsBusinessFixture() {
  return {
    id: 'R6',
    title: '纯 API 多栈健康检查与真实业务验收分离',
    candidateCommit: FIXTURE_COMMIT,
    sourceHash: FIXTURE_SOURCE_HASH,
    stacks: [
      { archetypeId: 'api-service', stackId: 'node-express-api' },
      { archetypeId: 'api-service', stackId: 'python-fastapi-api' },
      { archetypeId: 'api-service', stackId: 'go-gin-api' },
      { archetypeId: 'api-service', stackId: 'java-spring-api' },
    ],
    spec: {
      appName: 'booking-api',
      requirements: [
        { id: 'REQ-001', title: '创建预约', description: 'POST /bookings 返回 201 并持久化记录' },
        { id: 'REQ-002', title: '查询预约列表', description: 'GET /bookings 返回 200 与已创建记录' },
        { id: 'REQ-003', title: '取消预约', description: 'DELETE /bookings/1 返回 204 并移除记录' },
      ],
      apiRoutes: ['GET /healthz', 'POST /bookings', 'GET /bookings', 'DELETE /bookings/:id'],
    },
    testPlan: {
      testMatrix: [
        { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: 'POST /bookings 创建预约并持久化', expectedResult: '返回 201 且回读存在该预约' },
        { id: 'TM-002', reqId: 'REQ-002', viewport: 'api', inputType: 'positive', scenario: 'GET /bookings 查询预约列表', expectedResult: '返回 200 且包含目标预约' },
        { id: 'TM-003', reqId: 'REQ-003', viewport: 'api', inputType: 'positive', scenario: 'DELETE /bookings/1 取消预约', expectedResult: '返回 204 且回读列表不再包含该预约' },
      ],
    },
    businessCases: [
      {
        id: 'BIZ-001',
        name: '[REQ-001][TM-001] 创建预约并回读持久化',
        reqIds: ['REQ-001'],
        matrixIds: ['TM-001'],
        method: 'POST',
        path: '/bookings',
        body: { memberId: 'memberA', slotId: 'slot-1' },
        expectedStatus: 201,
        readback: { method: 'GET', path: '/bookings', expectedStatus: 200, expectContains: 'slot-1' },
      },
      {
        id: 'BIZ-002',
        name: '[REQ-002][TM-002] 查询预约列表',
        reqIds: ['REQ-002'],
        matrixIds: ['TM-002'],
        method: 'GET',
        path: '/bookings',
        expectedStatus: 200,
        expectContains: 'slot-1',
      },
      {
        id: 'BIZ-003',
        name: '[REQ-003][TM-003] 取消预约并确认移除',
        reqIds: ['REQ-003'],
        matrixIds: ['TM-003'],
        method: 'DELETE',
        path: '/bookings/1',
        expectedStatus: 204,
        readback: { method: 'GET', path: '/bookings', expectedStatus: 200, expectNotContains: 'slot-1' },
      },
    ],
  };
}

export function loadAllComplexDeliveryFixtures() {
  return {
    R1: buildR1ErrorCodeConflictFixture(),
    R2: buildR2ReadbackAuthFixture(),
    R3: buildR3BorrowingDeskMatrixFixture(),
    R4: buildR4RecoveryOscillationFixture(),
    R5: buildR5ConcurrencyLastSeatFixture(),
    R6: buildR6MultiStackHealthVsBusinessFixture(),
  };
}

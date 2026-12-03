import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeModelAcceptancePlan } from '../lib/delivery-plan-structure.mjs';
import { validateLightweightAcceptancePlan } from '../lib/lightweight-acceptance.mjs';

function planFixture() {
  return { requirements: [{ id: 'R1', criterion: '创建并查看同一任务。', evidence: ['http', 'browser', 'artifact'] }],
    http: [{ id: 'http-首稿-个人任务管理', sessions: ['会话一'], steps: [
      { id: '创建任务', type: 'request', dependsOn: [], requirementIds: ['R1'],
        request: { id: '创建请求', method: 'POST', path: '/api/tasks', session: '会话一',
          body: { title: '创建任务' }, assertions: [{ id: '创建状态', op: 'status', value: 201 }],
          captures: [{ name: 'taskId', path: '$.id' }] } },
      { id: '读取任务', type: 'request', dependsOn: ['创建任务'], requirementIds: ['R1'],
        request: { id: '读取请求', method: 'GET', path: '/api/tasks/${taskId}', session: '会话一',
          assertions: [{ id: '任务标题', op: 'jsonEquals', path: '$.title', value: '创建任务' }] } },
    ] }],
    browser: [{ id: '浏览器分组', sessions: ['浏览器会话'], steps: [
      { id: '打开首页', session: '浏览器会话', requirementIds: ['R1'], op: 'goto', path: '/' },
      { id: '看到标题', session: '浏览器会话', requirementIds: ['R1'], op: 'text', testId: 'task-title', value: '创建任务' },
    ] }],
    artifacts: [{ id: '项目文档', requirementId: 'R1', artifact: { kind: 'readme', path: 'README.md' } }],
  };
}

test('opaque multilingual identifiers normalize deterministically without altering observed behavior', () => {
  const raw = planFixture();
  assert.throws(() => validateLightweightAcceptancePlan(raw), { code: 'invalid_acceptance_plan' });
  const normalized = normalizeModelAcceptancePlan(raw);
  assert.equal(raw.http[0].id, 'http-首稿-个人任务管理');
  assert.match(normalized.http[0].id, /^group-[a-f0-9]+$/u);
  assert.deepEqual(normalized, normalizeModelAcceptancePlan(normalized));
  assert.deepEqual(normalized, normalizeModelAcceptancePlan(planFixture()));

  const [create, get] = normalized.http[0].steps;
  assert.deepEqual(get.dependsOn, [create.id]);
  assert.equal(create.request.session, normalized.http[0].sessions[0]);
  assert.equal(get.request.session, normalized.http[0].sessions[0]);
  assert.equal(get.request.path, raw.http[0].steps[1].request.path);
  assert.deepEqual(create.request.captures, [{ name: 'taskId', path: '$.id' }]);
  assert.deepEqual(create.request.body, { title: '创建任务' });
  assert.equal(get.request.assertions[0].value, '创建任务');
  assert.equal(normalized.browser[0].steps[1].session, normalized.browser[0].sessions[0]);
  assert.equal(normalized.browser[0].steps[1].testId, 'task-title');
  assert.equal(normalized.browser[0].steps[1].value, '创建任务');
  assert.equal(normalized.artifacts[0].requirementId, 'R1');
  assert.doesNotThrow(() => validateLightweightAcceptancePlan(normalized));
});

test('unresolved references and ambiguous canonical identifiers are rejected', () => {
  const badSession = planFixture();
  badSession.browser[0].steps[0].session = '浏览器会话 ';
  assert.throws(() => normalizeModelAcceptancePlan(badSession), /没有匹配/);

  const badDependency = planFixture();
  badDependency.http[0].steps[1].dependsOn = ['未知步骤'];
  assert.throws(() => normalizeModelAcceptancePlan(badDependency), /没有匹配/);

  const collisions = planFixture();
  collisions.artifacts[0].id = normalizeModelAcceptancePlan(collisions).http[0].id;
  assert.throws(() => normalizeModelAcceptancePlan(collisions), /冲突/);

  const duplicate = planFixture();
  duplicate.http[0].steps[1].request.assertions[0].id = duplicate.http[0].steps[0].request.assertions[0].id;
  assert.throws(() => normalizeModelAcceptancePlan(duplicate), /重复/);
});

test('normalization leaves independent coverage, selectors and assertion rules to the original validator', () => {
  const badSelector = planFixture();
  badSelector.browser[0].steps[1].testId = '任务标题';
  const normalized = normalizeModelAcceptancePlan(badSelector);
  assert.equal(normalized.browser[0].steps[1].testId, '任务标题');
  assert.throws(() => validateLightweightAcceptancePlan(normalized), { code: 'invalid_acceptance_plan' });

  const badStatus = planFixture();
  badStatus.http[0].steps[0].request.assertions[0].value = '201';
  assert.throws(() => validateLightweightAcceptancePlan(normalizeModelAcceptancePlan(badStatus)), { code: 'invalid_acceptance_plan' });

  const badAssertion = planFixture();
  badAssertion.http[0].steps[0].request.assertions[0].id = 'SYS_启动';
  assert.throws(() => normalizeModelAcceptancePlan(badAssertion), /保留/);
});

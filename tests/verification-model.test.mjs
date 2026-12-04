import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { createVerificationModel, MAX_VERIFICATION_REPAIR_DRAFT_BYTES, verificationModelPolicy, verificationRequestEvidence } from '../lib/verification-model.mjs';
import { createVerificationRepairRoutingModel } from '../lib/verification-model-repair-routing.mjs';
import { strictHttpTool, strictHttpWire, strictSlotNames } from '../lib/strict-http-wire.mjs';
import { inspectStagedHttp } from '../lib/staged-http-verification.mjs';
import { assertCompiledManifest, compileManifest, createVerificationControl, inspectVerificationProposal } from '../lib/verification-contract.mjs';

const config = { baseUrl: 'https://model.invalid/v1', model: 'independent-verification', apiKey: 'private-verification-key' };
const binding = { projectId: 'project', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
function input() { return { task: { title: 'Generic resource API', constraints: ['Use the confirmed engineering API'] },
  requirements: [{ id: 'REQ1', text: 'Read a resource identifier' }, { id: 'REQ2', text: 'Submit that identifier' }],
  engineeringContract: { routes: ['GET /objects', 'POST /objects/:id'], responseType: 'application/json' }, binding: { ...binding } }; }
function proposal() { return { version: 1, id: 'generic-resource', name: 'Resource HTTP contract', sessions: ['reader', 'writer'], steps: [
  { id: 'read', type: 'request', dependsOn: [], requirementIds: ['REQ1'], request: { id: 'get', method: 'GET', path: '/objects', session: 'reader',
    assertions: [{ id: 'read_status', op: 'status', value: 200 }, { id: 'id_exists', op: 'jsonExists', path: '$.id' }], captures: [{ name: 'objectId', path: '$.id' }] } },
  { id: 'submit', type: 'request', dependsOn: ['read'], requirementIds: ['REQ2'], request: { id: 'post', method: 'POST', path: '/objects/${objectId}', session: 'writer', body: { id: { $var: 'objectId' } },
    assertions: [{ id: 'submitted', op: 'status', value: 201 }] } },
] }; }
function reply(raw = proposal(), extra = {}) { return envelope(JSON.stringify(raw), extra); }
function envelope(content, { finishReason = 'stop', ...extra } = {}) { return new Response(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }], ...extra })); }
async function withEnv(values, callback) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try { for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await callback(); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}
const masked = error => { assert.equal(error.cause, undefined); assert.ok(!error.message.includes(config.apiKey)); assert.ok(!error.message.includes('private.invalid')); return true; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('one independent request receives only frozen spec/API data and returns unapproved structural proposal', async () => {
  await withEnv({ LLM_JSON_MODE: '1', LLM_THINKING: 'disabled', LLM_MAX_TOKENS: '999999' }, async () => {
    const original = input(); let calls = 0, receipt;
    const result = await createVerificationModel({ config, fetchImpl: async (url, options) => {
      calls++; assert.equal(String(url), config.baseUrl + '/chat/completions'); assert.equal(options.headers.Authorization, `Bearer ${config.apiKey}`);
      const body = JSON.parse(options.body); assert.equal(body.max_tokens, 8192); assert.deepEqual(body.response_format, { type: 'json_object' }); assert.deepEqual(body.thinking, { type: 'disabled' });
      assert.deepEqual(JSON.parse(body.messages[1].content), original); assert.equal(options.body.includes(config.apiKey), false);
      assert.ok(Buffer.byteLength(options.body) <= verificationModelPolicy.requestBytes);
      for (const required of ['结构意义', '编码前', 'requirements', 'engineeringContract', 'concurrent', 'restart', 'jsonEquals', '$var', 'Shell', 'SQL', '4096', '200']) assert.ok(body.messages[0].content.includes(required), required);
      assert.equal(Object.hasOwn(options, 'onReceipt'), false);
      return reply(undefined, { usage: { prompt_tokens: 31, completion_tokens: 42 }, model: 'untrusted-provider-name' });
    } })({ ...original, onReceipt: value => { receipt = value; } });
    assert.equal(calls, 1); assert.deepEqual(result, { proposal: proposal(), model: config.model, usage: { inputTokens: 31, outputTokens: 42 }, policyHash: verificationModelPolicy.hash, coverage: 'structural_only' });
    assert.deepEqual(Object.keys(receipt), ['model', 'finishReason', 'usage', 'content']); assert.equal(receipt.model, config.model); assert.equal(receipt.finishReason, 'stop');
    assert.equal(receipt.content, JSON.stringify(proposal())); assert.equal(Object.hasOwn(result, 'passed'), false); assert.equal(Object.hasOwn(result, 'approval'), false);
    assert.throws(() => assertCompiledManifest(result.proposal, binding), /可信/u);
    assert.match(result.policyHash, /^[a-f0-9]{64}$/u);
  });
});

test('a distinct repair request receives the failed draft and diagnostic and reuses the stage verifier', async () => {
  const confirmed = { ...input(), generationStage: 'http' };
  const failedDraft = { ...proposal(), limits: { steps: 40, timeoutMs: 60000 } };
  const retryFeedback = '接口清单的 limits 只能保留 timeoutMs 和 requestTimeoutMs。';
  const repair = { fromProposalId: 'failed-http-attempt', proposal: failedDraft };
  const corrected = { ...proposal(), limits: { timeoutMs: 60000 } };
  const requests = [], receipts = [];
  const submit = createVerificationModel({ config, fetchImpl: async (_url, { body }) => {
    const request = JSON.parse(body);
    requests.push({ prompt: request.messages[0].content, context: JSON.parse(request.messages[1].content), tools: request.tools });
    return reply([failedDraft, corrected, { ...corrected, passed: true }][requests.length - 1]);
  } });
  const onReceipt = receipt => { receipts.push(receipt); };
  await assert.rejects(submit({ ...confirmed, onReceipt }), { code: 'invalid_model_response' });
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0].context, 'repair'), false);
  assert.equal(receipts[0].content, JSON.stringify(failedDraft));

  const result = await submit({ ...confirmed, repair, retryFeedback, onReceipt });
  assert.equal(requests.length, 2);
  assert.match(requests[1].prompt, /^你是独立验收清单修订 Agent/u);
  assert.match(requests[1].prompt, /不可删掉有效检查、放宽期望值/u);
  assert.match(requests[1].prompt, /根字段为 version、id、name、sessions、steps/u);
  assert.deepEqual(requests[1].context.repair, repair);
  assert.equal(requests[1].context.retryFeedback, retryFeedback);
  assert.deepEqual(requests[1].context.binding, confirmed.binding);
  assert.equal(requests[1].tools, undefined);
  assert.deepEqual(result.proposal, corrected);
  assert.deepEqual(result.proposal.steps, failedDraft.steps);
  assert.equal(result.coverage, 'structural_only');
  assert.equal(Object.hasOwn(result, 'approval'), false);

  await assert.rejects(submit({ ...confirmed, retryFeedback: '上一稿无可读取对象。',
    repair: { ...repair, proposal: null }, onReceipt }), { code: 'invalid_model_response' });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].context.repair.proposal, null);
  assert.equal(receipts.length, 3);
});

test('a full browser draft without order proof receives a grounded four-step repair after upstream drag', async () => {
  const requirements = [{ id: 'MOVE', text: '拖拽换列并刷新后保持' }, { id: 'SORT', text: '截止日期排序' }];
  const requirementIds = requirements.map(item => item.id);
  const step = (id, op, fields) => ({ id, op, session: 'owner', requirementIds: ['MOVE'], ...fields });
  const observed = (id, testId, value) => step(id, 'containsItem', { testId, itemTestId: 'task-item', value });
  const steps = [step('open', 'goto', { path: '/' }), observed('first-item', 'board-todo', 'A'),
    observed('retained-item', 'board-todo', 'B'), observed('deleted-item', 'board-todo', 'C'),
    step('delete', 'click', { testId: 'task-delete-button', itemTestId: 'task-item', sourceText: 'C' }),
    step('move', 'drag', { testId: 'task-item', targetTestId: 'board-doing', sourceText: 'A' }),
    observed('after-move', 'board-doing', 'A'), step('reload', 'goto', { path: '/' }), observed('persisted-move', 'board-doing', 'A')];
  const limit = verificationModelPolicy.browserStepLimit;
  const previous = { version: 1, sessions: ['owner'], steps: [...steps, ...Array.from({ length: limit - steps.length }, (_, index) =>
    step(`visible-${index}`, 'visible', { testId: 'board-todo', value: true }))] };
  const confirmed = { binding, requirements, generationStage: 'browser', dragRequirements: ['MOVE'],
    task: { dependencyExecution: true, tasks: [
      { id: 'movement', dependsOn: [], requirementIds: ['MOVE'], writePaths: ['public/index.html'], outputs: ['看板'] },
      { id: 'query', dependsOn: ['movement'], requirementIds: ['SORT'], writePaths: ['public/query.js'], outputs: ['列表排序'] },
    ] },
    engineeringContract: {
      routes: [{ method: 'GET', path: '/api/tasks', request: 'sort 可选 due_asc 或 due_desc。', requirementIds: ['SORT'] }],
      views: [{ path: '/', requirementIds, selectors: [{ testId: 'board-todo', role: 'list' }, { testId: 'board-doing', role: 'list' },
        { testId: 'task-item', role: 'listitem' }, { testId: 'task-delete-button', role: 'button' }, { testId: 'sort-select', role: 'combobox' }] }],
    },
    retryFeedback: '排序缺少结果。', repair: { fromProposalId: 'no-order', proposal: previous }, onReceipt: async () => {},
  };
  let captured, prompt;
  const submit = createVerificationRepairRoutingModel({ config, fetchImpl: async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    prompt = messages[0].content;
    captured = JSON.parse(messages[1].content);
    return reply(previous);
  } });
  await assert.rejects(submit(confirmed), { code: 'invalid_model_response' });
  assert.match(captured.retryFeedback, /SORT.*first-item.*retained-item.*board-todo.*move.*persisted-move/u);
  assert.doesNotMatch(captured.retryFeedback, /deleted-item/u);
  assert.match(captured.retryFeedback, /放在前置验收之后.*sort-select.*select due_asc.*itemOrder\(board-todo, task-item\).*select due_desc/u);
  assert.match(captured.retryFeedback, /保留其它实际业务断言、异常及持久化结果.*不超过 60 步/u);
  assert.match(prompt, /先为 browserProofReservations 的每组完整结果链保留步骤/u);
  assert.deepEqual(captured.browserProofReservations.map(({ requirementIds, steps }) => ({ requirementIds, steps })), [
    { requirementIds: ['MOVE'], steps: ['drag', 'containsItem', 'goto', 'containsItem'] },
    { requirementIds: ['SORT'], steps: ['click/select', 'itemOrder', 'click/select', 'itemOrder'] },
  ]);
  assert.deepEqual(captured.repair.proposal, previous);
  assert.equal(captured.browserRepairBaseline, undefined);

  const missingEnum = structuredClone(confirmed.engineeringContract);
  missingEnum.routes[0].request = 'sort 可选 due_asc。';
  await assert.rejects(submit({ ...confirmed, engineeringContract: missingEnum }), { code: 'invalid_model_response' });
  assert.doesNotMatch(captured.retryFeedback, /预留完整的四步结果链/u);
  const nonPrerequisite = structuredClone(confirmed.task);
  nonPrerequisite.tasks[1].dependsOn = [];
  await assert.rejects(submit({ ...confirmed, task: nonPrerequisite }), { code: 'invalid_model_response' });
  assert.doesNotMatch(captured.retryFeedback, /预留完整的四步结果链/u);
});

test('staged HTTP receives exact owned routes and the foundation requirements before selecting dependencies', async () => {
  const confirmed = { ...input(), requirements: [...input().requirements, { id: 'REQ3', text: 'List optional details' },
    { id: 'REQ4', text: 'Display a summary' }, { id: 'REQ5', text: 'Read saved resources after a restart' }],
  generationStage: 'http', task: { dependencyExecution: true, tasks: [
    { id: 'foundation', dependsOn: [], requirementIds: ['REQ1', 'REQ5'], writePaths: ['src/read.mjs'], outputs: ['src/read.mjs provides GET /objects'] },
    { id: 'write', dependsOn: ['foundation'], requirementIds: ['REQ2'], writePaths: ['src/write.mjs'], outputs: ['src/write.mjs provides POST /objects/:id'] },
  ] }, engineeringContract: { routes: [
    { method: 'GET', path: '/objects', requirementIds: ['REQ1', 'REQ5'] },
    { method: 'POST', path: '/objects/:parameter', requirementIds: ['REQ2'] },
  ] } };
  const submit = createVerificationModel({ config, fetchImpl: async (_url, { body }) => {
    const { messages: [instructions, request] } = JSON.parse(body);
    const context = JSON.parse(request.content);
    assert.deepEqual(context.initialHttpTask, { taskId: 'foundation', requirementIds: ['REQ1', 'REQ5'], routes: [{ method: 'GET', path: '/objects' }] });
    assert.deepEqual(context.requirements.map(item => item.id), ['REQ1', 'REQ2', 'REQ5']);
    assert.deepEqual(context.ownedHttpRoutes, [
      { taskId: 'foundation', method: 'GET', path: '/objects', expectedStatus: '2xx', requirementIds: ['REQ1', 'REQ5'] },
      { taskId: 'write', method: 'POST', path: '/objects/:parameter', expectedStatus: '2xx', requirementIds: ['REQ2'] },
    ]);
    assert.match(instructions.content, /接口统计断言按 engineeringContract\.routes.*JSON 类型、单位与范围/u);
    assert.doesNotMatch(instructions.content, /生成浏览器 text 断言/u);
    assert.match(instructions.content, /restart 仅依赖该基础 POST/u);
    return reply();
  } });
  assert.equal((await submit(confirmed)).coverage, 'structural_only');
});

test('checklist repair refuses unsafe or oversized draft input before sending any request', async () => {
  const confirmed = { ...input(), retryFeedback: '请修订失败稿的字段。' };
  const repair = { fromProposalId: 'failed-first', proposal: proposal() };
  const encodedKey = [...config.apiKey].map(character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  let calls = 0, invoked = 0;
  const getter = Object.defineProperty({}, 'name', { enumerable: true, get() { invoked++; return 'unsafe'; } });
  const submit = createVerificationModel({ config, fetchImpl: async () => { calls++; return reply(); } });
  for (const invalid of [
    { ...repair, proposal: 'raw malformed response' },
    { ...repair, proposal: [] },
    { ...repair, proposal: getter },
    { ...repair, proposal: { name: config.apiKey } },
    { ...repair, proposal: { name: encodedKey } },
    { ...repair, proposal: { title: 'x'.repeat(MAX_VERIFICATION_REPAIR_DRAFT_BYTES) } },
    { ...repair, fromProposalId: '../unsafe' },
    { ...repair, approved: true },
  ]) await assert.rejects(submit({ ...confirmed, repair: invalid }), error => error.code === 'invalid_input' && masked(error));
  await assert.rejects(submit({ ...input(), repair }), { code: 'invalid_input' });
  assert.equal(calls, 0);
  assert.equal(invoked, 0);
});

test('pure inspection exports ordinary definitions without granting approval or execution brands', () => {
  const raw = proposal(), args = { proposal: raw, requirements: ['REQ1', 'REQ2'], binding };
  const definition = inspectVerificationProposal(args); assert.equal(Object.getPrototypeOf(definition), Object.prototype);
  assert.throws(() => assertCompiledManifest(definition, binding), /可信/u); assert.throws(() => compileManifest({ ...args, approval: definition }), /可信/u);
  raw.steps[0].request.path = '/changed'; assert.equal(definition.steps[0].request.path, '/objects');
  const control = createVerificationControl(), approval = control.approve({ ...args, proposal: proposal() });
  const manifest = compileManifest({ ...args, proposal: proposal(), approval });
  assert.throws(() => assertCompiledManifest(manifest, binding), /编码阶段/u); control.beginCoding(approval); assert.equal(assertCompiledManifest(manifest, binding), manifest);
});
test('large confirmed plans have a bounded response allowance without dropping requirement coverage', async () => {
  const original = input();
  original.engineeringContract.views = [{ requirementIds: ['REQ2', 'UNKNOWN'] }, { requirementIds: ['REQ2', 'REQ6'] }];
  original.requirements = Array.from({ length: 16 }, (_, index) => ({ id: `REQ${index + 1}`, text: `Explicit contract requirement ${index + 1}` }));
  const raw = proposal();
  raw.steps[0].requirementIds = original.requirements.slice(0, 8).map(requirement => requirement.id);
  raw.steps[1].requirementIds = original.requirements.slice(8).map(requirement => requirement.id);
  let calls = 0;
  const model = createVerificationModel({ config, fetchImpl: async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    assert.equal(body.max_tokens, 16384);
    assert.deepEqual(JSON.parse(body.messages[1].content).requirements, original.requirements);
    assert.deepEqual(JSON.parse(body.messages[1].content).browserObligations, ['REQ2', 'REQ6']);
    assert.match(body.messages[0].content, /HTTP 目标 30 至 37 步/u);
    assert.match(body.messages[0].content, /重启后重新读取/u);
    return reply(raw);
  } });
  const result = await model(original);
  assert.equal(calls, 1);
  assert.deepEqual(result.proposal.steps.flatMap(step => step.requirementIds), original.requirements.map(requirement => requirement.id));
});
test('a staged browser request below the large-plan threshold lists view requirements', async () => {
  const original = input();
  original.requirements[1].text = '响应式页面\n页面主体适配小屏。';
  original.engineeringContract.views = [{ requirementIds: ['REQ2'] }, { requirementIds: ['REQ2', 'REQ1'] }];
  const raw = { version: 1, sessions: ['main'], steps: [
    { id: 'open', session: 'main', requirementIds: ['REQ1'], op: 'goto', path: '/objects.html' },
    { id: 'result', session: 'main', requirementIds: ['REQ1', 'REQ2'], op: 'text', testId: 'objects', value: 'Objects' },
  ] };
  const model = createVerificationModel({ config, fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.max_tokens, verificationModelPolicy.maxTokens);
    assert.deepEqual(JSON.parse(body.messages[1].content).browserObligations, ['REQ2', 'REQ1']);
    return reply(raw);
  } });
  const request = { ...original, generationStage: 'browser', confirmedRequirementCount: 15 };
  await assert.rejects(model(request), { code: 'invalid_model_response' });
  raw.steps.push({ id: 'width', session: 'main', requirementIds: ['REQ2'], op: 'fitsViewport', testId: 'objects' });
  const result = await model(request);
  assert.deepEqual(result.proposal, raw);
});
test('browser verification receives the exact rendered metric format alongside the numeric API contract', async () => {
  const request = { ...input(), generationStage: 'browser' };
  const rendered = '/objects.html 的 data-testid=completion 用整数百分比，0.25 显示为 25%。';
  const response = 'completion: JSON 数字，比例 0–1。';
  request.task.tasks = [{ id: 'objects', outputs: [rendered] }];
  request.engineeringContract = {
    routes: [{ method: 'GET', path: '/objects', response, requirementIds: ['REQ1'] }],
    views: [{ path: '/objects.html', selectors: [{ testId: 'completion', role: 'status' }], requirementIds: ['REQ1', 'REQ2'] }],
  };
  const raw = { version: 1, sessions: ['main'], steps: [
    { id: 'open', session: 'main', requirementIds: ['REQ1'], op: 'goto', path: '/objects.html' },
    { id: 'result', session: 'main', requirementIds: ['REQ1', 'REQ2'], op: 'text', testId: 'completion', value: '25%' },
  ] };
  const model = createVerificationModel({ config, fetchImpl: async (_url, { body }) => {
    const { messages: [instructions, user] } = JSON.parse(body);
    const context = JSON.parse(user.content);
    assert.deepEqual(context.task.tasks[0].outputs, [rendered]);
    assert.equal(context.engineeringContract.routes[0].response, response);
    assert.match(instructions.content, /任务 outputs 中对应页面和 data-testid 的完整可见文本格式/u);
    assert.match(instructions.content, /text\.value 是字符串 25%/u);
    assert.match(instructions.content, /当前主题选择器读取工程 outputs 确认的深浅文字或值.*刷新后的同一读数/u);
    return reply(raw);
  } });
  assert.deepEqual((await model(request)).proposal, raw);
});

test('staged browser guards selectors on the actual page and uses the declared combobox operation', async () => {
  const original = input();
  original.engineeringContract.views = [
    { path: '/board', requirementIds: ['REQ1'], selectors: [{ testId: 'cards', role: 'list' }] },
    { path: '/filters', requirementIds: ['REQ2'], selectors: [{ testId: 'priority', role: 'combobox' }, { testId: 'results', role: 'list' }] },
  ];
  const raw = { version: 1, sessions: ['main'], steps: [
    { id: 'board', session: 'main', requirementIds: ['REQ1'], op: 'goto', path: '/board' },
    { id: 'board-result', session: 'main', requirementIds: ['REQ1'], op: 'count', testId: 'cards', value: 1 },
    { id: 'filters', session: 'main', requirementIds: ['REQ2'], op: 'goto', path: '/filters' },
    { id: 'select-priority', session: 'main', requirementIds: ['REQ2'], op: 'fill', testId: 'priority', value: 'high' },
    { id: 'filter-result', session: 'main', requirementIds: ['REQ2'], op: 'count', testId: 'cards', value: 1 },
  ] };
  const model = createVerificationModel({ config, fetchImpl: async () => reply(raw) });
  const request = { ...original, generationStage: 'browser' };
  await assert.rejects(model(request), { code: 'invalid_model_response' });
  raw.steps[4].testId = 'results';
  const expected = structuredClone(raw);
  expected.steps[3].op = 'select';
  assert.deepEqual((await model(request)).proposal, expected);
  assert.equal(raw.steps[3].op, 'fill');
  const joint = { ...proposal(), browser: raw };
  let receipt;
  const jointModel = createVerificationModel({ config, fetchImpl: async (_url, options) => {
    assert.match(JSON.parse(options.body).messages[0].content, /select（加testId,value为已声明选项/u);
    return reply(joint);
  } });
  assert.deepEqual((await jointModel({ ...original, onReceipt: value => { receipt = value; } })).proposal, { ...joint, browser: expected });
  assert.equal(JSON.parse(receipt.content).browser.steps[3].op, 'fill');
  raw.steps[3].testId = 'results';
  // The compiler changes only actions on a genuinely approved combobox.
  assert.equal((await model(request)).proposal.steps[3].op, 'fill');
});
test('native browser repair saves the raw bounded patch before expanding against the fixed baseline', async () => {
  const original = input();
  original.engineeringContract.views = [
    { path: '/board', requirementIds: ['REQ1'], selectors: [{ testId: 'cards', role: 'list' }] },
    { path: '/filters', requirementIds: ['REQ2'], selectors: [{ testId: 'results', role: 'list' }] },
  ];
  const [board, cards, filters, results] = [
    { id: 'board', session: 'main', requirementIds: ['REQ1'], op: 'goto', path: '/board' },
    { id: 'cards', session: 'main', requirementIds: ['REQ1'], op: 'text', testId: 'cards', value: 'Original fixture' },
    { id: 'filters', session: 'main', requirementIds: ['REQ2'], op: 'goto', path: '/filters' },
    { id: 'results', session: 'main', requirementIds: ['REQ2'], op: 'count', testId: 'results', value: 1 },
  ];
  const baseline = { version: 1, sessions: ['main'], steps: [board, cards, filters, results] };
  const replacement = { id: cards.id, changes: { value: 'Corrected fixture' } };
  const patch = { replacements: [replacement], order: ['board', 'cards', 'filters', 'results'] };
  let raw = JSON.stringify(patch, null, 2), receipt, dispatched = 0;
  const request = { ...original, generationStage: 'browser', retryFeedback: '修正示例文本。',
    repair: { fromProposalId: 'earlier-failed', proposal: null }, browserRepairBaseline: baseline, onReceipt: value => { receipt = value; } };
  const model = createVerificationModel({ config, fetchImpl: async (_url, options) => {
    dispatched++;
    const [system, user] = JSON.parse(options.body).messages;
    assert.match(system.content, /\{replacements:\[\{id,changes\}\],order\?:/u);
    assert.doesNotMatch(system.content, /只输出一个裸 JSON 对象 \{version:1/u);
    assert.deepEqual(JSON.parse(user.content).browserRepairBaseline, baseline);
    return envelope(raw);
  } });
  const result = await model(request);
  assert.deepEqual(result.proposal.steps, [board, { ...cards, value: replacement.changes.value }, filters, results]);
  assert.equal(result.coverage, 'structural_only');
  assert.equal(receipt.content, raw);
  assert.equal(baseline.steps[1].value, 'Original fixture');
  assert.throws(() => assertCompiledManifest(result.proposal, binding));

  for (const invalidPatch of [{ replacements: [{ id: 'cards', changes: { testId: 'results' } }] },
    { ...patch, order: ['board', 'filters', 'cards', 'results'] }]) {
    raw = JSON.stringify(invalidPatch);
    receipt = null;
    await assert.rejects(model(request), { code: 'invalid_model_response' });
    assert.equal(receipt.content, raw, 'the exact rejected patch is also in the receipt');
  }
  await assert.rejects(model({ ...request, generationStage: 'http' }), { code: 'invalid_input' });
  await assert.rejects(model({ ...request, onReceipt: undefined }), { code: 'invalid_input' });
  await assert.rejects(model({ ...request, browserRepairBaseline: { ...baseline, steps: [cards, filters, results] } }), { code: 'invalid_input' });
  await assert.rejects(model({ ...request, browserRepairBaseline: { ...baseline, steps: [board, { ...cards, value: config.apiKey }, filters, results] } }), { code: 'invalid_input' });
  assert.equal(dispatched, 3, 'invalid internal bindings never go to the provider');
});
test('native proposal adapter can return a frozen-before-coding delayed-load regression as data, never an execution verdict', async () => {
  const raw = proposal(); raw.browser = { version: 1, sessions: ['race'], steps: [{ id: 'retained-create', session: 'race', requirementIds: ['REQ1', 'REQ2'], op: 'createWithDelayedLoad', path: '/objects.html', loadPath: '/objects', inputTestId: 'object-name', submitTestId: 'object-create', listTestId: 'object-list', countTestId: 'object-count', value: 'Created object', expectedCount: 1 }] };
  let calls = 0; const result = await createVerificationModel({ config, fetchImpl: async (_url, options) => { calls++; const prompt = JSON.parse(options.body).messages[0].content;
    for (const term of ['createWithDelayedLoad', 'loadPath', 'expectedCount', '同一REST', '不泛化所有表单', '编码前']) assert.ok(prompt.includes(term), term); return reply(raw); } })({ ...input(), onReceipt: () => {} });
  assert.equal(calls, 1); assert.equal(result.coverage, 'structural_only'); assert.equal(result.proposal.browser.steps[0].expectedCount, 1); assert.throws(() => assertCompiledManifest(result.proposal, binding));
  const value = { proposal: result.proposal, requirements: ['REQ1', 'REQ2'], binding }, control = createVerificationControl(), approval = control.approve(value), manifest = compileManifest({ ...value, approval });
  const changed = structuredClone(result.proposal); changed.browser.steps[0].expectedCount = 2; assert.throws(() => compileManifest({ ...value, proposal: changed, approval }));
  control.beginCoding(approval); assert.equal(assertCompiledManifest(manifest, binding), manifest);
});

test('caller edits and receipt mutations never change the frozen request, validation inputs or output usage', async () => {
  const original = input(), expected = structuredClone(original), settings = { ...config }; let calls = 0;
  const model = createVerificationModel({ config: settings, fetchImpl: async (_url, options) => {
    calls++; assert.deepEqual(JSON.parse(JSON.parse(options.body).messages[1].content), expected);
    original.task.title = 'changed'; original.engineeringContract.routes = []; original.requirements[0].id = 'CHANGED'; original.binding.planRevision = 'd'.repeat(64);
    return reply(undefined, { usage: { prompt_tokens: 3, completion_tokens: 4 } });
  } });
  settings.model = 'caller-edited-config';
  const sink = receipt => { receipt.model = 'changed'; receipt.content = '{}'; receipt.usage.inputTokens = 999; };
  sink.toJSON = () => assert.fail('receipt function must not be serialized');
  const result = await model({ ...original, onReceipt: sink }); assert.equal(calls, 1); assert.equal(result.model, config.model); assert.deepEqual(result.proposal, proposal()); assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 4 });
});

test('getters, toJSON, cycles, custom arrays, symbols and non-JSON inputs are rejected before any request', async () => {
  let calls = 0, invoked = 0;
  const model = createVerificationModel({ config, fetchImpl: async () => { calls++; return reply(); } });
  const top = input(); Object.defineProperty(top, 'task', { enumerable: true, get() { invoked++; return 'bad'; } });
  const nested = input(); Object.defineProperty(nested.task, 'hidden', { enumerable: true, get() { invoked++; return 'bad'; } });
  const req = input(); Object.defineProperty(req.requirements[0], 'text', { enumerable: true, get() { invoked++; return 'bad'; } });
  const toJSON = input(); toJSON.task.toJSON = () => { invoked++; return 'bad'; };
  const method = input(); Object.defineProperty(method.requirements, 'map', { value() { invoked++; return []; } });
  const prototype = input(); Object.setPrototypeOf(prototype.requirements, { map() { invoked++; return []; } });
  const cycle = input(); cycle.task.self = cycle.task;
  const symbol = input(); symbol.task[Symbol('hidden')] = 'not data';
  const sparse = input(); delete sparse.requirements[0];
  for (const value of [top, nested, req, toJSON, method, prototype, cycle, symbol, sparse, undefined, null, []]) await assert.rejects(model(value));
  const factory = {}; Object.defineProperty(factory, 'config', { enumerable: true, get() { invoked++; return config; } }); assert.throws(() => createVerificationModel(factory));
  assert.throws(() => createVerificationModel({ config, fetchImpl: null })); assert.throws(() => createVerificationModel({ config: null }));
  assert.equal(calls, 0); assert.equal(invoked, 0);
});

test('context types, bounds, bindings and forbidden candidate/results fields fail before sending', async () => {
  let calls = 0; const model = createVerificationModel({ config, fetchImpl: async () => { calls++; return reply(); } });
  const mutations = [value => { value.task = ''; }, value => { value.engineeringContract = {}; }, value => { value.task = []; }, value => { value.requirements = []; },
    value => { value.requirements.push(value.requirements[0]); }, value => { value.requirements[0].text = ''; }, value => { value.requirements[0].id = true; }, value => { value.requirements[0].extra = 'not allowed'; },
    value => { value.binding.specRevision = 'old'; }, value => { value.task.n = Infinity; }, value => { value.task.n = NaN; }, value => { value.task.text = '\ud800'; },
    value => { value.task.text = 'x'.repeat(128 * 1024); }, value => { value.requirements[0].text = 'x'.repeat(8193); }, value => { value.task.rows = Array(2001).fill(1); },
    value => { value.task.n = {}; let current = value.task.n; for (let i = 0; i < 17; i++) current = current.next = {}; },
    ...['files', 'code', 'testResults', 'passed', 'approval', 'candidate'].map(key => value => { value[key] = 'must not be sent'; })];
  for (const mutate of mutations) { const value = input(); mutate(value); await assert.rejects(model(value), masked); }
  for (const signal of [null, {}, false]) await assert.rejects(model({ ...input(), signal }), masked);
  await assert.rejects(model({ ...input(), onReceipt: true }), { code: 'receipt_failed' }); assert.equal(calls, 0);
});

test('existing DSL rejects unknown fields, paths, commands, passed, coverage, dependencies and coerced variables', async () => {
  const mutations = [raw => { raw.passed = true; }, raw => { raw.approved = true; }, raw => { raw.commands = ['echo done']; }, raw => { raw.binding = binding; },
    raw => { raw.steps[0].request.headers = { authorization: 'forged' }; }, raw => { raw.steps[0].request.sql = 'SELECT 1'; }, raw => { raw.steps[0].request.script = 'eval()'; },
    raw => { raw.steps[0].request.path = 'https://external.invalid/'; }, raw => { raw.steps[0].request.path = '/%2f%2fexternal.invalid'; }, raw => { raw.steps[0].request.assertions = []; },
    raw => { raw.steps[1].requirementIds = ['REQ1']; }, raw => { raw.steps[1].requirementIds = ['UNKNOWN']; }, raw => { raw.steps[1].dependsOn = []; }, raw => { raw.steps[0].dependsOn = ['submit']; },
    raw => { raw.steps[0].request.captures[0].name = true; }, raw => { raw.steps[1].request.body.id.$var = true; }];
  for (const mutate of mutations) {
    const raw = proposal(); mutate(raw); let calls = 0, receipts = 0;
    await assert.rejects(createVerificationModel({ config, fetchImpl: async () => { calls++; return reply(raw); } })({ ...input(), onReceipt: () => { receipts++; } }), { code: 'invalid_model_response' });
    assert.equal(calls, 1); assert.equal(receipts, 1);
  }
  const numeric = proposal(); numeric.steps[1].request.body = { amount: 13 }; const overflow = JSON.stringify(numeric).replace('"amount":13', '"amount":1e400');
  await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(overflow) })(input()), { code: 'invalid_model_response' });
});

test('staged HTTP preparation completes preceding capture edges only', async () => {
  const staged = { ...input(), generationStage: 'http' };
  const raw = proposal(); raw.steps[1].dependsOn = [];
  const model = value => createVerificationModel({ config, fetchImpl: async () => reply(value) });
  const { proposal: returned } = await model(raw)(staged);
  assert.deepEqual(returned, raw, 'the adapter returns the unchanged provider data');
  const invalid = [
    value => { delete value.steps[0].request.captures; },
    value => { value.steps.reverse(); },
    value => { value.steps[1].request.captures = value.steps[0].request.captures; delete value.steps[0].request.captures; },
    value => { value.steps[1].request.captures = value.steps[0].request.captures; },
    value => { value.steps[0].dependsOn = ['submit']; },
  ];
  for (const mutate of invalid) {
    const unsafe = structuredClone(raw);
    mutate(unsafe);
    await assert.rejects(model(unsafe)(staged), { code: 'invalid_model_response' });
  }
});
test('staged HTTP preserves raw receipts and decodes only canonical non-ASCII UTF-8 query value text', async () => {
  const raw = proposal(), requirements = ['REQ1', 'REQ2'];
  raw.steps[0].request.path = '/objects?q=%E6%9E%B6%E6%9E%84&kind=note';
  const model = createVerificationModel({ config, fetchImpl: async () => reply(raw) });
  const result = await model({ ...input(), generationStage: 'http' });
  assert.deepEqual(result.proposal, raw);
  const normalized = inspectStagedHttp(raw, { requirements, binding }).proposal;
  assert.equal(normalized.steps[0].request.path, '/objects?q=架构&kind=note');
  assert.deepEqual(normalized.steps[0].request.assertions, raw.steps[0].request.assertions);

  for (const invalidPath of ['/objects/%E6%9E%B6', '/objects?%E6%9E%B6=x', '/objects?q=%26a',
    '/objects?q=%20', '/objects?q=%E2%80%AE', '/objects?q=%FF', '/objects?q=%252f', '/objects?q=%E6%9E%B6%2F']) {
    const invalid = structuredClone(raw);
    invalid.steps[0].request.path = invalidPath;
    assert.throws(() => inspectStagedHttp(invalid, { requirements, binding }), {
      code: 'invalid_staged_http', field: 'steps[0].request.path',
    }, invalidPath);
  }
});

test('staged HTTP locates illegal query syntax before asking for a same-stage repair', () => {
  const raw = proposal(), requirements = ['REQ1', 'REQ2'];
  const context = { requirements, binding };
  raw.steps[0].request.path = '/objects?q=架构&sort=due_date:asc';
  const before = structuredClone(raw);
  assert.throws(() => inspectStagedHttp(raw, context), {
    code: 'invalid_staged_http', field: 'steps[0].request.path',
    message: /查询参数 sort 含不可用的冒号.*保留排序方向.*实际次序断言/u,
  });
  assert.deepEqual(raw, before);
  raw.steps[0].request.path = '/objects?q=架构&sort=due_date_asc';
  assert.deepEqual(inspectStagedHttp(raw, context).proposal.steps, raw.steps);
  raw.steps[0].request.path = '/objects/:id';
  assert.throws(() => inspectStagedHttp(raw, context), {
    code: 'invalid_staged_http', field: 'steps[0].request.path', message: /动态路径段用前置步骤捕获的变量/u,
  });
});

test('staged coverage requires the associated method and path despite a claimed requirement tag', () => {
  const requirements = ['REQ1', 'REQ2', 'REQ3'];
  const engineeringContract = { routes: [
    { method: 'GET', path: '/objects', requirementIds: ['REQ1'] },
    { method: 'POST', path: '/objects/:parameter', requirementIds: ['REQ2'] },
  ], views: [{ path: '/workspace', requirementIds: ['REQ3'] }] };
  const raw = proposal();
  raw.steps[0].requirementIds.push('REQ2', 'REQ3');
  raw.steps.splice(1);
  const context = { binding, requirements, engineeringContract };
  const first = inspectStagedHttp(raw, context);
  assert.deepEqual(first.missing, ['REQ2', 'REQ3']);
  const supplement = { sessions: [], steps: proposal().steps.slice(1) };
  const wrongMethod = structuredClone(supplement);
  wrongMethod.steps[0].request.method = 'GET';
  delete wrongMethod.steps[0].request.body;
  assert.throws(() => inspectStagedHttp(wrongMethod, { ...context, previous: first.proposal }), /关联路由或网页/u);
  const second = inspectStagedHttp(supplement, { ...context, previous: first.proposal });
  assert.deepEqual(second.missing, ['REQ3']);
  assert.deepEqual(second.proposal.steps[0], raw.steps[0]);
});

test('HTTP generation rejects successful mutation of a deleted captured record and retains the negative case', () => {
  const draft = proposal();
  const [create, update] = draft.steps;
  create.request.method = 'POST';
  create.request.assertions[0].value = 201;
  update.request.method = 'PATCH';
  update.request.path += '/status';
  update.request.assertions[0].value = 200;
  const remove = { id: 'remove', type: 'request', dependsOn: [create.id], requirementIds: ['REQ1'], request: {
    id: 'delete', method: 'DELETE', path: '/objects/${objectId}', session: 'writer',
    assertions: [{ id: 'deleted', op: 'statusIn', value: [200, 204] }],
  } };
  draft.steps.splice(1, 0, remove);
  update.dependsOn = [remove.id];
  const context = { requirements: ['REQ1', 'REQ2'], binding, engineeringContract: { routes: [
    { method: 'POST', path: '/objects', requirementIds: ['REQ1'] },
    { method: 'DELETE', path: '/objects/:parameter', requirementIds: ['REQ1'] },
    { method: 'PATCH', path: '/objects/:parameter/status', requirementIds: ['REQ2'], errors: [{ status: 404, reason: '记录不存在' }] },
  ] } };
  assert.throws(() => inspectStagedHttp(draft, context), /submit 要求更新已由 remove 删除/u);

  const finalDeletion = structuredClone(draft);
  finalDeletion.steps = [create, { ...update, dependsOn: [create.id] }, { ...remove, dependsOn: [update.id] }];
  assert.deepEqual(inspectStagedHttp(finalDeletion, context).missing, []);
  const negative = structuredClone(draft);
  negative.steps.at(-1).request.assertions[0].value = 404;
  assert.deepEqual(inspectStagedHttp(negative, context).missing, []);
  const separateTenant = structuredClone(draft);
  separateTenant.steps.at(-1).request.session = 'reader';
  assert.deepEqual(inspectStagedHttp(separateTenant, context).missing, []);
  const otherRecord = structuredClone(draft);
  const otherCreate = structuredClone(create);
  otherCreate.id = 'create-other';
  otherCreate.request.id = 'post-other';
  otherCreate.request.captures[0].name = 'otherId';
  otherCreate.request.assertions = [{ id: 'other-created', op: 'status', value: 201 }];
  otherRecord.steps.splice(2, 0, otherCreate);
  otherRecord.steps.at(-1).request.path = '/objects/${otherId}/status';
  assert.deepEqual(inspectStagedHttp(otherRecord, context).missing, []);
  const restoration = structuredClone(context);
  restoration.engineeringContract.routes.at(-1).errors = [{ status: 404, reason: '状态路径不存在' }];
  assert.deepEqual(inspectStagedHttp(draft, restoration).missing, []);
});
test('malformed, blank and nontext proposals retain four-field receipts and known usage before rejection', async () => {
  for (const content of ['{"version":', ' \n\t ', '', '```json\n{}\n```', null, undefined, '{}', '[]']) {
    let receipt;
    await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(content, { usage: { prompt_tokens: 0, completion_tokens: 'bad' } }) })({ ...input(), onReceipt: value => { receipt = value; } }), { code: 'invalid_model_response' });
    assert.deepEqual(receipt, { model: config.model, finishReason: 'stop', usage: { inputTokens: 0, outputTokens: null }, content: typeof content === 'string' ? content : '' });
  }
});

test('finish whitelist produces only safe enums; truncation, unknown and non-stop outcomes never yield proposals', async () => {
  for (const finishReason of ['length', 'content_filter', 'tool_calls', 'function_call', 'insufficient_system_resource', config.apiKey, 1, null, {}]) {
    let receipt;
    await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(JSON.stringify(proposal()), { finishReason }) })({ ...input(), onReceipt: value => { receipt = value; } }), error => error.code === 'abnormal_finish' && masked(error));
    assert.ok(['length', 'content_filter', 'tool_calls', 'function_call', 'insufficient_system_resource', 'unknown'].includes(receipt.finishReason));
    assert.ok(!JSON.stringify(receipt).includes(config.apiKey));
  }
});

test('default LLM settings are reused while unknown/invalid token usage stays null and fixed limits ignore env overrides', async () => {
  await withEnv({ LLM_BASE_URL: config.baseUrl, LLM_MODEL: config.model, LLM_API_KEY: config.apiKey, LLM_JSON_MODE: '0', LLM_THINKING: '', LLM_MAX_TOKENS: '1' }, async () => {
    const result = await createVerificationModel({ fetchImpl: async (_url, options) => { const body = JSON.parse(options.body); assert.equal(body.max_tokens, 8192); assert.equal('response_format' in body, false); assert.equal('thinking' in body, false); return reply(); } })(input());
    assert.deepEqual(result.usage, { inputTokens: null, outputTokens: null });
  });
  for (const usage of [{}, { prompt_tokens: -1, completion_tokens: 1.5 }, { prompt_tokens: '7', completion_tokens: Infinity }, { prompt_tokens: 0, completion_tokens: 9 }, { prompt_tokens: Number.MAX_SAFE_INTEGER + 1, completion_tokens: null }]) {
    const result = await createVerificationModel({ config, fetchImpl: async () => reply(undefined, { usage }) })(input());
    assert.deepEqual(result.usage, { inputTokens: Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens >= 0 ? usage.prompt_tokens : null, outputTokens: Number.isSafeInteger(usage.completion_tokens) && usage.completion_tokens >= 0 ? usage.completion_tokens : null });
  }
});

test('invalid config and injected configured credentials in task/model are rejected without a request', async () => {
  let calls = 0; const fetchImpl = async () => { calls++; return reply(); };
  for (const change of [{ baseUrl: 'file:///private.invalid' }, { baseUrl: 'bad ' + config.apiKey }, { baseUrl: 'https://user:pass@private.invalid/' }, { baseUrl: 'https://private.invalid/?x=1' }, { baseUrl: 'https://private.invalid/#hash' }, { model: '' }, { model: config.apiKey }, { apiKey: 1 }, { timeoutMs: 0 }, { timeoutMs: null }, { timeoutMs: 600_001 }]) await assert.rejects(createVerificationModel({ config: { ...config, ...change }, fetchImpl })(input()), masked);
  const value = input(); value.task.secret = config.apiKey; await assert.rejects(createVerificationModel({ config, fetchImpl })(value), masked);
  await withEnv({ LLM_THINKING: config.apiKey }, async () => { await assert.rejects(createVerificationModel({ config, fetchImpl })(input()), masked); });
  assert.equal(calls, 0);
});

test('HTTP, connection, envelope and stream errors never expose private transport data or create fake receipts', async () => {
  const secret = config.apiKey + ' https://private.invalid/';
  const fetchers = [async () => { throw new Error(secret); }, async () => new Response(secret, { status: 401 }), async () => new Response(secret),
    async () => reply(undefined, { error: { message: secret } }), async () => new Response('[]'), async () => new Response('{"choices":'),
    async () => ({ ok: true, body: null }), async () => ({ ok: true, body: { getReader() { throw new Error(secret); } } }),
    async () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error(secret)); } }))];
  for (const fetchImpl of fetchers) { let receipts = 0; await assert.rejects(createVerificationModel({ config, fetchImpl })({ ...input(), onReceipt: () => { receipts++; } }), masked); assert.equal(receipts, 0); }
});

test('actual response bytes have a 256KiB cap regardless of Content-Length and malformed UTF8 is masked', async () => {
  let cancelled = false, pulls = 0;
  const stream = new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(140 * 1024).fill(97)); }, cancel() { cancelled = true; } });
  await assert.rejects(createVerificationModel({ config, fetchImpl: async () => new Response(stream, { headers: { 'Content-Length': '1' } }) })(input()), { code: 'response_too_large' });
  assert.equal(cancelled, true); assert.ok(pulls <= 3);
  await assert.rejects(createVerificationModel({ config, fetchImpl: async () => new Response(new Uint8Array([0xc3, 0x28])) })(input()), masked);
});

test('configured credential echoes are redacted and rejected including JSON unicode escapes and repeated keys', async () => {
  const literal = proposal(); literal.name = config.apiKey + config.apiKey;
  const escapedKey = [...config.apiKey].map(letter => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const encoded = JSON.stringify(literal).replaceAll(config.apiKey, escapedKey), mixed = JSON.stringify(literal).replace(config.apiKey, escapedKey);
  for (const content of [JSON.stringify(literal), encoded, mixed]) {
    let receipt;
    await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(content) })({ ...input(), onReceipt: value => { receipt = value; } }), { code: 'credential_response' });
    assert.equal(receipt.content.includes(config.apiKey), false); assert.equal(receipt.content.includes(escapedKey), false); assert.match(receipt.content, /REDACTED/u);
    await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(content) })(input()), { code: 'credential_response' });
  }
  let bounded;
  await assert.rejects(createVerificationModel({ config: { ...config, apiKey: '~' }, fetchImpl: async () => envelope('~'.repeat(70000)) })({ ...input(), onReceipt: value => { bounded = value; } }), { code: 'credential_response' });
  assert.ok(Buffer.byteLength(bounded.content) <= verificationModelPolicy.responseBytes); assert.equal(bounded.content.includes('~'), false);
});

test('original credential tokens in overwritten duplicate fields or malformed JSON are rejected before receipt persistence', async () => {
  const escapedKey = config.apiKey.split('').map(letter => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const original = JSON.stringify(proposal());
  const duplicate = original.replace('"name":"Resource HTTP contract"', `"name":"${escapedKey}","name":"Resource HTTP contract"`);
  const escapedDuplicate = original.replace('"name":"Resource HTTP contract"', `"name":"${escapedKey}","na\\u006de":"Resource HTTP contract"`);
  const nestedDuplicate = original.replace('"body":{"id":', `"body":{"id":"${escapedKey}","id":`);
  for (const content of [duplicate, escapedDuplicate, nestedDuplicate]) assert.deepEqual(JSON.parse(content), proposal(), 'the secret is gone from the surviving object, but remains in the original text');
  const malformed = `{"name":"${escapedKey}",`;
  for (const content of [duplicate, escapedDuplicate, nestedDuplicate, malformed]) {
    for (const finishReason of ['stop', 'length', 'content_filter', config.apiKey]) {
      let receipt, calls = 0;
      const model = createVerificationModel({ config, fetchImpl: async () => { calls++; return envelope(content, { finishReason, usage: { prompt_tokens: 13, completion_tokens: 17 } }); } });
      await assert.rejects(model({ ...input(), onReceipt: value => { receipt = value; } }), error => {
        assert.equal(error.code, 'credential_response'); assert.notEqual(error.code, 'invalid_model_response'); return masked(error);
      });
      assert.equal(calls, 1); assert.deepEqual(Object.keys(receipt), ['model', 'finishReason', 'usage', 'content']);
      assert.deepEqual(receipt.usage, { inputTokens: 13, outputTokens: 17 }); assert.equal(receipt.finishReason, finishReason === config.apiKey ? 'unknown' : finishReason);
      const persisted = JSON.parse(JSON.stringify(receipt)); assert.equal(persisted.content, '[REDACTED]');
      assert.equal(persisted.content.includes(escapedKey), false); assert.equal(JSON.stringify(persisted).includes(config.apiKey), false);
      await assert.rejects(model(input()), { code: 'credential_response' }); assert.equal(calls, 2, 'one transport request for each explicit adapter call, no retry');
    }
  }
});

test('leading stray quotes or escape framing reject encoded credentials with safe receipts, never format retries', async () => {
  const { modelContentGuardPolicy } = await import('../lib/model-content-guard.mjs');
  assert.equal(modelContentGuardPolicy.version, 'json-escape-credential-v2');
  const escaped = config.apiKey.split('').map(letter => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const body = JSON.stringify({ ...proposal(), name: config.apiKey }).replaceAll(config.apiKey, escaped);
  for (const [prefix, suffix] of [['"', ''], ['"', '"'], ['\\"', '\\'], ['"\\', '"\\"'], ["'", "'"]]) {
    for (const finishReason of ['stop', 'length', 'content_filter', config.apiKey]) {
      let receipt, calls = 0;
      const model = createVerificationModel({ config, fetchImpl: async () => { calls++; return envelope(prefix + body + suffix, { finishReason, usage: { prompt_tokens: 5, completion_tokens: 7 } }); } });
      await assert.rejects(model({ ...input(), onReceipt: value => { receipt = value; } }), error => {
        assert.equal(error.code, 'credential_response'); assert.notEqual(error.code, 'invalid_model_response'); return masked(error);
      });
      assert.equal(calls, 1); assert.deepEqual(Object.keys(receipt), ['model', 'finishReason', 'usage', 'content']);
      assert.deepEqual(receipt.usage, { inputTokens: 5, outputTokens: 7 }); assert.equal(receipt.finishReason, finishReason === config.apiKey ? 'unknown' : finishReason);
      const stored = JSON.parse(JSON.stringify(receipt)); assert.equal(stored.content, '[REDACTED]'); assert.equal(stored.content.includes(escaped), false);
      await assert.rejects(model(input()), { code: 'credential_response' }); assert.equal(calls, 2, 'one request per explicit adapter call');
    }
    const safe = prefix + JSON.stringify(proposal()) + suffix; let receipt;
    await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(safe) })({ ...input(), onReceipt: value => { receipt = value; } }), { code: 'invalid_model_response' });
    assert.equal(receipt.content, safe, 'nonleaking malformed framing stays byte-for-byte unchanged');
  }
});

test('nonleaking duplicate fields and malformed JSON preserve original receipts and existing unbranded semantics', async () => {
  const duplicate = JSON.stringify(proposal()).replace('"name":"Resource HTTP contract"', '"name":"earlier safe value","name":"Resource HTTP contract"'); let receipt;
  const result = await createVerificationModel({ config, fetchImpl: async () => envelope(duplicate) })({ ...input(), onReceipt: value => { receipt = value; } });
  assert.deepEqual(result.proposal, proposal()); assert.equal(result.coverage, 'structural_only'); assert.equal(receipt.content, duplicate);
  assert.throws(() => assertCompiledManifest(result.proposal, binding), /可信/u);
  const malformed = '{"name":"safe \\u0041",';
  await assert.rejects(createVerificationModel({ config, fetchImpl: async () => envelope(malformed) })({ ...input(), onReceipt: value => { receipt = value; } }), { code: 'invalid_model_response' });
  assert.equal(receipt.content, malformed);
});

test('verification model policy binds the shared guard implementation hash and version', async () => {
  async function policy(version, hash) {
    const script = `import {mock} from 'node:test';mock.module(${JSON.stringify(new URL('../lib/model-content-guard.mjs', import.meta.url).href)},{namedExports:{guardModelContent:()=>{throw new Error('not called')},modelContentGuardPolicy:{version:${JSON.stringify(version)},hash:${JSON.stringify(hash)}}}});const{verificationModelPolicy}=await import(${JSON.stringify(new URL('../lib/verification-model.mjs', import.meta.url).href)});process.stdout.write(verificationModelPolicy.hash);`;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-test-module-mocks', '--input-type=module'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '', errors = ''; const timer = setTimeout(() => { child.kill(); reject(new Error('trusted policy probe timed out')); }, 10000);
      child.stdout.on('data', value => { output += value; }); child.stderr.on('data', value => { errors += value; }); child.once('error', reject);
      child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error(errors)); }); child.stdin.end(script);
    });
  }
  const values = await Promise.all([policy('v1', 'a'.repeat(64)), policy('v1', 'b'.repeat(64)), policy('v2', 'a'.repeat(64))]);
  for (const value of values) assert.match(value, /^[a-f0-9]{64}$/u); assert.equal(new Set(values).size, 3);
});

test('receipt failures remain private and do not become valid proposals or retries', async () => {
  let calls = 0;
  const model = createVerificationModel({ config, fetchImpl: async () => { calls++; return reply(); } });
  await assert.rejects(model({ ...input(), onReceipt: () => { throw new Error(config.apiKey + ' https://private.invalid/'); } }), error => error.code === 'receipt_failed' && masked(error));
  assert.equal(calls, 1);
});

test('pre-abort and cancellation during fetch reject promptly without leaking the reason', async () => {
  let calls = 0; const before = new AbortController(); before.abort(config.apiKey);
  await assert.rejects(createVerificationModel({ config, fetchImpl: async () => { calls++; return reply(); } })({ ...input(), signal: before.signal }), { name: 'AbortError', message: '测试提案模型请求已取消。' }); assert.equal(calls, 0);
  const during = new AbortController();
  const pending = createVerificationModel({ config, fetchImpl: async () => { calls++; queueMicrotask(() => during.abort(config.apiKey)); return new Promise(() => {}); } })({ ...input(), signal: during.signal });
  await assert.rejects(pending, { name: 'AbortError' }); assert.equal(calls, 1);
});

test('cancellation closes pending response reads and prevents late fetch receipts or proposals', async () => {
  let reading, cancelled = false;
  const started = new Promise(resolve => { reading = resolve; }), controller = new AbortController();
  const stream = new ReadableStream({ pull() { reading(); }, cancel() { cancelled = true; } });
  const pending = createVerificationModel({ config, fetchImpl: async () => new Response(stream) })({ ...input(), signal: controller.signal });
  await started; controller.abort(config.apiKey); await assert.rejects(pending, { name: 'AbortError' }); assert.equal(cancelled, true);
  let release, entered, receiptCalls = 0, lateCancelled = false;
  const enteredFetch = new Promise(resolve => { entered = resolve; }), late = new AbortController();
  const later = createVerificationModel({ config, fetchImpl: () => { entered(); return new Promise(resolve => { release = resolve; }); } })({ ...input(), signal: late.signal, onReceipt: () => { receiptCalls++; } });
  await enteredFetch; late.abort(); await assert.rejects(later, { name: 'AbortError' });
  release({ ok: true, body: { cancel: async () => { lateCancelled = true; } } }); await tick(); assert.equal(lateCancelled, true); assert.equal(receiptCalls, 0);
});

test('bounded deadlines cover noncooperative fetch, response reader and receipt sink without automatic retries', async () => {
  for (const stage of ['fetch', 'reader', 'receipt']) {
    let calls = 0; const start = Date.now();
    const model = createVerificationModel({ config: { ...config, timeoutMs: 30 }, fetchImpl: async () => {
      calls++; if (stage === 'fetch') return new Promise(() => {});
      if (stage === 'reader') return { ok: true, body: { getReader() { return { read: () => new Promise(() => {}), cancel: async () => {}, releaseLock() {} }; } } };
      return reply();
    } });
    await assert.rejects(model({ ...input(), onReceipt: stage === 'receipt' ? () => new Promise(() => {}) : undefined }), { name: 'TimeoutError', code: 'model_timeout' });
    assert.equal(calls, 1); assert.ok(Date.now() - start < 1500);
  }
});

test('elapsed deadline is checked before publication even before the timer callback can run', async t => {
  const now = Date.now.bind(Date); let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  const model = createVerificationModel({ config: { ...config, timeoutMs: 1000 }, fetchImpl: async () => reply() });
  await assert.rejects(model({ ...input(), onReceipt: () => { offset = 2000; } }), { code: 'model_timeout', name: 'TimeoutError' });
});

test('the default model deadline includes the full ten minutes', async t => {
  const now = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  const model = createVerificationModel({ config, fetchImpl: async () => reply() });
  const late = await model({ ...input(), onReceipt: () => { offset = 540_000; } });
  assert.deepEqual(late.proposal, proposal());
  offset = 0;
  await assert.rejects(model({ ...input(), onReceipt: () => { offset = 600_000; } }), { code: 'model_timeout' });
});

test('native fetch gives checklist response headers and body the full ten-minute transport budget', async t => {
  const dispatched = [];
  const server = createServer(async (req, res) => {
    req.resume();
    res.end(await reply().text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const original = getGlobalDispatcher();
  setGlobalDispatcher({
    dispatch(options, handler) {
      dispatched.push({ headers: options.headersTimeout, body: options.bodyTimeout });
      return original.dispatch(options, handler);
    },
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const result = await createVerificationModel({ config: { ...config, baseUrl } })(input());
    assert.deepEqual(result.proposal, proposal());
    assert.deepEqual(dispatched, [{ headers: 600_000, body: 600_000 }]);
  } finally {
    setGlobalDispatcher(original);
  }
});

test('cancelling a pending receipt never publishes a proposal when the sink later completes', async () => {
  let entered, release, published = false;
  const started = new Promise(resolve => { entered = resolve; }), controller = new AbortController();
  const pending = createVerificationModel({ config, fetchImpl: async () => reply() })({ ...input(), signal: controller.signal, onReceipt: async () => { entered(); await new Promise(resolve => { release = resolve; }); } }).then(value => { published = true; return value; });
  await started; controller.abort(); await assert.rejects(pending, { name: 'AbortError' }); release(); await tick(); assert.equal(published, false);
});

test('native failure evidence distinguishes incomplete transport and complete malformed responses without trusting JSON or error fields', async () => {
  for (const mode of ['reset', 'truncated', 'invalid-json', 'http-rejection']) {
    const model = createVerificationModel({ config, fetchImpl: async () => {
      if (mode === 'reset') throw new Error('private provider detail');
      if (mode === 'truncated') return new Response(new ReadableStream({ start(controller) { controller.error(new Error('private body detail')); } }));
      return new Response(mode === 'invalid-json' ? '{' : 'denied', { status: mode === 'http-rejection' ? 401 : 200 });
    } });
    await assert.rejects(model(input()), error => {
      const evidence = verificationRequestEvidence(error);
      assert.deepEqual(evidence, { dispatched: true, responseComplete: ['invalid-json', 'http-rejection'].includes(mode) });
      assert.equal(Object.isFrozen(evidence), true);
      error.responseComplete = true;
      assert.equal(verificationRequestEvidence(error).responseComplete, evidence.responseComplete);
      assert.doesNotMatch(error.message, /private provider|private body/u);
      return true;
    });
  }
  assert.equal(verificationRequestEvidence(Object.assign(new Error('forged'), { dispatched: false, responseComplete: true })), null);
  for (const invalid of [{ baseUrl: 'not a URL' }, { timeoutMs: 0 }, { model: '' }]) {
    let calls = 0;
    const model = createVerificationModel({ config: { ...config, ...invalid }, fetchImpl: async () => { calls++; throw new Error('must not send'); } });
    await assert.rejects(model(input()), error => {
      assert.deepEqual(verificationRequestEvidence(error), { dispatched: false, responseComplete: false }); return true;
    });
    assert.equal(calls, 0);
  }
});

const strictConfig = { ...config, baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', wireFormat: strictHttpWire, thinking: 'disabled' };
function encodedSlots(raw, count = 6) {
  const fields = strictSlotNames(false, count);
  return Object.fromEntries(fields.map((name, index) => [name, index < 3 ? raw[name] : raw.steps[index - 3] ? JSON.stringify(raw.steps[index - 3]) : '']));
}
function strictEnvelope(argumentsText, { name = strictHttpTool, finish = 'tool_calls', repeat = false, content = null } = {}) {
  const tool = { id: 'native-tool', type: 'function', function: { name, arguments: argumentsText } };
  return JSON.stringify({ choices: [{ finish_reason: finish, message: { content, tool_calls: repeat ? [tool, tool] : [tool] } }],
    usage: { prompt_tokens: 23, completion_tokens: 34 } });
}

test('opted-in strict staged HTTP accepts one bounded named result and retains exact raw argument bytes', async () => {
  const supplied = { ...input(), generationStage: 'http' };
  const raw = proposal(), argumentsText = JSON.stringify(encodedSlots(raw), null, 2);
  let receipt;
  const model = createVerificationModel({ config: strictConfig, fetchImpl: async (url, options) => {
    assert.equal(String(url), 'https://api.deepseek.com/beta/chat/completions');
    const body = JSON.parse(options.body), [tool] = body.tools;
    assert.equal(body.tools.length, 1);
    assert.equal(body.response_format, undefined);
    assert.equal(tool.function.strict, true);
    assert.equal(tool.function.name, strictHttpTool);
    assert.equal(tool.function.parameters.additionalProperties, false);
    assert.deepEqual(tool.function.parameters.required, strictSlotNames(false, 6));
    assert.match(body.messages[0].content, /assertions 不得为空/u);
    return new Response(strictEnvelope(argumentsText));
  } });
  const draft = await model({ ...supplied, onReceipt: value => { receipt = value; } });
  assert.deepEqual(draft.proposal, raw);
  assert.deepEqual(receipt, { model: strictConfig.model, finishReason: 'tool_calls', usage: { inputTokens: 23, outputTokens: 34 }, content: argumentsText });
  assert.equal(draft.coverage, 'structural_only');
  assert.throws(() => assertCompiledManifest(draft.proposal, binding));
});

test('strict staged HTTP rejects ambiguous tool replies and invalid slots without executing any tool', async () => {
  const text = JSON.stringify(encodedSlots(proposal()));
  const envelopeFailures = [
    strictEnvelope(text, { name: 'other-tool' }), strictEnvelope(text, { repeat: true }), strictEnvelope(text, { content: 'extra' }),
    strictEnvelope(text, { finish: 'stop' }), strictEnvelope(text, { finish: 'length' }),
  ];
  for (const serialized of envelopeFailures) {
    let received;
    const model = createVerificationModel({ config: strictConfig, fetchImpl: async () => new Response(serialized) });
    await assert.rejects(model({ ...input(), generationStage: 'http', onReceipt: receipt => { received = receipt; } }),
      { code: /^(invalid_model_response|abnormal_finish)$/u });
    assert.equal(received.usage.inputTokens, 23);
    assert.ok(received.content === text || received.content === serialized);
  }
  const edits = [
    value => { value.step07 = '{}'; }, value => { delete value.step06; }, value => { value.step06 = []; },
    value => { value.step06 = '[]'; }, value => { value.step06 = '{"type":"request","type":"restart"}'; },
    value => { const step = JSON.parse(value.step01); step.request.assertions = []; value.step01 = JSON.stringify(step); },
  ];
  for (const change of edits) {
    const invalid = encodedSlots(proposal()); change(invalid);
    const model = createVerificationModel({ config: strictConfig, fetchImpl: async () => new Response(strictEnvelope(JSON.stringify(invalid))) });
    await assert.rejects(model({ ...input(), generationStage: 'http' }), { code: 'invalid_model_response' });
  }
  const duplicate = text.replace('"step06":""', '"step06":"{}","step06":""');
  await assert.rejects(createVerificationModel({ config: strictConfig, fetchImpl: async () => new Response(strictEnvelope(duplicate)) })
    ({ ...input(), generationStage: 'http' }), { code: 'invalid_model_response' });
});

test('strict arguments never persist credentials encoded within a nested raw step', async () => {
  const raw = proposal();
  raw.steps[0].request.assertions.push({ id: 'text', op: 'textIncludes', value: 'test-marker' });
  const slots = encodedSlots(raw);
  const unicode = [...strictConfig.apiKey].map(letter => String.fromCharCode(92) + 'u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  slots.step01 = slots.step01.replace('test-marker', unicode);
  let saved;
  const model = createVerificationModel({ config: strictConfig, fetchImpl: async () => new Response(strictEnvelope(JSON.stringify(slots))) });
  await assert.rejects(model({ ...input(), generationStage: 'http', onReceipt: value => { saved = value; } }), { code: 'credential_response' });
  assert.deepEqual(saved, { model: strictConfig.model, finishReason: 'tool_calls', usage: { inputTokens: 23, outputTokens: 34 }, content: '[REDACTED]' });
});

test('browser prompt preserves exactly empty initial result without substituting a hint', async () => {
  const request = { ...input(), generationStage: 'browser' };
  request.engineeringContract.views = [{ path: '/objects.html', selectors: [{ testId: 'result', role: 'status' }], requirementIds: ['REQ1', 'REQ2'] }];
  const raw = { version: 1, sessions: ['main'], steps: [
    { id: 'open', session: 'main', requirementIds: ['REQ1'], op: 'goto', path: '/objects.html' },
    { id: 'empty', session: 'main', requirementIds: ['REQ1', 'REQ2'], op: 'text', testId: 'result', value: '' },
  ] };
  const model = createVerificationModel({ config, fetchImpl: async (_url, { body }) => {
    const prompt = JSON.parse(body).messages[0].content;
    assert.match(prompt, /允许空字符串验证首次结果区为空/u);
    assert.match(prompt, /不能把需求中的空结果替换为操作提示/u);
    assert.doesNotMatch(prompt, /不要生成空字符串的 text|text 只支持非空/u);
    return reply(raw);
  } });
  assert.deepEqual((await model(request)).proposal, raw);
});

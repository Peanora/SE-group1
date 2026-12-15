import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { planScriptBatches, splitScriptBatch } from '../lib/agentic/acceptance/batches.mjs';
import { generateAcceptanceScripts, validateAcceptanceScript } from '../lib/agentic/acceptance.mjs';

const ids = Array.from({ length: 9 }, (_, i) => 'REQ-00' + (i + 1));
const spec = {
  requirements: ids.map(id => ({ id, title: 'Goal ' + id, sourceQuote: '- ' + id + ' raw' })),
  nonFunctionalRequirements: [{ id: 'NFR-001', owner: ids[2], requirement: 'nonnegative stock' }],
  sliceOutline: {
    routes: [1, 1, 1, 2, 2, 2, 3, 4, 5, 6, 6, 8, 8].map((n, i) => ({ owner: ids[n - 1], path: '/api/v' + i })),
    journeys: [{ id: 'FLOW-1', reqIds: [ids[0], ids[7]], title: 'Borrow and return' }],
  },
};
const options = {
  requirements: spec.requirements.map(r => r.sourceQuote).join('\n') + '\nShared constraint',
  spec,
  testPlan: { testMatrix: [
    { id: 'TM-A', viewport: 'api', reqId: 'NFR-001', scenario: 'reject quantity zero' },
    { id: 'TM-B', viewport: 'mobile', reqId: ids[7], scenario: 'mobile stats' },
  ] },
  candidateFiles: [
    { path: 'src/app.mjs', content: 'SERVER_FIELDS' }, { path: 'src/db.mjs', content: 'SERVER_SEEDS' },
    { path: 'public/index.html', content: 'UI_LABELS' }, { path: 'public/app.js', content: 'UI_HANDLERS' },
    { path: 'public/styles.css', content: 'CSS_NOISE' }, { path: 'tests/app.test.mjs', content: 'DEV_TESTS' },
  ],
};
const http = tag => [
  'import test from "node:test"; import assert from "node:assert/strict";',
  'import { requestJson as send } from "./harness.mjs";',
  'const login = () => send("/");',
  'test("' + tag + ' home", async () => { assert.equal((await login()).status, 200); });',
].join('\n');
const browser = () => [
  'import {test, expect} from "./fixtures.mjs";',
  'test("[REQ-008] ready", async ({ page }) => { await expect(page.locator("main")).toBeVisible(); });',
].join('\n');
const tags = prompt => prompt.match(/Mandatory Requirement Tags in Test Names: (.*)/u)?.[1].replaceAll(', ', '') ?? '';
function mock(reply) {
  const calls = [];
  return { calls, async chat(request) {
    const { purpose, messages, role } = request;
    const entry = { purpose, system: messages[0].content, input: messages[1].content, json: request.jsonMode };
    calls.push(entry);
    return { finishReason: 'stop', receipt: { role, purpose, usageKnown: true, inputTokens: 30, outputTokens: 20 }, ...reply(entry, calls.length) };
  } };
}
const ok = ({ input }) => ({ content: http(tags(input)) });

test('untagged endpoints and nonfunctional checks follow relevant features, each obligation has one owner', () => {
  const plan = {
    requirements: ['登录账号', '查看活动', '发布活动', '正式报名', '名册导出', '取消参与'].map((title, i) => ({ id: ids[i], title })),
    apiRoutes: ['POST /login：登录账号', 'GET /csv：名册导出', 'GET /csv：名册导出', 'DELETE /join：取消参与'],
    nonFunctionalRequirements: [{ id: 'NFR-001' }, { id: 'NFR-002', owner: ids[0] }],
  };
  const rows = [
    { id: 'TM-X', reqId: 'NFR-001', dimension: '名册导出一致性', scenario: '并发名册导出' },
    { id: 'TM-Y', reqId: 'NFR-002', dimension: '名册导出身份验证' },
    { id: 'TM-Z', reqId: ids[5], dimension: '取消参与' },
  ];
  const batches = planScriptBatches({ spec: plan, testPlan: { testMatrix: rows } }).filter(b => b.kind === 'http');
  const exports = batches.find(b => b.ids.includes(ids[4]));
  assert.deepEqual(exports.routes, plan.apiRoutes.slice(2));
  assert.deepEqual(exports.rows, [rows[0], rows[2]]);
  assert.deepEqual(batches[0].rows, [rows[1]]);
  assert.deepEqual(batches.flatMap(b => b.routes), [...new Set(plan.apiRoutes)]);
  assert.equal(plan.apiRoutes.length, 4);
  const children = splitScriptBatch(exports, plan);
  assert.deepEqual(children.map(child => child.routes), [[plan.apiRoutes[1]], [plan.apiRoutes[3]]]);
  assert.deepEqual(children.flatMap(child => child.rows), exports.rows);
});

test('single-requirement splits never assign a whole endpoint suite or restart check twice', () => {
  const parent = { kind: 'http', ids: [ids[0]], routes: ['/a', '/b'], rows: [{ id: 'A' }, { id: 'B' }],
    clauses: [{ text: 'first' }, { text: 'second' }], persistence: true };
  const children = splitScriptBatch(parent, spec);
  assert.deepEqual(children.flatMap(b => b.routes), parent.routes);
  assert.deepEqual(children.flatMap(b => b.rows), parent.rows);
  assert.deepEqual(children.flatMap(b => b.clauses), parent.clauses);
  assert.equal(children.filter(b => b.persistence).length, 1);
});

test('a missing matrix row after splitting reopens only the child responsible for that row', async () => {
  const testMatrix = ['TM-A', 'TM-B'].map(id => ({ id, reqId: ids[0], scenario: 'case ' + id }));
  const data = { ...options, spec: { requirements: spec.requirements.slice(0, 1) }, testPlan: { testMatrix } };
  const llm = mock((entry, i) => i === 1 ? { finishReason: 'length', content: '' } : ok(entry));
  const previousScripts = await generateAcceptanceScripts({ ...data, llm });
  assert.equal(previousScripts.parts.length, 2);
  const retry = mock(ok);
  const feedback = { issues: [{ target: 'http.test.mjs', matrixGap: testMatrix[1] }] };
  const repaired = await generateAcceptanceScripts({ ...data, llm: retry, previousScripts, feedback });
  assert.equal(retry.calls.length, 1);
  assert.equal(repaired.parts[0], previousScripts.parts[0]);
  assert.match(retry.calls[0].input, /Assigned test matrix\s+\[\{"id":"TM-B"/u);
  const legacy = mock(ok);
  await generateAcceptanceScripts({ ...data, llm: legacy, previousScripts,
    feedback: { issues: [{ target: 'http.test.mjs', matrixGap: { reqId: ids[0] } }] } });
  assert.equal(legacy.calls.length, 2);
});

test('HTTP authoring shares earlier case titles after splitting and resuming, without copying test source', async () => {
  const snapshots = [];
  const llm = mock((entry, index) => {
    if (index === 2) return { finishReason: 'length', content: '' };
    if (index === 5) throw Error('interrupted');
    return { content: http(tags(entry.input) + ' scope-' + index).replace('const login', '// PRIVATE_HELPER\nconst login') };
  });
  await assert.rejects(generateAcceptanceScripts({ ...options, llm, onHttpDraft: d => snapshots.push(d) }), /interrupted/u);
  assert.match(llm.calls[2].input, /scope-1 home/u);
  assert.match(llm.calls[3].input, /scope-3 home/u);
  const retry = mock(ok);
  await generateAcceptanceScripts({ ...options, llm: retry, httpDraft: snapshots.at(-1) });
  assert.equal(retry.calls.length, 1);
  for (const n of [1, 3, 4]) assert.ok(retry.calls[0].input.includes('scope-' + n + ' home'));
  assert.doesNotMatch(retry.calls[0].input, /PRIVATE_HELPER/u);
});

test('fresh HTTP scripts include an identical isolated case once and retain distinct assertions and frozen revisions', async () => {
  const header = [
    'import test from "node:test"; import assert from "node:assert/strict";',
    'import { requestJson, resetApp } from "./harness.mjs";',
  ].join('\n');
  const example = (title, path) => `test("${title}", async () => { await resetApp(); assert.equal((await requestJson("${path}")).status, 200); });`;
  const repeated = example('[REQ-001] check login', '/login');
  const author = ({ input }, i) => ({
    content: [header, repeated, repeated, example(tags(input) + ' own task', '/task-' + i),
      example('[REQ-001] check login', '/session-' + i)].join('\n'),
  });
  const llm = mock(author);
  const result = await generateAcceptanceScripts({ ...options, llm });
  assert.equal(llm.calls.length, 3);
  assert.equal(result.httpTestCode.split(repeated).length - 1, 1);
  assert.equal(validateAcceptanceScript(result.httpTestCode).testCount, 7);
  const revised = await generateAcceptanceScripts({ ...options, llm: mock(author), previousScripts: result });
  assert.equal(validateAcceptanceScript(revised.httpTestCode).testCount, 12);
});

test('acceptance batches select relevant inputs and merge independent modules without duplicate bindings', async () => {
  const llm = mock(ok);
  const result = await generateAcceptanceScripts({ ...options, llm });
  const { calls } = llm;
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.slice(0, 3).map(c => tags(c.input)), [
    '[REQ-001][REQ-002]', '[REQ-003][REQ-004][REQ-005][REQ-006]', '[REQ-007][REQ-008][REQ-009]',
  ]);
  for (const c of calls) {
    assert.notEqual(c.json, true);
    assert.doesNotMatch(c.input, /CSS_NOISE|DEV_TESTS/u);
    assert.match(c.input, /Shared constraint/u);
  }
  for (const c of calls.slice(0, 3)) {
    assert.match(c.input, /SERVER_FIELDS/u);
    assert.match(c.input, /SERVER_SEEDS/u);
    assert.doesNotMatch(c.system + c.input, /FLOW-1|UI_LABELS|UI_HANDLERS|TM-B|openPage|browserTestCode/u);
  }
  assert.doesNotMatch(calls[0].input, /TM-A|REQ-008 raw|Goal REQ-008/u);
  assert.match(calls[1].input, /TM-A/u);
  const ui = planScriptBatches(options).find(b => b.kind === 'browser');
  assert.deepEqual(ui.rows.map(r => r.id), ['TM-B']);
  assert.deepEqual(ui.journeys.map(r => r.id), ['FLOW-1']);
  assert.equal(result.browserTestCode, '');
  parse(result.httpTestCode, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.equal(validateAcceptanceScript(result.httpTestCode).testCount, 3);
  assert.equal(result.httpHash, createHash('sha256').update(result.httpTestCode).digest('hex'));
  assert.equal(result.usage.calls, 3);
});

test('acceptance batches bisect only a truncated group and never accept a valid-looking partial script', async () => {
  const llm = mock((entry, index) => index === 2
    ? { finishReason: 'length', content: http('DISCARD_PARTIAL') } : ok(entry));
  const result = await generateAcceptanceScripts({ ...options, llm });
  assert.deepEqual(llm.calls.slice(2, 4).map(c => tags(c.input)), ['[REQ-003][REQ-004]', '[REQ-005][REQ-006]']);
  assert.equal(llm.calls.filter(c => c.purpose.includes('browser')).length, 0);
  assert.equal(llm.calls.filter(c => tags(c.input) === '[REQ-001][REQ-002]').length, 1);
  assert.doesNotMatch(result.httpTestCode, /DISCARD_PARTIAL/u);
  for (const id of ids) assert.ok(result.httpTestCode.includes('[' + id + ']'));
  assert.equal(result.receipts.length, 5);
});

test('browser work cannot fall back to the HTTP generator or its legacy viewport splitting', () => {
  const ui = planScriptBatches(options).find(b => b.kind === 'browser');
  assert.deepEqual(ui.viewports, ['desktop']);
  assert.throws(() => splitScriptBatch(ui, spec), /HTTP/u);
  assert.equal(validateAcceptanceScript(browser(), 'browser').ok, true);
  assert.equal(validateAcceptanceScript(browser(), 'http').ok, false);
});

test('desktop acceptance keeps business cases from older mobile plans and ships only the PC project', async () => {
  const { projects, playwrightSupportFiles } = await import('../lib/agentic/acceptance/playwright-native.mjs');
  const ui = planScriptBatches(options).find(b => b.kind === 'browser');
  assert.deepEqual(ui.rows.map(r => [r.id, r.viewport]), [['TM-B', 'desktop']]);
  assert.equal(options.testPlan.testMatrix[1].viewport, 'mobile');
  assert.deepEqual(projects, [{ name: 'desktop', use: { viewport: { width: 1280, height: 800 } } }]);
  const config = playwrightSupportFiles.find(file => file.path.endsWith('playwright.config.cjs'));
  assert.doesNotMatch(config.content, /mobile|390|844/u);
});

test('acceptance batches fail explicitly when an indivisible requirement is cut off', async () => {
  const llm = mock(() => ({ finishReason: 'length', content: 'not JSON' }));
  await assert.rejects(generateAcceptanceScripts({
    ...options, spec: { requirements: [spec.requirements[0]] }, testPlan: null, llm,
  }), /(?=.*REQ-001)(?=.*(?:length|truncat|截断))/iu);
  assert.equal(llm.calls.length, 1);
});

test('acceptance batches correct a misplaced browser response only in the current HTTP group', async () => {
  const llm = mock((entry, index) => index === 2 ? { content: browser() } : ok(entry));
  const result = await generateAcceptanceScripts({ ...options, llm });
  assert.deepEqual(llm.calls.map(entry => entry.purpose), [
    'generate_http_script_1', 'generate_http_script_2', 'generate_http_script_2',
    'generate_http_script_3',
  ]);
  assert.doesNotMatch(result.httpTestCode, /fixtures\.mjs/u);
  assert.equal(result.browserTestCode, '');
});

test('acceptance batches reject unsafe fragments and never repeat an already valid batch', async () => {
  const llm = mock((entry, index) => index === 1 ? ok(entry) : {
    content: 'import fs from "node:fs";\n' + http(tags(entry.input)),
  });
  await assert.rejects(generateAcceptanceScripts({ ...options, llm }), /node:fs/u);
  assert.equal(llm.calls.filter(c => tags(c.input) === '[REQ-001][REQ-002]').length, 1);
  assert.equal(llm.calls.filter(c => c.purpose.includes('browser')).length, 0);
});

test('HTTP batches see setup preconditions from other requirements but keep their own scope', async () => {
  const llm = mock(ok);
  const scoped = structuredClone(options);
  scoped.spec.requirements[2].description = 'Only create a reservation with positive stock.';
  await generateAcceptanceScripts({ ...scoped, llm });
  assert.match(llm.calls[0].input, /Only create a reservation with positive stock/u);
  assert.equal(tags(llm.calls[0].input), '[REQ-001][REQ-002]');
  assert.doesNotMatch(llm.calls[0].input, /REQ-003 raw/u);
});

test('HTTP revision only regenerates a uniquely located failing batch and falls back for ambiguous feedback', async () => {
  const previousScripts = await generateAcceptanceScripts({ ...options, llm: mock(ok) });
  const name = '[REQ-003][REQ-004][REQ-005][REQ-006] home';
  const feedback = { httpFailures: [{ name }], issues: [{ target: 'http.test.mjs', evidence: name }] };
  const llm = mock(ok);
  const result = await generateAcceptanceScripts({ ...options, llm, previousScripts, feedback });
  assert.deepEqual(llm.calls.map(c => c.purpose), ['revise_http_script_2']);
  assert.equal(result.parts[0].code, previousScripts.parts[0].code);
  assert.equal(result.parts[2].code, previousScripts.parts[2].code);
  assert.equal(result.httpHash, previousScripts.httpHash);
  const all = mock(ok);
  await generateAcceptanceScripts({ ...options, llm: all, previousScripts,
    feedback: { ...feedback, issues: [{ target: 'http.test.mjs', evidence: 'missing test in another feature' }] } });
  assert.equal(all.calls.length, 3);
});

test('HTTP correction rejects missing cases, tags, assertion loss and test names in comments', async () => {
  const { assertNoHttpRelaxation } = await import('../lib/agentic/acceptance/validation.mjs');
  const one = http('[REQ-001][TM-001]');
  const two = one + '\ntest("[REQ-002] case", async () => { const res = await send("/health"); assert.ok(res.ok); assert.equal(res.status, 200); });';
  assert.throws(() => assertNoHttpRelaxation(two, one), /relaxation/u);
  assert.throws(() => assertNoHttpRelaxation(two, two.replace('[TM-001]', '')), /relaxation/u);
  assert.throws(() => assertNoHttpRelaxation(two, two.replace('assert.ok(res.ok);', '/* assert.ok(res.ok); */')), /relaxation/u);
  assert.equal(validateAcceptanceScript('// test("fake", () => { assert.equal(1,1); });').ok, false);
  assert.doesNotThrow(() => assertNoHttpRelaxation(two, two.replace(' home', ' repaired fixture')));
});

test('a matrix identifier in the review targets the specific failing HTTP group', async () => {
  const previousScripts = await generateAcceptanceScripts({ ...options, llm: mock(ok) });
  const name = '[REQ-003][REQ-004][REQ-005][REQ-006] home';
  const description = name + ' TM-011';
  previousScripts.parts[1].code = previousScripts.parts[1].code.replace(name, description);
  previousScripts.httpTestCode = previousScripts.httpTestCode.replace(name, description);
  const llm = mock(ok);
  const feedback = { httpFailures: [{ name: description }], issues: [{ target: 'http.test.mjs', title: 'Fix setup for TM-011' }] };
  await generateAcceptanceScripts({ ...options, llm, previousScripts, feedback });
  assert.deepEqual(llm.calls.map(c => c.purpose), ['revise_http_script_2']);
});

test('interrupted HTTP authoring resumes at the first unfinished batch only on the matching candidate and plan', async () => {
  const snapshots = [];
  const interrupt = mock((entry, index) => {
    if (index === 3) throw new Error('verification service disconnected');
    return ok(entry);
  });
  await assert.rejects(generateAcceptanceScripts({ ...options, llm: interrupt, onHttpDraft: d => snapshots.push(d) }),
    /disconnected/u);
  assert.deepEqual(snapshots.map(d => d.completed), [1, 2]);
  assert.equal(snapshots[0].parts.length, 1);
  const llm = mock(ok), httpDraft = snapshots.at(-1);
  const resumed = await generateAcceptanceScripts({ ...options, llm, httpDraft, onHttpDraft: d => snapshots.push(d) });
  assert.deepEqual(llm.calls.map(c => c.purpose), ['generate_http_script_3']);
  const full = await generateAcceptanceScripts({ ...options, llm: mock(ok) });
  assert.equal(resumed.httpHash, full.httpHash);
  assert.equal(resumed.receipts.length, 1);
  const replay = mock(ok);
  assert.equal((await generateAcceptanceScripts({ ...options, llm: replay, httpDraft: snapshots.at(-1) })).httpHash, full.httpHash);
  assert.equal(replay.calls.length, 0);
  for (const changed of [
    { candidateFiles: [...options.candidateFiles, { path: 'src/fix.mjs', content: 'export {};' }] },
    { spec: { ...options.spec, requirements: options.spec.requirements.map(r => ({ ...r, title: 'New' })) } },
  ]) {
    const fresh = mock(ok);
    await generateAcceptanceScripts({ ...options, ...changed, llm: fresh, httpDraft });
    assert.equal(fresh.calls.length, 3);
  }
  const tampered = structuredClone(httpDraft);
  tampered.parts[0].code += '\n// altered';
  const discarded = mock(ok);
  await generateAcceptanceScripts({ ...options, llm: discarded, httpDraft: tampered });
  assert.equal(discarded.calls.length, 3);
});

test('review targets with a line or a case label preserve the passing suite across the HTTP checkpoint', async () => {
  const code = browser();
  const previousScripts = { ...await generateAcceptanceScripts({ ...options, llm: mock(ok) }),
    browserTestCode: code, browserHash: createHash('sha256').update(code).digest('hex'), browserTitles: ['[REQ-008] ready'] };
  const name = '[REQ-003][REQ-004][REQ-005][REQ-006] home';
  for (const target of ['http.test.mjs 用例 ' + name, 'http.test.mjs:20:3', 'http.test.mjs / ' + name, 'httpTestCode / case-2 ' + name]) {
    const llm = mock(ok);
    const feedback = { httpFailures: [{ name }], issues: [{ target, detail: name }] };
    const result = await generateAcceptanceScripts({ ...options, llm, previousScripts, feedback });
    assert.deepEqual(llm.calls.map(c => c.purpose), ['revise_http_script_2']);
    assert.equal(result.browserTestCode, code);
    assert.equal(result.browserHash, previousScripts.browserHash);
    assert.deepEqual(result.browserTitles, previousScripts.browserTitles);
  }
  for (const target of ['http.test.mjs and browser.test.mjs', 'http.test.mjs / [REQ-001] + browser.test.mjs', 'http.test.mjs.bak', 'src/api.mjs']) {
    const llm = mock(ok);
    const feedback = { httpFailures: [{ name }], issues: [{ target, detail: name }] };
    const result = await generateAcceptanceScripts({ ...options, llm, previousScripts, feedback });
    assert.equal(llm.calls.length, 3);
    assert.equal(result.browserTestCode, '');
  }
});

test('HTTP budget is per authored module with bounded totals for assembled suites', async () => {
  const { checkScriptPart, mergeScriptParts } = await import('../lib/agentic/acceptance/batches.mjs');
  const item = (name, size = 69000) => 'import test from "node:test";import assert from "node:assert";import { requestJson } from "./harness.mjs";\n'
    + 'test("' + name + '", async () => { const r = await requestJson("/", { body: { pad: "' + '中'.repeat(Math.ceil(size / 3)) + '" } }); assert.equal(r.status, 200); });\n';
  const suite = mergeScriptParts([item('one'), item('two')]);
  assert.ok(Buffer.byteLength(suite) > 128 * 1024);
  assert.equal(validateAcceptanceScript(suite).ok, true);
  assert.equal(validateAcceptanceScript(suite).testCount, 2);
  assert.throws(() => checkScriptPart(suite, { kind: 'http' }), /128 KiB/u);
  assert.equal(validateAcceptanceScript(item('too big', 132000)).ok, false);
  assert.equal(validateAcceptanceScript(mergeScriptParts([item('big', 132000), item('two')])).ok, false);
  assert.equal(validateAcceptanceScript(mergeScriptParts([1, 2, 3, 4].map(n => item('t' + n)))).ok, false);
  assert.equal(validateAcceptanceScript(suite + '\nconsole.log("extra");').ok, false);
  assert.equal(validateAcceptanceScript(suite.replace('assert.equal', 'test.skip')).ok, false);
});

test('review file paths and payload labels only permit work on the affected HTTP batch', async () => {
  const previousScripts = await generateAcceptanceScripts({ ...options, llm: mock(ok) });
  const name = '[REQ-003][REQ-004][REQ-005][REQ-006] home';
  const llm = mock(ok);
  const feedback = { httpFailures: [{ name }], issues: [
    { target: 'delivery/acceptance/http.test.mjs / ' + name, detail: name },
    { target: 'tests/browser.test.mjs / [REQ-008] journey' },
  ] };
  await generateAcceptanceScripts({ ...options, llm, previousScripts, feedback });
  assert.deepEqual(llm.calls.map(c => c.purpose), ['revise_http_script_2']);
});

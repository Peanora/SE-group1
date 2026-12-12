import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';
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
const browser = (screens = ['desktop', 'mobile']) => [
  'import { test } from "node:test"; import * as assert from "node:assert/strict";',
  'import { openPage } from "./harness.mjs";',
  ...screens.map(screen => 'test("[REQ-008] ' + screen + '", async () => { assert.ok(await openPage({ viewport: "' + screen + '" })); });'),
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
const ok = ({ purpose, input }) => ({ content: purpose.includes('browser') ? browser() : http(tags(input)) });

test('acceptance batches select relevant inputs and merge independent modules without duplicate bindings', async () => {
  const llm = mock(ok);
  const result = await generateAcceptanceScripts({ ...options, llm });
  const { calls } = llm;
  assert.equal(calls.length, 4);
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
  assert.match(calls[3].input, /TM-B/u);
  assert.match(calls[3].input, /FLOW-1/u);
  assert.match(calls[3].input, /UI_HANDLERS/u);
  assert.match(calls[3].input, /UI_LABELS/u);
  assert.doesNotMatch(calls[3].input + calls[3].system, /SERVER_FIELDS|SERVER_SEEDS|TM-A|httpTestCode/u);
  parse(result.httpTestCode, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.equal(validateAcceptanceScript(result.httpTestCode).testCount, 3);
  assert.equal(result.httpHash, createHash('sha256').update(result.httpTestCode).digest('hex'));
  assert.equal(result.usage.calls, 4);
});

test('acceptance batches bisect only a truncated group and never accept a valid-looking partial script', async () => {
  const llm = mock((entry, index) => index === 2
    ? { finishReason: 'length', content: http('DISCARD_PARTIAL') } : ok(entry));
  const result = await generateAcceptanceScripts({ ...options, llm });
  assert.deepEqual(llm.calls.slice(2, 4).map(c => tags(c.input)), ['[REQ-003][REQ-004]', '[REQ-005][REQ-006]']);
  assert.equal(llm.calls.filter(c => c.purpose.includes('browser')).length, 1);
  assert.equal(llm.calls.filter(c => tags(c.input) === '[REQ-001][REQ-002]').length, 1);
  assert.doesNotMatch(result.httpTestCode, /DISCARD_PARTIAL/u);
  for (const id of ids) assert.ok(result.httpTestCode.includes('[' + id + ']'));
  assert.equal(result.receipts.length, 6);
});

test('acceptance batches isolate browser truncation by viewport and retain both viewport checks', async () => {
  const llm = mock((entry, index) => {
    if (index < 4) return ok(entry);
    if (index === 4) return { finishReason: 'length', content: 'partial browser' };
    return { content: browser([entry.purpose.includes('mobile') ? 'mobile' : 'desktop']) };
  });
  const result = await generateAcceptanceScripts({ ...options, llm });
  assert.equal(llm.calls.length, 6);
  assert.match(llm.calls[4].purpose, /desktop/u);
  assert.match(llm.calls[5].purpose, /mobile/u);
  assert.equal(validateAcceptanceScript(result.browserTestCode, 'browser').ok, true);
  assert.doesNotMatch(result.browserTestCode, /partial browser/u);
  parse(result.browserTestCode, { ecmaVersion: 'latest', sourceType: 'module' });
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
    'generate_http_script_3', 'generate_browser_script_4',
  ]);
  assert.doesNotMatch(result.httpTestCode, /openPage/u);
  assert.match(result.browserTestCode, /openPage/u);
});

test('acceptance batches reject unsafe fragments and never repeat an already valid batch', async () => {
  const llm = mock((entry, index) => index === 1 ? ok(entry) : {
    content: 'import fs from "node:fs";\n' + http(tags(entry.input)),
  });
  await assert.rejects(generateAcceptanceScripts({ ...options, llm }), /node:fs/u);
  assert.equal(llm.calls.filter(c => tags(c.input) === '[REQ-001][REQ-002]').length, 1);
  assert.equal(llm.calls.filter(c => c.purpose.includes('browser')).length, 0);
});

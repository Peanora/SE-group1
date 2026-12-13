import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoHttpRelaxation,
  generateAcceptanceScripts,
  validateAcceptanceScript,
} from '../lib/agentic/acceptance.mjs';

const HTTP_HEADER = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson, restartApp } from "./harness.mjs";',
].join('\n');

const wrap = body => `${HTTP_HEADER}\n${body}`;

test('validateAcceptanceScript accepts reachable nested local helpers and rejects uncalled or dead helpers', () => {
  const localFn = wrap([
    'test("[REQ-001][TM-001] local async function helper", async () => {',
    '  async function submit() { return requestJson("/api/books", { method: "POST", body: { title: "" } }); }',
    '  const r = await submit();',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));
  const localCheck = validateAcceptanceScript(localFn, 'http');
  assert.equal(localCheck.ok, true, localCheck.errors.join('; '));
  assert.equal(localCheck.testCount, 1);
  assert.equal(localCheck.assertCount, 1);

  const deepNested = wrap([
    'test("[REQ-001] deep nested helper + local assertion helper", async () => {',
    '  async function outer() {',
    '    const inner = async () => {',
    '      async function leaf() { return requestJson("/api/books", { method: "POST", body: { title: "" } }); }',
    '      return leaf();',
    '    };',
    '    return inner();',
    '  }',
    '  function verifyBad(res) { assert.equal(res.status, 400); }',
    '  const r = await outer();',
    '  verifyBad(r);',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(deepNested, 'http').ok, true);

  const hoistedAndRecursive = wrap([
    'test("[REQ-001] hoisted and recursive local helpers", async () => {',
    '  const r = await retry(2);',
    '  assert.equal(r.status, 200);',
    '  async function retry(n) {',
    '    if (n <= 0) return requestJson("/api/books");',
    '    return retry(n - 1);',
    '  }',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(hoistedAndRecursive, 'http').ok, true);

  const uncalledLocal = wrap([
    'test("[REQ-001] uncalled local helper must fail", async () => {',
    '  async function submit() { return requestJson("/api/books", { method: "POST", body: { title: "" } }); }',
    '  const uncalledArrow = async () => requestJson("/api/books");',
    '  assert.ok(Date.now() > 0);',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(uncalledLocal, 'http').ok, false);

  const uncalledNestedInsideCalled = wrap([
    'test("[REQ-001] uncalled inner helper inside called outer must fail", async () => {',
    '  async function outer() {',
    '    async function unusedInner() { return requestJson("/api/books"); }',
    '    return { status: 400 };',
    '  }',
    '  const r = await outer();',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(uncalledNestedInsideCalled, 'http').ok, false);

  const deadBranchHelper = wrap([
    'test("[REQ-001] helper called only in false branch must fail", async () => {',
    '  const enabled = false;',
    '  async function submit() { return requestJson("/api/books"); }',
    '  if (enabled) { await submit(); }',
    '  if (false) { await submit(); }',
    '  assert.ok(Date.now() > 0);',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(deadBranchHelper, 'http').ok, false);

  const shadowedHelper = wrap([
    'async function submit() { return requestJson("/api/books"); }',
    'test("[REQ-001] local shadow without request must fail", async () => {',
    '  async function submit() { return { status: 200 }; }',
    '  const r = await submit();',
    '  assert.equal(r.status, 200);',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(shadowedHelper, 'http').ok, false);

  const tautologyInLocalHelper = wrap([
    'test("[REQ-001] called local helper with tautology must fail", async () => {',
    '  function bad() { assert.ok(true); }',
    '  await requestJson("/api/books");',
    '  bad();',
    '});',
  ].join('\n'));
  assert.equal(validateAcceptanceScript(tautologyInLocalHelper, 'http').ok, false);
});

test('assertNoHttpRelaxation blocks arbitrary route swap and positive/negative input partition flips', () => {
  const emptyTitlePost = wrap([
    'test("[REQ-001][TM-001] reject empty book title", async () => {',
    '  const r = await requestJson("/api/books", { method: "POST", body: { title: "" } });',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));

  // Counterexample 2: same method + same 400 assertion, swapping /api/books -> /api/other
  const swappedRoute = emptyTitlePost.replace('"/api/books"', '"/api/other"');
  assert.throws(() => assertNoHttpRelaxation(emptyTitlePost, swappedRoute), /route.*\/api\/books.*\/api\/other|relaxation/iu);

  // Counterexample 3: same method + same route + same 400 assertion, flipping {title:''} -> {title:'valid'}
  const flippedValid = emptyTitlePost.replace('title: ""', 'title: "valid"');
  assert.throws(() => assertNoHttpRelaxation(emptyTitlePost, flippedValid), /input partition|title.*empty_string.*non_empty_string/iu);

  // In-place object mutation attempting to disguise {title:'valid'}
  const mutatedPayload = wrap([
    'test("[REQ-001][TM-001] reject empty book title", async () => {',
    '  const payload = { title: "" };',
    '  payload.title = "valid";',
    '  const r = await requestJson("/api/books", { method: "POST", body: payload });',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));
  assert.throws(() => assertNoHttpRelaxation(emptyTitlePost, mutatedPayload), /input partition|relaxation/iu);

  // Route swap & input flip wrapped inside a nested local helper are still caught
  const nestedFlipped = wrap([
    'test("[REQ-001][TM-001] reject empty book title", async () => {',
    '  async function submit() { return requestJson("/api/books", { method: "POST", body: { title: "valid" } }); }',
    '  const r = await submit();',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));
  assert.throws(() => assertNoHttpRelaxation(emptyTitlePost, nestedFlipped), /input partition|relaxation/iu);

  // Other negative/boundary partition flips
  const negPairs = [
    ['{ method: "POST", body: {} }', '{ method: "POST", body: { title: "valid" } }'],
    ['{ method: "POST", body: { title: "Dune", price: -5 } }', '{ method: "POST", body: { title: "Dune", price: 10 } }'],
    ['{ method: "POST", body: { title: "Dune", qty: 0 } }', '{ method: "POST", body: { title: "Dune", qty: 3 } }'],
    ['{ method: "POST", body: { title: null } }', '{ method: "POST", body: { title: "valid" } }'],
    ['{ method: "POST", body: { tags: [] } }', '{ method: "POST", body: { tags: ["sci-fi"] } }'],
    ['{ method: "POST", body: { title: "a".repeat(300) } }', '{ method: "POST", body: { title: "valid" } }'],
    ['{ method: "POST", body: { email: "not-an-email" } }', '{ method: "POST", body: { email: "user@example.com" } }'],
    ['{ method: "POST", body: { title: "", author: "Alice" } }', '{ method: "POST", body: { author: "Alice" } }'],
  ];
  for (const [prevOpts, nextOpts] of negPairs) {
    const prev = wrap(`test("[REQ-001] neg", async () => { const r = await requestJson("/api/books", ${prevOpts}); assert.equal(r.status, 400); });`);
    const next = wrap(`test("[REQ-001] neg", async () => { const r = await requestJson("/api/books", ${nextOpts}); assert.equal(r.status, 400); });`);
    assert.throws(() => assertNoHttpRelaxation(prev, next), /input partition|relaxation/iu, `Expected rejection for ${prevOpts} -> ${nextOpts}`);
  }

  // Positive input flipped to negative input must also fail
  const positivePost = wrap([
    'test("[REQ-002] create valid book", async () => {',
    '  const r = await requestJson("/api/books", { method: "POST", body: { title: "Dune" } });',
    '  assert.equal(r.status, 201);',
    '});',
  ].join('\n'));
  assert.throws(
    () => assertNoHttpRelaxation(positivePost, positivePost.replace('"Dune"', '""')),
    /input partition|relaxation/iu,
  );

  // Unauthenticated 401 test cannot secretly add authentication headers
  const unauthPrev = wrap('test("[REQ-008] unauth", async () => { const r = await requestJson("/api/books"); assert.equal(r.status, 401); });');
  const unauthNext = wrap('test("[REQ-008] unauth", async () => { const r = await requestJson("/api/books", { headers: { authorization: "Bearer tok" } }); assert.equal(r.status, 401); });');
  assert.throws(() => assertNoHttpRelaxation(unauthPrev, unauthNext), /authentication|relaxation/iu);
});

test('assertNoHttpRelaxation allows legitimate ID updates, equivalent variables, whitespace blank variants, and setup additions', () => {
  const baseNeg = wrap([
    'test("[REQ-001][TM-001] reject empty book title", async () => {',
    '  const r = await requestJson("/api/books", { method: "POST", body: { title: "" } });',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));

  // Equivalent variable, nested local helper, whitespace-only blank title, and added valid sibling field
  const legitNegRefactor = wrap([
    'test("[REQ-001][TM-001] reject empty book title", async () => {',
    '  const endpoint = "/api/books";',
    '  const basePayload = { author: "Frank Herbert" };',
    '  async function submit(body) { return requestJson(endpoint, { method: "POST", body }); }',
    '  const res = await submit({ ...basePayload, title: "   " });',
    '  assert.equal(res.status, 400);',
    '});',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoHttpRelaxation(baseNeg, legitNegRefactor));

  // Updating resource IDs (static numeric -> dynamic created ID) and base URL variable + setup request
  const baseById = wrap([
    'test("[REQ-003] fetch book by id", async () => {',
    '  const r = await requestJson("/api/books/1");',
    '  assert.equal(r.status, 200);',
    '  assert.ok(r.json.title);',
    '});',
  ].join('\n'));
  const updatedById = wrap([
    'const API = "/api/books";',
    'test("[REQ-003] fetch book by id", async () => {',
    '  const created = await requestJson(API, { method: "POST", body: { title: "Foundation" } });',
    '  assert.equal(created.status, 201);',
    '  const targetUrl = `${API}/${created.json.id}`;',
    '  const fetched = await requestJson(targetUrl);',
    '  assert.equal(fetched.status, 200);',
    '  assert.equal(fetched.json.title, "Foundation");',
    '});',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoHttpRelaxation(baseById, updatedById));

  // Updating positive fixture values & dynamic ID field in POST body
  const baseLoan = wrap([
    'test("[REQ-004] create loan", async () => {',
    '  const r = await requestJson("/api/loans", { method: "POST", body: { bookId: 1, borrower: "Alice" } });',
    '  assert.equal(r.status, 201);',
    '});',
  ].join('\n'));
  const updatedLoan = wrap([
    'test("[REQ-004] create loan", async () => {',
    '  const book = await requestJson("/api/books", { method: "POST", body: { title: "Dune" } });',
    '  const r = await requestJson("/api/loans", { method: "POST", body: { bookId: book.json.id, borrower: "Bob" } });',
    '  assert.equal(r.status, 201);',
    '});',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoHttpRelaxation(baseLoan, updatedLoan));

  // Invalid GET body recovery (moving body to query parameters on same route)
  const badGet = wrap('test("[REQ-005] search", async () => { const r = await requestJson("/api/books", { method: "GET", body: { q: "dune" } }); assert.equal(r.status, 200); });');
  const fixedGet = wrap('test("[REQ-005] search", async () => { const r = await requestJson("/api/books?q=dune", { method: "GET" }); assert.equal(r.status, 200); });');
  assert.doesNotThrow(() => assertNoHttpRelaxation(badGet, fixedGet));
});

test('assertNoHttpRelaxation enforces atomic multi-request correspondence within the same test case', () => {
  const multiReq = wrap([
    'test("[REQ-001][TM-002] reject blank then create and persist", async () => {',
    '  const bad = await requestJson("/api/books", { method: "POST", body: { title: "" } });',
    '  assert.equal(bad.status, 400);',
    '  assert.ok(bad.json.error);',
    '  const created = await requestJson("/api/books", { method: "POST", body: { title: "Dune" } });',
    '  assert.equal(created.status, 201);',
    '  assert.equal(created.json.title, "Dune");',
    '  await restartApp();',
    '  const listed = await requestJson("/api/books");',
    '  assert.equal(listed.status, 200);',
    '  assert.equal(listed.json.items.length, 1);',
    '});',
  ].join('\n'));

  // Swapping bodies between the two POST requests while preserving statuses
  const swappedBodies = multiReq
    .replace('{ title: "" }', '{ title: "valid" }')
    .replace('{ title: "Dune" }', '{ title: "" }');
  assert.throws(() => assertNoHttpRelaxation(multiReq, swappedBodies), /input partition|relaxation/iu);

  // Changing route on only the first POST request
  const oneRouteSwapped = multiReq.replace('requestJson("/api/books", { method: "POST", body: { title: "" } })', 'requestJson("/api/other", { method: "POST", body: { title: "" } })');
  assert.throws(() => assertNoHttpRelaxation(multiReq, oneRouteSwapped), /route|relaxation/iu);

  // Moving readback GET request before restartApp()
  const movedBeforeRestart = wrap([
    'test("[REQ-001][TM-002] reject blank then create and persist", async () => {',
    '  const bad = await requestJson("/api/books", { method: "POST", body: { title: "" } });',
    '  assert.equal(bad.status, 400);',
    '  assert.ok(bad.json.error);',
    '  const created = await requestJson("/api/books", { method: "POST", body: { title: "Dune" } });',
    '  assert.equal(created.status, 201);',
    '  assert.equal(created.json.title, "Dune");',
    '  const listed = await requestJson("/api/books");',
    '  assert.equal(listed.status, 200);',
    '  assert.equal(listed.json.items.length, 1);',
    '  await restartApp();',
    '});',
  ].join('\n'));
  assert.throws(() => assertNoHttpRelaxation(multiReq, movedBeforeRestart), /restartApp|relaxation/iu);

  // Smuggling response assertion from POST onto GET across requests in the same test
  const smuggledBetweenReqs = wrap([
    'test("[REQ-001][TM-002] reject blank then create and persist", async () => {',
    '  const bad = await requestJson("/api/books", { method: "POST", body: { title: "" } });',
    '  assert.equal(bad.status, 400);',
    '  assert.ok(bad.json.error);',
    '  const created = await requestJson("/api/books", { method: "POST", body: { title: "Dune" } });',
    '  assert.equal(created.status, 201);',
    '  assert.ok(created.json);',
    '  await restartApp();',
    '  const listed = await requestJson("/api/books");',
    '  assert.equal(listed.status, 200);',
    '  assert.equal(listed.json.items.length, 1);',
    '  assert.equal(listed.json.title, "Dune");',
    '});',
  ].join('\n'));
  assert.throws(() => assertNoHttpRelaxation(multiReq, smuggledBetweenReqs), /result assertion|relaxation/iu);
});

test('scoped verification_gap feedback authorizes targeted route corrections without opening arbitrary swaps', () => {
  const prevTwo = wrap([
    'test("[REQ-001] list items typo", async () => {',
    '  const res = await requestJson("/api/typo");',
    '  assert.equal(res.status, 200);',
    '  assert.ok(Array.isArray(res.json.items));',
    '});',
    'test("[REQ-002] reject empty book", async () => {',
    '  const res = await requestJson("/api/books", { method: "POST", body: { title: "" } });',
    '  assert.equal(res.status, 400);',
    '});',
  ].join('\n'));

  const fixedTargeted = prevTwo.replace('"/api/typo"', '"/api/items"');
  const routeGapFeedback = {
    httpFailures: [{ name: '[REQ-001] list items typo', message: '404 !== 200' }],
    issues: [{
      category: 'verification_gap',
      severity: 'blocking',
      key: 'wrong_route',
      title: 'Route typo',
      detail: 'Use /api/items.',
      target: 'http.test.mjs',
    }],
  };

  // Without feedback: blocked
  assert.throws(() => assertNoHttpRelaxation(prevTwo, fixedTargeted), /route.*\/api\/typo.*\/api\/items/iu);

  // With scoped verification_gap feedback naming /api/items: allowed
  assert.doesNotThrow(() => assertNoHttpRelaxation(prevTwo, fixedTargeted, { feedback: routeGapFeedback }));

  // Chinese typo feedback explicitly quoting old + new path (without httpFailures)
  const chineseTypoPrev = wrap('test("[REQ-001] books", async () => { const r = await requestJson("/api/boks"); assert.equal(r.status, 200); });');
  const chineseTypoNext = chineseTypoPrev.replace('/api/boks', '/api/books');
  const chineseFeedback = {
    issues: [{
      category: 'verification_gap',
      severity: 'blocking',
      target: 'http.test.mjs',
      title: '接口拼写错误',
      detail: '将/api/boks改为/api/books',
    }],
  };
  assert.doesNotThrow(() => assertNoHttpRelaxation(chineseTypoPrev, chineseTypoNext, { feedback: chineseFeedback }));

  // Feedback authorizing /api/items must NOT allow changing to unrelated /api/other
  const hijackedRoute = prevTwo.replace('"/api/typo"', '"/api/other"');
  assert.throws(() => assertNoHttpRelaxation(prevTwo, hijackedRoute, { feedback: routeGapFeedback }), /route.*\/api\/other/iu);

  // Feedback scoped to failing [REQ-001] must NOT allow changing passing [REQ-002] route to /api/items
  const leakedToSibling = fixedTargeted.replace('"/api/books"', '"/api/items"');
  assert.throws(() => assertNoHttpRelaxation(prevTwo, leakedToSibling, { feedback: routeGapFeedback }), /route.*\/api\/books.*\/api\/items/iu);

  // code_defect feedback targeting src/app.mjs must NOT authorize test route swap
  const codeDefectFeedback = {
    httpFailures: [{ name: '[REQ-001] list items typo', message: '404 !== 200' }],
    issues: [{
      category: 'code_defect',
      severity: 'blocking',
      target: 'src/app.mjs',
      title: 'Missing route',
      detail: 'Implement /api/items.',
    }],
  };
  assert.throws(() => assertNoHttpRelaxation(prevTwo, fixedTargeted, { feedback: codeDefectFeedback }), /route/iu);

  // Authorized route fix still blocks simultaneous input-partition flip or status relaxation
  const routePlusRelax = fixedTargeted.replace('title: ""', 'title: "valid"');
  assert.throws(() => assertNoHttpRelaxation(prevTwo, routePlusRelax, { feedback: routeGapFeedback }), /input partition/iu);
});

test('generateAcceptanceScripts passes review feedback to HTTP freeze and blocks unauthorized route/input drift', async () => {
  const spec = { requirements: [{ id: 'REQ-001', title: 'Books validation', sourceQuote: 'Reject empty title' }] };
  const baseInput = {
    requirements: 'POST /api/books rejects empty title with 400.',
    spec,
    candidateFiles: [{ path: 'src/app.mjs', content: 'export {}' }],
  };
  const initialScript = wrap([
    'test("[REQ-001][TM-001] reject empty title", async () => {',
    '  const r = await requestJson("/api/boks", { method: "POST", body: { title: "" } });',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n'));
  const fixedRouteScript = initialScript.replace('/api/boks', '/api/books');
  const badInputScript = fixedRouteScript.replace('title: ""', 'title: "valid"');

  const initial = await generateAcceptanceScripts({
    ...baseInput,
    llm: { async chat() { return { content: initialScript, finishReason: 'stop' }; } },
  });

  // Authorized verification_gap route fix succeeds
  const feedback = {
    httpFailures: [{ name: '[REQ-001][TM-001] reject empty title', message: '404 !== 400' }],
    issues: [{
      category: 'verification_gap',
      severity: 'blocking',
      key: 'route_typo',
      title: 'Fix route spelling',
      detail: 'Use /api/books instead of /api/boks.',
      target: 'http.test.mjs',
    }],
  };
  const revised = await generateAcceptanceScripts({
    ...baseInput,
    previousScripts: initial,
    feedback,
    llm: { async chat() { return { content: fixedRouteScript, finishReason: 'stop' }; } },
  });
  assert.match(revised.httpTestCode, /\/api\/books/u);

  // Attempting to also flip {title:''} -> {title:'valid'} during revision fails validation
  await assert.rejects(
    generateAcceptanceScripts({
      ...baseInput,
      previousScripts: initial,
      feedback,
      llm: { async chat() { return { content: badInputScript, finishReason: 'stop' }; } },
    }),
    /input partition|relaxation/iu,
  );
});

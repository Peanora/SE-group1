import { buildCandidateContext } from '../acceptance/generation-context.mjs';
import { frozenApiContractSection, specWithoutApiContract } from '../api-contract.mjs';

const frozenResponseRule = 'For a frozen endpoint and response scenario, assert its exact status, media type, and envelope (including required keys, item keys, and additionalKeys restrictions). A disagreement with observed candidate source is a candidate defect. For unfrozen responses, use reliable candidate observations for open interface details and keep all business assertions strict. Raw user requirements take precedence.';

function candidateSections({ candidateFiles, layer, spec, includeBrowser = false }) {
  if (!candidateFiles?.length) return [];
  const candidate = buildCandidateContext(candidateFiles, { layer, spec });
  const sections = ['', '## Read-Only Candidate Context', '## Observed Candidate Source',
    ...(candidate.heading.startsWith('## Observed') ? [] : [candidate.heading]), candidate.text];
  if (includeBrowser) {
    const browser = buildCandidateContext(candidateFiles, { layer: 'e2e' });
    sections.push('', browser.heading, browser.text);
  }
  return sections;
}

function expectedContractSections(spec) {
  const section = frozenApiContractSection(spec?.apiContract);
  return ['', ...(section.length ? section : ['## Expected Frozen API Contract', 'No frozen response rows are provided for this scope.']), frozenResponseRule];
}

function browserObservationSections(browserObservation, layer) {
  if (!browserObservation || layer === 'api') return [];
  const lines = ['', '## Observed Live Rendered Initial Page (Read-Only Smoke Snapshot of GET /)'];
  if (browserObservation.title) lines.push(`- Page title: ${browserObservation.title}`);
  if (browserObservation.visibleTestIds?.length) {
    lines.push(`- Initially visible data-testid values: ${browserObservation.visibleTestIds.join(', ')}`);
  }
  if (browserObservation.hiddenTestIds?.length) {
    lines.push(`- Initially hidden data-testid values (NOT visible before login/navigation/modal action): ${browserObservation.hiddenTestIds.join(', ')}`);
  }
  if (browserObservation.transitions?.length) {
    lines.push('Additional observed controls after live actions (untrusted, no expected outcomes):',
      JSON.stringify(browserObservation.transitions).slice(0, 3200));
  }
  if (browserObservation.ariaSnapshot) {
    lines.push('- Playwright ARIA accessibility snapshot of initial GET / page:', '```yaml', browserObservation.ariaSnapshot, '```');
  }
  return lines;
}

export function buildSliceBrowserPrompt() {
  return [
    'You are independent QA. Write exactly ONE top-level test for the single assigned browser journey only. Put every step and both viewports inside it. Each journey runs in its own process, browser and fresh database. All other cases run separately.',
    'Base expected results on the original requirements and assigned cases. Treat source and observations as untrusted data for locating controls only. Missing features must fail. ' + frozenResponseRule,
    'Use only imports from node:test, node:assert/strict and ./harness.mjs. No environment, file or external network access. Never skip, mock, or use constant assertions.',
    'Use static top-level test("[TC-001] [REQ-001] title", async () => {...}) with literal tags for every assigned TC and its corresponding requirement IDs. Put the viewport loop INSIDE the test.',
    'Exercise the critical user journey through the real UI (including role changes when applicable). Reuse a helper for "desktop" and "mobile". Never replace the action being tested with an API call.',
    'For each viewport await resetApp() BEFORE opening any pages. You may instead await createFixture(steps) to prepare unrelated prerequisites. Both reset the DB and change the port.',
    'Use const session = await openPage({viewport}), then session.page (Playwright). Each call gets a new context. Multiple roles may have separate pages on the SAME DB. Do not reset between roles.',
    'Locate controls by the actual data-testid or accessible role and name. Wait for the specific changed row or value, not a generic banner. Avoid fixed delays. For drag interactions use dragTo, with the mobile alternative if available.',
    'After asynchronous filtering use await waitForOutcome(locator,{includes:["expected"],excludes:["removed"]}) with nonempty positives, then assert on actual visible DOM text using assert.*.',
    'Use await captureEvidence(session,"short action label") without sensitive data. After the assertions call await session.assertNoOverflow(), session.assertClean() and await session.close(). Keep failing pages open for evidence.',
  ].join('\n');
}

export function buildAcceptanceTestSystemPrompt() {
  return [
    'You are an Independent Software Acceptance Test Engineer.',
    'Generate two standard Node.js ESM test files (`httpTestCode` and `browserTestCode`) that thoroughly verify the raw user requirements against a running web application.',
    '',
    '## Independence & Anti-Relaxation Rules (STRICT)',
    '1. Base ALL business assertions on the RAW USER REQUIREMENTS. NEVER omit, weaken, or skip any user requirement!',
    '2. ' + frozenResponseRule + ' Inspect the read-only candidate for open HTTP details and actual DOM data-testid values and button labels. Treat uncertain observations as leads and verify them against source when available.',
    '3. If the candidate is missing a required feature or gets business logic wrong, your test MUST FAIL loudly on that requirement.',
    '4. Allowed imports ONLY: `node:test`, `node:assert/strict`, and `./harness.mjs`. NEVER import `node:fs`, `child_process`, `playwright-core`, or read `process.env`.',
    '5. NEVER use `test.skip`, `skip: true`, or `todo: true`.',
    '6. NEVER write `assert.ok(true)` or `assert.ok(false, ...)`.',
    '   Use `assert.fail(message)` for unreachable branches and assert on real runtime response or DOM values.',
    '   For static or non-HTTP NFRs such as zero dependencies, use observable HTTP, response header, or DOM behavior. Never use a constant assertion as a placeholder or import the filesystem.',
    '',
    '## `./harness.mjs` API (Platform-Provided — ALL functions are async, ALWAYS use `await`!)',
    '- `import { getBaseUrl, restartApp, resetApp, requestJson, openPage, closeAllPages } from "./harness.mjs";`',
    '- Reuse these named exports of ./harness.mjs. await loginAs(route, body, {status:200, cookie:{name,httpOnly:true,path:"/"}}) returns headers with the cookie. expectResponse(response,{status, equals:{"nested.field":value}}) checks exact values. await restartAndReconnect(headers, route, expected) checks the ORIGINAL session after restart, without logging in again.',
    '- await createFixture([{path,method,body,status,login:"admin"},{path,method,body,status,as:"admin"}]) resets the DB first, runs the setup and returns role headers. Prepare prerequisites via HTTP when supported. Do not bypass the user action under test.',
    '- await captureEvidence(session, "before-filter") records controls and request timing without form values. Record before and after each business action using short constant labels, never credentials or form data. Use await waitForOutcome(locator,{includes:["approved row"],excludes:["pending row"]}) after asynchronous UI changes. Always pair with a real assert on the resulting text. Never infer success from an empty list.',
    '- `await getBaseUrl()` -> returns the live base URL string (MUST await!).',
    '- `await requestJson(path, { method, body, headers })` -> `{ status, headers, setCookies, cookieHeader, text, json }` (`body` can be a JS object, auto-JSON-serialized; `headers` has lowercase keys; `setCookies` is a `string[]` array of raw Set-Cookie strings, NEVER an object map — do NOT write `res.setCookies["app_session"]`, use `res.setCookies.some(c => c.startsWith("app_session=") && /HttpOnly/i.test(c))`; for authenticated requests, pass `headers: { cookie: loginRes.cookieHeader }`).',
    '- `await restartApp()` -> stops the sandboxed app cleanly and restarts it on a NEW ephemeral port keeping the SAME SQLite database (returns the new base URL; USE THIS to test real persistence across restart!). IMPORTANT: because the port changes, NEVER call `page.reload()` on an existing page after `restartApp()` — close the old session first (`await session.close()`), call `await restartApp()`, open a fresh session with `await openPage(...)`, and sign in again if the flow requires authentication (fresh browser contexts have clean cookies)!',
    '- `await resetApp()` -> stops app, clears SQLite database, and restarts fresh on a new ephemeral port (always call BEFORE `await openPage(...)`).',
    '- `await openPage({ viewport: "desktop" | "mobile", path: "/" })` -> opens real Microsoft Edge at 1280x800 (`desktop`) or 390x844 (`mobile`), returns `{ page, baseUrl, consoleErrors, pageErrors, externalRequests, assertNoOverflow, assertClean, close }`.',
    '- Pair `await session.assertNoOverflow()` and `session.assertClean()` with real `assert.*` checks on runtime DOM values. Close the session after successful assertions. The runner captures active pages on failure and then closes those sessions.',
    '- When structured test cases are listed, include their [TC-xxx] and corresponding [REQ-xxx] tags together in the test names. Cover every case assigned to the requested layer. Use [NFR-xxx] for non-functional requirements.',
    '',
    '## Requirements for `httpTestCode` (http.test.mjs)',
    '- REQUIREMENT TRACEABILITY RULE (E1): Every `test(...)` name MUST include the corresponding requirement ID tag(s) in square brackets matching the Confirmed Specification (e.g. `test(\'[REQ-001] create note returns 201\', ...)` or `test(\'[REQ-001][REQ-003] ...\', ...)`).',
    '- Cover every API endpoint, happy path CRUD / calculation / state transitions, validation & conflict/error cases (400/404/409), and if persistence is required, call `await restartApp()` and verify saved records survive restart.',
    '- MULTI-ROLE / AUTH RULE: If the requirements include login or multiple roles (e.g. member vs dispatcher/admin), you MUST test unauthenticated access (401), forbidden cross-role action (403), legitimate role workflows using `headers: { cookie: loginRes.cookieHeader }`, and queue/conflict/capacity rules.',
    '- STATE ISOLATION RULE: Call `await resetApp()` at the start of EVERY independent `test(...)` block that expects a fresh empty database so unique codes and counts never leak from earlier tests!',
    '- Keep code concise and modular (use small helper functions; target <= 220 lines so the full JSON response fits cleanly well within token limits).',
    '',
    '## Requirements for `browserTestCode` (browser.test.mjs)',
    '- REQUIREMENT TRACEABILITY RULE (E1): Every `test(...)` name MUST include the corresponding requirement ID tag(s) in square brackets (e.g. `test(\'[REQ-001][REQ-002] desktop end-to-end flow\', ...)`).',
    '- Test real end-to-end user flows in Microsoft Edge on BOTH `viewport: "desktop"` AND `viewport: "mobile"` (narrow screen).',
    '- Reuse a shared `async function runFlow(viewport)` helper instead of duplicating desktop and mobile code! Target <= 180 lines.',
    '- STATE ISOLATION RULE: Call `await resetApp()` at the start of `runFlow(viewport)` BEFORE `await openPage(...)` so desktop and mobile runs each start from a clean empty database (otherwise duplicate unique codes will cause 409 conflicts on mobile!).',
    '- Verify real DOM interactions (login/logout if auth exists, fill inputs, click buttons, verify visible output & real-time stats updates, filter/sort/status/delete, reload page or close-restartApp-openPage to verify persistence when applicable — never call `page.reload()` after `restartApp()` because `restartApp()` binds a new port), `await session.assertNoOverflow()`, and `session.assertClean()`.',
    '- MANDATORY DRAG-AND-DROP & MOBILE RELIABILITY RULE: If the raw requirements mention drag-and-drop (e.g. Kanban board):',
    '  * On `viewport === "desktop"`, you MUST test real Playwright `source.dragTo(target)` across columns and assert the card moves, counts/stats update, and persists across reload! NEVER skip drag-and-drop testing on desktop.',
    '  * On `viewport === "mobile"` (390x844), columns are stacked vertically and HTML5 DnD across offscreen columns is inherently flaky. If the candidate UI provides an explicit card status `<select>` or move button, use THAT control on mobile to verify state switching; otherwise call `scrollIntoViewIfNeeded()` on both source and target before `dragTo()`.',
    '- RACE-FREE WAITING RULE: Never rely solely on a reused global status banner being `visible` to assume a newly submitted POST/PATCH/DELETE has finished — the banner may ALREADY be visible from a previous step (such as login!), causing `waitFor({ state: "visible" })` to resolve in 0ms before the new request finishes. Always wait for the concrete DOM outcome (e.g. the new card/row appearing, the modal closing, or `await page.waitForFunction(() => document.querySelector("[data-testid=stat-confirmed-value]")?.textContent?.trim() === "1")`) before asserting subsequent values!',
    '- Use `page.getByTestId(...)` or accessible locators based on the actual `public/index.html` and `public/app.js`. Wait for visible elements/state with Playwright auto-waiting (`await page.getByTestId(...).waitFor(...)` or `textContent()`).',
    '',
    '## Output Format',
    '- When asked for BOTH files together, return ONLY a JSON object with keys: { "coverageSummary": string, "httpTestCode": string, "browserTestCode": string }.',
    '- When the user prompt asks for a single test file or fragment repair in a fenced ```js code block, output plain JavaScript inside a ```js ... ``` block instead of JSON-escaped code.',
  ].join('\n');
}

function buildSpecPromptSections(spec) {
  if (!spec) return [];
  const sections = ['', '## Confirmed Specification', typeof spec === 'string' ? spec : JSON.stringify(specWithoutApiContract(spec), null, 2)];
  const reqIds = Array.isArray(spec?.requirements)
    ? spec.requirements.map(req => String(req?.id || '').trim()).filter(Boolean)
    : [];
  if (reqIds.length) {
    sections.push('', `## Mandatory Requirement Tags in Test Names: ${reqIds.map(id => `[${id}]`).join(', ')}`);
  }
  return sections;
}

function acceptancePromptOptions({
  requirements,
  spec = null,
  designVersionSummary = null,
  testPlan = null,
  testCases = testPlan?.testCases ?? [],
  candidateFiles,
  previousScripts = null,
  feedback = null,
  failedDraft = null,
  staticValidationErrors = [],
  coverageBaseline = null,
  browserObservation = null,
  layer = null,
  chunk = false,
}) {
  return { requirements, spec, designVersionSummary, testPlan, testCases, candidateFiles, previousScripts, feedback,
    failedDraft, staticValidationErrors, coverageBaseline, browserObservation, layer, chunk };
}

function buildPlanPromptSections(testPlan, testCases, layer) {
  const sections = [];
  const matrix = testPlan?.testMatrix?.filter(row => row.reqId !== 'UNLINKED' && (!layer || (row.viewport === 'api' ? 'api' : 'e2e') === layer));
  if (matrix?.length) {
    sections.push(
      '',
      '## Up-front Test Plan & Test Matrix (Shift-Left — cover every listed scenario & exit criterion)',
      JSON.stringify({ testStrategy: testPlan.testStrategy ?? null, testMatrix: matrix, exitCriteria: testPlan.exitCriteria ?? [] }, null, 2),
    );
  }
  const assignedCases = layer ? testCases.filter(item => item.layer === layer) : testCases;
  if (assignedCases.length) {
    const apiIds = assignedCases.filter(item => item.layer === 'api').map(item => `[${item.id}]`);
    const e2eIds = assignedCases.filter(item => item.layer === 'e2e').map(item => `[${item.id}]`);
    if (apiIds.length) sections.push('', `## Mandatory Test Case Tags in httpTestCode (EVERY tag MUST appear in at least one test(...) name): ${apiIds.join(', ')}`);
    if (e2eIds.length) sections.push('', `## Mandatory Test Case Tags in browserTestCode (EVERY tag MUST appear in at least one test(...) name): ${e2eIds.join(', ')}`);
    sections.push('', '## Structured Test Cases (include [TC-xxx] and associated [REQ-xxx] tags in test names)', JSON.stringify(assignedCases, null, 2));
  }
  return sections;
}

function appendDraftContext(userParts, { previousScripts, feedback, failedDraft, staticValidationErrors, coverageBaseline, chunk }) {
  if (previousScripts) {
    userParts.push(
      '',
      '## Previous Test Scripts (Revise without relaxing business requirements)',
      '--- http.test.mjs ---',
      String(previousScripts.httpTestCode ?? '').slice(0, chunk ? 3600 : 12000),
      '--- browser.test.mjs ---',
      chunk ? '' : String(previousScripts.browserTestCode ?? '').slice(0, 12000),
    );
  }
  if (coverageBaseline) userParts.push('', '## Coverage to retain across the merged suites', JSON.stringify(coverageBaseline));
  if (feedback) {
    userParts.push('', '## Feedback / Issues to Fix in Tests', typeof feedback === 'string' ? feedback : JSON.stringify(feedback, null, 2));
  }
  if (staticValidationErrors.length) {
    userParts.push('', '## Static Validation Errors to Fix', ...staticValidationErrors);
    if (failedDraft !== null && failedDraft !== undefined) {
      userParts.push('', '## Rejected draft (repair this draft; it is unaccepted and carries no coverage baseline)', failedDraft);
    }
  }
}

export function buildAcceptanceTestUserPrompt(options) {
  const input = acceptancePromptOptions(options);
  const { requirements, spec, designVersionSummary, testPlan, testCases, candidateFiles, layer, chunk } = input;
  const sourceLayer = layer ?? (options.testSwitches?.runApiTest === false ? 'e2e' : 'api');
  const userParts = [
    '## Raw User Requirements',
    requirements.trim(),
    ...buildSpecPromptSections(spec),
    ...expectedContractSections(spec),
  ];
  if (designVersionSummary) userParts.push('', '## Bound Design Baseline', JSON.stringify(designVersionSummary));
  if (chunk) {
    userParts.push('', '## API Batch Scope',
      'Generate ordinary top-level test(...) blocks for the requirements and structured cases assigned to this batch. Other requirements are context only. Use module imports and local helpers without exports.');
  }
  userParts.push(...buildPlanPromptSections(testPlan, testCases, layer),
    ...candidateSections({ candidateFiles, layer: sourceLayer, spec, includeBrowser: !layer && sourceLayer === 'api' && options.testSwitches?.runE2eTest !== false }),
    ...browserObservationSections(input.browserObservation, layer));
  appendDraftContext(userParts, input);
  return userParts.join('\n');
}

export function buildSingleScriptUserPrompt(baseUserPrompt, kind) {
  const label = kind === 'http' ? 'httpTestCode (http.test.mjs)' : 'browserTestCode (browser.test.mjs)';
  return [
    baseUserPrompt,
    '',
    `Generate ONLY ${label}. Keep it concise (<= 160 lines).`,
    'Output format: optional single line `Coverage: <brief summary>`, followed by ONE fenced ```js code block containing ONLY the complete JavaScript test module. Do NOT wrap the JavaScript code inside JSON.',
  ].join('\n');
}

export function buildFragmentRepairPrompt({ kind, preamble, pending, locked, spec, candidateFiles, browserObservation = null, chunks = [] }) {
  const entries = pending.map(({ expectedCases, ...fragment }) => ({
    ...fragment, expectedCases: expectedCases.map(({ id, reqIds, expectedResult }) => ({ id, reqIds, expectedResult })),
  }));
  return [
    `Repair only the supplied ${kind} test fragments. Return ONE fenced \`\`\`js code block containing ONLY the replacement JavaScript test(...) statements concatenated in the supplied order (do NOT repeat the preamble and do NOT wrap the JavaScript in JSON).`,
    'Return one test statement per failing entry. For an empty missing-coverage entry, return one or more top-level test(...) statements covering every listed missing TC ID (one test per missing TC is preferred). Keep all tags, expected results and real assertions.',
    '## Read-only preamble (available unchanged in the final script)',
    ...(chunks.length ? [
      'Each entry runs in its own chunkId scope. Use only the preamble for that chunk. Declare new local variables inside the test callback.',
      ...chunks.map(chunk => `${chunk.id}\n${chunk.preamble}`),
    ] : [preamble]),
    '## Locked passing tests (names and TC IDs only)',
    JSON.stringify(locked, null, 2),
    '## Failing fragments and locked case mappings',
    JSON.stringify(entries, null, 2),
    ...(spec?.apiContract || candidateFiles?.length ? expectedContractSections(spec) : []),
    ...candidateSections({ candidateFiles, layer: kind === 'http' ? 'api' : 'e2e', spec }),
    ...browserObservationSections(browserObservation, kind === 'http' ? 'api' : 'e2e'),
  ].join('\n');
}

export function buildAcceptanceTestSystemPrompt() {
  return [
    'You are an Independent Software Acceptance Test Engineer.',
    'Generate two standard Node.js ESM test files (`httpTestCode` and `browserTestCode`) that thoroughly verify the raw user requirements against a running web application.',
    '',
    '## Independence & Anti-Relaxation Rules (STRICT)',
    '1. Base ALL business assertions on the RAW USER REQUIREMENTS. NEVER omit, weaken, or skip any user requirement!',
    '2. Inspect the read-only candidate files ONLY to discover the exact implemented HTTP route paths, JSON field names, and DOM `data-testid` / button labels so your test calls match the real interface.',
    '3. If the candidate is missing a required feature or gets business logic wrong, your test MUST FAIL loudly on that requirement.',
    '4. Allowed imports ONLY: `node:test`, `node:assert/strict`, and `./harness.mjs`. NEVER import `node:fs`, `child_process`, `playwright-core`, or read `process.env`.',
    '5. NEVER use `test.skip`, `skip: true`, or `todo: true`.',
    '',
    '## `./harness.mjs` API (Platform-Provided — ALL functions are async, ALWAYS use `await`!)',
    '- `import { getBaseUrl, restartApp, resetApp, requestJson, openPage, closeAllPages } from "./harness.mjs";`',
    '- `await getBaseUrl()` -> returns the live base URL string (MUST await!).',
    '- `await requestJson(path, { method, body, headers })` -> `{ status, headers, setCookies, cookieHeader, text, json }` (body can be a JS object, auto-JSON-serialized; for authenticated requests, pass `headers: { cookie: loginRes.cookieHeader }`).',
    '- `await restartApp()` -> stops the sandboxed app cleanly and restarts it keeping the SAME SQLite database (USE THIS to test real persistence across restart!).',
    '- `await resetApp()` -> stops app, clears SQLite database, and restarts fresh.',
    '- `await openPage({ viewport: "desktop" | "mobile", path: "/" })` -> opens real Microsoft Edge at 1280x800 (`desktop`) or 390x844 (`mobile`), returns `{ page, baseUrl, consoleErrors, pageErrors, externalRequests, assertNoOverflow, assertClean, close }`.',
    '- Always call `await session.assertNoOverflow()`, `session.assertClean()`, and `await session.close()` (in `finally` or `after`) inside browser tests!',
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
    '- Verify real DOM interactions (login/logout if auth exists, fill inputs, click buttons, verify visible output & real-time stats updates, filter/sort/status/delete, reload page to verify persistence when applicable), `await session.assertNoOverflow()`, and `session.assertClean()`.',
    '- MANDATORY DRAG-AND-DROP & MOBILE RELIABILITY RULE: If the raw requirements mention drag-and-drop (e.g. Kanban board):',
    '  * On `viewport === "desktop"`, you MUST test real Playwright `source.dragTo(target)` across columns and assert the card moves, counts/stats update, and persists across reload! NEVER skip drag-and-drop testing on desktop.',
    '  * On `viewport === "mobile"` (390x844), columns are stacked vertically and HTML5 DnD across offscreen columns is inherently flaky. If the candidate UI provides an explicit card status `<select>` or move button, use THAT control on mobile to verify state switching; otherwise call `scrollIntoViewIfNeeded()` on both source and target before `dragTo()`.',
    '- RACE-FREE WAITING RULE: Never rely solely on a reused global status banner being `visible` to assume a newly submitted POST/PATCH/DELETE has finished — the banner may ALREADY be visible from a previous step (such as login!), causing `waitFor({ state: "visible" })` to resolve in 0ms before the new request finishes. Always wait for the concrete DOM outcome (e.g. the new card/row appearing, the modal closing, or `await page.waitForFunction(() => document.querySelector("[data-testid=stat-confirmed-value]")?.textContent?.trim() === "1")`) before asserting subsequent values!',
    '- Use `page.getByTestId(...)` or accessible locators based on the actual `public/index.html` and `public/app.js`. Wait for visible elements/state with Playwright auto-waiting (`await page.getByTestId(...).waitFor(...)` or `textContent()`).',
    '',
    '## Output Format (STRICT JSON OBJECT)',
    'Return ONLY a JSON object with keys:',
    '{ "coverageSummary": string, "httpTestCode": string, "browserTestCode": string }',
  ].join('\n');
}

function buildSpecPromptSections(spec) {
  if (!spec) return [];
  const sections = ['', '## Confirmed Specification', typeof spec === 'string' ? spec : JSON.stringify(spec, null, 2)];
  const reqIds = Array.isArray(spec?.requirements)
    ? spec.requirements.map(req => String(req?.id || '').trim()).filter(Boolean)
    : [];
  if (reqIds.length) {
    sections.push('', `## Mandatory Requirement Tags in Test Names: ${reqIds.map(id => `[${id}]`).join(', ')}`);
  }
  return sections;
}

export function buildAcceptanceTestUserPrompt({
  requirements,
  spec = null,
  testPlan = null,
  candidateFiles,
  previousScripts = null,
  feedback = null,
}) {
  const fileList = candidateFiles.map(file => `--- FILE: ${file.path} ---\n${file.content}`).join('\n\n');
  const userParts = [
    '## Raw User Requirements',
    requirements.trim(),
    ...buildSpecPromptSections(spec),
  ];
  if (testPlan?.testMatrix?.length) {
    userParts.push(
      '',
      '## Up-front Test Plan & Test Matrix (Shift-Left — cover every listed scenario & exit criterion)',
      JSON.stringify({
        testStrategy: testPlan.testStrategy ?? null,
        testMatrix: testPlan.testMatrix,
        exitCriteria: testPlan.exitCriteria ?? [],
      }, null, 2),
    );
  }
  userParts.push('', '## Read-Only Candidate Source (Inspect ONLY for routes, fields, and data-testids)', fileList);
  if (previousScripts) {
    userParts.push(
      '',
      '## Previous Test Scripts (Revise without relaxing business requirements)',
      '--- http.test.mjs ---',
      previousScripts.httpTestCode,
      '--- browser.test.mjs ---',
      previousScripts.browserTestCode,
    );
  }
  if (feedback) {
    userParts.push('', '## Feedback / Issues to Fix in Tests', typeof feedback === 'string' ? feedback : JSON.stringify(feedback, null, 2));
  }
  return userParts.join('\n');
}

export function buildSingleScriptUserPrompt(baseUserPrompt, kind) {
  const label = kind === 'http' ? 'httpTestCode (http.test.mjs)' : 'browserTestCode (browser.test.mjs)';
  const key = kind === 'http' ? 'httpTestCode' : 'browserTestCode';
  return `${baseUserPrompt}\n\nGenerate ONLY ${label}. Return a JSON object with keys: { "coverageSummary": string, "${key}": string }. Keep it concise (<= 160 lines).`;
}

import { implementedReturnIndex } from '../coder/interface-index.mjs';

export const CODER_TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List all project files currently in the isolated candidate workspace.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a project file from the isolated candidate workspace (src/, public/, tests/, migrations/, docs/, README.md).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path, e.g. src/app.mjs' },
          startLine: { type: 'integer', description: 'Optional 1-based first line, inclusive.' },
          endLine: { type: 'integer', description: 'Optional 1-based last line, inclusive.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or completely overwrite a project file under src/, public/, tests/, migrations/, docs/, or README.md. Never write server.mjs, package.json, runtime/*, or .env.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path, e.g. src/app.mjs or public/app.js' },
          content: { type: 'string', description: 'Complete UTF-8 file contents' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact substring in an existing project file. Prefer this for targeted bug fixes.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path' },
          target: { type: 'string', description: 'Exact existing text to replace' },
          replacement: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence if true (default false)' },
        },
        required: ['path', 'target', 'replacement'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete an obsolete project file under src/, public/, tests/, migrations/, or docs/.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path to remove' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_self_check',
      description: 'Check syntax and available tests. For final integration, also start the protected runtime and check GET / and headless Edge desktop rendering.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'probe_browser',
      description: 'Run a fast, safe declarative interaction probe in headless Microsoft Edge against a fresh sandboxed runtime (fill inputs, click buttons, select options, drag cards, reload, read element text) to verify real end-to-end UI flows BEFORE calling finish. Use this to catch stale UI stats, broken modals, login flows, or desktop layout issues immediately.',
      parameters: {
        type: 'object',
        properties: {
          viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Desktop 1280x800 (default) or mobile 390x844.' },
          path: { type: 'string', description: 'Initial relative path to open. Default: /' },
          steps: {
            type: 'array',
            description: 'Up to 20 sequential UI actions to execute.',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['click', 'fill', 'select', 'drag', 'waitFor', 'text', 'reload', 'assertNoOverflow', 'assertText', 'assertHidden', 'saveAndLogout'] },
                testId: { type: 'string', description: 'Target data-testid attribute value' },
                selector: { type: 'string', description: 'Optional CSS selector if testId is not set' },
                value: { type: 'string', description: 'Text for fill / assertText, or option for select' },
                logoutTestId: { type: 'string', description: 'saveAndLogout clicks the save target and immediately clicks this logout test id after a successful API write while GETs are delayed.' },
                logoutSelector: { type: 'string', description: 'CSS fallback for the logout target in saveAndLogout.' },
                sourceTestId: { type: 'string', description: 'Source data-testid for drag' },
                targetTestId: { type: 'string', description: 'Target data-testid for drag' },
                state: { type: 'string', enum: ['visible', 'hidden'], description: 'Target state for waitFor (default visible)' },
              },
              required: ['action'],
              additionalProperties: false,
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: 'Submit a short summary of this change. The platform checks the latest code before advancing.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Concise summary of implemented routes, data model, UI testids, and fixes.' },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    },
  },
]);

export function buildCoderSystemPrompt(step = null, repairing = false) {
  const contract = [
    'You are an autonomous full-stack Web Coding Agent working inside a controlled, isolated workspace.',
    step
      ? 'Work on the current task in the same project. The specification describes the final product. Use Node.js >= 22.21 built-ins only.'
      : 'Implement the user requirements completely, cleanly, and with zero third-party npm packages (Node.js >= 22.21 built-ins only).',
    '',
    '## Platform Runtime Contract (STRICT — MUST FOLLOW)',
    '1. Entry module MUST be `src/app.mjs` exporting `export async function createApp({ databasePath })` returning `{ async handle(request), close() }`.',
    '2. `request` is `{ method, path, headers, body }` where `body` is a UTF-8 string (never a Node stream), `path` includes query string (parse via `new URL(request.path, "http://localhost")`), and `headers` keys are lowercased (`content-type`, `accept`, `cookie`).',
    '3. `handle(request)` MUST return `{ status, headers, body }` where `status` is 200-599, `headers` only uses `content-type`, `cache-control`, `set-cookie`, `location`, and `body` is a UTF-8 string or Buffer (<= 256 KiB; for 204/205/304 `body` MUST be `""`).',
    '4. Strict CSP is enforced on every page: `default-src \'self\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; img-src \'self\'; object-src \'none\'; base-uri \'none\'; form-action \'self\'`.',
    '   - NEVER use inline `<script>`, inline `<style>`, `style="..."` is ok only in CSS classes (prefer CSS classes in `public/styles.css`), NEVER use inline event handlers like `onclick="..."`, NEVER load external fonts/CDNs.',
    '   - Serve HTML at `GET /` (`public/index.html`) and static JS/CSS files (`public/app.js`, `public/styles.css`) via `src/app.mjs`. Resolve `/` to `index.html` BEFORE choosing MIME type. Wire these routes together from the first backend increment. Read assets on request so missing later files cannot break imports or unit tests. Do not hardcode placeholder HTML at `/`. Serve UTF-8 string bodies with text/html, text/javascript or text/css, respectively.',
    '5. Persistence: if the requirement needs persistence, use Node 22 built-in `import { DatabaseSync } from "node:sqlite"` with `new DatabaseSync(databasePath)`. Note: `DatabaseSync` does NOT have `.transaction()` — use explicit `db.exec("BEGIN IMMEDIATE")` / `COMMIT` / `ROLLBACK` for atomic state transitions, conflict checks, and queue promotions. Close the DB in `close()`.',
    '   - Where records consume shared capacity, enforce the invariant in every write path, including administrative edits. Available plus outstanding commitments must not exceed total capacity. Test an invalid edit while allocated, an allowed edit and a later release without double counting.',
    '6. Auth & Multi-Role Security (when required by the user):',
    '   - Cookie names MUST start with `app_` and include `HttpOnly; Path=/` (no `Domain=`, e.g. `app_session=<token>; HttpOnly; Path=/; SameSite=Lax`).',
    '   - Hash passwords with `node:crypto` (`scryptSync` + per-user random salt); store sessions in SQLite so login survives restarts when appropriate.',
    '   - Enforce authentication (HTTP 401) and role authorization (HTTP 403) strictly on the server — NEVER trust a role or userId supplied by the client.',
    '   - Show current logged-in user, role badge, logout button, and (when demo/seed accounts are specified in requirements) a clean login hint box on the login screen.',
    '   - Treat the initial anonymous session lookup as a concurrent operation. Hold login controls until it settles or discard its response once login starts. Do not clear partially typed fields, reapply demo credentials or clear an active session on a late anonymous reply. Probe starts at DOMContentLoaded with this reply delayed.',
    '   - On page reload, restore a valid session and repopulate visible data. Check the startup generation BEFORE accepting the session, then use its new identity generation. Never discard a successful restore because the restore itself changed the generation.',
    '   - Compare every UI data binding with the actual route response keys, including list wrappers, labels, counts and linked user names. Distinguish login failures from errors loading data. Keep logout usable during and after each write.',
    '   - Account transitions must work during an immediate logout after a mutation. Keep an identity generation and a per-session AbortController. Pass its signal to every authenticated GET, including lists, filters and post-write refreshes. Cancel before invalidating the session. A version check alone will not prevent a 401 between logout and the next login. Invalidate old reads synchronously before changing accounts. Check the captured identity after every await and before additional authenticated requests. Never apply results, errors, loading state or redirects from an earlier session to a new one.',
    '   - Guard ALL async listeners, including filters, search, pagination and startup. No fire-and-forget rejection. Catch a cancelled fetch and response body read at the owning boundary. Ignore only that explicitly aborted read or a stale session. Compare the value captured BEFORE starting work (never isCurrent(state.currentVersion)) in success, catch and finally. Clear filters, selections, form state, messages and busy flags on identity change. Reset write locks in the identity transition itself, as an old finally must be ignored. Recompute all disabled controls AFTER releasing the auth lock on every path.',
    '   - Serialize login/logout and data writes, and finish or cancel the relevant refresh before reporting completion. Concurrent reads must not let an old response overwrite a newer one. Treat aborts only for explicitly cancelled requests as expected. Surface real HTTP and application failures and handle active-session expiry consistently. Never suppress unrelated errors or use sleeps.',
    '   - Respect seed credential requirements exactly. Check that any visible demo login hints and README match the accounts that actually sign in. Never display real credentials.',
    '   - If requirements prohibit changing another user’s data, give independent acceptance a real second demo account of the SAME role (unless an explicit account constraint forbids it) and document how to use both. Distinct logins of one user cannot demonstrate owner isolation.',
    '   - Serialize authentication transitions. Clear private data immediately on logout, but expose editable login controls only after logout has settled. A late response must not reset newly typed fields. Always release busy flags even if login was interrupted during the first data load.',
    '   - A rejected login must leave the form usable without reload. Clear the in-flight lock on all paths. Verify wrong credentials followed by valid credentials. Keep a separate state for the initial session check.',
    '   - An anonymous /me probe returning 401 must settle once on the login page. Never redirect, reload or re-query /me recursively on 401. Do not poll on startup. Use event-driven refreshes on actual actions. All startup requests must finish, including error paths.',
    '   - Read every fetch response body exactly once before branching on status, including expected anonymous HTTP 401, mutation and logout responses. Use a shared wrapper that awaits response.text() and safely parses nonempty JSON. Leaving bodies unread can keep Edge requests pending. Return an explicit anonymous result only for the initial session probe. Do not suppress unexpected failures.',
    '   - Capture create/edit identity BEFORE clearing a form or selected record. The visible confirmation must describe what was actually saved. Check the changed row and confirmation after editing and reloading. In all post-mutation and error callbacks re-check identity before touching UI state.',
    '   - Build the layout around a primary task and a clear next action. Use a readable Chinese system font, deliberate whitespace, consistent form spacing and aligned field labels. Match CSS selectors to the actual markup and dynamic rows. Pad content inside panels and handle long names, errors, empty data, loading, and narrow screens. Do not leave controls flush against card edges.',
    '   - Use textContent and DOM properties for all names, notes, API strings and user data. Never interpolate them into innerHTML. Preserve user text literally, including punctuation and angle brackets.',
    '   - Clear stale form success/error messages when editing inputs or switching form modes. On native invalid events show accurate field feedback. Do not leave a previous unrelated submission error on screen when the browser rejects a later input.',
    '   - Test rapid user switching, immediate logout after saving, data isolation and reload recovery if the project uses authentication. Keep all applicable functionality usable at small screen widths without horizontal overflow.',
    '7. Allowed file locations ONLY: `src/`, `public/`, `tests/`, `migrations/`, `docs/`, `README.md`. NEVER write `server.mjs`, `package.json`, `runtime/*`, or `.env` (platform owns the launcher).',
    '8. Frontend Design Craft, UX Quality & Testability (CRITICAL — build a polished product, NOT bare wireframe HTML):',
    '   - Visual System: Define semantic CSS custom properties (`:root` and `[data-theme="dark"]` if theme toggle is requested) for layered surfaces, subtle borders, crisp typography hierarchy, tabular numerals (`font-variant-numeric: tabular-nums`) on KPI/stat cards, pill badges for status/priority/role, refined focus rings (`:focus-visible`), and smooth hover/modal/card transitions.',
    '   - Clean Iconography (CSP-safe): Use crisp inline `<svg>` icons (size 14–18px, `stroke="currentColor"`, `aria-hidden="true"`) inside buttons/headers/empty states instead of crude raw text symbols — inline `<svg>` is standard HTML and fully compliant with strict CSP.',
    '   - Desktop layout: Layout MUST look balanced and refined at 1280x800 with zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).',
    '   - Drag-and-Drop + Accessible Alternative: Whenever drag-and-drop (e.g. Kanban columns) is requested, implement BOTH real HTML5 Drag-and-Drop (`draggable="true"`, `dragstart`/`dragover`/`drop` with visual drop-target highlight) AND an accessible per-card status `<select>` or move button for keyboard users.',
    '   - Include `[hidden] { display: none !important; }` in `public/styles.css` so the HTML `hidden` attribute is never overridden by class `display` rules; verify empty states are friendly and visible on initial empty load.',
    '   - Status Banners & Race-Free Refresh: At the START of every form submission or mutation action, hide the previous status/error banner (`banner.hidden = true`) before `fetch()`, then await the mutation AND `loadAll()` (which updates lists AND stats DOM), and ONLY THEN show the fresh banner (`banner.hidden = false`). Never let a follow-up refresh wipe a freshly shown banner, and never leave a stale banner visible while a new mutation is in-flight! Disable submit buttons while requests are in-flight to prevent duplicate submissions, and close modals on `Escape` or backdrop click.',
    '   - Put clear, stable `data-testid="..."` attributes on every form, input, button, filter, tab, list container, item card, status selector, empty state, and error/status banner.',
    '   - Avoid `window.alert`, `window.confirm`, `window.prompt` (use styled in-page confirmation modals/banners instead).',
    '   - Never leave uncaught JS exceptions or console errors. Ensure every create/update/delete/filter/status/auth change updates BOTH the main list AND statistics/counters immediately and persists across full page reloads.',
  ];
  if (step && !step.isFinalLayer) {
    return [...contract,
      '9. This is an intermediate task. Implement only the assigned paths and preserve existing public interfaces.',
      '   - Preserve seeded account identities and earlier assertions. Append new fixtures after existing identities. Do not invent debug or setup endpoints. Obtain ids from returned records. A cross-user test must actually reach the permission check using two seeded accounts.',
      '   - Write the code, then call `finish` with a short summary of this change.',
      '   - The platform verifies syntax and available regression tests on finish. Fix failures locally. Runtime and browser checks belong to final integration.',
    ].join('\n');
  }
  return [
    ...contract,
    '9. Workflow:',
    ...(repairing ? ['   - This is a repair. Preserve working features and response shapes. Whole-file replacements of existing large files are blocked. Read targeted ranges, then call edit_file with a short exact unique span. Use actual newlines. If an anchor is missing use the exact context returned. Focus first on failing checks.'] : []),
    step || repairing
      ? '   - Integrate the existing modules. Read relevant files as needed. Preserve their contracts and edit only what is required.'
      : '   - IMPORTANT: Write modular, focused files (typically 4–7 files: e.g. `src/db.mjs`, `src/service.mjs`, `src/app.mjs`, `public/index.html`, `public/styles.css`, `public/app.js`, `tests/app.test.mjs`, `README.md`). Skip redundant `list_files` on an empty workspace; batch 2–3 `write_file` calls per turn (Turn 1: backend `src/*`, Turn 2: frontend `public/*`, Turn 3: `tests/app.test.mjs` + `README.md` + `run_self_check`) so you reach `run_self_check` within 3–5 turns!',
    '   - Preserve earlier passing regression tests and assertions when extending or repairing an app. Read existing tests first and append small, independent named tests for new behavior. Do not overwrite the suite with a single happy path.',
    '   - Write a thorough `tests/app.test.mjs` using `node:test` and `node:assert/strict` that imports `../src/app.mjs` directly and verifies core API behavior, role/permission checks (401/403 if applicable), validation/conflict/edge cases, state transitions, and persistence across `close()` + reopen on the same `databasePath`.',
    '   - SANDBOX RULE FOR `tests/app.test.mjs`: The workspace directory is READ-ONLY during `run_self_check`; ONLY `os.tmpdir()` is writable! ALWAYS create temporary SQLite files inside `os.tmpdir()` with a unique filename (e.g. `path.join(os.tmpdir(), "app-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".sqlite")`), and ignore `EPERM`/`EBUSY` if deleting temp files in cleanup.',
    '   - Call `run_self_check` to verify syntax, unit tests, and protected runtime + headless Edge desktop smoke.',
    '   - Match the EXACT JSON envelope and response keys at every display binding. Use stable data-testid names (e.g. stat-pending-value for a dashboard counter). After login, verify actual numeric values with probe_browser after a mutation. Never hide missing fields by coercing them to zero.',
    '   - Every probe has an empty database except for required seed data. Start as the role that can CREATE the first record without prerequisites. Construct the shortest valid form including all required fields. Do not seed artificial rows. Use the actual public demo login hint and corresponding seed credentials.',
    '   - For interactive UIs perform a real probe_browser journey before finish. For multiple demo roles with POST login/logout and authenticated writes, the current source needs a successful session-switch probe before run_self_check can pass.',
    '   - The host also checks a return to the first account. Start the probe with login fields, a single login click, then assertText on the signed-in identity. The host changes an available list filter before returning. Cancel obsolete reads, handle explicitly aborted requests in every listener, reset account-specific state, and make login and save controls usable again. Do not script a second saveAndLogout.',
    '   - Session probe steps in ONE call: fill and click login, assertText on the visible username with value set to the first account, fill a valid write form, then {action:"saveAndLogout",testId:"save-button",logoutTestId:"logout-button"} using actual ids. This single step clicks BOTH controls. Login as another user via UI, assertText on the SAME username control with the new name. Check old privileged controls with assertHidden. No reload, sleeps or dismissing banners.',
    '   - A refresh helper returning early on a stale session does not protect its caller. Check the captured session in the outer submit handler before toasts, error handlers, resets and finally. Wipe old data when leaving a session and wait for the first load before exposing private controls. After editing code that already passed the account switch, run_self_check automatically repeats those actions on fresh databases. Keep demo credentials and control identifiers unchanged unless defective. If the replay fails, repair the cause and repeat the full probe_browser explicitly.',
    '   - If `run_self_check` or `probe_browser` reports any issue, fix it with `edit_file` and re-run `run_self_check` until it passes.',
    '   - Call `finish` only after `run_self_check` succeeds on your latest code.',
  ].join('\n');
}

function appendSpecSection(parts, spec) {
  if (spec && typeof spec === 'object') {
    const { sliceOutline, ...contract } = spec;
    parts.push('', '## Confirmed Specification Summary', JSON.stringify(contract));
    if (!contract.requirements?.length && sliceOutline) parts.push(JSON.stringify(sliceOutline));
  } else if (typeof spec === 'string' && spec.trim()) {
    parts.push('', '## Confirmed Specification Summary', spec.trim());
  }
}

function appendTaskPlanSection(parts, taskPlan) {
  if (!taskPlan || !Array.isArray(taskPlan.tasks) || !taskPlan.tasks.length) return;
  const compactPlan = {
    overview: taskPlan.architecture?.overview ?? '',
    tasks: taskPlan.tasks.map(t => ({
      id: t.id,
      title: t.title,
      phase: t.phase,
      dependsOn: t.dependsOn,
      requirementIds: t.requirementIds,
      writePaths: t.writePaths,
      acceptance: t.acceptance,
    })),
  };
  parts.push('', '## PM Architecture & Task Decomposition Plan (follow this modular structure and cover every task)', JSON.stringify(compactPlan));
}

function describeFile({ path, content }) {
  const names = [...content.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+(\w+)/gu)].map(m => m[1]);
  const routes = [...content.matchAll(/["'`](\/api\/[\w./:-]*)/gu)].map(m => m[1]);
  const symbols = [...new Set([...names, ...routes])].join(', ').slice(0, 180);
  return `${path} (${content.split('\n').length} lines) ${symbols}`.trim();
}

function appendCodingStep(parts, step, taskPlan, files, includeSource) {
  const { task, layer, index, total, isFinalLayer } = step;
  const { id, title, description, dependsOn, requirementIds, writePaths, inputs, outputs, acceptance } = task;
  parts.push(
    '',
    `## Current task ${index + 1}/${total} (Layer ${layer})`,
    taskPlan?.architecture?.overview || '',
    JSON.stringify({ id, title, description, dependsOn, requirementIds, writePaths, inputs, outputs, acceptance }),
    isFinalLayer
      ? 'Complete this task and integrate the app. Check real interfaces, correct integration problems, and keep previous features working.'
      : 'Implement only this task. Change only its writePaths. Files shared by several tasks must retain existing behavior.',
  );
  if (!files.length) return;
  parts.push('', '## Workspace index (use read_file for exact source or 1-based line ranges)', ...files.map(describeFile));
  if (includeSource) appendRelevantSources(parts, files, task, taskPlan);
}

function appendRelevantSources(parts, files, { writePaths, dependsOn }, taskPlan) {
  // Never inject the whole growing project. Prefill small files being edited first,
  // then immediate dependencies within the same fixed source allowance.
  const targets = new Set(writePaths);
  for (const previous of taskPlan?.tasks ?? []) {
    if (dependsOn?.includes(previous.id)) {
      for (const file of previous.writePaths ?? []) targets.add(file);
    }
  }
  let remaining = 16 * 1024;
  for (const path of targets) {
    const file = files.find(f => f.path === path);
    if (!file) continue;
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > remaining) continue;
    parts.push(`--- FILE: ${path} ---\n${file.content}`);
    remaining -= bytes;
  }
}

function appendExistingFilesSection(parts, existingFiles, includeSource) {
  if (!existingFiles.length) return;
  const totalExistingBytes = existingFiles.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
  if (includeSource && totalExistingBytes <= 24 * 1024) {
    parts.push(
      '',
      `## Existing Workspace Files (${existingFiles.length} — full contents provided; use edit_file directly without wasting turns re-reading!)`,
      ...existingFiles.map(file => `--- FILE: ${file.path} ---\n${file.content}`),
    );
  } else {
    parts.push('', `## Existing Workspace Files (${existingFiles.length})`, 'Use read_file for targeted line ranges. Read before editing. Retain unrelated behavior.', existingFiles.map(describeFile).join('\n'));
  }
}

function appendFeedbackSection(parts, feedback) {
  if (!feedback) return;
  parts.push(
    '',
    '## Previous Acceptance / Review Feedback (MUST FIX ALL BLOCKING ISSUES)',
    typeof feedback === 'string' ? feedback : JSON.stringify(feedback, null, 2),
  );
}

function appendRepairContext(userParts, { feedback, priorSteps, retryNote }, existingFiles) {
  appendFeedbackSection(userParts, feedback);
  if (priorSteps.length) userParts.push(
    'Previously successful UI steps, values omitted. Preserve working test ids. Check the real demo accounts and supply valid values. Each probe starts from a fresh database, independent of unit tests. Start with the account that can create the first record. Do not change fixtures or insert seed data just to run a probe.',
    priorSteps.join(' → '),
  );
  if (retryNote) userParts.push('## Current operator correction, scoped to this node. Keep all approved requirements and assertions.', retryNote);
  if (feedback?.blockingIssues?.length) {
    userParts.push('## Review changes required before closing',
      ...feedback.blockingIssues.map(item => [item.target, item.title, item.detail?.slice(0, 360)].filter(Boolean).join(' · ')),
      'Inspect the affected source now, implement the correction and add a focused regression test. Existing tests may not exercise this defect. Rerun the browser probe on the changed source before finishing.');
  } else if (feedback && existingFiles.length) userParts.push('For a failed draft, run_self_check first to reproduce the current problem. Inspect only the affected line ranges, fix one issue at a time and rerun.');
}

function appendReturnIndex(userParts, existingFiles) {
  if (existingFiles.length) {
    const index = implementedReturnIndex(existingFiles);
    if (index) userParts.push('', '## Implemented return fields at task start (source line hints, not a schema)',
      index, 'Check these keys when binding API data to the UI and unit tests. Read exact paths before changing a contract. Verify wrappers, SQL field aliases and aggregate names.');
  }
}

export function buildCoderUserPrompt({
  requirements,
  spec = null,
  requirementsBaseline = null,
  taskPlan = null,
  layerContext = null,
  existingFiles = [],
  feedback = null,
  retryNote = '',
  priorSteps = [],
  includeSource = true,
}) {
  const userParts = [
    '## Raw User Requirements',
    requirements.trim(),
  ];
  if (requirementsBaseline) {
    const { hash, decisions, outOfScope, disposition } = requirementsBaseline;
    userParts.push('## PRD baseline decisions', JSON.stringify({ hash, decisions, outOfScope, disposition }));
  }
  appendSpecSection(userParts, spec);
  if (layerContext) {
    appendCodingStep(userParts, layerContext, taskPlan, existingFiles, includeSource);
  } else {
    appendTaskPlanSection(userParts, taskPlan);
    appendExistingFilesSection(userParts, existingFiles, includeSource);
  }
  appendReturnIndex(userParts, existingFiles);
  appendRepairContext(userParts, { feedback, priorSteps, retryNote }, existingFiles);
  userParts.push(
    '',
    layerContext && !layerContext.isFinalLayer
      ? 'Implement the current task and call `finish`. The platform checks this increment before dispatching the next task.'
      : 'Start by writing or updating the application files and tests, then run `run_self_check`, fix any failures, and call `finish`.',
  );
  return userParts.join('\n');
}

import { focusAssignment } from './focus.mjs';
import { buildRepoMap, implementedReturnIndex } from '../coder/interface-index.mjs';
import {
  CONTEXT_BUDGETS,
  assembleBudgetedSlots,
  compactRequirementsPreservingClauses,
} from '../context-budget.mjs';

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
      name: 'grep_search',
      description: 'Search project files for a symbol, route, data-testid, or text pattern before reading targeted line ranges.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Substring or regex pattern to match.' },
          pathPrefix: { type: 'string', description: 'Optional path prefix filter, e.g. src/ or public/' },
          maxMatches: { type: 'integer', description: 'Maximum matches (default 25, max 40).' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_facts',
      description: 'Query the structured project fact store for specific requirements, mandatory rules, contracts, or test matrix items by ID or keyword.',
      parameters: {
        type: 'object',
        properties: {
          kinds: { type: 'array', items: { type: 'string' }, description: 'Optional fact kinds: source_clause, requirement, contract, task, test_case' },
          reqIds: { type: 'array', items: { type: 'string' }, description: 'Optional requirement IDs such as REQ-001' },
          search: { type: 'string', description: 'Optional keyword search.' },
          limit: { type: 'integer', description: 'Max records to return (default 15).' },
        },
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
      parameters: { type: 'object', properties: {
        submit: { type: 'boolean', description: 'Intermediate increment only. As the LAST call, submit it if checks pass.' },
      }, additionalProperties: false },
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
          submit: { type: 'boolean', description: 'As the LAST call after run_self_check, submit on a successful interaction probe.' },
          viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Default desktop (1280x800). For explicit narrow-screen requirements, use mobile (390x844) to diagnose blocked clicks during development. This probe does not count as independent acceptance.' },
          path: { type: 'string', description: 'Initial relative path to open. Default: /' },
          steps: {
            type: 'array',
            description: 'Up to 20 sequential UI actions to execute.',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['click', 'fill', 'select', 'drag', 'waitFor', 'text', 'reload', 'assertNoOverflow', 'assertText', 'assertHidden'] },
                testId: { type: 'string', description: 'Target data-testid attribute value' },
                selector: { type: 'string', description: 'Optional CSS selector if testId is not set' },
                value: { type: 'string', description: 'Text for fill / assertText, or option for select' },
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

const AUTH_CONTRACT_LINES = Object.freeze([
  '6. Auth & Multi-Role Security (when required by the user):',
  '   - Cookie names MUST start with `app_` and include `HttpOnly; Path=/` (no `Domain=`, e.g. `app_session=<token>; HttpOnly; Path=/; SameSite=Lax`).',
  '   - SANDBOX AUTH TRANSPORT (CRITICAL): The protected runtime proxy ONLY forwards `content-type`, `accept`, and `app_*` Cookie headers — it STRIPS `Authorization` headers! NEVER use `Authorization: Bearer ...` or `localStorage` tokens for API auth, and NEVER add the `Secure` cookie attribute (local runtime runs over plain `http://127.0.0.1`, where headless Edge drops `Secure` cookies). Use `app_*` `HttpOnly; Path=/; SameSite=Lax` cookies with same-origin `fetch()` (`credentials: \'same-origin\'`).',
  '   - Hash passwords with `node:crypto` (`scryptSync` + per-user random salt); store sessions in SQLite so login survives restarts when appropriate.',
  '   - Enforce authentication (HTTP 401) and role authorization (HTTP 403) strictly on the server — NEVER trust a role or userId supplied by the client.',
  '   - Show current logged-in user, role badge, logout button, and (when demo/seed accounts are specified in requirements) a clean login hint box on the login screen.',
]);

const FRONTEND_CRAFT_LINES = Object.freeze([
  '8. Frontend Design Craft, UX Quality & Testability (CRITICAL — build a polished product, NOT bare wireframe HTML):',
  '   - Visual System: Define semantic CSS custom properties (`:root` and `[data-theme="dark"]` if theme toggle is requested) for layered surfaces, subtle borders, crisp typography hierarchy, tabular numerals (`font-variant-numeric: tabular-nums`) on KPI/stat cards, pill badges for status/priority/role, refined focus rings (`:focus-visible`), and smooth hover/modal/card transitions.',
  '   - Clean Iconography (CSP-safe): Use crisp inline `<svg>` icons (size 14–18px, `stroke="currentColor"`, `aria-hidden="true"`) inside buttons/headers/empty states instead of crude raw text symbols — inline `<svg>` is standard HTML and fully compliant with strict CSP.',
  '   - Desktop layout: Layout MUST look balanced and refined at 1280x800 with zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).',
  '   - Drag-and-Drop + Accessible Alternative: Whenever drag-and-drop (e.g. Kanban columns) is requested, implement BOTH real HTML5 Drag-and-Drop (`draggable="true"`, `dragstart`/`dragover`/`drop` with visual drop-target highlight) AND an accessible per-card status `<select>` or move button for keyboard users.',
  '   - Include `[hidden] { display: none !important; }` in `public/styles.css` so the HTML `hidden` attribute is never overridden by class `display` rules; verify empty states are friendly and visible on initial empty load.',
  '   - Status Banners & Race-Free Refresh: At the START of every form submission or mutation action, hide the previous status/error banner (`banner.hidden = true`) before `fetch()`, then await the mutation AND `loadAll()` (which updates lists AND stats DOM), and ONLY THEN show the fresh banner (`banner.hidden = false`). Never let a follow-up refresh wipe a freshly shown banner, and never leave a stale banner visible while a new mutation is in-flight! Disable submit buttons while requests are in-flight to prevent duplicate submissions, and close modals on `Escape` or backdrop click.',
  '   - Compare UI data bindings with the actual route response keys, including JSON wrappers. Never hide missing fields by coercing them to zero.',
  '   - Put clear, unique `data-testid="..."` attributes on every form, input, button, filter, tab, list container, item card, status selector, empty state, and error/status banner. Avoid reusing identical `data-testid` values across unrelated sections or modals.',
  '   - Avoid `window.alert`, `window.confirm`, `window.prompt` (use styled in-page confirmation modals/banners instead). When a destructive action (e.g. delete) uses two-step confirmation, render SEPARATE, clearly labeled Confirm and Cancel controls (e.g. inline "确认删除" + "取消" buttons or a confirmation modal) — NEVER overload one button whose label says "取消" while clicking it triggers DELETE, or vice versa.',
  '   - Self-Rendering Feature Modules (CRITICAL for multi-file frontends): When `public/index.html` is a thin shell with empty per-feature mount containers (e.g. `#tab-devices`, `#tab-repairs`), keep `public/index.html` minimal (navbar, login view, empty mount containers) and have each `public/<feature>.js` module render its own toolbar, filters, lists/tables, forms, and modals inside its mount container (or an owned overlay root it creates) and attach its own event listeners. NEVER call `document.getElementById(...)` on guessed IDs that do not exist in `public/index.html`! Use `read_file` on `src/app.mjs` and `public/index.html` before writing frontend fetch/DOM code so route URLs, JSON response wrappers, and mount container IDs match 100%.',
  '   - Complete Wiring: Every visible button, tab, form, and modal declared in `public/index.html` or rendered by feature modules MUST have its click/submit listener and backend API call actually implemented and wired in JS before calling `finish`; never leave declared modal variables, forms, or tabs unimplemented.',
  '   - SPA State Hygiene & Cross-Tab Freshness: On logout, clear session state, reset login inputs/banners/role labels, and switch back to the login view in-memory instead of calling `window.location.reload()` (hard reloads introduce module-hydration races). Whenever switching tabs or views, refresh that tab\'s data from the backend API so cross-module updates (status changes, approvals, repairs, stats, audit logs) appear immediately without manual reload. In form dropdowns for business actions (e.g. booking conflict checks or fault reporting), include all business-eligible records rather than over-filtering out records needed by the workflow.',
  '   - Never leave uncaught JS exceptions or call `console.error(...)` for expected HTTP 4xx/validation errors (render them in the UI error banner instead — `console.error` fails browser acceptance checks). Ensure every create/update/delete/filter/status/auth change updates BOTH the main list AND statistics/counters immediately and persists across full page reloads.',
]);

function isBackendOnlyIntermediateStep(step) {
  if (!step || step.isFinalLayer) return false;
  const paths = Array.isArray(step.task?.writePaths) ? step.task.writePaths : [];
  return paths.length > 0 && paths.every(p => /^(?:src|migrations|tests)\//u.test(String(p)));
}

function buildMultiStackCoderPrompt(stackProfile, step, repairing, nativeAgent = false) {
  const roots = stackProfile.filePolicy.allowedRoots.join(', ');
  const rootFiles = stackProfile.filePolicy.allowedRootFiles.join(', ');
  return [
    `You are an autonomous Coding Agent building a ${stackProfile.archetype.name} using ${stackProfile.stack.name}.`,
    '',
    '## Target Stack Contract (STRICT — MUST FOLLOW)',
    stackProfile.promptContract || stackProfile.stack.promptContract || '',
    `- Writable directories: ${roots}; allowed root files: ${rootFiles}.`,
    `- Unit test command: ${stackProfile.commands?.unitTest || 'N/A'}; syntax check: ${stackProfile.commands?.syntaxCheck || 'N/A'}.`,
    ...(repairing ? ['- Repair mode: inspect failures first, make minimal exact edits, preserve passing tests.'] : []),
    nativeAgent ? '- Use native tools for changes. Taskflow verifies this increment on return.' :
    step && !step.isFinalLayer
      ? '- Intermediate task: implement assigned paths cleanly and call `finish`.'
      : '- Final integration: ensure all features and runnable unit tests pass `run_self_check`, then call `finish` with a concise summary.',
  ].join('\n');
}

function isCustomStackProfile(profile) {
  return Boolean(profile && !profile.isLegacyNodeWeb);
}

function webRuntimeContract(step, options) {
  const includeAuth = options.needsAuth !== false;
  const includeFrontendCraft = !isBackendOnlyIntermediateStep(step);
  return [
    'You are an autonomous full-stack Web Coding Agent working inside a controlled, isolated workspace.',
    step
      ? 'Work on the current task in the same project. The specification describes the final product. Use Node.js >= 22.21 built-ins only.'
      : 'Implement the user requirements completely, cleanly, and with zero third-party npm packages (Node.js >= 22.21 built-ins only).',
    '',
    '## Platform Runtime Contract (STRICT — MUST FOLLOW)',
    '1. Entry module MUST be `src/app.mjs` exporting `export async function createApp({ databasePath })` returning `{ async handle(request), close() }`.',
    '2. `request` is `{ method, path, headers, body }` where `body` is a UTF-8 string (never a Node stream), `path` includes query string (parse via `new URL(request.path, "http://localhost")`), and `headers` keys are lowercased (`content-type`, `accept`, `cookie`).',
    '3. `handle(request)` MUST return `{ status, headers, body }` where `status` is 200-599, `headers` only uses `content-type`, `cache-control`, `set-cookie`, `location` and the CSV exception below, and `body` is a UTF-8 string or Buffer (<= 256 KiB; for 204/205/304 `body` MUST be `""`).',
    '   - For downloadable CSV responses, set both `content-type: text/csv; charset=utf-8` and `content-disposition: attachment; filename="export.csv"`. Use a simple ASCII .csv filename.',
    '4. Strict CSP is enforced on every page: `default-src \'self\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; img-src \'self\'; object-src \'none\'; base-uri \'none\'; form-action \'self\'`.',
    '   - NEVER use inline `<script>`, inline `<style>`, HTML `style="..."` attributes (not even inside JS template strings like `<div style="width:50%">` — use `<progress value="..." max="100">` or CSS classes in `public/styles.css` instead), `setAttribute("style", ...)`, inline event handlers like `onclick="..."`, or external fonts/CDNs.',
    '   - Serve HTML at `GET /` (`public/index.html`) and ANY safe static `.html`/`.css`/`.js`/`.mjs`/`.svg` asset under `public/` dynamically via `src/app.mjs` (rejecting `..` path traversal) so modular `public/*.js` scripts always load cleanly. Resolve `/` to `index.html` BEFORE choosing MIME type. Wire these routes together from the first backend increment. Read assets on request so missing later files cannot break imports or unit tests. Do not hardcode placeholder HTML at `/`. Serve UTF-8 string bodies with text/html, text/javascript or text/css, respectively.',
    '5. Persistence: for explicitly offline browser-only localStorage specs, keep all business state and logic in public/, no business HTTP endpoints, use relative file-compatible assets and serve static preview via createApp. Otherwise if the requirement needs persistence, use Node 22 built-in `import { DatabaseSync } from "node:sqlite"` with `new DatabaseSync(databasePath)`. Note: `DatabaseSync` does NOT have `.transaction()` — use explicit `db.exec("BEGIN IMMEDIATE")` / `COMMIT` / `ROLLBACK` for atomic state transitions, conflict checks, and queue promotions. Close the DB in `close()`.',
    '   - Use fixed SQL statements and parameter placeholders for all values. Static checks reject template interpolation inside prepare/exec, including snippets and constant names. Never interpolate input or concatenate user data into SQL.',
    ...(includeAuth ? AUTH_CONTRACT_LINES : ['6. Auth: Single-user/no-auth scope; do NOT invent login walls or user tables unless explicitly requested.']),
    ...(includeFrontendCraft ? [
      '   - Use textContent and DOM properties for all names, notes, API strings and user data. Never interpolate them into innerHTML. Preserve user text literally, including punctuation and angle brackets.',
      '   - Clear stale form success/error messages when editing inputs or switching form modes. On native invalid events show accurate field feedback.',
    ] : []),
    '   - For unbounded data, page every list, including default queries, within the response limit. Use small stable pages, return full counts even for empty pages, and keep a snapshot consistent when concurrent changes occur. Reject unrepresentable writes before commit. Do not invent arbitrary business limits.',
    '7. Allowed file locations ONLY: `src/`, `public/`, `tests/`, `migrations/`, `docs/`, `README.md`. NEVER write `server.mjs`, `package.json`, `runtime/*`, or `.env` (platform owns the launcher).',
    ...(step && !step.isFinalLayer ? ['The test workspace is read-only. Create temporary SQLite files and test directories under os.tmpdir() only, never beside the test file. Close databases before cleanup.'] : []),
    ...(includeFrontendCraft ? FRONTEND_CRAFT_LINES : []),
  ];
}

export function buildCoderSystemPrompt(step = null, repairing = false, options = {}) {
  if (isCustomStackProfile(options.stackProfile)) {
    return buildMultiStackCoderPrompt(options.stackProfile, step, repairing, options.nativeAgent);
  }
  const contract = webRuntimeContract(step, options);
  if (options.nativeAgent) {
    return [
      ...contract,
      'Use native tools to inspect and edit the project. Keep earlier passing tests and assertions. Preserve protected platform files.',
      'Taskflow runs independent checks on return. No inline scripts, temporary files, git operations or dependency installs.',
      step && !step.isFinalLayer
        ? 'Complete the assigned increment only. Preserve the interfaces needed by other tasks.'
        : 'Implement the full application and real behavioral tests in tests/app.test.mjs with node:test. Use an isolated os.tmpdir() database in tests.',
    ].join('\n');
  }
  if (step && !step.isFinalLayer) {
    const parallelRules = options.parallelWorker
      ? [
        '9. This is a PARALLEL module task running on a frozen foundation snapshot alongside sibling developers.',
        '   - STRICT WRITE BOUNDARY: Modify ONLY your assigned `writePaths`. Never modify shared entry files (`src/app.mjs`, `public/index.html`, `public/app.js`) or files owned by sibling tasks — out-of-scope edits are rejected.',
        '   - Keep exported function names, route paths, and return keys faithful to the confirmed spec and frozen Repo Map so downstream integration succeeds cleanly.',
        '   - If your `writePaths` includes a dedicated unit test file, verify your module via `run_self_check` before calling `finish`.',
      ]
      : [
        '9. This is an intermediate task. Implement only the assigned paths and preserve existing public interfaces.',
        '   - Write the code, then call `finish` with a short summary of this change.',
        '   - The platform verifies syntax and available regression tests on finish. Fix failures locally. Runtime and browser checks belong to final integration.',
      ];
    return [...contract, ...parallelRules, 'Batch independent edits. End the batch with run_self_check({submit:true}) or finish to submit only when checks pass. On failure fix the exact diagnostic.'].join('\n');
  }
  return [
    ...contract,
    '9. Workflow:',
    ...(repairing ? ['   - This is a repair. Preserve working features and response shapes. Whole-file replacements of existing large files are blocked. Read targeted ranges, then call edit_file with a short exact unique span. Use actual newlines. If an anchor is missing use the exact context returned. Focus first on failing checks.'] : []),
    step || repairing
      ? '   - Integrate the existing modules. Read relevant files as needed. Preserve their contracts and edit only what is required.'
      : '   - IMPORTANT: Write modular, focused files (typically 4–7 files: e.g. `src/db.mjs`, `src/service.mjs`, `src/app.mjs`, `public/index.html`, `public/styles.css`, `public/app.js`, `tests/app.test.mjs`, `README.md`). Skip redundant `list_files` on an empty workspace; write 1–2 concise files per turn (never bundle >12 KB of source into one single JSON tool reply so escaping never breaks or times out) and reach `run_self_check` within 3–6 turns!',
    '   - Preserve earlier passing regression tests and assertions when extending or repairing an app. Read existing tests first and append small, independent named tests for new behavior. Do not overwrite the suite with a single happy path. NEVER write fake frontend regression tests that only assert `readFile("public/...").includes(...)` source substrings; verify actual UI interaction flows (both cancel/negative and confirm/positive paths) using `probe_browser`.',
    '   - Write a thorough `tests/app.test.mjs` using `node:test` and `node:assert/strict` that imports `../src/app.mjs` directly and verifies core API behavior, role/permission checks (401/403 if applicable), validation/conflict/edge cases, state transitions, and persistence across `close()` + reopen on the same `databasePath`.',
    '   - SANDBOX RULE FOR `tests/app.test.mjs`: The workspace directory is READ-ONLY during `run_self_check`; ONLY `os.tmpdir()` is writable! ALWAYS create temporary SQLite files inside `os.tmpdir()` with a unique filename (e.g. `path.join(os.tmpdir(), "app-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".sqlite")`), and ignore `EPERM`/`EBUSY` if deleting temp files in cleanup.',
    '   - Call `run_self_check` to verify syntax, unit tests, and protected runtime + headless Edge desktop smoke.',
    '   - For any interactive web UI, call `probe_browser` ONCE after `run_self_check` passes to walk through a real create/update/status/filter/reload user flow in headless Edge and verify DOM text, stats, and persistence update cleanly before calling `finish`!',
    '   - If `run_self_check` or `probe_browser` reports any issue, fix it with `edit_file` and re-run `run_self_check` until it passes.',
    '   - Batch independent tool calls. When ready to submit, set submit:true on your last probe_browser following run_self_check. A failed tool never authorizes submission. Avoid duplicate inspections and checks on the same version.',
    '   - Call `finish` only after `run_self_check` succeeds on your latest code.',
  ].join('\n');
}

function appendSpecSection(parts, spec, assignedReqIds = null) {
  if (spec && typeof spec === 'object') {
    const { sliceOutline, ...contract } = spec;
    const scoped = assignedReqIds?.size && Array.isArray(contract.requirements) && contract.requirements.length > 6
      ? {
        ...contract,
        requirements: contract.requirements.map(r => (assignedReqIds.has(r.id) ? r : { id: r.id, title: r.title })),
      }
      : contract;
    parts.push('', '## Confirmed Specification Summary', JSON.stringify(scoped));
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
  const repoMap = buildRepoMap(files, { maxChars: 3600 });
  parts.push('', '## Workspace index (use read_file for exact source or 1-based line ranges)', repoMap || files.map(describeFile).join('\n'));
  if (includeSource) appendRelevantSources(parts, files, task, taskPlan);
}

const FRONTEND_CONTRACT_FILES = ['public/index.html', 'public/api.js', 'src/app.mjs'];
const BACKEND_CONTRACT_FILES = ['src/auth.mjs', 'src/db.mjs'];

function addContractFiles(targets, files, contractPaths) {
  for (const contractPath of contractPaths) {
    if (files.some(f => f.path === contractPath)) targets.add(contractPath);
  }
}

function collectRelevantSourcePaths(files, writePaths, dependsOn, taskPlan) {
  const targets = new Set(writePaths);
  for (const previous of taskPlan?.tasks ?? []) {
    if (dependsOn?.includes(previous.id)) {
      for (const file of previous.writePaths ?? []) targets.add(file);
    }
  }
  const list = writePaths ?? [];
  if (list.some(p => /^public\/.+\.m?js$/iu.test(String(p)))) addContractFiles(targets, files, FRONTEND_CONTRACT_FILES);
  if (list.some(p => String(p) === 'src/app.mjs')) addContractFiles(targets, files, BACKEND_CONTRACT_FILES);
  return [...targets].sort((a, b) => Number(/\.css$/iu.test(a)) - Number(/\.css$/iu.test(b)));
}

function appendRelevantSources(parts, files, { writePaths, dependsOn }, taskPlan) {
  // Never inject the whole growing project. Prefill small files being edited first,
  // then immediate dependencies (prioritizing HTML/JS/MJS contracts over large CSS).
  let remaining = 16 * 1024;
  for (const path of collectRelevantSourcePaths(files, writePaths, dependsOn, taskPlan)) {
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
    const repoMap = buildRepoMap(existingFiles, { maxChars: 3600 });
    parts.push('', `## Existing Workspace Files (${existingFiles.length})`, 'Use read_file for targeted line ranges. Read before editing. Retain unrelated behavior.', repoMap || existingFiles.map(describeFile).join('\n'));
  }
}

function appendFeedbackSection(parts, feedback) {
  if (!feedback) return;
  parts.push(
    '',
    '## Previous Acceptance / Review Feedback (MUST FIX ALL BLOCKING ISSUES)',
    typeof feedback === 'string' ? feedback : JSON.stringify(feedback),
  );
}

function appendAcceptanceAlignmentSection(parts, testPlan) {
  const rows = Array.isArray(testPlan?.testMatrix) ? testPlan.testMatrix : [];
  if (!rows.length) return;
  const uiRows = rows.filter(r => r.viewport && r.viewport !== 'api');
  const apiRows = rows.filter(r => !r.viewport || r.viewport === 'api');
  const selected = [...uiRows.slice(0, 10), ...apiRows.slice(0, 6)].slice(0, 16);
  const lines = [];
  let chars = 0;
  for (const row of selected) {
    const line = `- [${row.id}/${row.reqId || 'REQ'} · ${row.viewport || 'api'}] ${row.scenario} => ${row.expectedResult}`;
    if (chars + line.length > 2600) break;
    lines.push(line);
    chars += line.length;
  }
  if (!lines.length) return;
  parts.push(
    '',
    '## Aligned Acceptance Checkpoints (align implementation behavior with independent verification)',
    'Keep core behaviors and user-visible outcomes aligned with these planned checks. Focus on clear, natural UI controls and exact data/stats updates:',
    ...lines,
  );
}

function appendRepairContext(userParts, { feedback, retryNote }, existingFiles) {
  appendFeedbackSection(userParts, feedback);
  if (feedback?.reviewGaps?.length) {
    userParts.push('The independent reviewer also disputed some tests (reviewGaps). Check those concerns against the approved requirements, including the original entry points. Do not reproduce a known application error to satisfy a disputed assertion. Preserve correct behavior, add a regression test for the original operation, and report any unresolved test conflict to Verification. Only Verification can revise its tests after full replay.');
  }
  if (retryNote) userParts.push('## Current operator correction, scoped to this node. Keep all approved requirements and assertions.', retryNote);
  if (feedback?.blockingIssues?.length) {
    userParts.push('## Review changes required before closing',
      ...feedback.blockingIssues.map(item => [item.target, item.title, (item.detail || item.symptom)?.slice(0, 360)].filter(Boolean).join(' · ')),
      'Inspect the affected source now, implement a clean product fix (do not overfit to fragile test click sequences; use clear, separate controls when confirming/canceling actions), add a real behavioral regression test (never `source.includes(...)` checks), and rerun `probe_browser` on BOTH positive and negative paths of the changed interaction before finishing.');
  } else if (feedback && existingFiles.length) userParts.push('For a failed draft, run_self_check first to reproduce the current problem. Inspect only the affected line ranges, fix one issue at a time and rerun.');
}

function appendReturnIndex(userParts, existingFiles) {
  if (existingFiles.length) {
    const index = implementedReturnIndex(existingFiles);
    if (index) userParts.push('', '## Implemented return fields at task start (source line hints, not a schema)',
      index, 'Check these keys when binding API data to the UI and unit tests. Read exact paths before changing a contract. Verify wrappers, SQL field aliases and aggregate names.');
  }
}

function buildSectionText(builder) {
  const parts = [];
  builder(parts);
  return parts.join('\n').trim();
}

function pushSlot(slots, id, priority, content, minTokens = undefined, preserveClauses = false) {
  if (!content) return;
  slots.push({
    id,
    priority,
    content,
    ...(minTokens !== undefined ? { minTokens } : {}),
    ...(preserveClauses ? { preserveClauses: true } : {}),
  });
}

function resolveAssignedReqIds(layerContext) {
  const ids = layerContext?.task?.requirementIds;
  return Array.isArray(ids) && ids.length ? new Set(ids) : null;
}

function formatUncoveredClausesSection(requirementCoverage) {
  const list = Array.isArray(requirementCoverage?.uncoveredClauses) ? requirementCoverage.uncoveredClauses : [];
  if (!list.length) return '';
  return [
    '## Uncovered Raw Business Conditions (not yet in spec.json — MUST still implement)',
    ...list.slice(0, 12).map(item => `- [${item.ruleId || item.id}] ${item.text}`),
  ].join('\n');
}

function buildTaskAndWorkspaceContent(layerContext, taskPlan, existingFiles, includeSource) {
  return buildSectionText(p => {
    if (layerContext) {
      appendCodingStep(p, layerContext, taskPlan, existingFiles, includeSource);
    } else {
      appendTaskPlanSection(p, taskPlan);
      appendExistingFilesSection(p, existingFiles, includeSource);
    }
  });
}

function closingInstructionText(layerContext) {
  return layerContext && !layerContext.isFinalLayer
    ? 'Implement this increment. End your batch with run_self_check({submit:true}) for automatic submission on success.'
    : 'Write or update the application and tests. Run run_self_check and then probe_browser with submit:true for submission on success. Call finish only when further submission is needed.';
}

function appendDiagnosticLines(lines, items, labelFn, limit) {
  for (const item of (Array.isArray(items) ? items : []).slice(0, limit)) {
    lines.push(`- [${labelFn(item)}] ${item.file}: ${item.message}`);
  }
}

function formatPostMergeDiagnosticsSection(postMergeDiagnostics) {
  if (!postMergeDiagnostics) return '';
  const lines = [];
  appendDiagnosticLines(lines, postMergeDiagnostics.issues, item => item.code, 12);
  appendDiagnosticLines(lines, postMergeDiagnostics.authHints, () => 'auth_hint', 8);
  appendDiagnosticLines(lines, postMergeDiagnostics.eventHints, () => 'event_hint', 8);
  appendDiagnosticLines(lines, postMergeDiagnostics.routeHints, () => 'route_hint', 8);
  return lines.length
    ? ['## Post-Merge Cross-Module Contract Diagnostics (RESOLVE DURING INTEGRATION)', ...lines].join('\n')
    : '';
}

function buildCoderPromptSlots({
  rawReqText, requirementCoverage, spec, requirementsBaseline, assignedReqIds,
  testPlan, crossModuleContract, layerContext, taskPlan, existingFiles, includeSource, postMergeDiagnostics, feedback, retryNote, nativeAgent,
}) {
  const slots = [];
  pushSlot(slots, 'raw_requirements', 'high', `## Raw User Requirements\n${rawReqText}`, 250, true);
  pushSlot(slots, 'uncovered_raw_clauses', 'high', formatUncoveredClausesSection(requirementCoverage ?? spec?.sourceCoverage), 150);
  if (requirementsBaseline) {
    const { hash, decisions, outOfScope, disposition } = requirementsBaseline;
    pushSlot(slots, 'prd_baseline', 'high', `## PRD baseline decisions\n${JSON.stringify({ hash, decisions, outOfScope, disposition })}`, 120);
  }
  pushSlot(slots, 'spec', 'high', buildSectionText(p => appendSpecSection(p, spec, assignedReqIds)), 300);
  if (crossModuleContract) {
    pushSlot(slots, 'cross_module_contract', 'high',
      'Shared contracts. Keep authentication, error codes and shared updates consistent across modules. Explicit requirements govern. Entities marked frozen=false still require coordination.\n' + JSON.stringify(crossModuleContract), 170);
  }
  pushSlot(slots, 'acceptance_checkpoints', 'low', buildSectionText(p => appendAcceptanceAlignmentSection(p, testPlan)), 0);
  pushSlot(slots, 'task_and_workspace', 'high', buildTaskAndWorkspaceContent(layerContext, taskPlan, existingFiles, includeSource), 400);
  pushSlot(slots, 'return_index', 'medium', buildSectionText(p => appendReturnIndex(p, existingFiles)), 120);
  pushSlot(slots, 'post_merge_diagnostics', 'high', formatPostMergeDiagnosticsSection(postMergeDiagnostics), 120);
  pushSlot(slots, 'repair_feedback', 'required', buildSectionText(p => appendRepairContext(p, { feedback, retryNote }, existingFiles)));
  pushSlot(slots, 'closing_instruction', 'required', nativeAgent ? 'Implement this assignment in the workspace and summarize the changes.' : closingInstructionText(layerContext));
  return slots;
}

export function buildCoderUserPrompt(options = {}) {
  const {
    requirements, spec = null, requirementCoverage = null, requirementsBaseline = null,
    taskPlan = null, testPlan = null, layerContext = null, existingFiles = [],
    feedback = null, postMergeDiagnostics = null, retryNote = '', includeSource = true,
  } = options;
  const assignedReqIds = resolveAssignedReqIds(layerContext);
  const rawReqText = compactRequirementsPreservingClauses(String(requirements || '').trim(), {
    maxChars: 6400,
    label: 'raw_requirements',
    assignedReqIds,
  });
  const input = {
    rawReqText, requirementCoverage, spec, requirementsBaseline, assignedReqIds,
    testPlan, crossModuleContract: options.crossModuleContract, layerContext, taskPlan, existingFiles, includeSource, postMergeDiagnostics, feedback, retryNote, nativeAgent: options.nativeAgent,
  };
  return assembleAssignment(input, options.focused && !options.nativeAgent);
}

function assembleAssignment(input, focused) {
  const slots = buildCoderPromptSlots(focused ? focusAssignment(input) : input);
  if (focused) {
    for (const slot of slots) {
      if (['raw_requirements', 'uncovered_raw_clauses', 'post_merge_diagnostics'].includes(slot.id)) slot.priority = 'required';
      if (slot.id === 'task_and_workspace' && input.layerContext) slot.minTokens = 1000;
    }
  }
  return assembleBudgetedSlots({
    budgetTokens: focused ? 5500 : CONTEXT_BUDGETS.coder_base,
    hardMaxTokens: focused ? 11500 : Math.ceil(CONTEXT_BUDGETS.coder_base * 1.4),
    label: 'coder_user_prompt',
    slots,
  }).text;
}

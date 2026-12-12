import { buildMachineHandoff } from '../context.mjs';
import { buildRepoMap } from '../coder/repo-map.mjs';
import { normalizeWritePath } from '../coder/write-scope.mjs';
import { frozenApiContractSection, projectApiContract } from '../api-contract.mjs';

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
      name: 'grep_search',
      description: 'Search UTF-8 project files inside the isolated workspace for a substring or regex pattern and return exact 1-based line numbers.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Literal substring or regex pattern to search for.' },
          dir: { type: 'string', description: 'Optional relative subdirectory inside workspace (e.g. src or public).' },
          maxMatches: { type: 'integer', description: 'Maximum matches to return (default 40, max 100).' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a project file (or a 1-based inclusive line range startLine..endLine) from the isolated candidate workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative POSIX path, e.g. src/app.mjs' },
          startLine: { type: 'integer', description: 'Optional 1-based inclusive starting line number.' },
          endLine: { type: 'integer', description: 'Optional 1-based inclusive ending line number.' },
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
      description: 'Run syntax check on JS/MJS files, run tests/*.test.mjs in the sandbox, and start src/app.mjs in the protected runtime to verify GET / and headless Edge desktop+mobile rendering. Always run this after writing or editing code.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'probe_browser',
      description: 'Run a fast, safe declarative interaction probe in headless Microsoft Edge against a fresh sandboxed runtime (fill inputs, click buttons, select options, drag cards, reload, read element text) to verify real end-to-end UI flows BEFORE calling finish. Use this to catch stale UI stats, broken modals, login flows, or mobile layout issues immediately.',
      parameters: {
        type: 'object',
        properties: {
          viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Viewport to test (desktop=1280x800, mobile=390x844). Default: desktop.' },
          path: { type: 'string', description: 'Initial relative path to open. Default: /' },
          steps: {
            type: 'array',
            description: 'Up to 20 sequential UI actions to execute.',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['click', 'fill', 'select', 'drag', 'waitFor', 'text', 'reload', 'assertNoOverflow'] },
                testId: { type: 'string', description: 'Target data-testid attribute value' },
                selector: { type: 'string', description: 'Optional CSS selector if testId is not set' },
                value: { type: 'string', description: 'Text value for fill or option value for select' },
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
      description: 'Declare the implementation complete once run_self_check has passed on your latest code.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Concise summary of implemented routes, data model, UI testids, and fixes.' },
          checklistSelfCheck: {
            type: 'object',
            description: 'Complete every checklist item. For pass, prefer evidence.sourceRef issued by the controller, or provide exact path/startLine/endLine/quote.',
            properties: {
              checklistVersion: { type: 'integer' },
              checks: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    status: { enum: ['pass', 'fail', 'na'] },
                    note: { type: 'string' },
                    evidence: {
                      type: 'object',
                      properties: {
                        path: { type: 'string' },
                        startLine: { type: 'integer' },
                        endLine: { type: 'integer' },
                        quote: { type: 'string' },
                        sourceRef: { type: 'string', description: 'Controller-issued reference from a tool result or the preloaded source.' },
                      },
                      anyOf: [
                        { required: ['sourceRef'] },
                        { required: ['path', 'startLine', 'endLine', 'quote'] },
                      ],
                      additionalProperties: false,
                    },
                  },
                  required: ['id', 'status', 'note'],
                  additionalProperties: false,
                },
              },
            },
            required: ['checklistVersion', 'checks'],
            additionalProperties: false,
          },
        },
        required: ['summary', 'checklistSelfCheck'],
        additionalProperties: false,
      },
    },
  },
]);

export function buildCoderSystemPrompt({ verticalSlices = false } = {}) {
  return [
    'You are an autonomous full-stack Web Coding Agent working inside a controlled, isolated workspace.',
    'Implement the user requirements completely, cleanly, and with zero third-party npm packages (Node.js >= 22.21 built-ins only).',
    '',
    '## Platform Runtime Contract (STRICT — MUST FOLLOW)',
    '1. Entry module MUST be `src/app.mjs` exporting `export async function createApp({ databasePath })` returning `{ async handle(request), close() }`.',
    '2. `request` is `{ method, path, headers, body }` where `body` is a UTF-8 string (never a Node stream), `path` includes query string (parse via `new URL(request.path, "http://localhost")`), and `headers` keys are lowercased (`content-type`, `accept`, `cookie`).',
    '3. `handle(request)` MUST return `{ status, headers, body }` where `status` is 200-599, `headers` only uses `content-type`, `cache-control`, `set-cookie`, `location`, and `body` is a UTF-8 string or Buffer (<= 256 KiB; for 204/205/304 `body` MUST be `""`).',
    '4. Strict CSP is enforced on every page: `default-src \'self\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; img-src \'self\'; object-src \'none\'; base-uri \'none\'; form-action \'self\'`.',
    '   - NEVER use inline `<script>`, inline `<style>`, `style="..."` is ok only in CSS classes (prefer CSS classes in `public/styles.css`), NEVER use inline event handlers like `onclick="..."`, NEVER load external fonts/CDNs.',
    '   - Serve HTML at `GET /` (`public/index.html`) and static JS/CSS files (`public/app.js`, `public/styles.css`) via `src/app.mjs`, resolving `public/` relative to `import.meta.url` (e.g. `path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public")`), NEVER `process.cwd()`.',
    '5. Persistence: if the requirement needs persistence, use Node 22 built-in `import { DatabaseSync } from "node:sqlite"` with `new DatabaseSync(databasePath)`. Ensure the parent directory exists before opening (`if (databasePath && databasePath !== ":memory:") mkdirSync(path.dirname(databasePath), { recursive: true })`). Note: `DatabaseSync` does NOT have `.transaction()` — use explicit `db.exec("BEGIN IMMEDIATE")` / `COMMIT` / `ROLLBACK` for atomic state transitions, conflict checks, and queue promotions. Close the DB in `close()`.',
    '6. Auth & Multi-Role Security (when required by the user):',
    '   - Cookie names MUST start with `app_` and include `HttpOnly; Path=/` (no `Domain=`, e.g. `app_session=<token>; HttpOnly; Path=/; SameSite=Lax`).',
    '   - Hash passwords with `node:crypto` (`scryptSync` + per-user random salt); store sessions in SQLite so login survives restarts when appropriate.',
    '   - Enforce authentication (HTTP 401) and role authorization (HTTP 403) strictly on the server — NEVER trust a role or userId supplied by the client.',
    '   - Show current logged-in user, role badge, logout button, and (when demo/seed accounts are specified in requirements) a clean login hint box on the login screen.',
    '7. Allowed file locations ONLY: `src/`, `public/`, `tests/`, `migrations/`, `docs/`, `README.md`. NEVER write `server.mjs`, `package.json`, `runtime/*`, or `.env` (platform owns the launcher).',
    '8. Frontend Design Craft, UX Quality & Testability (CRITICAL — build a polished product, NOT bare wireframe HTML):',
    '   - Visual System: Define semantic CSS custom properties (`:root` and `[data-theme="dark"]` if theme toggle is requested) for layered surfaces, subtle borders, crisp typography hierarchy, tabular numerals (`font-variant-numeric: tabular-nums`) on KPI/stat cards, pill badges for status/priority/role, refined focus rings (`:focus-visible`), and smooth hover/modal/card transitions.',
    '   - Clean Iconography (CSP-safe): Use crisp inline `<svg>` icons (size 14–18px, `stroke="currentColor"`, `aria-hidden="true"`) inside buttons/headers/empty states instead of crude raw text symbols — inline `<svg>` is standard HTML and fully compliant with strict CSP.',
    '   - Responsive & Mobile-First Ergonomics: Layout MUST look balanced and refined at BOTH Desktop (1280x800) and Mobile/Narrow (390x844) with zero horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth`).',
    '   - Drag-and-Drop + Accessible Mobile Fallback: Whenever drag-and-drop (e.g. Kanban columns) is requested, implement BOTH real HTML5 Drag-and-Drop (`draggable="true"`, `dragstart`/`dragover`/`drop` with visual drop-target highlight) AND an accessible per-card status `<select>` or move button so touch/390px narrow-screen users can switch states effortlessly without offscreen dragging issues.',
    '   - Include `[hidden] { display: none !important; }` in `public/styles.css` so the HTML `hidden` attribute is never overridden by class `display` rules; verify empty states are friendly and visible on initial empty load.',
    '   - Status Banners & Race-Free Refresh: At the START of every form submission or mutation action, hide the previous status/error banner (`banner.hidden = true`) before `fetch()`, then await the mutation AND `loadAll()` (which updates lists AND stats DOM), and ONLY THEN show the fresh banner (`banner.hidden = false`). Never let a follow-up refresh wipe a freshly shown banner, and never leave a stale banner visible while a new mutation is in-flight! Disable submit buttons while requests are in-flight to prevent duplicate submissions, and close modals on `Escape` or backdrop click.',
    '   - Put clear, stable `data-testid="..."` attributes on every form, input, button, filter, tab, list container, item card, status selector, empty state, and error/status banner.',
    '   - Avoid `window.alert`, `window.confirm`, `window.prompt` (use styled in-page confirmation modals/banners instead).',
    '   - Never leave uncaught JS exceptions or console errors. Ensure every create/update/delete/filter/status/auth change updates BOTH the main list AND statistics/counters immediately and persists across full page reloads.',
    '9. Workflow:',
    ...(verticalSlices ? [
      '   - Work on the active business slice and exact write paths in the user prompt. Batch the cohesive source and dedicated test changes, then run run_self_check and finish with controller-issued sourceRef evidence.',
      '   - In Slice 1 (`src/app.mjs`), include a safe static-file handler for `public/` (`GET /` -> `public/index.html`, plus `/styles.css`, `/app.js`, and any other file under `public/` with correct `Content-Type` and path-traversal guard, falling back to a minimal HTML placeholder only if `public/index.html` does not exist yet) so downstream UI slices load cleanly under strict CSP.',
      '   - For an owned tests/*.test.mjs file, use node:test and node:assert/strict to prove the slice business scenario through app contracts. All earlier slice tests are frozen and run cumulatively.',
    ] : [
      '   - IMPORTANT: Write modular, focused files (typically 4–7 files: e.g. `src/db.mjs`, `src/service.mjs`, `src/app.mjs`, `public/index.html`, `public/styles.css`, `public/app.js`, `tests/app.test.mjs`, `README.md`). Skip redundant `list_files` on an empty workspace; batch 2–3 `write_file` calls per turn (Turn 1: backend `src/*`, Turn 2: frontend `public/*`, Turn 3: `tests/app.test.mjs` + `README.md` + `run_self_check`) so you reach `run_self_check` within 3–5 turns!',
      '   - Write a thorough `tests/app.test.mjs` using `node:test` and `node:assert/strict` that imports `../src/app.mjs` directly and verifies core API behavior, role/permission checks (401/403 if applicable), validation/conflict/edge cases, state transitions, and persistence across `close()` + reopen on the same `databasePath`.',
    ]),
    '   - SANDBOX RULE FOR CANDIDATE TESTS: The workspace directory is READ-ONLY during `run_self_check`; ONLY `os.tmpdir()` is writable! ALWAYS create temporary SQLite files inside `os.tmpdir()` with a unique filename (e.g. `path.join(os.tmpdir(), "app-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".sqlite")`), and ignore `EPERM`/`EBUSY` if deleting temp files in cleanup.',
    '   - Use `grep_search` and line-ranged `read_file(path, startLine, endLine)` to inspect only the specific symbols or sections you need instead of loading entire unrelated files.',
    verticalSlices
      ? '   - Run `run_self_check` for syntax, cumulative tests and any integration checks required for this slice. For UI changes, use `probe_browser` to verify an actual business journey where browser probing is enabled.'
      : '   - Call `run_self_check` to verify syntax, unit tests, and protected runtime + headless Edge desktop/mobile smoke.',
    verticalSlices ? null : '   - For any interactive web UI, call `probe_browser` ONCE after `run_self_check` passes to walk through a real create/update/status/filter/reload user flow in headless Edge and verify DOM text, stats, and persistence update cleanly before calling `finish`!',
    '   - If `run_self_check` or `probe_browser` reports any issue, fix it with `edit_file` and re-run `run_self_check` until it passes.',
    '   - Call `finish` only after `run_self_check` succeeds on your latest code.',
  ].filter(Boolean).join('\n');
}

function appendSpecSection(parts, spec, layerContext) {
  if (spec && typeof spec === 'object') {
    const { apiContract, ...summary } = spec;
    const tasks = layerContext?.tasks;
    const ids = tasks?.flatMap(task => task.requirementIds ?? []);
    const contract = ids?.length && !spec.sliceRules
      ? projectApiContract(apiContract, { ids, references: JSON.stringify(tasks), prerequisites: true }) : apiContract;
    parts.push('', '## Confirmed Specification Summary', JSON.stringify(summary, null, 2),
      ...frozenApiContractSection(contract, 'Frozen HTTP API Contract (implement these exact responses)'));
  } else if (typeof spec === 'string' && spec.trim()) {
    parts.push('', '## Confirmed Specification Summary', spec.trim());
  }
}

function taskPayload({ id, title, phase, dependsOn, requirementIds, writePaths, acceptance, inputs, outputs, apiContracts, dod, testCaseIds, riskIds }) {
  return { id, title, phase, dependsOn, requirementIds, writePaths, acceptance, inputs, outputs, apiContracts, dod, testCaseIds, riskIds };
}

export function codingPlanPayload(taskPlan) {
  return {
    tasks: (taskPlan.tasks ?? []).map(taskPayload),
    overview: taskPlan.architecture?.overview ?? '',
  };
}

function appendTaskPlanSection(parts, taskPlan) {
  if (!taskPlan?.tasks?.length) return;
  const handoff = buildMachineHandoff({ fromNode: 'planning', toNode: 'coding', payload: codingPlanPayload(taskPlan) });
  parts.push('', '## PM Architecture & Task Decomposition Plan (follow this modular structure and cover every task)', JSON.stringify(handoff));
}

function appendLayerContextSection(parts, layerContext) {
  if (!layerContext) return;
  parts.push(
    '',
    `## Current Incremental Integration Layer (Layer ${layerContext.layer} / ${layerContext.totalLayers - 1})`,
    `Focus on implementing ONLY this layer's tasks (${layerContext.tasks.map(t => t.id).join(', ')}) cleanly while preserving upstream locked files (${(layerContext.upstreamLockedFiles || []).join(', ') || 'none'}).`,
    JSON.stringify(buildMachineHandoff({ fromNode: 'planning', toNode: 'coding', payload: {
      layer: layerContext.layer,
      isFinalLayer: Boolean(layerContext.isFinalLayer),
      targetWritePaths: layerContext.writePaths,
      upstreamLockedFiles: layerContext.upstreamLockedFiles,
      tasks: layerContext.tasks.map(taskPayload),
      ...(Array.isArray(layerContext.previousLayerCommits) && layerContext.previousLayerCommits.length
        ? { previousLayerCommits: layerContext.previousLayerCommits }
        : {}),
    } })),
  );
  if (!layerContext.isFinalLayer) {
    const ownsUi = (layerContext.writePaths || []).some(p => normalizeWritePath(p).startsWith('public/'));
    parts.push(
      `INCREMENTAL LAYER BOUNDARY (CRITICAL): Implement ONLY this layer's targetWritePaths (${(layerContext.writePaths || []).join(', ') || 'none'}). Do NOT jump ahead to write downstream layers' files (such as public/* or tests/* unless listed in targetWritePaths).${ownsUi ? '' : ' Do NOT call probe_browser on a backend-only layer.'}`,
    );
    if (layerContext.layer === 0 && !layerContext.sliceId) {
      parts.push('Freeze the shared contracts, schema, and skeleton this layer owns so downstream tasks can build independently from this commit.');
    }
  }
  parts.push(
    'TASK EVIDENCE RULE: Before calling `finish`, ensure that for every active task in this layer, at least one `pass` item in `checklistSelfCheck` cites a current sourceRef or exact source evidence from that task\'s `writePaths` (or a passing task-owned test file under `tests/*.test.mjs`).',
  );
}

function formatInlineSource(file, title = 'FILE') {
  const refs = file.sourceRefs?.length ? '\nSource references: ' + JSON.stringify(file.sourceRefs) : '';
  return `--- ${title}: ${file.path} ---${refs}\n${file.content}`;
}

function appendScopedInlineFiles(parts, existingFiles, allowedWritePaths) {
  if (!allowedWritePaths?.length) return;
  const scopeSet = new Set(allowedWritePaths.map(normalizeWritePath));
  let budget = 16_000;
  for (const file of existingFiles) {
    if (!scopeSet.has(normalizeWritePath(file.path))) continue;
    const section = formatInlineSource(file, 'OWNED FILE');
    if (section.length + 1 > budget) continue;
    parts.push(section);
    budget -= section.length + 1;
  }
}

function appendExistingFilesSection(parts, existingFiles, repoMap, layerContext, allowedWritePaths) {
  if (!existingFiles.length) return;
  const totalExistingBytes = existingFiles.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
  const useCompactRepoMap = Boolean(repoMap) && (Boolean(layerContext) || existingFiles.length >= 8 || totalExistingBytes > 12 * 1024);
  if (useCompactRepoMap) {
    parts.push(
      '',
      '## Workspace Repo Map (compact index; use `grep_search` and `read_file(path, startLine, endLine)` on demand)',
      repoMap,
    );
    appendScopedInlineFiles(parts, existingFiles, allowedWritePaths);
    return;
  }
  if (repoMap) {
    parts.push('', '## Workspace Repo Map', repoMap);
  }
  if (totalExistingBytes <= 180 * 1024) {
    parts.push(
      '',
      `## Existing Workspace Files (${existingFiles.length} — full contents provided; use edit_file directly without wasting turns re-reading!)`,
      ...existingFiles.map(file => formatInlineSource(file)),
    );
  } else {
    parts.push('', `## Existing Workspace Files (${existingFiles.length})`, existingFiles.map(file => file.path).join('\n'));
  }
}

function appendReworkFilesSection(parts, files, repoMap, feedback) {
  const affected = Array.isArray(feedback?.affectedFiles) ? feedback.affectedFiles.map(normalizeWritePath) : [];
  const changeImpact = Array.isArray(feedback?.changeImpact?.affectedFiles) ? feedback.changeImpact.affectedFiles : [];
  const feedbackText = JSON.stringify(feedback).replace(/\\\\/gu, '/');
  const paths = new Set([...affected, ...changeImpact.map(normalizeWritePath)]);
  for (const { path: filePath } of files) {
    const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])`, 'u').test(feedbackText)) paths.add(filePath);
  }
  parts.push('', '## Workspace Repo Map', repoMap ?? buildRepoMap(files).text,
    'Use `read_file(path, startLine, endLine)` and `grep_search` for any source not included below.');
  const filesByPath = new Map(files.map(file => [file.path, file.content]));
  let remaining = 12_000;
  for (const filePath of paths) {
    if (!filesByPath.has(filePath) || remaining < 500) continue;
    const content = filesByPath.get(filePath);
    const full = `--- FILE: ${filePath} ---\n${content}`;
    const section = full.length + 1 <= remaining
      ? full
      : `${full.slice(0, remaining - 90)}\n... [truncated; use read_file("${filePath}", startLine, endLine) for later lines]`;
    parts.push(section);
    remaining -= section.length + 1;
  }
}

function compactFeedback(feedback) {
  if (!['api_test', 'e2e_test', 'review'].includes(feedback.routedBy)) return feedback;
  const concise = failures => {
    const seen = new Set();
    return (failures ?? []).flatMap(({ name, message, stack }) => {
      const key = JSON.stringify([name, message]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ name, message, stack: stack?.split('\n').slice(0, 3).join('\n') }];
    });
  };
  const result = { ...feedback, httpFailures: concise(feedback.httpFailures), browserFailures: concise(feedback.browserFailures) };
  if (feedback.triage) {
    const { classification, summary, evidence, repairGuidance, faultTarget } = feedback.triage;
    result.triage = { classification, summary, evidence, repairGuidance, faultTarget };
  }
  return result;
}

function appendFeedbackSection(parts, feedback) {
  if (!feedback) return;
  parts.push(
    '',
    '## Previous Acceptance / Review Feedback (MUST FIX ALL BLOCKING ISSUES)',
    typeof feedback === 'string' ? feedback : JSON.stringify(buildMachineHandoff({
      fromNode: feedback.routedBy ?? 'intake', toNode: 'coding', payload: compactFeedback(feedback),
    })),
  );
  if (feedback.affectedFiles?.length || feedback.affectedTaskIds?.length) {
    parts.push('Focus your changes on the affected files and tasks listed above. Preserve unrelated modules. Expand the change only when a blocking fix requires it.');
  }
  parts.push('REWORK EFFICIENCY (CRITICAL): Do NOT rewrite working files from scratch with write_file. Batch multiple targeted edit_file calls in a single turn (do not read and edit one hunk per turn), run run_self_check once, and call finish immediately.');
}

function appendWorkspaceSection(parts, { existingFiles, repoMap, layerContext, feedback, attempt, allowedWritePaths }) {
  const totalChars = existingFiles.reduce((sum, file) => sum + file.content.length, 0);
  if (!layerContext?.sliceId && (attempt > 1 || feedback) && (existingFiles.length > 8 || totalChars > 24_000)) {
    appendReworkFilesSection(parts, existingFiles, repoMap, feedback);
  } else {
    appendExistingFilesSection(parts, existingFiles, repoMap, layerContext, allowedWritePaths);
  }
}

function appendWriteScope(parts, allowedWritePaths) {
  if (allowedWritePaths?.length) {
    const ownsUi = allowedWritePaths.some(p => normalizeWritePath(p).startsWith('public/'));
    const probeRule = ownsUi
      ? 'You own frontend files: run probe_browser at most ONCE (single viewport) after run_self_check passes, then immediately call finish.'
      : 'Backend-only sub-workflow: do NOT call probe_browser (another worker owns public/*). After updating your owned file(s) and passing run_self_check, immediately call finish.';
    parts.push('', '## Enforced Write Scope', JSON.stringify(allowedWritePaths),
      `STRICT SUB-WORKFLOW SCOPE: Only write, edit, or delete paths in this list. Do NOT write tests/app.test.mjs or other layers' files unless listed above. ${probeRule} Always include a complete checklistSelfCheck. Prefer controller-issued sourceRef for pass evidence.`);
  }
}

function appendActiveSliceSection(parts, layerContext) {
  if (!layerContext?.sliceId) return;
  parts.push(
    'Active vertical business slice: ' + layerContext.sliceId,
    'Each slice must run on its own. After your self-check, independent QA tests this slice and reruns all previous cases before commit. Preserve existing behavior, HTTP contracts, seed credentials and UI test IDs.',
    'Implement and verify this business outcome only. Previous test files are frozen. Your dedicated test: ' + (layerContext.ownedTestPath ?? 'none'),
  );
  if (layerContext.writePaths?.includes('src/store.mjs')) {
    parts.push('Prepare the reusable database connection and schema in src/store.mjs now, including shared keys and transaction support. Later slices can extend src/app.mjs but cannot rewrite this module. Seed only the approved demo accounts using the agreed credentials. Implement only the current operations.');
  }
  if (layerContext.writePaths?.includes('public/index.html')) {
    parts.push('Build reusable containers, responsive forms and list styles now. Later UI features will extend public/app.js. Keep current test IDs stable. Do not expose any unimplemented actions.');
  }
  if (layerContext.requireBrowserProbe) {
    parts.push('Required before finish on this page: run_self_check, then probe_browser with real actions and an observable outcome on the latest code.');
  }
  if (layerContext.seamWritePaths?.length) {
    parts.push(
      `Controlled seam scope: ${layerContext.seamWritePaths.join(', ')} is also writable ONLY for minimal integration fixes (such as adding missing static asset routes for public/styles.css or public/app.js). NEVER inline <script> or <style> in public/index.html to bypass missing routes; edit ${layerContext.seamWritePaths.join(', ')} cleanly and keep all prior slice tests passing.`,
    );
  }
}

export function buildCoderUserPrompt({
  requirements,
  spec = null,
  taskPlan = null,
  layerContext = null,
  existingFiles = [],
  repoMap = null,
  feedback = null,
  attempt = 1,
  allowedWritePaths = null,
}) {
  const userParts = [
    '## Raw User Requirements',
    requirements.trim(),
  ];
  appendSpecSection(userParts, spec, layerContext);
  appendActiveSliceSection(userParts, layerContext);
  if (!layerContext) appendTaskPlanSection(userParts, taskPlan);
  appendLayerContextSection(userParts, layerContext);
  appendWriteScope(userParts, allowedWritePaths);
  appendWorkspaceSection(userParts, { existingFiles, repoMap, layerContext, feedback, attempt, allowedWritePaths });
  appendFeedbackSection(userParts, feedback);
  userParts.push(
    '',
    layerContext && !layerContext.isFinalLayer
      ? 'Implement this layer\'s files cleanly (ensuring valid ESM syntax), then call `finish` to commit this incremental layer and advance to the next layer.'
      : 'Start by writing or updating the application files and tests, then run `run_self_check`, fix any failures, and call `finish`.',
  );
  return userParts.join('\n');
}

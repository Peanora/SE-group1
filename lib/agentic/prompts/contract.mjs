const runtime = [
  'Platform Runtime Architecture Contract (ALL specs, architecture plans, and tasks MUST align with this):',
  '- Runtime: Node.js >= 22.21 ES Modules with ZERO third-party npm packages (built-ins only, e.g. node:sqlite, node:crypto, node:test).',
  '- Entry & Protected Launcher: Platform owns `server.mjs`, `package.json`, `package-lock.json`, and `runtime/*` (read-only). NEVER plan or modify `package.json`, `server.mjs`, `src/server.js`, or `.env`.',
  '- Application Entry: `src/app.mjs` exporting `export async function createApp({ databasePath })` returning `{ async handle(request), close() }`, serving static files only for explicitly offline browser-only requirements, otherwise serving both HTTP JSON API (`/api/...`) and static UI assets under `public/` (`public/index.html`, `public/styles.css`, `public/app.js`, and any modular `public/*.js` files).',
  '- Persistence: For explicitly offline, single-user browser-only apps requiring localStorage, use only localStorage, relative URLs and classic scripts usable via file://. Keep createApp for static preview only. Otherwise whenever data or user settings must persist across page reloads or restarts, ALWAYS design backend REST endpoints (`/api/...`) backed by Node 22 built-in `node:sqlite` (`DatabaseSync(databasePath)`). Outside that offline exception, NEVER design a frontend-only `localStorage`-only app without backend APIs when persistence is required.',
  '- Auth / Multi-Role (when required): Use `app_*` HttpOnly cookies, server-side 401/403 enforcement, salted password hashes (`node:crypto` `scryptSync`), clear role-based UI controls, and bootstrap/seed initial accounts for each required role on empty database startup when login is required without self-registration.',
].join('\n');

export const PLATFORM_INCREMENT_CONTRACT = [
  runtime,
  '- File Layout: src/app.mjs and optional src/store.mjs, public/index.html, public/app.js, public/styles.css. One dedicated tests/*.test.mjs file per server increment.',
].join('\n');

export const PLATFORM_RUNTIME_CONTRACT_SUMMARY = [
  runtime,
  '- File Layout: Keep files modular and concise under `src/`, `public/`, `tests/` (test files MUST use `.test.mjs`, e.g. `tests/app.test.mjs`), `docs/`, `README.md`. Small apps fit in 4–8 files; medium/multi-entity apps (8+ requirements) SHOULD split both `src/` and `public/` into focused feature modules (e.g. `public/api.js`, `public/projects.js`, `public/resources.js`, `public/app.js`) served dynamically from `public/` by `src/app.mjs`.',
].join('\n');

const runtime = [
  'Platform Runtime Architecture Contract (ALL specs, architecture plans, and tasks MUST align with this):',
  '- Runtime: Node.js >= 22.21 ES Modules with ZERO third-party npm packages (built-ins only, e.g. node:sqlite, node:crypto, node:test).',
  '- Entry & Protected Launcher: Platform owns `server.mjs`, `package.json`, `package-lock.json`, and `runtime/*` (read-only). NEVER plan or modify `package.json`, `server.mjs`, `src/server.js`, or `.env`.',
  '- Application Entry: `src/app.mjs` exporting `export async function createApp({ databasePath })` returning `{ async handle(request), close() }`, serving both HTTP JSON API (`/api/...`) and static UI assets (`public/index.html`, `public/app.js`, `public/styles.css`).',
  '- Persistence: Whenever data or user settings must persist across page reloads or restarts, ALWAYS design backend REST endpoints (`/api/...`) backed by Node 22 built-in `node:sqlite` (`DatabaseSync(databasePath)`). NEVER design a frontend-only `localStorage`-only app without backend APIs when persistence is required.',
  '- Auth / Multi-Role (when required): Use `app_*` HttpOnly cookies, server-side 401/403 enforcement, salted password hashes (`node:crypto` `scryptSync`), and clear role-based UI controls.',
].join('\n');

export const PLATFORM_INCREMENT_CONTRACT = [
  runtime,
  '- File Layout: src/app.mjs and optional src/store.mjs, public/index.html, public/app.js, public/styles.css. One dedicated tests/*.test.mjs file per server increment.',
].join('\n');

export const PLATFORM_RUNTIME_CONTRACT_SUMMARY = [
  runtime,
  '- File Layout: Keep files modular and concise (3–8 files total) under `src/`, `public/`, `tests/` (test files MUST use `.test.mjs`, e.g. `tests/app.test.mjs`), `docs/`, `README.md`.',
].join('\n');

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MEMORY_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  category TEXT NOT NULL,
  module_path TEXT NOT NULL DEFAULT '*',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_run_id TEXT,
  superseded_by TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_project_role
  ON memory_entries(project_id, role, superseded_by);

CREATE TABLE IF NOT EXISTS role_sessions (
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  executor TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  turn_count INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  last_commit TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, role)
);

CREATE TABLE IF NOT EXISTS collaboration_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_role TEXT NOT NULL,
  to_role TEXT NOT NULL,
  task_id TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  reply_body TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collab_project_run
  ON collaboration_messages(project_id, run_id, status);
`;

const VALID_CATEGORIES = new Set(['adr', 'contract', 'pitfall', 'root_cause', 'convention', 'ruling']);
const VALID_MSG_KINDS = new Set(['ask', 'reply', 'handoff', 'escalate', 'notify']);

function matchesPath(entryModulePath, queryPaths) {
  if (!queryPaths || queryPaths.length === 0 || entryModulePath === '*') return true;
  return queryPaths.some(p => p === entryModulePath || p.startsWith(`${entryModulePath}/`) || entryModulePath.startsWith(`${p}/`));
}

function hydrateMemoryRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    role: row.role,
    category: row.category,
    modulePath: row.module_path,
    title: row.title,
    content: row.content,
    sourceRunId: row.source_run_id,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
  };
}

function hydrateSessionRow(row) {
  if (!row) return null;
  return {
    projectId: row.project_id,
    role: row.role,
    executor: row.executor,
    sessionId: row.session_id,
    model: row.model,
    turnCount: row.turn_count,
    contextTokens: row.context_tokens,
    lastCommit: row.last_commit,
    updatedAt: row.updated_at,
  };
}

function hydrateCollabRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    kind: row.kind,
    fromRole: row.from_role,
    toRole: row.to_role,
    taskId: row.task_id,
    body: row.body,
    replyBody: row.reply_body,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function formatMemoryPromptContext(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const lines = ['## 项目与岗位长期记忆（历史决策、契约与踩坑）'];
  for (const item of entries) {
    lines.push(`- [${item.category}/${item.modulePath}] ${item.title}：${item.content}`);
  }
  return lines.join('\n');
}

function evaluateSessionResume(session, opts) {
  const { executor, model = '', maxTurns = 24, maxContextTokens = 120_000 } = opts;
  if (!session) return { resume: false, reason: 'no_prior_session' };
  if (executor && session.executor !== executor) return { resume: false, reason: 'executor_switched' };
  if (model && session.model && session.model !== model) return { resume: false, reason: 'model_switched' };
  if (session.turnCount >= maxTurns) return { resume: false, reason: 'turn_limit_context_rot_guard' };
  if (session.contextTokens >= maxContextTokens) return { resume: false, reason: 'context_window_rot_guard' };
  return { resume: true, reason: 'healthy_session_handle' };
}

/**
 * Dual-layer persistent project & role memory store (SQLite WAL):
 * - Layer 1: Structured project/role long-term memory (survives weeks & model switches)
 * - Layer 2: Persistent native role session handles with context-rot guard
 * - Layer 3: Supervisor-mediated hub-and-spoke collaboration ledger
 * @param {string} dbPath
 */
export function openProjectMemoryStore(dbPath) {
  const resolved = path.resolve(dbPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec(MEMORY_SCHEMA_SQL);

  const remember = ({ projectId, role = 'shared', category = 'adr', modulePath = '*', title, content, sourceRunId = null }) => {
    if (!VALID_CATEGORIES.has(category)) throw new Error(`未知记忆类别：${category}`);
    const id = `mem-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO memory_entries (id, project_id, role, category, module_path, title, content, source_run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(projectId), String(role), category, String(modulePath || '*'), String(title), String(content), sourceRunId, now);
    return { id, projectId, role, category, modulePath, title, content, sourceRunId, createdAt: now };
  };

  const supersede = (oldId, replacement) => {
    const created = remember(replacement);
    db.prepare('UPDATE memory_entries SET superseded_by = ? WHERE id = ?').run(created.id, String(oldId));
    return created;
  };

  const recall = ({ projectId, role = null, paths = [], categories = [], limit = 20 } = {}) => {
    const rows = db.prepare(`
      SELECT * FROM memory_entries
      WHERE project_id = ? AND superseded_by IS NULL
      ORDER BY created_at DESC
    `).all(String(projectId));
    const filtered = rows
      .map(hydrateMemoryRow)
      .filter(entry => (!role || entry.role === 'shared' || entry.role === role))
      .filter(entry => (!categories.length || categories.includes(entry.category)))
      .filter(entry => matchesPath(entry.modulePath, paths));
    return filtered.slice(0, limit);
  };

  const saveRoleSession = ({ projectId, role, executor, sessionId, model = '', turnCount = 0, contextTokens = 0, lastCommit = '' }) => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO role_sessions (project_id, role, executor, session_id, model, turn_count, context_tokens, last_commit, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, role) DO UPDATE SET
        executor = excluded.executor,
        session_id = excluded.session_id,
        model = excluded.model,
        turn_count = excluded.turn_count,
        context_tokens = excluded.context_tokens,
        last_commit = excluded.last_commit,
        updated_at = excluded.updated_at
    `).run(String(projectId), String(role), String(executor), String(sessionId), String(model), Number(turnCount), Number(contextTokens), String(lastCommit), now);
    return getRoleSession(projectId, role);
  };

  const getRoleSession = (projectId, role) => {
    const row = db.prepare('SELECT * FROM role_sessions WHERE project_id = ? AND role = ?').get(String(projectId), String(role));
    return hydrateSessionRow(row);
  };

  const listRoleSessions = projectId => {
    const rows = db.prepare('SELECT * FROM role_sessions WHERE project_id = ? ORDER BY updated_at DESC').all(String(projectId));
    return rows.map(hydrateSessionRow);
  };

  const resolveRoleSession = ({ projectId, role, executor, model = '', paths = [], maxTurns = 24, maxContextTokens = 120_000 }) => {
    const session = getRoleSession(projectId, role);
    const check = evaluateSessionResume(session, { executor, model, maxTurns, maxContextTokens });
    const memories = recall({ projectId, role, paths, limit: 15 });
    return {
      action: check.resume ? 'resume' : 'fresh_with_memory',
      reason: check.reason,
      session: check.resume ? session : null,
      injectedMemories: memories,
      promptContext: formatMemoryPromptContext(memories),
    };
  };

  const postCollaboration = ({ projectId, runId, kind, fromRole, toRole = 'supervisor', taskId = '', body }) => {
    if (!VALID_MSG_KINDS.has(kind)) throw new Error(`不支持的协作消息类型：${kind}`);
    const id = `msg-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const status = kind === 'notify' ? 'resolved' : 'open';
    db.prepare(`
      INSERT INTO collaboration_messages (id, project_id, run_id, kind, from_role, to_role, task_id, body, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(projectId), String(runId), kind, String(fromRole), String(toRole), String(taskId), String(body), status, now, now);
    return { id, projectId, runId, kind, fromRole, toRole, taskId, body, replyBody: null, status, createdAt: now, updatedAt: now };
  };

  const replyCollaboration = (messageId, replyBody) => {
    const now = new Date().toISOString();
    db.prepare('UPDATE collaboration_messages SET reply_body = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(String(replyBody), 'answered', now, String(messageId));
    const row = db.prepare('SELECT * FROM collaboration_messages WHERE id = ?').get(String(messageId));
    return row ? hydrateCollabRow(row) : null;
  };

  const listCollaboration = ({ projectId, runId, status = null } = {}) => {
    const rows = status
      ? db.prepare('SELECT * FROM collaboration_messages WHERE project_id = ? AND run_id = ? AND status = ? ORDER BY created_at ASC')
        .all(String(projectId), String(runId), String(status))
      : db.prepare('SELECT * FROM collaboration_messages WHERE project_id = ? AND run_id = ? ORDER BY created_at ASC')
        .all(String(projectId), String(runId));
    return rows.map(hydrateCollabRow);
  };

  return {
    remember,
    supersede,
    recall,
    saveRoleSession,
    getRoleSession,
    listRoleSessions,
    resolveRoleSession,
    postCollaboration,
    replyCollaboration,
    listCollaboration,
    close() {
      db.close();
    },
  };
}

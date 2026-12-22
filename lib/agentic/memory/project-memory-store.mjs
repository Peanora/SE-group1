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

CREATE TABLE IF NOT EXISTS native_handoffs (
  project_id TEXT NOT NULL, run_id TEXT NOT NULL, role TEXT NOT NULL,
  task_id TEXT NOT NULL, paths TEXT NOT NULL,
  PRIMARY KEY(project_id, run_id, role)
);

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

CREATE TABLE IF NOT EXISTS resident_bots (
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  role TEXT NOT NULL,
  display_name TEXT NOT NULL,
  specialty TEXT NOT NULL DEFAULT '',
  module_paths TEXT NOT NULL DEFAULT '["*"]',
  executor TEXT NOT NULL DEFAULT 'codex',
  model TEXT NOT NULL DEFAULT '',
  system_persona TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'idle',
  handoff_count INTEGER NOT NULL DEFAULT 0,
  last_summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, bot_id)
);

CREATE TABLE IF NOT EXISTS bot_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  content TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  usage_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_messages_project_bot
  ON bot_messages(project_id, bot_id, created_at);

CREATE TABLE IF NOT EXISTS bot_sync_state (
  project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  file_kind TEXT NOT NULL,
  base_disk_hash TEXT NOT NULL DEFAULT '',
  base_db_hash TEXT NOT NULL DEFAULT '',
  base_snapshot_json TEXT NOT NULL DEFAULT 'null',
  synced_at TEXT NOT NULL,
  PRIMARY KEY (project_id, bot_id, file_kind)
);

CREATE TABLE IF NOT EXISTS bot_group_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  room_id TEXT NOT NULL DEFAULT 'default',
  sender_type TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  content TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  reply_to_id TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_group_messages_room
  ON bot_group_messages(project_id, room_id, created_at);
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
    botId: row.bot_id || null,
    entryKey: row.entry_key || row.id,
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

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(String(raw || ''));
  } catch {
    return fallback;
  }
}

function hydrateResidentBotRow(row) {
  if (!row) return null;
  const parsedPaths = safeJsonParse(row.module_paths, ['*']);
  return {
    projectId: row.project_id,
    botId: row.bot_id,
    role: row.role,
    displayName: row.display_name,
    specialty: row.specialty,
    modulePaths: Array.isArray(parsedPaths) && parsedPaths.length ? parsedPaths : ['*'],
    executor: row.executor,
    model: row.model,
    systemPersona: row.system_persona,
    status: row.status,
    handoffCount: Number(row.handoff_count || 0),
    lastSummary: row.last_summary || '',
    updatedAt: row.updated_at,
  };
}

function hydrateBotMessageRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    botId: row.bot_id,
    sender: row.sender,
    content: row.content,
    sessionId: row.session_id || '',
    usage: safeJsonParse(row.usage_json, {}),
    createdAt: row.created_at,
  };
}

function hydrateGroupMessageRow(row) {
  const mentions = safeJsonParse(row.mentions_json, []);
  return {
    id: row.id,
    projectId: row.project_id,
    roomId: row.room_id || 'default',
    senderType: row.sender_type,
    senderId: row.sender_id,
    senderName: row.sender_name,
    content: row.content,
    mentions: Array.isArray(mentions) ? mentions : [],
    replyToId: row.reply_to_id || null,
    usage: safeJsonParse(row.usage_json, {}),
    createdAt: row.created_at,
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

function pickStr(primary, secondary, fallback = '') {
  if (primary != null && primary !== '') return String(primary);
  if (secondary != null && secondary !== '') return String(secondary);
  return fallback;
}

function normalizeBotUpsertFields(prev, input) {
  const fb = prev || {};
  const hasPaths = Array.isArray(input.modulePaths) && input.modulePaths.length > 0;
  const rawPaths = hasPaths ? input.modulePaths : (fb.modulePaths || ['*']);
  return {
    projectId: String(input.projectId),
    botId: String(input.botId),
    role: pickStr(input.role, fb.role, String(input.botId)),
    displayName: pickStr(input.displayName, fb.displayName, String(input.botId)),
    specialty: pickStr(input.specialty, fb.specialty, ''),
    pathsJson: JSON.stringify(rawPaths),
    executor: pickStr(input.executor, fb.executor, 'codex'),
    model: pickStr(input.model, fb.model, ''),
    systemPersona: pickStr(input.systemPersona, fb.systemPersona, ''),
    status: pickStr(input.status, fb.status, 'idle'),
    handoffCount: Number(input.handoffCount ?? fb.handoffCount ?? 0),
    lastSummary: pickStr(input.lastSummary, fb.lastSummary, ''),
  };
}

function createCollabStoreMethods(db) {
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

  const getCollaboration = messageId => {
    const row = db.prepare('SELECT * FROM collaboration_messages WHERE id = ?').get(String(messageId));
    return row ? hydrateCollabRow(row) : null;
  };

  const listCollaboration = ({ projectId = '', runId = null, status = null } = {}) => {
    if (runId && status) {
      return db.prepare('SELECT * FROM collaboration_messages WHERE project_id = ? AND run_id = ? AND status = ? ORDER BY created_at ASC')
        .all(String(projectId), String(runId), String(status)).map(hydrateCollabRow);
    }
    if (runId) {
      return db.prepare('SELECT * FROM collaboration_messages WHERE project_id = ? AND run_id = ? ORDER BY created_at ASC')
        .all(String(projectId), String(runId)).map(hydrateCollabRow);
    }
    if (status) {
      return db.prepare('SELECT * FROM collaboration_messages WHERE project_id = ? AND status = ? ORDER BY created_at ASC')
        .all(String(projectId), String(status)).map(hydrateCollabRow);
    }
    return db.prepare('SELECT * FROM collaboration_messages WHERE project_id = ? ORDER BY created_at ASC')
      .all(String(projectId)).map(hydrateCollabRow);
  };

  return { postCollaboration, replyCollaboration, getCollaboration, listCollaboration };
}

function resolveRotationPrefixes(seatRole, customPrefixes) {
  if (Array.isArray(customPrefixes) && customPrefixes.length) return customPrefixes;
  if (seatRole.startsWith('dev:')) return ['dev:'];
  if (seatRole.startsWith('verify:')) return ['verify:', 'review:'];
  return [];
}

function createRosterStoreMethods(db, { remember, clearRoleSession, clearRoleSessionsByPrefix }) {
  const getResidentBot = (projectId, botId) => {
    const row = db.prepare('SELECT * FROM resident_bots WHERE project_id = ? AND bot_id = ?').get(String(projectId), String(botId));
    return hydrateResidentBotRow(row);
  };

  const listResidentBots = projectId => {
    const rows = db.prepare('SELECT * FROM resident_bots WHERE project_id = ? ORDER BY bot_id ASC').all(String(projectId));
    return rows.map(hydrateResidentBotRow);
  };

  const upsertResidentBot = input => {
    const prev = getResidentBot(input.projectId, input.botId);
    const f = normalizeBotUpsertFields(prev, input);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO resident_bots (
        project_id, bot_id, role, display_name, specialty, module_paths,
        executor, model, system_persona, status, handoff_count, last_summary, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, bot_id) DO UPDATE SET
        role = excluded.role,
        display_name = excluded.display_name,
        specialty = excluded.specialty,
        module_paths = excluded.module_paths,
        executor = excluded.executor,
        model = excluded.model,
        system_persona = excluded.system_persona,
        status = excluded.status,
        handoff_count = excluded.handoff_count,
        last_summary = excluded.last_summary,
        updated_at = excluded.updated_at
    `).run(
      f.projectId, f.botId, f.role, f.displayName, f.specialty, f.pathsJson,
      f.executor, f.model, f.systemPersona, f.status, f.handoffCount, f.lastSummary, now,
    );
    return getResidentBot(f.projectId, f.botId);
  };

  const setResidentBotStatus = (projectId, botId, status) => {
    const prev = getResidentBot(projectId, botId);
    return prev ? upsertResidentBot({ ...prev, status }) : null;
  };

  const appendBotMessage = ({ projectId, botId, sender, content, sessionId = '', usage = {} }) => {
    const id = `bmsg-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO bot_messages (id, project_id, bot_id, sender, content, session_id, usage_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(projectId), String(botId), String(sender), String(content), String(sessionId || ''), JSON.stringify(usage || {}), now);
    return { id, projectId: String(projectId), botId: String(botId), sender: String(sender), content: String(content), sessionId: String(sessionId || ''), usage: usage || {}, createdAt: now };
  };

  const listBotMessages = (projectId, botId, { limit = 50 } = {}) => {
    const rows = db.prepare(`
      SELECT * FROM bot_messages
      WHERE project_id = ? AND bot_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(String(projectId), String(botId), Math.max(1, Number(limit || 50)));
    return rows.reverse().map(hydrateBotMessageRow);
  };

  const appendGroupMessage = ({
    projectId, roomId = 'default', senderType = 'user', senderId = 'user', senderName = '你',
    content, mentions = [], replyToId = null, usage = {},
  }) => {
    const id = `gmsg-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const cleanMentions = Array.isArray(mentions) ? mentions.map(String).filter(Boolean) : [];
    db.prepare(`
      INSERT INTO bot_group_messages (
        id, project_id, room_id, sender_type, sender_id, sender_name,
        content, mentions_json, reply_to_id, usage_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, String(projectId), String(roomId || 'default'), String(senderType), String(senderId),
      String(senderName), String(content), JSON.stringify(cleanMentions),
      replyToId ? String(replyToId) : null, JSON.stringify(usage || {}), now,
    );
    return {
      id, projectId: String(projectId), roomId: String(roomId || 'default'),
      senderType: String(senderType), senderId: String(senderId), senderName: String(senderName),
      content: String(content), mentions: cleanMentions, replyToId: replyToId ? String(replyToId) : null,
      usage: usage || {}, createdAt: now,
    };
  };

  const listGroupMessages = (projectId, { roomId = 'default', limit = 100 } = {}) => {
    const rows = db.prepare(`
      SELECT * FROM bot_group_messages
      WHERE project_id = ? AND room_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(String(projectId), String(roomId || 'default'), Math.max(1, Number(limit || 100)));
    return rows.reverse().map(hydrateGroupMessageRow);
  };

  const clearGroupMessages = (projectId, roomId = 'default') => {
    db.prepare('DELETE FROM bot_group_messages WHERE project_id = ? AND room_id = ?')
      .run(String(projectId), String(roomId || 'default'));
  };

  const distillAndRotateSession = ({
    projectId, botId, role, summary, category = 'adr', modulePath = '*',
    title = '换班交接蒸馏摘要', sourceRunId = null, clearPrefixes = null,
  }) => {
    const seatRole = String(role || `bot:${botId}`);
    const trimmed = String(summary || '').trim();
    const memory = trimmed ? remember({ projectId, role: seatRole, category, modulePath, title, content: trimmed, sourceRunId }) : null;
    clearRoleSession(projectId, seatRole);
    const cleared = new Set([seatRole]);
    for (const prefix of resolveRotationPrefixes(seatRole, clearPrefixes)) {
      for (const removed of clearRoleSessionsByPrefix(projectId, prefix)) cleared.add(removed);
    }
    const bot = getResidentBot(projectId, botId);
    const updatedBot = bot
      ? upsertResidentBot({ ...bot, handoffCount: bot.handoffCount + 1, lastSummary: trimmed || bot.lastSummary, status: 'idle' })
      : null;
    return { rotated: true, clearedRoles: [...cleared], memory, bot: updatedBot };
  };

  return {
    upsertResidentBot, getResidentBot, listResidentBots, setResidentBotStatus,
    appendBotMessage, listBotMessages, appendGroupMessage, listGroupMessages, clearGroupMessages,
    distillAndRotateSession,
  };
}

function ensureMemoryEntryColumns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(memory_entries)').all().map(r => r.name));
  if (!cols.has('bot_id')) db.exec("ALTER TABLE memory_entries ADD COLUMN bot_id TEXT DEFAULT NULL");
  if (!cols.has('entry_key')) db.exec("ALTER TABLE memory_entries ADD COLUMN entry_key TEXT DEFAULT NULL");
}

/**
 * Dual-layer persistent project & role memory store (SQLite WAL):
 * - Layer 1: Structured project/role long-term memory (survives weeks & model switches)
 * - Layer 2: Persistent native role session handles with context-rot guard
 * - Layer 3: Supervisor-mediated hub-and-spoke collaboration ledger + resident bot roster
 * @param {string} dbPath
 */
export function openProjectMemoryStore(dbPath) {
  const resolved = path.resolve(dbPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec(MEMORY_SCHEMA_SQL);
  ensureMemoryEntryColumns(db);

  const remember = ({
    projectId, role = 'shared', botId = null, entryKey = null,
    category = 'adr', modulePath = '*', title, content, sourceRunId = null,
  }) => {
    if (!VALID_CATEGORIES.has(category)) throw new Error(`未知记忆类别：${category}`);
    const id = `mem-${randomUUID().slice(0, 12)}`;
    const stableKey = entryKey ? String(entryKey) : id;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO memory_entries (id, project_id, role, bot_id, entry_key, category, module_path, title, content, source_run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(projectId), String(role), botId ? String(botId) : null, stableKey, category, String(modulePath || '*'), String(title), String(content), sourceRunId, now);
    return { id, projectId, role, botId: botId ? String(botId) : null, entryKey: stableKey, category, modulePath, title, content, sourceRunId, createdAt: now };
  };

  const retireMemory = oldId => {
    db.prepare('UPDATE memory_entries SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL')
      .run('retired', String(oldId));
  };

  const getBotSyncState = (projectId, botId, fileKind) => {
    const row = db.prepare('SELECT * FROM bot_sync_state WHERE project_id = ? AND bot_id = ? AND file_kind = ?')
      .get(String(projectId), String(botId), String(fileKind));
    if (!row) return null;
    return {
      projectId: row.project_id,
      botId: row.bot_id,
      fileKind: row.file_kind,
      baseDiskHash: row.base_disk_hash,
      baseDbHash: row.base_db_hash,
      baseSnapshot: safeJsonParse(row.base_snapshot_json, null),
      syncedAt: row.synced_at,
    };
  };

  const saveBotSyncState = ({ projectId, botId, fileKind, baseDiskHash, baseDbHash, baseSnapshot = null }) => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO bot_sync_state (project_id, bot_id, file_kind, base_disk_hash, base_db_hash, base_snapshot_json, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, bot_id, file_kind) DO UPDATE SET
        base_disk_hash = excluded.base_disk_hash,
        base_db_hash = excluded.base_db_hash,
        base_snapshot_json = excluded.base_snapshot_json,
        synced_at = excluded.synced_at
    `).run(String(projectId), String(botId), String(fileKind), String(baseDiskHash || ''), String(baseDbHash || ''), JSON.stringify(baseSnapshot), now);
    return getBotSyncState(projectId, botId, fileKind);
  };

  const supersede = (oldId, replacement) => {
    const created = remember(replacement);
    db.prepare('UPDATE memory_entries SET superseded_by = ? WHERE id = ?').run(created.id, String(oldId));
    return created;
  };

  const recall = ({ projectId = '', role = null, paths = [], categories = [], limit = 20 } = {}) => {
    const rows = db.prepare(`
      SELECT * FROM memory_entries
      WHERE project_id = ? AND superseded_by IS NULL
      ORDER BY created_at DESC
    `).all(String(projectId));
    return rows
      .map(hydrateMemoryRow)
      .filter(entry => (!role || entry.role === 'shared' || entry.role === role))
      .filter(entry => (!categories.length || categories.includes(entry.category)))
      .filter(entry => matchesPath(entry.modulePath, paths))
      .slice(0, limit);
  };

  const getRoleSession = (projectId, role, sessionRole=role) => {
    const row = db.prepare('SELECT * FROM role_sessions WHERE project_id = ? AND role = ?').get(String(projectId), String(sessionRole));
    return hydrateSessionRow(row);
  };

  const saveRoleSession = ({ projectId, role, sessionRole=role, executor, sessionId, model = '', turnCount = 0, contextTokens = 0, lastCommit = '' }) => {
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
    `).run(String(projectId), String(sessionRole), String(executor), String(sessionId), String(model), Number(turnCount), Number(contextTokens), String(lastCommit), now);
    return getRoleSession(projectId, role,sessionRole);
  };

  const listRoleSessions = projectId => {
    const rows = db.prepare('SELECT * FROM role_sessions WHERE project_id = ? ORDER BY updated_at DESC').all(String(projectId));
    return rows.map(hydrateSessionRow);
  };

  const clearRoleSession = (projectId, role) => {
    db.prepare('DELETE FROM role_sessions WHERE project_id = ? AND role = ?').run(String(projectId), String(role));
  };

  const clearRoleSessionsByPrefix = (projectId, prefix) => {
    return clearPhysicalSeats(db,clearRoleSession,projectId,prefix);
  };

  const resolveRoleSession = ({ projectId, role, sessionRole=role, executor, model = '', paths = [], maxTurns = 24, maxContextTokens = 120_000 }) => {
    const session = getRoleSession(projectId, role,sessionRole);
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

  const collab = createCollabStoreMethods(db);
  const roster = createRosterStoreMethods(db, { remember, clearRoleSession, clearRoleSessionsByPrefix });

  return {
    remember,
    getNativeHandoff(projectId,runId,role) {
      const row=db.prepare('SELECT task_id, paths FROM native_handoffs WHERE project_id=? AND run_id=? AND role=?')
        .get(projectId,runId,role);
      return row ? {task:row.task_id,paths:safeJsonParse(row.paths,[])} : null;
    },
    saveNativeHandoff(projectId,runId,role,task,paths) {
      db.prepare('INSERT OR REPLACE INTO native_handoffs VALUES(?,?,?,?,?)')
        .run(projectId,runId,role,String(task).slice(0,100),JSON.stringify(paths.slice(0,24).map(p=>p.slice(0,240))));
    },
    supersede,
    retireMemory,
    recall,
    getBotSyncState,
    saveBotSyncState,
    saveRoleSession,
    getRoleSession,
    listRoleSessions,
    clearRoleSession,
    clearRoleSessionsByPrefix,
    resolveRoleSession,
    ...collab,
    ...roster,
    close() {
      db.close();
    },
  };
}

function clearPhysicalSeats(db,clearRoleSession,projectId,prefix){
    const roles=db.prepare('SELECT role FROM role_sessions WHERE project_id = ?').all(String(projectId));
    const removed=[];
    for(const row of roles){
      const role=String(row.role);
      const logical=role.startsWith('[') ? safeJsonParse(role,[])[0] : role;
      if(!String(logical).startsWith(prefix)) continue;
      clearRoleSession(projectId,role);
      removed.push(role);
    }
    return removed;
}

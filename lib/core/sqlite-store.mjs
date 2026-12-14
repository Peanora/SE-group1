// @ts-check
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError } from './documents.mjs';

export const SQLITE_SCHEMA_VERSION = 2;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_drafts (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  graph_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  version_tag TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  graph_json TEXT NOT NULL,
  validation_json TEXT NOT NULL,
  graph_sha256 TEXT NOT NULL,
  locked_by TEXT NOT NULL DEFAULT 'local-owner',
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wf_versions_proj_num
  ON workflow_versions(project_id, version_number);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  workflow_version_id TEXT,
  mode TEXT NOT NULL DEFAULT 'greenfield',
  status TEXT NOT NULL DEFAULT 'queued',
  current_node_id TEXT,
  worktree_path TEXT,
  git_branch TEXT,
  base_commit_sha TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_project
  ON runs(project_id, created_at ASC);

CREATE TABLE IF NOT EXISTS node_attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_attempts_run
  ON node_attempts(run_id, started_at ASC);

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  label TEXT NOT NULL,
  git_commit_sha TEXT NOT NULL,
  git_tag TEXT NOT NULL,
  rescue_ref TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_run
  ON checkpoints(run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_run_seq
  ON audit_events(run_id, seq ASC);

CREATE INDEX IF NOT EXISTS idx_audit_project_seq
  ON audit_events(project_id, seq ASC);

CREATE TABLE IF NOT EXISTS project_facts (
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  version_hash TEXT NOT NULL,
  links_json TEXT NOT NULL DEFAULT '{}',
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, run_id, kind, fact_id)
);

CREATE INDEX IF NOT EXISTS idx_project_facts_run_kind
  ON project_facts(project_id, run_id, kind);
`;

function safeParseJson(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function runTimestamp(run, fallback) {
  return run?.createdAt || run?.startedAt || fallback || new Date().toISOString();
}

/**
 * Transactional SQLite WAL persistence ledger (Contract A).
 * Uses Node.js 22 native `node:sqlite` with zero external dependencies.
 */
export class SqliteLedger {
  constructor(dbPath) {
    this.dbPath = path.resolve(dbPath);
    this.db = null;
    this.closed = false;
  }

  open() {
    if (this.db && !this.closed) return this;
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA_SQL);
    this.closed = false;
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO meta_kv (key, value_json, updated_at)
       VALUES ('schema_version', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(SQLITE_SCHEMA_VERSION), now);
    return this;
  }

  #ensureOpen() {
    if (!this.db || this.closed) this.open();
    return this.db;
  }

  transaction(fn) {
    const db = this.#ensureOpen();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw error;
    }
  }

  syncProjectSnapshot(project) {
    if (!project || typeof project !== 'object' || !project.id) return;
    const { runs = [], ...meta } = project;
    const now = new Date().toISOString();
    const createdAt = meta.createdAt || now;
    const updatedAt = meta.updatedAt || now;
    const deletedAt = meta.deletedAt ?? null;
    this.transaction(db => {
      db.prepare(
        `INSERT INTO projects (id, name, payload_json, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at`,
      ).run(project.id, String(meta.name || ''), JSON.stringify(meta), createdAt, updatedAt, deletedAt);

      const upsertRun = db.prepare(
        `INSERT INTO runs (
           id, project_id, workflow_version_id, mode, status, current_node_id,
           worktree_path, git_branch, base_commit_sha, payload_json, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workflow_version_id = excluded.workflow_version_id,
           mode = excluded.mode,
           status = excluded.status,
           current_node_id = excluded.current_node_id,
           worktree_path = excluded.worktree_path,
           git_branch = excluded.git_branch,
           base_commit_sha = excluded.base_commit_sha,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      );

      for (const run of Array.isArray(runs) ? runs : []) {
        if (!run?.id) continue;
        this.#upsertRunRow(upsertRun, project.id, run, createdAt, updatedAt);
      }
    });
  }

  #upsertRunRow(upsertRun, projectId, run, createdAt, updatedAt) {
    const ad = run.automaticDelivery || {};
    const pick = (key, fallback = null) => run[key] ?? ad[key] ?? fallback;
    upsertRun.run(
      run.id,
      projectId,
      pick('workflowVersionId'),
      pick('executionMode', 'greenfield'),
      String(run.status || ad.status || 'queued'),
      pick('currentNodeId'),
      pick('worktreePath'),
      pick('gitBranch'),
      pick('baseCommitSha'),
      JSON.stringify(run),
      runTimestamp(run, createdAt),
      run.updatedAt || updatedAt,
    );
  }

  markProjectDeleted(projectId, deletedAt = new Date().toISOString()) {
    const db = this.#ensureOpen();
    db.prepare('UPDATE projects SET deleted_at = ?, updated_at = ? WHERE id = ?')
      .run(deletedAt, deletedAt, projectId);
  }

  loadProjects() {
    const db = this.#ensureOpen();
    const projectRows = db.prepare(
      'SELECT id, payload_json, deleted_at FROM projects ORDER BY updated_at DESC',
    ).all();
    const runStmt = db.prepare(
      'SELECT payload_json FROM runs WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
    );
    const active = [];
    const deletedIds = [];
    for (const row of projectRows) {
      if (row.deleted_at) {
        deletedIds.push(row.id);
        continue;
      }
      const meta = safeParseJson(row.payload_json, null);
      if (!meta || !meta.id) continue;
      const runs = runStmt.all(row.id)
        .map(item => safeParseJson(item.payload_json, null))
        .filter(Boolean);
      active.push({ ...meta, runs });
    }
    return { active, deletedIds };
  }

  markInterruptedRuns() {
    const now = new Date().toISOString();
    const recovered = [];
    this.transaction(db => {
      const rows = db.prepare(
        `SELECT id, project_id, current_node_id, payload_json
         FROM runs
         WHERE status = 'running'`,
      ).all();
      const updateStmt = db.prepare(
        'UPDATE runs SET status = ?, payload_json = ?, updated_at = ? WHERE id = ?',
      );
      const auditStmt = db.prepare(
        `INSERT INTO audit_events (project_id, run_id, node_id, event_type, actor, payload_json, created_at)
         VALUES (?, ?, ?, 'run.status', 'sqlite-recovery', ?, ?)`,
      );
      for (const row of rows) {
        const parsed = safeParseJson(row.payload_json, { id: row.id });
        parsed.status = 'interrupted_recoverable';
        if (parsed.automaticDelivery && parsed.automaticDelivery.status === 'running') {
          parsed.automaticDelivery.status = 'interrupted_recoverable';
          parsed.automaticDelivery.updatedAt = now;
        }
        parsed.updatedAt = now;
        updateStmt.run('interrupted_recoverable', JSON.stringify(parsed), now, row.id);
        auditStmt.run(
          row.project_id,
          row.id,
          row.current_node_id ?? null,
          JSON.stringify({
            status: 'interrupted_recoverable',
            message: '检测到上次服务重启前仍有运行中任务，已标记为可恢复状态。',
          }),
          now,
        );
        recovered.push({ projectId: row.project_id, runId: row.id, nodeId: row.current_node_id ?? null });
      }
    });
    return recovered;
  }

  // --- Workflow Drafts & Immutable Versions (Contract B persistence) ---

  saveWorkflowDraft(projectId, draft) {
    const db = this.#ensureOpen();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO workflow_drafts (project_id, graph_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET graph_json = excluded.graph_json, updated_at = excluded.updated_at`,
    ).run(projectId, JSON.stringify(draft), now);
    return structuredClone(draft);
  }

  getWorkflowDraft(projectId) {
    const db = this.#ensureOpen();
    const row = db.prepare('SELECT graph_json FROM workflow_drafts WHERE project_id = ?').get(projectId);
    return row ? safeParseJson(row.graph_json, null) : null;
  }

  saveWorkflowVersion(projectId, versionRecord) {
    const now = versionRecord.createdAt || new Date().toISOString();
    return this.transaction(db => {
      const maxRow = db.prepare(
        'SELECT COALESCE(MAX(version_number), 0) AS max_num FROM workflow_versions WHERE project_id = ?',
      ).get(projectId);
      const versionNumber = Number.isInteger(versionRecord.versionNumber) && versionRecord.versionNumber > 0
        ? versionRecord.versionNumber
        : Number(maxRow?.max_num ?? 0) + 1;
      const record = {
        id: versionRecord.id || `wfv-${randomUUID().slice(0, 8)}`,
        projectId,
        versionNumber,
        versionTag: versionRecord.versionTag || `v${versionNumber}.0`,
        label: String(versionRecord.label || `工作流快照 v${versionNumber}.0`),
        graph: structuredClone(versionRecord.graph),
        validation: structuredClone(versionRecord.validation || { valid: true, issues: [] }),
        graphSha256: String(versionRecord.graphSha256 || ''),
        lockedBy: String(versionRecord.lockedBy || 'local-owner'),
        createdAt: now,
      };
      db.prepare(
        `INSERT INTO workflow_versions (
           id, project_id, version_number, version_tag, label,
           graph_json, validation_json, graph_sha256, locked_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.projectId,
        record.versionNumber,
        record.versionTag,
        record.label,
        JSON.stringify(record.graph),
        JSON.stringify(record.validation),
        record.graphSha256,
        record.lockedBy,
        record.createdAt,
      );
      return record;
    });
  }

  listWorkflowVersions(projectId) {
    const db = this.#ensureOpen();
    return db.prepare(
      `SELECT id, project_id, version_number, version_tag, label,
              graph_json, validation_json, graph_sha256, locked_by, created_at
       FROM workflow_versions
       WHERE project_id = ?
       ORDER BY version_number DESC`,
    ).all(projectId).map(row => ({
      id: row.id,
      projectId: row.project_id,
      versionNumber: row.version_number,
      versionTag: row.version_tag,
      label: row.label,
      graph: safeParseJson(row.graph_json, null),
      validation: safeParseJson(row.validation_json, { valid: true, issues: [] }),
      graphSha256: row.graph_sha256,
      lockedBy: row.locked_by,
      createdAt: row.created_at,
    }));
  }

  getWorkflowVersion(projectId, versionId) {
    const db = this.#ensureOpen();
    const row = db.prepare(
      `SELECT id, project_id, version_number, version_tag, label,
              graph_json, validation_json, graph_sha256, locked_by, created_at
       FROM workflow_versions
       WHERE project_id = ? AND id = ?`,
    ).get(projectId, versionId);
    if (!row) throw new HttpError(404, `未找到工作流版本 ${versionId}。`);
    return {
      id: row.id,
      projectId: row.project_id,
      versionNumber: row.version_number,
      versionTag: row.version_tag,
      label: row.label,
      graph: safeParseJson(row.graph_json, null),
      validation: safeParseJson(row.validation_json, { valid: true, issues: [] }),
      graphSha256: row.graph_sha256,
      lockedBy: row.locked_by,
      createdAt: row.created_at,
    };
  }

  // --- Node Attempts & Checkpoints ---

  recordNodeAttempt(runId, attemptRecord) {
    const db = this.#ensureOpen();
    const now = new Date().toISOString();
    const id = attemptRecord.id || `att-${randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO node_attempts (
         id, run_id, node_id, attempt_no, status, started_at,
         finished_at, duration_ms, summary, error, payload_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         finished_at = excluded.finished_at,
         duration_ms = excluded.duration_ms,
         summary = excluded.summary,
         error = excluded.error,
         payload_json = excluded.payload_json`,
    ).run(
      id,
      runId,
      String(attemptRecord.nodeId || ''),
      Number(attemptRecord.attemptNo ?? attemptRecord.attempt ?? 1),
      String(attemptRecord.status || 'running'),
      attemptRecord.startedAt || now,
      attemptRecord.finishedAt ?? null,
      Number.isFinite(attemptRecord.durationMs) ? Math.round(attemptRecord.durationMs) : null,
      String(attemptRecord.summary || ''),
      String(attemptRecord.error || ''),
      JSON.stringify(attemptRecord.payload ?? {}),
    );
    return { ...attemptRecord, id, runId };
  }

  listNodeAttempts(runId) {
    const db = this.#ensureOpen();
    return db.prepare(
      `SELECT id, run_id, node_id, attempt_no, status, started_at,
              finished_at, duration_ms, summary, error, payload_json
       FROM node_attempts
       WHERE run_id = ?
       ORDER BY started_at ASC, rowid ASC`,
    ).all(runId).map(row => ({
      id: row.id,
      runId: row.run_id,
      nodeId: row.node_id,
      attemptNo: row.attempt_no,
      status: row.status,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms,
      summary: row.summary,
      error: row.error,
      payload: safeParseJson(row.payload_json, {}),
    }));
  }

  recordCheckpoint(runId, checkpointRecord) {
    const db = this.#ensureOpen();
    const now = checkpointRecord.createdAt || new Date().toISOString();
    const record = {
      id: checkpointRecord.id || `cp-${randomUUID().slice(0, 8)}`,
      runId,
      nodeId: String(checkpointRecord.nodeId || 'coding'),
      label: String(checkpointRecord.label || 'Checkpoint'),
      gitCommitSha: String(checkpointRecord.gitCommitSha || ''),
      gitTag: String(checkpointRecord.gitTag || ''),
      rescueRef: checkpointRecord.rescueRef ? String(checkpointRecord.rescueRef) : null,
      createdAt: now,
    };
    db.prepare(
      `INSERT INTO checkpoints (
         id, run_id, node_id, label, git_commit_sha, git_tag, rescue_ref, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         rescue_ref = excluded.rescue_ref,
         label = excluded.label`,
    ).run(
      record.id,
      record.runId,
      record.nodeId,
      record.label,
      record.gitCommitSha,
      record.gitTag,
      record.rescueRef,
      record.createdAt,
    );
    return record;
  }

  listCheckpoints(runId) {
    const db = this.#ensureOpen();
    return db.prepare(
      `SELECT id, run_id, node_id, label, git_commit_sha, git_tag, rescue_ref, created_at
       FROM checkpoints
       WHERE run_id = ?
       ORDER BY created_at DESC, rowid DESC`,
    ).all(runId).map(row => ({
      id: row.id,
      runId: row.run_id,
      nodeId: row.node_id,
      label: row.label,
      gitCommitSha: row.git_commit_sha,
      gitTag: row.git_tag,
      rescueRef: row.rescue_ref,
      createdAt: row.created_at,
    }));
  }

  getCheckpoint(runId, checkpointId) {
    const db = this.#ensureOpen();
    const row = db.prepare(
      `SELECT id, run_id, node_id, label, git_commit_sha, git_tag, rescue_ref, created_at
       FROM checkpoints
       WHERE run_id = ? AND id = ?`,
    ).get(runId, checkpointId);
    if (!row) throw new HttpError(404, `未找到检查点 ${checkpointId}。`);
    return {
      id: row.id,
      runId: row.run_id,
      nodeId: row.node_id,
      label: row.label,
      gitCommitSha: row.git_commit_sha,
      gitTag: row.git_tag,
      rescueRef: row.rescue_ref,
      createdAt: row.created_at,
    };
  }

  // --- Append-Only Audit Events ---

  appendAuditEvent({
    projectId,
    runId = null,
    nodeId = null,
    eventType,
    actor = 'system',
    payload = {},
    createdAt = new Date().toISOString(),
  }) {
    const db = this.#ensureOpen();
    const entry = {
      projectId: String(projectId || ''),
      runId: runId ? String(runId) : null,
      nodeId: nodeId ? String(nodeId) : null,
      eventType: String(eventType || 'system.event'),
      actor: String(actor || 'system'),
      createdAt,
    };
    const res = db.prepare(
      `INSERT INTO audit_events (project_id, run_id, node_id, event_type, actor, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(entry.projectId, entry.runId, entry.nodeId, entry.eventType, entry.actor, JSON.stringify(payload ?? {}), entry.createdAt);
    return { seq: Number(res.lastInsertRowid), ...entry, payload: structuredClone(payload ?? {}) };
  }

  queryAuditEvents({
    projectId = null,
    runId = null,
    eventType = null,
    sinceSeq = 0,
    limit = 200,
  } = {}) {
    const db = this.#ensureOpen();
    const clauses = ['seq > ?'];
    const params = /** @type {Array<number | string>} */ ([Math.max(0, Number(sinceSeq) || 0)]);
    if (projectId) {
      clauses.push('project_id = ?');
      params.push(String(projectId));
    }
    if (runId) {
      clauses.push('run_id = ?');
      params.push(String(runId));
    }
    if (eventType) {
      clauses.push('event_type = ?');
      params.push(String(eventType));
    }
    const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
    params.push(safeLimit);
    return db.prepare(
      `SELECT seq, project_id, run_id, node_id, event_type, actor, payload_json, created_at
       FROM audit_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY seq ASC
       LIMIT ?`,
    ).all(...params).map(row => ({
      seq: Number(row.seq),
      projectId: row.project_id,
      runId: row.run_id,
      nodeId: row.node_id,
      eventType: row.event_type,
      actor: row.actor,
      payload: safeParseJson(row.payload_json, {}),
      createdAt: row.created_at,
    }));
  }

  replaceRunFacts(projectId, runId, facts = []) {
    if (!projectId || !runId) return 0;
    const list = Array.isArray(facts) ? facts : [];
    const now = new Date().toISOString();
    return this.transaction(db => {
      db.prepare('DELETE FROM project_facts WHERE project_id = ? AND run_id = ?').run(projectId, runId);
      const insert = db.prepare(
        `INSERT INTO project_facts (project_id, run_id, kind, fact_id, version_hash, links_json, payload_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, run_id, kind, fact_id) DO UPDATE SET
           version_hash = excluded.version_hash,
           links_json = excluded.links_json,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      );
      let count = 0;
      for (const fact of list) {
        if (!fact?.kind || !fact?.factId) continue;
        insert.run(
          projectId,
          runId,
          String(fact.kind),
          String(fact.factId),
          String(fact.versionHash || ''),
          JSON.stringify(fact.links ?? {}),
          JSON.stringify(fact.payload ?? {}),
          now,
        );
        count += 1;
      }
      return count;
    });
  }

  /**
   * @param {{ projectId?: string, runId?: string, kind?: string|null, factId?: string|null, limit?: number }} [query]
   */
  queryRunFacts({ projectId = '', runId = '', kind = null, factId = null, limit = 200 } = {}) {
    const db = this.#ensureOpen();
    const clauses = ['project_id = ?', 'run_id = ?'];
    /** @type {(string|number)[]} */
    const params = [String(projectId || ''), String(runId || '')];
    if (kind) {
      clauses.push('kind = ?');
      params.push(String(kind));
    }
    if (factId) {
      clauses.push('fact_id = ?');
      params.push(String(factId));
    }
    params.push(Math.min(500, Math.max(1, Number(limit) || 200)));
    return db.prepare(
      `SELECT kind, fact_id, version_hash, links_json, payload_json, updated_at
       FROM project_facts
       WHERE ${clauses.join(' AND ')}
       ORDER BY kind ASC, fact_id ASC
       LIMIT ?`,
    ).all(...params).map(row => ({
      kind: row.kind,
      factId: row.fact_id,
      versionHash: row.version_hash,
      links: safeParseJson(row.links_json, {}),
      payload: safeParseJson(row.payload_json, {}),
      updatedAt: row.updated_at,
    }));
  }

  getStats() {
    const db = this.#ensureOpen();
    const count = table => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0);
    return {
      engine: 'node:sqlite',
      journalMode: String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || 'wal'),
      schemaVersion: SQLITE_SCHEMA_VERSION,
      projects: count('projects'),
      runs: count('runs'),
      workflowVersions: count('workflow_versions'),
      nodeAttempts: count('node_attempts'),
      checkpoints: count('checkpoints'),
      auditEvents: count('audit_events'),
      projectFacts: count('project_facts'),
    };
  }

  close() {
    if (this.db && !this.closed) {
      try {
        this.db.close();
      } catch {
        // ignore close errors on already closed handle
      }
      this.db = null;
      this.closed = true;
    }
  }
}

/**
 * Pure SQLite standalone store (Contract A) for callers/tests that prefer
 * zero JSON files and direct SQLite persistence.
 */
export class SqliteProjectStore {
  constructor(directory) {
    this.directory = path.resolve(directory);
    this.ledger = new SqliteLedger(path.join(this.directory, 'taskflow.sqlite'));
    this.projects = new Map();
    this.persisted = new Map();
    this.deleted = new Set();
    this.recoveredRuns = [];
  }

  async init() {
    this.ledger.open();
    this.recoveredRuns = this.ledger.markInterruptedRuns();
    const { active, deletedIds } = this.ledger.loadProjects();
    this.projects.clear();
    this.persisted.clear();
    this.deleted = new Set(deletedIds);
    for (const project of active) {
      this.projects.set(project.id, project);
      this.persisted.set(project.id, structuredClone(project));
    }
    return this;
  }

  list() {
    return [...this.projects.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(p => ({
        id: p.id,
        name: p.name,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        filename: p.source?.filename ?? '',
        lastRunStatus: p.runs.at(-1)?.status ?? null,
        runCount: p.runs.length,
      }));
  }

  get(id) {
    const project = this.projects.get(id);
    if (!project) throw new HttpError(404, '未找到该项目。');
    return project;
  }

  getRun(projectId, runId) {
    const project = this.get(projectId);
    const run = project.runs.find(item => item.id === runId);
    if (!run) throw new HttpError(404, '未找到该运行。');
    return { project, run };
  }

  async create({ name, source }) {
    const now = new Date().toISOString();
    const project = { id: randomUUID(), name, source, createdAt: now, updatedAt: now, runs: [] };
    this.projects.set(project.id, project);
    await this.save(project);
    return project;
  }

  async save(project) {
    if (this.deleted.has(project.id)) throw new HttpError(409, '项目已删除。');
    project.updatedAt = new Date().toISOString();
    this.ledger.syncProjectSnapshot(project);
    this.persisted.set(project.id, structuredClone(project));
    return project;
  }

  async updateProject(projectId, updater) {
    const project = this.get(projectId);
    await updater(project);
    await this.save(project);
    return project;
  }

  async remove(id, confirmationName) {
    const project = this.get(id);
    if (confirmationName !== project.name) throw new HttpError(409, '项目名称已变化，请刷新后重新确认删除。');
    const deletedAt = new Date().toISOString();
    this.ledger.markProjectDeleted(id, deletedAt);
    const runIds = project.runs.map(r => r.id);
    this.deleted.add(id);
    this.projects.delete(id);
    this.persisted.delete(id);
    return { deleted: true, projectId: id, runIds };
  }

  saveWorkflowDraft(projectId, draft) { return this.ledger.saveWorkflowDraft(projectId, draft); }
  getWorkflowDraft(projectId) { return this.ledger.getWorkflowDraft(projectId); }
  saveWorkflowVersion(projectId, version) { return this.ledger.saveWorkflowVersion(projectId, version); }
  listWorkflowVersions(projectId) { return this.ledger.listWorkflowVersions(projectId); }
  getWorkflowVersion(projectId, versionId) { return this.ledger.getWorkflowVersion(projectId, versionId); }
  recordNodeAttempt(runId, attempt) { return this.ledger.recordNodeAttempt(runId, attempt); }
  listNodeAttempts(runId) { return this.ledger.listNodeAttempts(runId); }
  recordCheckpoint(runId, cp) { return this.ledger.recordCheckpoint(runId, cp); }
  listCheckpoints(runId) { return this.ledger.listCheckpoints(runId); }
  getCheckpoint(runId, cpId) { return this.ledger.getCheckpoint(runId, cpId); }
  appendAuditEvent(input) { return this.ledger.appendAuditEvent(input); }
  queryAuditEvents(query) { return this.ledger.queryAuditEvents(query); }
  replaceRunFacts(projectId, runId, facts) { return this.ledger.replaceRunFacts(projectId, runId, facts); }
  queryRunFacts(query) { return this.ledger.queryRunFacts(query); }
  getStorageStats() { return this.ledger.getStats(); }
  async flush() {}
  close() { this.ledger.close(); }
}

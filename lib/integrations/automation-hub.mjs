import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError } from '../core/documents.mjs';

const AUTOMATION_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS automation_policies (
  project_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  kill_switch INTEGER NOT NULL DEFAULT 0,
  daily_token_budget INTEGER NOT NULL DEFAULT 200000,
  max_runs_per_day INTEGER NOT NULL DEFAULT 5,
  max_concurrent_runs INTEGER NOT NULL DEFAULT 1,
  allow_pr_publish INTEGER NOT NULL DEFAULT 0,
  allow_status_publish INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_schedules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  requested_action TEXT NOT NULL DEFAULT 'verify',
  estimated_tokens INTEGER NOT NULL DEFAULT 20000,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_intents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  requested_action TEXT NOT NULL,
  trigger_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  reservation_key TEXT NOT NULL UNIQUE,
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  actual_tokens INTEGER,
  usage_known INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  day_bucket TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source, event_id)
);

CREATE INDEX IF NOT EXISTS idx_automation_intents_project_day
  ON automation_intents(project_id, day_bucket, status);
`;

function safeParse(raw, fallback) {
  try {
    return JSON.parse(String(raw || ''));
  } catch {
    return fallback;
  }
}

function utcDayBucket(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function hydratePolicy(row, projectId) {
  if (!row) {
    return {
      projectId: String(projectId),
      enabled: false,
      killSwitch: false,
      dailyTokenBudget: 200_000,
      maxRunsPerDay: 5,
      maxConcurrentRuns: 1,
      allowPrPublish: false,
      allowStatusPublish: false,
      updatedAt: null,
    };
  }
  return {
    projectId: row.project_id,
    enabled: Boolean(row.enabled),
    killSwitch: Boolean(row.kill_switch),
    dailyTokenBudget: Number(row.daily_token_budget),
    maxRunsPerDay: Number(row.max_runs_per_day),
    maxConcurrentRuns: Number(row.max_concurrent_runs),
    allowPrPublish: Boolean(row.allow_pr_publish),
    allowStatusPublish: Boolean(row.allow_status_publish),
    updatedAt: row.updated_at,
  };
}

function hydrateIntent(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    source: row.source,
    eventId: row.event_id,
    requestedAction: row.requested_action,
    triggerDigest: row.trigger_digest,
    payload: safeParse(row.payload_json, {}),
    reservationKey: row.reservation_key,
    reservedTokens: Number(row.reserved_tokens || 0),
    actualTokens: row.actual_tokens === null || row.actual_tokens === undefined ? null : Number(row.actual_tokens),
    usageKnown: Boolean(row.usage_known),
    status: row.status,
    dayBucket: row.day_bucket,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateSchedule(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    intervalSec: Number(row.interval_sec),
    requestedAction: row.requested_action,
    estimatedTokens: Number(row.estimated_tokens),
    enabled: Boolean(row.enabled),
    lastRunAt: row.last_run_at || null,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
  };
}

/**
 * Unified Automation Hub enforcing:
 *   Authorization -> Transactional Idempotency + Budget Reservation -> Queue (C12 / R11 / E05).
 * Duplicate events NEVER double-reserve budget; unknown token usage is NEVER recorded as zero.
 * @param {string} dbPath
 */
function checkPolicyQuota(policy, stats, reserve) {
  if (policy.killSwitch) return 'kill_switch_active';
  if (!policy.enabled) return 'automation_disabled';
  if (Number(stats.total_today) >= policy.maxRunsPerDay) return 'daily_run_limit_exceeded';
  if (Number(stats.active_count) >= policy.maxConcurrentRuns) return 'concurrency_limit_exceeded';
  if (Number(stats.tokens_used) + reserve > policy.dailyTokenBudget) return 'token_budget_exhausted';
  return null;
}

function createScheduleMethods(db, admitIntent) {
  const createSchedule = ({ projectId, name, intervalSec = 3600, requestedAction = 'verify', estimatedTokens = 20_000, enabled = true, now = () => Date.now() }) => {
    const cleanInterval = Math.max(60, Math.floor(Number(intervalSec || 3600)));
    const id = `sched-${randomUUID().slice(0, 10)}`;
    const nowMs = now();
    db.prepare(`
      INSERT INTO automation_schedules (id, project_id, name, interval_sec, requested_action, estimated_tokens, enabled, next_run_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, String(projectId), String(name || '定时检查'), cleanInterval, String(requestedAction), Math.max(1, Math.floor(estimatedTokens)), Number(Boolean(enabled)), new Date(nowMs + cleanInterval * 1000).toISOString(), new Date(nowMs).toISOString());
    return hydrateSchedule(db.prepare('SELECT * FROM automation_schedules WHERE id = ?').get(id));
  };

  const listSchedules = projectId => (
    projectId
      ? db.prepare('SELECT * FROM automation_schedules WHERE project_id = ? ORDER BY created_at ASC').all(String(projectId)).map(hydrateSchedule)
      : db.prepare('SELECT * FROM automation_schedules ORDER BY created_at ASC').all().map(hydrateSchedule)
  );

  const tickSchedules = ({ now = () => Date.now() } = {}) => {
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const due = db.prepare('SELECT * FROM automation_schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC').all(nowIso).map(hydrateSchedule);
    return due.map(sched => {
      const slot = Math.floor(nowMs / (sched.intervalSec * 1000));
      const admission = admitIntent({
        projectId: sched.projectId, source: 'schedule', eventId: `${sched.id}:slot-${slot}`,
        requestedAction: sched.requestedAction, estimatedTokens: sched.estimatedTokens,
        payload: { scheduleId: sched.id, scheduleName: sched.name }, now,
      });
      db.prepare('UPDATE automation_schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?')
        .run(nowIso, new Date(nowMs + sched.intervalSec * 1000).toISOString(), sched.id);
      return { scheduleId: sched.id, ...admission };
    });
  };

  return { createSchedule, listSchedules, tickSchedules };
}

export function openAutomationHub(dbPath) {
  const resolved = path.resolve(dbPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec(AUTOMATION_SCHEMA);

  const getPolicy = projectId => hydratePolicy(
    db.prepare('SELECT * FROM automation_policies WHERE project_id = ?').get(String(projectId)), projectId,
  );

  const setPolicy = (projectId, patch = {}) => {
    const prev = getPolicy(projectId);
    const next = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
      killSwitch: patch.killSwitch !== undefined ? Boolean(patch.killSwitch) : prev.killSwitch,
      dailyTokenBudget: Math.max(0, Math.floor(Number(patch.dailyTokenBudget ?? prev.dailyTokenBudget))),
      maxRunsPerDay: Math.max(1, Math.floor(Number(patch.maxRunsPerDay ?? prev.maxRunsPerDay))),
      maxConcurrentRuns: Math.max(1, Math.min(8, Math.floor(Number(patch.maxConcurrentRuns ?? prev.maxConcurrentRuns)))),
      allowPrPublish: patch.allowPrPublish !== undefined ? Boolean(patch.allowPrPublish) : prev.allowPrPublish,
      allowStatusPublish: patch.allowStatusPublish !== undefined ? Boolean(patch.allowStatusPublish) : prev.allowStatusPublish,
    };
    db.prepare(`
      INSERT INTO automation_policies (
        project_id, enabled, kill_switch, daily_token_budget, max_runs_per_day,
        max_concurrent_runs, allow_pr_publish, allow_status_publish, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        enabled = excluded.enabled, kill_switch = excluded.kill_switch, daily_token_budget = excluded.daily_token_budget,
        max_runs_per_day = excluded.max_runs_per_day, max_concurrent_runs = excluded.max_concurrent_runs,
        allow_pr_publish = excluded.allow_pr_publish, allow_status_publish = excluded.allow_status_publish, updated_at = excluded.updated_at
    `).run(String(projectId), Number(next.enabled), Number(next.killSwitch), next.dailyTokenBudget, next.maxRunsPerDay, next.maxConcurrentRuns, Number(next.allowPrPublish), Number(next.allowStatusPublish), new Date().toISOString());
    return getPolicy(projectId);
  };

  const setKillSwitch = (projectId, active = true) => {
    const policy = setPolicy(projectId, { killSwitch: Boolean(active) });
    if (!active) return { policy, cancelledIds: [] };
    const cancelledIds = db.prepare(`SELECT id FROM automation_intents WHERE project_id = ? AND status IN ('queued','running')`).all(String(projectId)).map(r => r.id);
    db.prepare(`UPDATE automation_intents SET status = 'cancelled', updated_at = ? WHERE project_id = ? AND status IN ('queued','running')`).run(new Date().toISOString(), String(projectId));
    return { policy, cancelledIds };
  };

  const admitIntent = ({ projectId, source, eventId, requestedAction = 'verify', estimatedTokens = 20_000, payload = {}, now = () => Date.now() }) => {
    if (!projectId || !source || !eventId) throw new HttpError(400, '自动化意图缺少 projectId、source 或 eventId。');
    const cleanSource = String(source);
    const cleanEventId = String(eventId);
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const day = utcDayBucket(nowMs);
    const reserve = Math.max(1, Math.floor(Number(estimatedTokens || 20_000)));
    const triggerDigest = createHash('sha256').update(JSON.stringify({ projectId, source: cleanSource, eventId: cleanEventId, requestedAction })).digest('hex');

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM automation_intents WHERE source = ? AND event_id = ?').get(cleanSource, cleanEventId);
      if (existing) { db.exec('COMMIT'); return { admitted: false, duplicate: true, reason: 'duplicate_event', intent: hydrateIntent(existing) }; }
      const stats = db.prepare(`
        SELECT COUNT(*) AS total_today,
          COALESCE(SUM(CASE WHEN status IN ('queued','running') THEN 1 ELSE 0 END), 0) AS active_count,
          COALESCE(SUM(CASE WHEN status != 'cancelled' THEN COALESCE(actual_tokens, reserved_tokens) ELSE 0 END), 0) AS tokens_used
        FROM automation_intents WHERE project_id = ? AND day_bucket = ?
      `).get(String(projectId), day);
      const blockedReason = checkPolicyQuota(getPolicy(projectId), stats, reserve);
      if (blockedReason) { db.exec('COMMIT'); return { admitted: false, duplicate: false, reason: blockedReason, intent: null }; }
      const id = `auto-${randomUUID().slice(0, 12)}`;
      db.prepare(`
        INSERT INTO automation_intents (
          id, project_id, source, event_id, requested_action, trigger_digest, payload_json,
          reservation_key, reserved_tokens, actual_tokens, usage_known, status, day_bucket, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 'queued', ?, ?, ?)
      `).run(id, String(projectId), cleanSource, cleanEventId, String(requestedAction), triggerDigest, JSON.stringify(payload || {}), `res:${cleanSource}:${cleanEventId}`, reserve, day, nowIso, nowIso);
      const inserted = db.prepare('SELECT * FROM automation_intents WHERE id = ?').get(id);
      db.exec('COMMIT');
      return { admitted: true, duplicate: false, reason: 'admitted', intent: hydrateIntent(inserted) };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const settleIntent = (id, { status = 'completed', actualTokens = null } = {}) => {
    const known = Number.isSafeInteger(actualTokens) && actualTokens >= 0;
    db.prepare('UPDATE automation_intents SET status = ?, actual_tokens = ?, usage_known = ?, updated_at = ? WHERE id = ?')
      .run(String(status), known ? actualTokens : null, known ? 1 : 0, new Date().toISOString(), String(id));
    return hydrateIntent(db.prepare('SELECT * FROM automation_intents WHERE id = ?').get(String(id)));
  };

  const listIntents = projectId => (
    projectId
      ? db.prepare('SELECT * FROM automation_intents WHERE project_id = ? ORDER BY created_at DESC LIMIT 100').all(String(projectId)).map(hydrateIntent)
      : db.prepare('SELECT * FROM automation_intents ORDER BY created_at DESC LIMIT 100').all().map(hydrateIntent)
  );

  return { getPolicy, setPolicy, setKillSwitch, admitIntent, settleIntent, listIntents, ...createScheduleMethods(db, admitIntent), close: () => db.close() };
}

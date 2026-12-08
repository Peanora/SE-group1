import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { SqliteProjectStore } from '../lib/core/sqlite-store.mjs';
import { ProjectStore } from '../lib/core/store.mjs';
import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { startServer } from '../server.mjs';

function readSseUntil(url, { headers = {}, count = 1, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const frames = [];
    let buffer = '';
    const req = http.get(url, { headers }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`Expected HTTP 200 for SSE, got ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`SSE timed out after ${timeoutMs}ms (received ${frames.length}/${count} frames)`));
      }, timeoutMs);
      res.on('data', chunk => {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const raw of parts) {
          const trimmed = raw.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;
          const frame = { id: null, event: null, data: null };
          for (const line of trimmed.split('\n')) {
            if (line.startsWith('id:')) frame.id = line.slice(3).trim();
            else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
            else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
          }
          if (frame.event && frame.event !== SSE_EVENT_TYPES.HEARTBEAT) {
            frames.push(frame);
            if (frames.length >= count) {
              clearTimeout(timer);
              req.destroy();
              resolve(frames);
              return;
            }
          }
        }
      });
      res.on('error', err => {
        clearTimeout(timer);
        if (frames.length >= count) resolve(frames);
        else reject(err);
      });
    });
    req.on('error', err => {
      if (frames.length >= count) resolve(frames);
      else reject(err);
    });
  });
}

test('SqliteProjectStore persists versions, attempts, checkpoints, audit events, and marks interrupted runs on restart', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sqlite-store-'));
  let store1 = null;
  let store2 = null;
  t.after(async () => {
    store2?.close();
    store1?.close();
    await rm(dir, { recursive: true, force: true });
  });

  store1 = await new SqliteProjectStore(dir).init();
  const stats = store1.getStorageStats();
  assert.equal(stats.engine, 'node:sqlite');
  assert.equal(stats.journalMode.toLowerCase(), 'wal');

  const project = await store1.create({
    name: 'SQLite 测试项目',
    source: { filename: 'req.md', content: '# 需求\n\n支持用户管理。' },
  });
  const draft = createDefaultWorkflowGraphDraft({ projectId: project.id, requirePrdApproval: true });
  store1.saveWorkflowDraft(project.id, draft);
  assert.equal(store1.getWorkflowDraft(project.id).nodes.length, 10);

  const v1 = store1.saveWorkflowVersion(project.id, {
    label: '初版工作流',
    graph: draft,
    validation: { valid: true, issues: [] },
    graphSha256: 'abc123',
  });
  assert.equal(v1.versionNumber, 1);
  assert.equal(v1.versionTag, 'v1.0');
  assert.equal(store1.listWorkflowVersions(project.id).length, 1);

  project.runs.push({
    id: 'run-active-1',
    status: 'running',
    currentNodeId: 'coding',
    workflowVersionId: v1.id,
    createdAt: new Date().toISOString(),
  });
  await store1.save(project);

  store1.recordNodeAttempt('run-active-1', {
    nodeId: 'coding',
    attemptNo: 1,
    status: 'running',
    summary: '正在编码 Layer 0',
  });
  const cp = store1.recordCheckpoint('run-active-1', {
    nodeId: 'coding',
    label: 'Layer 0 通过',
    gitCommitSha: 'a'.repeat(40),
    gitTag: 'taskflow/run-active-1/layer-0',
  });
  assert.equal(store1.listCheckpoints('run-active-1').length, 1);
  assert.equal(store1.getCheckpoint('run-active-1', cp.id).gitTag, 'taskflow/run-active-1/layer-0');

  const ev = store1.appendAuditEvent({
    projectId: project.id,
    runId: 'run-active-1',
    nodeId: 'coding',
    eventType: SSE_EVENT_TYPES.NODE_LOG,
    payload: { message: '写入 src/app.mjs' },
  });
  assert.ok(ev.seq >= 1);
  store1.close();
  store1 = null;

  // Simulate process restart: running run must be marked interrupted_recoverable
  store2 = await new SqliteProjectStore(dir).init();
  assert.equal(store2.recoveredRuns.length, 1);
  assert.equal(store2.recoveredRuns[0].runId, 'run-active-1');
  const reloaded = store2.getRun(project.id, 'run-active-1').run;
  assert.equal(reloaded.status, 'interrupted_recoverable');
  assert.equal(store2.listNodeAttempts('run-active-1').length, 1);
  const events = store2.queryAuditEvents({ projectId: project.id, runId: 'run-active-1' });
  assert.ok(events.some(e => e.eventType === SSE_EVENT_TYPES.RUN_STATUS && e.payload.status === 'interrupted_recoverable'));
});

test('ProjectStore syncs to taskflow.sqlite and SSE endpoint streams live events + Last-Event-ID replay', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sse-http-'));
  const app = await startServer({ dataDir: dir, port: 0, loadEnv: false });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const project = await app.store.create({
    name: 'SSE 实时流测试',
    source: { filename: 'spec.md', content: '# 演示\n\n任务看板。' },
  });
  project.runs.push({ id: 'run-sse-1', status: 'running', createdAt: new Date().toISOString() });
  await app.store.save(project);

  // Verify SQLite file exists on disk
  const dbStat = await stat(path.join(dir, 'taskflow.sqlite'));
  assert.ok(dbStat.size > 0);

  // Publish 1 event before subscribing
  const first = app.sseBroker.publish({
    projectId: project.id,
    runId: 'run-sse-1',
    nodeId: 'meeting',
    eventType: SSE_EVENT_TYPES.NODE_STATUS,
    data: { status: 'running', message: '会议开始' },
  });

  // Subscribe and receive replayed event #1 + live event #2
  const sseUrl = `${app.url}/api/projects/${project.id}/runs/run-sse-1/events`;
  const receivePromise = readSseUntil(sseUrl, { count: 2 });
  setTimeout(() => {
    app.sseBroker.publish({
      projectId: project.id,
      runId: 'run-sse-1',
      nodeId: 'meeting',
      eventType: SSE_EVENT_TYPES.NODE_LOG,
      data: { level: 'info', message: '产品席提出提案' },
    });
  }, 60);

  const frames = await receivePromise;
  assert.equal(frames.length, 2);
  assert.equal(Number(frames[0].id), first.seq);
  assert.equal(frames[0].event, SSE_EVENT_TYPES.NODE_STATUS);
  assert.equal(frames[1].event, SSE_EVENT_TYPES.NODE_LOG);
  assert.equal(frames[1].data.message, '产品席提出提案');

  // Last-Event-ID catch-up replay should skip event #1 and only send #2 and #3
  const third = app.sseBroker.publish({
    projectId: project.id,
    runId: 'run-sse-1',
    nodeId: 'meeting',
    eventType: SSE_EVENT_TYPES.NODE_STATUS,
    data: { status: 'passed' },
  });
  const catchup = await readSseUntil(sseUrl, {
    headers: { 'Last-Event-ID': String(first.seq) },
    count: 2,
  });
  assert.equal(Number(catchup[0].id), Number(frames[1].id));
  assert.equal(Number(catchup[1].id), third.seq);

  // Query audit events HTTP endpoint
  const auditRes = await fetch(`${app.url}/api/projects/${project.id}/audit-events?runId=run-sse-1`);
  assert.equal(auditRes.status, 200);
  const auditJson = await auditRes.json();
  assert.equal(auditJson.events.length, 3);
  assert.equal(auditJson.storage.engine, 'node:sqlite');
});

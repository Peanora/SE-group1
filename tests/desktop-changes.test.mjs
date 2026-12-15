import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../server.mjs';

test('desktop local controller checks its token and accepts versioned supplemental instructions exactly once', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'desktop-http-'));
  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', loadEnv: false, desktopToken: 'offline' });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const base = app.url + '/api/projects';
  const headers = { 'Content-Type': 'application/json', 'X-Taskflow-Desktop': 'offline' };
  const post = (url, body) => fetch(url, { headers, method: 'POST', body: JSON.stringify(body) });
  assert.equal((await fetch(base)).status, 403);
  const { project } = await (await post(base, { filename: '需求.md', content: '活动报名' })).json();
  const url = base + '/' + project.id + '/changes';
  const version = { baseRevision: project.sourceVersion.revision, generation: project.sourceVersion.generation };
  const request = {
    baseRevision: version.baseRevision,
    requestKey: 'req-1',
    kind: 'other',
    reason: '补充需求',
    source: { filename: '需求.md', content: '活动报名，新增候补。' },
  };
  const first = await post(url, request);
  assert.equal(first.status, 201);
  const { change } = await first.json();
  const apply = url + '/' + change.id + '/apply';
  assert.equal((await post(apply, version)).status, 200);
  assert.equal((await post(apply, version)).status, 200);
  assert.equal((await post(url, { ...request, requestKey: 'req-2' })).status, 409);
  const result = await (await fetch(base + '/' + project.id, { headers })).json();
  assert.equal(result.project.source.content, request.source.content);
  assert.equal(result.project.sourceVersion.generation, version.generation + 1);
  assert.equal((await (await fetch(url, { headers })).json()).length, 1);
});

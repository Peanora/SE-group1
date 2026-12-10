import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat, mkdir, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../lib/core/store.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('persisted planning reads are isolated from live and returned references and survive restart', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'durable-store-')), store = await new ProjectStore(directory).init();
  let restored = null;
  t.after(async () => { await store.flush(); restored?.close(); store.close(); assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('durable-store-')); await rm(directory, { recursive: true, force: true }); });
  const project = await store.create({ name: '保存读取', source: { filename: 'r.md', content: 'original' } });
  project.runs.push({ id: 'run1', approvals: { plan: null } }, { id: 'older', approvals: { plan: { revision: 'older' } } });
  project.simulations = [{ id: 'sim-selected', planningId: 'run1' }, { id: 'sim-older', planningId: 'older' }];
  await store.save(project);
  project.runs[0].approvals.plan = { revision: 'not-committed' };
  assert.equal(store.getPersistedRun(project.id, 'run1').run.approvals.plan, null);
  const returned = store.getPersistedRun(project.id, 'run1'); returned.project.name = 'external'; returned.run.approvals.plan = { revision: 'external' };
  assert.equal(store.getPersistedRun(project.id, 'run1').project.name, '保存读取');
  assert.equal(store.getPersistedRun(project.id, 'run1').run.approvals.plan, null);
  const selected = store.getPersistedRunSnapshot(project.id, 'run1');
  assert.deepEqual(selected, store.getPersistedRun(project.id, 'run1').run);
  const context = store.getPersistedRunContext(project.id, 'run1');
  assert.deepEqual(context, { project: { id: project.id, source: { filename: 'r.md', content: 'original' } }, run: selected });
  context.project.source.content = 'external';
  context.run.approvals.plan = { revision: 'external-context' };
  assert.equal(store.getPersistedRunContext(project.id, 'run1').project.source.content, 'original');
  assert.equal(store.getPersistedRunContext(project.id, 'run1').run.approvals.plan, null);
  assert.deepEqual(store.getPersistedRun(project.id, 'run1').project.simulations, [
    { id: 'sim-selected', planningId: 'run1' },
    { id: 'sim-older', planningId: 'older' },
  ]);
  selected.approvals.plan = { revision: 'external-run-snapshot' };
  assert.equal(store.getPersistedRunSnapshot(project.id, 'run1').approvals.plan, null);
  assert.throws(() => store.getPersistedRunSnapshot(project.id, 'unpublished'), { status: 409 });
  await store.save(project);
  assert.equal(store.getPersistedRun(project.id, 'run1').run.approvals.plan.revision, 'not-committed');
  restored = await new ProjectStore(directory).init();
  assert.deepEqual(restored.getPersistedRun(project.id, 'run1'), store.getPersistedRun(project.id, 'run1'));
  const hold = deferred(); store.queues.set(project.id, hold.promise);
  project.name = 'queued snapshot'; const pending = store.save(project); project.name = 'later live mutation';
  assert.equal(store.getPersistedRun(project.id, 'run1').project.name, '保存读取');
  hold.resolve(); await pending;
  assert.equal(store.getPersistedRun(project.id, 'run1').project.name, 'queued snapshot');
  assert.equal(JSON.parse(await readFile(path.join(directory, `${project.id}.json`), 'utf8')).name, 'queued snapshot');
});

test('split-run storage writes only dirty runs, reads legacy single-file JSON, and recovers after interrupted writes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'split-store-'));
  let store = null;
  let restarted = null;
  t.after(async () => {
    restarted?.close();
    store?.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('split-store-'));
    await rm(directory, { recursive: true, force: true });
  });

  // 1. Legacy single-file project JSON is read transparently and migrated cleanly on next save.
  const legacyId = '11111111-1111-4111-8111-111111111111';
  const legacyProject = {
    id: legacyId,
    name: '旧格式项目',
    source: { filename: 'legacy.md', content: '# 旧需求\n\n支持列表展示。' },
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    runs: [
      { id: 'legacy-run-1', status: 'succeeded', payload: 'A'.repeat(2048) },
      { id: 'legacy-run-2', status: 'failed', payload: 'B'.repeat(2048) },
    ],
  };
  await writeFile(path.join(directory, `${legacyId}.json`), JSON.stringify(legacyProject, null, 2), 'utf8');
  // Simulate leftover truncated .tmp files from interrupted writes.
  await writeFile(path.join(directory, `${legacyId}.json.leftover.tmp`), '{"truncated":', 'utf8');

  store = await new ProjectStore(directory).init();
  const loaded = store.get(legacyId);
  assert.equal(loaded.runs.length, 2);
  assert.equal(loaded.runs[0].payload, 'A'.repeat(2048));
  assert.equal(loaded.runs[1].id, 'legacy-run-2');

  // Migrate to split-runs-v1 on save and verify manifest is compact (does not inline runs).
  loaded.runs.push({ id: 'split-run-3', status: 'running', payload: 'C'.repeat(1024) });
  await store.save(loaded);
  const manifest = JSON.parse(await readFile(path.join(directory, `${legacyId}.json`), 'utf8'));
  assert.equal(manifest.storageFormat, 'split-runs-v1');
  assert.equal(Object.hasOwn(manifest, 'runs'), false);
  assert.deepEqual(manifest.runIds, ['legacy-run-1', 'legacy-run-2', 'split-run-3']);

  // 2. Updating only split-run-3 does not rewrite historical legacy-run-1 file.
  const run1Path = store.runPath(legacyId, 'legacy-run-1');
  const run3Path = store.runPath(legacyId, 'split-run-3');
  const run1StatBefore = await stat(run1Path);
  await delay(25);
  loaded.runs[2].status = 'succeeded';
  await store.save(loaded);
  const run1StatAfter = await stat(run1Path);
  assert.equal(run1StatAfter.mtimeMs, run1StatBefore.mtimeMs);
  assert.equal(JSON.parse(await readFile(run3Path, 'utf8')).status, 'succeeded');

  // 3. Interrupted write recovery: orphan run file + truncated run .tmp do not corrupt committed state.
  await writeFile(path.join(path.dirname(run3Path), 'split-run-3.json.crash.tmp'), '{broken', 'utf8');
  await writeFile(store.runPath(legacyId, 'orphan-uncommitted-run'), JSON.stringify({ id: 'orphan-uncommitted-run', status: 'running' }), 'utf8');
  restarted = await new ProjectStore(directory).init();
  const recovered = restarted.get(legacyId);
  assert.deepEqual(recovered.runs.map(r => r.id), ['legacy-run-1', 'legacy-run-2', 'split-run-3']);
  assert.equal(recovered.runs[2].status, 'succeeded');

  // 4. Failed manifest write leaves no .tmp behind and preserves last committed snapshot.
  const targetManifest = path.join(directory, `${legacyId}.json`);
  const backup = `${targetManifest}.bak`;
  const beforeCommit = restarted.getPersistedRun(legacyId, 'split-run-3');
  const { rename } = await import('node:fs/promises');
  await rename(targetManifest, backup);
  await mkdir(targetManifest);
  recovered.name = '不应落盘的名称';
  await assert.rejects(restarted.save(recovered));
  assert.equal(restarted.getPersistedProject(legacyId).name, '旧格式项目');
  assert.deepEqual(restarted.getPersistedRun(legacyId, 'split-run-3'), beforeCommit);
  const leftovers = (await readdir(directory)).filter(name => name.endsWith('.tmp') && !name.includes('leftover'));
  assert.deepEqual(leftovers, []);
  await rm(targetManifest, { recursive: true, force: true });
  await rename(backup, targetManifest);
});

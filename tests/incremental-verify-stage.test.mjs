import test from 'node:test';
import { runRepoVerifyCommand } from '../lib/agentic/brownfield.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireVerifyStageLock } from '../lib/runtime/verify-stage-lock.mjs';
import { buildInputManifest, classifyInvalidation } from '../lib/runtime/verify-stage-sync.mjs';
import { withPersistentVerifyStage } from '../lib/runtime/incremental-verify-stage.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stage-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const worktreePath = path.join(root, 'work');
  await mkdir(worktreePath);
  const options = { worktreePath, projectKey: 'example', cacheRoot: root, envFingerprint: { sdk: 1 },
    manifest: { runtimeProof: { report: 'proof/runtime-proof.json' } } };
  return { root, src: name => path.join(worktreePath, name), run: (fn, opts) =>
    withPersistentVerifyStage({ ...options, fn, ...opts }) };
}

test('brownfield binds the real child and publishes proof outside visual-qa', async t => {
  const { src, root } = await fixture(t);
  const original = process.env.TASKFLOW_BUILD_CACHE_DIR;
  process.env.TASKFLOW_BUILD_CACHE_DIR = root;
  t.after(() => {
    if (original === undefined) delete process.env.TASKFLOW_BUILD_CACHE_DIR;
    else process.env.TASKFLOW_BUILD_CACHE_DIR = original;
  });
  await mkdir(src('.taskflow'));
  await mkdir(src('scripts'));
  await writeFile(src('.taskflow/project.json'), JSON.stringify({
    buildCache: { persistentStage: true }, runtimeProof: { report: 'proof/runtime-proof.json' },
  }));
  await writeFile(src('scripts/run-unreal-verify.mjs'), [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "mkdirSync('proof', { recursive: true });",
    "writeFileSync('proof/runtime-proof.json', JSON.stringify({ executionId: process.env.TASKFLOW_EXECUTION_ID,",
    "  resident: process.env.TASKFLOW_UE_RESIDENT, daemon: process.env.TASKFLOW_UE_DAEMON_SCRIPT,",
    "  commitSha: process.env.TASKFLOW_CANDIDATE_COMMIT, cwd: process.cwd() }));",
  ].join('\n'));
  const snapshot = { exists: true, worktreePath: src(''), headCommitSha: 'a'.repeat(40) };
  const result = await runRepoVerifyCommand(src(''), 'node scripts/run-unreal-verify.mjs', { snapshot });
  assert.ok(result.ok, result.stderr);
  const proof = JSON.parse(await readFile(src('proof/runtime-proof.json')));
  assert.ok(result.executionId);
  assert.equal(proof.executionId, result.executionId);
  assert.equal(proof.resident, process.env.TASKFLOW_UE_RESIDENT ?? '1');
  assert.equal(proof.daemon, path.resolve('scripts/ue-resident-daemon.mjs'));
  assert.equal(proof.commitSha, snapshot.headCommitSha);
  assert.notEqual(proof.cwd, src(''));
});

test('stable timestamps, same-size same-time change, stray sweep, save isolation and rename', async t => {
  const { src, run } = await fixture(t);
  const original = src('main.cpp');
  await writeFile(original, 'aaa');
  await utimes(original, 12345, 12345);
  const dest = await run(async ({ stageDir, invalidation }) => {
    assert.equal(invalidation.kind, 'cold_rebuild');
    await writeFile(path.join(stageDir, 'stray'), 'x');
    for (const dir of ['Saved', 'Intermediate', 'Binaries', 'proof', 'visual-qa']) {
      await mkdir(path.join(stageDir, dir));
      await writeFile(path.join(stageDir, dir, 'runtime-proof.json'), '{}');
    }
    const file = path.join(stageDir, 'main.cpp');
    await utimes(file, 11111, 11111);
    return file;
  });
  assert.equal(await readFile(src('proof/runtime-proof.json'), 'utf8'), '{}');
  assert.ok(existsSync(src('visual-qa/runtime-proof.json')));
  await run(async ({ stageDir, invalidation }) => {
    assert.equal(invalidation.kind, 'none');
    assert.equal((await stat(dest)).mtimeMs, 11111000);
    for (const name of ['Saved', 'stray']) assert.ok(!existsSync(path.join(stageDir, name)));
    for (const name of ['Intermediate', 'Binaries']) assert.ok(existsSync(path.join(stageDir, name)));
  });
  await writeFile(original, 'bbb');
  await utimes(original, 12345, 12345);
  await run(async ({ invalidation }) => {
    assert.equal(invalidation.kind, 'incremental');
    assert.equal(await readFile(dest, 'utf8'), 'bbb');
    assert.ok((await stat(dest)).mtimeMs > 11111000);
  });
  await rename(original, src('new.cpp'));
  await run(({ invalidation }) => {
    assert.equal(invalidation.kind, 'structural_rebuild');
    assert.ok(!existsSync(dest));
  });
});

test('rules, descriptors, UHT, toolchain and failed callback invalidate cache', async t => {
  const { src, run } = await fixture(t);
  const kind = ({ invalidation }) => invalidation.kind;
  await run(kind);
  for (const [file, expected] of [['A.Build.cs', 'structural_rebuild'], ['A.h', 'structural_rebuild'],
    ['A.uproject', 'cold_rebuild'], ['A.uplugin', 'cold_rebuild']]) {
    await writeFile(src(file), 'UCLASS()');
    assert.equal(await run(kind), expected);
  }
  const manifest = await buildInputManifest(src(''));
  for (const field of ['engineChangelist', 'engineVersion', 'msvcVersion', 'sdkVersion']) {
    assert.equal(classifyInvalidation(manifest, manifest, {}, { [field]: 2 }).kind, 'cold_rebuild');
  }
  await assert.rejects(run(async ({ stageDir }) => {
    await mkdir(path.join(stageDir, 'Intermediate'));
    await writeFile(path.join(stageDir, 'Intermediate/stale'), '');
    throw Error('crash');
  }), /crash/u);
  await run(({ stageDir, invalidation }) => {
    assert.equal(invalidation.kind, 'cold_rebuild');
    assert.ok(!existsSync(path.join(stageDir, 'Intermediate/stale')));
  });
});

test('junctions are never followed by manifest or sweep', async t => {
  const { root, src, run } = await fixture(t);
  const pool = path.join(root, 'pool');
  await mkdir(pool);
  await writeFile(path.join(pool, 'keep'), 'keep');
  await symlink(pool, src('ExternalAssets'), 'junction');
  await assert.rejects(buildInputManifest(src('')), /symlink/u);
  await run(async ({ stageDir }) => {
    assert.ok(existsSync(path.join(stageDir, 'ExternalAssets/keep')));
    await symlink(pool, path.join(stageDir, 'stray'), 'junction');
  });
  await run(({ stageDir }) => assert.ok(!existsSync(path.join(stageDir, 'stray'))));
  assert.equal(await readFile(path.join(pool, 'keep'), 'utf8'), 'keep');
});

test('FIFO survives queued abort and lease replacement', async t => {
  const { root: stageDir } = await fixture(t);
  const lock = signal => acquireVerifyStageLock({ stageDir, signal, heartbeatMs: 10 });
  const first = await lock();
  const order = [];
  const next = i => lock().then(async lease => { order.push(i); await lease.release(); });
  const a = next(1);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 60);
  await assert.rejects(lock(ac.signal), { name: 'AbortError' });
  const b = next(2);
  const file = path.join(stageDir, 'lock/lease.json');
  assert.ok(JSON.parse(await readFile(file)).heartbeatAt > first.startedAt);
  await first.release();
  await Promise.all([a, b]);
  assert.deepEqual(order, [1, 2]);
  const last = await lock();
  await writeFile(file, '{"leaseId":"replacement"}');
  await last.release();
  assert.equal(JSON.parse(await readFile(file)).leaseId, 'replacement');
});

test('another process retains stale live lease, crash permits DIRTY recovery', async t => {
  const { root: stageDir } = await fixture(t);
  const url = new URL('../lib/runtime/verify-stage-lock.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    "import { acquireVerifyStageLock } from '" + url + "'; await acquireVerifyStageLock({stageDir:process.argv[1]}); console.log('held'); setInterval(()=>{},1000)", stageDir]);
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  await delay(10);
  const opts = { stageDir, staleMs: 1, pollMs: 5 };
  await assert.rejects(acquireVerifyStageLock({ ...opts, signal: AbortSignal.timeout(60) }), { name: 'AbortError' });
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  const lease = await acquireVerifyStageLock(opts);
  assert.equal(JSON.parse(await readFile(path.join(stageDir, 'metadata/state.json'))).state, 'DIRTY');
  await lease.release();
});

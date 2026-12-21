import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withProjectedExecutionWorkspace } from '../lib/runtime/execution-workspace.mjs';
import { applyChangeSetAtomically, sha256Buffer } from '../lib/runtime/workspace-change-set.mjs';
import { mountApprovedDependencies, normalizeSharedPaths, openDependencyGrantStore } from '../lib/runtime/worktree-deps.mjs';

test('withProjectedExecutionWorkspace isolates host .git/.env, supports safe delete & rename, and blocks out-of-scope edits', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-proj-ws-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(path.join(root, '.git'), { recursive: true });
  await mkdir(path.join(root, '.taskflow'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(root, '.env'), 'API_KEY=super-secret\n');
  await writeFile(path.join(root, '.taskflow', 'project.json'), '{"name":"demo"}\n');
  await writeFile(path.join(root, 'src', 'old.js'), 'export const v = 1;\n');
  await writeFile(path.join(root, 'src', 'keep.js'), 'export const keep = true;\n');

  const allowed = new Set(['src/old.js', 'src/renamed.js']);
  const out = await withProjectedExecutionWorkspace(
    {
      workspace: root,
      canWrite: rel => allowed.has(rel),
      allowDeleteRename: true,
    },
    undefined,
    async cwd => {
      // C01 / R3: host .git, .env, .taskflow MUST NOT exist inside CLI execution directory.
      assert.equal(existsSync(path.join(cwd, '.git')), false);
      assert.equal(existsSync(path.join(cwd, '.env')), false);
      assert.equal(existsSync(path.join(cwd, '.taskflow')), false);
      assert.equal(existsSync(path.join(cwd, 'src', 'old.js')), true);

      // Perform a rename inside allowed writePaths.
      const body = await readFile(path.join(cwd, 'src', 'old.js'), 'utf8');
      await rm(path.join(cwd, 'src', 'old.js'));
      await writeFile(path.join(cwd, 'src', 'renamed.js'), body);
      return { text: 'renamed' };
    },
  );

  assert.equal(out.text, 'renamed');
  assert.equal(out.changeSet.stats.deletes, 1);
  assert.equal(out.changeSet.stats.writes, 1);
  assert.equal(out.changeSet.stats.renames, 1);
  assert.equal(out.changes.find(c => c.path === 'src/old.js')?.deleted, true);
  assert.equal(out.changes.find(c => c.path === 'src/renamed.js')?.renamedFrom, 'src/old.js');

  // Out-of-scope deletion must fail closed.
  await assert.rejects(
    withProjectedExecutionWorkspace(
      { workspace: root, canWrite: rel => allowed.has(rel), allowDeleteRename: true },
      undefined,
      async cwd => {
        await rm(path.join(cwd, 'src', 'keep.js'));
        return { text: 'bad' };
      },
    ),
    err => err.code === 'native_out_of_scope',
  );

  // Creating a protected secret file inside execution dir must fail closed.
  await assert.rejects(
    withProjectedExecutionWorkspace(
      { workspace: root, canWrite: () => true, allowDeleteRename: true },
      undefined,
      async cwd => {
        await writeFile(path.join(cwd, '.env'), 'HACK=1\n');
        return { text: 'bad' };
      },
    ),
    err => err.code === 'protected_file_created',
  );
});

test('applyChangeSetAtomically rolls back earlier writes and deletes on mid-batch failure (E03)', async t => {
  const worktree = await mkdtemp(path.join(os.tmpdir(), 'tf-atomic-'));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  await mkdir(path.join(worktree, 'src'), { recursive: true });
  const aPath = path.join(worktree, 'src', 'a.js');
  const bPath = path.join(worktree, 'src', 'b.js');
  await writeFile(aPath, 'original-a\n');
  await writeFile(bPath, 'original-b\n');

  const ops = [
    { op: 'delete', path: 'src/a.js', expectedBaseHash: sha256Buffer(Buffer.from('original-a\n')) },
    { op: 'write', path: 'src/b.js', content: 'updated-b\n', expectedBaseHash: sha256Buffer(Buffer.from('original-b\n')) },
    { op: 'write', path: 'src/c.js', content: 'new-c\n', expectedBaseHash: null },
  ];

  await assert.rejects(
    applyChangeSetAtomically(worktree, ops, { injectFailureAt: 2 }),
    /injected atomic apply failure/u,
  );

  // Full rollback: a.js restored, b.js restored, c.js not created.
  assert.equal(await readFile(aPath, 'utf8'), 'original-a\n');
  assert.equal(await readFile(bPath, 'utf8'), 'original-b\n');
  assert.equal(existsSync(path.join(worktree, 'src', 'c.js')), false);

  // Base hash mismatch must abort before touching any file.
  await assert.rejects(
    applyChangeSetAtomically(worktree, [
      { op: 'write', path: 'src/a.js', content: 'mutated\n', expectedBaseHash: '0'.repeat(64) },
    ]),
    err => err.code === 'base_hash_mismatch',
  );
  assert.equal(await readFile(aPath, 'utf8'), 'original-a\n');
});

test('worktree-deps rejects host-writable junctions, requires out-of-repo DependencyGrant, and verifies host sentinel (C03)', async t => {
  assert.throws(
    () => normalizeSharedPaths([{ path: 'node_modules', mode: 'host-writable-junction' }]),
    /禁止在受信任执行与验收中使用可写宿主依赖链接模式/u,
  );

  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-deps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostRepo = path.join(root, 'repo');
  const execDir = path.join(root, 'exec');
  const cacheRoot = path.join(root, 'cache');
  const grantStore = openDependencyGrantStore(path.join(root, 'grants.json'));

  await mkdir(path.join(hostRepo, 'node_modules', 'pkg-a'), { recursive: true });
  await mkdir(execDir, { recursive: true });
  await writeFile(path.join(hostRepo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  await writeFile(path.join(hostRepo, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 42;\n');

  const sharedPaths = [{ path: 'node_modules', mode: 'isolated-copy', lockfile: 'package-lock.json' }];

  // Unapproved mount must fail closed.
  await assert.rejects(
    mountApprovedDependencies({ hostRepoRoot: hostRepo, executionDir: execDir, sharedPaths, cacheRoot, grantStore }),
    /依赖共享未获授权/u,
  );

  grantStore.approve({ projectId: 'p1', repoPath: hostRepo, sharedPaths });
  const mounted = await mountApprovedDependencies({
    hostRepoRoot: hostRepo,
    executionDir: execDir,
    sharedPaths,
    cacheRoot,
    grantStore,
  });
  assert.equal(mounted.mounted.length, 1);
  assert.equal(await readFile(path.join(execDir, 'node_modules', 'pkg-a', 'index.js'), 'utf8'), 'module.exports = 42;\n');

  // Mutating execution copy does NOT touch host node_modules.
  await writeFile(path.join(execDir, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 99;\n');
  assert.equal(await readFile(path.join(hostRepo, 'node_modules', 'pkg-a', 'index.js'), 'utf8'), 'module.exports = 42;\n');
  const integrity = await mounted.verifyIntegrity();
  assert.equal(integrity.ok, true);
  await mounted.cleanup();
});

test('withProjectedExecutionWorkspace rejects agent-created symlinks inside execution dir', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'index.js'), 'export const x = 1;\n');
  const outsideFile = path.join(root, 'outside-secret.txt');
  await writeFile(outsideFile, 'secret\n');

  await assert.rejects(
    withProjectedExecutionWorkspace(
      { workspace: root, canWrite: () => true, allowDeleteRename: true },
      undefined,
      async cwd => {
        try {
          await symlink(root, path.join(cwd, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
        } catch {
          // If symlink creation isn't permitted, simulate unsafe name rejection instead.
          await writeFile(path.join(cwd, '.env'), 'LEAK=1');
        }
        return { text: 'done' };
      },
    ),
    err => err.code === 'unsafe_workspace_entry' || err.code === 'protected_file_created',
  );
});

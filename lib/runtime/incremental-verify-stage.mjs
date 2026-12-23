import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, symlink, unlink } from 'node:fs/promises';
import { resolveEffectiveExternalAssets, syncExternalAssetJunctions } from './external-asset-pool.mjs';
import { detectUnrealToolchain } from './unreal-toolchain.mjs';
import { acquireVerifyStageLock } from './verify-stage-lock.mjs';
import { atomicWrite, buildInputManifest, classifyInvalidation, hash, info, safeFile,
  syncWorkspaceDifferential } from './verify-stage-sync.mjs';

const caches = ['Intermediate', 'Binaries', 'DerivedDataCache'];
const excluded = [...caches, '.git', 'node_modules', '.vs', 'Saved', 'visual-qa', 'Library', 'Temp', 'Logs', 'UserSettings', '.utmp'];
const save = (file, value) => atomicWrite(file, JSON.stringify(value));
async function load(file) {
  if (!await info(file)) return null;
  return JSON.parse(await readFile(file, 'utf8'));
}

async function identity(root) {
  try {
    const { stdout } = await promisify(execFile)('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: root, windowsHide: true });
    return stdout.trim();
  } catch { return realpath(root); }
}

export async function publishProof(source, target, manifest) {
  const name = manifest?.runtimeProof?.report;
  if (!name) return;
  const file = await safeFile(source, name);
  if ((await info(file))?.isFile()) await atomicWrite(await safeFile(target, name), await readFile(file));
}

async function publish(source, target, manifest) {
  const dir = await safeFile(source, 'visual-qa');
  if (await info(dir)) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isFile() || !/\.(png|json)$/iu.test(item.name)) continue;
      const dest = await safeFile(target, 'visual-qa/' + item.name);
      await atomicWrite(dest, await readFile(path.join(dir, item.name)));
    }
  }
  await publishProof(source, target, manifest);
}

async function binaryDigest(root) {
  const dir = await safeFile(root, 'Binaries');
  return await info(dir) ? (await buildInputManifest(dir)).digest : null;
}

async function prepare(ctx, previous, ready) {
  const { worktreePath, stageDir, manifest, metadata, environment } = ctx;
  const mounts = await resolveEffectiveExternalAssets({ manifest });
  const links = await syncExternalAssetJunctions(worktreePath, stageDir, mounts);
  const paths = [...links.skipResolvedPaths].map(file => path.relative(worktreePath, file));
  const proof = manifest?.runtimeProof?.report;
  const excludes = { excludeTopDirs: excluded, excludePaths: proof ? [...paths, proof] : [...paths] };
  const inputs = await buildInputManifest(worktreePath, excludes);
  ctx.unchanged = async () => inputs.digest === (await buildInputManifest(worktreePath, excludes)).digest;
  const prev = ready && await load(path.join(metadata, 'inputs.json'));
  const valid = prev && previous && prev.binaries === await binaryDigest(stageDir).catch(() => false);
  const invalidation = classifyInvalidation(valid ? prev : null, inputs, previous, environment);
  const preserveDirs = invalidation.kind.endsWith('_rebuild') ? ['DerivedDataCache'] : caches;
  for (const name of preserveDirs) await safeFile(stageDir, name);
  // Sweep old links before remounting, including links left by a crashed process.
  await syncWorkspaceDifferential({ sourceRoot: worktreePath, stageWorkspace: stageDir,
    prevManifest: prev, nextManifest: inputs, preserveDirs });
  await remount(ctx, links, paths, mounts);
  return { inputs, invalidation };
}

async function remount(ctx, links, paths, mounts) {
  const { stageDir, worktreePath } = ctx;
  ctx.paths = paths;
  await links.remount();
  const modules = path.join(worktreePath, 'node_modules');
  if (await info(modules)) {
    await symlink(modules, path.join(stageDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    paths.push('node_modules');
  }
  for (const name of paths) {
    const dest = path.join(stageDir, name);
    if (!(await info(dest))?.isSymbolicLink()) throw Error('Missing asset mount: ' + name);
    const declared = mounts.find(item => path.normalize(item.mount) === name);
    const expected = await realpath(declared?.source ?? path.join(worktreePath, name));
    if (path.relative(expected, await realpath(dest))) throw Error('Asset target mismatch: ' + name);
  }
}

async function unmount({ paths = [], stageDir }) {
  for (const name of paths) {
    const parent = path.dirname(name);
    if (parent !== '.') await safeFile(stageDir, parent);
    const file = path.join(stageDir, name);
    if ((await info(file))?.isSymbolicLink()) await unlink(file);
  }
}

async function execute(ctx, previous) {
  const { metadata, signal, stageDir, worktreePath, manifest, fn, environment } = ctx;
  const executionId = randomUUID();
  const executionDir = await safeFile(path.dirname(metadata), 'executions/' + executionId);
  const stateFile = path.join(metadata, 'state.json');
  const state = state => save(stateFile, { state, executionId });
  try {
    const ready = (await load(stateFile))?.state === 'READY';
    await state('SYNCING');
    await mkdir(executionDir, { recursive: true });
    const { inputs, invalidation } = await prepare(ctx, previous, ready);
    signal?.throwIfAborted();
    await state('BUILDING');
    let verification;
    const verifying = () => verification ??= state('VERIFYING');
    const result = await fn({ stageDir, invalidation, executionId, executionDir, verifying,
      unchanged: ctx.unchanged, contested: ctx.contested, publish: async () => {
        await publish(stageDir, worktreePath, manifest);
        ctx.published = true;
      } });
    await verifying();
    signal?.throwIfAborted();
    await unmount(ctx);
    await state('PUBLISHING');
    if (!ctx.published) await publish(stageDir, worktreePath, manifest);
    await save(path.join(metadata, 'inputs.json'), { ...inputs, binaries: await binaryDigest(stageDir) });
    await save(path.join(metadata, 'environment.json'), environment);
    signal?.throwIfAborted();
    await state(result?.ok === false ? 'DIRTY' : 'READY');
    return result;
  } catch (error) {
    await state('DIRTY');
    await unmount(ctx);
    throw error;
  }
}

export async function withPersistentVerifyStage(options) {
  const { worktreePath, projectKey = await identity(worktreePath), signal,
    cacheRoot = process.env.TASKFLOW_BUILD_CACHE_DIR || path.join(os.tmpdir(), 'taskflow-verify-stages') } = options;
  const root = path.resolve(cacheRoot, 'stage-' + hash(projectKey).slice(0, 12));
  if (!path.relative(worktreePath, root).startsWith('..' + path.sep) &&
      !path.isAbsolute(path.relative(worktreePath, root))) throw Error('Cache inside source');
  await mkdir(cacheRoot, { recursive: true });
  await safeFile(cacheRoot, path.basename(root) + '/lock');
  const metadata = await safeFile(cacheRoot, path.basename(root) + '/metadata');
  const lease = await acquireVerifyStageLock({ stageDir: root, signal });
  try {
    const previous = await load(path.join(metadata, 'environment.json'));
    if (previous && previous.projectKey !== projectKey) throw Error('Stage identity mismatch');
    const stageDir = await safeFile(root, 'workspace');
    await mkdir(stageDir, { recursive: true });
    const fingerprint = options.envFingerprint ?? detectUnrealToolchain({ projectRoot: worktreePath });
    const environment = { projectKey, fingerprint: JSON.parse(JSON.stringify(fingerprint)) };
    if (!previous) await save(path.join(metadata, 'environment.json'), environment);
    const contested = () => lease.queued() || existsSync(path.join(root, 'lock', 'yield-' + lease.leaseId));
    return await execute({ ...options, stageDir, metadata, environment, contested }, previous);
  } finally { await lease.release(); }
}

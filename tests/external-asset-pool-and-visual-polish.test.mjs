import test from 'node:test';
import { applyVisualPolishReview } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { resolveAutoReworkBudgets, reviewRetryTarget } from '../lib/agentic/workflow/brownfield-runner.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_EXTERNAL_ASSETS_MOUNT as mount, detectDefaultExternalAssetPool, mountExternalAssets,
  normalizeExternalAssetsConfig, resolveEffectiveExternalAssets, scanExternalAssetCatalog,
  formatExternalAssetCatalogPrompt, syncExternalAssetJunctions,
} from '../lib/runtime/external-asset-pool.mjs';
import { normalizeProjectManifest } from '../lib/runtime/project-manifest.mjs';
import { includeSource } from '../lib/runtime/git-snapshot.mjs';
import { provisionWorktree, removeWorktree, resolveInsideWorktree, rewindToCheckpoint } from '../lib/runtime/git-worktree.mjs';
import { evaluateVisualPolishGate } from '../lib/agentic/workflow/visual-qa-loop.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const source = path.join(dir, 'library');
  const root = path.join(dir, 'repo');
  await Promise.all([mkdir(root), mkdir(source)]);
  const add = async name => {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), 'asset');
  };
  return { dir, root, source, add, mounts: [{ source, mount, readOnly: true }] };
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

test('normal repository and linked worktree ignore real links idempotently', async t => {
  const { root, dir, mounts, source, add } = await fixture(t);
  await add('Manny.uasset');
  git(root, 'init', '-q');
  const linked = path.join(dir, 'linked tree');
  git(root, 'worktree', 'add', '--orphan', '-b', 'probe', linked);
  for (const workspace of [linked, root]) {
    const target = path.join(workspace, mount);
    assert.equal((await mountExternalAssets(workspace, mounts)).mounted.length, 1);
    const before = await lstat(target);
    assert.ok(before.isSymbolicLink());
    await mountExternalAssets(workspace, mounts);
    assert.equal((await lstat(target)).ino, before.ino);
    assert.equal(await realpath(target), await realpath(source));
    assert.throws(() => resolveInsideWorktree(workspace, mount + '/new.uasset'));
    assert.equal(git(workspace, 'status', '--porcelain'), '');
  }
  const rules = await readFile(path.join(root, '.git/info/exclude'), 'utf8');
  assert.equal(rules.split('\n').filter(line => line.endsWith(mount + '/')).length, 1);
});

test('protect occupied targets and linked ancestors, replace stale links', async t => {
  const { root, source, mounts, dir } = await fixture(t);
  const target = path.join(root, mount);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, 'keep'), 'original');
  assert.equal((await mountExternalAssets(root, mounts)).skipped[0].status, 'existing_dir');
  assert.equal(await readFile(path.join(target, 'keep'), 'utf8'), 'original');
  const link = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(path.join(dir, 'missing'), path.join(root, 'old'), link);
  await mountExternalAssets(root, [{ source, mount: 'old' }]);
  assert.equal(await realpath(path.join(root, 'old')), await realpath(source));
  assert.equal((await mountExternalAssets(root, [{ source, mount: 'old/nested' }])).mounted.length, 0);
  await assert.rejects(lstat(path.join(source, 'nested')), { code: 'ENOENT' });
});

test('engine discovery needs assets and respects explicit manifests', async t => {
  const { source, add, mounts } = await fixture(t);
  const env = { TASKFLOW_EXTERNAL_ASSETS_DIR: source };
  await add('README.md');
  await mkdir(path.join(source, 'empty'));
  assert.deepEqual(await detectDefaultExternalAssetPool({ env }), []);
  await add('nested/model.glb');
  assert.deepEqual(await resolveEffectiveExternalAssets({ env }), []);
  assert.deepEqual(await resolveEffectiveExternalAssets({ env, repositoryProfile: { engine: 'unreal' } }), mounts);
  const explicit = [{ ...mounts[0], mount: 'Assets/Art' }];
  assert.deepEqual(await resolveEffectiveExternalAssets({ env, manifest: { externalAssets: explicit, archetype: 'unreal-game' } }), explicit);
});

test('catalog paths, categories, exclusions, depth and byte budget', async t => {
  const { root, mounts, add } = await fixture(t);
  await mountExternalAssets(root, mounts);
  for (const file of ['GASP/BP_SandboxCharacter.uasset', 'CitySample/SM_Car.uasset', 'CitySample/Tower.umap',
    'Megascans/MI_Brick.uasset', 'T_Normal.png', 'Bench.fbx', 'mesh.glb', 'Saved/hidden.obj', '.git/hide.jpg']) await add(file);
  const catalog = await scanExternalAssetCatalog(root, mounts);
  assert.equal(catalog.totalAssets, 7);
  const c = catalog.categories;
  assert.equal(c.charactersAndAnimations[0].ueAssetPath, '/Game/ExternalAssets/GASP/BP_SandboxCharacter');
  assert.equal(c.buildings[0].ueAssetPath, '/Game/ExternalAssets/CitySample/Tower');
  assert.equal(c.vehicles.length, 1);
  assert.equal(c.materialsAndTextures.length, 2);
  assert.equal(c.vegetationAndProps.length, 1);
  assert.equal(c.other.length, 1);
  assert.equal((await scanExternalAssetCatalog(root, mounts, { maxEntries: 2 })).truncated, true);
  assert.equal((await scanExternalAssetCatalog(root, mounts, { maxDepth: 0 })).totalAssets, 3);
  const prompt = formatExternalAssetCatalogPrompt(catalog);
  assert.ok(prompt.includes(c.charactersAndAnimations[0].ueAssetPath));
  assert.match(prompt, /只读|read-only/iu);
  assert.equal(formatExternalAssetCatalogPrompt(null), '');
  c.other = Array.from({ length: 100 }, (_, i) => ({ path: '测试'.repeat(30) + i + '.fbx' }));
  assert.ok(Buffer.byteLength(formatExternalAssetCatalogPrompt(catalog)) <= 4096);
});

test('probe skips configured and implicit links and observes live source changes', async t => {
  const { root, dir, source, mounts, add } = await fixture(t);
  const custom = [{ source, mount: 'Assets/Art' }];
  await mountExternalAssets(root, [...mounts, ...custom, { source, mount: 'ExternalAssets' }]);
  await add('file.obj');
  const probe = path.join(dir, 'probe');
  const { skipResolvedPaths, remount } = await syncExternalAssetJunctions(root, probe, custom);
  assert.equal(skipResolvedPaths.size, 3);
  await cp(root, probe, { recursive: true, dereference: true, filter: src => !skipResolvedPaths.has(path.resolve(src)) });
  await assert.rejects(lstat(path.join(probe, mount)), { code: 'ENOENT' });
  const start = performance.now();
  await remount();
  t.diagnostic('3 junctions remounted in ' + (performance.now() - start).toFixed(2) + ' ms');
  await add('later.obj');
  for (const rel of [mount, 'ExternalAssets', 'Assets/Art']) {
    assert.ok((await lstat(path.join(probe, rel))).isSymbolicLink());
    assert.equal(await readFile(path.join(probe, rel, 'later.obj'), 'utf8'), 'asset');
  }
});

test('a real ExternalAssets container retains local files and remounts its child junction', async t => {
  const { root, source, dir } = await fixture(t);
  const probe = path.join(dir, 'nested-probe');
  await mountExternalAssets(root, [{ source, mount: mount + '/Library' }]);
  await writeFile(path.join(root, mount, 'keep'), 'local');
  const links = await syncExternalAssetJunctions(root, probe);
  assert.ok(links.skipResolvedPaths.has(path.resolve(root, mount, 'Library')));
  await cp(root, probe, { recursive: true, filter: src => !links.skipResolvedPaths.has(path.resolve(src)) });
  await links.remount();
  assert.equal(await realpath(path.join(probe, mount, 'Library')), await realpath(source));
  assert.equal(await readFile(path.join(probe, mount, 'keep'), 'utf8'), 'local');
});

test('snapshot exclusions, manifest clamping, validation and round trip', () => {
  assert.equal(includeSource('Content/ExternalAssets/huge.uasset'), false);
  assert.equal(includeSource('Content/Map.umap'), true);
  const source = path.resolve('missing');
  for (const bad of ['', '/abs', 'D:\\dir', '../x', 'A\\..\\B', 'a/.git', '.taskflow/config', 'x\n*']) {
    assert.deepEqual(normalizeExternalAssetsConfig([{ mount: bad, source }]), []);
  }
  assert.deepEqual(normalizeExternalAssetsConfig([{ mount, source: 'relative' }]), []);
  const m = normalizeProjectManifest({ externalAssets: [{ mount, source }], visualPolish: {
    enabled: true, minPasses: 8, maxPasses: 10, targetStyle: ' day ', maxClippedWhiteRatio: 0, maxHyperSatRatio: 1,
  } });
  assert.deepEqual(m.externalAssets, [{ mount, source, readOnly: true }]);
  assert.deepEqual(m.visualPolish, { enabled: true, minPasses: 4, maxPasses: 5, targetStyle: 'day',
    forbidLightPollution: true, maxClippedWhiteRatio: 0.05, maxHyperSatRatio: 0.9 });
  assert.deepEqual(normalizeProjectManifest(m).visualPolish, m.visualPolish);
  assert.equal(normalizeProjectManifest({}).visualPolish.enabled, false);
});

test('review reroutes to coding and cannot count repeated reviews of one commit', () => {
  const visualPolish = { enabled: true, minPasses: 2, maxPasses: 3 };
  const ctx = { state: { onboarding: { manifest: { visualPolish } } }, graph: { maxReworkRounds: 1 }, run: {} };
  assert.equal(resolveAutoReworkBudgets(ctx).postCoding, 3);
  assert.equal(resolveAutoReworkBudgets({ ...ctx, run: { enableAutoRework: false } }).postCoding, 0);
  assert.equal(resolveAutoReworkBudgets({ ...ctx, graph: { failFast: true } }).postCoding, 0);
  const review = (commit, clippedWhiteRatio = 0.18) => {
    const output = { verdict: 'pass', routing: 'accepted', openBlockingIssues: 0 };
    applyVisualPolishReview(ctx, output, { screenshots: [{ path: 'scene.png', clippedWhiteRatio }] }, commit);
    return output;
  };
  for (const commit of ['a', 'a']) {
    const output = review(commit);
    assert.equal(reviewRetryTarget(output), 'coding');
    assert.equal(output.openBlockingIssues, 1);
    assert.match(output.blockingCodeDefects[0].detail, /PBR/u);
    assert.equal(ctx.state.visualPolishState.completedPasses, 1);
  }
  assert.equal(review('b', 0.5).verdict, 'fail');
  assert.equal(ctx.state.visualPolishState.completedPasses, 1);
  assert.equal(review('c').verdict, 'pass');
  assert.equal(review('c').verdict, 'pass');
  assert.equal(ctx.state.visualPolishState.completedPasses, 2);
  ctx.polishReworkAvailable = false;
  delete ctx.state.visualPolishState;
  assert.equal(review('d').verdict, 'pass');
  assert.equal(review('e', 0.6).verdict, 'fail');
});

test('objective defects stay blocking, optional polish is bounded and only follows passes', () => {
  const evidence = { screenshots: [{ path: 'scene.png', clippedWhiteRatio: 0.19, hyperSatRatio: 0.23 }] };
  const polishConfig = { enabled: true, minPasses: 4, maxPasses: 2 };
  const result = evaluateVisualPolishGate(evidence, { polishConfig });
  assert.equal(result.blockingDefects.length, 2);
  assert.match(result.blockingDefects.join(' '), /过曝.*光污染/u);
  assert.equal(result.requestPolishPass, false);
  assert.equal(evaluateVisualPolishGate(evidence).blockingDefects.length, 0);
  assert.equal(evaluateVisualPolishGate(null, { polishConfig }).requestPolishPass, false);
  polishConfig.forbidLightPollution = false;
  const first = evaluateVisualPolishGate(evidence, { polishConfig });
  assert.ok(first.requestPolishPass && first.polishFeedback);
  assert.equal(first.nextCompletedPasses, 1);
  assert.equal(evaluateVisualPolishGate(evidence, { polishConfig, completedPasses: 1 }).requestPolishPass, false);
  assert.equal(evaluateVisualPolishGate(evidence, { polishConfig, reviewVerdict: 'fail' }).requestPolishPass, false);
  assert.equal(evaluateVisualPolishGate(evidence, { polishConfig: { ...polishConfig, minPasses: 99, maxPasses: 99 }, completedPasses: 4 }).requestPolishPass, false);
});

test('supervisor can accept soft polish but hard light thresholds always block release',()=>{
  const ctx={run:{dispatchPolicy:'supervisor-v1'},state:{onboarding:{manifest:{visualPolish:{enabled:true,minPasses:3,maxPasses:3}}}}};
  const review={verdict:'pass'};
  applyVisualPolishReview(ctx,review,{screenshots:[{path:'scene.png',clippedWhiteRatio:0}]},'h1');
  assert.equal(review.verdict,'pass');
  assert.ok(ctx.state.polishAdvice);
  applyVisualPolishReview(ctx,review,{screenshots:[{path:'scene.png',hyperSatRatio:0.6}]},'h2');
  assert.equal(review.verdict,'fail');
  assert.equal(review.routing,'rework_code');
});

test('removeWorktree and rewindToCheckpoint unlink nested junctions and never delete external source files', async t => {
  const f = await fixture(t);
  await f.add('GASP/GM_Sandbox.uasset');
  await f.add('Megascans/Curb.fbx');
  await writeFile(path.join(f.root, 'README.md'), 'init\n');
  git(f.root, 'init', '-b', 'main');
  git(f.root, 'config', 'user.email', 'test@example.invalid');
  git(f.root, 'config', 'user.name', 'Test');
  git(f.root, 'add', '.');
  git(f.root, 'commit', '-m', 'init');
  const head = git(f.root, 'rev-parse', 'HEAD');
  const wtRoot = path.join(f.dir, 'worktrees');
  const wt = await provisionWorktree({ repoPath: f.root, worktreesRoot: wtRoot, runId: 'junc-safe', baseCommit: head });
  const mounts = [
    { source: path.join(f.source, 'GASP'), mount: 'Content/Blueprints', readOnly: true },
    { source: path.join(f.source, 'Megascans'), mount: 'Content/ExternalAssets/Megascans/Curbs', readOnly: true },
  ];
  await mountExternalAssets(wt.worktreePath, mounts);
  await rewindToCheckpoint({ worktreePath: wt.worktreePath, runId: 'junc-safe', targetCommitSha: head });
  assert.equal(await readFile(path.join(f.source, 'GASP', 'GM_Sandbox.uasset'), 'utf8'), 'asset');
  assert.equal(await readFile(path.join(f.source, 'Megascans', 'Curb.fbx'), 'utf8'), 'asset');
  await mountExternalAssets(wt.worktreePath, mounts);
  await removeWorktree({ repoPath: f.root, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName });
  assert.equal(await readFile(path.join(f.source, 'GASP', 'GM_Sandbox.uasset'), 'utf8'), 'asset');
  assert.equal(await readFile(path.join(f.source, 'Megascans', 'Curb.fbx'), 'utf8'), 'asset');
});

test('scanExternalAssetCatalog balances root files, multiple mounts, HDRI kits, and prompt byte budget across categories', async t => {
  const f = await fixture(t);
  const secondSource = path.join(f.dir, 'library2');
  await mkdir(secondSource, { recursive: true });
  const add2 = async name => {
    await mkdir(path.dirname(path.join(secondSource, name)), { recursive: true });
    await writeFile(path.join(secondSource, name), 'asset');
  };
  await f.add('root_hero_prop.fbx');
  for (let i = 0; i < 79; i++) await f.add(`Animations/VeryLongLocomotionDirectoryName/clip_sequence_${String(i).padStart(2, '0')}.fbx`);
  await f.add('Buildings/ModernCity/tower.fbx');
  await f.add('Characters/SwatOperator/swat.fbx');
  await f.add('HDRI/night_sky_2k.hdr');
  await f.add('HDRI/shanghai_bund_2k.exr');
  await f.add('SkyDomes/sunset_a.exr');
  await f.add('SkyDomes/sunset_b.hdr');
  await f.add('BrokenTexturesOnly/wall_diff.png');
  await f.add('BrokenTexturesOnly/wall_norm.png');
  await f.add('Weapons/AK47/rifle.fbx');
  await add2('Vehicles/Interceptor/police_car.fbx');

  const mounts = [
    { source: f.source, mount: 'Assets/ExternalAssets/Realistic', readOnly: true },
    { source: secondSource, mount: 'Assets/ExternalAssets/ExtraVehicles', readOnly: true },
  ];
  const catalog = await scanExternalAssetCatalog(f.root, mounts, { maxEntries: 30 });
  assert.equal(catalog.truncated, true);
  assert.ok(catalog.categories.vegetationAndProps.some(e => e.path.endsWith('root_hero_prop.fbx')));
  assert.ok(catalog.categories.buildings.some(e => e.path.endsWith('tower.fbx')));
  assert.ok(catalog.categories.charactersAndAnimations.some(e => e.path.endsWith('swat.fbx')));
  assert.ok(catalog.categories.hdriAndLighting.some(e => e.path.endsWith('night_sky_2k.hdr')));
  assert.ok(catalog.categories.weapons.some(e => e.path.endsWith('rifle.fbx')));
  assert.ok(catalog.categories.vehicles.some(e => e.path.endsWith('police_car.fbx')));

  // Pure .hdr/.exr folders must NOT be flagged as incomplete kits, while non-HDRI texture-only folders still are
  const fullCatalog = await scanExternalAssetCatalog(f.root, mounts, { maxEntries: 200 });
  assert.equal(fullCatalog.incompleteKits.some(k => /HDRI|SkyDomes/iu.test(k.path)), false);
  assert.equal(fullCatalog.incompleteKits.some(k => /BrokenTexturesOnly/iu.test(k.path)), true);

  // Prompt formatting must round-robin across categories so long animation lists cannot starve weapons/buildings/HDRI
  const prompt = formatExternalAssetCatalogPrompt(fullCatalog);
  assert.ok(Buffer.byteLength(prompt) <= 4096);
  assert.match(prompt, /- weapons:.*rifle\.fbx/u);
  assert.match(prompt, /- buildings:.*tower\.fbx/u);
  assert.match(prompt, /- hdriAndLighting:.*(?:night_sky_2k\.hdr|shanghai_bund_2k\.exr|sunset_)/u);
  assert.match(prompt, /- vehicles:.*police_car\.fbx/u);
});

test('withNativeCopy mounts manifest externalAssets into sandbox even when source worktree lacks junction', async t => {
  const { withNativeCopy } = await import('../desktop/cli/native-workspace.mjs');
  const f = await fixture(t);
  await f.add('Characters/SwatOperator/swat.fbx');
  await mkdir(path.join(f.root, '.taskflow'), { recursive: true });
  await writeFile(path.join(f.root, '.taskflow', 'project.json'), JSON.stringify({
    archetype: 'unity-game',
    externalAssets: [{ mount: 'Assets/ExternalAssets/Realistic', source: f.source, readOnly: true }],
  }));
  await mkdir(path.join(f.root, 'Assets'), { recursive: true });
  await writeFile(path.join(f.root, 'Assets', 'Init.cs'), 'class Init {}\n');
  let sawMountedAsset = false;
  const out = await withNativeCopy(
    { workspace: f.root, canWrite: p => p === 'Assets/Init.cs' },
    new AbortController().signal,
    async cwd => {
      const content = await readFile(path.join(cwd, 'Assets/ExternalAssets/Realistic/Characters/SwatOperator/swat.fbx'), 'utf8');
      sawMountedAsset = content === 'asset';
      await writeFile(path.join(cwd, 'Assets', 'Init.cs'), 'class Init { int v = 1; }\n');
      return { text: 'done' };
    },
  );
  assert.equal(sawMountedAsset, true);
  assert.equal(out.changes.length, 1);
  assert.equal(out.changes[0].path, 'Assets/Init.cs');
});

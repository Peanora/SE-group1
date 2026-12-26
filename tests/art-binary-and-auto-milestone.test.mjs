import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isAllowedBinaryAssetPath,
  matchesBinaryAssetMagic,
  synthesizeProceduralPng,
  validateBinaryAssetBuffer,
} from '../lib/runtime/binary-assets.mjs';
import {
  applyChangeSetAtomically,
  buildWorkspaceChangeSet,
  sha256Buffer,
} from '../lib/runtime/workspace-change-set.mjs';
import { collectChanges } from '../desktop/cli/native-workspace.mjs';
import {
  deriveVisualAssetManifest,
  formatGeneratedAssetsPromptBlock,
  runArtAssetPipeline,
  shouldGenerateVisualAssets,
} from '../lib/agentic/workflow/art-asset-pipeline.mjs';
import { select3dCatalogEntries } from '../lib/agentic/workflow/asset-catalog-3d.mjs';
import {
  assessAutoMilestonePolicy,
  buildAutoMilestonePlanningPromptNote,
  partitionTasksIntoMilestones,
} from '../lib/agentic/workflow/auto-milestone.mjs';
import {
  inspectUnityExperienceSignals,
  unityReviewRisks,
} from '../lib/agentic/workflow/unity-diagnostics.mjs';

test('binary-assets validates real PNG magic bytes and blocks spoofed or executable payloads', () => {
  const realPng = synthesizeProceduralPng('road_asphalt', 64, 64, 'test-road');
  assert.equal(isAllowedBinaryAssetPath('Assets/Art/Generated/road.png'), true);
  assert.equal(isAllowedBinaryAssetPath('Assets/Art/Generated/payload.exe'), false);
  assert.equal(matchesBinaryAssetMagic('Assets/Art/Generated/road.png', realPng), true);
  assert.equal(validateBinaryAssetBuffer('Assets/Art/Generated/road.png', realPng), true);

  assert.throws(
    () => validateBinaryAssetBuffer('Assets/Art/Generated/fake.png', Buffer.from('MZ\x90\x00not-a-png')),
    err => err?.code === 'invalid_binary_asset_magic',
  );
  assert.throws(
    () => validateBinaryAssetBuffer('Assets/Art/Generated/evil.exe', Buffer.from('MZ\x90\x00\x03\x00')),
    err => err?.code === 'non_utf8_change',
  );
  assert.throws(
    () => validateBinaryAssetBuffer('Assets/Art/Generated/big.png', realPng, 16),
    err => err?.code === 'binary_asset_too_large',
  );
});

test('workspace-change-set and native-workspace allow controlled binary media only when explicitly enabled', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-bin-asset-'));
  try {
    const png = synthesizeProceduralPng('neon_billboard', 64, 64, 'neon-1');
    const rel = 'Assets/Art/Generated/neon.png';
    const abs = path.join(tmp, 'exec', rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, png);

    const beforeIndex = new Map();
    const afterIndex = new Map([[rel, { hash: sha256Buffer(png), size: png.length, absolutePath: abs }]]);
    const canWrite = p => p === rel;

    // Default remains fail-closed UTF-8 only
    await assert.rejects(
      () => buildWorkspaceChangeSet({ baselineIndex: beforeIndex, afterIndex, canWrite }),
      err => err?.code === 'non_utf8_change',
    );
    assert.throws(
      () => collectChanges(new Map(), new Map([[rel, png]]), canWrite),
      /只导入 UTF-8 文本/u,
    );

    // Explicit binary asset opt-in succeeds and applies byte-exact PNG atomically
    const changeSet = await buildWorkspaceChangeSet({
      baselineIndex: beforeIndex,
      afterIndex,
      canWrite,
      allowBinaryAssets: true,
    });
    assert.equal(changeSet.operations.length, 1);
    assert.equal(changeSet.operations[0].encoding, 'base64');

    const wtDir = path.join(tmp, 'wt');
    await mkdir(wtDir, { recursive: true });
    await applyChangeSetAtomically(wtDir, changeSet.operations, { canWrite });
    const written = await readFile(path.join(wtDir, rel));
    assert.equal(written.equals(png), true);

    const legacyChanges = collectChanges(new Map(), new Map([[rel, png]]), canWrite, { allowBinaryAssets: true });
    assert.equal(legacyChanges.length, 1);
    assert.equal(legacyChanges[0].encoding, 'base64');
    assert.equal(Buffer.from(legacyChanges[0].contentBase64, 'base64').equals(png), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('art-asset-pipeline uses native image-gen output when available and falls back cleanly on partial 503', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-art-pipe-'));
  try {
    const profile = { engine: 'unity', productKind: 'interactive_game' };
    const reqs = '做一个类似 GTA 的小型 3D 开放世界城市沙盒，包含霓虹街道、载具与警匪通缉。';
    assert.equal(shouldGenerateVisualAssets({ requirements: reqs, repositoryProfile: profile }), true);

    const manifest = deriveVisualAssetManifest({ requirements: reqs, repositoryProfile: profile });
    assert.ok(manifest.length >= 6);

    const nativePng = synthesizeProceduralPng('road_asphalt', 128, 128, 'native-hit');
    const mockLlm = {
      nativeAgent: true,
      async chat(opts) {
        assert.equal(opts.nativeTask.allowBinaryAssets, true);
        return {
          content: 'Generated 1 asset; remaining hit HTTP 503 UNAVAILABLE',
          changes: [{ path: manifest[0].path, encoding: 'base64', contentBase64: nativePng.toString('base64') }],
          receipt: { role: 'coding', purpose: 'art_asset_generation', inputTokens: 1200, outputTokens: 200 },
        };
      },
    };

    const receipts = [];
    const fakeGlb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(32, 1)]);
    const result = await runArtAssetPipeline({
      llm: mockLlm,
      worktreePath: tmp,
      requirements: reqs,
      repositoryProfile: profile,
      spec: null,
      receipts,
      modelCacheDir: path.join(tmp, 'cache-3d'),
      modelFetchImpl: async () => new Response(fakeGlb, { status: 200 }),
    });

    assert.equal(result.nativeCount, 1);
    assert.equal(result.fallbackCount, manifest.length - 1);
    assert.equal(receipts.length, 1);
    for (const item of manifest) {
      const buf = await readFile(path.join(tmp, item.path));
      assert.equal(matchesBinaryAssetMagic(item.path, buf), true);
    }
    const promptBlock = formatGeneratedAssetsPromptBlock(result, profile);
    assert.match(promptBlock, /road_asphalt_neon\.png/u);
    assert.match(promptBlock, /Texture2D\.LoadImage/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('unity-diagnostics flags Unity 6 DisableSceneReload bootstrap missing AfterSceneLoad', () => {
  const brokenBootstrap = {
    path: 'Assets/Scripts/Runtime/GameBootstrap.cs',
    content: `
      using UnityEngine;
      using UnityEngine.SceneManagement;
      public static class GameBootstrap {
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
        private static void Register() { SceneManager.sceneLoaded += OnLoaded; }
        private static void OnLoaded(Scene s, LoadSceneMode m) {}
      }
    `,
  };
  const risks = inspectUnityExperienceSignals([brokenBootstrap], null);
  assert.ok(risks.some(r => r.code === 'missing_after_scene_load_bootstrap'));
  assert.match(unityReviewRisks([brokenBootstrap]), /DisableSceneReload/u);

  const fixedBootstrap = {
    ...brokenBootstrap,
    content: brokenBootstrap.content + '\n[RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)] private static void Ensure() {}',
  };
  const fixedRisks = inspectUnityExperienceSignals([fixedBootstrap], null);
  assert.equal(fixedRisks.some(r => r.code === 'missing_after_scene_load_bootstrap'), false);
  assert.doesNotMatch(unityReviewRisks([fixedBootstrap]), /DisableSceneReload/u);
});

test('auto-milestone detects large open-world projects and partitions explicit or balanced milestones safely', () => {
  const smallPolicy = assessAutoMilestonePolicy({ requirements: '修复登录按钮样式偏移', repositoryProfile: { productKind: 'web_app' } });
  assert.equal(smallPolicy.enabled, false);

  const gtaPolicy = assessAutoMilestonePolicy({
    requirements: '一次性跑完一个类似 GTA 的小型开放世界游戏，包含街区、载具、行人、警匪通缉与昼夜任务系统。',
    repositoryProfile: { engine: 'unity', productKind: 'interactive_game' },
  });
  assert.equal(gtaPolicy.enabled, true);
  assert.equal(gtaPolicy.deferIntermediateVerify, true);
  assert.equal(gtaPolicy.maxMilestones, 8);
  assert.equal(gtaPolicy.maxTasksTotal, 32);
  assert.equal(gtaPolicy.recommendedInputTokenBudget, null);
  assert.equal(gtaPolicy.maxWritePathsPerTask, 12);
  assert.match(buildAutoMilestonePlanningPromptNote(gtaPolicy), /AUTO-MILESTONE MODE/u);

  const explicitTasks = [
    { id: 'TASK-001', milestone: 'M1', dependsOn: [] },
    { id: 'TASK-002', milestone: 'M1', dependsOn: ['TASK-001'] },
    { id: 'TASK-003', milestone: 'M2', dependsOn: ['TASK-001'] },
    { id: 'TASK-004', milestone: 'M2', dependsOn: ['TASK-002', 'TASK-003'] },
    { id: 'TASK-005', milestone: 'M3', dependsOn: ['TASK-004'] },
  ];
  const groups = partitionTasksIntoMilestones(explicitTasks, gtaPolicy);
  assert.deepEqual(groups.map(g => g.id), ['M1', 'M2', 'M3']);
  assert.deepEqual(groups.map(g => g.tasks.map(t => t.id)), [['TASK-001', 'TASK-002'], ['TASK-003', 'TASK-004'], ['TASK-005']]);

  // Balanced fallback when untagged large DAG (>= 7 tasks across 4 layers)
  const untagged = [
    { id: 'TASK-001', dependsOn: [] },
    { id: 'TASK-002', dependsOn: ['TASK-001'] },
    { id: 'TASK-003', dependsOn: ['TASK-001'] },
    { id: 'TASK-004', dependsOn: ['TASK-002'] },
    { id: 'TASK-005', dependsOn: ['TASK-003'] },
    { id: 'TASK-006', dependsOn: ['TASK-004', 'TASK-005'] },
    { id: 'TASK-007', dependsOn: ['TASK-004'] },
    { id: 'TASK-008', dependsOn: ['TASK-006', 'TASK-007'] },
    { id: 'TASK-009', dependsOn: ['TASK-008'] },
    { id: 'TASK-010', dependsOn: ['TASK-009'] },
  ];
  const balanced = partitionTasksIntoMilestones(untagged, gtaPolicy);
  assert.ok(balanced.length >= 2 && balanced.length <= 3);
  assert.equal(balanced.reduce((acc, m) => acc + m.tasks.length, 0), 10);
});

test('supervisor diagnose retries once when an assignment includes an out-of-card path and stays fail-closed on repeat', async () => {
  const { diagnose } = await import('../lib/agentic/workflow/supervisor-diagnosis.mjs');
  const cards = [
    { id: 'TASK-009', owner: 'VisualArtVfxLead', writePaths: ['Assets/Scripts/Visuals/NeonArtAssetGenerator.cs'] },
  ];
  const ctx = { state: { brownfield: { headCommitSha: '0'.repeat(40) } }, ac: new AbortController() };
  let calls = 0;
  const recovered = await diagnose(ctx, cards, 'Shader.Find stripping', async (_c, prompt) => {
    calls += 1;
    if (calls === 1) {
      return {
        action: 'repair',
        taskIds: ['TASK-009'],
        reason: 'fix shader stripping',
        assignments: [{ taskId: 'TASK-009', writePaths: ['ProjectSettings/GraphicsSettings.asset'] }],
      };
    }
    assert.match(prompt, /ProjectSettings\/GraphicsSettings\.asset/u);
    return {
      action: 'repair',
      taskIds: ['TASK-009'],
      reason: 'add editor preprocess script inside Visuals subfolder',
      assignments: [{ taskId: 'TASK-009', writePaths: ['Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs'] }],
    };
  });
  assert.equal(calls, 2);
  assert.deepEqual(recovered.selected[0].repairPaths, ['Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs']);

  // Still fail-closed if second attempt ALSO violates scope
  await assert.rejects(
    () => diagnose(ctx, cards, 'Shader.Find stripping', async () => ({
      action: 'repair',
      taskIds: ['TASK-009'],
      reason: 'still out of card',
      assignments: [{ taskId: 'TASK-009', writePaths: ['ProjectSettings/GraphicsSettings.asset'] }],
    })),
    /返工写入范围必须来自原卡/u,
  );
});

test('runAntigravity retries transient zero-turn startup EOF errors and succeeds on recovery', async () => {
  const { runAntigravity } = await import('../desktop/cli/antigravity.mjs');
  let attempts = 0;
  const out = await runAntigravity({
    launch: { command: 'agy', prefix: [] },
    cwd: process.cwd(),
    env: process.env,
    model: 'gemini-4-neon-medium',
    prompt: 'hello',
    native: true,
    readOnly: true,
    run: async (_cmd, _args, { onStdout }) => {
      attempts += 1;
      if (attempts === 1) {
        const line = JSON.stringify({
          event: 'result',
          result: { status: 'ERROR', response: '', error: 'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF', num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } },
        }) + '\n';
        onStdout(Buffer.from(line));
        return { exitCode: 1, terminationConfirmed: true, stopReason: null, truncated: false, stdout: line, stderr: 'EOF' };
      }
      const ok = JSON.stringify({ event: 'init', init: { permission_mode: 'proceed-in-sandbox' } }) + '\n'
        + JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK', num_turns: 1, usage: { input_tokens: 10, output_tokens: 2 } } }) + '\n';
      onStdout(Buffer.from(ok));
      return { exitCode: 0, terminationConfirmed: true, stopReason: null, truncated: false, stdout: ok, stderr: '' };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(out.text, 'OK');
});

test('asset-catalog-3d stages valid CC0 .glb models into Unity Resources and injects glTFast into Packages/manifest.json', async () => {
  const { assembleCc03dModels, format3dModelsPromptBlock, UNITY_GLTFAST_PACKAGE } = await import('../lib/agentic/workflow/asset-catalog-3d.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-cc0-3d-'));
  try {
    const wt = path.join(tmp, 'wt');
    const cache = path.join(tmp, 'cache');
    await mkdir(path.join(wt, 'Packages'), { recursive: true });
    await writeFile(path.join(wt, 'Packages', 'manifest.json'), JSON.stringify({ dependencies: { 'com.unity.test-framework': '1.4.5' } }, null, 2));
    const fakeGlb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(32, 1)]);
    const out = await assembleCc03dModels({
      worktreePath: wt,
      requirements: '做一个类似 GTA 的 3D 开放世界城市沙盒游戏',
      repositoryProfile: { engine: 'unity', productKind: 'interactive_game' },
      cacheDir: cache,
      fetchImpl: async () => new Response(fakeGlb, { status: 200 }),
    });
    assert.ok(out && out.report.stagedCount >= 20);
    assert.equal(out.manifestUpdated, true);
    const pkg = JSON.parse(await readFile(path.join(wt, 'Packages', 'manifest.json'), 'utf8'));
    assert.ok(pkg.dependencies[UNITY_GLTFAST_PACKAGE]);
    const prompt = format3dModelsPromptBlock(out, { engine: 'unity' });
    assert.match(prompt, /Art\/Models\/car_police/u);
    assert.match(prompt, /Resources\.Load<GameObject>/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('shouldAllowBinaryAssetsForStep enables controlled binary assets when allowedWritePaths explicitly lists approved media', async () => {
  const { shouldAllowBinaryAssetsForStep } = await import('../lib/agentic/brownfield.mjs');
  assert.equal(shouldAllowBinaryAssetsForStep({ allowedWritePaths: ['Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs'] }), false);
  assert.equal(shouldAllowBinaryAssetsForStep({
    allowedWritePaths: [
      'Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs',
      'Assets/Scripts/Visuals/Resources/Art/Generated/road_asphalt_neon.png',
    ],
  }), true);
  assert.equal(shouldAllowBinaryAssetsForStep({
    allowedWritePaths: ['Assets/Scripts/Visuals/Resources/Art/Generated/road_asphalt_neon.png'],
    allowBinaryAssets: false,
  }), false);
  assert.equal(shouldAllowBinaryAssetsForStep({ allowedWritePaths: ['Assets/Scripts/Evil.exe'] }), false);
});

test('classifyUnityCandidateError routes candidate file mutation to supervisor rework while keeping host failures non-retryable', async () => {
  const { classifyUnityCandidateError } = await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const mutated = classifyUnityCandidateError(new Error('Unity 验收期间文件已变化，证据无效。ProjectSettings/GraphicsSettings.asset'));
  assert.equal(mutated.code, undefined);
  assert.match(mutated.message, /InitializeOnLoad/u);

  const hostErr = classifyUnityCandidateError(new Error('候选 Unity 启动超时。'));
  assert.equal(hostErr.code, 'mcp_host_unavailable');
});

test('gatherEnforcedPaths preserves supervisor-approved writePaths from prior recoveryLog rounds', async () => {
  const { gatherEnforcedPaths } = await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const paths = gatherEnforcedPaths(
    {
      taskPlan: { tasks: [{ id: 'TASK-003', writePaths: ['Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs'] }] },
      recoveryLog: [
        {
          node: 'api_test',
          action: 'repair',
          assignments: [
            {
              id: 'TASK-003',
              writePaths: [
                'Assets/Scripts/Visuals/Resources/Shaders/StandaloneRetainedShaders.shadervariants',
                'Assets/Scripts/Visuals/Resources/Art/Generated/road_asphalt_neon.png',
              ],
            },
          ],
        },
      ],
    },
    { parallelSummary: { workers: [{ writePaths: ['Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs'] }] } },
  );
  assert.ok(paths.includes('Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs'));
  assert.ok(paths.includes('Assets/Scripts/Visuals/Resources/Shaders/StandaloneRetainedShaders.shadervariants'));
  assert.ok(paths.includes('Assets/Scripts/Visuals/Resources/Art/Generated/road_asphalt_neon.png'));
});

test('validateBrownfieldTestEvidence allows cross-Node-version viewing of already-released receipts on same OS/arch', async () => {
  const { validateBrownfieldTestEvidence } = await import('../lib/agentic/workflow/brownfield-verification.mjs');
  const commit = '2b1d88e6f5cc665aa5d15cc1e6287de2b21da79c';
  const tree = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const testResult = {
    ok: true,
    actualExecuted: true,
    exitCode: 0,
    command: 'node scripts/run-unity-tests.mjs',
    commitSha: commit,
    treeSha: tree,
    worktreeDirty: false,
    environment: { platform: process.platform, arch: process.arch, nodeVersion: 'v22.21.0', cwd: '/tmp/wt' },
  };
  const released = validateBrownfieldTestEvidence(testResult, {
    run: {
      worktreePath: '/tmp/wt',
      releaseReceipt: { verdict: 'passed', candidateCommit: commit },
    },
    bf: { headCommitSha: commit },
    expectedCommand: 'node scripts/run-unity-tests.mjs',
    currentEnvironment: { platform: process.platform, arch: process.arch, nodeVersion: 'v24.24.0', cwd: '/tmp/wt' },
  });
  assert.equal(released.ok, true, JSON.stringify(released.blockers));

  const unreleased = validateBrownfieldTestEvidence(testResult, {
    run: { worktreePath: '/tmp/wt' },
    bf: { headCommitSha: commit },
    expectedCommand: 'node scripts/run-unity-tests.mjs',
    currentEnvironment: { platform: process.platform, arch: process.arch, nodeVersion: 'v24.24.0', cwd: '/tmp/wt' },
  });
  assert.equal(unreleased.ok, false);
});

test('plain game requests scale by length or requirement count while small fixes stay lean', () => {
  const requirements = '做一个能在小镇里自由探索的三维游戏，玩家可以走路、跑步、骑车，沿着河边的小路寻找散落的贝壳，和路上的居民聊天，帮他们找回走失的小猫，天黑后可以回家休息，第二天再出门继续探索。';
  const repositoryProfile = { engine: 'unity', productKind: 'interactive_game' };
  assert.equal(assessAutoMilestonePolicy({ requirements, repositoryProfile }).enabled, true);
  assert.equal(assessAutoMilestonePolicy({ requirements: '做一个三维游戏', repositoryProfile: { engine: 'unreal' },
    spec: { requirements: ['走路', '骑车', '聊天'] } }).enabled, true);
  assert.deepEqual(assessAutoMilestonePolicy({ requirements: '修复登录按钮样式偏移', repositoryProfile: { productKind: 'web_app' } }),
    { enabled: false, maxMilestones: 1, maxTasksTotal: 12, maxWritePathsPerTask: 8, recommendedInputTokenBudget: null });
});

test('milestones preserve explicit tags and balance sixteen dependent tasks', () => {
  const tasks = Array.from({ length: 16 }, (_, i) => ({ id: 'T'+i, dependsOn: i ? ['T'+(i-1)] : [] }));
  const tagged = tasks.slice(0, 4).map((task, i) => ({ ...task, milestone: 'M'+(i+1) }));
  assert.deepEqual(partitionTasksIntoMilestones(tagged).map(m => m.id), ['M1','M2','M3','M4']);
  tagged[3].milestone = 'M12';
  assert.equal(partitionTasksIntoMilestones(tagged).at(-1).id, 'M12');
  const groups = partitionTasksIntoMilestones(tasks, { maxMilestones: 8 });
  assert.deepEqual(groups.map(m => m.tasks.length), [4,4,4,4]);
  assert.deepEqual(groups.flatMap(m => m.tasks), tasks);
});

test('mounted external realistic 3D assets skip Kenney cartoon GLB and procedural PNG fallback', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-real-repo-'));
  const wtDir = await mkdtemp(path.join(os.tmpdir(), 'tf-real-wt-'));
  const emptyRepoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-empty-ext-'));
  t.after(() => Promise.all([
    rm(repoDir, { recursive: true, force: true }),
    rm(wtDir, { recursive: true, force: true }),
    rm(emptyRepoDir, { recursive: true, force: true }),
  ]));
  const profile = { engine: 'unity', productKind: 'interactive_game' };
  const reqs = '构建 200m 霓虹街区、写实车辆与警匪通缉，使用 Assets/ExternalAssets/Realistic 写实素材。';

  // Empty ExternalAssets directory or .meta-only / empty subdir must NOT suppress asset generation on its own
  await mkdir(path.join(emptyRepoDir, 'Assets', 'ExternalAssets', 'EmptySub'), { recursive: true });
  await writeFile(path.join(emptyRepoDir, 'Assets', 'ExternalAssets', 'EmptySub.meta'), 'fileFormatVersion: 2\n');
  assert.equal(shouldGenerateVisualAssets({ requirements: '城市载具通缉', repositoryProfile: profile, repoPath: emptyRepoDir }), true);

  // Non-empty mounted directory with real 3D asset suppresses Kenney GLBs and automatic procedural art
  await mkdir(path.join(repoDir, 'Assets', 'ExternalAssets', 'Realistic', 'Characters'), { recursive: true });
  await writeFile(path.join(repoDir, 'Assets', 'ExternalAssets', 'Realistic', 'Characters', 'swat.fbx'), 'fbx');
  assert.deepEqual(select3dCatalogEntries({ requirements: reqs, repositoryProfile: profile, worktreePath: wtDir, repoPath: repoDir }), []);
  assert.equal(shouldGenerateVisualAssets({ requirements: reqs, repositoryProfile: profile, worktreePath: wtDir, repoPath: repoDir }), false);
  assert.deepEqual(select3dCatalogEntries({ requirements: '城市载具通缉', repositoryProfile: profile, externalAssets: [{ mount: 'Assets/ExternalAssets/Realistic', source: 'E:\\Assets' }] }), []);
  assert.deepEqual(select3dCatalogEntries({ requirements: '现代写实风格开放世界城市与载具', repositoryProfile: profile }), []);

  // Explicit spec.assetManifest still allows native generation, but skips procedural PNG fallback & Kenney GLBs when realistic external assets are mounted
  const explicitSpec = { assetManifest: [{ id: 'custom_hud_badge', path: 'Assets/Art/Generated/custom_hud_badge.png', width: 128, height: 128 }] };
  assert.equal(shouldGenerateVisualAssets({ requirements: reqs, repositoryProfile: profile, spec: explicitSpec, worktreePath: wtDir, repoPath: repoDir }), true);
  const failingLlm = { nativeAgent: true, async chat() { throw new Error('HTTP 503 UNAVAILABLE'); } };
  const artOut = await runArtAssetPipeline({
    llm: failingLlm,
    worktreePath: wtDir,
    repoPath: repoDir,
    requirements: reqs,
    repositoryProfile: profile,
    spec: explicitSpec,
    receipts: [],
  });
  assert.equal(artOut.nativeCount, 0);
  assert.equal(artOut.fallbackCount, 0);
  assert.equal(artOut.models3d, null);
  assert.deepEqual(artOut.generatedFiles, ['Assets/Art/Generated/asset-manifest.json']);
  assert.equal(formatGeneratedAssetsPromptBlock(artOut, profile), '');
});

test('prepareArtAssetsWorktree passes newly provisioned worktreePath (not null) on first run', async t => {
  const { execFileSync } = await import('node:child_process');
  const { prepareArtAssetsWorktree } = await import('../lib/agentic/workflow/auto-milestone.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-art-wt-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  const worktreesRoot = path.join(tmp, 'worktrees');
  await mkdir(repoDir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'qa@example.invalid');
  git('config', 'user.name', 'QA');
  await writeFile(path.join(repoDir, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-m', 'init');
  const sourceCommit = git('rev-parse', 'HEAD');
  const profile = { engine: 'web', productKind: 'interactive_game' };
  const spec = { assetManifest: [{ id: 'badge', path: 'public/assets/generated/badge.png', width: 64, height: 64 }] };
  const state = { repositoryProfile: profile, spec };
  const ctx = {
    state,
    graph: { targetRepoPath: repoDir, sourceCommit },
    worktreesRoot,
    runId: 'art-first-run',
    requirements: '做一个 2D 小游戏',
    ac: new AbortController(),
    receipts: [],
    tracer: { log() {}, registerArtifact() {} },
    resolveLlm: () => ({ nativeAgent: false }),
  };
  const prep = await prepareArtAssetsWorktree(ctx, { requirements: ctx.requirements }, null);
  assert.ok(prep.worktree && typeof prep.worktree.worktreePath === 'string' && prep.worktree.worktreePath.length > 0);
  assert.ok(prep.startPoint && prep.startPoint !== sourceCommit);
  const badgeBuf = await readFile(path.join(prep.worktree.worktreePath, 'public/assets/generated/badge.png'));
  assert.equal(matchesBinaryAssetMagic('badge.png', badgeBuf), true);
  assert.match(prep.assetPromptBlock, /badge\.png/u);
});

test('deferIntermediateVerify skips intermediate milestone tests and repairs earlier owners on final milestone failure', async t => {
  const { runAutoMilestoneTeam } = await import('../lib/agentic/workflow/auto-milestone.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-defer-ms-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const calls = [];
  const allTasks = [
    { id: 'TASK-001', milestone: 'M1', writePaths: ['Assets/Core.cs'] },
    { id: 'TASK-002', milestone: 'M2', writePaths: ['Assets/Player.cs'] },
    { id: 'TASK-003', milestone: 'M3', writePaths: ['Assets/FinalTests.cs'] },
  ];
  const state = { autoMilestone: { enabled: true, deferIntermediateVerify: true } };
  const ctx = {
    state,
    run: {},
    graph: { targetRepoPath: process.cwd() },
    tracer: { log() {}, registerArtifact() {} },
  };
  const result = await runAutoMilestoneTeam({
    ctx,
    common: { requirements: 'Unity incremental polish' },
    allTasks,
    initialWorktree: { worktreePath: tmp },
    runPass: async ({ milestone, tasks, skipFinalVerify, repairNote }) => {
      calls.push({ milestone: milestone.id, taskIds: tasks.map(x => x.id), skipFinalVerify, isRepair: Boolean(repairNote) });
      if (milestone.id === 'M3' && !repairNote) {
        return {
          ok: false,
          headCommitSha: 'sha-m3-fail',
          checkpoint: { commitSha: 'sha-m3-fail' },
          testResult: { ok: false, stderr: 'Assets/Core.cs(12,4): error CS0103' },
        };
      }
      return {
        ok: true,
        headCommitSha: `sha-${milestone.id}${repairNote ? '-fixed' : ''}`,
        checkpoint: { commitSha: `sha-${milestone.id}${repairNote ? '-fixed' : ''}` },
        testResult: skipFinalVerify ? { ok: true, skipped: true } : { ok: true },
      };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    { milestone: 'M1', taskIds: ['TASK-001'], skipFinalVerify: true, isRepair: false },
    { milestone: 'M2', taskIds: ['TASK-002'], skipFinalVerify: true, isRepair: false },
    { milestone: 'M3', taskIds: ['TASK-003'], skipFinalVerify: false, isRepair: false },
    { milestone: 'M3', taskIds: ['TASK-001'], skipFinalVerify: false, isRepair: true },
  ]);
  assert.equal(state.milestones[0].repositoryTestStatus, 'deferred');
  assert.equal(state.milestones[1].repositoryTestStatus, 'deferred');
  assert.equal(state.milestones[2].repositoryTestStatus, 'passed');
});

test('selectReworkTasks narrows to matched owner union even when a shared file has two owners', async () => {
  const { selectReworkTasks } = await import('../lib/agentic/workflow/auto-milestone.mjs');
  const tasks = [
    { id: 'TASK-001', writePaths: ['Assets/Coord.cs'] },
    { id: 'TASK-002', writePaths: ['Assets/Anim.cs'] },
    { id: 'TASK-003', writePaths: ['Assets/Car.cs'] },
    { id: 'TASK-007', writePaths: ['Assets/Coord.cs', 'Assets/Hud.cs'] },
    { id: 'TASK-008', writePaths: ['Assets/E2E.cs'] },
  ];
  const picked = selectReworkTasks(tasks, 'Assets/Car.cs:478 -> Assets/Coord.cs:1112 MissingReferenceException', 'deadbeef');
  assert.deepEqual(picked.map(t => t.id), ['TASK-001', 'TASK-003', 'TASK-007']);
});

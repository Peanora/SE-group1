import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeRgbaPng, matchesBinaryAssetMagic, validateBinaryAssetBuffer } from '../lib/runtime/binary-assets.mjs';
import { buildBlenderPbrAsset, detectLocalBlender, formatBlenderPromptBlock } from '../lib/runtime/blender-asset-pipeline.mjs';
import { generateTripo3dAsset, formatTripoPromptBlock } from '../lib/runtime/tripo-3d-provider.mjs';
import { withReadOnlyCopy } from '../desktop/cli/native-workspace.mjs';
import { execFileSync } from 'node:child_process';
import { bootstrapUnrealProject, buildUnrealVerifyArtifacts, detectLocalUnreal, detectUnrealProject, localUnrealServer, unrealIntent } from '../lib/runtime/unreal-adapter.mjs';
import { parseMcpNaturalLanguageIntent } from '../lib/integrations/mcp-nl-installer.mjs';
import { callMcpTool, probeMcpServer } from '../lib/integrations/mcp-client.mjs';
import { onboardProject } from '../lib/runtime/project-onboarder.mjs';
import { collectVisualQaEvidence, formatVisualQaReviewBlock, inspectPngVisualMetrics } from '../lib/agentic/workflow/visual-qa-loop.mjs';

test('binary-assets validates binary and ASCII FBX magic bytes alongside GLB', () => {
  const binFbx = Buffer.concat([Buffer.from('Kaydara FBX Binary  \0\x1a\0', 'binary'), Buffer.alloc(16, 1)]);
  assert.equal(matchesBinaryAssetMagic('Content/Art/Models/car.fbx', binFbx), true);
  assert.equal(validateBinaryAssetBuffer('Content/Art/Models/car.fbx', binFbx), true);
  const asciiFbx = Buffer.from('; FBX 7.4.0 project file\nFBXHeaderExtension: {}', 'utf8');
  assert.equal(matchesBinaryAssetMagic('car.fbx', asciiFbx), true);
  assert.equal(matchesBinaryAssetMagic('car.fbx', Buffer.from('MZ\x90\x00fake-exe')), false);
});

test('visual-qa-loop flags blank/black rendered PNGs and passes textured frames', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-vqa-'));
  try {
    const qaDir = path.join(tmp, 'visual-qa');
    await mkdir(qaDir, { recursive: true });
    const black = Buffer.alloc(32 * 32 * 4, 0);
    for (let i = 3; i < black.length; i += 4) black[i] = 255;
    await writeFile(path.join(qaDir, 'shot_black.png'), encodeRgbaPng(32, 32, black));

    const rich = Buffer.alloc(32 * 32 * 4, 255);
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const off = (y * 32 + x) * 4;
        rich[off] = (x * 8) & 255;
        rich[off + 1] = (y * 8) & 255;
        rich[off + 2] = ((x + y) * 4) & 255;
      }
    }
    const richPng = encodeRgbaPng(32, 32, rich);
    await writeFile(path.join(qaDir, 'shot_scene.png'), richPng);

    assert.equal(inspectPngVisualMetrics(richPng).isBlankOrUniform, false);
    const ev = await collectVisualQaEvidence(tmp);
    assert.equal(ev.screenshots.length, 2);
    assert.equal(ev.blankCount, 1);
    assert.equal(ev.ok, false);
    assert.match(ev.blockingIssues[0], /shot_black\.png/u);
    const block = formatVisualQaReviewBlock(ev, { engine: 'unreal', productKind: 'interactive_game' });
    assert.match(block, /shot_scene\.png/u);
    assert.match(block, /穿模/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('unreal-adapter detects intent, scaffolds dual ThirdPerson+Vehicle UE5 project, and onboardProject recognizes it', async () => {
  assert.equal(unrealIntent('用 UE5 做一个类似 GTA 的开放世界飙车游戏'), 'vehicle');
  assert.equal(unrealIntent('做一个虚幻5第三人称动作关卡'), 'thirdperson');
  assert.equal(unrealIntent('做一个 Unity 3D 游戏'), null);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-ue5-'));
  try {
    const fakeEngine = path.join(tmp, 'UE_5.5');
    for (const tpl of ['TP_ThirdPersonBP', 'TP_VehicleAdvBP']) {
      await mkdir(path.join(fakeEngine, 'Templates', tpl, 'Content'), { recursive: true });
      await writeFile(path.join(fakeEngine, 'Templates', tpl, 'Content', `${tpl}.txt`), 'ok');
    }
    const projDir = path.join(tmp, 'NeonViceUE5');
    const out = await bootstrapUnrealProject({
      targetDir: projDir,
      projectName: 'NeonViceUE5',
      templateKind: 'vehicle',
      unrealInfo: { found: true, version: '5.5', engineRoot: fakeEngine, templatesDir: path.join(fakeEngine, 'Templates') },
    });
    assert.equal(out.uprojectFile, 'NeonViceUE5.uproject');
    assert.deepEqual(out.templatesUsed, ['TP_ThirdPersonBP', 'TP_VehicleAdvBP']);
    const detected = await detectUnrealProject(projDir);
    assert.equal(detected?.uprojectFile, 'NeonViceUE5.uproject');
    assert.ok(detected?.plugins.includes('PythonScriptPlugin'));
    assert.ok(detected?.plugins.includes('ChaosVehiclesPlugin'));
    const verify = buildUnrealVerifyArtifacts('NeonViceUE5.uproject');
    assert.match(verify['Scripts/ue_verify_and_capture.py'], /SceneCapture2D/u);
    assert.match(verify['Scripts/ue_verify_and_capture.py'], /buildingOverlaps/u);
    const onboarded = await onboardProject(projDir, { dryRun: true });
    assert.equal(onboarded.manifest.archetype, 'unreal-game');
    assert.equal(onboarded.manifest.commands.test, 'node scripts/run-unreal-verify.mjs');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

const localBlender = detectLocalBlender();
test('blender-asset-pipeline generates real GLB and Workbench preview PNG headlessly when Blender is installed', { skip: !localBlender.found }, async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-bpy-'));
  try {
    const outGlb = path.join(tmp, 'sports_car.glb');
    const outPreview = path.join(tmp, 'sports_car_preview.png');
    const res = await buildBlenderPbrAsset({
      blenderPath: localBlender.path,
      kind: 'vehicle',
      outputPath: outGlb,
      previewPath: outPreview,
      timeoutMs: 60_000,
    });
    assert.equal(res.ok, true);
    assert.ok(res.bytes > 2000);
    assert.equal(existsSync(outGlb), true);
    assert.equal(existsSync(outPreview), true);
    const previewMetrics = inspectPngVisualMetrics(await readFile(outPreview));
    assert.equal(previewMetrics.valid, true);
    assert.equal(previewMetrics.isBlankOrUniform, false);
    assert.match(formatBlenderPromptBlock(localBlender), /Blender/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('withReadOnlyCopy overlays freshly captured visual-qa PNG screenshots alongside committed git files', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-ro-vqa-'));
  try {
    await writeFile(path.join(tmp, 'README.md'), '# demo\n', 'utf8');
    const git = (...args) => execFileSync('git', args, { cwd: tmp, windowsHide: true, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '--no-gpg-sign', '-qm', 'init');
    const commit = git('rev-parse', 'HEAD');

    // Create an UNCOMMITTED screenshot in visual-qa/ (simulating api_test render output)
    await mkdir(path.join(tmp, 'visual-qa'), { recursive: true });
    const rgba = Buffer.alloc(16 * 16 * 4, 180);
    await writeFile(path.join(tmp, 'visual-qa', 'shot_01_player_view.png'), encodeRgbaPng(16, 16, rgba));
    // Also put a spoofed non-PNG file in visual-qa/ which must be ignored
    await writeFile(path.join(tmp, 'visual-qa', 'spoof.png'), Buffer.from('not-a-png'));

    let sawShot = false;
    let sawSpoof = false;
    await withReadOnlyCopy({ repoPath: tmp, commit }, new AbortController().signal, async (cwd, files) => {
      sawShot = files.has('visual-qa/shot_01_player_view.png') && existsSync(path.join(cwd, 'visual-qa', 'shot_01_player_view.png'));
      sawSpoof = files.has('visual-qa/spoof.png');
      return { ok: true };
    });
    assert.equal(sawShot, true);
    assert.equal(sawSpoof, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('tripo-3d-provider runs v3 text-to-model + image-to-model with local cache reuse and never leaks API key', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-tripo-'));
  try {
    const cacheDir = path.join(tmp, 'cache');
    const fakeGlb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(48, 2)]);
    const fakePreview = encodeRgbaPng(16, 16, Buffer.alloc(16 * 16 * 4, 200));
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.Authorization });
      if (String(url).endsWith('/admin/upload/file')) {
        return new Response(JSON.stringify({ code: 0, data: { file_token: 'tok_abc123' } }), { status: 200 });
      }
      if (String(url).includes('/generation/')) {
        return new Response(JSON.stringify({ code: 0, data: { task_id: 'task_999' } }), { status: 200 });
      }
      if (String(url).includes('/tasks/task_999')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            status: 'success',
            output: { model_url: 'https://cdn.example/model.glb', rendered_image_url: 'https://cdn.example/prev.png' },
          },
        }), { status: 200 });
      }
      if (String(url).endsWith('/model.glb')) return new Response(fakeGlb, { status: 200 });
      if (String(url).endsWith('/prev.png')) return new Response(fakePreview, { status: 200 });
      return new Response('not found', { status: 404 });
    };

    const env = { TRIPO_API_KEY: 'tsk_secret_test_key_never_leak' };
    const outGlb = path.join(tmp, 'out', 'hero_car.glb');
    const outPrev = path.join(tmp, 'out', 'hero_car.png');
    const first = await generateTripo3dAsset({
      prompt: 'cyberpunk neon sports car',
      outputPath: outGlb,
      previewPath: outPrev,
      env,
      cacheDir,
      fetchImpl: mockFetch,
      pollIntervalMs: 5,
    });
    assert.equal(first.ok, true);
    assert.equal(first.fromCache, false);
    assert.equal(existsSync(outGlb), true);
    assert.equal(existsSync(outPrev), true);
    assert.ok(calls.some(c => c.url.endsWith('/generation/text-to-model') && c.auth === 'Bearer tsk_secret_test_key_never_leak'));

    // Second call with identical prompt must hit local cache without calling Tripo API
    const beforeCalls = calls.length;
    const second = await generateTripo3dAsset({
      prompt: 'cyberpunk neon sports car',
      outputPath: path.join(tmp, 'out', 'hero_car_copy.glb'),
      previewPath: path.join(tmp, 'out', 'hero_car_copy.png'),
      env,
      cacheDir,
      fetchImpl: mockFetch,
      pollIntervalMs: 5,
    });
    assert.equal(second.fromCache, true);
    assert.equal(calls.length, beforeCalls);

    // Image-to-model uploads local PNG concept art first
    const conceptPng = path.join(tmp, 'concept.png');
    await writeFile(conceptPng, fakePreview);
    const img3d = await generateTripo3dAsset({
      imagePath: conceptPng,
      outputPath: path.join(tmp, 'out', 'from_img.glb'),
      env,
      cacheDir,
      fetchImpl: mockFetch,
      pollIntervalMs: 5,
    });
    assert.equal(img3d.ok, true);
    assert.ok(calls.some(c => c.url.endsWith('/admin/upload/file')));
    assert.ok(calls.some(c => c.url.endsWith('/generation/image-to-model')));

    // Prompt block must mention Tripo without leaking API key
    const promptBlock = formatTripoPromptBlock(env);
    assert.match(promptBlock, /Tripo AI v3/u);
    assert.doesNotMatch(promptBlock, /tsk_secret_test_key_never_leak/u);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('unreal-mcp natural-language installer and live JSON-RPC stdio server probe/status work end-to-end', async () => {
  const nl = parseMcpNaturalLanguageIntent({ prompt: '帮我接上 UE5 MCP' });
  assert.equal(nl.ok, true);
  assert.equal(nl.draft.id, 'unreal-mcp');
  assert.equal(nl.suggestedManifestVerifiers.length, 3);

  const server = localUnrealServer();
  const probe = await probeMcpServer(server, { timeoutMs: 12_000 });
  assert.equal(probe.ok, true);
  assert.equal(probe.serverName, 'taskflow-unreal-mcp');
  assert.ok(probe.tools.some(t => t.name === 'unreal.status'));
  assert.ok(probe.tools.some(t => t.name === 'unreal.inspect_level'));
  assert.ok(probe.tools.some(t => t.name === 'unreal.capture_views'));
  assert.ok(probe.tools.some(t => t.name === 'unreal.import_asset'));
  assert.ok(probe.tools.some(t => t.name === 'unreal.run_python'));

  const ue = detectLocalUnreal();
  if (ue.found) {
    const receipt = await callMcpTool(server, { name: 'unreal.status', arguments: {} }, { timeoutMs: 12_000 });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    const parsed = JSON.parse(receipt.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.engineVersion, ue.version);
  }
});

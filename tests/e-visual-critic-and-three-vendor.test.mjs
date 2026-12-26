import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveLocalThreeVendorDir, startStaticWebRuntime } from '../lib/runtime/static-web-runtime.mjs';
import { renderGlbPreviews } from '../lib/runtime/blender-godot.mjs';
import { generateCheckedTaskPlan } from '../lib/agentic/planning.mjs';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import {
  VISUAL_CRITIC_DIMENSIONS,
  analyzeVisualHeuristics,
  buildVisualCritiquePrompt,
  parseVisualCritiqueResponse,
  runVisualCritiqueLoop,
} from '../lib/agentic/acceptance/visual-critic.mjs';

test('static-web runtime serves offline /vendor/three/ PBR modules & blocks traversal under strict CSP', async () => {
  const vendorDir = resolveLocalThreeVendorDir();
  assert.ok(vendorDir, 'node_modules/three should be installed locally');

  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-three-vendor-'));
  let runtime = null;
  try {
    await mkdir(path.join(ws, 'public'), { recursive: true });
    await writeFile(path.join(ws, 'public', 'index.html'), '<!doctype html><canvas></canvas>', 'utf8');
    runtime = await startStaticWebRuntime({ workspace: ws, staticDir: 'public' });

    const threeRes = await runtime.request({ path: '/vendor/three/build/three.module.js' });
    assert.equal(threeRes.status, 200);
    assert.match(threeRes.headers['content-type'], /javascript/u);
    assert.ok(threeRes.body.length > 100_000);

    const webgpuRes = await runtime.request({ path: '/vendor/three/build/three.webgpu.js' });
    assert.equal(webgpuRes.status, 200);

    const gltfRes = await runtime.request({ path: '/vendor/three/examples/jsm/loaders/GLTFLoader.js' });
    assert.equal(gltfRes.status, 200);

    const bloomRes = await runtime.request({ path: '/vendor/three/examples/jsm/postprocessing/UnrealBloomPass.js' });
    assert.equal(bloomRes.status, 200);

    const traversal = await runtime.request({ path: '/vendor/three/../../package.json' });
    assert.equal(traversal.status, 403);

    const plainRes = await fetch(`${runtime.url}/`);
    assert.equal(plainRes.status, 200);
    assert.doesNotMatch(plainRes.headers.get('content-security-policy'), /img-src 'self' data: blob:/u);

    const importMapHtml = '<!doctype html><script type="importmap">{"imports":{"three":"/vendor/three/build/three.module.js"}}</script><canvas></canvas>';
    await writeFile(path.join(ws, 'public', 'three.html'), importMapHtml, 'utf8');
    const threePage = await fetch(`${runtime.url}/three.html`);
    assert.equal(threePage.status, 200);
    assert.match(threePage.headers.get('content-security-policy'), /img-src 'self' data: blob:/u);
    assert.match(threePage.headers.get('content-security-policy'), /script-src 'self' 'sha256-/u);
  } finally {
    await runtime?.stop().catch(() => {});
    await rm(ws, { recursive: true, force: true });
  }
});

test('parseVisualCritiqueResponse enforces fail-closed threshold and blocking defects', () => {
  assert.equal(VISUAL_CRITIC_DIMENSIONS.length, 5);
  const badJson = parseVisualCritiqueResponse('not json at all');
  assert.equal(badJson.ok, false);
  assert.equal(badJson.passed, false);

  const lowScore = parseVisualCritiqueResponse(JSON.stringify({
    overallScore: 5.5,
    passed: true,
    blockingDefects: ['Hero car looks boxy'],
    blenderDirectives: ['Add bevel and wheel arches'],
    shaderDirectives: ['Enable UnrealBloomPass'],
  }), { minScore: 7.5 });
  assert.equal(lowScore.passed, false);
  assert.equal(lowScore.overallScore, 5.5);

  const highWithBlocker = parseVisualCritiqueResponse(JSON.stringify({
    overallScore: 8.5,
    passed: true,
    blockingDefects: ['HUD overlaps speedometer'],
  }), { minScore: 7.5 });
  assert.equal(highWithBlocker.passed, false);

  const cleanPass = parseVisualCritiqueResponse('```json\n{"overallScore": 8.4, "passed": true, "blockingDefects": [], "summary": "Sharp PBR lighting"}\n```', { minScore: 7.5 });
  assert.equal(cleanPass.passed, true);
  assert.equal(cleanPass.overallScore, 8.4);

  const blowout = analyzeVisualHeuristics({ clippedWhiteRatio: 0.22, upperVoidBlackRatio: 0.72 });
  assert.equal(blowout.ok, false);
  assert.equal(blowout.defects.length, 2);
  assert.ok(blowout.directives.some(d => d.includes('UnrealBloomPass')));
  assert.ok(blowout.directives.some(d => d.includes('FogExp2')));

  const balanced = analyzeVisualHeuristics({ clippedWhiteRatio: 0.04, upperVoidBlackRatio: 0.15 });
  assert.equal(balanced.ok, true);
});

test('runVisualCritiqueLoop iterates Capture -> Critique -> Refine until score passes threshold', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'tf-visual-loop-'));
  const refineCalls = [];
  let llmRound = 0;
  try {
    const prompt = buildVisualCritiquePrompt({
      requirements: 'Cyberpunk racing game with wet reflections',
      screenshots: [{ name: 'gameplay', path: '/tmp/shot.png' }],
      telemetry: { hasCanvas: true, width: 1280, height: 800 },
    });
    assert.match(prompt, /lighting_atmosphere/u);

    const res = await runVisualCritiqueLoop({
      url: 'http://127.0.0.1:4398/',
      requirements: 'Cyberpunk racing game',
      outputDir: outDir,
      minScore: 7.5,
      maxRounds: 3,
      captureFn: async ({ outputDir: dir }) => ({
        screenshots: [{ name: 'gameplay', path: path.join(dir, 'shot-1.png') }],
        telemetry: { hasCanvas: true, width: 1280, height: 800, nonBlankRatio: 1 },
        pageErrors: [],
        consoleErrors: [],
      }),
      llm: {
        async chat() {
          llmRound += 1;
          if (llmRound === 1) {
            return {
              content: JSON.stringify({
                overallScore: 5.4,
                blockingDefects: ['Flat asphalt without reflections'],
                blenderDirectives: ['Subdivide car body and add brake calipers'],
                shaderDirectives: ['Add PMREM environment map and UnrealBloomPass'],
                summary: 'Needs PBR material polish.',
              }),
            };
          }
          return {
            content: JSON.stringify({
              overallScore: 8.6,
              blockingDefects: [],
              blenderDirectives: [],
              shaderDirectives: [],
              summary: 'Crisp PBR reflections and sculpted Blender meshes.',
            }),
          };
        },
      },
      onRefine: async (payload) => { refineCalls.push(payload); },
    });

    assert.equal(res.passed, true);
    assert.equal(res.finalScore, 8.6);
    assert.equal(res.rounds.length, 2);
    assert.equal(refineCalls.length, 1);
    assert.ok(refineCalls[0].directives.some(d => d.includes('UnrealBloomPass')));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('3D web-canvas-game fast plan auto-splits into M1/M2/M3 milestones', async () => {
  const profile = resolveProjectProfile({ archetypeId: 'web-game', stackId: 'web-canvas-game' });
  const spec = {
    title: '赛博东京 3D 开放世界赛车',
    requirements: [{ id: 'REQ-001', title: 'Blender 3D 跑车与 Three.js WebGPU 赛博都市' }],
  };
  const plan = await generateCheckedTaskPlan({ spec, stackProfile: profile, workflowTemplate: 'fast', requirements: spec.title });
  assert.equal(plan.tasks.length, 3);
  assert.deepEqual(plan.tasks.map(t => t.milestone), ['M1', 'M2', 'M3']);
  assert.deepEqual(plan.tasks[1].dependsOn, ['TASK-001']);
  assert.deepEqual(plan.tasks[2].dependsOn, ['TASK-002']);
});

test('renderGlbPreviews invokes Blender headless to render 3/4 turntable PNGs per .glb', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tf-glb-preview-'));
  const modelsDir = path.join(tmp, 'assets');
  const previewDir = path.join(tmp, 'previews');
  const calls = [];
  try {
    await mkdir(modelsDir, { recursive: true });
    await writeFile(path.join(modelsDir, 'hero_car.glb'), Buffer.from('glTF\x02\x00\x00\x00\x14\x00\x00\x00\x00\x00\x00\x00JSON'));
    const res = await renderGlbPreviews({
      modelsDir,
      previewDir,
      blenderPath: '/opt/homebrew/bin/blender',
      exec: async (bin, args) => {
        calls.push({ bin, args });
        const outPng = args[args.length - 1];
        await writeFile(outPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        return { stdout: 'rendered', stderr: '' };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(res.previews.length, 1);
    assert.equal(res.previews[0].name, 'hero_car.glb');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

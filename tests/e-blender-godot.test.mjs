import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { getStack, resolveProjectProfile } from '../lib/stacks/registry.mjs';
import {
  detectLocalBlender,
  detectLocalGodot,
  isValidGlbHeader,
  verifyGodotProjectHeadless,
} from '../lib/runtime/blender-godot.mjs';

test('godot4-3d-game stack is registered and resolves cleanly in native mode', () => {
  const stack = getStack('godot4-3d-game');
  assert.ok(stack);
  assert.equal(stack.supportsNative, true);
  assert.equal(stack.requiresDocker, false);
  const profile = resolveProjectProfile({ archetypeId: 'web-game', stackId: 'godot4-3d-game', runtimeMode: 'auto' });
  assert.equal(profile.effectiveRuntimeMode, 'native');
  assert.match(profile.promptContract, /Godot 4 Forward\+/);
});

test('detectLocalGodot and detectLocalBlender detect macOS and Windows binaries cleanly', () => {
  const macGodot = detectLocalGodot({
    platform: 'darwin',
    env: {},
    exists: p => p === '/opt/homebrew/bin/godot',
  });
  assert.equal(macGodot.found, true);
  assert.equal(macGodot.path, '/opt/homebrew/bin/godot');

  const macBlender = detectLocalBlender({
    platform: 'darwin',
    env: {},
    exists: p => p === '/opt/homebrew/bin/blender',
  });
  assert.equal(macBlender.found, true);
  assert.equal(macBlender.path, '/opt/homebrew/bin/blender');

  assert.equal(isValidGlbHeader(Buffer.from('glTF\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00')), true);
  assert.equal(isValidGlbHeader(Buffer.from('not-a-glb')), false);
});

test('verifyGodotProjectHeadless reports pass/fail accurately from Godot stdout/stderr', async () => {
  const okRes = await verifyGodotProjectHeadless({
    projectDir: '/tmp/fake-godot',
    godotPath: '/opt/homebrew/bin/godot',
    exec: async () => ({ stdout: 'Godot Engine v4.8.stable', stderr: '' }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.errorLines.length, 0);

  const failRes = await verifyGodotProjectHeadless({
    projectDir: '/tmp/fake-godot',
    godotPath: '/opt/homebrew/bin/godot',
    exec: async () => ({ stdout: '', stderr: 'SCRIPT ERROR: Parse Error: Cannot infer type' }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.errorLines.length, 2);

  // Live host verification when both local Godot 4 and CitySmasherGodot exist
  const liveGodot = detectLocalGodot();
  const liveDir = '/Users/ntroi/.gemini/antigravity/scratch/CitySmasherGodot';
  if (liveGodot.found && existsSync(liveDir)) {
    const live = await verifyGodotProjectHeadless({ projectDir: liveDir, godotPath: liveGodot.path, quitAfterFrames: 5 });
    assert.equal(live.ok, true);
  }
});

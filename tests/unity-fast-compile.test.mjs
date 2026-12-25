import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  discoverUnityAssemblies,
  fastCheckUnityCSharp,
  layerUnityAssemblies,
} from '../lib/runtime/unity-fast-compile.mjs';

test('discoverUnityAssemblies respects nested asmdef boundaries and layers dependencies topologically', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-ufc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'Assets', 'Scripts', 'Domain'), { recursive: true });
  await mkdir(path.join(root, 'Assets', 'Scripts', 'UI'), { recursive: true });
  await mkdir(path.join(root, 'Assets', 'Tests', 'EditMode', 'SubTests'), { recursive: true });

  await writeFile(path.join(root, 'Assets', 'Scripts', 'Domain', 'Game.Domain.asmdef'), JSON.stringify({ name: 'Game.Domain', references: [] }));
  await writeFile(path.join(root, 'Assets', 'Scripts', 'Domain', 'Ledger.cs'), 'public class Ledger {}');
  await writeFile(path.join(root, 'Assets', 'Scripts', 'UI', 'Game.UI.asmdef'), JSON.stringify({ name: 'Game.UI', references: ['Game.Domain'] }));
  await writeFile(path.join(root, 'Assets', 'Scripts', 'UI', 'Hud.cs'), 'public class Hud {}');
  await writeFile(path.join(root, 'Assets', 'Tests', 'EditMode', 'RootEdit.asmdef'), JSON.stringify({ name: 'RootEdit', references: [] }));
  await writeFile(path.join(root, 'Assets', 'Tests', 'EditMode', 'RootTest.cs'), 'public class RootTest {}');
  await writeFile(path.join(root, 'Assets', 'Tests', 'EditMode', 'SubTests', 'SubEdit.asmdef'), JSON.stringify({ name: 'SubEdit', references: ['Game.UI'] }));
  await writeFile(path.join(root, 'Assets', 'Tests', 'EditMode', 'SubTests', 'SubTest.cs'), 'public class SubTest {}');

  const assemblies = discoverUnityAssemblies(root);
  const rootEdit = assemblies.find(a => a.name === 'RootEdit');
  assert.equal(rootEdit.csFiles.length, 1, 'nested asmdef subfolder cs files must not leak into parent asmdef');

  const layers = layerUnityAssemblies(assemblies).map(layer => layer.map(a => a.name).sort());
  assert.deepEqual(layers, [['Game.Domain', 'RootEdit'], ['Game.UI'], ['SubEdit']]);
});

test('fastCheckUnityCSharp fails open when non-Unity or host compiler/cache is unavailable, and catches CS0103 when available', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-ufc-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const nonUnity = await fastCheckUnityCSharp({ worktreePath: root });
  assert.equal(nonUnity.ok, true);
  assert.equal(nonUnity.skipped, true);
  assert.equal(nonUnity.reason, 'not_unity_project');

  // Create fake Unity project + fake Unity Data/Roslyn/Library cache to test both pass and CS0103 failure deterministically.
  const unityEditorRoot = path.join(root, 'FakeUnity', 'Editor');
  const unityData = path.join(unityEditorRoot, 'Data');
  await mkdir(path.join(unityData, 'DotNetSdk', 'sdk', '8.0.318', 'Roslyn', 'bincore'), { recursive: true });
  await mkdir(path.join(unityData, 'Managed', 'UnityEngine'), { recursive: true });
  await writeFile(path.join(unityData, 'DotNetSdk', 'sdk', '8.0.318', 'Roslyn', 'bincore', 'csc.dll'), 'stub');
  await writeFile(path.join(unityData, 'Managed', 'UnityEngine', 'UnityEngine.CoreModule.dll'), 'stub');

  const project = path.join(root, 'Proj');
  await mkdir(path.join(project, 'ProjectSettings'), { recursive: true });
  await mkdir(path.join(project, 'Library', 'ScriptAssemblies'), { recursive: true });
  await mkdir(path.join(project, 'Assets', 'Scripts', 'UI'), { recursive: true });
  await writeFile(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.5f1\n');
  await writeFile(path.join(project, 'Library', 'ScriptAssemblies', 'Unity.InputSystem.dll'), 'stub');
  await writeFile(path.join(project, 'Assets', 'Scripts', 'UI', 'Game.UI.asmdef'), JSON.stringify({ name: 'Game.UI', references: [] }));
  await writeFile(path.join(project, 'Assets', 'Scripts', 'UI', 'UiDirector.cs'), 'public class UiDirector {}');

  const uiPath = path.join(project, 'Assets', 'Scripts', 'UI', 'UiDirector.cs');
  const failRes = await fastCheckUnityCSharp({
    worktreePath: project,
    env: { UNITY_EDITOR_PATH: unityEditorRoot },
    execImpl: async (_bin, args) => {
      if (args[0] === '--version') return { stdout: '8.0.318', stderr: '' };
      const err = new Error('compile failed');
      err.stdout = `${uiPath}(686,42): error CS0103: The name '_atlas' does not exist in the current context\n`;
      throw err;
    },
  });
  assert.equal(failRes.skipped, false);
  assert.equal(failRes.ok, false);
  assert.deepEqual(failRes.failedAssemblies, ['Game.UI']);
  assert.match(failRes.errorsText, /Assets\/Scripts\/UI\/UiDirector\.cs\(686,42\): error CS0103/u);

  const okRes = await fastCheckUnityCSharp({
    worktreePath: project,
    env: { UNITY_EDITOR_PATH: unityEditorRoot },
    execImpl: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(okRes.skipped, false);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.checkedAssemblies, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { collectChanges, removeSnapshotDir } from '../desktop/cli/native-workspace.mjs';
import { includeSource } from '../lib/runtime/git-snapshot.mjs';

test('removeSnapshotDir tolerates transient Windows locking codes without masking run results', async () => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) {
    let calls = 0;
    const removed = await removeSnapshotDir('C:\\tmp\\tf-native-locked', async (_dir, opts) => {
      calls += 1;
      assert.equal(opts.recursive, true);
      assert.equal(opts.force, true);
      throw Object.assign(new Error(`${code}: busy`), { code });
    });
    assert.equal(removed, false);
    assert.equal(calls, 1);
  }
});

test('removeSnapshotDir rethrows unexpected cleanup errors', async () => {
  await assert.rejects(
    removeSnapshotDir('C:\\tmp\\tf-native-err', async () => {
      throw Object.assign(new Error('disk error'), { code: 'EIO' });
    }),
    /disk error/u,
  );
});

test('collectChanges ignores Unity auto-generated IDE/meta/temp files while keeping strict boundaries', () => {
  const before = new Map([
    ['ProjectSettings/ProjectVersion.txt', Buffer.from('m_EditorVersion: 6000.6.5f1\n')],
    ['.vscode/settings.json', Buffer.from('{"a":1}\n')],
    ['Assets/Scripts/Old.cs', Buffer.from('class Old {}\n')],
    ['Assets/Scripts/Old.cs.meta', Buffer.from('guid: 111\n')],
  ]);
  const after = new Map([
    ...before,
    ['.vscode/settings.json', Buffer.from('{"a":2}\n')],
    ['Assembly-CSharp.csproj', Buffer.from('<Project/>')],
    ['tf-native-abc.slnx', Buffer.from('<Solution/>')],
    ['Assets/InitTestScene1234.unity', Buffer.from('%YAML')],
    ['Assets/InitTestScene1234.unity.meta', Buffer.from('guid: tmp')],
    ['Assets/Scripts.meta', Buffer.from('guid: dir')],
    ['Assets/Scripts/New.cs', Buffer.from('class New {}\n')],
    ['Assets/Scripts/New.cs.meta', Buffer.from('guid: 222\n')],
  ]);
  const allowed = new Set(['Assets/Scripts/New.cs']);
  const changes = collectChanges(before, after, rel => allowed.has(rel));
  assert.deepEqual(changes.map(c => c.path), ['Assets/Scripts/New.cs']);

  // Modifying an already-tracked .meta file or adding an unapproved .cs file must still fail closed.
  const tamperedMeta = new Map([...after, ['Assets/Scripts/Old.cs.meta', Buffer.from('guid: hacked\n')]]);
  assert.throws(
    () => collectChanges(before, tamperedMeta, rel => allowed.has(rel)),
    err => err.code === 'native_out_of_scope' && err.outOfScopePaths.includes('Assets/Scripts/Old.cs.meta'),
  );
  const unapprovedCode = new Map([...after, ['Assets/Scripts/Evil.cs', Buffer.from('class Evil {}\n')]]);
  assert.throws(
    () => collectChanges(before, unapprovedCode, rel => allowed.has(rel)),
    err => err.code === 'native_out_of_scope' && err.outOfScopePaths.includes('Assets/Scripts/Evil.cs'),
  );

  // Non-Unity repos must keep rejecting .vscode/settings.json and *.csproj.
  const nonUnityBefore = new Map([['src/index.js', Buffer.from('export const a = 1;\n')]]);
  const nonUnityAfter = new Map([
    ...nonUnityBefore,
    ['src/index.js', Buffer.from('export const a = 2;\n')],
    ['.vscode/settings.json', Buffer.from('{}')],
  ]);
  assert.throws(
    () => collectChanges(nonUnityBefore, nonUnityAfter, rel => rel === 'src/index.js'),
    err => err.code === 'native_out_of_scope' && err.outOfScopePaths.includes('.vscode/settings.json'),
  );
});

test('collectChanges allows Unity temp test scene deletion, handles >2MiB scene files, and git-snapshot skips .utmp', () => {
  assert.equal(includeSource('.utmp/RelWithDebInfo/cache.bin'), false);
  assert.equal(includeSource('Assets/Scripts/Main.cs'), true);

  const before = new Map([
    ['ProjectSettings/ProjectVersion.txt', Buffer.from('m_EditorVersion: 6000.6.5f1\n')],
    ['Assets/InitTestScene999.unity', Buffer.from('%YAML')],
    ['Assets/Scenes/Main.unity', Buffer.from('old')],
  ]);
  const bigScene = Buffer.alloc(3 * 1024 * 1024, 'a');
  const after = new Map([
    ['ProjectSettings/ProjectVersion.txt', Buffer.from('m_EditorVersion: 6000.6.5f1\n')],
    ['Assets/Scenes/Main.unity', bigScene],
  ]);
  const changes = collectChanges(before, after, rel => rel === 'Assets/Scenes/Main.unity');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].content.length, 3 * 1024 * 1024);

  const missingReal = new Map([['ProjectSettings/ProjectVersion.txt', Buffer.from('m_EditorVersion: 6000.6.5f1\n')]]);
  assert.throws(() => collectChanges(before, missingReal, () => true), /删除或重命名/u);
});

test('collectChanges allows relocating an owned Unity asmdef/test into a subfolder while blocking arbitrary deletion', () => {
  const before = new Map([
    ['ProjectSettings/ProjectVersion.txt', Buffer.from('m_EditorVersion: 6000.6.5f1\n')],
    ['Assets/Tests/EditMode/BootstrapEditMode.asmdef', Buffer.from('{"name":"BootstrapEditMode"}')],
    ['Assets/Tests/EditMode/Feature.asmdef', Buffer.from('{"name":"Feature"}')],
    ['Assets/Tests/EditMode/Feature.cs', Buffer.from('public class FeatureTests {}')],
  ]);
  const after = new Map([
    ['ProjectSettings/ProjectVersion.txt', Buffer.from('m_EditorVersion: 6000.6.5f1\n')],
    ['Assets/Tests/EditMode/BootstrapEditMode.asmdef', Buffer.from('{"name":"BootstrapEditMode"}')],
    ['Assets/Tests/EditMode/Aegis/Feature.asmdef', Buffer.from('{"name":"Feature"}')],
    ['Assets/Tests/EditMode/Aegis/Feature.cs', Buffer.from('public class FeatureTests {}')],
  ]);
  const allowed = new Set([
    'Assets/Tests/EditMode/Feature.asmdef',
    'Assets/Tests/EditMode/Feature.cs',
    'Assets/Tests/EditMode/Aegis/Feature.asmdef',
    'Assets/Tests/EditMode/Aegis/Feature.cs',
  ]);
  const changes = collectChanges(before, after, rel => allowed.has(rel));
  assert.deepEqual(
    changes.filter(c => c.deleted).map(c => c.path).sort(),
    ['Assets/Tests/EditMode/Feature.asmdef', 'Assets/Tests/EditMode/Feature.cs'],
  );
  assert.deepEqual(
    changes.filter(c => !c.deleted).map(c => c.path).sort(),
    ['Assets/Tests/EditMode/Aegis/Feature.asmdef', 'Assets/Tests/EditMode/Aegis/Feature.cs'],
  );
});

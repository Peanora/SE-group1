import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseWindowsSdkConfig, detectLocalCppToolchain, evaluateMsvcCompatibility, detectUnrealToolchain } from '../lib/runtime/unreal-toolchain.mjs';
import { bootstrapUnrealProject, detectLocalUnreal } from '../lib/runtime/unreal-adapter.mjs';
import { buildUnrealCppScaffold, validateUnrealProjectName } from '../lib/runtime/unreal-cpp-scaffold.mjs';
import { runUnrealEditorBuild } from '../lib/runtime/unreal-build.mjs';

const config = { MinimumVisualCppVersion: '14.38.0', MinVersion: '10.0.22621.0',
  BannedVisualCppVersions: ['14.40.0-14.43.99999', '14.44.0-14.44.35210'],
  PreferredVisualCppVersions: ['14.44.35207-14.44.99999'] };

function workspace(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), '中文 UE (测试) '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root, rel, content = '') {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function cpp(version, sdk = ['10.0.22621.0']) {
  return detectLocalCppToolchain({ env: {}, vswhereRunner: () => 'VS',
    fsProbe: { existsSync: () => true, readdirSync: dir => dir.endsWith('Include') ? sdk : [version] } });
}

test('UE 5.9 banned range overrides preferred family, missing SDK blocks standalone', () => {
  const rules = parseWindowsSdkConfig(JSON.stringify(config));
  assert.equal(rules.MinimumWindowsSdkVersion, config.MinVersion);
  for (const version of ['14.43.34808', '14.44.35210']) {
    const result = evaluateMsvcCompatibility(version, rules);
    assert.ok(result.banned && !result.compatible);
    assert.match(result.reason, /14\.44\.35211/u);
  }
  const preferred = evaluateMsvcCompatibility('14.44.35211', rules);
  assert.ok(preferred.compatible && preferred.preferred);
  const serviced = detectLocalCppToolchain({
    env: {}, vswhereRunner: () => 'VS',
    compilerVersionProbe: () => '14.44.35230',
    fsProbe: { existsSync: () => true, readdirSync: dir => dir.endsWith('Include') ? ['10.0.22621.0'] : ['14.44.35207'] },
  });
  assert.equal(serviced.compilerFamily, '14.44.35207');
  assert.equal(serviced.compilerVersion, '14.44.35230');
  assert.equal(evaluateMsvcCompatibility(serviced.compilerVersion, rules).compatible, true);
  assert.equal(cpp('14.44.35211', []).available, false);
});

test('nested UE_5.5/UE_5.9, project association and separate compatibility verdicts', t => {
  const root = workspace(t);
  const outer = path.join(root, 'UE_5.5');
  const inner = path.join(outer, 'UE_5.9');
  const env = { UE_ROOT: outer };
  const exe = process.platform === 'win32' ? 'Win64/UnrealEditor-Cmd.exe' : 'Linux/UnrealEditor-Cmd';
  for (const dir of [outer, inner]) put(dir, 'Engine/Binaries/' + exe);
  put(inner, 'Engine/Build/BatchFiles/Build.bat');
  put(inner, 'Engine/Config/Windows/Windows_SDK.json', JSON.stringify(config));
  put(inner, 'Engine/Build/Build.version', JSON.stringify({ MajorVersion: 5, MinorVersion: 9, Changelist: 42 }));
  put(root, 'Game.uproject', '{"EngineAssociation":"5.9"}');
  assert.equal(detectLocalUnreal(env, { engineAssociation: '5.5' }).engineRoot, outer);
  assert.equal(detectLocalUnreal(env, { engineAssociation: '5.9' }).engineRoot, inner);
  const probe = version => detectUnrealToolchain({ projectRoot: root, env, deps: { detectLocalCppToolchain: () => cpp(version) } });
  const bad = probe('14.43.34808');
  assert.ok(bad.standaloneCpp.available && !bad.unrealBuild.available);
  assert.match(bad.unrealBuild.blockers.join(), /14\.44\.35211/u);
  const good = probe('14.44.35211').unrealBuild;
  assert.ok(good.available && !good.verified);
  assert.equal(good.engineChangelist, 42);
});

test('cpp scaffold separates portable production rules from test main and auto mode selects it', async t => {
  for (const name of ['0Game', 'Bad Game', 'CON', 'lpt2', '测试', '../bad']) assert.throws(() => validateUnrealProjectName(name));
  const options = { projectName: 'Drive', engineVersion: '5.9' };
  const files = buildUnrealCppScaffold(options);
  assert.deepEqual(files, buildUnrealCppScaffold(options));
  assert.match(files['Tests/Core/core_tests.cpp'], /Source\/Drive\/Core\/CoreRules.h/u);
  assert.doesNotMatch(files['Source/Drive/Core/CoreRules.cpp'], /CoreMinimal|main\(/u);
  assert.equal(JSON.parse(files['Drive.uproject']).Modules[0].Name, 'Drive');
  const targetDir = workspace(t);
  mkdirSync(path.join(targetDir, '.git'));
  const args = { ...options, targetDir, unrealInfo: { found: true, version: '5.9' }, toolchain: { unrealBuild: {} } };
  await assert.rejects(bootstrapUnrealProject({ ...args, projectMode: 'cpp' }), /工具链/u);
  args.toolchain.unrealBuild = { available: true, toolchainCompatible: true };
  const out = await bootstrapUnrealProject({ ...args, projectMode: 'auto' });
  assert.equal(out.projectMode, 'cpp');
  assert.equal(readFileSync(path.join(targetDir, 'Source/Drive.Target.cs'), 'utf8'), files['Source/Drive.Target.cs']);
});

function fixture(t) {
  const projectRoot = workspace(t);
  const buildBat = put(projectRoot, 'Engine/Build/BatchFiles/Build.bat');
  const uprojectPath = put(projectRoot, 'Drive.uproject', '{}');
  const toolchain = { unrealBuild: { available: true, toolchainCompatible: true, buildBat } };
  return { projectRoot, uprojectPath, targetName: 'DriveEditor', toolchain };
}

function mockSpawn(exit, message = '') {
  return (exe, args, options) => {
    assert.equal(options.shell, false);
    assert.match(args.at(-1), /中文 UE \(测试\).*Build\.bat" DriveEditor Win64 Development -Project=".*Drive\.uproject"/u);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    queueMicrotask(() => {
      child.stdout.write('start\n');
      child.stderr.write(message);
      if (exit !== null) child.emit('close', exit);
    });
    return child;
  };
}

test('UBT streams logs and checks Editor DLL presence and freshness with Chinese and space paths', async t => {
  const args = fixture(t);
  args.spawnImpl = mockSpawn(0, 'done');
  assert.equal((await runUnrealEditorBuild(args)).errorCode, 'missing_dll');
  const dll = put(args.projectRoot, 'Binaries/Win64/UnrealEditor-Drive.dll');
  const receipt = await runUnrealEditorBuild(args);
  assert.ok(receipt.ok && receipt.dllMtimeMs && receipt.buildId);
  assert.equal(receipt.dllPath, dll);
  assert.equal(readFileSync(receipt.logPath, 'utf8'), 'start\ndone');
  utimesSync(dll, 1, 1);
  assert.equal((await runUnrealEditorBuild(args)).errorCode, 'stale_dll');
});

test('UBT failure classifications, timeout, cancellation and unsafe arguments', async t => {
  const args = fixture(t);
  for (const [text, code] of [['LNK1168', 'dll_locked'], ['error C2001', 'compile_error'], ['UHT error', 'uht_error'],
    ['banned', 'banned_compiler'], ['failed', 'build_failed']]) {
    const receipt = await runUnrealEditorBuild({ ...args, spawnImpl: mockSpawn(1, text) });
    assert.equal(receipt.errorCode, code);
  }
  const run = patch => runUnrealEditorBuild({ ...args, spawnImpl: mockSpawn(null), timeoutMs: 10, ...patch });
  assert.equal((await run({})).errorCode, 'timeout');
  assert.equal((await run({ signal: AbortSignal.abort() })).errorCode, 'cancelled');
  assert.equal((await run({ targetName: 'Drive&echo' })).errorCode, 'invalid_project');
  args.toolchain.unrealBuild.buildBat += '.missing';
  assert.equal((await run({})).errorCode, 'missing_build_bat');
});

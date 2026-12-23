import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, utimes } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createUnrealSessionManager, isResidentUnrealEnabled } from '../lib/runtime/unreal-session.mjs';
import { readFreshProjectReport, stampReportCommitSha } from '../scripts/unreal-mcp-server.mjs';

test('resident defaults on with explicit opt outs', () => {
  for (const value of [undefined, '1', 'true']) assert.equal(isResidentUnrealEnabled({ TASKFLOW_UE_RESIDENT: value }), true);
  for (const value of ['0', 'false', ' FALSE ']) assert.equal(isResidentUnrealEnabled({ TASKFLOW_UE_RESIDENT: value }), false);
});

test('manager dispatches warm automation', async () => {
  const events = [];
  const manager = fake(events);
  await manager.send('run_automation_tests', { filter: 'Game.PIE' });
  assert.deepEqual(events, ['spawn:', 'run_automation_tests']);
  await manager.stop();
});

const runner = fileURLToPath(new URL('../scripts/ue-resident-runner.py', import.meta.url));
const python = ['python', 'python3', 'D:\\anaconda3\\python.exe'].find(exe =>
  spawnSync(exe, ['--version'], { windowsHide: true }).status === 0);

async function temp(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ue-session-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('ticker contract and Python compilation', async t => {
  const source = readFileSync(runner, 'utf8');
  for (const fragment of ['register_ticker_callback(tick, 0.0)', 'set_keep_python_script_alive(True)',
    'set_keep_python_script_alive(False)', 'queue.Queue(maxsize=16)', 'unregister_ticker_callback', 'quit_editor()']) {
    assert.ok(source.includes(fragment));
  }
  assert.doesNotMatch(source, /register_slate_post_tick_callback|socket\.accept/u);
  if (!python) return t.diagnostic('Python unavailable');
  const copy = path.join(await temp(t), 'runner.py');
  await writeFile(copy, source);
  const result = spawnSync(python, ['-m', 'py_compile', copy], { windowsHide: true });
  assert.equal(result.status, 0, result.stderr.toString());
});

test('real loopback rejects invalid bearer and oversize, deduplicates scenario', { skip: !python, timeout: 15000 }, async t => {
  let child;
  t.after(async () => {
    if (child && child.exitCode == null && !child.signalCode) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  const cwd = await temp(t);
  await mkdir(path.join(cwd, 'Scripts'));
  await writeFile(path.join(cwd, 'Scripts/ue_verify_and_capture.py'),
    'def run_ue_verification():\n    with open("count","a") as f: f.write("x")\n    return True\n');
  const token = randomBytes(32).toString('hex');
  const stub = [
    'import runpy, sys, time, types',
    'u=sys.modules["unreal"]=types.SimpleNamespace()',
    'u.Paths=types.SimpleNamespace(project_dir=lambda: ".", convert_relative_path_to_full=lambda p: p)',
    'u.EditorPythonScripting=types.SimpleNamespace(set_keep_python_script_alive=lambda x: None)',
    'u.register_ticker_callback=lambda fn,d: fn',
    'u.unregister_ticker_callback=lambda h: None',
    'u.SystemLibrary=types.SimpleNamespace(quit_editor=lambda: None)',
    'tick=runpy.run_path(sys.argv[1])["tick"]',
    'from pathlib import Path',
    'report=Path("Saved/result.json")',
    'report.parent.mkdir()',
    'report.write_text("old")',
    'u.UnrealEditorSubsystem=object',
    'u.get_editor_subsystem=lambda cls: types.SimpleNamespace(get_editor_world=lambda: 1)',
    'frame=0',
    'def launch(w, cmd):',
    '    global start',
    '    assert w==1 and cmd=="Automation RunTests Game.PIE" and not report.exists()',
    '    start=frame',
    '    with open("runs","a") as f: f.write("x")',
    'def running():',
    '    assert frame>start',
    '    if frame-start<3: return True',
    '    report.write_text("[42]")',
    '    return False',
    'u.SystemLibrary.execute_console_command=launch',
    'u.AutomationLibrary=types.SimpleNamespace(are_automated_tests_running=running)',
    'while tick(0): frame+=1; time.sleep(.005)',
  ].join('\n');
  child = spawn(python, ['-B', '-c', stub, runner], { cwd, windowsHide: true,
    env: { ...process.env, TASKFLOW_UE_DAEMON_TOKEN: token } });

  const [line] = await once(child.stdout, 'data');
  assert.ok(!line.includes(token));
  const { port, pid } = JSON.parse(line);
  assert.equal(pid, child.pid);
  const send = (body, auth = token) => fetch('http://127.0.0.1:' + port, {
    method: 'POST', body, headers: { Authorization: 'Bearer ' + auth },
  });
  const msg = JSON.stringify({ op: 'run_named_scenario', args: { name: 'run_ue_verification' }, requestId: '1' });
  assert.equal((await send(msg, 'invalid')).status, 401);
  assert.equal((await send('x'.repeat(262145))).status, 413);
  assert.equal((await send('{"op":"eval","requestId":"1"}')).status, 400);
  for (let i = 0; i < 2; i++) assert.equal((await (await send(msg)).json()).ok, true);
  assert.equal(readFileSync(path.join(cwd, 'count'), 'utf8'), 'x');
  await checkAutomation(send, cwd);
  const exit = once(child, 'exit');
  await send('{"op":"shutdown","requestId":"2"}');
  assert.equal((await exit)[0], 0);
});

async function checkAutomation(send, cwd) {
  const args = { filter: 'Game.PIE', reportPath: 'Saved/result.json', clearReport: true };
  const run = async (requestId, overrides) => (await send(JSON.stringify({
    op: 'run_automation_tests', requestId, args: { ...args, ...overrides },
  }))).json();
  const [first, duplicate] = await Promise.all([run('pie'), run('pie')]);
  assert.equal(first.ok, true);
  assert.deepEqual(first.report, [42]);
  assert.deepEqual(first, duplicate);
  for (const filter of ['Game;Quit', 'Game\n', 'Game PIE', '"Game"']) {
    assert.equal((await run(filter, { filter })).error, 'operation_failed');
  }
  assert.equal((await run('escape', { reportPath: 'Saved/../count' })).error, 'operation_failed');
  assert.equal(readFileSync(path.join(cwd, 'runs'), 'utf8'), 'x');
  assert.equal(readFileSync(path.join(cwd, args.reportPath), 'utf8'), '[42]');
}

test('resident runner resolves EditorStartupMap when editor starts on /Temp/Untitled_0', { skip: !python }, async t => {
  const cwd = await temp(t);
  await mkdir(path.join(cwd, 'Config'));
  await writeFile(path.join(cwd, 'Config/DefaultEngine.ini'),
    '[/Script/EngineSettings.GameMapsSettings]\nEditorStartupMap=/Game/Maps/Lvl_Demo.Lvl_Demo\n');
  const script = [
    'import runpy, sys, types',
    'u=sys.modules["unreal"]=types.SimpleNamespace()',
    'u.Paths=types.SimpleNamespace(project_dir=lambda: ".", convert_relative_path_to_full=lambda p: p)',
    'u.EditorPythonScripting=types.SimpleNamespace(set_keep_python_script_alive=lambda x: None)',
    'u.register_ticker_callback=lambda fn,d: fn',
    'u.unregister_ticker_callback=lambda h: None',
    'u.SystemLibrary=types.SimpleNamespace(quit_editor=lambda: None)',
    'u.UnrealEditorSubsystem=object',
    'u.get_editor_subsystem=lambda cls: types.SimpleNamespace(get_editor_world=lambda: types.SimpleNamespace(get_path_name=lambda: "/Temp/Untitled_0.Untitled_0"))',
    'u.EditorAssetLibrary=types.SimpleNamespace(does_asset_exist=lambda p: p=="/Game/Maps/Lvl_Demo", list_assets=lambda *a,**k: [])',
    'mod=runpy.run_path(sys.argv[1])',
    'mod["server"].shutdown(); mod["server"].server_close()',
    'assert mod["default_map"]() == "/Game/Maps/Lvl_Demo"',
  ].join('\n');
  const res = spawnSync(python, ['-B', '-c', script, runner], { cwd, windowsHide: true,
    env: { ...process.env, TASKFLOW_UE_DAEMON_TOKEN: 'a'.repeat(64) } });
  assert.equal(res.status, 0, res.stderr.toString());
});

function fake(events, options = {}) {
  let child;
  let buildId;
  return createUnrealSessionManager({
    projectRoot: process.cwd(), uprojectPath: 'Test.uproject', toolchain: { editorCmdExe: 'mock' },
    spawnImpl(exe, args, { env }) {
      assert.match(env.TASKFLOW_UE_DAEMON_TOKEN, /^[a-f0-9]{64}$/u);
      buildId = env.TASKFLOW_UE_BUILD_ID;
      events.push('spawn:' + buildId);
      child = Object.assign(new EventEmitter(), { pid: 456, stdout: new PassThrough() });
      queueMicrotask(() => child.stdout.write('{"ready":true,"port":7777,"pid":456}\n'));
      return child;
    },
    async fetchImpl(url, init) {
      const { op } = JSON.parse(init.body);
      events.push(op);
      if (op === 'shutdown') setTimeout(() => { events.push('exit'); child.emit('exit', 0); }, 10);
      return { ok: true, json: async () => ({ ok: true, buildId }) };
    },
    async unlock(file) { assert.match(file, /UnrealEditor-Test\.dll$/u); events.push('unlock'); },
    async buildRunner() { events.push('build'); return { ok: true, buildId: 'fresh', dllMtimeMs: 42 }; },
    ...options,
  });
}

test('shutdown waits for exit, then unlock, build, fresh session checks receipt', async () => {
  const events = [];
  const manager = fake(events);
  await manager.start();
  const building = manager.coordinateRebuild({ targetName: 'TestEditor' });
  await assert.rejects(manager.send('ping'), /unavailable/u);
  await building;
  assert.equal(manager.buildReceipt.buildId, 'fresh');
  await manager.send('inspect_level');
  assert.deepEqual(events, ['spawn:', 'shutdown', 'exit', 'unlock', 'build', 'spawn:fresh', 'ping', 'inspect_level']);
  await manager.stop();
});

test('failed builds block stale sessions and fallback', async () => {
  const manager = fake([], { buildRunner: async () => ({ ok: false }) });
  await manager.start();
  await manager.coordinateRebuild({ targetName: 'TestEditor' });
  assert.ok(manager.invalidated);
  await assert.rejects(manager.send('ping', {}, { coldFallback: assert.fail }), /invalidated/u);
});

test('child exiting before handshake permits cold fallback', async () => {
  const session = fake([], { spawnImpl() {
    const child = Object.assign(new EventEmitter(), { pid: 321, stdout: new PassThrough() });
    queueMicrotask(() => child.emit('exit', 1));
    return child;
  } });
  assert.equal(await session.send('inspect_level', {}, { coldFallback: () => 'cold' }), 'cold');
});

test('pre-dispatch fallback only, never replay uncertain writes', async () => {
  let calls = 0;
  const unavailable = fake([], { spawnImpl() { throw Error('missing'); } });
  const options = { coldFallback: () => ++calls };
  assert.equal(await unavailable.send('capture_views', {}, options), 1);
  const uncertain = fake([], { fetchImpl: async () => { throw Error('disconnect'); } });
  await assert.rejects(uncertain.send('capture_views', {}, options), /disconnect/u);
  assert.equal(calls, 1);
});

test('fresh evidence binds commit, map, Source and project descriptor', async t => {
  const root = await temp(t);
  for (const name of ['visual-qa', 'Source', '.git/refs', '.git/objects']) await mkdir(path.join(root, name), { recursive: true });
  const commitSha = 'a'.repeat(40);
  await writeFile(path.join(root, '.git/HEAD'), commitSha + '\n');
  const report = path.join(root, 'visual-qa/ue-verify-report.json');
  const data = { ok: true, mapPath: '/Game/M' };
  await writeFile(report, JSON.stringify(data));
  assert.equal(await readFreshProjectReport(root), null);
  await writeFile(report, JSON.stringify({ ...data, commitSha }));
  assert.ok(await readFreshProjectReport(root, data));
  assert.equal(await readFreshProjectReport(root, { mapPath: '/Game/N' }), null);
  for (const name of ['Source/Foo.cpp', 'Foo.uproject']) {
    const file = path.join(root, name);
    await writeFile(file, '');
    const later = new Date(Date.now() + 10000);
    await utimes(file, later, later);
    assert.equal(await readFreshProjectReport(root), null);
    await rm(file);
  }
});

test('runtime proof reuse requires fresh sources, HEAD and usable screenshots', async t => {
  const root = await temp(t);
  for (const dir of ['visual-qa', 'Source', '.git/refs', '.git/objects']) await mkdir(path.join(root, dir), { recursive: true });
  const commitSha = 'b'.repeat(40);
  await writeFile(path.join(root, '.git/HEAD'), commitSha + '\n');
  const report = path.join(root, 'visual-qa/ue-verify-report.json');
  await writeFile(report, '{"ok":true}');
  const proof = path.join(root, 'visual-qa/runtime-proof.json');
  const data = { commitSha, ok: true, buildOk: true, bootOk: true };
  await writeFile(proof, JSON.stringify(data));
  assert.equal(await readFreshProjectReport(root), null);
  const png = path.join(root, 'visual-qa/test.png');
  for (const frame of [
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAEElEQVR4nGNgGAWjYBTAAAADEAABPywr7AAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGN4RiJg+EUiYBi1YdSGIWMDAOR10B8KWP4iAAAAAElFTkSuQmCC',
  ]) {
    await writeFile(png, Buffer.from(frame, 'base64'));
    assert.equal(await readFreshProjectReport(root), null);
  }
  await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGMIIBEwpJAIGEZtGLVhyNgAAKwWDhBjj7yZAAAAAElFTkSuQmCC', 'base64'));
  assert.deepEqual((await readFreshProjectReport(root))?.report, data);
  assert.equal(await readFreshProjectReport(root, { mapPath: '/Game/M' }), null);
  await writeFile(proof, JSON.stringify({ ...data, commitSha: 'other' }));
  assert.equal(await readFreshProjectReport(root), null);
  await writeFile(proof, JSON.stringify(data));
  const src = path.join(root, 'Source/Game.cpp');
  await writeFile(src, '');
  const later = new Date(Date.now() + 10000);
  await utimes(src, later, later);
  assert.equal(await readFreshProjectReport(root), null);
});

test('stamp binds a passing unbound report once and preserves failure and prior bindings', async t => {
  const root = await temp(t);
  for (const dir of ['visual-qa', '.git/refs', '.git/objects']) await mkdir(path.join(root, dir), { recursive: true });
  const commitSha = 'c'.repeat(40);
  await writeFile(path.join(root, '.git/HEAD'), commitSha + '\n');
  const file = path.join(root, 'visual-qa/ue-verify-report.json');
  for (const report of [{ ok: false }, { ok: true, commitSha: 'other' }, { ok: true }]) {
    await writeFile(file, JSON.stringify(report));
    await stampReportCommitSha(root, file);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), report.ok ? { commitSha, ...report } : report);
  }
  assert.equal((await readFreshProjectReport(root)).report.commitSha, commitSha);
});

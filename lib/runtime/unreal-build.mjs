import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';

function classify(text) {
  if (/LNK1168/iu.test(text)) return 'dll_locked';
  if (/banned|禁用/iu.test(text)) return 'banned_compiler';
  if (/UnrealHeaderTool|\bUHT\b/iu.test(text)) return 'uht_error';
  if (/error C\d{4}|错误 C\d{4}/iu.test(text)) return 'compile_error';
  return 'build_failed';
}

function stop(child) {
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    const fallback = () => { if (child.exitCode == null) child.kill(); };
    killer.once('error', fallback);
    killer.once('close', code => { if (code) fallback(); });
  } else child.kill();
}

function waitForBuild(child, signal, timeoutMs, consume) {
  return new Promise(resolve => {
    let finished = false;
    function finish(code) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(code);
    }
    function terminate(code) {
      finish(code);
      stop(child);
    }
    const abort = () => terminate('cancelled');
    const timer = setTimeout(() => terminate('timeout'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    const output = data => {
      if (finished) return;
      try { consume(data); } catch { terminate('log_error'); }
    };
    child.stdout?.on('data', output);
    child.stderr?.on('data', output);
    child.once('error', err => { output(err.message); finish('spawn_error'); });
    child.once('close', code => finish(code === 0 ? null : 'build_failed'));
    if (signal?.aborted) abort();
  });
}

function buildCommand(buildBat, project, target, platform, config) {
  if (![target, platform, config].every(s => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(s))
    || [buildBat, project].some(s => /["%!\r\n&|<>^]/u.test(s))) return null;
  return '""' + buildBat + '" ' + [target, platform, config].join(' ') + ' -Project="' + project + '" -WaitMutex -NoHotReloadFromIDE"';
}

function fileTime(file) {
  const stat = file && statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.mtimeMs : null;
}

function preflight(build, signal) {
  if (!build?.available || !build.toolchainCompatible) {
    const message = build?.blockers?.join('\n') || 'UE C++ 工具链不可用';
    return [classify(message) === 'banned_compiler' ? 'banned_compiler' : 'toolchain_unavailable', message];
  }
  if (!fileTime(build.buildBat)) return ['missing_build_bat', '缺少 Build.bat'];
  if (signal?.aborted) return ['cancelled', ''];
  return null;
}

export function dllFile(projectRoot, project, platform, configuration) {
  const suffix = configuration === 'Development' ? '' : '-' + platform + '-' + configuration;
  return path.join(projectRoot, 'Binaries', platform, 'UnrealEditor-' + path.basename(project, '.uproject') + suffix + '.dll');
}

function checkDll(mtime, started, tail) {
  if (!mtime) return 'missing_dll';
  if (mtime < started - 2000 && !/up to date|no actions to execute/iu.test(tail)) return 'stale_dll';
  return null;
}

export async function runUnrealEditorBuild({ projectRoot, uprojectPath, targetName, configuration = 'Development',
  platform = 'Win64', toolchain, logPath, signal, timeoutMs = 600_000, spawnImpl = spawn }) {
  const started = Date.now();
  const buildId = randomUUID();
  const build = toolchain?.unrealBuild;
  let tail = '';
  let dllPath = null;
  let dllMtimeMs = null;
  const receipt = (errorCode, message = tail) => ({ ok: !errorCode, buildId, targetName,
    durationMs: Date.now() - started, dllPath, dllMtimeMs, errorCode, logPath, tail: message });
  let fd;
  try {
    const failure = preflight(build, signal);
    if (failure) return receipt(...failure);
    const project = path.resolve(projectRoot, uprojectPath);
    const command = buildCommand(build.buildBat, project, targetName, platform, configuration);
    if (!command || !fileTime(project)) return receipt('invalid_project', '无效的项目路径或构建参数');
    dllPath = dllFile(projectRoot, project, platform, configuration);
    logPath ??= path.join(projectRoot, 'Saved', 'Logs', buildId + '.log');
    mkdirSync(path.dirname(logPath), { recursive: true });
    fd = openSync(logPath, 'w');
    const child = spawnImpl(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
      ['/d', '/v:off', '/s', '/c', command],
      { cwd: projectRoot, windowsHide: true, windowsVerbatimArguments: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let diagnostic = 'build_failed';
    const result = await waitForBuild(child, signal, timeoutMs, data => {
      writeSync(fd, data);
      tail = (tail + data.toString()).slice(-8192);
      if (diagnostic === 'build_failed') diagnostic = classify(tail);
    });
    if (result) return receipt(result === 'build_failed' ? diagnostic : result);
    dllMtimeMs = fileTime(dllPath);
    return receipt(checkDll(dllMtimeMs, started, tail));
  } catch (err) {
    return receipt('build_error', err.message);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

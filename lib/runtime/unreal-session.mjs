import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { dllFile, runUnrealEditorBuild } from './unreal-build.mjs';
import { spawnControlledProcess, terminateProcessTreeAndWait, waitForFileUnlock } from './unreal-process.mjs';

const runner = fileURLToPath(new URL('../../scripts/ue-resident-runner.py', import.meta.url));
const allowed = new Set(['ping', 'inspect_level', 'capture_views', 'run_named_scenario', 'reset_session', 'run_automation_tests']);

export function isResidentUnrealEnabled(env = process.env) {
  return !['0', 'false'].includes(String(env?.TASKFLOW_UE_RESIDENT).trim().toLowerCase());
}

function handshake(child, timeout) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const fail = () => finish(null);
    const timer = setTimeout(fail, timeout);
    function finish(port) {
      clearTimeout(timer);
      lines.close();
      child.stdout.resume();
      child.off('exit', fail);
      child.off('error', fail);
      if (port) resolve(port);
      else reject(Error('UE handshake failed'));
    }
    child.once('exit', fail);
    child.once('error', fail);
    lines.on('line', line => {
      const start = line.indexOf('{');
      if (start < 0) return;
      try {
        const { ready, port, pid } = JSON.parse(line.slice(start));
        if (ready === true && pid === child.pid && Number.isInteger(port) && port > 0 && port < 65536) finish(port);
      } catch { /* UE also emits ordinary logs. */ }
    });
  });
}

function launch(options, token, receipt) {
  const { projectRoot, uprojectPath, toolchain, idleTimeoutMs = 600000, spawnImpl } = options;
  const editor = toolchain?.editorCmdExe ?? toolchain?.unrealBuild?.editorCmdExe;
  if (!editor) throw Error('UE editor unavailable');
  return spawnControlledProcess(editor, [path.resolve(projectRoot, uprojectPath), '-ExecutePythonScript=' + runner,
    '-RenderOffscreen', '-unattended', '-nop4', '-nosplash', '-stdout', '-FullStdOutLogOutput'], {
    cwd: projectRoot, env: { ...process.env, TASKFLOW_UE_DAEMON_TOKEN: token,
      TASKFLOW_UE_IDLE_TIMEOUT_SEC: String(idleTimeoutMs / 1000), TASKFLOW_UE_BUILD_ID: receipt?.buildId ?? '' },
  }, spawnImpl);
}

export function createUnrealSessionManager(options) {
  const { projectRoot, uprojectPath, toolchain, fetchImpl = fetch, buildRunner = runUnrealEditorBuild,
    unlock = waitForFileUnlock, handshakeTimeoutMs = 120000 } = options;
  let current;
  let receipt;
  let invalidated = false;
  let rebuilding = false;
  let tail = Promise.resolve();

  function serial(task) {
    const next = tail.then(task);
    tail = next.catch(() => undefined);
    return next;
  }

  async function post(session, op, args = {}, requestId = randomUUID(), timeout = 420000) {
    const response = await fetchImpl('http://127.0.0.1:' + session.port + '/', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, args, requestId }),
    });
    if (!response.ok) throw Error('Resident HTTP ' + response.status);
    return response.json();
  }

  async function stop() {
    const active = current;
    if (!active) return;
    if (active.port) await post(active, 'shutdown', {}, randomUUID(), 3000).catch(() => null);
    await terminateProcessTreeAndWait(active.child, { graceMs: active.port ? 3000 : 0 });
    current = null;
  }

  async function start() {
    if (invalidated) throw Error('UE build invalidated');
    if (current) return current;
    if (receipt?.dllPath && (await stat(receipt.dllPath)).mtimeMs !== receipt.dllMtimeMs) {
      invalidated = true;
      throw Error('UE DLL changed');
    }
    const token = randomBytes(32).toString('hex');
    const child = launch(options, token, receipt);
    const session = { child, token, port: null };
    current = session;
    child.once('exit', () => { if (current === session) current = null; });
    try {
      session.port = await handshake(child, handshakeTimeoutMs);
      if (receipt) {
        const ping = await post(session, 'ping', {}, randomUUID(), 10000);
        if (!ping.ok || ping.buildId !== receipt.buildId) {
          invalidated = true;
          throw Error('UE build identity mismatch');
        }
      }
      return session;
    } catch (error) {
      await stop();
      throw error;
    }
  }

  function send(op, args = {}, { requestId = randomUUID(), coldFallback } = {}) {
    if (!allowed.has(op) || rebuilding) return Promise.reject(Error('Resident operation unavailable'));
    return serial(async () => {
      let active;
      try { active = await start(); }
      catch (error) {
        if (!invalidated && !current && coldFallback) return coldFallback();
        throw error;
      }
      // After dispatch a lost response has unknown side effects. Never replay it.
      // Leave time for the final ticker callback and response at the 420s limit.
      return post(active, op, args, requestId, op === 'run_automation_tests' ? 450000 : undefined);
    });
  }

  function coordinateRebuild({ targetName, configuration = 'Development', platform = 'Win64', signal }) {
    if (rebuilding) return Promise.reject(Error('Rebuild in progress'));
    rebuilding = true;
    return serial(async () => {
      invalidated = true;
      receipt = null;
      await stop();
      signal?.throwIfAborted();
      if (![platform, configuration].every(value => /^[a-z0-9_]+$/iu.test(value))) throw Error('Invalid build target');
      await unlock(dllFile(projectRoot, uprojectPath, platform, configuration), { signal });
      const result = await buildRunner({ projectRoot, uprojectPath, targetName, configuration, platform, toolchain, signal });
      if (result.ok && result.buildId && Number.isFinite(result.dllMtimeMs)) {
        receipt = result;
        invalidated = false;
      }
      return result;
    }).finally(() => { rebuilding = false; });
  }

  return {
    start: () => serial(async () => ({ pid: (await start()).child.pid })),
    send, coordinateRebuild, stop: () => serial(stop),
    get buildReceipt() { return receipt; },
    get invalidated() { return invalidated; },
  };
}

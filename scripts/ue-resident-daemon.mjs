#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { detectLocalUnreal, detectUnrealProject } from '../lib/runtime/unreal-adapter.mjs';
import { detectUnrealToolchain } from '../lib/runtime/unreal-toolchain.mjs';
import { createUnrealSessionManager } from '../lib/runtime/unreal-session.mjs';

export async function createDaemon(projectRoot) {
  const project = await detectUnrealProject(projectRoot);
  if (!project) throw Error('Missing .uproject');
  const { editorCmdExe } = detectLocalUnreal(process.env, project);
  const toolchain = { ...detectUnrealToolchain({ projectRoot }), editorCmdExe };
  const manager = createUnrealSessionManager({ projectRoot, uprojectPath: project.uprojectPath, toolchain,
    idleTimeoutMs: Number(process.env.TASKFLOW_UE_IDLE_TIMEOUT_SEC || 600) * 1000 });
  return { start: manager.start, send: manager.send, rebuild: manager.coordinateRebuild, stop: manager.stop };
}

// Newline-delimited commands on private stdin. Only the authenticated UE listener opens a socket.
async function main() {
  const daemon = await createDaemon(path.resolve(process.argv[2] || '.'));
  const input = createInterface({ input: process.stdin });
  const close = () => { input.close(); process.stdin.pause(); };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  try {
    for await (const line of input) {
      try {
        const { command, op, args, requestId } = JSON.parse(line);
        if (!Object.hasOwn(daemon, command)) throw Error('Unsupported command');
        const result = command === 'send' ? await daemon.send(op, args, { requestId }) : await daemon[command](args);
        console.log(JSON.stringify(result ?? { ok: true }));
        if (command === 'stop') break;
      } catch { console.log(JSON.stringify({ ok: false })); }
    }
  } finally { await daemon.stop(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

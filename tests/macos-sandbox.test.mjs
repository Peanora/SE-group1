import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MACOS_SANDBOX_EXECUTABLE,
  buildMacosSeatbeltProfile,
  defaultSandboxExecutable,
  isSupportedSandboxPlatform,
} from '../lib/runtime/sandbox-platform.mjs';
import { createWindowsSandbox } from '../lib/runtime/windows-sandbox.mjs';

test('defaultSandboxExecutable resolves /usr/bin/sandbox-exec on macOS and preserves explicit empty string', t => {
  // Emulate an unconfigured machine even when Windows integration tests have
  // provided a real executable for the rest of the suite.
  const configured = process.env.EXECUTION_SANDBOX_EXE;
  t.after(() => {
    if (configured === undefined) delete process.env.EXECUTION_SANDBOX_EXE;
    else process.env.EXECUTION_SANDBOX_EXE = configured;
  });
  process.env.EXECUTION_SANDBOX_EXE = '/custom/from-environment';
  assert.equal(defaultSandboxExecutable(undefined, 'darwin'), '/custom/from-environment');
  assert.equal(defaultSandboxExecutable(undefined, 'win32'), '/custom/from-environment');
  assert.equal(defaultSandboxExecutable('', 'win32'), '');
  delete process.env.EXECUTION_SANDBOX_EXE;
  assert.equal(defaultSandboxExecutable(undefined, 'darwin'), MACOS_SANDBOX_EXECUTABLE);
  assert.equal(defaultSandboxExecutable(undefined, 'win32'), undefined);
  assert.equal(defaultSandboxExecutable('', 'darwin'), '');
  assert.equal(defaultSandboxExecutable('/custom/sandbox', 'darwin'), '/custom/sandbox');
  assert.equal(isSupportedSandboxPlatform('darwin'), true);
  assert.equal(isSupportedSandboxPlatform('win32'), true);
  assert.equal(isSupportedSandboxPlatform('linux'), false);
});

test('buildMacosSeatbeltProfile enforces deny-default, no network, and read-only workspace by default', () => {
  const readonlyProfile = buildMacosSeatbeltProfile({ workspace: '/private/tmp/ws-1', nodeExecutable: '/usr/local/bin/node', writable: false });
  assert.match(readonlyProfile, /^\(version 1\)\n\(deny default\)/u);
  assert.match(readonlyProfile, /\(deny network\*\)/u);
  assert.match(readonlyProfile, /\(subpath "\/private\/tmp\/ws-1\/\.platform\/tmp"\)/u);
  assert.doesNotMatch(readonlyProfile, /\(allow file-write\*[\s\S]*\(subpath "\/private\/tmp\/ws-1"\)/u);

  const writableProfile = buildMacosSeatbeltProfile({ workspace: '/private/tmp/ws-1', nodeExecutable: '/usr/local/bin/node', writable: true });
  assert.match(writableProfile, /\(allow file-write\*[\s\S]*\(subpath "\/private\/tmp\/ws-1"\)/u);

  assert.throws(() => buildMacosSeatbeltProfile({ workspace: 'relative/path', nodeExecutable: '/usr/local/bin/node' }), /绝对路径/);
  assert.throws(() => buildMacosSeatbeltProfile({ workspace: '/tmp/bad\npath', nodeExecutable: '/usr/local/bin/node' }), /无效/);
});

test('real macOS Seatbelt preflight proves all 4 isolation invariants', {
  skip: process.platform !== 'darwin',
}, async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir().startsWith('/var/') ? `/private${os.tmpdir()}` : os.tmpdir(), 'taskflow-macos-sb-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const sandbox = createWindowsSandbox();
  const env = await sandbox.preflight({ workspace });
  assert.equal(env.kind, 'macos-seatbelt');
  assert.equal(env.version, 'macos-sandbox-exec');
  assert.deepEqual(env.evidence, {
    insideWrite: true,
    outsideReadDenied: true,
    outsideWriteDenied: true,
    networkDenied: true,
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  probeRuntimeEnvironment,
  setupDockerBaseImages,
  triggerDockerDesktopInstall,
} from '../lib/runtime/docker-environment.mjs';
import { buildDockerRunArgs } from '../lib/runtime/docker-runtime.mjs';
import { startStaticWebRuntime } from '../lib/runtime/static-web-runtime.mjs';
import { runContractVerificationForProfile } from '../lib/agentic/acceptance/engines/index.mjs';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { startServer } from '../server.mjs';

test('docker-environment probes dual-mode states and builds base images with mocked CLI', async () => {
  const missingEnv = await probeRuntimeEnvironment({
    platform: 'win32',
    runCmd: async (cmd) => (cmd === 'winget' ? { exitCode: 0, stdout: 'v1.9' } : { exitCode: 1, stdout: '', stderr: 'not found' }),
  });
  assert.equal(missingEnv.dualModeStatus, 'native_only_docker_missing');
  assert.equal(missingEnv.nativeMode.ready, true);
  assert.equal(missingEnv.dockerMode.installed, false);
  assert.equal(missingEnv.dockerMode.wingetAvailable, true);
  assert.match(missingEnv.dockerMode.installPlan.command, /Docker\.DockerDesktop/u);

  const dryInstall = await triggerDockerDesktopInstall({ dryRun: true, platform: 'win32' });
  assert.equal(dryInstall.ok, true);
  assert.equal(dryInstall.dryRun, true);

  const builtTags = [];
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tf-docker-setup-'));
  try {
    const setupRes = await setupDockerBaseImages({
      dataDir: tmpDir,
      baseIds: ['node', 'python'],
      runCmd: async (cmd, args) => {
        if (cmd === 'docker' && args[0] === '--version') return { exitCode: 0, stdout: 'Docker version 27.0.0' };
        if (cmd === 'docker' && args[0] === 'info') return { exitCode: 0, stdout: '27.0.0' };
        if (cmd === 'docker' && args[0] === 'build') {
          builtTags.push(args[2]);
          return { exitCode: 0, stdout: 'built' };
        }
        if (cmd === 'docker' && args[0] === 'image') {
          const ready = builtTags.includes(args[4]);
          return { exitCode: ready ? 0 : 1, stdout: ready ? 'sha256:abc123' : '' };
        }
        return { exitCode: 1, stdout: '' };
      },
    });
    assert.equal(setupRes.ok, true);
    assert.deepEqual(builtTags, ['taskflow-runtime-node:22', 'taskflow-runtime-python:3.12']);
    assert.equal(setupRes.environment.dualModeStatus, 'docker_ready');
    assert.equal(setupRes.environment.dockerMode.readyImageCount, 2);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildDockerRunArgs enforces container sandbox hardening flags', () => {
  const args = buildDockerRunArgs({
    workspace: process.cwd(),
    imageTag: 'taskflow-runtime-python:3.12',
    command: 'python -m pytest -q',
    networkEnabled: false,
    readOnlyRoot: true,
    writableWorkspace: false,
  });
  assert.ok(args.includes('--cap-drop=ALL'));
  assert.ok(args.includes('--security-opt=no-new-privileges:true'));
  assert.ok(args.includes('--network=none'));
  assert.ok(args.includes('--read-only'));
});

test('static-web runtime serves HTML with CSP and stops cleanly', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-static-web-'));
  try {
    await mkdir(path.join(ws, 'public'), { recursive: true });
    await writeFile(path.join(ws, 'public', 'index.html'), '<!doctype html><h1>Canvas Game</h1>', 'utf8');
    const rt = await startStaticWebRuntime({ workspace: ws, staticDir: 'public' });
    try {
      const res = await fetch(rt.url);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /Canvas Game/u);
      assert.ok(res.headers.get('content-security-policy'));
    } finally {
      const stopped = await rt.stop();
      assert.equal(stopped.terminationConfirmed, true);
    }
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('CLI verification engine validates exitCode, stdout, and generated output files', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-cli-ws-'));
  try {
    await mkdir(path.join(ws, 'src'), { recursive: true });
    await writeFile(
      path.join(ws, 'src', 'cli.mjs'),
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        'const args = process.argv.slice(2);',
        "if (args[0] === 'upper') {",
        "  const text = readFileSync(args[1], 'utf8').toUpperCase();",
        "  writeFileSync(args[2], text, 'utf8');",
        "  console.log('DONE:' + text.trim());",
        '} else { process.stderr.write("unknown command\\n"); process.exit(2); }',
      ].join('\n'),
      'utf8',
    );
    const profile = resolveProjectProfile({ archetypeId: 'cli-tool', stackId: 'node-ts-cli' });
    const res = await runContractVerificationForProfile({
      workspace: ws,
      profile,
      cliCases: [
        {
          id: 'CLI-1',
          name: 'converts input file to uppercase output',
          args: ['upper', 'in.txt', 'out.txt'],
          setupFiles: [{ path: 'in.txt', content: 'hello taskflow\n' }],
          expectedExitCode: 0,
          stdoutIncludes: ['DONE:HELLO TASKFLOW'],
          stderrEmpty: true,
          expectedFiles: [{ path: 'out.txt', exact: 'HELLO TASKFLOW\n' }],
        },
        {
          id: 'CLI-2',
          name: 'rejects invalid subcommand with exit 2',
          args: ['bad'],
          expectedExitCode: 2,
          stderrIncludes: ['unknown command'],
        },
      ],
    });
    assert.equal(res.engine, 'cli');
    assert.equal(res.ok, true);
    assert.equal(res.passed, 2);
    assert.equal(res.failed, 0);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('Package SDK verification engine installs candidate into isolated consumer directory', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-sdk-ws-'));
  try {
    await mkdir(path.join(ws, 'src'), { recursive: true });
    await writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'demo-math-sdk', version: '1.0.0', type: 'module', exports: './src/index.mjs' }),
      'utf8',
    );
    await writeFile(path.join(ws, 'src', 'index.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    const profile = resolveProjectProfile({ archetypeId: 'sdk-library', stackId: 'ts-npm-sdk' });
    const res = await runContractVerificationForProfile({
      workspace: ws,
      profile,
      consumerScript: "import { add } from 'demo-math-sdk'; if (add(2, 3) !== 5) process.exit(1);\n",
    });
    assert.equal(res.engine, 'package');
    assert.equal(res.ok, true);
    assert.equal(res.artifactName, 'demo-math-sdk@1.0.0');
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('Browser extension MV3 validator accepts valid extension and rejects inline CSP violation', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-ext-ws-'));
  try {
    await mkdir(path.join(ws, 'popup'), { recursive: true });
    await writeFile(
      path.join(ws, 'manifest.json'),
      JSON.stringify({ manifest_version: 3, name: 'Highlighter', version: '1.0.0', action: { default_popup: 'popup/index.html' } }),
      'utf8',
    );
    await writeFile(path.join(ws, 'popup', 'index.html'), '<!doctype html><script src="popup.js"></script>', 'utf8');
    const profile = resolveProjectProfile({ archetypeId: 'browser-extension', stackId: 'edge-chrome-extension' });

    const okRes = await runContractVerificationForProfile({ workspace: ws, profile });
    assert.equal(okRes.ok, true);

    await writeFile(path.join(ws, 'popup', 'index.html'), '<!doctype html><script>alert(1)</script>', 'utf8');
    const badRes = await runContractVerificationForProfile({ workspace: ws, profile });
    assert.equal(badRes.ok, false);
    assert.match(badRes.failures[0].message, /MV3 CSP/u);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('HTTP API exposes /api/stacks, /api/runtime/environment, /api/runtime/setup, and project appProfile', async () => {
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tf-multistack-api-')));
  const app = await startServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    loadEnv: false,
    probeRuntimeEnvironment: async () => ({
      checkedAt: new Date().toISOString(),
      platform: 'win32',
      nodeVersion: process.version,
      dualModeStatus: 'native_only_docker_missing',
      nativeMode: { ready: true, sandboxSupported: true, sandboxConfigured: false, description: 'ok' },
      dockerMode: {
        installed: false, version: null, daemonRunning: false, error: null, wingetAvailable: true,
        readyImageCount: 0, totalImageCount: 4, baseImages: [],
        installPlan: { platform: 'win32', automatedTriggerAvailable: true, command: 'winget install Docker', requiresManualApproval: true, notes: [] },
      },
    }),
  });
  try {
    const stacksRes = await fetch(`${app.url}/api/stacks`);
    assert.equal(stacksRes.status, 200);
    const stacks = await stacksRes.json();
    assert.equal(stacks.archetypes.length, 9);
    assert.equal(stacks.stacks.length, 20);

    const envRes = await fetch(`${app.url}/api/runtime/environment`);
    assert.equal(envRes.status, 200);
    const envJson = await envRes.json();
    assert.equal(envJson.environment.dualModeStatus, 'native_only_docker_missing');

    const setupRes = await fetch(`${app.url}/api/runtime/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'install-docker', dryRun: true }),
    });
    assert.equal(setupRes.status, 200);
    const setupJson = await setupRes.json();
    assert.equal(setupJson.dryRun, true);

    const createRes = await fetch(`${app.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'CSV 清洗工具',
        filename: 'req.md',
        content: '# CSV 清洗命令行工具\n支持 inspect 和 filter 子命令。',
        appProfile: { archetypeId: 'cli-tool', stackId: 'node-ts-cli', runtimeMode: 'auto' },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.project.appProfile.archetypeId, 'cli-tool');
    assert.equal(created.project.appProfile.stackId, 'node-ts-cli');
    assert.equal(created.project.appProfile.effectiveRuntimeMode, 'native');

    const badCreate = await fetch(`${app.url}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '非法组合',
        filename: 'req.md',
        content: '# test',
        appProfile: { archetypeId: 'cli-tool', stackId: 'node-zero-dep-web' },
      }),
    });
    assert.equal(badCreate.status, 400);

    const listRes = await fetch(`${app.url}/api/projects`);
    const listJson = await listRes.json();
    assert.equal(listJson.projects[0].appProfile.stackId, 'node-ts-cli');

    for (const [content, appProfile, expected] of [
      ['非 Web，node src/cli.mjs 3661 输出 01:01:01。', undefined, 'node-ts-cli'],
      ['Python 命令行工具', { stackId: 'node-zero-dep-web' }, 'node-zero-dep-web'],
    ]) {
      const response = await fetch(`${app.url}/api/projects`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '新项目', filename: '会话.md', content, appProfile }),
      });
      assert.equal(response.status, 201);
      const { project } = await response.json();
      assert.equal(project.appProfile.stackId, expected);
      const saved = await fetch(`${app.url}/api/projects/${project.id}`);
      assert.equal((await saved.json()).project.appProfile.stackId, expected);
    }
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

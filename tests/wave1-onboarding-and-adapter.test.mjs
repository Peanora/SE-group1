import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { onboardProject } from '../lib/runtime/project-onboarder.mjs';
import { writeProjectManifest, readProjectManifest } from '../lib/runtime/project-manifest.mjs';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { parseVerifyCommand } from '../lib/agentic/workflow/brownfield-verification.mjs';

const execFileAsync = promisify(execFile);

test('Wave 1: parseVerifyCommand supports pnpm/yarn/npx/dotnet/gradle safely and rejects shell injection', () => {
  assert.equal(parseVerifyCommand('pnpm test').ok, true);
  assert.equal(parseVerifyCommand('pnpm run build').ok, true);
  assert.equal(parseVerifyCommand('yarn run check').ok, true);
  assert.equal(parseVerifyCommand('npx vitest run').ok, true);
  assert.equal(parseVerifyCommand('npx tsc --noEmit').ok, true);
  assert.equal(parseVerifyCommand('dotnet test').ok, true);
  assert.equal(parseVerifyCommand('gradle test').ok, true);
  assert.equal(parseVerifyCommand('npm test && echo pwn').ok, false);
  assert.equal(parseVerifyCommand('npx rm -rf /').ok, false);
});

test('Wave 1 (Bench B): onboardProject + ProjectAdapter dry-run and verify a real Node Git repository', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'tf-w1-bench-b-'));
  try {
    await execFileAsync('git', ['init'], { cwd: repo });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, 'tests'), { recursive: true });
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({
      name: 'bench-b-repo',
      type: 'module',
      scripts: {
        build: 'node -e "process.exit(0)"',
        test: 'node --test',
      },
    }, null, 2), 'utf8');
    await writeFile(path.join(repo, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    await writeFile(
      path.join(repo, 'tests', 'math.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.mjs';\ntest('adds', () => { assert.equal(add(2, 3), 5); });\n",
      'utf8',
    );

    const onboarded = await onboardProject(repo, {
      dryRun: true,
      runCommand: async (_exe, _args, { command }) => {
        if (command === 'npm run build') return { exitCode: 0, stdout: 'built', stderr: '' };
        if (command === 'npm test') return { exitCode: 0, stdout: '1 passed', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    assert.equal(onboarded.manifest.capabilities.gitWorktree, true);
    assert.equal(onboarded.manifest.commands.build, 'npm run build');
    assert.equal(onboarded.manifest.commands.test, 'npm test');
    assert.equal(onboarded.manifest.dryRun.buildOk, true);
    assert.equal(onboarded.manifest.dryRun.testOk, true);
    assert.equal(onboarded.verificationLevel.level, 'L2_ENGINEERING');

    await writeProjectManifest(repo, onboarded.manifest);
    const reloaded = await readProjectManifest(repo);
    assert.equal(reloaded.source, 'project_file');
    assert.equal(reloaded.name, 'bench-b-repo');

    const adapter = createProjectAdapter({ workspace: repo, manifest: reloaded });
    const verified = await adapter.verify();
    assert.equal(verified.ok, true);
    const pkgOut = await adapter.package();
    assert.equal(pkgOut.kind, 'git_branch');
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('Wave 1 (Bench C): Python CLI repo onboards without Web assumptions', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'tf-w1-bench-c-'));
  try {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, 'tests'), { recursive: true });
    await writeFile(path.join(repo, 'pyproject.toml'), '[project]\nname = "csv-cleaner"\ndependencies = ["pytest"]\n', 'utf8');
    await writeFile(path.join(repo, 'src', 'cli.py'), 'print("ok")\n', 'utf8');
    const res = await onboardProject(repo, { dryRun: false });
    assert.ok(res.manifest.languages.includes('python'));
    assert.equal(res.manifest.archetype, 'cli-tool');
    assert.equal(res.manifest.commands.test, 'python -m pytest');
    assert.equal(res.manifest.capabilities.supportsBrowserE2e, false);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('Wave 1 (Bench A & Exotic): detects split React+FastAPI and gracefully onboards Unity into L1', async () => {
  const splitDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w1-split-'));
  const unityDir = await mkdtemp(path.join(os.tmpdir(), 'tf-w1-unity-'));
  try {
    await mkdir(path.join(splitDir, 'frontend'), { recursive: true });
    await mkdir(path.join(splitDir, 'backend', 'src'), { recursive: true });
    await writeFile(path.join(splitDir, 'frontend', 'package.json'), JSON.stringify({
      name: 'ui',
      dependencies: { react: '^19.0.0' },
      devDependencies: { vite: '^6.0.0', typescript: '^5.0.0' },
      scripts: { build: 'vite build', test: 'vitest run' },
    }), 'utf8');
    await writeFile(path.join(splitDir, 'backend', 'requirements.txt'), 'fastapi\nuvicorn\npytest\n', 'utf8');
    await writeFile(path.join(splitDir, 'backend', 'src', 'main.py'), 'app = object()\n', 'utf8');

    const split = await onboardProject(splitDir, { dryRun: false });
    assert.equal(split.manifest.archetype, 'web-fullstack');
    assert.ok(split.manifest.frameworks.includes('React'));
    assert.ok(split.manifest.frameworks.includes('FastAPI'));
    assert.equal(split.manifest.capabilities.supportsBrowserE2e, true);

    await mkdir(path.join(unityDir, 'ProjectSettings'), { recursive: true });
    await mkdir(path.join(unityDir, 'Assets'), { recursive: true });
    await writeFile(path.join(unityDir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0.0f1\n', 'utf8');

    const unity = await onboardProject(unityDir, { dryRun: false });
    assert.equal(unity.manifest.archetype, 'unity-game');
    assert.equal(unity.verificationLevel.level, 'L1_EXECUTION');
    assert.ok(unity.manifest.unverifiedScopes.some(s => /Unity/u.test(s)));
  } finally {
    await rm(splitDir, { recursive: true, force: true });
    await rm(unityDir, { recursive: true, force: true });
  }
});

test('Wave 1: ProjectAdapter starts, requests, restarts, and stops a live native HTTP service', async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-w1-live-'));
  try {
    await writeFile(
      path.join(ws, 'server.mjs'),
      [
        "import http from 'node:http';",
        'const port = Number(process.env.PORT || 3000);',
        'const srv = http.createServer((req, res) => {',
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        '  res.end(JSON.stringify({ ok: true, url: req.url }));',
        '});',
        "srv.listen(port, '127.0.0.1');",
      ].join('\n'),
      'utf8',
    );
    const adapter = createProjectAdapter({
      workspace: ws,
      manifest: {
        name: 'live-http',
        archetype: 'api-service',
        commands: { start: 'node server.mjs', healthcheckPath: '/healthz' },
        localOrigins: ['http://127.0.0.1:5173'],
      },
    });
    const rt = await adapter.start({ timeoutMs: 10_000 });
    try {
      assert.ok(rt.allowedOrigins.includes('http://127.0.0.1:5173'));
      const first = await rt.request({ method: 'GET', path: '/api/ping' });
      assert.equal(first.status, 200);
      assert.match(first.body, /\/api\/ping/u);
      const restarted = await rt.restart();
      const second = await restarted.request({ method: 'GET', path: '/api/pong' });
      assert.equal(second.status, 200);
      assert.match(second.body, /\/api\/pong/u);
      const stopped = await restarted.stop();
      assert.equal(stopped.terminationConfirmed, true);
    } finally {
      await adapter.stop();
    }
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

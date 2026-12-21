import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import {
  MAX_TASK_WRITE_PATHS,
  REPOSITORY_LAYERED_MAX_WRITE_PATHS,
  generatePmTaskPlan,
} from '../lib/agentic/planning.mjs';
import { runRepoVerifyCommand } from '../lib/agentic/brownfield.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

async function initTempRepo(prefix, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@local.invalid']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'chore: initial commit']);
  return dir;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('repository planner supports vertical-slice 6-file tasks and forbids deferred test-only tails & defense docs', async () => {
  assert.equal(MAX_TASK_WRITE_PATHS, 3);
  assert.equal(REPOSITORY_LAYERED_MAX_WRITE_PATHS, 6);

  const spec = {
    title: 'Aegis Bastion Core',
    summary: 'Unity 6 dual-camera tactical defense',
    persistenceRequired: true,
    requirements: [
      { id: 'REQ-001', title: 'Flow field', description: 'Dynamic pathfinding' },
      { id: 'REQ-002', title: 'Power grid', description: 'Connected grid solver' },
    ],
  };
  const messages = buildPmPlanMessages({
    requirements: 'Build flow field and power grid with colocated tests',
    spec,
    repository: {
      techStack: 'unity',
      existingPaths: ['Core/Aegis.Core.csproj', 'Tests/Aegis.Tests.csproj'],
      entryPoints: ['Assets/Scripts/GameEntry.cs'],
      testCommands: ['dotnet test'],
    },
  });
  const sys = messages[0].content;
  assert.match(sys, /up to 6 files each/u);
  assert.match(sys, /NEVER defer unit\/EditMode tests/u);
  assert.match(sys, /NEVER create coding tasks purely for defense scripts/u);

  const mockPlan = {
    executionMode: 'layered',
    architecture: {
      overview: 'Pure C# core + Unity presentation',
      layers: [{ name: 'Core', responsibility: 'Simulation', files: ['Core/Grid.cs'] }],
      dataFlow: 'Command -> Simulation -> View',
      persistence: 'JSON snapshot',
      verificationStrategy: 'dotnet test',
    },
    tasks: [
      {
        id: 'TASK-001',
        title: '核心流场与防堵死引擎（含单测）',
        description: '实现网格、流场与单测',
        taskRole: 'foundation',
        phase: 'L0 核心底座',
        owner: '核心开发',
        dependsOn: [],
        requirementIds: ['REQ-001'],
        acceptance: ['dotnet test 通过'],
        writePaths: ['Core/Grid.cs', 'Core/FlowField.cs', 'Core/PathValidator.cs', 'Core/Contracts.cs', 'Tests/FlowFieldTests.cs'],
        ownedTestPath: 'Tests/FlowFieldTests.cs',
        sharedEntities: ['grid_cells'],
        inputs: ['spec.md'],
        outputs: ['Core/FlowField.cs'],
      },
      {
        id: 'TASK-002',
        title: '动态电网与电池调度（含单测）',
        description: '实现电网连通分量与电池调度及单测',
        taskRole: 'module',
        phase: 'L1 核心模块',
        owner: '系统开发',
        dependsOn: ['TASK-001'],
        requirementIds: ['REQ-002'],
        acceptance: ['dotnet test 通过'],
        writePaths: ['Core/PowerNode.cs', 'Core/PowerGridSolver.cs', 'Core/BatteryBank.cs', 'Tests/PowerGridTests.cs'],
        ownedTestPath: 'Tests/PowerGridTests.cs',
        sharedEntities: ['power_subnets'],
        inputs: ['Core/Contracts.cs'],
        outputs: ['Core/PowerGridSolver.cs'],
      },
    ],
  };

  const plan = await generatePmTaskPlan({
    llm: {
      async chat() {
        return { content: JSON.stringify(mockPlan), receipt: { model: 'mock', inputTokens: 80, outputTokens: 80, durationMs: 5 } };
      },
    },
    requirements: 'Build flow field and power grid',
    spec,
    repository: {
      techStack: 'unity',
      existingPaths: ['Core/Aegis.Core.csproj'],
      entryPoints: [],
      testCommands: ['dotnet test'],
    },
  });

  assert.equal(plan.source, 'model');
  assert.equal(plan.structure.ok, true);
  assert.equal(plan.structure.maxWritePathsPerTask, 6);
  assert.deepEqual(plan.structure.oversizedTaskIds, []);
  assert.equal(plan.tasks[0].writePaths.length, 5);
});

test('runRepoVerifyCommand terminates grandchild process tree immediately when aborted via signal', async t => {
  const pidFile = path.join(os.tmpdir(), `tf-grandchild-pid-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  const repoDir = await initTempRepo('tf-stop-tree-', {
    'package.json': JSON.stringify({ name: 'stop-tree', type: 'module' }, null, 2),
    'scripts/spawn-tree.mjs': [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  });
  t.after(async () => {
    try {
      const raw = await readFile(pidFile, 'utf8').catch(() => '');
      const gpid = Number(raw.trim());
      if (isPidAlive(gpid)) process.kill(gpid, 'SIGKILL');
    } catch { /* ignore */ }
    await rm(pidFile, { force: true }).catch(() => {});
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  });

  const ac = new AbortController();
  const runPromise = runRepoVerifyCommand(repoDir, 'node scripts/spawn-tree.mjs', {
    isolateCleanRun: false,
    timeoutMs: 30_000,
    signal: ac.signal,
  });

  // Wait until grandchild PID is written
  let grandchildPid = 0;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const raw = await readFile(pidFile, 'utf8').catch(() => '');
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed > 0) {
      grandchildPid = parsed;
      break;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid), 'Grandchild process should be running before abort');

  ac.abort(new Error('user_stopped'));
  await assert.rejects(() => runPromise);

  // Give Windows taskkill /T /F a brief moment to reap the grandchild
  const reapDeadline = Date.now() + 4000;
  while (Date.now() < reapDeadline && isPidAlive(grandchildPid)) {
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(isPidAlive(grandchildPid), false, `Grandchild PID ${grandchildPid} must be terminated on abort`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runLayeredBrownfieldCoding } from '../lib/agentic/parallel-coder.mjs';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import { createNativeReader } from '../desktop/cli/native-coder.mjs';
import { isWindowsUnitySandbox } from '../desktop/cli/app-server.mjs';
import { createCheckpoint, diffSinceCommit } from '../lib/runtime/git-worktree.mjs';

const execFileAsync = promisify(execFile);

async function gitCmd(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

async function createLayeredRepoFixture(t) {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-opt-resume-repo-'));
  const worktreesRoot = await mkdtemp(path.join(os.tmpdir(), 'tf-opt-resume-wt-'));
  t.after(async () => {
    await rm(worktreesRoot, { recursive: true, force: true, maxRetries: 5 });
    await rm(repoDir, { recursive: true, force: true, maxRetries: 5 });
  });

  await gitCmd(repoDir, ['init', '-b', 'main']);
  await gitCmd(repoDir, ['config', 'user.name', 'Test User']);
  await gitCmd(repoDir, ['config', 'user.email', 'test@local.invalid']);
  await mkdir(path.join(repoDir, 'src'), { recursive: true });
  await mkdir(path.join(repoDir, 'test'), { recursive: true });
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'opt-resume', type: 'module', scripts: { test: 'node --test' } }, null, 2));
  await writeFile(path.join(repoDir, 'src/core.mjs'), 'export const BASE = 0;\n');
  await writeFile(path.join(repoDir, 'src/a.mjs'), 'export const A = 0;\n');
  await writeFile(path.join(repoDir, 'src/b.mjs'), 'export const B = 0;\n');
  await writeFile(path.join(repoDir, 'src/index.mjs'), 'export const total = () => 0;\n');
  await writeFile(
    path.join(repoDir, 'test/app.test.mjs'),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/index.mjs";\ntest("total", () => { assert.equal(total(), 35); });\n',
  );
  await gitCmd(repoDir, ['add', '-A']);
  await gitCmd(repoDir, ['commit', '-m', 'init']);
  return { repoDir, worktreesRoot };
}

function makeMockTaskLlm(filesByTask, executedIds, failTaskAlways = null) {
  return (_role, task) => {
    let step = 0;
    return {
      async chat() {
        step += 1;
        if (step === 1) executedIds.push(task.id);
        if (failTaskAlways === task.id) {
          throw Object.assign(new Error('simulated_layer_timeout'), { code: 'native_timeout' });
        }
        if (step === 1) {
          return {
            content: '',
            toolCalls: [{ id: `${task.id}-w`, function: { name: 'write_file', arguments: JSON.stringify(filesByTask[task.id]) } }],
            receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: `${task.id}-f`, function: { name: 'finish', arguments: JSON.stringify({ summary: `${task.id} done` }) } }],
          receipt: { model: 'mock', inputTokens: 5, outputTokens: 5, durationMs: 5 },
        };
      },
    };
  };
}

const LAYERED_TASKS = [
  { id: 'T1', title: 'Core base', writePaths: ['src/core.mjs'], dependsOn: [] },
  { id: 'T2', title: 'Module A', writePaths: ['src/a.mjs'], dependsOn: ['T1'] },
  { id: 'T3', title: 'Module B', writePaths: ['src/b.mjs'], dependsOn: ['T1'] },
  { id: 'T4', title: 'Integrate', writePaths: ['src/index.mjs'], dependsOn: ['T2', 'T3'] },
];

const LAYERED_FILES = {
  T1: { path: 'src/core.mjs', content: 'export const BASE = 5;\n' },
  T2: { path: 'src/a.mjs', content: 'import { BASE } from "./core.mjs";\nexport const A = BASE + 10;\n' },
  T3: { path: 'src/b.mjs', content: 'import { BASE } from "./core.mjs";\nexport const B = BASE + 15;\n' },
  T4: { path: 'src/index.mjs', content: 'import { A } from "./a.mjs";\nimport { B } from "./b.mjs";\nexport const total = () => A + B;\n' },
};

test('runLayeredBrownfieldCoding resumes from layer checkpoint and skips completed layers', async t => {
  const { repoDir, worktreesRoot } = await createLayeredRepoFixture(t);
  let savedProgress = null;

  // Attempt 1: T1 commits and saves checkpoint; T3 fails in Layer 1 (and serial fallback).
  const attempt1Executed = [];
  const attempt1 = await runLayeredBrownfieldCoding({
    llmForRole: makeMockTaskLlm(LAYERED_FILES, attempt1Executed, 'T3'),
    repoPath: repoDir,
    requirements: 'Build core, A, B, and index',
    tasks: LAYERED_TASKS,
    worktreesRoot,
    runId: 'bf-resume-1',
    planRevision: 'plan-rev-1',
    enforceWriteScope: true,
    onLayerProgress: progress => { savedProgress = progress; },
  });
  assert.equal(attempt1.ok, false, 'Attempt 1 should fail at Layer 1 when T3 fails');
  assert.ok(savedProgress, 'Progress checkpoint should be saved before Layer 1 fails');
  assert.deepEqual(savedProgress.completedTaskIds, ['T1', 'T2']);

  // Attempt 2: resumes with savedProgress, must skip both T1 (Layer 0) and T2 (already merged in Layer 1).
  const attempt2Executed = [];
  const out = await runLayeredBrownfieldCoding({
    llmForRole: makeMockTaskLlm(LAYERED_FILES, attempt2Executed),
    repoPath: repoDir,
    requirements: 'Build core, A, B, and index',
    tasks: LAYERED_TASKS,
    worktreesRoot,
    runId: 'bf-resume-1',
    planRevision: 'plan-rev-1',
    resumeProgress: savedProgress,
    enforceWriteScope: true,
    onLayerProgress: progress => { savedProgress = progress; },
  });

  assert.equal(out.ok, true, out.summary);
  assert.ok(!attempt2Executed.includes('T1'), `T1 should be skipped on resume, got: ${attempt2Executed.join(',')}`);
  assert.ok(!attempt2Executed.includes('T2'), `T2 should be skipped on resume, got: ${attempt2Executed.join(',')}`);
  assert.deepEqual([...attempt2Executed].sort(), ['T3', 'T4']);
  const coreAfter = await readFile(path.join(out.worktreePath, 'src/core.mjs'), 'utf8');
  assert.match(coreAfter, /BASE = 5/u);
  assert.deepEqual(savedProgress.completedTaskIds, ['T1', 'T2', 'T3', 'T4']);
});

test('runLayeredBrownfieldCoding ignores stale layer checkpoint when planRevision changes', async t => {
  const { repoDir, worktreesRoot } = await createLayeredRepoFixture(t);
  let savedProgress = null;

  const attempt1 = await runLayeredBrownfieldCoding({
    llmForRole: makeMockTaskLlm(LAYERED_FILES, [], 'T3'),
    repoPath: repoDir,
    requirements: 'Build core, A, B, and index',
    tasks: LAYERED_TASKS,
    worktreesRoot,
    runId: 'bf-resume-stale',
    planRevision: 'plan-rev-old',
    enforceWriteScope: true,
    onLayerProgress: progress => { savedProgress = progress; },
  });
  assert.equal(attempt1.ok, false);
  assert.deepEqual(savedProgress?.completedTaskIds, ['T1', 'T2']);

  const executed = [];
  const out = await runLayeredBrownfieldCoding({
    llmForRole: makeMockTaskLlm(LAYERED_FILES, executed),
    repoPath: repoDir,
    requirements: 'Build core, A, B, and index',
    tasks: LAYERED_TASKS,
    worktreesRoot,
    runId: 'bf-resume-stale',
    planRevision: 'plan-rev-new',
    resumeProgress: savedProgress,
    enforceWriteScope: true,
  });

  assert.equal(out.ok, true, out.summary);
  assert.ok(executed.includes('T1'), 'T1 must re-run when planRevision changed');
});

test('buildPmPlanMessages repository prompt instructs shallow wide parallel DAG planning', () => {
  const messages = buildPmPlanMessages({
    requirements: 'Build offshore crane simulation',
    spec: { title: 'Offshore Crane', requirements: [{ id: 'REQ-01', title: 'Wave', description: 'Simulate waves' }] },
    repository: { techStack: 'unity', existingPaths: ['Assets/Scenes/SampleScene.unity'], testCommands: ['node scripts/run-unity-tests.mjs'] },
  });
  assert.match(messages[0].content, /SHALLOW, WIDE DAG/u);
  assert.match(messages[0].content, /parallelize independent tasks with disjoint writePaths/u);
});

test('OpenCode native reader runs meeting text-only and falls back cleanly on malformed_tool_call in review', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-oc-textonly-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const mockCli = path.join(dir, 'mock-opencode.cjs');
  await writeFile(mockCli, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
    const input = fs.readFileSync(0, 'utf8');
    const hasAuto = args.includes('--auto');
    const emit = x => console.log(JSON.stringify(x));
    if (input.includes('REVIEW_TRIGGER_MALFORMED') && hasAuto) {
      emit({ type: 'error', message: 'Model generated invalid JSON syntax and the output could not be parsed.' });
      process.exit(1);
    }
    emit({
      type: 'text',
      sessionID: 'ses-test',
      part: { text: JSON.stringify({ hasAuto, starPerm: cfg.permission?.['*'], readPerm: cfg.permission?.read || null, textOnlyLead: input.includes('Text-only') }) },
    });
    emit({ type: 'step_finish', sessionID: 'ses-test', part: { reason: 'stop', tokens: { input: 10, output: 10, cache: { read: 0 } } } });
  `);

  const launch = { key: 'opencode', command: process.execPath, prefix: [mockCli] };
  const run = { id: 'r1', projectId: 'p1' };

  const meetingReader = createNativeReader({ launch, model: 'google-ai-plan/gemini-4-neon', reasoningEffort: 'medium', run, role: 'spec', scope: { nodeId: 'meeting', files: [] } });
  const meetingRes = await meetingReader.chat({ messages: [{ role: 'user', content: 'analyze req' }], purpose: 'meeting_seat_architect', jsonMode: true });
  const meetingInfo = JSON.parse(meetingRes.content);
  assert.equal(meetingInfo.hasAuto, false);
  assert.equal(meetingInfo.starPerm, 'deny');
  assert.equal(meetingInfo.readPerm, null);
  assert.equal(meetingInfo.textOnlyLead, true);

  const reviewReader = createNativeReader({ launch, model: 'google-ai-plan/gemini-4-neon', reasoningEffort: 'medium', run, role: 'review', scope: { nodeId: 'review', files: [] } });
  const reviewRes = await reviewReader.chat({ messages: [{ role: 'user', content: 'REVIEW_TRIGGER_MALFORMED' }], purpose: 'review', jsonMode: true });
  const reviewInfo = JSON.parse(reviewRes.content);
  assert.equal(reviewInfo.hasAuto, false, 'Should fall back to text-only mode when read-only tool call hits invalid JSON syntax');
  assert.equal(reviewInfo.starPerm, 'deny');
});

test('createCheckpoint stages only explicit paths and disables Git LFS rewrites on untouched binaries', async t => {
  const { repoDir } = await createLayeredRepoFixture(t);
  await writeFile(path.join(repoDir, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n');
  await writeFile(path.join(repoDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await gitCmd(repoDir, ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'add', '-A']);
  await gitCmd(repoDir, ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'commit', '-m', 'add raw png']);
  const baseSha = await gitCmd(repoDir, ['rev-parse', 'HEAD']);

  await writeFile(path.join(repoDir, 'src/core.mjs'), 'export const BASE = 99;\n');
  await writeFile(path.join(repoDir, 'untracked-sidecar.txt'), 'ignore me\n');
  await createCheckpoint({ worktreePath: repoDir, runId: 'lfs-test', nodeId: 'coding', paths: ['src/core.mjs'] });
  const diff = await diffSinceCommit({ worktreePath: repoDir, baseCommitSha: baseSha });
  assert.deepEqual(diff.changedFiles, ['src/core.mjs']);
});

test('isWindowsUnitySandbox detects Unity projects only on win32', async t => {
  const plain = await mkdtemp(path.join(os.tmpdir(), 'tf-plain-'));
  const unity = await mkdtemp(path.join(os.tmpdir(), 'tf-unity-'));
  t.after(async () => {
    await rm(plain, { recursive: true, force: true, maxRetries: 5 });
    await rm(unity, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal(isWindowsUnitySandbox(plain, 'win32'), false);

  await mkdir(path.join(unity, 'ProjectSettings'), { recursive: true });
  await writeFile(path.join(unity, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.5f1\n');
  assert.equal(isWindowsUnitySandbox(unity, 'win32'), true);
  assert.equal(isWindowsUnitySandbox(unity, 'linux'), false);
});

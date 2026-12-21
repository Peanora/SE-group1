import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { RESCUE_REF_PREFIX } from '../lib/core/contracts.mjs';
import {
  createCheckpoint,
  diffSinceCommit,
  inspectLocalGitRepo,
  provisionWorktree,
  removeWorktree,
  resolveInsideWorktree,
  rewindToCheckpoint,
} from '../lib/runtime/git-worktree.mjs';
import { runBrownfieldDeliveryStep } from '../lib/agentic/brownfield.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createSampleGitRepo(prefix) {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test Author']);
  git(repoDir, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'sample-brownfield-repo',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test math.test.mjs' },
  }, null, 2));
  await writeFile(path.join(repoDir, 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  await writeFile(
    path.join(repoDir, 'math.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n`,
  );
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);
  const head = git(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, head };
}

test('git-worktree enforces path confinement, detects commit drift (409), creates checkpoints, and rewinds with rescue ref', async t => {
  const { repoDir, head } = await createSampleGitRepo('wt-unit-repo-');
  const wtRoot = await mkdtemp(path.join(os.tmpdir(), 'wt-unit-root-'));
  let worktreePath = null;
  t.after(async () => {
    if (worktreePath) {
      await removeWorktree({ repoPath: repoDir, worktreePath, keepBranch: false, branchName: 'taskflow/run-rewind-1' });
    }
    await rm(wtRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  const info = await inspectLocalGitRepo({ repoPath: repoDir, expectedCommit: head });
  assert.equal(info.sourceCommit, head);
  assert.equal(info.defaultBranch, 'main');
  assert.ok(info.existingPaths.includes('math.mjs'));
  assert.equal(info.testCommands[0].command, 'npm test');

  // Commit drift must throw 409
  await assert.rejects(
    inspectLocalGitRepo({ repoPath: repoDir, expectedCommit: '0'.repeat(40) }),
    err => err.status === 409,
  );

  const wt = await provisionWorktree({ repoPath: repoDir, worktreesRoot: wtRoot, runId: 'run-rewind-1', baseCommit: head });
  worktreePath = wt.worktreePath;

  // Path confinement checks
  assert.throws(() => resolveInsideWorktree(worktreePath, '../escape.txt'), err => err.status === 403);
  assert.throws(() => resolveInsideWorktree(worktreePath, '.git/config'), err => err.status === 403);
  assert.throws(() => resolveInsideWorktree(worktreePath, 'bad\0file.js'), err => err.status === 403);

  // Checkpoint 1 (good change)
  await writeFile(path.join(worktreePath, 'math.mjs'), 'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n');
  const cp1 = await createCheckpoint({ worktreePath, runId: 'run-rewind-1', nodeId: 'coding', message: 'feat: add sub' });
  assert.ok(cp1.changedFiles.includes('math.mjs'));

  // Bad uncommitted edit -> rewind back to cp1 while preserving failed state in rescue ref
  await writeFile(path.join(worktreePath, 'math.mjs'), 'BROKEN SYNTAX {{{');
  const rewound = await rewindToCheckpoint({ worktreePath, runId: 'run-rewind-1', targetCommitSha: cp1.commitSha });
  assert.ok(rewound.rescueRef.startsWith(RESCUE_REF_PREFIX));
  assert.equal(rewound.restoredCommitSha, cp1.commitSha);
  const restoredText = await readFile(path.join(worktreePath, 'math.mjs'), 'utf8');
  assert.match(restoredText, /export function sub/u);
  // Rescue ref actually exists in Git and preserves the broken commit
  const rescueCommit = git(worktreePath, ['rev-parse', '--verify', rewound.rescueRef]);
  assert.match(rescueCommit, /^[a-f0-9]{40}$/u);

  const diff = await diffSinceCommit({ worktreePath, baseCommitSha: head });
  assert.deepEqual(diff.changedFiles, ['math.mjs']);
  assert.match(diff.patch, /\+export function sub/u);

  // Host repository must stay completely clean and unchanged on original HEAD
  assert.equal(git(repoDir, ['rev-parse', 'HEAD']), head);
  assert.equal(git(repoDir, ['status', '--short']), '');
});

test('runBrownfieldDeliveryStep edits existing repo in isolated worktree, runs real npm test, and leaves host repo clean', async t => {
  const { repoDir, head } = await createSampleGitRepo('bf-repo-');
  const wtRoot = await mkdtemp(path.join(os.tmpdir(), 'bf-wt-'));
  let wtPath = null;
  let wtBranch = null;
  t.after(async () => {
    if (wtPath) {
      await removeWorktree({ repoPath: repoDir, worktreePath: wtPath, keepBranch: false, branchName: wtBranch });
    }
    await rm(wtRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  let turn = 0;
  const mockLlm = {
    async chat({ purpose }) {
      turn += 1;
      const receipt = { role: 'coding', purpose, model: 'mock-bf', finishReason: 'stop', inputTokens: 30, outputTokens: 20, usageKnown: true, durationMs: 2, error: null };
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'math.mjs' }) } },
            {
              id: 'c2',
              function: {
                name: 'edit_file',
                arguments: JSON.stringify({
                  path: 'math.mjs',
                  target: 'export function add(a, b) { return a + b; }',
                  replacement: 'export function add(a, b) { return a + b; }\nexport function multiply(a, b) { return a * b; }',
                }),
              },
            },
            {
              id: 'c3',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'math.test.mjs',
                  content: `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, multiply } from './math.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\ntest('multiply', () => assert.equal(multiply(3, 4), 12));\n`,
                }),
              },
            },
          ],
          receipt,
        };
      }
      if (turn === 2) {
        return {
          content: '',
          toolCalls: [{ id: 'c4', function: { name: 'run_tests', arguments: '{}' } }],
          receipt,
        };
      }
      return {
        content: '',
        toolCalls: [{ id: 'c5', function: { name: 'finish', arguments: JSON.stringify({ summary: '已新增 multiply 函数并补齐单测。' }) } }],
        receipt,
      };
    },
  };

  const result = await runBrownfieldDeliveryStep({
    llm: mockLlm,
    repoPath: repoDir,
    sourceCommit: head,
    requirements: '为 math.mjs 新增 multiply(a, b) 乘法函数并补充单元测试。',
    worktreesRoot: wtRoot,
    runId: 'run-bf-1',
  });
  wtPath = result.worktreePath;
  wtBranch = result.branchName;

  assert.equal(result.ok, true);
  assert.equal(result.testResult.ok, true);
  assert.equal(result.testResult.exitCode, 0);
  assert.ok(result.diff.changedFiles.includes('math.mjs'));
  assert.ok(result.diff.changedFiles.includes('math.test.mjs'));
  assert.match(result.diff.patch, /\+export function multiply/u);
  // Original host repo untouched!
  assert.equal(git(repoDir, ['rev-parse', 'HEAD']), head);
  assert.equal(git(repoDir, ['status', '--short']), '');
  const hostMath = await readFile(path.join(repoDir, 'math.mjs'), 'utf8');
  assert.ok(!hostMath.includes('multiply'));
});

test('inspectLocalGitRepo autoInit initializes empty, Unity, and zero-commit directories while preserving default read-only check', async (t) => {
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'tf-autoinit-empty-'));
  const unityDir = await mkdtemp(path.join(os.tmpdir(), 'tf-autoinit-unity-'));
  const zeroCommitDir = await mkdtemp(path.join(os.tmpdir(), 'tf-autoinit-zero-'));
  t.after(async () => {
    await rm(emptyDir, { recursive: true, force: true });
    await rm(unityDir, { recursive: true, force: true });
    await rm(zeroCommitDir, { recursive: true, force: true });
  });

  // Default (autoInit: false) remains read-only and rejects non-git directories
  await assert.rejects(() => inspectLocalGitRepo({ repoPath: emptyDir }), /不是有效的 Git 仓库/);

  // 1. Empty directory gets git init + empty baseline commit
  const emptyInspected = await inspectLocalGitRepo({ repoPath: emptyDir, autoInit: true });
  assert.equal(emptyInspected.initialized, true);
  assert.match(emptyInspected.sourceCommit, /^[0-9a-f]{40}$/u);
  assert.deepEqual(emptyInspected.existingPaths, []);

  // Re-inspecting an already initialized repo does not re-initialize
  const secondInspect = await inspectLocalGitRepo({ repoPath: emptyDir, autoInit: true });
  assert.equal(secondInspect.initialized, false);
  assert.equal(secondInspect.sourceCommit, emptyInspected.sourceCommit);

  // 2. Non-git Unity directory gets git init + .gitignore excluding Library/ + commits source files
  await mkdir(path.join(unityDir, 'ProjectSettings'), { recursive: true });
  await mkdir(path.join(unityDir, 'Assets'), { recursive: true });
  await mkdir(path.join(unityDir, 'Library'), { recursive: true });
  await writeFile(path.join(unityDir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0.0f1\n');
  await writeFile(path.join(unityDir, 'Assets', 'README.md'), '# Unity Sim\n');
  await writeFile(path.join(unityDir, 'Library', 'huge-cache.bin'), 'cache-data');

  const unityInspected = await inspectLocalGitRepo({ repoPath: unityDir, autoInit: true });
  assert.equal(unityInspected.initialized, true);
  assert.equal(unityInspected.techStack, 'unity');
  assert.ok(unityInspected.existingPaths.includes('ProjectSettings/ProjectVersion.txt'));
  assert.ok(unityInspected.existingPaths.includes('Assets/README.md'));
  assert.ok(!unityInspected.existingPaths.some((p) => p.startsWith('Library/')));

  // 3. Existing git repo with 0 commits gets baseline commit
  git(zeroCommitDir, ['init', '-b', 'main']);
  await writeFile(path.join(zeroCommitDir, 'notes.txt'), 'hello\n');
  await assert.rejects(() => inspectLocalGitRepo({ repoPath: zeroCommitDir }), /尚无任何提交/);
  const zeroInspected = await inspectLocalGitRepo({ repoPath: zeroCommitDir, autoInit: true });
  assert.equal(zeroInspected.initialized, true);
  assert.ok(zeroInspected.existingPaths.includes('notes.txt'));
});

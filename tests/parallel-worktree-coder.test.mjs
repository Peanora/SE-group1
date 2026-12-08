import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { inspectLocalGitRepo, mergeWorktreeBranch } from '../lib/runtime/git-worktree.mjs';
import { runBrownfieldDeliveryStep } from '../lib/agentic/brownfield.mjs';
import { runParallelWorktreeCoding, selectParallelWorktreeBatch } from '../lib/agentic/parallel-coder.mjs';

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
  const head = await git(dir, ['rev-parse', 'HEAD']);
  return { dir, head };
}

test('inspectLocalGitRepo detects python, go, and rust tech stacks & test commands', async t => {
  const py = await initTempRepo('tf-py-', {
    'pyproject.toml': '[project]\nname = "demo"\n',
    'app/main.py': 'def run():\n    return 1\n',
  });
  const go = await initTempRepo('tf-go-', {
    'go.mod': 'module example.com/demo\n\ngo 1.22\n',
    'main.go': 'package main\nfunc main() {}\n',
  });
  const rs = await initTempRepo('tf-rs-', {
    'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
    'src/main.rs': 'fn main() {}\n',
  });
  t.after(async () => {
    await rm(py.dir, { recursive: true, force: true });
    await rm(go.dir, { recursive: true, force: true });
    await rm(rs.dir, { recursive: true, force: true });
  });

  const pyInfo = await inspectLocalGitRepo({ repoPath: py.dir });
  assert.equal(pyInfo.techStack, 'python');
  assert.ok(pyInfo.testCommands.some(c => c.command === 'pytest'));
  assert.ok(pyInfo.entryPoints.includes('app/main.py'));

  const goInfo = await inspectLocalGitRepo({ repoPath: go.dir });
  assert.equal(goInfo.techStack, 'go');
  assert.ok(goInfo.testCommands.some(c => c.command === 'go test ./...'));

  const rsInfo = await inspectLocalGitRepo({ repoPath: rs.dir });
  assert.equal(rsInfo.techStack, 'rust');
  assert.ok(rsInfo.testCommands.some(c => c.command === 'cargo test'));
});

test('brownfield tools support grep_search, edit_file numbered-snippet hint, and startLine/endLine fallback', async t => {
  const repo = await initTempRepo('tf-tools-', {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/calc.mjs': 'export function add(a, b) {\n  return a + b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n',
    'test/calc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, mul } from '../src/calc.mjs';\ntest('ops', () => { assert.equal(add(2, 3), 5); assert.equal(mul(3, 4), 12); });\n",
  });
  const worktreesRoot = await mkdtemp(path.join(os.tmpdir(), 'tf-wt-tools-'));
  t.after(async () => {
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(repo.dir, { recursive: true, force: true });
  });

  let turn = 0;
  let observedGrep = null;
  let observedHint = null;
  const mockLlm = {
    async chat({ messages }) {
      turn += 1;
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'c1', function: { name: 'grep_search', arguments: JSON.stringify({ pattern: 'function mul' }) } }],
          receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
        };
      }
      if (turn === 2) {
        observedGrep = JSON.parse(messages[messages.length - 1].content);
        // Deliberately trigger exact mismatch to inspect numbered snippet hint
        return {
          content: '',
          toolCalls: [{ id: 'c2', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/calc.mjs', target: 'NON_EXISTENT_LINE', replacement: 'x' }) } }],
          receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
        };
      }
      if (turn === 3) {
        observedHint = JSON.parse(messages[messages.length - 1].content);
        // Recover cleanly using startLine/endLine fallback
        return {
          content: '',
          toolCalls: [{
            id: 'c3',
            function: {
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'src/calc.mjs',
                startLine: 5,
                endLine: 7,
                replacement: 'export function mul(a, b) {\n  return Number(a) * Number(b);\n}',
              }),
            },
          }],
          receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
        };
      }
      return {
        content: '',
        toolCalls: [{ id: 'c4', function: { name: 'finish', arguments: JSON.stringify({ summary: 'Edited via line range' }) } }],
        receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
      };
    },
  };

  const out = await runBrownfieldDeliveryStep({
    llm: mockLlm,
    repoPath: repo.dir,
    requirements: 'Harden mul inputs',
    worktreesRoot,
    runId: 'tools-run',
  });

  assert.equal(out.ok, true);
  assert.equal(observedGrep.ok, true);
  assert.equal(observedGrep.matches[0].path, 'src/calc.mjs');
  assert.equal(observedGrep.matches[0].line, 5);
  assert.equal(observedHint.ok, false);
  assert.match(observedHint.numberedSnippet, /5: export function mul/);
  assert.match(out.diff.patch, /Number\(a\) \* Number\(b\)/);
});

test('runParallelWorktreeCoding runs 2 concurrent worktrees, auto-merges, verifies, and safely merges back to host', async t => {
  const repo = await initTempRepo('tf-par-', {
    'package.json': JSON.stringify({ name: 'par-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/math.mjs': 'export function add(a, b) { return a + b; }\n',
    'src/format.mjs': 'export function label(x) { return String(x); }\n',
    'test/all.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.mjs';\nimport { label } from '../src/format.mjs';\ntest('base', () => { assert.equal(add(1, 2), 3); assert.equal(label(5), '5'); });\n",
  });
  const worktreesRoot = await mkdtemp(path.join(os.tmpdir(), 'tf-wt-par-'));
  t.after(async () => {
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(repo.dir, { recursive: true, force: true });
  });

  const tasks = [
    { id: 'T1', title: 'Add sub to math', writePaths: ['src/math.mjs'], dependsOn: [] },
    { id: 'T2', title: 'Add shout to format', writePaths: ['src/format.mjs'], dependsOn: [] },
    { id: 'T3', title: 'Overlapping task skipped from batch', writePaths: ['src/math.mjs'], dependsOn: [] },
  ];
  const batch = selectParallelWorktreeBatch(tasks);
  assert.deepEqual(batch.map(x => x.id), ['T1', 'T2']);

  const llmForRole = (_role, task) => {
    let step = 0;
    return {
      async chat() {
        step += 1;
        if (step === 1) {
          if (task.id === 'T1') {
            return {
              content: '',
              toolCalls: [{
                id: 't1-1',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'src/math.mjs',
                    content: 'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n',
                  }),
                },
              }],
              receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
            };
          }
          return {
            content: '',
            toolCalls: [{
              id: 't2-1',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'src/format.mjs',
                  content: 'export function label(x) { return String(x); }\nexport function shout(x) { return String(x).toUpperCase(); }\n',
                }),
              },
            }],
            receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: `${task.id}-done`, function: { name: 'finish', arguments: JSON.stringify({ summary: `${task.id} done` }) } }],
          receipt: { model: 'mock', inputTokens: 5, outputTokens: 5, durationMs: 5 },
        };
      },
    };
  };

  const res = await runParallelWorktreeCoding({
    llmForRole,
    repoPath: repo.dir,
    requirements: 'Parallel feature update',
    tasks: batch,
    worktreesRoot,
    runId: 'par-ok',
  });

  assert.equal(res.ok, true);
  assert.equal(res.parallelSummary.enabled, true);
  assert.equal(res.parallelSummary.workerCount, 2);
  assert.deepEqual(res.parallelSummary.conflicts, []);
  assert.ok(res.parallelSummary.mergedCommitSha);
  assert.deepEqual(res.diff.changedFiles.sort(), ['src/format.mjs', 'src/math.mjs']);

  // Host repo HEAD must remain untouched prior to explicit merge
  assert.equal(await git(repo.dir, ['rev-parse', 'HEAD']), repo.head);

  // Dirty host repo must be rejected (409) before merge
  await writeFile(path.join(repo.dir, 'UNTRACKED.txt'), 'dirty', 'utf8');
  await assert.rejects(
    () => mergeWorktreeBranch({ repoPath: repo.dir, branchName: res.branchName }),
    err => err.status === 409,
  );
  await rm(path.join(repo.dir, 'UNTRACKED.txt'));

  // Clean host repo merges candidate branch cleanly
  const merged = await mergeWorktreeBranch({
    repoPath: repo.dir,
    branchName: res.branchName,
    expectedHeadCommit: repo.head,
  });
  assert.equal(merged.merged, true);
  assert.equal(merged.targetBranch, 'main');
  const mathAfter = await readFile(path.join(repo.dir, 'src/math.mjs'), 'utf8');
  const formatAfter = await readFile(path.join(repo.dir, 'src/format.mjs'), 'utf8');
  assert.match(mathAfter, /export function sub/);
  assert.match(formatAfter, /export function shout/);
});

test('runParallelWorktreeCoding fails closed on overlapping merge conflict without polluting host repo', async t => {
  const repo = await initTempRepo('tf-conflict-', {
    'package.json': JSON.stringify({ name: 'c-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/shared.mjs': 'export const MODE = "base";\n',
  });
  const worktreesRoot = await mkdtemp(path.join(os.tmpdir(), 'tf-wt-conflict-'));
  t.after(async () => {
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(repo.dir, { recursive: true, force: true });
  });

  const tasks = [
    { id: 'C1', title: 'Set mode A', writePaths: ['src/shared.mjs'] },
    { id: 'C2', title: 'Set mode B', writePaths: ['src/shared.mjs'] },
  ];

  const llmForRole = (_role, task) => {
    let step = 0;
    return {
      async chat() {
        step += 1;
        if (step === 1) {
          return {
            content: '',
            toolCalls: [{
              id: `${task.id}-w`,
              function: {
                name: 'write_file',
                arguments: JSON.stringify({
                  path: 'src/shared.mjs',
                  content: `export const MODE = "${task.id}";\n`,
                }),
              },
            }],
            receipt: { model: 'mock', inputTokens: 5, outputTokens: 5, durationMs: 2 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: `${task.id}-f`, function: { name: 'finish', arguments: JSON.stringify({ summary: 'done' }) } }],
          receipt: { model: 'mock', inputTokens: 5, outputTokens: 5, durationMs: 2 },
        };
      },
    };
  };

  const res = await runParallelWorktreeCoding({
    llmForRole,
    repoPath: repo.dir,
    requirements: 'Conflicting edits',
    tasks,
    worktreesRoot,
    runId: 'par-conflict',
    enforceWriteScope: false,
  });

  assert.equal(res.ok, false);
  assert.equal(res.parallelSummary.mergedCommitSha, null);
  assert.ok(res.parallelSummary.conflicts.includes('src/shared.mjs'));
  assert.equal(await git(repo.dir, ['rev-parse', 'HEAD']), repo.head);
});

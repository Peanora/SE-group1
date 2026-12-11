import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import test from 'node:test';
import { runAgenticCoder, commitCandidateWorkspace } from '../lib/agentic/coder.mjs';
import { buildCoderUserPrompt } from '../lib/agentic/prompts/coder.mjs';
import { buildReviewMessages, REVIEW_SEATS } from '../lib/agentic/prompts/review.mjs';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';
import { buildReviewScope } from '../lib/agentic/review/scope.mjs';
import { verifyIssueEvidence } from '../lib/agentic/review/evidence.mjs';
import { runWorkflowSchedule } from '../lib/agentic/workflow/scheduler.mjs';
import { applyProjectFiles, readProjectFiles } from '../lib/runtime/project-files.mjs';
import { removeWorktree } from '../lib/runtime/git-worktree.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const DB = { path: 'src/db.mjs', content: 'export const schema = "items";\n' };
const APP = { path: 'src/app.mjs', content: 'export async function createApp() { return {}; }\n' };
const ITEMS = { path: 'src/items.mjs', content: 'export const items = ["worker"];\n' };
const UI = { path: 'public/app.js', content: 'const items = [];\n' };
const BASE_UI = { path: 'public/base.js', content: 'const existing = true;\n' };
const UNIT_TEST = { path: 'tests/app.test.mjs', content: 'import test from "node:test"; test("app", () => {});\n' };

async function localRuntime() {
  const server = http.createServer((_request, response) => response.end('items'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { exitCode: 0, sourceUnchanged: true, terminationConfirmed: true };
    },
  };
}

async function testRoot(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'w3-dev-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return rootDir;
}

function plan(lastPaths = [UI.path]) {
  return {
    taskPlan: { tasks: [
      { id: 'TASK-001', title: 'Freeze DB contract', writePaths: [DB.path] },
      { id: 'TASK-002', title: 'Implement items', writePaths: [ITEMS.path], dependsOn: ['TASK-001'] },
      { id: 'TASK-003', title: 'Implement UI', writePaths: lastPaths, dependsOn: ['TASK-001'] },
    ] },
    layeredPlan: { layers: [{ layer: 0, taskIds: ['TASK-001'] }, { layer: 1, taskIds: ['TASK-002', 'TASK-003'] }] },
  };
}

const write = file => ['write_file', file];
const finish = file => ['finish', { summary: 'Ready', checklistSelfCheck: buildValidCodingChecklist(file.path, file.content) }];

function reply(purpose, calls, withReceipt = true) {
  const toolCalls = calls.map(([name, args], index) => ({
    name, arguments: args, argumentsText: JSON.stringify(args), id: `${purpose}-${index}`, parseError: null,
  }));
  const receipt = { role: 'coding', purpose, model: 'mock-w3', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1 };
  return { content: '', toolCalls, finishReason: 'tool_calls', ...(withReceipt ? { receipt } : {}) };
}

function createBarrier(expected) {
  const { promise, resolve } = Promise.withResolvers();
  let active = 0;
  let maxConcurrent = 0;
  return {
    get maxConcurrent() { return maxConcurrent; },
    async arrive() {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      if (active === expected) resolve();
      let timer;
      try {
        await Promise.race([promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Handlers did not overlap.')), 8000);
        })]);
      } finally {
        clearTimeout(timer);
        active--;
      }
    },
  };
}

function runCoder(rootDir, chat, options = {}) {
  return runAgenticCoder({
    rootDir, llm: { chat }, requirements: 'Build an items workspace.', useSandbox: false,
    startRuntime: localRuntime, maxTurns: 12, timeoutMs: 45_000, ...options,
  });
}

test('greenfield workers overlap, preserve the frozen base, and record exact per-task actuals', async t => {
  const rootDir = await testRoot(t);
  const barrier = createBarrier(2);
  const events = [];
  const tracer = { log: (_node, _level, event) => events.push(event), recordPrompt() {}, registerArtifact() {} };
  const result = await runCoder(rootDir, async ({ messages, purpose }) => {
    if (purpose.startsWith('coding_layer_0')) return reply(purpose, [write(DB), write(APP), finish(DB)]);
    const prompt = messages[1].content;
    assert.match(prompt, /Enforced Write Scope/u);
    assert.match(prompt, /Repo Map[\s\S]+src\/db\.mjs/u);
    assert.match(prompt, /feat\(layer-0\)/u);
    const itemsWorker = prompt.includes('TASK-002');
    const firstTurn = messages.length === 2;
    if (firstTurn) await barrier.arrive();
    if (itemsWorker && firstTurn) {
      return reply(purpose, [['read_file', { path: DB.path, startLine: 1, endLine: 1 }]], false);
    }
    if (itemsWorker) {
      const read = JSON.parse(messages.at(-1).content);
      assert.equal(read.startLine, 1);
      assert.equal(read.content, DB.content.trimEnd());
    }
    const target = itemsWorker ? ITEMS : UI;
    return reply(purpose, [write(target), finish(target)]);
  }, { ...plan(), tracer });

  assert.equal(result.status, 'completed', result.error);
  assert.equal(barrier.maxConcurrent, 2);
  assert.deepEqual(result.parallelLayers.map(layer => [layer.layer, layer.mode, layer.workerCount]), [[1, 'sub_workflow_parallel', 2]]);
  assert.equal(result.layerCommits[1].stageModelCalls, 3);
  assert.equal(result.receipts.length, 3);
  assert.equal(result.selfChecks.length, 1);
  assert.equal(result.selfChecks[0].ok, true);
  assert.ok(events.includes('parallel_subworkflow_start'));
  assert.ok(events.includes('parallel_subworkflow_merged'));
  for (const [id, file, calls] of [['TASK-002', ITEMS, 2], ['TASK-003', UI, 1]]) {
    const actual = result.taskStatuses[id];
    assert.equal(actual.modelCalls, calls);
    assert.equal(actual.status, 'passed');
    assert.equal(actual.subWorkflow, true);
    assert.deepEqual(actual.writtenFiles, [file.path]);
    assert.ok(Number.isFinite(actual.durationMs));
    assert.match(actual.commitSha, /^[0-9a-f]{40}$/u);
    assert.equal(await readFile(path.join(result.workspace, file.path), 'utf8'), file.content);
    assert.ok(result.codingChecklists.some(check => check.taskId === id && check.checklist.ok));
  }
  assert.equal((await readdir(rootDir)).some(name => name.startsWith('agentic-worktrees-')), false);
  const refs = execFileSync('git', ['branch', '--list', 'taskflow/greenfield-*'], { cwd: result.workspace, encoding: 'utf8' });
  assert.equal(refs, '');
});

test('a scoped Dev rejects writes, patches, edits, and deletions before touching unowned files', async t => {
  const result = await runCoder(await testRoot(t), async ({ messages, purpose }) => {
    if (messages.length === 2) {
      return reply(purpose, [
        write(UI),
        ['edit_file', { path: BASE_UI.path, target: 'true', replacement: 'false' }],
        ['patch_file', { path: BASE_UI.path, target: 'true', replacement: 'false' }],
        ['delete_file', { path: BASE_UI.path }],
        write({ ...ITEMS, path: './src\\items.mjs' }),
      ]);
    }
    const outputs = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    for (const output of outputs.slice(0, 4)) {
      assert.match(output.error, /^Out-of-scope write rejected: "public\/.+" is outside allowedWritePaths \["src\/items.mjs"\]$/u);
    }
    assert.equal(outputs[4].ok, true);
    return reply(purpose, [finish(ITEMS)]);
  }, { allowedWritePaths: ['./src\\items.mjs'], subWorkflow: true, initialFiles: [APP, BASE_UI] });
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.files.find(file => file.path === BASE_UI.path), BASE_UI);
  await assert.rejects(readFile(path.join(result.workspace, UI.path)), { code: 'ENOENT' });
});

test('layers with overlapping write paths fall back to a serial Dev', async t => {
  const calls = [];
  const result = await runCoder(await testRoot(t), async ({ purpose }) => {
    calls.push(purpose);
    return purpose.startsWith('coding_layer_0')
      ? reply(purpose, [write(DB), write(APP), finish(DB)])
      : reply(purpose, [write(ITEMS), finish(ITEMS)]);
  }, plan([ITEMS.path]));
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(calls, ['coding_layer_0_turn_1', 'coding_layer_1_turn_2']);
  assert.deepEqual(result.parallelLayers, []);
  assert.equal(result.selfChecks.at(-1).ok, true);
});

test('a task left out of the disjoint batch reads both merged workers before editing', async t => {
  const setup = plan();
  const leftover = { id: 'TASK-004', title: 'Finish items integration', writePaths: [ITEMS.path], dependsOn: ['TASK-001'] };
  setup.taskPlan.tasks.push(leftover);
  setup.layeredPlan.layers[1].taskIds.push(leftover.id);
  const integrated = { ...ITEMS, content: 'export const items = ["integrated"];\n' };
  const result = await runCoder(await testRoot(t), async ({ messages, purpose }) => {
    if (purpose.startsWith('coding_layer_0')) return reply(purpose, [write(DB), write(APP), finish(DB)]);
    if (messages[1].content.includes(leftover.id)) {
      assert.match(messages[1].content, /public\/app\.js \(\d+L\)/u);
      return reply(purpose, [write(integrated), finish(integrated)]);
    }
    const file = messages[1].content.includes('TASK-002') ? ITEMS : UI;
    return reply(purpose, [write(file), finish(file)]);
  }, setup);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.parallelLayers[0].workers.map(worker => worker.taskId), ['TASK-002', 'TASK-003']);
  assert.equal(result.taskStatuses[leftover.id].modelCalls, 1);
  assert.deepEqual(result.files.find(file => file.path === ITEMS.path), integrated);
  assert.equal(result.selfChecks.length, 1);
});

test('a merge conflict aborts and leaves the integration tree at its pre-merge content', async t => {
  const rootDir = await testRoot(t);
  const hostItems = { ...ITEMS, content: 'export const items = ["integration"];\n' };
  const result = await runCoder(rootDir, async ({ messages, purpose }) => {
    if (purpose.startsWith('coding_layer_0')) return reply(purpose, [write(DB), write(APP), finish(DB)]);
    if (messages[1].content.includes('TASK-003')) return reply(purpose, [write(UI), finish(UI)]);
    const candidate = (await readdir(rootDir)).find(name => name.startsWith('agentic-candidate-'));
    const workspace = path.join(rootDir, candidate);
    await applyProjectFiles({ workspace, files: [hostItems] });
    await commitCandidateWorkspace({ workspace, files: await readProjectFiles(workspace), appendCommit: true, commitMessage: 'Independent integration edit' });
    return reply(purpose, [write(ITEMS), finish(ITEMS)]);
  }, plan());
  assert.equal(result.status, 'failed');
  assert.match(result.error, /merge aborted[\s\S]+conflict[\s\S]+src\/items\.mjs/iu);
  assert.deepEqual(result.files.find(file => file.path === ITEMS.path), hostItems);
  await assert.rejects(readFile(path.join(result.workspace, '.git', 'MERGE_HEAD')), { code: 'ENOENT' });
  assert.equal((await readdir(rootDir)).some(name => name.startsWith('agentic-worktrees-')), false);
});

test('post-commit scope verification blocks filesystem changes outside a worker tool session', async t => {
  const rootDir = await testRoot(t);
  const result = await runCoder(rootDir, async ({ messages, purpose }) => {
    if (purpose.startsWith('coding_layer_0')) return reply(purpose, [write(DB), write(APP), write(UNIT_TEST), finish(DB)]);
    const file = messages[1].content.includes('TASK-002') ? ITEMS : UI;
    return reply(purpose, [write(file), finish(file)]);
  }, {
    ...plan(),
    async runTests({ workspace, files }) {
      if (files.some(file => file.path === ITEMS.path)) await applyProjectFiles({ workspace, files: [BASE_UI] });
      return { ok: true, passed: 1, failed: 0 };
    },
  });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /TASK-002 changed files outside allowedWritePaths: public\/base\.js/u);
  assert.equal(result.files.some(file => file.path === BASE_UI.path || file.path === UI.path), false);
});

test('scheduler overlaps only opted-in same-layer handlers and merges their independent updates', async () => {
  const barrier = createBarrier(2);
  const events = [];
  function parallel(key) {
    return {
      parallelSafe: true,
      shouldRun: () => true,
      async run(ctx) {
        await barrier.arrive();
        assert.deepEqual(ctx.other, {});
        return { ...ctx, [key]: key };
      },
    };
  }
  function serial(key, parallelSafe) {
    return {
      parallelSafe, shouldRun: () => true,
      async run(ctx) {
        events.push(`${key} start`);
        await new Promise(resolve => setImmediate(resolve));
        events.push(`${key} end`);
        return { ...ctx, [key]: key };
      },
    };
  }
  const result = await runWorkflowSchedule({
    layers: [['a', 'b'], ['c', 'd']], ctx: { other: {} },
    handlersById: { a: parallel('a'), b: parallel('b'), c: serial('c', true), d: serial('d', false) },
  });
  assert.equal(barrier.maxConcurrent, 2);
  assert.deepEqual(events, ['c start', 'c end', 'd start', 'd end']);
  assert.deepEqual(result, { other: {}, a: 'a', b: 'b', c: 'c', d: 'd' });
});

test('scheduler rejects conflicting parallel updates without publishing a partial context', async () => {
  const ctx = { state: { count: 0 } };
  const handler = count => ({
    parallelSafe: true,
    shouldRun: () => true,
    async run(branch) {
      branch.state.count = count;
      return branch;
    },
  });
  await assert.rejects(runWorkflowSchedule({
    layers: [['a', 'b']], ctx, handlersById: { a: handler(1), b: handler(2) },
  }), /conflicting updates for "state"/u);
  assert.deepEqual(ctx, { state: { count: 0 } });
});

const executionResult = { allPassed: true, http: { status: 'passed' }, browserSuite: { status: 'passed' } };

function largeCandidate() {
  return Array.from({ length: 24 }, (_, index) => ({
    path: `src/part-${index}.mjs`,
    content: Array.from({ length: 64 }, (_, row) => `  // part-${index} row-${row + 1} ${'source data '.repeat(3)}`).join('\n'),
  }));
}

test('large rework and review prompts send bounded context with exact original source lines', async () => {
  const candidateFiles = largeCandidate();
  const affectedFile = candidateFiles[19];
  const failureFile = candidateFiles[21];
  const omittedFile = candidateFiles[22];
  const quote = '  // Edited evidence from the exact frozen source';
  const previousFiles = structuredClone(candidateFiles);
  const sourceLines = affectedFile.content.split('\n');
  sourceLines[46] = quote;
  affectedFile.content = sourceLines.join('\n');
  const feedback = { affectedFiles: [affectedFile.path], failures: [{ message: `Fix ${failureFile.path}:5` }] };
  const coderPrompt = buildCoderUserPrompt({ requirements: 'Rework', attempt: 2, existingFiles: candidateFiles, feedback });
  assert.ok(coderPrompt.length < 19_000);
  assert.match(coderPrompt, /Repo Map/u);
  assert.match(coderPrompt, /read_file\(path, startLine, endLine\)/u);
  assert.ok(coderPrompt.includes(affectedFile.content));
  assert.ok(coderPrompt.includes(failureFile.content));
  assert.ok(!coderPrompt.includes(omittedFile.content));

  const scope = buildReviewScope({ candidateFiles, previousFiles });
  const options = { requirements: 'Review', candidateFiles, executionResult, httpTestCode: '', browserTestCode: '' };
  const prompt = buildReviewMessages({ ...options, reviewScope: scope })[1].content;
  assert.ok(prompt.length < 20_000);
  const payload = JSON.parse(prompt);
  assert.match(payload.repoMap, /Repo Map/u);
  const excerpt = payload.candidateFiles.find(file => file.path === affectedFile.path);
  assert.ok(excerpt.content.includes(`47: ${quote}`));
  assert.equal(verifyIssueEvidence({ path: affectedFile.path, startLine: 47, endLine: 47, quote }, candidateFiles).status, 'verified');

  const seatPrompts = [];
  const outcome = await reviewCandidateAndTests({
    ...options, previousCandidateFiles: previousFiles,
    llm: { async chat({ messages }) {
      seatPrompts.push(JSON.parse(messages[1].content));
      return { content: JSON.stringify({ verdict: 'pass', checklist: buildValidReviewChecklist(), issues: [] }) };
    } },
  });
  assert.equal(outcome.complete, true);
  assert.equal(seatPrompts.length, REVIEW_SEATS.length);
  assert.ok(seatPrompts.every(seat => seat.candidateFiles.some(file => file.content.includes(`47: ${quote}`))));
});

test('parallel greenfield worktrees succeed under a deeply nested Unicode rootDir without GIT_DIR overflow', async t => {
  const outer = await testRoot(t);
  let deepRoot = path.join(
    outer, '学习资料绝密目录', '不要点开测试路径', '软件工程期末大作业', 'teamwork', 'output',
    'eval-gemini-dualtrack', 'complex-02-post-fix', 'workspaces', '02-stateful-workflow-full',
  );
  while (Buffer.byteLength(path.join(deepRoot, 'agentic-worktrees-000000', 'wt-gf-0123456789abcdef-0', '.git'), 'utf8') <= 235) {
    deepRoot = path.join(deepRoot, '深度嵌套子目录');
  }
  await mkdir(deepRoot, { recursive: true });
  assert.ok(Buffer.byteLength(path.join(deepRoot, 'agentic-worktrees-000000', 'wt-gf-0123456789abcdef-0', '.git'), 'utf8') > 235);
  let workspaceToClean = null;
  const workerWorkspaces = [];
  t.after(() => workspaceToClean && rm(workspaceToClean, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const result = await runCoder(deepRoot, async ({ messages, purpose }) => {
    if (purpose.startsWith('coding_layer_0')) return reply(purpose, [write(DB), write(APP), write(UNIT_TEST), finish(DB)]);
    if (messages[1].content.includes('TASK-002')) return reply(purpose, [write(ITEMS), finish(ITEMS)]);
    if (messages[1].content.includes('TASK-003')) return reply(purpose, [write(UI), finish(UI)]);
    return reply(purpose, [finish(UI)]);
  }, {
    ...plan(),
    async runTests({ workspace, files }) {
      if (files.some(f => f.path === ITEMS.path) !== files.some(f => f.path === UI.path)) {
        workerWorkspaces.push(workspace);
      }
      return { ok: true, passed: 1, failed: 0 };
    },
  });
  workspaceToClean = result.workspace;
  assert.equal(result.status, 'completed', result.error);
  assert.equal(workerWorkspaces.length, 2);
  if (process.platform === 'win32') {
    for (const workerWorkspace of workerWorkspaces) {
      assert.ok(Buffer.byteLength(path.join(workerWorkspace, '.git'), 'utf8') <= 215);
    }
  }
  assert.equal(result.taskStatuses['TASK-002'].subWorkflow, true);
  assert.equal(result.taskStatuses['TASK-003'].subWorkflow, true);
  const refs = execFileSync('git', ['branch', '--list', 'taskflow/*'], { cwd: result.workspace, encoding: 'utf8' });
  assert.equal(refs.trim(), '');
});

test('removeWorktree refuses to recursively delete a replacement junction or symlink target or replaced ownedRoot', async t => {
  const root = await testRoot(t);
  const repoDir = path.join(root, 'repo');
  const victimDir = path.join(root, 'victim');
  const victimChild = path.join(victimDir, 'wt-child');
  const wtRoot = path.join(root, 'wtroot');
  await mkdir(repoDir, { recursive: true });
  await mkdir(victimChild, { recursive: true });
  await mkdir(wtRoot, { recursive: true });
  const linkPath = path.join(wtRoot, 'wt-fake');
  await symlink(victimDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    removeWorktree({ repoPath: repoDir, worktreePath: linkPath, ownedRoot: wtRoot }),
    /拒绝递归删除符号链接|联接/u,
  );
  const rootJunction = path.join(root, 'wtroot-link');
  await symlink(victimDir, rootJunction, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    removeWorktree({ repoPath: repoDir, worktreePath: path.join(rootJunction, 'wt-child'), ownedRoot: rootJunction }),
    /根目录已被替换/u,
  );
  assert.deepEqual(await readdir(victimChild), []);
});

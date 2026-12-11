import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { clearSnapshotFromNode } from '../lib/agentic/delivery/iteration.mjs';
import { codingNode } from '../lib/agentic/nodes/coding.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { runParallelWorktreeCoding } from '../lib/agentic/parallel-coder.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

const app = { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' };
const source = name => ({ path: `src/${name}.mjs`, content: `export const ${name} = true;\n` });
const job = (id, file, dependsOn = [], acceptance = []) => ({ id, title: id, writePaths: [file.path], dependsOn, acceptance });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const requirements = 'Implement the database, independent features, and their consumers.';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'p1-task-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function localRuntime() {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, sourceUnchanged: true, terminationConfirmed: true };
    },
  };
}

function mockReply(purpose, files, evidence = files[0]) {
  const tools = [...files.map(file => ['write_file', file]), ['finish', {
    summary: 'Ready',
    checklistSelfCheck: buildValidCodingChecklist(evidence.path, evidence.content),
  }]];
  return {
    content: '', finishReason: 'tool_calls', receipt: { purpose, model: 'p1-fixture' },
    toolCalls: tools.map(([name, args], i) => ({ id: 'call-' + i, name, arguments: args, parseError: null })),
  };
}

function assertPassed(entry, file) {
  assert.equal(entry.status, 'passed');
  assert.match(entry.candidateCommit, /^[a-f0-9]{40}$/u);
  assert.equal(entry.commitSha, entry.candidateCommit);
  assert.deepEqual(entry.writtenFiles, [file.path]);
  assert.deepEqual(entry.fileHashes, { [file.path]: sha256(file.content) });
  assert.equal(entry.acceptanceEvidence.verified, true);
  assert.match(entry.acceptanceEvidence.evidenceHash, /^[a-f0-9]{64}$/u);
  assert.deepEqual(entry.acceptanceEvidence.syntaxCheckedFiles, [file.path]);
}

function layers(...groups) {
  return { layers: groups.map((tasks, layer) => ({ layer, taskIds: tasks.map(task => task.id) })) };
}

async function runFixture(t, tasks, layeredPlan, chat, extra = {}) {
  return runAgenticCoder({
    requirements, rootDir: await tempDir(t), useSandbox: false, startRuntime: localRuntime,
    taskPlan: { tasks }, layeredPlan, maxTurns: 4, llm: { chat }, ...extra,
  });
}

test('existing but unverified files invoke the model and cannot satisfy an unrelated checklist', async t => {
  const other = source('other');
  const first = job('TASK-001', app);
  const second = job('TASK-002', other, [first.id], ['Implement the new behavior in other.mjs.']);
  const calls = [];
  const result = await runFixture(t, [first, second], layers([first], [second]), async ({ purpose }) => {
    calls.push(purpose);
    return purpose.startsWith('coding_layer_0') ? mockReply(purpose, [app, other]) : mockReply(purpose, [], app);
  });
  assert.equal(result.status, 'failed', result.error);
  assert.ok(calls.some(purpose => purpose.startsWith('coding_layer_1')));
  assertPassed(result.taskLedger[first.id], app);
  assert.equal(result.taskLedger[second.id].status, 'failed');
  assert.equal(result.taskLedger[second.id].acceptanceEvidence.verified, false);
  assert.equal(result.taskLedger[second.id].acceptanceEvidence.basis, 'acceptance_unverified');
});

for (const invalidSource of [null, 'export const bad = ;\n']) {
  test(`serial layer preserves healthy work when a sibling file is ${invalidSource ? 'invalid' : 'missing'}`, async t => {
    const sibling = source('bad');
    const written = invalidSource ? [app, { ...sibling, content: invalidSource }] : [app];
    const tasks = [job('TASK-001', app), job('TASK-002', sibling), job('TASK-003', source('consumer'), ['TASK-002'])];
    const result = await runFixture(t, tasks, layers(tasks.slice(0, 2), tasks.slice(2)), async ({ purpose }) =>
      mockReply(purpose, written));
    assert.equal(result.status, 'failed', result.error);
    assertPassed(result.taskLedger['TASK-001'], app);
    const failed = result.taskLedger['TASK-002'];
    assert.equal(failed.status, 'failed');
    assert.equal(failed.acceptanceEvidence.verified, false);
    assert.equal(failed.acceptanceEvidence.basis, invalidSource ? 'syntax_failed' : 'missing_write_paths');
    assert.equal(result.taskLedger['TASK-003'].status, 'invalidated');
    assert.deepEqual(result.recoveryState.files, [app]);
  });
}

test('task evidence rejects skipped tests, empty files and hash drift, and follows only dependent tasks', async () => {
  const { computeDownstreamTaskIds, isTaskReusableForRecovery, verifyTaskAcceptanceEvidence } =
    await import('../lib/agentic/coder/task-ledger.mjs');
  const file = { path: 'tests/feature.test.mjs', content: 'export const tested = true;\n' };
  const task = job('test', file);
  const input = { task, workspaceFiles: [file], syntaxErrors: [], checklistVerified: true };
  assert.equal(verifyTaskAcceptanceEvidence({ ...input, testsSummary: { ok: true, skipped: true } }).basis, 'tests_failed');
  assert.equal(verifyTaskAcceptanceEvidence({
    ...input, testsSummary: { ok: true, passed: 1, failed: 0, byFile: { [file.path]: { passed: 0, skipped: 1 } } },
  }).basis, 'tests_failed');
  assert.equal(verifyTaskAcceptanceEvidence({ ...input, workspaceFiles: [{ ...file, content: '\n' }] }).basis, 'missing_write_paths');
  assert.equal(verifyTaskAcceptanceEvidence({ ...input, syntaxErrors: undefined }).basis, 'syntax_failed');
  const evidence = verifyTaskAcceptanceEvidence({ ...input, testsSummary: { ok: true, passed: 1, failed: 0 } });
  const ledgerEntry = { status: 'passed', candidateCommit: 'abc', acceptanceEvidence: evidence, fileHashes: { [file.path]: sha256(file.content) } };
  const reuse = { task, ledgerEntry, currentFiles: [file] };
  assert.equal(isTaskReusableForRecovery(reuse), true);
  assert.equal(isTaskReusableForRecovery({ ...reuse, currentFiles: [{ ...file, content: file.content + '\n' }] }), false);
  assert.equal(isTaskReusableForRecovery({ ...reuse, task: { ...task, dependsOn: ['root'] }, failedOrInvalidatedIds: ['root'] }), false);
  const graph = [job('root', app), job('sibling', app), job('child', app, ['root']), job('leaf', app, ['child'])];
  assert.deepEqual(computeDownstreamTaskIds(graph, ['root']), ['child', 'leaf']);
});

function recoveryFixture() {
  const files = [app, source('featureA'), source('featureB'), source('consumerA'), source('consumerB')];
  const dependencies = [[], ['TASK-001'], ['TASK-001'], ['TASK-002'], ['TASK-003']];
  const tasks = files.map((file, i) => job(`TASK-00${i + 1}`, file, dependencies[i]));
  return { files, tasks, layeredPlan: layers(tasks.slice(0, 1), tasks.slice(1, 3), tasks.slice(3)) };
}

async function runCodingNode(t, { rootDir, fixture, calls, snapshots, resumeFrom, failWorker = false }) {
  const ctx = await createDeliveryContext({
    rootDir, requirements, workflowTemplate: 'fast', useSandbox: false, executable: null,
    startRuntime: localRuntime, runBrowser: false, resumeFrom,
    onStageSnapshot: (_stage, snapshot) => snapshots.push(structuredClone(snapshot)),
    llmForRole: () => ({ async chat({ purpose, messages }) {
      const match = /ONLY this layer's tasks \((TASK-\d+)\)/u.exec(messages[1].content);
      assert.ok(match, messages[1].content);
      const id = match[1];
      calls.push(id);
      if (failWorker && id === 'TASK-003') throw new Error('Worker B fixture failure');
      const file = fixture.files[fixture.tasks.findIndex(task => task.id === id)];
      return mockReply(purpose, [file]);
    } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  ctx.specResult = { spec: { title: 'P1 fixture' } };
  ctx.taskPlan = { tasks: fixture.tasks };
  ctx.planSchedule = fixture.layeredPlan;
  ctx.useLayeredCoding = true;
  ctx.enableParallelSubWorkflows = true;
  ctx.attemptNumber = resumeFrom ? 2 : 1;
  await codingNode.run(ctx);
  return ctx;
}

test('greenfield snapshot preserves successful worker commits through a checkpoint retry', async t => {
  const rootDir = await tempDir(t);
  const fixture = recoveryFixture();
  const snapshots = [];
  const calls = [];
  const input = { rootDir, fixture, snapshots, calls };
  const first = await runCodingNode(t, { ...input, failWorker: true });
  assert.equal(first.lastCoding.status, 'failed');
  assert.match(first.lastCoding.error, /Worker B fixture failure/u);
  const { taskLedger, codingRecoveryState } = snapshots.at(-1).greenfieldSnapshot;
  assert.deepEqual(taskLedger, first.lastCoding.taskLedger);
  assert.deepEqual(codingRecoveryState, first.codingRecoveryState);
  assertPassed(taskLedger['TASK-001'], app);
  assertPassed(taskLedger['TASK-002'], fixture.files[1]);
  assert.equal(taskLedger['TASK-003'].status, 'failed');
  assert.equal(taskLedger['TASK-003'].acceptanceEvidence.verified, false);
  assert.equal(taskLedger['TASK-004'].status, 'pending');
  assert.equal(taskLedger['TASK-005'].status, 'invalidated');
  assert.deepEqual(taskLedger['TASK-005'].blockedByTasks, ['TASK-003']);
  assert.deepEqual(codingRecoveryState.failedTaskIds, ['TASK-003']);
  assert.deepEqual(codingRecoveryState.affectedDownstreamTaskIds, ['TASK-005']);
  assert.deepEqual(codingRecoveryState.files, fixture.files.slice(0, 2));
  assert.deepEqual(JSON.parse(await readFile(path.join(rootDir, 'task-ledger.json'), 'utf8')), taskLedger);
  const artifact = snapshots.at(-1).priorArtifacts.find(item => item.name === 'task-ledger.json');
  assert.deepEqual(JSON.parse(artifact.content), taskLedger);
  assert.equal((await readFile(path.join(first.lastCoding.workspace, fixture.files[1].path), 'utf8')), fixture.files[1].content);
  await cleanupDeliveryContext(first);

  const snapshot = snapshots.at(-1).greenfieldSnapshot;
  const retry = clearSnapshotFromNode(snapshot, 'coding');
  assert.deepEqual(retry.codingRecoveryState, codingRecoveryState);
  assert.equal(clearSnapshotFromNode(snapshot, 'coding', { fullCleanReset: true }).codingRecoveryState, null);
  assert.equal(clearSnapshotFromNode(snapshot, 'planning').codingRecoveryState, null);
  calls.length = 0;
  const resumed = await runCodingNode(t, { ...input, resumeFrom: {
    mode: 'resume_greenfield_gate', retryTarget: 'coding', retryFeedback: 'Retry the failed worker.', greenfieldSnapshot: retry,
  } });
  assert.equal(resumed.lastCoding.status, 'completed', resumed.lastCoding.error);
  assert.deepEqual(calls.slice().sort(), ['TASK-003', 'TASK-004', 'TASK-005']);
  for (const id of ['TASK-001', 'TASK-002']) assert.deepEqual(resumed.lastCoding.taskLedger[id], taskLedger[id]);
  for (const [index, task] of fixture.tasks.entries()) assertPassed(resumed.lastCoding.taskLedger[task.id], fixture.files[index]);
  for (const file of fixture.files) assert.deepEqual(resumed.lastCoding.files.find(item => item.path === file.path), file);
  assert.equal(resumed.lastCoding.layerCommits[0].commitSha, codingRecoveryState.layerCommits[0].commitSha);
  git(resumed.lastCoding.workspace, ['merge-base', '--is-ancestor', taskLedger['TASK-002'].candidateCommit, resumed.lastCoding.candidateCommit]);
  assert.deepEqual(snapshots.at(-1).greenfieldSnapshot.codingSnapshot.taskLedger, resumed.lastCoding.taskLedger);
});

function git(cwd, args, input) {
  return execFileSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true }).trim();
}

function seedBrownfieldRepo(repo) {
  git(repo, ['init', '--quiet', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  const files = [
    ['package.json', '{"name":"p1-fixture","type":"module","scripts":{"test":"node --test"}}\n'],
    ['tests/base.test.mjs', 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("base", () => assert.equal(2 + 2, 4));\n'],
  ];
  const changes = files.map(([file, bytes]) => `M 100644 inline ${file}\ndata ${Buffer.byteLength(bytes)}\n${bytes}\n`).join('');
  git(repo, ['fast-import', '--quiet'], `commit refs/heads/main\ncommitter Fixture <fixture@example.test> 1 +0000\ndata 4\nbase\n${changes}\ndone\n`);
  git(repo, ['reset', '--hard', 'HEAD']);
}

function brownfieldLlm(files, calls, shouldFail) {
  return (_role, task) => {
    let turn = 0;
    return { async chat() {
      calls.push(task.id);
      if (shouldFail && task.id === 'B') throw new Error('Brownfield worker B fixture failure');
      const tool = turn++ ? { name: 'finish', arguments: JSON.stringify({ summary: 'Complete' }) }
        : { name: 'write_file', arguments: JSON.stringify(files[task.id]) };
      return { content: '', toolCalls: [{ id: String(turn), function: tool }], receipt: { model: 'p1-fixture' } };
    } };
  };
}

test('brownfield retries merge a preserved commit, run only failed work, and pass npm test', async t => {
  const root = await tempDir(t);
  const repoPath = path.join(root, 'repo');
  await mkdir(repoPath);
  seedBrownfieldRepo(repoPath);
  const sourceCommit = git(repoPath, ['rev-parse', 'HEAD']);
  const files = { A: source('alpha'), B: source('beta'), C: source('gamma') };
  const tasks = [job('A', files.A), job('B', files.B), job('C', files.C, ['B'])];
  const calls = [];
  const opts = { repoPath, sourceCommit, requirements, tasks, worktreesRoot: path.join(root, 'worktrees'),
    runId: 'p1', verifyCommand: 'npm test', tracer: createPipelineTracer() };
  const failure = await runParallelWorktreeCoding({ ...opts, llmForRole: brownfieldLlm(files, calls, true) });
  assert.equal(failure.ok, false);
  const ledger = failure.parallelSummary.taskLedger;
  assertPassed(ledger.A, files.A);
  assert.equal(ledger.A.acceptanceEvidence.testsSummary.ok, true);
  assert.equal(ledger.B.status, 'failed');
  assert.equal(ledger.C.status, 'invalidated');
  assert.deepEqual(ledger.C.blockedByTasks, ['B']);
  assert.equal(await readFile(path.join(failure.worktreePath, files.A.path), 'utf8'), files.A.content);
  assert.deepEqual(JSON.parse(await readFile(path.join(opts.worktreesRoot, opts.runId, 'task-ledger.json'), 'utf8')), ledger);
  calls.length = 0;
  const retry = await runParallelWorktreeCoding({ ...opts, previousTaskLedger: ledger, llmForRole: brownfieldLlm(files, calls, false) });
  assert.equal(retry.ok, true, retry.testResult.stderr);
  assert.deepEqual(calls, ['B', 'B', 'C', 'C']);
  assert.equal(retry.testResult.command, 'npm test');
  assert.match(retry.testResult.stdout, /# pass 1/u);
  assert.equal(retry.parallelSummary.taskLedger.A.candidateCommit, ledger.A.candidateCommit);
  assert.equal(retry.parallelSummary.taskLedger.A.modelCalls, 0);
  assert.deepEqual(retry.parallelSummary.taskLedger.A.acceptanceEvidence, ledger.A.acceptanceEvidence);
  assertPassed(retry.parallelSummary.taskLedger.B, files.B);
  assertPassed(retry.parallelSummary.taskLedger.C, files.C);
  assert.equal(git(repoPath, ['rev-parse', 'HEAD']), sourceCommit);
  git(retry.worktreePath, ['merge-base', '--is-ancestor', ledger.A.candidateCommit, retry.headCommitSha]);
});

test('non-final layer hitting stageMaxTurns gets a finish grace turn and rejects checklists missing task-owned evidence', async t => {
  const db = source('db');
  const first = job('TASK-001', db, [], ['Initialize schema in src/db.mjs.']);
  const second = job('TASK-002', app, [first.id], ['Serve HTTP app in src/app.mjs.']);
  let layer0Turns = 0;
  let sawGraceNotice = false;
  let sawUncoveredError = false;
  const result = await runFixture(t, [first, second], layers([first], [second]), async ({ purpose, messages }) => {
    if (purpose.startsWith('coding_layer_0')) {
      layer0Turns += 1;
      const lastUser = messages.findLast(m => m.role === 'user')?.content || '';
      const lastTool = messages.findLast(m => m.role === 'tool')?.content || '';
      if (lastUser.includes('Stage turn budget reached')) sawGraceNotice = true;
      if (lastTool.includes('must cite verbatim pass evidence inside each active task')) sawUncoveredError = true;
      if (layer0Turns <= 6) {
        return {
          content: '', finishReason: 'tool_calls', receipt: { purpose, model: 'p1-fixture' },
          toolCalls: [{ id: `w-${layer0Turns}`, name: 'write_file', arguments: { path: db.path, content: db.content }, parseError: null }],
        };
      }
      if (layer0Turns === 7) {
        return mockReply(purpose, [app], app);
      }
      return mockReply(purpose, [], db);
    }
    return mockReply(purpose, [app], app);
  }, { maxTurns: 12 });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(sawGraceNotice, true);
  assert.equal(sawUncoveredError, true);
  assertPassed(result.taskLedger[first.id], db);
  assertPassed(result.taskLedger[second.id], app);
});

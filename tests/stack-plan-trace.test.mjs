import test from 'node:test';
import assert from 'node:assert/strict';
import { STACK_CATALOG } from '../lib/stacks/catalog.mjs';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { validateProjectFiles } from '../lib/runtime/project-files.mjs';
import { generateCheckedTaskPlan } from '../lib/agentic/planning.mjs';
import { buildRtmMatrix } from '../lib/agentic/reports/rtm.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { buildCheckpointResumeTask, freezeExecution, restoreExecution, rewindCheckpoint, verifyExecution } from '../lib/agentic/delivery/checkpoint.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { buildR6MultiStackHealthVsBusinessFixture } from './fixtures/complex-delivery-fixtures.mjs';

const spec = { title: 'Project', requirements: [{ id: 'REQ-001', title: '预约记录查询' }] };
const stackProfile = resolveProjectProfile({ archetypeId: 'api-service', stackId: 'node-express-api' });
const tasks = [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/main.ts', 'package.json', 'tests/main.test.mjs'] }];
const candidateCommit = '2'.repeat(40);
const receipt = { status: 'passed', commitSha: candidateCommit, writtenFiles: ['src/service.js', 'src/missing.ts', 'tests/main.test.mjs', 'package.json'] };
const candidateFiles = ['src/service.js', 'src/other.js', 'tests/main.test.mjs', 'package.json'];
const trace = (actual, props = {}) => buildRtmMatrix({
  spec, tasks, candidateCommit, stackProfile, candidateFiles, taskStatuses: { 'TASK-001': actual }, ...props,
}).rows[0].sourceFiles;

test('each fast stack plan declares a runtime-compatible entry and test in its own file policy', async () => {
  const extensions = { python: /\.py$/, go: /\.go$/, javascript: /\.[cm]?js$/, typescript: /\.tsx?$/, java: /\.java$/, gdscript: /\.gd$/ };
  const errors = [];
  for (const stack of STACK_CATALOG) {
    const profile = resolveProjectProfile({ stackId: stack.id, archetypeId: stack.archetypes[0] });
    if (profile.isLegacyNodeWeb) continue;
    const plan = await generateCheckedTaskPlan({ spec, stackProfile: profile, workflowTemplate: 'fast', requirements: '预约记录查询' });
    const paths = plan.tasks[0].writePaths;
    const testFile = new RegExp(profile.filePolicy.testPattern);
    validateProjectFiles(paths.map(path => ({ path, content: 'fixture' })), profile.filePolicy);
    const compatible = paths.some(p => extensions[stack.language].test(p) && !testFile.test(p));
    if (!compatible || !paths.some(p => testFile.test(p))) errors.push({ stack: stack.id, paths });
  }
  assert.deepEqual(errors, []);
});

test('standard planning keeps the selected stack when a model omits the plan or its architecture', async () => {
  const plan = async reply => generateCheckedTaskPlan({
    spec, stackProfile, workflowTemplate: 'standard', requirements: '预约记录查询',
    llm: { async chat() { return { content: JSON.stringify(reply), receipt: { model: 'stub' } }; } },
  });
  const fallback = await plan({});
  assert.equal(fallback.executionMode, 'single_dev');
  assert.equal(fallback.tasks.length, 1);
  assert.ok(fallback.tasks[0].writePaths.includes('src/app.ts'));
  const partial = await plan({ executionMode: 'single_dev', tasks: [{ ...tasks[0], title: '查询', dependsOn: [] }] });
  assert.deepEqual(partial.architecture.layers.flatMap(l => l.files), tasks[0].writePaths);
  for (const p of [fallback, partial]) {
    assert.doesNotMatch(JSON.stringify(p.architecture), /public\/index\.html|src\/main\.py/u);
  }
});

test('HTTP RTM uses actual implementation paths from a passing same-commit task', () => {
  assert.deepEqual(trace(receipt), ['src/service.js']);
  assert.deepEqual(trace(receipt, { candidateFiles: ['src/main.ts', ...candidateFiles] }), ['src/main.ts', 'src/service.js']);
});

test('a manifest, a test, a failed or stale receipt cannot prove the implementation of a service', () => {
  assert.deepEqual(trace({ ...receipt, status: 'failed' }), []);
  assert.deepEqual(trace({ ...receipt, commitSha: '1'.repeat(40) }), []);
  assert.deepEqual(trace(null), []);
  assert.deepEqual(trace(receipt, { candidateFiles: ['tests/main.test.mjs', 'package.json'] }), []);
});

test('a TypeScript candidate keeps the selected stack across checkpoint, retry and rewind to coding', () => {
  const files = [{ path: 'tsconfig.json', content: '{}' }, { path: 'src/app.ts', content: 'export const a = 1;' }];
  const sourceHash = computeSourceHash(files, stackProfile.filePolicy);
  const lastCoding = { status: 'completed', files, candidateCommit, sourceHash };
  const saved = freezeExecution({ stackProfile, lastCoding, attemptNumber: 1 });
  verifyExecution(saved);
  assert.equal(saved.appProfile.stackId, stackProfile.stackId);
  const restored = { stackProfile };
  restoreExecution(restored, saved);
  assert.equal(restored.lastCoding.sourceHash, sourceHash);
  const cp = { workflowTemplate: 'fast', greenfieldSnapshot: { execution: saved, appProfile: saved.appProfile } };
  const again = rewindCheckpoint(cp, 'api_test');
  const dev = rewindCheckpoint(cp, 'coding');
  assert.equal(dev.greenfieldSnapshot.codingDraft.sourceHash, sourceHash);
  for (const copy of [again, dev]) {
    const task = buildCheckpointResumeTask('p', 'r', copy, copy);
    assert.equal(task.appProfile?.stackId, stackProfile.stackId);
  }
  const other = resolveProjectProfile({ archetypeId: 'api-service', stackId: 'go-gin-api' });
  assert.throws(() => restoreExecution({ stackProfile: other }, saved), { status: 409 });
  const altered = structuredClone(saved);
  altered.candidate.files[1].content = 'export const a = 2;';
  assert.throws(() => verifyExecution(altered), { status: 409 });
});

test('pausing a TypeScript task saves the draft without treating tsconfig as a legacy web file', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'tf-stack-pause-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const fixture = buildR6MultiStackHealthVsBusinessFixture();
  const testPlan = { ...fixture.testPlan, businessCases: fixture.businessCases };
  const spec = { ...fixture.spec, title: '预约服务', summary: '预约', testPlan };
  let paused = false;
  let snapshot;
  const result = await runAgenticDelivery({
    projectId: 'p', runId: 'r', appProfile: fixture.stacks[0], rootDir, useSandbox: false,
    workflowTemplate: 'fast', enableRequirementsMeeting: false, requirements: '创建、查询和取消预约',
    isPauseRequested: () => paused,
    onStageSnapshot(stage, { greenfieldSnapshot }) {
      if (stage === 'coding' && greenfieldSnapshot.codingDraft) snapshot = greenfieldSnapshot;
    },
    llmForRole: () => ({ async chat({ role, purpose }) {
      const receipt = { role, purpose, model: 'fixture' };
      if (role === 'spec') return { receipt, content: JSON.stringify(spec), toolCalls: [] };
      assert.equal(role, 'coding');
      paused = true;
      return { receipt, content: '', toolCalls: [{ name: 'write_file', id: 'c1', arguments: { path: 'tsconfig.json', content: '{}' } }] };
    } }),
  });
  assert.equal(result.status, 'paused', result.error);
  assert.equal(snapshot.appProfile.stackId, fixture.stacks[0].stackId);
  assert.deepEqual(snapshot.codingDraft.files.map(f => f.path), ['tsconfig.json']);
  assert.equal(snapshot.codingDraft.sourceHash, computeSourceHash(snapshot.codingDraft.files, stackProfile.filePolicy));
  assert.equal(snapshot.execution, null);
});

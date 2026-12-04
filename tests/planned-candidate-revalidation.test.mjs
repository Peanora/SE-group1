import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.mjs';
import { createLocalExecutionSubject } from '../lib/team-access.mjs';
import { candidateRevalidationTarget, inspectCandidateRevalidation } from '../lib/planned-candidate-revalidation.mjs';
import { verifyPlannedArchiveDelivery } from '../lib/planned-archive-delivery-check.mjs';
import { seedGraph, sourceCode, proposal } from './helpers/candidate-revalidation-fixture.mjs';

test('候选复验拒绝没有真实失败、错版描述和非串行任务图', () => {
  assert.throws(() => candidateRevalidationTarget({ status: 'accepted' }, []));
  assert.throws(() => inspectCandidateRevalidation({ passed: true }, []));
});

for (const scenario of ['base', 'final', 'business']) test(`真实Git/MXC/Edge：${scenario}原候选复验，保留通过分支、旧失败及幂等/重启封签`, {
  timeout: 300000, skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1' || !process.env.EXECUTION_SANDBOX_EXE,
}, async t => {
  const target = scenario === 'business' ? 'base' : scenario;
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'same-candidate-'));
  const calls = []; let interrupt = scenario !== 'business', broken = scenario === 'business';
  const mock = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const input = JSON.parse(JSON.parse(raw).messages.at(-1).content), taskId = JSON.parse(input.task).activeTask.id;
    const role = Object.hasOwn(input, 'feedback') ? 'coding' : 'review'; calls.push([taskId, role]);
    const failed = interrupt && taskId === target && role === 'review';
    const result = role === 'coding' ? { files: [taskId === 'base' ? { path: 'src/app.mjs', content: broken ? sourceCode.replace("return {status:200,headers:{'content-type':'application/json'}", "return {status:503,headers:{'content-type':'application/json'}") : sourceCode }
      : { path: 'docs/README.md', content: '# Welcome fixture\n' }] }
      : { summary: 'Local synthetic independent Review', issues: [], resolutions: (input.previousIssues ?? []).map(issue => ({ id: issue.id, status: 'resolved', reason: 'Rechecked same candidate' })) };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: failed ? 'length' : 'stop', message: { content: failed ? '' : JSON.stringify(result) } }], usage: { prompt_tokens: 2, completion_tokens: 3 } }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const env = { LLM_BASE_URL: `http://127.0.0.1:${mock.address().port}/v1`, LLM_MODEL: 'revalidation-local-fixture', LLM_API_KEY: 'local-only-revalidation-fixture',
    LLM_THINKING: 'disabled', LLM_JSON_MODE: '1', TASKFLOW_TEAM_MODE: '0' };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  let app, db;
  t.after(async () => {
    db?.close(); await app?.close(); mock.closeAllConnections(); await new Promise(resolve => mock.close(resolve));
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    // Keep isolated evidence for a failed native run; never modify user data.
  });
  const open = () => createApp({ loadEnv: false, dataDir, stepDelayMs: 0, teamEnabled: false });
  app = await open(); const identity = await seedGraph(app.store);
  const verification = app.verificationPlanningService;
  const draft = await verification.importDefinition({ ...identity, contractRevision: (await verification.list(identity)).capabilities.contractRevision, proposal, feedback: 'Freeze independent fixture' });
  const { proposal: accepted } = await verification.approve({ ...identity, proposalId: draft.proposal.id, revision: draft.proposal.revision, feedback: 'Approve checks' });
  async function terminal(id) {
    for (let elapsed = 0; elapsed < 90000; elapsed += 200) {
      const row = (await app.plannedExecutionService.list(identity)).executions.find(row => row.id === id);
      if (row?.status === 'reconciliation_required') assert.fail(`需核对：${JSON.stringify(row)}`);
      if (row && !row.active) return row;
      await delay(200);
    }
    assert.fail(`Worker did not settle: ${dataDir}`);
  }
  const { execution: started } = await app.plannedExecutionService.start({ ...identity, proposalId: accepted.id, revision: accepted.revision,
    contractRevision: (await app.plannedExecutionService.list(identity)).capabilities.contractRevision, executionRecipeId: 'sequential' }, { subject: createLocalExecutionSubject() });
  const failed = await terminal(started.id); assert.equal(failed.status, 'failed', JSON.stringify(failed));
  const priorTask = failed.tasks.find(task => task.id === target); assert.ok(priorTask.candidateCommit);
  const beforeCalls = calls.length; interrupt = false;
  const request = { ...identity, executionId: failed.id, candidateCommit: priorTask.candidateCommit, manifestHash: failed.manifestHash, validatorRevision: failed.validatorRevision };
  await assert.rejects(app.plannedExecutionService.revalidateCandidate({ ...request, candidateCommit: '0'.repeat(40) }), /无法匹配|无法核对/);
  await assert.rejects(app.plannedExecutionService.revalidateCandidate({ ...request, manifestHash: '0'.repeat(64) }), /无法匹配|无法核对/);
  await assert.rejects(app.plannedExecutionService.revalidateCandidate({ ...request, validatorRevision: '0'.repeat(64) }), /验证器/);
  assert.equal(calls.length, beforeCalls);
  const continued = await app.plannedExecutionService.revalidateCandidate(request);
  const duplicate = await app.plannedExecutionService.revalidateCandidate(request);
  assert.equal(continued.execution.id, duplicate.execution.id); assert.equal(duplicate.duplicate, true);
  let done = await terminal(continued.execution.id);
  assert.equal(done.tasks.find(task => task.id === target).candidateCommit, priorTask.candidateCommit);
  if (broken) {
    assert.equal(done.status, 'failed', JSON.stringify(done)); assert.equal(calls.length, beforeCalls);
    assert.equal(done.tasks[0].failureClassification.route, 'coding_repair');
    await assert.rejects(app.plannedExecutionService.download({ ...identity, executionId: done.id }));
    broken = false;
    const repaired = await app.plannedExecutionService.start({ ...identity, proposalId: accepted.id, revision: accepted.revision,
      contractRevision: (await app.plannedExecutionService.list(identity)).capabilities.contractRevision, executionRecipeId: 'sequential' },
      { subject: createLocalExecutionSubject(), retryOf: done.id, preserveCompleted: true });
    done = await terminal(repaired.execution.id);
    assert.deepEqual(calls.slice(beforeCalls), [['base', 'coding'], ['base', 'review'], ['final', 'coding'], ['final', 'review']]);
  } else assert.deepEqual(calls.slice(beforeCalls), target === 'base' ? [['base', 'review'], ['final', 'coding'], ['final', 'review']] : [['final', 'review']]);
  assert.equal(done.accepted, true, JSON.stringify(done));
  if (target === 'final') assert.equal(done.tasks[0].attemptId, failed.tasks[0].attemptId);
  assert.equal((await app.plannedExecutionService.list(identity)).executions.find(row => row.id === failed.id).status, 'failed');
  const zip = await app.plannedExecutionService.download({ ...identity, executionId: done.id }); assert.ok(zip.buffer.length > 0);
  const release = await verifyPlannedArchiveDelivery({ buffer: zip.buffer, expected: { ...done.binding, candidateCommit: done.candidateCommit, manifestHash: done.manifestHash },
    outputDir: path.join(dataDir, 'independent-archive-check') });
  assert.equal(release.status, 'checks_passed', JSON.stringify(release)); assert.equal(release.terminationConfirmed, true);
  assert.equal((await app.plannedExecutionService.revalidateCandidate(request)).execution.id, continued.execution.id);
  await app.close(); app = await open();
  const after = (await app.plannedExecutionService.revalidateCandidate(request)).execution; assert.equal(after.id, continued.execution.id);
  for (let n = 0; n < 200 && !(await app.plannedExecutionService.list(identity)).executions.find(row => row.id === done.id)?.accepted; n++) await delay(100);
  assert.deepEqual((await app.plannedExecutionService.download({ ...identity, executionId: done.id })).buffer, zip.buffer);
  assert.equal(calls.length - beforeCalls, scenario === 'business' ? 4 : target === 'base' ? 3 : 1);
  db = new DatabaseSync(path.join(dataDir, 'planned-executions', 'planned.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM candidate_revalidations').get().count, 1);
  assert.equal(db.prepare('SELECT used_calls FROM budgets').get().used_calls, calls.length);
  assert.ok(calls.length <= 12, '接续及真实业务返工不得超过原任务图冻结的12次调用');
  assert.equal(db.prepare('SELECT reserved_calls FROM budgets').get().reserved_calls, 0);
  assert.deepEqual(JSON.parse(db.prepare('SELECT record FROM executions WHERE id=?').get(failed.id).record).status, 'failed');
  const graph = JSON.parse(db.prepare('SELECT record FROM executions WHERE id=?').get(done.id).record);
  if (scenario !== 'business') assert.equal(JSON.parse(await readFile(graph.tasks.find(task => task.id === target).record.reportPath, 'utf8')).candidateCommit, priorTask.candidateCommit);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.mjs';
import { contentRevision, planningRevision } from '../lib/planning-review.mjs';
import { validateEngineeringPlan } from '../lib/engineering-plan.mjs';
import { engineeringTasks } from '../lib/engineering-planner.mjs';
import { createLocalExecutionSubject } from '../lib/team-access.mjs';

const sourceCode = `export async function createApp() {
  return { handle({path}) {
    if (path === '/favicon.ico') return {status:204,headers:{},body:''};
    if (path === '/health') return {status:200,headers:{'content-type':'application/json'},body:'{"ok":true}'};
    return {status:200,headers:{'content-type':'text/html'},body:'<!doctype html><meta name="viewport" content="width=device-width"><h1 data-testid="heading">Ready</h1>'};
  }, close() {} };
}`;
const testIds = ['base', 'final'];
const proposal = { version: 1, id: 'joint', name: 'Frozen independent checks', sessions: [], steps: [
  { id: 'health', type: 'request', dependsOn: [], requirementIds: ['R'], request: { id: 'health_get', method: 'GET', path: '/health',
    assertions: [{ id: 'ok', op: 'status', value: 200 }] } },
], browser: { version: 1, sessions: ['reader'], steps: [
  { id: 'open', session: 'reader', requirementIds: ['R'], op: 'goto', path: '/' },
  { id: 'visible', session: 'reader', requirementIds: ['R'], op: 'visible', testId: 'heading', value: true },
  { id: 'text', session: 'reader', requirementIds: ['R'], op: 'text', testId: 'heading', value: 'Ready' },
] }, taskScopes: testIds.map(taskId => ({ taskId, httpStepIds: ['health'], browserStepIds: ['visible', 'text'] })) };

async function seed(store) {
  const source = { filename: 'requirements.md', content: 'Visitors can read the welcome page and health endpoint.' };
  const project = await store.create({ name: 'Completed dependencies test', source });
  const spec = { title: 'Welcome', summary: source.content, goals: ['Read welcome'], roles: [], constraints: [], assumptions: [], questions: [], acceptanceScenarios: ['Welcome is visible'],
    stack: { frontend: 'HTML/CSS/JavaScript', backend: 'Node.js', storage: 'SQLite' },
    requirements: [{ id: 'R', title: 'Welcome', description: source.content, sourceQuote: source.content, acceptance: ['Health OK and welcome text'] }] };
  const specRevision = contentRevision(spec), runId = randomUUID(), identity = { projectId: project.id, runId };
  const engineeringPlan = validateEngineeringPlan({ spec, binding: { ...identity, specRevision }, proposal: {
    version: 1, title: 'Welcome', summary: source.content, entities: [],
    routes: [{ id: 'health', method: 'GET', path: '/health', roles: [], request: 'none', response: 'ok boolean', errors: [], requirementIds: ['R'] }],
    views: [{ id: 'home', path: '/', title: 'Welcome', requirementIds: ['R'], selectors: [{ testId: 'heading', role: 'heading' }] }],
    tasks: testIds.map((id, index) => ({ id, title: id, description: 'Deliver the verified welcome app', dependsOn: index ? ['base'] : [], requirementIds: ['R'],
      writePaths: index ? ['docs/README.md'] : ['src/app.mjs'], inputs: ['requirements'], outputs: ['candidate'], acceptance: ['Run independent checks'] })),
  } });
  const run = { id: runId, projectId: project.id, workflowVersion: 2, sourceSnapshot: source, sourceRevision: contentRevision(source), sourceGeneration: 0,
    status: 'succeeded', stages: [], spec, specRevision, specQuestions: [], engineeringPlan, tasks: engineeringTasks(engineeringPlan),
    artifacts: [{ name: 'architecture.md', content: 'Welcome page' }], review: { passed: true, issues: [] }, approvals: { spec: { revision: specRevision } } };
  run.planRevision = planningRevision(run);
  run.approvals.plan = { revision: run.planRevision, specRevision };
  project.runs.push(run); await store.save(project); return identity;
}

test('the original signed dependency survives two settled integration failures without another model call or acceptance receipt', {
  timeout: 210_000, skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1' || !process.env.EXECUTION_SANDBOX_EXE,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'completed-prefix-'));
  const calls = [];
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(JSON.parse(body).messages.at(-1).content);
    const { activeTask } = JSON.parse(input.task), role = Object.hasOwn(input, 'feedback') ? 'coding' : 'review';
    calls.push([activeTask.id, role]);
    const integrationReviewInterrupted = activeTask.id === 'final' && role === 'review' && calls.filter(([task, type]) => task === 'final' && type === 'review').length <= 2;
    const result = role === 'coding' ? { files: [activeTask.id === 'base' ? { path: 'src/app.mjs', content: sourceCode }
      : { path: 'docs/README.md', content: '# Welcome fixture\n' }] } : { summary: 'Fixed synthetic independent Review', issues: [], resolutions: [] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: integrationReviewInterrupted ? 'length' : 'stop',
      message: { content: integrationReviewInterrupted ? '' : JSON.stringify(result) } }], usage: { prompt_tokens: 2, completion_tokens: 3 } }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const env = { LLM_BASE_URL: `http://127.0.0.1:${mock.address().port}/v1`, LLM_MODEL: 'prefix-local-fixture', LLM_API_KEY: 'local-only-prefix-fixture',
    LLM_THINKING: 'disabled', LLM_JSON_MODE: '1', TASKFLOW_TEAM_MODE: '0' };
  const oldEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let app, db;
  t.after(async () => {
    db?.close(); await app?.close();
    mock.closeAllConnections(); await new Promise(resolve => mock.close(resolve));
    for (const [key, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  app = await createApp({ loadEnv: false, dataDir, stepDelayMs: 0, teamEnabled: false });
  const identity = await seed(app.store), verification = app.verificationPlanningService, planned = app.plannedExecutionService;
  const initial = await verification.list(identity);
  const draft = await verification.importDefinition({ ...identity, contractRevision: initial.capabilities.contractRevision, proposal, feedback: 'Freeze the independent checks' });
  const { proposal: accepted } = await verification.approve({ ...identity, proposalId: draft.proposal.id, revision: draft.proposal.revision, feedback: 'Verify original task graph' });
  const start = async retryOf => {
    const { capabilities } = await planned.list(identity);
    return (await planned.start({ ...identity, proposalId: accepted.id, revision: accepted.revision, contractRevision: capabilities.contractRevision,
      executionRecipeId: 'sequential' }, { subject: createLocalExecutionSubject(), ...(retryOf ? { retryOf } : {}) })).execution.id;
  };
  async function terminal(id) {
    for (let elapsed = 0; elapsed < 75_000; elapsed += 150) {
      const { executions } = await planned.list(identity);
      const row = executions.find(item => item.id === id);
      if (row && row.active === false) return row;
      await delay(150);
    }
    assert.fail('Worker never settled');
  }
  const firstId = await start(), first = await terminal(firstId);
  assert.equal(first.status, 'failed', JSON.stringify(first));
  assert.equal(first.tasks[0].status, 'completed');
  assert.deepEqual(calls, [['base', 'coding'], ['base', 'review'], ['final', 'coding'], ['final', 'review']]);
  const retryEvidence = await planned.inspectRetryEvidence({ ...identity, executionId: firstId });
  assert.equal(retryEvidence.tasks.find(item => item.taskId === 'base').reuseCompleted, true, JSON.stringify(retryEvidence));
  const retryId = await start(firstId), second = await terminal(retryId);
  assert.equal(second.status, 'failed', JSON.stringify(second));
  assert.equal(second.tasks[0].attemptId, first.tasks[0].attemptId);
  assert.deepEqual(calls.slice(4), [['final', 'coding'], ['final', 'review']]);
  assert.equal(second.totalModelCalls, 2);
  const secondEvidence = await planned.inspectRetryEvidence({ ...identity, executionId: retryId });
  assert.equal(secondEvidence.tasks.find(item => item.taskId === 'base').reuseCompleted, true, JSON.stringify(secondEvidence));
  const finalId = await start(retryId), third = await terminal(finalId);
  assert.equal(third.accepted, true, JSON.stringify(third));
  assert.equal(third.tasks[0].attemptId, first.tasks[0].attemptId);
  assert.equal(third.tasks[0].candidateCommit, first.tasks[0].candidateCommit);
  assert.equal(third.tasks[1].baseCommit, first.tasks[0].candidateCommit);
  assert.deepEqual(calls.slice(6), [['final', 'coding'], ['final', 'review']]);
  assert.equal(third.totalModelCalls, 2);
  assert.equal(third.checks.http.every(check => check.passed), true);
  assert.equal(third.checks.browser.every(check => check.passed), true);
  assert.equal(third.checks.review, 'completed');
  assert.ok((await planned.download({ ...identity, executionId: finalId })).buffer.length > 0);
  db = new DatabaseSync(path.join(dataDir, 'planned-executions', 'planned.sqlite'), { readOnly: true });
  for (const [id, previousId] of [[retryId, firstId], [finalId, retryId]]) {
    const graph = JSON.parse(db.prepare('SELECT record FROM executions WHERE id=?').get(id).record);
    assert.deepEqual(graph.attempts.map(attempt => attempt.taskId), ['final']);
    assert.equal(graph.reusedPrefix.executionId, previousId);
    assert.equal(graph.reusedPrefix.tasks[0].attemptId, first.tasks[0].attemptId);
  }
  assert.equal(db.prepare('SELECT used_calls FROM budgets').get().used_calls, 8);
});

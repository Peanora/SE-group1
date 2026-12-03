import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCandidateDeliveryWorkbench } from '../lib/candidate-delivery-workbench.mjs';
import { freezeDeliveryDesign } from '../lib/delivery-workflow-contract.mjs';
import { openDeliveryJournal } from '../lib/delivery-run-journal.mjs';
import { WORKFLOW_BUDGET } from '../lib/delivery-workflow.mjs';
import { createLightweightArchive, lightweightSourceHash, lightweightStarterFiles } from '../lib/lightweight-candidate.mjs';
import { validateLightweightAcceptancePlan } from '../lib/lightweight-acceptance.mjs';
import { ProjectStore } from '../lib/store.mjs';
import { createLocalExecutionSubject } from '../lib/team-access.mjs';
import { getWebShellFiles } from '../lib/web-delivery.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const consent = source => ({ mode: 'model', expectedSourceRevision: source.revision,
  expectedSourceGeneration: source.generation, automaticDelivery: { modelUsageConfirmed: true } });

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskflow-candidate-workbench-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('taskflow-candidate-workbench-'));
    await rm(directory, { recursive: true, force: true });
  });
  const dataDir = path.join(directory, 'projects');
  const store = await new ProjectStore(dataDir).init();
  const project = await store.create({ name: 'Workbench fixture', source: { filename: 'fixture.md', content: '# Fixture\nShow a local page.' } });
  const source = store.getSourceVersion(project.id);
  const rootDir = path.join(directory, 'delivery');
  const profilesDir = path.join(directory, 'profiles');
  const options = { store, rootDir, profilesDir, enabled: true, executable: process.execPath,
    modelForRole: () => () => assert.fail('unit test must never request a model'),
    checkProject: (_id, work) => work() };
  return { dataDir, store, project, source, rootDir, profilesDir, options };
}

test('candidate binds a trusted profile and accepted archive to the exact saved source version', async t => {
  const { dataDir, store, project, source, profilesDir, options } = await fixture(t);
  const subject = createLocalExecutionSubject();
  const directory = path.join(profilesDir, digest(source.source.content));
  await mkdir(directory, { recursive: true });
  const profilePlan = await readFile(new URL('../examples/calculator-delivery/acceptance-plan.json', import.meta.url), 'utf8');
  const contract = 'Serve the approved routes from the supplied starter.';
  const frozen = validateLightweightAcceptancePlan(JSON.parse(profilePlan));
  await writeFile(path.join(directory, 'acceptance-plan.json'), profilePlan);
  let calls = 0;
  let archivePath;
  const workbench = createCandidateDeliveryWorkbench({ ...options, async runDelivery(params) {
    calls++;
    assert.equal(params.input.projectId, project.id);
    assert.equal(params.requirements, source.source.content);
    assert.deepEqual(params.acceptancePlan, frozen.plan);
    assert.equal(params.implementationContract, contract);
    const files = lightweightStarterFiles();
    const sourceHash = lightweightSourceHash(files);
    const shellHash = digest(JSON.stringify(await getWebShellFiles()));
    const candidateCommit = 'a'.repeat(40);
    const attemptId = randomUUID();
    const runId = randomUUID();
    const directory = await mkdtemp(path.join(params.outputDir, 'run-'));
    archivePath = path.join(directory, 'delivery.zip');
    const bytes = await createLightweightArchive({ files, candidateCommit, sourceHash, shellHash });
    const requirementsHash = digest(params.requirements);
    const binding = { projectId: runId, runId, taskId: 'lightweight', attemptId, specRevision: requirementsHash,
      planRevision: frozen.planHash, candidateCommit };
    const record = { version: 1, pid: process.pid, runId, status: 'delivered', phase: 'delivery',
      input: params.input, requirements: params.requirements, specRevision: requirementsHash,
      planning: { implementationContractHash: digest(contract) }, plan: frozen, calls: [], failures: [], events: [],
      attempts: [{ attemptId, candidateCommit, sourceHash, shellHash, development: { status: 'passed' },
        reviews: [{ candidateCommit, issues: [] }], acceptance: { binding, status: 'passed', planHash: frozen.planHash,
          sourceHash, pendingGroups: [], terminationConfirmed: true } }],
      delivery: { archive: 'delivery.zip', sha256: digest(bytes), candidateCommit, sourceHash,
        requirementHash: requirementsHash, planHash: frozen.planHash, attemptId } };
    await writeFile(archivePath, bytes);
    await writeFile(path.join(directory, 'run.json'), JSON.stringify(record));
    return { rootDir: directory, record };
  } });
  await workbench.init();
  t.after(() => workbench.shutdown());
  await assert.rejects(workbench.start(project.id, { ...consent(source), expectedSourceGeneration: 1 }, subject), { status: 409 });
  await assert.rejects(workbench.start(project.id, consent(source), subject), /本机验收配置/);
  assert.equal(calls, 0);
  await writeFile(path.join(directory, 'implementation-contract.md'), contract);
  const run = await workbench.start(project.id, consent(source), subject);
  const deadline = Date.now() + 3000;
  while (workbench.ownsProject(project.id) && Date.now() < deadline) await delay(15);
  assert.equal(run.workflowVersion, 3);
  assert.equal(run.automaticDelivery.status, 'completed');
  assert.equal(run.automaticDelivery.delivery.candidateCommit, 'a'.repeat(40));
  assert.equal((await workbench.status(project, run)).downloadAvailable, true);
  assert.deepEqual((await workbench.download(project, run)).bytes, await readFile(archivePath));
  await workbench.shutdown();
  const resumedStore = await new ProjectStore(dataDir).init();
  const resumed = createCandidateDeliveryWorkbench({ ...options, store: resumedStore, runDelivery: () => assert.fail('restart must not dispatch') });
  await resumed.init();
  const stored = resumedStore.getRun(project.id, run.id);
  assert.equal((await resumed.status(stored.project, stored.run)).status, 'completed');
  assert.deepEqual((await resumed.download(stored.project, stored.run)).bytes, await readFile(archivePath));
  await resumedStore.publishSourceChange(project.id, { baseRevision: source.revision, generation: source.generation,
    changeId: randomUUID(), source: { filename: 'fixture.md', content: '# Changed' }, impact: null });
  assert.equal((await resumed.status(stored.project, stored.run)).downloadAvailable, false);
  await assert.rejects(resumed.download(stored.project, stored.run), { status: 409 });
  assert.equal(calls, 1);
});

test('workflow workbench reads stage evidence and a sealed download from SQLite despite a stale JSON projection', async t => {
  const { dataDir, store, project, source, options } = await fixture(t);
  const subject = createLocalExecutionSubject();
  const plan = validateLightweightAcceptancePlan(JSON.parse(await readFile(
    new URL('../examples/calculator-delivery/acceptance-plan.json', import.meta.url), 'utf8')));
  const candidateCommit = 'd'.repeat(40);
  const roles = [];
  const workbench = createCandidateDeliveryWorkbench({ ...options, protocol: 'workflow', modelForRole(role) {
    roles.push(role);
    return () => assert.fail('fixture must not call a model');
  }, async runDelivery(params) {
    const files = lightweightStarterFiles();
    const sourceHash = lightweightSourceHash(files);
    const shellHash = digest(JSON.stringify(await getWebShellFiles()));
    const specRevision = digest(params.requirements);
    const design = freezeDeliveryDesign({ summary: 'Implement a local page.',
      requirements: [{ id: 'R1', sourceQuote: params.requirements, criterion: 'Page is visible.' }],
      tasks: [{ id: 'T1', title: 'Build the page', requirementIds: ['R1'], dependsOn: [] }],
    }, params.requirements);
    const workflow = { designRevision: design.revision, requirementHash: specRevision, planHash: plan.planHash };
    const archive = await createLightweightArchive({ files, candidateCommit, sourceHash, shellHash, workflow });
    const archiveHash = digest(archive);
    const runId = randomUUID(), attemptId = randomUUID();
    const binding = { projectId: runId, runId, taskId: 'lightweight', attemptId, specRevision, planRevision: plan.planHash, candidateCommit };
    const directory = await mkdtemp(path.join(params.outputDir, 'run-'));
    await writeFile(path.join(directory, 'run.json'), JSON.stringify({ version: 1, status: 'failed' }));
    await writeFile(path.join(directory, 'delivery.zip'), archive);
    const journal = openDeliveryJournal(directory);
    try {
      journal.checkpoint({ version: 2, protocol: 'workflow', runId, input: params.input, requirements: params.requirements, specRevision,
        phase: 'delivery', status: 'delivered', plan, events: [],
        design,
        calls: ['design', 'development', 'acceptance', 'review'].map(role => ({ role,
          receipt: { dispatched: true, responseComplete: true, inputTokens: 12, outputTokens: 8 } })),
        failures: [{ owner: 'tests', code: 'browser_check_failed', message: 'The original button did not work.', candidateCommit }],
        attempts: [{ attemptId, candidateCommit, sourceHash, shellHash, development: { status: 'passed' },
          reviews: [{ candidateCommit, sourceHash, issues: [], status: 'passed' }],
          acceptance: { binding, status: 'passed', planHash: plan.planHash, sourceHash, pendingGroups: [], terminationConfirmed: true } }],
        releaseVerification: { status: 'checks_passed', archiveHash },
        delivery: { sha256: archiveHash, candidateCommit, sourceHash, ...workflow, attemptId },
      });
    } finally { journal.close(); }
  } });
  await workbench.init();
  t.after(() => workbench.shutdown());
  assert.deepEqual(workbench.readiness(), { available: true, engine: 'candidate', protocol: 'workflow', ready: true,
    maxCalls: WORKFLOW_BUDGET.maxCalls, timeoutMs: WORKFLOW_BUDGET.timeoutMs });
  assert.deepEqual(roles, ['design', 'development', 'acceptance', 'review']);
  const run = await workbench.start(project.id, consent(source), subject);
  const deadline = Date.now() + 3000;
  while (workbench.ownsProject(project.id) && Date.now() < deadline) await delay(15);
  assert.equal(run.workflowVersion, 4);
  assert.deepEqual(run.stages.map(stage => stage.id), ['source', 'design', 'coding', 'testing', 'review', 'delivery']);
  assert.equal(run.automaticDelivery.protocol, 'workflow');
  await workbench.shutdown();

  const historicalStore = await new ProjectStore(dataDir).init();
  const historical = createCandidateDeliveryWorkbench({ ...options, store: historicalStore, runDelivery: () => assert.fail('restart must not dispatch') });
  await historical.init();
  const saved = historicalStore.getRun(project.id, run.id);
  const status = await historical.status(saved.project, saved.run);
  assert.equal(status.status, 'completed');
  assert.equal(status.protocol, 'workflow');
  assert.equal(status.downloadAvailable, true);
  assert.equal(status.design.tasks[0].title, 'Build the page');
  assert.deepEqual(status.attempts, [{ candidateCommit, self: 'passed', tests: 'passed', review: 'passed' }]);
  assert.deepEqual(status.diagnostics, [{ source: 'tests', code: 'browser_check_failed', message: 'The original button did not work.', candidateCommit }]);
  for (const stage of ['design', 'development', 'verification', 'review']) assert.equal(status.usageByStage[stage].confirmedCalls, 1);
  assert.equal(digest((await historical.download(saved.project, saved.run)).bytes), status.delivery.sha256);
  await historical.shutdown();
});

test('restart during workflow sealing blocks download and never dispatches another runner', async t => {
  const { dataDir, project, source, options } = await fixture(t);
  const sealing = Promise.withResolvers();
  const workbench = createCandidateDeliveryWorkbench({ ...options, protocol: 'workflow', async runDelivery(params) {
    const directory = await mkdtemp(path.join(params.outputDir, 'run-'));
    const journal = openDeliveryJournal(directory);
    try {
      journal.checkpoint({ version: 2, protocol: 'workflow', runId: randomUUID(), input: params.input,
        requirements: params.requirements, specRevision: digest(params.requirements), phase: 'delivery', status: 'sealing',
        calls: [], attempts: [], events: [], failures: [], activeOperation: { kind: 'verify_extracted_release' } });
    } finally { journal.close(); }
    sealing.resolve();
    await new Promise(resolve => params.signal.addEventListener('abort', resolve, { once: true }));
  } });
  await workbench.init();
  t.after(() => workbench.shutdown());
  const run = await workbench.start(project.id, consent(source), createLocalExecutionSubject());
  await sealing.promise;
  assert.equal((await workbench.status(project, run)).stage, 'delivery');

  const restartedStore = await new ProjectStore(dataDir).init();
  const restarted = createCandidateDeliveryWorkbench({ ...options, store: restartedStore, protocol: 'workflow',
    runDelivery: () => assert.fail('restart must not dispatch') });
  await restarted.init();
  const saved = restartedStore.getRun(project.id, run.id);
  const status = await restarted.status(saved.project, saved.run);
  assert.equal(status.status, 'interrupted');
  assert.equal(status.stage, 'delivery');
  assert.equal(status.downloadAvailable, false);
  assert.equal(status.usageUncertain, true);
  assert.equal(restarted.ownsProject(project.id), true);
  await assert.rejects(restarted.download(saved.project, saved.run), { status: 409 });
  await workbench.shutdown();
  await restarted.shutdown();
});

test('a runner exit with an unresolved SQLite checkpoint keeps the project blocked', async t => {
  const { dataDir, project, source, options } = await fixture(t);
  let dispatches = 0;
  const workbench = createCandidateDeliveryWorkbench({ ...options, protocol: 'workflow', async runDelivery(params) {
    dispatches++;
    const directory = await mkdtemp(path.join(params.outputDir, 'run-'));
    const journal = openDeliveryJournal(directory);
    try {
      journal.checkpoint({ version: 2, protocol: 'workflow', runId: randomUUID(), input: params.input,
        requirements: params.requirements, specRevision: digest(params.requirements), phase: 'development', status: 'running',
        attempts: [], events: [], failures: [], calls: [{ id: 'reserved', role: 'development', receipt: null }] });
    } finally { journal.close(); }
    throw new Error('Fixture checkpoint could not be advanced');
  } });
  await workbench.init();
  t.after(() => workbench.shutdown());
  const subject = createLocalExecutionSubject();
  const run = await workbench.start(project.id, consent(source), subject);
  const deadline = Date.now() + 3000;
  while (run.automaticDelivery.status === 'queued' && Date.now() < deadline) await delay(15);
  const status = await workbench.status(project, run);
  assert.equal(status.status, 'interrupted');
  assert.equal(status.stage, 'coding');
  assert.equal(status.usageUncertain, true);
  assert.equal(status.usageByStage.development.uncertainRequests, 1);
  assert.equal(status.downloadAvailable, false);
  assert.equal(workbench.ownsProject(project.id), true);
  await assert.rejects(workbench.start(project.id, consent(source), subject), { status: 409 });
  assert.equal(dispatches, 1);
  await workbench.shutdown();

  const savedStore = await new ProjectStore(dataDir).init();
  const restarted = createCandidateDeliveryWorkbench({ ...options, store: savedStore, protocol: 'workflow',
    runDelivery: () => assert.fail('restart must not dispatch') });
  await restarted.init();
  const saved = savedStore.getRun(project.id, run.id);
  assert.equal((await restarted.status(saved.project, saved.run)).usageUncertain, true);
  assert.equal(restarted.ownsProject(project.id), true);
  await restarted.shutdown();
});

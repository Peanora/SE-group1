import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createCandidateDeliveryWorkbench } from '../lib/candidate-delivery-workbench.mjs';
import { freezeDeliveryDesign } from '../lib/delivery-workflow-contract.mjs';
import { openDeliveryJournal } from '../lib/delivery-run-journal.mjs';
import { WORKFLOW_BUDGET } from '../lib/delivery-workflow.mjs';
import { createLightweightArchive, lightweightSourceHash, lightweightStarterFiles } from '../lib/lightweight-candidate.mjs';
import { validateLightweightAcceptancePlan } from '../lib/lightweight-acceptance.mjs';
import { ProjectStore } from '../lib/store.mjs';
import { createLocalExecutionSubject } from '../lib/team-access.mjs';
import { canonicalJSON } from '../lib/verification-contract.mjs';
import { getWebShellFiles } from '../lib/web-delivery.mjs';
import { createApp } from '../server.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const consent = source => ({ mode: 'model', expectedSourceRevision: source.revision,
  expectedSourceGeneration: source.generation, automaticDelivery: { modelUsageConfirmed: true } });
const execFileAsync = promisify(execFile);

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

test('fixed-profile workbench continues explicitly selected Git source but leaves old checks and usage in its original run', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-reuse-'));
  let app;
  t.after(async () => {
    await app?.close();
    assert.equal(path.dirname(rootDir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(rootDir).startsWith('tf-reuse-'));
    await rm(rootDir, { recursive: true, force: true });
  });
  const sourceQuote = 'The homepage displays a notice.';
  const requirements = `# Fixture\n${sourceQuote}`;
  const implementationContract = 'Serve a local homepage.';
  const planInput = { requirements: [{ id: 'PAGE', criterion: sourceQuote, evidence: ['http', 'browser'] }],
    http: [{ id: 'homepage', sessions: [], steps: [{ id: 'notice', type: 'request', dependsOn: [], requirementIds: ['PAGE'],
      request: { id: 'get-home', method: 'GET', path: '/', assertions: [{ id: 'notice-text', op: 'textIncludes', value: 'fixture' }] } }] }],
    browser: [{ id: 'visible-notice', sessions: ['reader'], limits: { timeoutMs: 60_000, actionTimeoutMs: 5000 }, steps: [
      { id: 'visit', session: 'reader', requirementIds: ['PAGE'], op: 'goto', path: '/' },
      { id: 'read', session: 'reader', requirementIds: ['PAGE'], op: 'text', testId: 'notice', value: 'fixture' },
    ] }], artifacts: [] };
  const designInput = { summary: 'Serve and test a homepage notice.', requirements: [{ id: 'PAGE', sourceQuote, criterion: sourceQuote }],
    tasks: [{ id: 'T_PAGE', title: 'Serve the notice', requirementIds: ['PAGE'], dependsOn: [] },
      { id: 'T_TEST', title: 'Test the notice', requirementIds: ['PAGE'], dependsOn: ['T_PAGE'] }] };
  const plan = validateLightweightAcceptancePlan(planInput);
  const design = freezeDeliveryDesign(designInput, requirements);
  const profilesDir = path.join(rootDir, 'profiles');
  const profile = path.join(profilesDir, digest(requirements));
  const savePlan = input => writeFile(path.join(profile, 'acceptance-plan.json'), JSON.stringify(input));
  await mkdir(profile, { recursive: true });
  await Promise.all([
    savePlan(planInput),
    writeFile(path.join(profile, 'design-plan.json'), JSON.stringify(designInput)),
    writeFile(path.join(profile, 'implementation-contract.md'), implementationContract),
  ]);

  const page = { path: 'public/index.html', content: '<main>fixture</main>\n' };
  const failedTest = { path: 'tests/page.test.mjs', content: 'throw new Error("fixture regression");\n' };
  const failure = { owner: 'development', code: 'node_tests_failed', message: 'The previous candidate did not pass its project test.' };
  let candidate, originalFailure;
  const dispatches = [];
  app = await createApp({ dataDir: path.join(rootDir, 'projects'), teamEnabled: false, executionService: null,
    candidateDeliveryEnabled: true, candidateDeliveryProtocol: 'workflow', candidateDeliveryExecutable: process.execPath,
    candidateDeliveryProfilesDir: profilesDir,
    agentEnvironment: { LLM_BASE_URL: 'https://fixture.invalid/v1', LLM_MODEL: 'fixture', LLM_API_KEY: 'fixture-test-secret' },
    candidateDeliveryModelFetch: () => assert.fail('continuation fixture must never call a model'),
    async candidateDeliveryRun({ outputDir, input, seed, acceptancePlan }) {
      dispatches.push({ input, seed, acceptancePlan });
      const directory = await mkdtemp(path.join(outputDir, 'run-'));
      const record = { version: 2, protocol: 'workflow', runId: randomUUID(), input,
        requirements, specRevision: digest(requirements), phase: 'development', status: 'failed',
        plan: { plan: acceptancePlan, planHash: digest(canonicalJSON(acceptancePlan)) }, design,
        planning: { designPlanHash: design.revision, implementationContractHash: digest(implementationContract) },
        calls: [], attempts: [], events: [], failures: [], activeOperation: null };
      if (seed) {
        const { sourceRunId, candidateCommit, sourceHash, previousPlanHash } = seed;
        record.seed = { sourceRunId, candidateCommit, sourceHash, previousPlanHash };
      } else {
        const workspace = await mkdtemp(path.join(directory, 'candidate-'));
        const git = (...args) => execFileAsync('git', ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false',
          '-c', 'user.name=Taskflow Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: workspace });
        await git('init', '--quiet');
        await mkdir(path.join(workspace, 'public'));
        await writeFile(path.join(workspace, page.path), page.content);
        await git('add', '--', page.path);
        await git('commit', '--quiet', '--no-verify', '-m', 'Serve homepage');
        const firstCommit = (await git('rev-parse', 'HEAD')).stdout.trim();
        await mkdir(path.join(workspace, 'tests'));
        await writeFile(path.join(workspace, failedTest.path), failedTest.content);
        await git('add', '--', failedTest.path);
        await git('commit', '--quiet', '--no-verify', '-m', 'Add failing project test');
        const candidateCommit = (await git('rev-parse', 'HEAD')).stdout.trim();
        const sourceHash = lightweightSourceHash([page, failedTest]);
        candidate = { workspace, candidateCommit, sourceHash };
        originalFailure = { ...failure, candidateCommit };
        record.attempts.push(
          { attemptId: randomUUID(), taskId: 'T_PAGE', candidateCommit: firstCommit, sourceHash: lightweightSourceHash([page]),
            terminationConfirmed: true, development: { status: 'passed' } },
          { attemptId: randomUUID(), taskId: 'T_TEST', ...candidate, terminationConfirmed: true,
            development: { status: 'failed', nodeTests: [{ paths: [failedTest.path], passed: false }] } },
        );
        record.calls.push({ role: 'development', receipt: { dispatched: true, responseComplete: true, inputTokens: 12, outputTokens: 8 } });
        record.failures.push(originalFailure);
      }
      const journal = openDeliveryJournal(directory);
      try { journal.checkpoint(record); } finally { journal.close(); }
    },
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const project = await app.store.create({ name: 'Continuation fixture', source: { filename: 'fixture.md', content: requirements } });
  const source = app.store.getSourceVersion(project.id);
  const runsUrl = `http://127.0.0.1:${app.server.address().port}/api/projects/${project.id}/runs`;
  const post = (version, reuseCandidateRunId) => fetch(runsUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...consent(version), automaticDelivery: { modelUsageConfirmed: true, reuseCandidateRunId } }) });
  const statusOf = async run => (await fetch(`${runsUrl}/${run.id}/automatic-delivery`)).json();
  async function waitForFailure(run) {
    const deadline = Date.now() + 10_000;
    let status = await statusOf(run);
    while (['queued', 'running'].includes(status.status) && Date.now() < deadline) {
      await delay(20);
      status = await statusOf(run);
    }
    assert.equal(status.status, 'failed', JSON.stringify(status));
    return status;
  }

  const started = await post(source);
  assert.equal(started.status, 201);
  const { run: original } = await started.json();
  const previous = await waitForFailure(original);
  const { candidateCommit, sourceHash, workspace } = candidate;
  assert.deepEqual(previous.reusableCandidate, { runId: original.id, candidateCommit });
  assert.deepEqual(previous.attempts.map(attempt => attempt.self), ['passed', 'failed']);
  assert.equal(previous.usageByStage.development.confirmedCalls, 1);
  assert.equal(previous.diagnostics[0].code, failure.code);

  const continued = await post(source, original.id);
  assert.equal(continued.status, 201);
  const { run: resumed } = await continued.json();
  assert.notEqual(resumed.id, original.id);
  const fresh = await waitForFailure(resumed);
  assert.deepEqual(dispatches.map(({ input }) => input.runId), [original.id, resumed.id]);
  const expectedSeed = { sourceRunId: original.id, candidateCommit, sourceHash, files: [page, failedTest],
    passedTasks: ['T_PAGE'], failedTests: [failedTest.path], feedback: originalFailure };
  assert.deepEqual(dispatches[1].seed, expectedSeed);
  assert.deepEqual(fresh.attempts, []);
  assert.deepEqual(fresh.diagnostics, []);
  assert.equal(fresh.usageByStage.development.confirmedCalls, 0);
  assert.equal(fresh.downloadAvailable, false);
  assert.deepEqual((await statusOf(original)).attempts, previous.attempts);

  const longerPlan = structuredClone(planInput);
  longerPlan.browser[0].limits.timeoutMs = 120_000;
  await savePlan(longerPlan);
  const longer = await post(source, original.id);
  assert.equal(longer.status, 201);
  await waitForFailure((await longer.json()).run);
  assert.deepEqual(dispatches[2].seed, { ...expectedSeed, previousPlanHash: plan.planHash });
  assert.deepEqual(dispatches[2].acceptancePlan, validateLightweightAcceptancePlan(longerPlan).plan);

  const differentActionTimeout = structuredClone(longerPlan);
  differentActionTimeout.browser[0].limits.actionTimeoutMs = 6000;
  const differentAssertion = structuredClone(longerPlan);
  differentAssertion.browser[0].steps[1].value = 'changed assertion';
  for (const changedPlan of [differentActionTimeout, differentAssertion]) {
    await savePlan(changedPlan);
    const rejected = await post(source, original.id);
    assert.equal(rejected.status, 409);
    assert.match((await rejected.json()).error, /配置不一致/u);
  }
  await savePlan(planInput);
  await writeFile(path.join(workspace, page.path), '<main>changed after the prior run</main>\n');
  const tampered = await post(source, original.id);
  assert.equal(tampered.status, 409);
  assert.match((await tampered.json()).error, /Git|源码摘要/u);
  await writeFile(path.join(workspace, page.path), page.content);
  await app.store.publishSourceChange(project.id, { baseRevision: source.revision, generation: source.generation,
    changeId: randomUUID(), source: { filename: 'fixture.md', content: '# Revised requirement' }, impact: null });
  const superseded = await post(app.store.getSourceVersion(project.id), original.id);
  assert.equal(superseded.status, 409);
  assert.match((await superseded.json()).error, /当前需求/u);
  assert.equal((await statusOf(original)).reusableCandidate, undefined);
  assert.equal(dispatches.length, 3);
});

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCandidateDeliveryWorkbench } from '../lib/candidate-delivery-workbench.mjs';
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

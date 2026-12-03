import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateLightweightAcceptancePlan } from '../lib/lightweight-acceptance.mjs';
import { inspectLightweightArchive } from '../lib/lightweight-archive-verification.mjs';
import { createLightweightArchive, lightweightSourceHash } from '../lib/lightweight-candidate.mjs';
import { minimalEnv, runProcess } from '../lib/managed-process.mjs';
import { readWebArchiveEntries } from '../lib/web-archive.mjs';
import { getWebShellFiles } from '../lib/web-delivery.mjs';
import { createZip } from '../lib/zip.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const files = [{ path: 'src/app.mjs', content: `export async function createApp() {
  return { handle() { return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'cold archive fixture' }; } };
}\n` }];

async function fixture(expected = 'cold archive fixture') {
  const requirements = 'The homepage must say cold archive fixture.';
  const definition = { requirements: [{ id: 'HOME', criterion: requirements, evidence: ['http'] }], http: [{
    id: 'home', sessions: [], steps: [{ id: 'open', type: 'request', dependsOn: [], requirementIds: ['HOME'],
      request: { id: 'home-request', method: 'GET', path: '/', assertions: [
        { id: 'status', op: 'status', value: 200 }, { id: 'message', op: 'textIncludes', value: expected },
      ] } }],
  }], browser: [], artifacts: [] };
  const plan = validateLightweightAcceptancePlan(definition);
  const candidate = { candidateCommit: 'a'.repeat(40), sourceHash: lightweightSourceHash(files),
    shellHash: hash(JSON.stringify(await getWebShellFiles())) };
  const archive = await createLightweightArchive({ files, ...candidate });
  const binding = { projectId: 'archive-test', runId: 'archive-test', taskId: 'lightweight', attemptId: 'attempt-1',
    specRevision: hash(requirements), planRevision: plan.planHash, candidateCommit: candidate.candidateCommit };
  const run = { version: 1, runId: binding.runId, status: 'delivered', requirements, specRevision: binding.specRevision, plan,
    delivery: { archive: 'delivery.zip', sha256: hash(archive), candidateCommit: candidate.candidateCommit,
      sourceHash: candidate.sourceHash, requirementHash: binding.specRevision, planHash: plan.planHash, attemptId: binding.attemptId },
    attempts: [{ attemptId: binding.attemptId, ...candidate, acceptance: { status: 'passed',
      binding, sourceHash: candidate.sourceHash, planHash: plan.planHash } }] };
  return { archive, binding, run };
}

test('valid archive binds the original requirement, frozen plan and exact candidate', async () => {
  const { archive, binding, run } = await fixture();
  const result = await inspectLightweightArchive(archive, run);
  assert.equal(result.archiveHash, run.delivery.sha256);
  assert.deepEqual(result.binding, binding);
  assert.deepEqual(result.files, files);

  const differentRequirement = { ...run, requirements: run.requirements + ' Changed.' };
  await assert.rejects(inspectLightweightArchive(archive, differentRequirement), /需求、清单或候选/u);
  const differentPlan = await fixture('different result');
  await assert.rejects(inspectLightweightArchive(archive, { ...run, plan: differentPlan.run.plan }), /需求、清单或候选/u);
  await assert.rejects(inspectLightweightArchive(archive, { ...run, attempts: [] }), /同一次候选/u);
});

test('archive digest and trusted shell fail closed even with a rewritten ZIP directory', async () => {
  const { archive, run } = await fixture();
  const { entries } = readWebArchiveEntries(archive);
  const modified = createZip([...entries].map(([name, file]) => ({
    name, content: name === 'server.mjs' ? file.content + '// changed launcher\n' : file.content,
  })));
  await assert.rejects(inspectLightweightArchive(modified, run), /SHA-256/u);
  await assert.rejects(inspectLightweightArchive(modified, { ...run, delivery: { ...run.delivery, sha256: hash(modified) } }), /可信版本/u);
});

test('native archive launch, STOP, and fresh business recheck', {
  skip: process.platform !== 'win32' || process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1' || !process.env.EXECUTION_SANDBOX_EXE,
  timeout: 120_000,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tf-lightweight-revalidation-'));
  let safeToRemove = false;
  t.after(async () => {
    const relative = path.relative(path.resolve(tmpdir()), directory);
    assert.ok(relative.startsWith('tf-lightweight-revalidation-') && path.basename(relative) === relative);
    if (safeToRemove) await rm(directory, { recursive: true, force: true });
  });
  const { archive, run } = await fixture();
  const archiveFile = path.join(directory, 'delivery.zip');
  const runFile = path.join(directory, 'trusted-run.json');
  await writeFile(archiveFile, archive);
  await writeFile(runFile, JSON.stringify(run));
  const result = await runProcess(process.execPath, [path.join(import.meta.dirname, '../scripts/verify-lightweight-archive.mjs'),
    '--archive', archiveFile, '--run', runFile, '--output', path.join(directory, 'results')], {
    env: { ...minimalEnv(), EXECUTION_SANDBOX_EXE: process.env.EXECUTION_SANDBOX_EXE }, timeoutMs: 90_000,
  });
  assert.equal(result.terminationConfirmed, true);
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const summary = JSON.parse(result.stdout);
  const report = JSON.parse(await readFile(summary.report, 'utf8'));
  safeToRemove = report.coldStart?.terminationConfirmed === true && report.acceptance?.terminationConfirmed === true;
  assert.equal(summary.modelCalls, 0);
  assert.equal(summary.requirementHash, run.specRevision);
  assert.equal(report.status, 'checks_passed', JSON.stringify({ coldStart: report.coldStart, error: report.error,
    failure: report.acceptance?.failure }));
  assert.equal(report.coldStart.httpStatus, 200);
  assert.equal(report.coldStart.stopAcknowledged, true);
  assert.equal(report.coldStart.portClosed, true);
  assert.equal(report.sourceUnchanged, true);
  assert.equal(report.acceptance.groups.length, 1);
  assert.ok(report.acceptance.groups[0].report.checks.some(check => check.id === 'message' && check.passed));
  assert.deepEqual(await readFile(archiveFile), archive);
});

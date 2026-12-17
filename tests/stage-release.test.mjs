import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';
import { stageSuiteHash } from '../lib/agentic/workflow/stage-ledger.mjs';
import { runStageSchedule, stageSourceHash } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageReleaseInput, verifyStageRelease } from '../lib/agentic/delivery/stage-release.mjs';
import { ACCEPTANCE_POLICY_HASH } from '../lib/agentic/acceptance/validation.mjs';
import { createStageGit } from '../lib/agentic/coder/stage-git.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { readProjectFiles } from '../lib/runtime/project-files.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
async function fixture() {
  const config = stageFixture();
  const io = stageAdapters();
  for (const stage of config.plan.stages) stage.requirementIds = ['R' + stage.index];
  io.verify = async job => {
    const { stage, base, previousSuites } = job;
    const httpTestCode = [
      'import test from "node:test"; import assert from "node:assert/strict";',
      'import { requestJson } from "./harness.mjs";',
      'test("[' + stage.requirementIds[0] + '] home", async () => { assert.equal((await requestJson("/")).status, 200); });',
    ].join('\n');
    const suite = { id: stage.id, httpTestCode, httpHash: sha(httpTestCode), policyHash: ACCEPTANCE_POLICY_HASH,
      requirementIds: stage.requirementIds };
    await job.saveSuite(suite);
    const evidence = [suite, ...previousSuites].map(s => ({
      stage: s.id, script: s.httpHash, source: base.digest, passed: 1, failed: 0, sourceUnchanged: true, terminationConfirmed: true,
      requirements: s.requirementIds, names: ['[' + s.requirementIds[0] + '] home'],
    }));
    return { ok: true, suite, digest: base.digest, commit: base.commit, evidence };
  };
  const { state, candidate } = await runStageSchedule({ ...config, io });
  return { state, plan: config.plan,
    candidate: { candidateCommit: candidate.commit, sourceHash: candidate.digest, files: candidate.files } };
}

test('T09 · changing sources, commit, requirements or QA evidence forbids inheriting green results', async () => {
  const { plan, state, candidate } = await fixture();
  assert.equal(stageReleaseInput(state, plan, candidate).changed, false);
  assert.equal(stageReleaseInput(state, plan, { ...candidate, candidateCommit: 'c'.repeat(40) }).changed, true);
  assert.throws(() => stageReleaseInput(state, plan, { ...candidate, files: candidate.files.slice(1) }));
  const files = [...candidate.files, { path: 'README.md', content: 'update' }];
  assert.equal(stageReleaseInput(state, plan, { ...candidate, files, sourceHash: stageSourceHash(files) }).changed, true);
  for (const breakEvidence of [
    s => { s.stages[1].quick.commit = 'old'; },
    s => { s.stages[2].qa.evidence.pop(); },
    s => { s.stages[2].qa.evidence[0].sourceUnchanged = false; },
    s => { s.stages[2].qa.evidence[1].names = []; },
    s => { s.stable = s.stages[0].candidate; },
    s => { s.stages[0].suite.requirementIds = []; },
    s => { s.stages[0].suite.httpTestCode += ' // edited'; },
    s => { s.stages[0].suite.policyHash = 'out-of-date'; },
    s => { s.questions.push({ answer: null }); },
    s => { s.leases[0].status = 'revoking'; },
    s => { s.scopeChange = { id: 'open' }; },
  ]) {
    const copy = structuredClone(state);
    breakEvidence(copy);
    copy.stages[0].qa.suiteHash = copy.stages[0].suiteHash = stageSuiteHash(copy.stages[0].suite);
    assert.throws(() => stageReleaseInput(copy, plan, candidate));
  }
  await assert.rejects(verifyStageRelease({ stagePolicy: {}, verifyArchive: false }, candidate), /正式包复验/u);
});

test('T06/T09 · rebuild immutable Git refs from the journal and materialize the identical verified tree', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'taskflow-stage-git-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  async function repo(name) {
    const workspace = path.join(home, name);
    await mkdir(workspace);
    await installWebShell({ workspace });
    const git = await createStageGit(workspace, new AbortController().signal);
    return { workspace, git };
  }
  const first = await repo('orig');
  const config = stageFixture();
  const { candidate, state } = await runStageSchedule({ ...config, io: { ...stageAdapters(), commit: first.git.commit } });
  assert.ok(state.commits.some(c => c.parents.length === 2));
  const restored = await repo('restored');
  const { candidate: checked } = await runStageSchedule({ ...config, resume: state,
    io: { ...stageAdapters(), commit: restored.git.commit, develop: () => assert.fail('already settled') } });
  assert.equal(checked.commit, candidate.commit);
  await restored.git.materialize(checked);
  assert.deepEqual(await readProjectFiles(restored.workspace), candidate.files);
  await assert.rejects(restored.git.commit({ ...state.commits.at(-1), digest: sha('tampered'), files: checked.files }));
});

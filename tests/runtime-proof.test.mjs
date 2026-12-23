import { execApiTestNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeProjectManifest, writeProjectManifest, readProjectManifest } from '../lib/runtime/project-manifest.mjs';
import { resolveRuntimeProofPolicy, evaluateRuntimeProof, readRuntimeProof, formatRuntimeProofBlock } from '../lib/agentic/workflow/runtime-proof.mjs';
import { captureVerificationEnvironment, isReusableCodingTestResult } from '../lib/agentic/workflow/brownfield-verification.mjs';
import { evaluateReleasePrerequisites } from '../lib/agentic/workflow/node-registry.mjs';

const commitSha = 'a'.repeat(40);
const manifest = { runtimeProof: { required: true, runtime: 'unreal', target: 'pie',
  requiredFlowIds: ['move'], report: 'proof.json' } };
const spec = { experienceContract: { criteria: [{ id: 'EXP-01' }] } };
const policy = resolveRuntimeProofPolicy({ manifest, spec });
const proof = { schemaVersion: 1, runtime: 'unreal', target: 'pie', commitSha, executionId: 'run',
  buildOk: true, bootOk: true, ok: true, flows: [{ id: 'EXP-01', ok: true, after: 0 }, { id: 'move', ok: true, observed: 'x=2' }] };
const evaluate = patch => evaluateRuntimeProof({ ...proof, ...patch }, { policy, candidateCommit: commitSha, executionId: 'run' });

function workspace(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('schema, bindings, runtime target, build, startup and blocking issues fail closed', () => {
  assert.equal(evaluate({}).status, 'passed');
  assert.equal(evaluateRuntimeProof(null, {}).status, 'not_required');
  assert.match(formatRuntimeProofBlock(evaluate({})), /unreal\/pie/u);
  for (const patch of [{ schemaVersion: '1' }, { runtime: 'unity' }, { target: 'editor' }, { commitSha: '' },
    { executionId: 'old' }, { buildOk: false, buildNotApplicable: true }, { bootOk: false }, { ok: false },
    { blockingIssues: ['broken'] }, { blockingIssues: {} }]) assert.equal(evaluate(patch).ok, false);
  assert.equal(evaluateRuntimeProof({ ...proof, runtime: 'python', buildOk: undefined, buildNotApplicable: true }, {}).ok, true);
});

test('frozen IDs require unique successful observable flows', () => {
  assert.deepEqual(policy.requiredFlowIds, ['EXP-01', 'move']);
  assert.equal(resolveRuntimeProofPolicy({ manifest, spec }).policyFingerprint, policy.policyFingerprint);
  for (const flows of [null, [], [proof.flows[0]], [...proof.flows, proof.flows[0]],
    [...proof.flows, { id: 'extra', ok: false, after: true }], [...proof.flows, { id: 'extra', ok: true, evidence: ' ' }]]) {
    assert.equal(evaluate({ flows }).ok, false);
  }
  assert.deepEqual(evaluate({ flows: [] }).missingFlowIds, policy.requiredFlowIds);
});

test('manifest round trip and canonical path only', async t => {
  const dir = workspace(t);
  const buildCache = { persistentStage: true, preserveDirs: ['Intermediate', '../unsafe', '/root', 'C:\\tmp'] };
  await writeProjectManifest(dir, { ...manifest, buildCache });
  const result = await readProjectManifest(dir);
  assert.deepEqual(result.buildCache.preserveDirs, ['Intermediate']);
  assert.deepEqual(result.runtimeProof, manifest.runtimeProof);
  assert.equal(normalizeProjectManifest({ runtimeProof: { report: '../bad' } }).runtimeProof.report, 'visual-qa/runtime-proof.json');
  writeFileSync(path.join(dir, 'runtime-proof.json'), JSON.stringify(proof));
  assert.equal(readRuntimeProof(dir, policy).exists, false);
  writeFileSync(path.join(dir, 'proof.json'), '{');
  assert.ok(readRuntimeProof(dir, policy).parseError);
});

test('Core Tests PASS + UE Build PASS + UE Boot PASS + Visual QA PASS + Runtime Proof FAIL blocks delivery even after policy stripping', async t => {
  const dir = workspace(t);
  await writeProjectManifest(dir, manifest);
  const frozen = resolveRuntimeProofPolicy({ manifest: await readProjectManifest(dir), spec });
  await writeProjectManifest(dir, {});
  const testResult = { ok: true, exitCode: 0, actualExecuted: true, command: 'node verify.mjs', commitSha,
    treeSha: 'b'.repeat(40), environment: captureVerificationEnvironment(dir), stdout: 'Core Tests PASS, UE Build PASS, UE Boot PASS, Visual QA PASS' };
  const bf = { ok: true, worktreePath: dir, headCommitSha: commitSha, testResult };
  const nodeTraces = Object.fromEntries(['design_review', 'coding', 'api_test', 'e2e_test', 'review'].map(id => [id, { status: 'passed' }]));
  const run = { id: 'run', executionMode: 'brownfield', nodeTraces, projectManifest: await readProjectManifest(dir),
    brownfieldState: { runtimeProofPolicy: frozen, brownfield: bf, review: { verdict: 'pass', candidateCommit: commitSha } } };
  const file = path.join(dir, policy.report);
  assert.equal(isReusableCodingTestResult(testResult, { run, bf }), false);
  writeFileSync(file, JSON.stringify(proof));
  assert.deepEqual(evaluateReleasePrerequisites(run).blockers, []);
  assert.equal(isReusableCodingTestResult(testResult, { run, bf }), true);
  writeFileSync(file, JSON.stringify({ ...proof, blockingIssues: ['input ignored'] }));
  const gate = evaluateReleasePrerequisites(run);
  assert.equal(gate.ok, false);
  assert.match(gate.blockers.join(), /blockingIssues/u);
  assert.equal(isReusableCodingTestResult(testResult, { run, bf }), false);
});

test('api_test retains a failed audit when repository verification itself passed', async t => {
  const worktreePath = workspace(t);
  const bf = { worktreePath, headCommitSha: commitSha };
  const state = { brownfield: bf, onboarding: { manifest }, spec };
  const artifacts = [];
  const tracer = { registerArtifact: artifact => artifacts.push(artifact),
    finishNode: (node, result) => assert.equal(result.status, 'failed') };
  const inspectWorktree = () => ({ exists: true, isGitRepo: true, dirty: false, worktreePath,
    headCommitSha: commitSha, treeSha: 'b'.repeat(40), expectedCommand: 'node verify.mjs' });
  const runRepoVerify = () => ({ ok: true, command: 'node verify.mjs', actualExecuted: true, exitCode: 0 });
  await assert.rejects(execApiTestNode({ state, tracer, inspectWorktree, runRepoVerify,
    ac: new AbortController(), run: { id: 'run' } }), /运行态证明/u);
  assert.ok(bf.testResult.ok && !bf.ok);
  assert.equal(state.runtimeProofPolicy.policyFingerprint, policy.policyFingerprint);
  assert.equal(bf.runtimeProof.status, 'failed');
  assert.ok(artifacts.some(a => a.name === 'runtime-proof-audit.json'));
});

test('runtime contract and passed-only diagnostics include all frozen IDs', async () => {
  const { formatRuntimeProofContract } = await import('../lib/agentic/workflow/runtime-proof.mjs');
  assert.equal(formatRuntimeProofContract({ required: false }), '');
  const frozen = { ...policy, requiredFlowIds: ['FLOW-01', 'EXP-01', 'EXP-02'] };
  const contract = formatRuntimeProofContract(frozen);
  for (const token of [policy.report, ...frozen.requiredFlowIds, '"ok": true', 'passed',
    'TASKFLOW_CANDIDATE_COMMIT', 'TASKFLOW_EXECUTION_ID']) assert.ok(contract.includes(token), token);
  const result = evaluateRuntimeProof({ ...proof, flows: [{ id: 'FLOW-01', passed: true, after: 1 }] },
    { policy: frozen, candidateCommit: commitSha, executionId: 'run' });
  assert.ok(result.blockers.includes('流程缺少布尔字段 ok: true（仅提供 passed） FLOW-01'));
  assert.deepEqual(result.missingFlowIds, frozen.requiredFlowIds);
});

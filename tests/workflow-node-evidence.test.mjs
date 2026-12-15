import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../lib/core/store.mjs';
import { createPipelineTracer, digestText } from '../lib/agentic/context.mjs';
import { dehydrateRunForStorage } from '../lib/core/artifact-blobs.mjs';
import { PIPELINE_NODE_SPECS, evaluateReleasePrerequisites } from '../lib/agentic/workflow/node-registry.mjs';

const candidateCommit = 'a'.repeat(40);
const sourceHash = digestText('sources');
const id = 'run-for-evidence';
const requirements = '图书借阅后库存扣一';
const graph = { nodes: PIPELINE_NODE_SPECS.map(n => ({
  id: n.id, enabled: !['meeting', 'planning', 'design_review'].includes(n.id),
})) };
const evidenceScope = { runId: id, graph, requirements, mode: 'greenfield' };

function reportTrace(scope = evidenceScope) {
  const tracer = createPipelineTracer({ evidenceScope: scope });
  const file = (nodeId, name, content = name) => tracer.registerArtifact({ nodeId, name, title: name, content });
  file('intake', 'requirements.md', requirements);
  tracer.finishNode('intake');
  for (const skip of ['meeting', 'planning', 'design_review']) tracer.finishNode(skip, { status: 'skipped', summary: '已关闭' });
  tracer.startNode('spec');
  file('spec', 'spec.json', '{"requirements":[{"id":"REQ-01"}]}');
  file('spec', 'spec.md');
  tracer.finishNode('spec', { proof: { count: 1, uncovered: 0, clauseIds: ['REQ-01'] } });
  tracer.startNode('coding');
  file('coding', 'static-check-report-r1.md');
  tracer.finishNode('coding', { proof: { candidateCommit, sourceHash, files: 1, checked: true },
    testSuite: { passed: 1, failed: 0 } });
  for (const node of ['api_test', 'e2e_test']) {
    tracer.startNode(node, { inputContext: { candidateCommit, sourceHash } });
    const scriptArtifact = node + '.js';
    const logArtifact = node + '.log';
    file(node, scriptArtifact);
    file(node, logArtifact);
    tracer.finishNode(node, { testSuite: { scriptArtifact, logArtifact, rawLog: logArtifact, passed: 1, failed: 0, cases: [{ name: 'check', passed: true }] } });
  }
  tracer.startNode('review', { inputContext: { candidateCommit, sourceHash } });
  file('review', 'review-report-r1.md');
  tracer.finishNode('review', { reviewSeats: { reportArtifact: 'review-report-r1.md',
    verdict: 'pass', routing: 'accepted', openBlockingIssues: 0, complete: true } });
  return { id, nodeEvidenceVersion: 1, workflowGraph: structuredClone(scope.graph), nodeTraces: tracer.snapshot(),
    artifacts: tracer.listArtifacts(), automaticDelivery: { attempts: [{ candidateCommit, sourceHash, routing: 'accepted' }] } };
}

test('new runs require a current receipt, not just a passed label, for every enabled node', () => {
  const run = reportTrace();
  assert.equal(evaluateReleasePrerequisites(run).ok, true);
  assert.equal(run.nodeTraces.meeting.evidence?.status, 'not_applicable');
  for (const id of ['intake', 'spec', 'coding', 'api_test', 'e2e_test', 'review']) {
    const missing = structuredClone(run);
    delete missing.nodeTraces[id].evidence;
    assert.equal(evaluateReleasePrerequisites(missing).ok, false, id);
    delete missing.nodeTraces[id];
    assert.equal(evaluateReleasePrerequisites(missing).ok, false, id);
  }
});

test('changed graph, source, candidate, approval, scripts, results or artifact content invalidate release', () => {
  const mutations = [
    run => { run.id = 'other'; },
    run => { run.workflowGraph.nodes[1].enabled = true; },
    run => { run.automaticDelivery.attempts[0].candidateCommit = 'b'.repeat(40); },
    run => { run.automaticDelivery.attempts[0].sourceHash = digestText('new'); },
    run => { run.artifacts[0].content += '，改为扣二'; },
    run => { run.artifacts.splice(run.artifacts.findIndex(a => a.name === 'api_test.js'), 1); },
    run => { run.nodeTraces.review.reviewSeats.openBlockingIssues++; },
    run => { run.nodeTraces.api_test.testSuite.passed = 0; },
    run => { run.nodeTraces.e2e_test.testSuiteCurrent = false; },
    run => { run.nodeTraces.spec.attempt++; },
    run => { run.nodeTraces.review.evidence = run.nodeTraces.api_test.evidence; },
  ];
  for (const mutate of mutations) {
    const run = reportTrace();
    mutate(run);
    assert.equal(evaluateReleasePrerequisites(run).ok, false, String(mutate));
  }
});

test('retry may not reuse an earlier trace or evidence; repository versions survive snapshots', () => {
  const tracer = createPipelineTracer({ evidenceScope: { ...evidenceScope, mode: 'brownfield' } });
  tracer.startNode('api_test');
  tracer.finishNode('api_test', { testCommitSha: candidateCommit, testCommand: 'npm test', status: 'failed' });
  assert.equal(tracer.snapshot().api_test.testCommitSha, candidateCommit);
  assert.equal(tracer.snapshot().api_test.evidence.status, 'failed');
  tracer.startNode('api_test');
  assert.equal(tracer.snapshot().api_test.testCommitSha, undefined);
  assert.equal(tracer.snapshot().api_test.evidence, undefined);
  tracer.finishNode('api_test', { status: 'awaiting_approval' });
  assert.equal(tracer.snapshot().api_test.evidence.status, 'awaiting_human');
  tracer.finishNode('release', { status: 'failed', releasedCommitSha: candidateCommit });
  assert.equal(tracer.snapshot().release.releasedCommitSha, candidateCommit);
});

test('a status without an artifact or any actual check is not a successful verification', () => {
  const tracer = createPipelineTracer({ evidenceScope });
  tracer.startNode('api_test', { inputContext: { candidateCommit, sourceHash } });
  tracer.finishNode('api_test', { testSuite: { passed: 0, failed: 0 } });
  assert.equal(tracer.snapshot().api_test.evidence?.status, 'missing');
  assert.ok(tracer.snapshot().api_test.evidence.checks.some(c => c.status === 'missing'));
});

test('storing duplicate log text as a reference preserves evidence but switching the reference does not', async () => {
  const stored = await dehydrateRunForStorage(reportTrace(), {
    put: async text => ({ sha256: digestText(text), bytes: Buffer.byteLength(text) }),
  });
  const run = JSON.parse(JSON.stringify(stored));
  const suite = run.nodeTraces.api_test.testSuite;
  assert.equal(suite.rawLogRef, 'api_test.log');
  assert.equal(evaluateReleasePrerequisites(run).ok, true);
  suite.rawLogRef = 'e2e_test.log';
  assert.equal(evaluateReleasePrerequisites(run).ok, false);
});

test('approval is bound to the original decision, and cannot be replaced with another approval', () => {
  const cfg = structuredClone(graph);
  cfg.nodes.find(n => n.id === 'review').requireHumanApproval = true;
  const decision = { runId: id, action: 'approve', nodeId: 'review', challengeId: 'challenge-1', actor: '负责人' };
  const run = reportTrace({ ...evidenceScope, graph: cfg, gateApprovals: [decision] });
  run.gateApprovals = [decision];
  assert.equal(evaluateReleasePrerequisites(run).ok, true);
  run.gateApprovals = [{ ...decision, challengeId: 'new' }];
  assert.equal(evaluateReleasePrerequisites(run).ok, false);
  delete run.gateApprovals;
  assert.equal(evaluateReleasePrerequisites(run).ok, false);
  const waiting = reportTrace({ ...evidenceScope, graph: cfg });
  assert.equal(waiting.nodeTraces.review.evidence.status, 'awaiting_human');
  assert.equal(evaluateReleasePrerequisites(waiting).ok, false);
});

test('new attempt numbers can repeat, but logs and scripts must be supplied again', () => {
  const run = reportTrace();
  const tracer = createPipelineTracer({ evidenceScope, initialNodeTraces: run.nodeTraces, initialArtifacts: run.artifacts });
  const previous = run.nodeTraces.e2e_test;
  tracer.startNode('e2e_test', { attempt: previous.attempt, inputContext: previous.inputContext });
  tracer.finishNode('e2e_test', { testSuite: previous.testSuite });
  assert.equal(tracer.snapshot().e2e_test.evidence.status, 'missing');
});

test('an absent or altered stored artifact cannot be released solely because its metadata is present', async () => {
  const { storedEvidenceAvailable } = await import('../lib/agentic/workflow/evidence-policy.mjs');
  const contents = new Map();
  const stored = await dehydrateRunForStorage(reportTrace(), {
    async put(text) {
      const sha256 = digestText(text);
      contents.set(sha256, text);
      return { sha256, bytes: Buffer.byteLength(text) };
    },
  });
  const store = { readArtifactContent: async artifact => contents.get(artifact.blobRef) ?? null };
  assert.equal(await storedEvidenceAvailable(stored, store), true);
  contents.set(digestText('api_test.js'), 'different checks');
  assert.equal(await storedEvidenceAvailable(stored, store), false);
  contents.delete(digestText('api_test.js'));
  assert.equal(await storedEvidenceAvailable(stored, store), false);
});

test('a nominally passing browser case needs an actual page check and assertion', () => {
  for (const change of [{ assertions: 0 }, { pageChecked: false }, { skipped: true }, { passed: false }]) {
    const tracer = createPipelineTracer({ evidenceScope });
    tracer.startNode('e2e_test', { inputContext: { candidateCommit, sourceHash } });
    for (const name of ['test.js', 'result.log']) tracer.registerArtifact({ nodeId: 'e2e_test', name, title: name, content: name });
    tracer.finishNode('e2e_test', { testSuite: { kind: 'e2e_browser_edge', scriptArtifact: 'test.js', logArtifact: 'result.log',
      passed: 1, failed: 0, cases: [{ name: '[REQ-01] Borrow', passed: true, assertions: 1, pageChecked: true, ...change }] } });
    const node = tracer.snapshot().e2e_test;
    assert.equal(node.evidence.status, 'missing');
    assert.equal(node.status, 'failed');
    assert.deepEqual(node.evidence.clauseIds, ['REQ-01']);
  }
});

test('a warm cache or a hydrated copy cannot hide changes to evidence on disk', async t => {
  const { storedEvidenceAvailable } = await import('../lib/agentic/workflow/evidence-policy.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'taskflow-node-evidence-'));
  const store = new ProjectStore(directory);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const run = await dehydrateRunForStorage(reportTrace(), store.blobs);
  const hydrated = await store.hydrateRun(run);
  const script = run.artifacts.find(file => file.name === 'api_test.js');
  const target = store.blobs.blobPath(script.sha256);
  assert.equal(await store.readArtifactContent(script), 'api_test.js');
  assert.equal(await storedEvidenceAvailable(run, store), true);
  await writeFile(target, 'bad_test.js');
  assert.equal(await storedEvidenceAvailable(run, store), false);
  assert.equal(await storedEvidenceAvailable(hydrated, store), false);
  await writeFile(target, 'api_test.js');
  assert.equal(await storedEvidenceAvailable(run, store), true);
  await unlink(target);
  assert.equal(await storedEvidenceAvailable(run, store), false);
});

test('a gap in requirement coverage stops the scheduled handoff, including when the status was originally passed', async () => {
  const { assertCurrentNodeEvidence } = await import('../lib/agentic/workflow/node-evidence.mjs');
  const tracer = createPipelineTracer({ evidenceScope });
  tracer.startNode('spec');
  for (const name of ['spec.json', 'spec.md']) tracer.registerArtifact({ nodeId: 'spec', name, title: name, content: name });
  tracer.finishNode('spec', { proof: { count: 1, uncovered: 1 } });
  assert.throws(() => assertCurrentNodeEvidence({ tracer }, 'spec'), { code: 'missing_node_evidence', nodeId: 'spec' });
  assert.equal(tracer.snapshot().spec.status, 'failed');
});

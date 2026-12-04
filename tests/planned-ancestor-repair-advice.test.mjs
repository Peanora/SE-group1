import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';
import { createVerificationControl, compileManifest, compileTaskManifest } from '../lib/verification-contract.mjs';
import { browserScenarioChecks } from '../lib/browser-scenario-contract.mjs';
import { integrationReviewRepairTargets } from '../lib/planned-execution-service.mjs';
import { retryReviewOrigin, unconsumedReviewAdvice, validTaskRepairAdvice } from '../lib/planned-retry-sources.mjs';
import { reconcilePlannedReviewIssues } from '../lib/planned-review-issues.mjs';
import { createApprovedWorkerJob, workerBootstrapNonce, workerHash, inspectWorkerAuthorization } from '../lib/planned-worker-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { assertVerifiedWorkerReplay, assertVerifiedWorkerReviewContinuation, createVerifiedWorkerReplayGrant, createWorkerResultSigner, historicalTaskReplayGate, historicalTaskReviewContinuationGate,
  signStoppedWorkerResult, verifyWorkerAuthorization, verifyWorkerOutcome } from '../lib/planned-worker-seals.mjs';

// Controller records are explicit fixtures. These tests never issue a grant or run candidate code.
async function fixture() {
  const { task, binding, definition, spec } = await preflightPlannedTasks(), tasks = task.tasks;
  const [base, notes] = tasks, final = tasks.at(-1), file = base.writePaths[0];
  notes.writePaths.push(file); // The plan allows successive edits from two ancestors.
  const input = { proposal: definition, requirements: spec.requirements.map(item => item.id), binding, tasks };
  const control = createVerificationControl(), approval = control.approve(input), manifest = compileManifest({ ...input, approval });
  control.beginCoding(approval);
  const issue = { severity: 'blocking', file, line: 3, message: 'The entry does not initialize the approved feature.', evidence: 'start();' };
  const graph = { ...binding, profileId: 'planned-task-run-v1', manifestHash: manifest.manifestHash, terminationConfirmed: true,
    status: 'failed', integrationTaskId: final.id, tasks: [] };
  for (const [index, item] of tasks.entries()) {
    const integration = item.id === final.id, scoped = integration ? manifest : compileTaskManifest({ manifest, taskId: item.id, tasks });
    const commit = String(index + 1).repeat(40), attemptId = 'attempt-' + item.id;
    const info = { ...binding, taskId: item.id, attemptId, candidateCommit: commit, sourceHash: 'd'.repeat(64), manifestHash: scoped.manifestHash,
      browserPolicyHash: 'a'.repeat(64), reviewPolicyHash: 'b'.repeat(64) }; // Historical policies.
    const stopped = { status: 'stopped', exitCode: 0, terminationConfirmed: true, stopAcknowledged: true, sourceUnchanged: true };
    const http = { status: 'passed', binding: info, sourceHash: info.sourceHash, manifestHash: info.manifestHash, policyHash: manifest.policyHash,
      checks: scoped.checks.map(({ id }) => ({ id, passed: true })), processes: [stopped], terminationConfirmed: true };
    const browser = { ...http, browserPolicyHash: info.browserPolicyHash, checks: browserScenarioChecks(scoped.browser).map(({ id }) => ({ id, passed: true })),
      processes: [stopped, stopped, { ...stopped, kind: 'browser' }], browser: { closed: true, version: 'fixture' } };
    const call = { ...info, role: 'review', kind: 'model', id: 'call-' + item.id, inputSourceHash: info.sourceHash, errorCode: null,
      dispatched: true, requestState: 'completed', terminationConfirmed: true, receiptConfirmed: true, receiptHash: 'c'.repeat(64), finishReason: 'stop' };
    const review = { status: 'completed', binding: info, policyHash: info.reviewPolicyHash, primaryCallId: call.id, issues: integration ? [issue] : [],
      resolutions: [], openBlockingIssues: integration ? 1 : 0 };
    const version = { commit, sourceHash: info.sourceHash, selfCheck: http, acceptance: { status: integration ? 'changes_requested' : 'passed',
      binding: info, test: http, browser, review, issues: reconcilePlannedReviewIssues({ result: review, previousIssues: [], commit }).issues, errors: [] } };
    const candidateCommit = integration ? 'f'.repeat(40) : commit;
    const record = { ...info, candidateCommit, profileId: 'planned-web-v1', reviewerKind: 'model', providerKind: 'model', terminationConfirmed: true,
      status: integration ? 'failed' : 'accepted', acceptanceStatus: integration ? 'changes_requested' : 'passed', modelCalls: [call],
      versions: integration ? [version, { commit: candidateCommit, selfCheck: { status: 'failed' } }] : [version], writablePaths: item.writePaths,
      taskExecution: { taskId: item.id, attemptId, integration, taskSetHash: manifest.taskSetHash, taskDefinitionHash: scoped.executionScope?.taskDefinitionHash } };
    graph.tasks.push({ id: item.id, status: integration ? 'failed' : 'completed', dependsOn: item.dependsOn, writePaths: item.writePaths,
      attemptId, candidateCommit, record });
  }
  return { graph, grant: { task, manifest } };
}

test('an earlier reviewed integration candidate identifies each accepted ancestor permitted to edit the open issue', async () => {
  const { graph, grant } = await fixture(), [base, notes] = graph.tasks, integration = graph.tasks.at(-1);
  const reviewed = integration.record.versions[0], issue = reviewed.acceptance.issues[0];
  const [blocker] = integrationReviewRepairTargets(graph, grant);
  assert.deepEqual(blocker, { reviewIssueId: issue.id, reviewCandidateCommit: reviewed.commit, integrationTaskId: integration.id,
    file: issue.file, line: issue.line, eligibleAncestors: [base, notes].map(({ id: taskId, candidateCommit }) => ({ taskId, candidateCommit })) });
  assert.notEqual(integration.candidateCommit, reviewed.commit);
  const advice = { taskId: notes.id, candidateCommit: notes.candidateCommit, message: 'Inspect the entry and fix its imports.' };
  const keys = { reviewIssueId: issue.id, reviewCandidateCommit: reviewed.commit };
  assert.ok(validTaskRepairAdvice({ ...advice, ...keys }));
  assert.ok(validTaskRepairAdvice(advice));
  for (const extra of [{ reviewIssueId: issue.id }, { reviewCandidateCommit: reviewed.commit }, { ...keys, reviewIssueId: 'id' },
    { ...keys, reviewCandidateCommit: null }, { ...keys, approved: true }]) assert.equal(validTaskRepairAdvice({ ...advice, ...extra }), false);
});

test('a later completed review, changed receipt, wrong candidate, changed scope or failed independent check cannot authorize upstream advice', async () => {
  const { graph, grant } = await fixture();
  assert.deepEqual(integrationReviewRepairTargets(graph, null), []);
  for (const mutate of [
    (task, version) => { task.record.versions.at(-1).acceptance = { status: 'passed', review: { status: 'completed' } }; },
    (task, version) => { version.acceptance.issues[0].status = 'resolved'; },
    (task, version) => { version.acceptance.issues[0].file = 'public/notes.js'; },
    (task, version) => { version.acceptance.review = { ...version.acceptance.review, binding: { ...version.acceptance.review.binding, candidateCommit: task.candidateCommit } }; },
    (task, version) => { version.acceptance.test.checks[0].passed = false; },
    (task, version) => { version.acceptance.browser.processes[2].terminationConfirmed = false; },
    task => { task.record.modelCalls[0].receiptConfirmed = false; },
    task => { task.writePaths = [...task.writePaths, 'public/index.html']; },
  ]) {
    const altered = structuredClone(graph), task = altered.tasks.at(-1);
    mutate(task, task.record.versions[0]);
    assert.deepEqual(integrationReviewRepairTargets(altered, grant), []);
  }
  const altered = structuredClone(graph);
  altered.tasks[0].record.versions[0].acceptance.test.status = 'failed';
  const [remaining] = integrationReviewRepairTargets(altered, grant);
  assert.deepEqual(remaining.eligibleAncestors.map(target => target.taskId), [altered.tasks[1].id]);
});

test('signed integration continuation requires the full manifest, task identity and all original review blockers', async () => {
  const { graph, grant } = await fixture();
  const integration = graph.tasks.at(-1);
  const definition = grant.task.tasks.find(task => task.id === integration.id);
  const taskHash = workerHash(definition);
  integration.record.taskExecution.taskDefinitionHash = taskHash;
  assert.equal(historicalTaskReviewContinuationGate(integration, grant.manifest, taskHash), true);
  assert.equal(historicalTaskReviewContinuationGate(integration, grant.manifest), false);
  assert.equal(historicalTaskReviewContinuationGate(integration, grant.manifest, '0'.repeat(64)), false);
  integration.record.versions[0].acceptance.review.openBlockingIssues = 2;
  assert.equal(historicalTaskReviewContinuationGate(integration, grant.manifest, taskHash), false);
});

test('the worker grant carries final review history with the full manifest and rejects final source replay', async () => {
  const { graph, grant } = await fixture();
  const owner = graph.tasks[0], final = graph.tasks.at(-1);
  const from = 'previous-execution';
  const hash = 'a'.repeat(64);
  const repairAdvice = { taskId: owner.id, candidateCommit: owner.candidateCommit, message: 'Inspect the reported entry.',
    reviewIssueId: final.record.versions[0].acceptance.issues[0].id, reviewCandidateCommit: final.record.versions[0].commit,
    executionId: from, planRevision: grant.manifest.binding.planRevision, manifestHash: grant.manifest.manifestHash, updatedAt: new Date().toISOString() };
  const source = { taskId: final.id, sourceExecutionId: from, candidateCommit: final.candidateCommit,
    files: [{ path: final.writePaths[0], content: 'verified reference', baseHash: null, contentHash: createHash('sha256').update('verified reference').digest('hex') }],
    reviewContinuation: { baseSourceHash: hash, sourceHash: 'b'.repeat(64), shellHash: hash, sourceReportHash: hash,
      sourceTaskManifestHash: grant.manifest.manifestHash, sourceEvidenceHash: hash,
      sourceReportPath: `workers/jobs/${from}/task-run-fixture/planned-web-fixture/execution.json` } };
  const options = { manifest: grant.manifest, task: grant.task, binding: grant.manifest.binding,
    executionId: 'new-execution', proposalId: 'proposal', revision: hash, contextHash: hash, engineeringHash: hash,
    sourceRevision: hash, sourceGeneration: 0, rootIdentity: hash, configRevision: hash, deadlineAt: Date.now() + 20000,
    assertCurrent: () => true, retryDiagnostics: [{ taskId: owner.id, message: 'Repair fixed review issue.', repairAdvice }], retrySources: [source] };
  assert.doesNotThrow(() => createApprovedWorkerJob(options));
  assert.doesNotThrow(() => createApprovedWorkerJob({ ...options, retryDiagnostics: undefined }));
  assert.throws(() => createApprovedWorkerJob({ ...options, retrySources: [{ ...source,
    reviewContinuation: { ...source.reviewContinuation, sourceTaskManifestHash: hash } }] }), { code: 'worker_retry_sources_invalid' });
  const { reviewContinuation: { sourceEvidenceHash: _evidence, ...replay }, ...reference } = source;
  assert.throws(() => createApprovedWorkerJob({ ...options, retrySources: [{ ...reference, replay }] }), { code: 'worker_retry_sources_invalid' });
});

test('a settled graph carries only an authorized integration review instruction whose target and integration never started', async () => {
  const { graph, grant } = await fixture(), [upstream, target] = graph.tasks, integration = graph.tasks.at(-1);
  const [blocker] = integrationReviewRepairTargets(graph, grant);
  const advice = { taskId: target.id, candidateCommit: target.candidateCommit, message: 'Check the entry imports.',
    reviewIssueId: blocker.reviewIssueId, reviewCandidateCommit: blocker.reviewCandidateCommit,
    executionId: 'original', planRevision: graph.planRevision, manifestHash: graph.manifestHash, updatedAt: '2026-12-01T00:00:00.000Z' };
  const authorization = { mode: 'graph', executionId: 'retry', definition: { manifestHash: graph.manifestHash }, binding: grant.manifest.binding,
    retryDiagnostics: [{ taskId: target.id, repairAdvice: advice }] };
  const pending = { status: 'pending', history: [], record: null };
  graph.tasks = [{ ...upstream, status: 'failed' }, { id: target.id, ...pending }, { id: integration.id, ...pending }];
  Object.assign(graph, { attempts: [{ taskId: upstream.id }], modelCalls: [{ taskId: upstream.id }], batches: [{ taskIds: [upstream.id] }],
    events: [{ taskId: upstream.id, type: 'task_started' }], transactionEvents: [{ taskId: upstream.id }] });
  assert.deepEqual(unconsumedReviewAdvice(graph, authorization, 'retry'), [advice]);
  const legacy = { ...advice }; delete legacy.reviewIssueId; delete legacy.reviewCandidateCommit;
  for (const different of [{ ...authorization, executionId: 'other' }, { ...authorization, mode: 'whole' },
    { ...authorization, binding: { ...authorization.binding, projectId: 'other' } },
    { ...authorization, retryDiagnostics: [{ taskId: target.id, repairAdvice: legacy }] },
    { ...authorization, retryDiagnostics: [{ taskId: upstream.id, repairAdvice: advice }] }]) {
    assert.deepEqual(unconsumedReviewAdvice(graph, different, 'retry'), []);
  }
  for (const mutate of [
    g => { g.tasks[1].record = {}; }, g => { g.tasks[1].history.push({}); }, g => { g.tasks[1].attemptId = 'leased'; },
    g => { g.tasks[1].status = 'completed'; }, g => { g.attempts.push({ taskId: target.id }); }, g => { g.events.push({ taskId: target.id }); },
    g => { g.transactionEvents.push({ taskId: target.id }); }, g => { g.modelCalls.push({ taskId: target.id }); },
    g => { g.batches.push({ taskIds: [target.id] }); }, g => { g.attempts = undefined; },
    g => { g.events.push({ taskId: integration.id }); }, g => { g.terminationConfirmed = false; },
  ]) {
    const changed = structuredClone(graph); mutate(changed);
    assert.deepEqual(unconsumedReviewAdvice(changed, authorization, 'retry'), []);
  }
});

test('a known no-candidate, no-dispatch stop can recover the newest earlier reviewed candidate', () => {
  const stopped = { id: 'latest', task_status: 'failed', candidate_commit: null, has_earlier_candidate: 0 };
  const reviewed = { id: 'previous', task_status: 'failed', candidate_commit: 'a'.repeat(40), has_earlier_candidate: 0 };
  const older = { ...reviewed, id: 'older' };
  const record = { status: 'failed', terminationConfirmed: true, candidateCommit: null, versions: [], modelCalls: [] };
  const inspect = row => row.id === stopped.id ? { record } : { reviewed: true };
  assert.equal(retryReviewOrigin([stopped, reviewed, older], 'latest', inspect), reviewed);
  assert.equal(retryReviewOrigin([reviewed, older], 'latest', inspect), null);
  assert.equal(retryReviewOrigin([stopped, reviewed], 'latest', row => row === stopped ? null : inspect(row)), null);
  for (const changes of [{ candidate_commit: 'b'.repeat(40) }, { has_earlier_candidate: 1 }, { task_status: 'completed' }]) {
    assert.equal(retryReviewOrigin([{ ...stopped, ...changes }, reviewed], 'latest', inspect), null);
  }
  record.modelCalls.push({ dispatched: false, requestState: 'not_dispatched', terminationConfirmed: true, receiptConfirmed: false });
  assert.equal(retryReviewOrigin([stopped, reviewed], 'latest', inspect), reviewed);
  record.modelCalls[0].dispatched = true;
  assert.equal(retryReviewOrigin([stopped, reviewed], 'latest', inspect), null);
});

test('exact source replay requires a live signed worker lease and its settled accepted ancestor', async t => {
  const { graph, grant: { task, manifest } } = await fixture();
  const root = await mkdtemp(path.join(tmpdir(), 'planned-replay-grant-'));
  const store = openPlannedWorkerStore({ rootDir: path.join(root, 'workers') });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const hash = text => createHash('sha256').update(text).digest('hex');
  const common = { task, manifest, binding: manifest.binding, proposalId: 'proposal', revision: 'a'.repeat(64), sourceRevision: 'e'.repeat(64),
    contextHash: 'b'.repeat(64), engineeringHash: 'c'.repeat(64), sourceGeneration: 0, rootIdentity: store.identity,
    configRevision: 'f'.repeat(64), deadlineAt: Date.now() + 60000, assertCurrent: () => true };
  function claim(jobId, options = {}) {
    const job = createApprovedWorkerJob({ ...common, ...options, jobId, executionId: jobId });
    store.reserve(job, store.signAuthorization(job)); store.markDispatch(job.id);
    const signer = createWorkerResultSigner();
    const lease = store.claim(job.id, workerBootstrapNonce(job), { instanceId: job.id, generation: 1, publicKey: signer.publicKey, endpoint: 'test', pid: process.pid });
    return { job, lease, signer };
  }
  const original = claim('original'), ancestor = graph.tasks[0], record = ancestor.record;
  const sourceReportPath = 'workers/jobs/original/task-run-one/planned-web-two/execution.json';
  record.reportPath = path.join(root, ...sourceReportPath.split('/'));
  record.shellHash = '3'.repeat(64);
  const baseSourceHash = '4'.repeat(64), usage = { inputTokens: 10, outputTokens: 5 };
  const review = Object.assign(record.modelCalls[0], { attempt: 1, usage });
  const coding = { ...review, id: 'original-code', role: 'coding', inputSourceHash: baseSourceHash, candidateCommit: null };
  record.modelCalls.unshift(coding);
  for (const call of record.modelCalls) { store.callIntent(original.lease, call); store.callReceipt(original.lease, call); }
  Object.assign(graph, { tasks: [ancestor], modelCalls: record.modelCalls, totalModelCalls: 2, finishedAt: new Date().toISOString(), usage: { inputTokens: 20, outputTokens: 10 } });
  const outcome = signStoppedWorkerResult({ store, ...original, record: graph, graph, manifest });
  store.finish(original.lease, { outcome, graph, record: graph }, outcome.body.settlement);
  const settlement = { store, jobId: original.job.id, envelope: outcome, record: graph, graph, manifest, assertCurrent: () => true, verifyEvidence: async () => true };
  const result = await verifyWorkerOutcome(settlement);
  await store.consumeOutcome(result, settlement);
  const scoped = compileTaskManifest({ manifest, tasks: task.tasks, taskId: ancestor.id });
  assert.equal(historicalTaskReplayGate(ancestor, scoped), true);
  const replay = { baseSourceHash, sourceHash: record.versions[0].sourceHash, shellHash: record.shellHash,
    sourceReportHash: hash(JSON.stringify(record, null, 2)), sourceTaskManifestHash: scoped.manifestHash, sourceReportPath };
  const reference = { taskId: ancestor.id, sourceExecutionId: original.job.id, candidateCommit: ancestor.candidateCommit,
    files: [{ path: ancestor.writePaths[0], content: 'project source', baseHash: null, contentHash: hash('project source') }], replay };
  const next = claim('next', { retrySources: [reference] });
  const binding = { ...common.binding, sourceRevision: common.sourceRevision, taskId: ancestor.id }, input = { retrySource: reference, binding, manifestHash: scoped.manifestHash };
  const cap = createVerifiedWorkerReplayGrant({ store, lease: next.lease, manifest });
  const data = verifyWorkerAuthorization({ store, jobId: next.job.id });
  assert.deepEqual(assertVerifiedWorkerReplay(cap, input), { sourceReportPath: record.reportPath, sourceRootDir: root });
  for (const fake of [reference, data, inspectWorkerAuthorization(data), structuredClone(cap)]) {
    assert.throws(() => assertVerifiedWorkerReplay(fake, input), { code: 'worker_replay_grant_required' });
  }
  for (const changed of [{ binding: { ...binding, runId: 'other' } }, { manifestHash: manifest.manifestHash },
    { retrySource: { ...reference, files: [] } }]) assert.throws(() => assertVerifiedWorkerReplay(cap, { ...input, ...changed }), { code: 'worker_replay_scope_changed' });
  store.finish(next.lease, { status: 'stopped' }, { actualCalls: 0, usage: { inputTokens: 0, outputTokens: 0 }, terminationConfirmed: true });
  assert.throws(() => assertVerifiedWorkerReplay(cap, input), { code: 'worker_lease_stale' });
  const corrupt = { ...reference, replay: { ...replay, sourceReportHash: '5'.repeat(64) } };
  const changed = claim('tampered', { retrySources: [corrupt] });
  assert.throws(() => assertVerifiedWorkerReplay(createVerifiedWorkerReplayGrant({ store, lease: changed.lease, manifest }),
    { ...input, retrySource: corrupt }), { code: 'worker_retry_source_changed' });
  store.finish(changed.lease, { status: 'stopped' }, { actualCalls: 0, usage: { inputTokens: 0, outputTokens: 0 }, terminationConfirmed: true });
  for (const options of [{ retrySources: [reference], retryDiagnostics: [{ taskId: ancestor.id, message: 'A new issue needs a repair.' }] },
    { retrySources: [{ ...reference, replay: { ...replay, sourceTaskManifestHash: manifest.manifestHash } }] },
    { retrySources: [{ ...reference, replay: { ...replay, sourceReportPath: 'workers/jobs/original/../../other/execution.json' } }] }]) {
    assert.throws(() => createApprovedWorkerJob({ ...common, jobId: 'denied', executionId: 'denied', ...options }), { code: 'worker_retry_sources_invalid' });
  }
  const failed = structuredClone(ancestor);
  failed.record.versions[0].acceptance.test.status = 'failed';
  assert.equal(historicalTaskReplayGate(failed, scoped), false);

  const oldReview = claim('old-review'), blocked = structuredClone(ancestor), blockedRecord = blocked.record;
  const blockedPath = 'workers/jobs/old-review/task-run-one/planned-web-two/execution.json';
  const gate = blockedRecord.versions[0].acceptance;
  blocked.status = blockedRecord.status = 'failed';
  blockedRecord.reportPath = path.join(root, ...blockedPath.split('/'));
  gate.review.issues = [1, 2].map(line => ({ severity: 'blocking', file: blocked.writePaths[0], line, message: `Blocked ${line}`, evidence: `fixture ${line}` }));
  Object.assign(gate, reconcilePlannedReviewIssues({ result: gate.review, previousIssues: [], commit: blockedRecord.candidateCommit }));
  gate.review.openBlockingIssues = gate.openBlockingIssues; delete gate.openBlockingIssues;
  gate.status = 'changes_requested';
  const blockedGraph = { ...graph, tasks: [blocked], modelCalls: blockedRecord.modelCalls, finishedAt: new Date().toISOString() };
  for (const call of blockedRecord.modelCalls) { store.callIntent(oldReview.lease, call); store.callReceipt(oldReview.lease, call); }
  const blockedOutcome = signStoppedWorkerResult({ store, ...oldReview, record: blockedGraph, graph: blockedGraph, manifest });
  store.finish(oldReview.lease, { outcome: blockedOutcome, graph: blockedGraph, record: blockedGraph }, blockedOutcome.body.settlement);
  const blockedSettlement = { ...settlement, jobId: oldReview.job.id, envelope: blockedOutcome, record: blockedGraph, graph: blockedGraph };
  await store.consumeOutcome(await verifyWorkerOutcome(blockedSettlement), blockedSettlement);
  assert.equal(historicalTaskReviewContinuationGate(blocked, scoped), true);
  assert.equal(historicalTaskReplayGate(blocked, scoped), false);
  const { replay: _, ...priorReference } = reference;
  const reviewReference = { ...priorReference, sourceExecutionId: oldReview.job.id, reviewContinuation: { ...replay, sourceReportPath: blockedPath,
    sourceReportHash: hash(JSON.stringify(blockedRecord, null, 2)), sourceEvidenceHash: '9'.repeat(64) } };
  const retry = claim('review-retry', { retrySources: [reviewReference], retryDiagnostics: [{ taskId: blocked.id, message: 'Fix both review findings.' }] });
  const reviewCap = createVerifiedWorkerReplayGrant({ store, lease: retry.lease, manifest });
  const reviewInput = { ...input, retrySource: reviewReference };
  assert.equal(assertVerifiedWorkerReviewContinuation(reviewCap, reviewInput).record.candidateCommit, blocked.candidateCommit);
  assert.throws(() => assertVerifiedWorkerReplay(reviewCap, reviewInput), { code: 'worker_replay_scope_changed' });
  assert.throws(() => assertVerifiedWorkerReviewContinuation(reviewCap, { ...reviewInput,
    retrySource: { ...reviewReference, reviewContinuation: { ...reviewReference.reviewContinuation, sourceEvidenceHash: '6'.repeat(64) } } }), { code: 'worker_replay_scope_changed' });
});

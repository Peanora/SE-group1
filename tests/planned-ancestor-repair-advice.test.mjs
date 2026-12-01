import test from 'node:test';
import assert from 'node:assert/strict';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';
import { createVerificationControl, compileManifest, compileTaskManifest } from '../lib/verification-contract.mjs';
import { browserScenarioChecks } from '../lib/browser-scenario-contract.mjs';
import { integrationReviewRepairTargets } from '../lib/planned-execution-service.mjs';
import { validTaskRepairAdvice } from '../lib/planned-retry-sources.mjs';
import { reconcilePlannedReviewIssues } from '../lib/planned-review-issues.mjs';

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

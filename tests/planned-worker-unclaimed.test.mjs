import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApprovedWorkerJob, workerBootstrapNonce, workerHash, workerModelConfigRevision } from '../lib/planned-worker-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';

const config = { baseUrl: 'http://localhost:1/v1', model: 'test-without-dispatch', apiKey: '' };
const registration = { instanceId: 'real-claim-test', generation: 1, publicKey: 'test-key', endpoint: 'test-control', pid: process.pid };
async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'unclaimed-worker-test-'));
  const store = openPlannedWorkerStore({ rootDir: directory });
  const approved = await preflightPlannedTasks();
  t.after(async () => {
    store.close();
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('unclaimed-worker-test-'));
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory, store,
    reserve(name) {
      const jobId = `job-${name}`, executionId = `execution-${name}`;
      const job = createApprovedWorkerJob({ manifest: approved.manifest, task: approved.task, binding: approved.binding,
        jobId, executionId, proposalId: 'proposal', revision: 'a'.repeat(64), contextHash: 'b'.repeat(64), engineeringHash: 'c'.repeat(64), sourceRevision: 'd'.repeat(64), sourceGeneration: 0,
        rootIdentity: store.identity, configRevision: workerModelConfigRevision(config), deadlineAt: Date.now() + 60000, assertCurrent: () => true });
      const envelope = store.signAuthorization(job);
      store.reserve(job, envelope);
      return { jobId, nonce: workerBootstrapNonce(job), binding: { executionId, grantHash: workerHash(envelope.body) } };
    },
  };
}

test('unclaimed first authorization signs a durable zero-call proof and fences every old nonce', async t => {
  const { directory, store, reserve } = await fixture(t);
  for (const stage of ['authorized', 'dispatch_intent', 'reconciliation_required']) {
    const { jobId, binding, nonce } = reserve(stage);
    if (stage !== 'authorized') store.markDispatch(jobId);
    if (stage === 'reconciliation_required') store.markUnknown(jobId);
    assert.equal(store.unclaimedRevocation(jobId), null);
    assert.throws(() => store.retireUnclaimed(jobId, { ...binding, grantHash: 'f'.repeat(64) }), { code: 'worker_unclaimed_binding' });
    const proof = store.retireUnclaimed(jobId, binding);
    const row = store.get(jobId);
    assert.equal(row.active, 0);
    assert.equal(row.status, 'unclaimed_revoked');
    assert.equal(store.generation(jobId, 1).status, 'unclaimed_revoked');
    assert.notEqual(row.dispatch_hash, row.authorization.body.dispatchNonceHash);
    assert.deepEqual(proof.body.settlement, { actualCalls: 0, usage: { inputTokens: 0, outputTokens: 0 } });
    assert.equal(Object.hasOwn(proof.body.settlement, 'terminationConfirmed'), false);
    assert.equal(store.hasActivity(row.project_id), false);
    const reopened = openPlannedWorkerStore({ rootDir: directory, create: false });
    try {
      assert.deepEqual(reopened.unclaimedRevocation(jobId), proof);
      assert.deepEqual(reopened.retireUnclaimed(jobId, binding), proof);
      assert.throws(() => reopened.markDispatch(jobId), { code: 'worker_already_dispatched' });
      assert.throws(() => reopened.claim(jobId, nonce, registration), { code: 'worker_claim_refused' });
      assert.throws(() => reopened.revoke(jobId));
    } finally { reopened.close(); }
  }
});

test('a claimed job or an unclaimed row with unexplained history cannot release reservation', async t => {
  const claimed = await fixture(t);
  const { jobId, binding, nonce } = claimed.reserve('registered');
  claimed.store.markDispatch(jobId);
  claimed.store.claim(jobId, nonce, registration);
  claimed.store.markUnknown(jobId);
  assert.throws(() => claimed.store.retireUnclaimed(jobId, binding), { code: 'worker_unclaimed_refused' });
  assert.equal(claimed.store.get(jobId).active, 1);
  const inconsistent = await fixture(t);
  const unexplained = inconsistent.reserve('ledger');
  const db = new DatabaseSync(path.join(inconsistent.directory, 'workers.sqlite'));
  try {
    db.prepare("INSERT INTO calls VALUES(?, 'unknown-call', '{}', 'dispatch_intent', NULL, NULL)").run(unexplained.jobId);
    assert.throws(() => inconsistent.store.retireUnclaimed(unexplained.jobId, unexplained.binding), { code: 'worker_unclaimed_refused' });
    db.prepare('DELETE FROM calls WHERE job_id=?').run(unexplained.jobId);
    db.prepare("INSERT INTO commands VALUES(?, 0, 'unknown-command', 1, 'hash', NULL)").run(unexplained.jobId);
    assert.throws(() => inconsistent.store.retireUnclaimed(unexplained.jobId, unexplained.binding), { code: 'worker_unclaimed_refused' });
    db.prepare('DELETE FROM commands WHERE job_id=?').run(unexplained.jobId);
    inconsistent.store.jobDirectory(unexplained.jobId);
    assert.throws(() => inconsistent.store.retireUnclaimed(unexplained.jobId, unexplained.binding), { code: 'worker_unclaimed_workspace_exists' });
    assert.equal(inconsistent.store.get(unexplained.jobId).active, 1);
  } finally { db.close(); }
});

test('edited revocation proof fails closed after a service restart', async t => {
  const { directory, store, reserve } = await fixture(t);
  const { jobId, binding } = reserve('proof');
  const proof = store.retireUnclaimed(jobId, binding);
  proof.body.revokedAt = '2020-01-01T00:00:00.000Z';
  const db = new DatabaseSync(path.join(directory, 'workers.sqlite'));
  try { db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ unclaimedRevocation: proof }), jobId); }
  finally { db.close(); }
  const reopened = openPlannedWorkerStore({ rootDir: directory, create: false });
  try {
    assert.throws(() => reopened.unclaimedRevocation(jobId), { code: 'worker_unclaimed_proof_changed' });
    assert.throws(() => reopened.retireUnclaimed(jobId, binding), { code: 'worker_unclaimed_proof_changed' });
  } finally { reopened.close(); }
});

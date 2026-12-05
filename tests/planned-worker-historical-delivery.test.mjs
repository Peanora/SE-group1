import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createVerificationControl, compileManifest } from '../lib/verification-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { WORKER_AUTH_PURPOSE, WORKER_RESULT_PURPOSE, workerHash } from '../lib/planned-worker-contract.mjs';
import { assertVerifiedWorkerResult, assertWorkerGenerationEvidence, verifyHistoricalWorkerResult, verifyWorkerAuthorization, verifyWorkerResult } from '../lib/planned-worker-seals.mjs';

import { isPendingWorkerDeliveryPolicy, previousWorkerDeliveryPolicies } from '../lib/planned-worker-delivery-policy.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const signature = (body, key) => sign(null, Buffer.from(workerHash(body)), key).toString('base64');

test('historical delivery verifies a consumed accepted seal without granting result publication', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskflow-history-'));
  const store = openPlannedWorkerStore({ rootDir: root });
  const db = new DatabaseSync(path.join(root, 'workers.sqlite'));
  t.after(async () => { db.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const issuerSeed = await readFile(path.join(root, '.worker-issuer.key'));
  const issuerKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), issuerSeed]), format: 'der', type: 'pkcs8' });
  const resultKeys = generateKeyPairSync('ed25519');
  const publicKey = resultKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const binding = { projectId: 'history-project', runId: 'history-run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
  const proposal = { version: 1, id: 'history', name: 'Historical delivery contract', sessions: [], steps: [
    { id: 'home', type: 'request', dependsOn: [], requirementIds: ['R'], request: { id: 'read', method: 'GET', path: '/', assertions: [{ id: 'status', op: 'status', value: 200 }] } },
  ] };
  const control = createVerificationControl();
  const input = { proposal, requirements: ['R'], binding };
  const approval = control.approve({ ...input, feedback: 'Historical verification fixture' });
  const manifest = compileManifest({ ...input, approval });
  control.beginCoding(approval);
  const jobId = 'history-job', executionId = 'history-execution', instanceId = 'original-process';
  const startedAt = new Date().toISOString(), deadlineAt = Date.now() + 60_000;
  const usage = { inputTokens: 2, outputTokens: 3 };
  const terminalSettlement = { actualCalls: 1, usage, terminationConfirmed: true };
  const settlement = { ...terminalSettlement, releasedReservation: 3 };
  const call = { id: 'model-call', kind: 'model', dispatched: true, requestState: 'completed', terminationConfirmed: true, receiptConfirmed: true,
    receiptHash: 'c'.repeat(64), finishReason: 'stop', usage };
  const registration = { instanceId, generation: 1, publicKey };
  db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run(jobId, call.id, '{}', 'receipt_complete', call.receiptHash, JSON.stringify(usage));

  function installSignedHistory({ worker: policyHash, executor: executorPolicyHash }, { consumed = true } = {}) {
    const record = { ...binding, status: 'accepted', terminationConfirmed: true, manifestHash: manifest.manifestHash, candidateCommit: 'd'.repeat(40),
      executorPolicyHash, shellHash: 'e'.repeat(64), versions: [{ sourceHash: 'f'.repeat(64) }], totalModelCalls: 1, modelCalls: [call], usage };
    const authorization = { purpose: WORKER_AUTH_PURPOSE, jobId, executionId, rootIdentity: store.identity, binding, mode: 'whole', policyHash,
      budget: { maxModelCalls: 3 }, subject: { kind: 'local', version: 1 }, deadlineAt };
    const grantHash = workerHash(authorization);
    const grant = { body: authorization, signature: signature(authorization, issuerKey), issuerPublicKey: store.issuerPublicKey };
    const serialized = JSON.stringify(grant), registered = JSON.stringify(registration);
    db.prepare(`INSERT OR REPLACE INTO jobs(id,execution_id,project_id,grant_hash,authorization,issuer,status,active,dispatch_hash,registration,
      event_hash,deadline,max_calls,settlement,created_at) VALUES(?,?,?,?,?,?,'terminal',0,?,?,?,?,?,?,?)`)
      .run(jobId, executionId, binding.projectId, grantHash, serialized, store.issuerPublicKey, '0'.repeat(64), registered, '0'.repeat(64), deadlineAt, 3, JSON.stringify(terminalSettlement), startedAt);
    db.prepare("INSERT OR REPLACE INTO generations VALUES(?,1,?,?,?,'terminal',?)").run(jobId, jobId, serialized, '0'.repeat(64), registered);
    const body = { version: 1, purpose: WORKER_RESULT_PURPOSE, jobId, executionId, grantHash, instanceId, generation: 1,
      publicKeyFingerprint: sha256(Buffer.from(publicKey, 'base64')), policyHash, manifestHash: manifest.manifestHash, subjectHash: workerHash(authorization.subject),
      taskSetHash: null, recordHash: workerHash(record), graphHash: null, candidateCommit: record.candidateCommit, sourceHash: record.versions[0].sourceHash,
      shellHash: record.shellHash, deadlineAt, completedAt: startedAt, settlement, generationChainHash: workerHash(store.generationChain(jobId)),
      receiptSetHash: workerHash([{ id: call.id, hash: call.receiptHash, usage }]), callJournalHash: workerHash(store.calls(jobId)) };
    const envelope = { body, signature: signature(body, resultKeys.privateKey) };
    db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ record, envelope }), jobId);
    if (consumed) db.prepare('INSERT OR REPLACE INTO consumed VALUES(?,?,?)').run(jobId, workerHash(envelope), JSON.stringify(settlement));
    else db.prepare('DELETE FROM consumed WHERE job_id=?').run(jobId);
    return { store, jobId, envelope, record, manifest, assertCurrent: () => true, verifyEvidence: async () => true };
  }

  for (const policy of previousWorkerDeliveryPolicies) {
    const original = installSignedHistory(policy);
    const proof = await verifyHistoricalWorkerResult(original);
    assert.equal(proof.envelopeHash, workerHash(original.envelope));
    assert.equal(assertWorkerGenerationEvidence(original), true);
    assert.throws(() => verifyWorkerAuthorization({ store, jobId }), { code: 'worker_authorization_signature' });
    await assert.rejects(verifyWorkerResult(original), { code: 'worker_authorization_signature' });
    assert.throws(() => assertVerifiedWorkerResult(proof, original), { code: 'worker_result_permit_required' });

    db.prepare('DELETE FROM consumed WHERE job_id=?').run(jobId);
    await assert.rejects(verifyHistoricalWorkerResult(original), { code: 'worker_historical_settlement_required' });
    assert.throws(() => assertWorkerGenerationEvidence(original), { code: 'worker_historical_settlement_required' });
  }

  for (const policy of previousWorkerDeliveryPolicies) {
    // Several guidance releases legitimately share one executor policy. Choose
    // a worker that is not an approved pair for this executor.
    const other = previousWorkerDeliveryPolicies.find(candidate => !previousWorkerDeliveryPolicies.some(pair => pair.worker === candidate.worker && pair.executor === policy.executor));
    assert.ok(other);
    const mismatched = installSignedHistory({ ...policy, worker: other.worker });
    await assert.rejects(verifyHistoricalWorkerResult(mismatched), { code: 'worker_historical_settlement_required' });
    assert.throws(() => assertWorkerGenerationEvidence(mismatched), { code: 'worker_historical_settlement_required' });
  }
  const unknown = installSignedHistory({ ...previousWorkerDeliveryPolicies[0], worker: '1'.repeat(64) });
  await assert.rejects(verifyHistoricalWorkerResult(unknown), { code: 'worker_historical_settlement_required' });
  assert.throws(() => assertWorkerGenerationEvidence(unknown), { code: 'worker_historical_settlement_required' });

  const pendingPolicy = previousWorkerDeliveryPolicies.find(pair => isPendingWorkerDeliveryPolicy(pair.worker, pair.executor));
  assert.ok(pendingPolicy);
  const pending = installSignedHistory(pendingPolicy, { consumed: false });
  const options = { ...pending, allowCompatiblePending: true };
  await assert.rejects(verifyWorkerResult(pending), { code: 'worker_authorization_signature' });
  await assert.rejects(verifyHistoricalWorkerResult(options), { code: 'worker_historical_settlement_required' });
  await assert.rejects(verifyWorkerResult({ ...options, verifyEvidence: async () => false }), { code: 'worker_evidence_rejected' });
  let current = true;
  const permit = await verifyWorkerResult({ ...options, assertCurrent: () => current });
  assert.equal(assertVerifiedWorkerResult(permit, options).envelopeHash, workerHash(options.envelope));
  current = false;
  await assert.rejects(store.consumeResult(permit, options), { code: 'invalid_worker_state' });
  assert.equal(store.consumption(jobId), null);
  current = true;
  assert.deepEqual(await store.consumeResult(permit, options), { applied: true, settlement });
  assert.deepEqual(await store.consumeResult(permit, options), { applied: false, settlement });
  await assert.rejects(verifyWorkerResult(options), { code: 'worker_compatible_pending_required' });
  assert.equal((await verifyHistoricalWorkerResult(options)).envelopeHash, workerHash(options.envelope));

  const archiveOnly = previousWorkerDeliveryPolicies.find(pair => !isPendingWorkerDeliveryPolicy(pair.worker, pair.executor));
  for (const policy of [archiveOnly, { ...pendingPolicy, executor: '2'.repeat(64) }]) {
    const badPair = installSignedHistory(policy, { consumed: false });
    await assert.rejects(verifyWorkerResult({ ...badPair, allowCompatiblePending: true }), { code: 'worker_compatible_pending_required' });
  }
  const safe = installSignedHistory(pendingPolicy, { consumed: false });
  const signatureless = { ...safe.envelope, signature: '' };
  db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ record: safe.record, envelope: signatureless }), jobId);
  await assert.rejects(verifyWorkerResult({ ...safe, envelope: signatureless, allowCompatiblePending: true }), { code: 'worker_result_signature' });
  const revoked = installSignedHistory(pendingPolicy, { consumed: false });
  const formerlyValid = await verifyWorkerResult({ ...revoked, allowCompatiblePending: true });
  db.prepare("UPDATE jobs SET status='revoked' WHERE id=?").run(jobId);
  await assert.rejects(store.consumeResult(formerlyValid, revoked), { code: 'worker_compatible_pending_required' });
  await assert.rejects(verifyWorkerResult({ ...revoked, allowCompatiblePending: true }), { code: 'worker_compatible_pending_required' });
});

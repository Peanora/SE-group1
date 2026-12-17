import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { captureStageSnapshot, cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { digestText } from '../lib/agentic/context.mjs';
import { defectSignature } from '../lib/agentic/nodes/acceptance.mjs';
import { recordDecision, recoveryDecision } from '../lib/agentic/workflow/recovery.mjs';
import { rewindCheckpoint } from '../lib/agentic/delivery/checkpoint.mjs';
import { buildR4RecoveryOscillationFixture } from './fixtures/complex-delivery-fixtures.mjs';

function makeAcceptance(blocker, { scriptHash = 'script-v1', passed = 4, failMsg = blocker.firstAssertion } = {}) {
  return {
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    scripts: { httpHash: scriptHash },
    execution: {
      allPassed: false,
      http: {
        ok: false,
        passed,
        failed: 1,
        cases: [{ name: blocker.businessKey, passed: false }],
        failures: [{ name: blocker.businessKey, message: failMsg }],
      },
      browserSuite: { ok: true, passed: 2, failed: 0, failures: [] },
    },
    review: {
      complete: true,
      verdict: 'fail',
      routing: 'rework_code',
      blockingCodeDefects: [{
        key: 'booking_invariant',
        category: 'code_defect',
        severity: 'blocking',
        target: blocker.target,
        title: blocker.title,
        symptom: failMsg,
      }],
      blockingVerificationGaps: [],
    },
  };
}

test('R4: blocker history survives save/restart and rewind, and unrelated new passes do not clear stall', async () => {
  const fixture = buildR4RecoveryOscillationFixture();
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-r4-'));
  let restored = null;
  try {
    const accA = makeAcceptance(fixture.blockerA, { passed: 4 });
    const sigA = defectSignature(accA);
    const reqText = '约课系统';
    const ctx = {
      reqHash: digestText(reqText),
      attemptNumber: 1,
      limits: { maxCodeAttempts: 5 },
      recoveries: [],
      blockerLedger: [],
      lastDefectSig: null,
      lastAcceptancePassed: null,
      lastVerifiedCandidate: { candidateCommit: 'e'.repeat(40), sourceHash: 'f'.repeat(64) },
      allReceipts: [],
      attempts: [],
      bugTracker: [],
      latestTaskStatuses: {},
      taskActuals: {},
      allLayerCommits: [],
      tracer: { log() {} },
    };

    // Round 1 -> repair_code
    const d1 = recoveryDecision(ctx, accA, sigA, 6);
    assert.equal(d1.action, 'repair_code');
    recordDecision(ctx, 'review', d1, { candidateCommit: fixture.candidateCommit, sourceHash: fixture.sourceHash }, accA);
    ctx.lastDefectSig = sigA;
    ctx.lastAcceptancePassed = 6;
    assert.equal(ctx.blockerLedger.length, 1);

    // Save snapshot -> recreate fresh DeliveryContext (simulating process restart)
    const savedSnapshot = captureStageSnapshot(ctx);
    restored = await createDeliveryContext({
      requirements: reqText,
      rootDir,
      llmForRole: () => ({ chat: async () => ({ content: '{}' }) }),
      resumeFrom: { mode: 'resume_greenfield_gate', greenfieldSnapshot: savedSnapshot },
    });
    assert.equal(restored.lastDefectSig, sigA);
    assert.equal(restored.lastAcceptancePassed, 6);
    assert.equal(restored.blockerLedger.length, 1);
    assert.equal(restored.lastVerifiedCandidate.candidateCommit, 'e'.repeat(40));

    // Even if unrelated passing cases increased from 6 -> 12, same unresolved blocker MUST stall
    restored.attemptNumber = 2;
    const d2 = recoveryDecision(restored, makeAcceptance(fixture.blockerA, { passed: 10 }), sigA, 12);
    assert.equal(d2.action, 'stop_repeated');

    // Rewind checkpoint to coding retains blockerLedger and recoveries for diagnosis
    const rewound = rewindCheckpoint({ greenfieldSnapshot: savedSnapshot, priorArtifacts: [], priorNodeTraces: {} }, 'coding');
    assert.equal(rewound.greenfieldSnapshot.blockerLedger.length, 1);
    assert.equal(rewound.greenfieldSnapshot.recoveries.length, 1);
    assert.equal(rewound.greenfieldSnapshot.lastDefectSig, sigA);
  } finally {
    if (restored) await cleanupDeliveryContext(restored);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('R4: detects A->B->A oscillation, distinguishes same-key failures, honors new evidence and cancellation', () => {
  const fixture = buildR4RecoveryOscillationFixture();
  const accA = makeAcceptance(fixture.blockerA);
  const accB = makeAcceptance(fixture.blockerB);
  const sigA = defectSignature(accA);
  const sigB = defectSignature(accB);

  // Two distinct failures sharing the same semantic key ('booking_invariant') MUST produce distinct signatures
  assert.notEqual(sigA, sigB);

  const ctx = {
    reqHash: 'req-v1',
    attemptNumber: 1,
    limits: { maxCodeAttempts: 5 },
    recoveries: [],
    blockerLedger: [],
    lastDefectSig: null,
    lastAcceptancePassed: null,
  };

  // Round 1: A
  const d1 = recoveryDecision(ctx, accA, sigA, 4);
  assert.equal(d1.action, 'repair_code');
  recordDecision(ctx, 'review', d1, fixture, accA);
  ctx.lastDefectSig = sigA;
  ctx.attemptNumber = 2;

  // Round 2: B
  const d2 = recoveryDecision(ctx, accB, sigB, 4);
  assert.equal(d2.action, 'repair_code');
  recordDecision(ctx, 'review', d2, fixture, accB);
  ctx.lastDefectSig = sigB;
  ctx.attemptNumber = 3;

  // Round 3: back to A -> A->B->A oscillation detected!
  const d3 = recoveryDecision(ctx, accA, sigA, 4);
  assert.equal(d3.action, 'stop_oscillation');
  assert.equal(d3.oscillating, true);

  // Explicit script change / new evidence allows fresh verification instead of stale stall
  const accAWithNewScript = makeAcceptance(fixture.blockerA, { scriptHash: 'script-v2' });
  const dNew = recoveryDecision(ctx, accAWithNewScript, sigA, 4);
  assert.equal(dNew.action, 'repair_code');

  // Cancelled execution must never dispatch rework or writes
  const dCancelled = recoveryDecision({ ...ctx, cancelled: true }, accAWithNewScript, sigA, 4);
  assert.equal(dCancelled.action, 'hold_cancelled');
});

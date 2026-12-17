import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCKER_STATUSES,
  EVIDENCE_PURPOSES,
  FAULT_OWNERSHIPS,
  REQUEST_PHASES,
  createBlockerLedgerEntry,
  createStepEvidenceRecord,
  normalizeCrossModuleContract,
} from '../lib/core/contracts.mjs';
import { loadAllComplexDeliveryFixtures } from './fixtures/complex-delivery-fixtures.mjs';

const SECRET_RE = /(?:sk-[a-zA-Z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|tf_[a-f0-9]{48}_|ghp_[A-Za-z0-9]{20,})/u;

test('R1-R6 offline fixtures are complete, deterministic, version-bound, and secret-free', () => {
  const first = loadAllComplexDeliveryFixtures();
  const second = loadAllComplexDeliveryFixtures();
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);

  const serialized = JSON.stringify(first);
  assert.equal(SECRET_RE.test(serialized), false, 'Fixtures must never contain real tokens, cookies, or API keys');

  for (const [key, item] of Object.entries(first)) {
    assert.equal(item.id, key);
    assert.match(item.candidateCommit, /^[a-f0-9]{40}$/u);
    assert.match(item.sourceHash, /^[a-f0-9]{64}$/u);
  }
  assert.notEqual(first.R3.browserScriptHash, first.R3.browserScriptWithNewlineHash);
  assert.equal(first.R6.stacks.length, 4);
  assert.equal(first.R6.businessCases.length, 3);
});

test('Contract D helpers normalize step evidence, blocker ledger entries, and cross-module contracts safely', () => {
  assert.ok(EVIDENCE_PURPOSES.includes('readiness'));
  assert.ok(EVIDENCE_PURPOSES.includes('business'));
  assert.ok(REQUEST_PHASES.includes('readback'));
  assert.ok(FAULT_OWNERSHIPS.includes('needs_triage'));
  assert.ok(BLOCKER_STATUSES.includes('oscillating'));

  const step = createStepEvidenceRecord({
    stepIndex: 6,
    phase: 'readback',
    method: 'get',
    pathTemplate: '/api/schedules',
    principalAlias: null,
    hasAuth: false,
    status: 401,
  });
  assert.equal(step.method, 'GET');
  assert.equal(step.phase, 'readback');
  assert.equal(step.hasAuth, false);
  assert.equal(step.status, 401);

  const entry = createBlockerLedgerEntry({
    blockerId: 'BLK-001',
    businessKey: 'booking:last-seat',
    ownership: 'unknown_value',
    status: 'invalid_status',
    firstAssertion: '401 !== 200',
    stepIndex: 6,
  });
  assert.equal(entry.ownership, 'needs_triage');
  assert.equal(entry.status, 'open');
  assert.equal(entry.stepIndex, 6);

  const contract = normalizeCrossModuleContract({
    frozen: true,
    errorCodeMap: { invalidCredentials: 401, missingField: 400 },
    sharedEntities: ['seats_remaining', { name: 'member_balance', invariants: ['balance >= 0'] }],
  });
  assert.equal(contract.frozen, true);
  assert.equal(contract.errorCodeMap.invalidCredentials, 401);
  assert.equal(contract.sharedEntities.length, 2);
});

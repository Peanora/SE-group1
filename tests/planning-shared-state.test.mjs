import test from 'node:test';
import assert from 'node:assert/strict';
import {
  prioritizeTasksByRisk,
  selectDisjointParallelBatch,
  tasksShareUnfrozenState,
} from '../lib/agentic/coder/parallel-plan.mjs';
import {
  detectCrossTaskErrorCodeConflicts,
  runPostMergeContractCheck,
} from '../lib/agentic/coder/contract-check.mjs';
import { buildR1ErrorCodeConflictFixture } from './fixtures/complex-delivery-fixtures.mjs';

test('Card 07: file-disjoint tasks sharing unfrozen balance/seats state are serialized while independent read-only tasks stay parallel', () => {
  const scheduleCharge = {
    id: 'TASK-002',
    title: '排课与会员充卡',
    taskRole: 'module',
    writePaths: ['src/schedules.mjs'],
    sharedEntities: ['seats_remaining', 'member_balance'],
  };
  const bookingRefund = {
    id: 'TASK-003',
    title: '会员预约与退课扣次',
    taskRole: 'module',
    writePaths: ['src/reservations.mjs'],
    sharedEntities: ['seats_remaining', 'member_balance'],
  };
  const dashboardStats = {
    id: 'TASK-004',
    title: '店长只读看板统计',
    taskRole: 'module',
    writePaths: ['src/dashboard.mjs'],
    sharedEntities: [],
  };

  // Unfrozen shared mutable state -> TASK-002 and TASK-003 cannot parallelize together,
  // while TASK-004 (independent read-only) CAN parallelize with TASK-002!
  assert.deepEqual(tasksShareUnfrozenState(scheduleCharge, bookingRefund, null), ['seats_remaining', 'member_balance']);
  const unfrozenBatch = selectDisjointParallelBatch([scheduleCharge, bookingRefund, dashboardStats], { maxParallelDevs: 2 });
  assert.deepEqual(unfrozenBatch.parallelTasks.map(t => t.id), ['TASK-002', 'TASK-004']);
  assert.deepEqual(unfrozenBatch.serialRemainder.map(t => t.id), ['TASK-003']);
  assert.ok(unfrozenBatch.skippedReasons.some(r => r.taskId === 'TASK-003' && r.reason === 'shared_mutable_state_unfrozen'));

  // Once shared entities are explicitly frozen in the cross-module contract, parallel batch is allowed
  const frozenContract = {
    frozen: true,
    sharedEntities: [
      { name: 'seats_remaining', frozen: true },
      { name: 'member_balance', frozen: true },
    ],
  };
  const frozenBatch = selectDisjointParallelBatch([scheduleCharge, bookingRefund], {
    maxParallelDevs: 2,
    crossModuleContract: frozenContract,
  });
  assert.deepEqual(frozenBatch.parallelTasks.map(t => t.id), ['TASK-002', 'TASK-003']);

  // Expired/invalid contract receipt drops parallel admission to 0
  const expiredBatch = selectDisjointParallelBatch([scheduleCharge, dashboardStats], {
    maxParallelDevs: 2,
    contractReceiptValid: false,
  });
  assert.deepEqual(expiredBatch.parallelTasks, []);
  assert.equal(expiredBatch.serialRemainder.length, 2);
  assert.ok(expiredBatch.skippedReasons.every(r => r.reason === 'contract_receipt_invalid'));

  // Historical conflict backoff automatically demotes conflicted task/file to serial
  const backedOff = selectDisjointParallelBatch([scheduleCharge, bookingRefund, dashboardStats], {
    maxParallelDevs: 2,
    crossModuleContract: frozenContract,
    conflictHistory: new Set(['TASK-002']),
  });
  assert.deepEqual(backedOff.parallelTasks.map(t => t.id), ['TASK-003', 'TASK-004']);
  assert.ok(backedOff.skippedReasons.some(r => r.taskId === 'TASK-002' && r.reason === 'historical_conflict_backoff'));
});

test('Card 07: prioritizeTasksByRisk orders auth and last-seat concurrency before peripheral dashboards', () => {
  const ordered = prioritizeTasksByRisk([
    { id: 'T-UI', title: '看板与样式美化', writePaths: ['public/dashboard.js'] },
    { id: 'T-BOOK', title: '并发抢最后一席预约扣次', writePaths: ['src/reservations.mjs'], sharedEntities: ['seats_remaining'] },
    { id: 'T-AUTH', title: '登录鉴权模块', writePaths: ['src/auth.mjs'] },
  ]);
  assert.equal(ordered[0].id, 'T-BOOK');
  assert.equal(ordered[1].id, 'T-AUTH');
  assert.equal(ordered[2].id, 'T-UI');
});

test('R1: detects conflicting 401 vs 400 wrong-password assertions across auth & integration tests with passthrough route', () => {
  const fixture = buildR1ErrorCodeConflictFixture();
  const conflicts = detectCrossTaskErrorCodeConflicts(fixture.files, fixture.contract);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].code, 'cross_layer_error_code_conflict');
  assert.equal(conflicts[0].ownership, 'contract_conflict');
  assert.deepEqual(conflicts[0].statuses, [400, 401]);
  assert.deepEqual(conflicts[0].passthroughFiles, ['src/app.mjs']);
  assert.equal(conflicts[0].frozenExpected, 401);

  const report = runPostMergeContractCheck({ files: fixture.files, crossModuleContract: fixture.contract });
  assert.equal(report.ok, false);
  assert.equal(report.contractConflicts.length, 1);
});

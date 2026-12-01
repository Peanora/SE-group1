import test from 'node:test';
import assert from 'node:assert/strict';
import { retryTaskHistory } from '../lib/planned-retry-sources.mjs';

test('task source preference and diagnostic recency are independent', () => {
  const rows = [
    { id: 'latest', task_id: 'board', task_status: 'failed', candidate_commit: 'red' },
    { id: 'stable', task_id: 'board', task_status: 'completed', candidate_commit: 'green' },
    { id: 'other', task_id: 'stats', task_status: 'completed', candidate_commit: 'foreign-task' },
    { id: 'older', task_id: 'board', task_status: 'completed', candidate_commit: 'older-green' },
    { id: 'early-candidate', task_id: 'board', task_status: 'failed', candidate_commit: null, has_earlier_candidate: 1 },
    { id: 'before', task_id: 'board', task_status: 'failed', candidate_commit: null },
  ];
  const { history, sources } = retryTaskHistory(rows, 'board');
  assert.deepEqual(sources.map(row => row.id), ['stable', 'older', 'latest', 'early-candidate']);
  assert.deepEqual(history.map(row => row.id), ['latest', 'stable', 'older', 'early-candidate', 'before']);
});

import assert from 'node:assert/strict';
import test from 'node:test';

test('F-1 demonstration: failing test must block PR merge via Taskflow quality gate', () => {
  assert.equal('failing-demo', 'expected-pass', 'Intentional failure to prove F-1 branch protection blocks merge');
});

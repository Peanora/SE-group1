import assert from 'node:assert/strict';
import test from 'node:test';
import { decideBatch, expandTickets, affectedBy, serialDecisions } from '../lib/agentic/workflow/router.mjs';
import { runWorkflowSchedule } from '../lib/agentic/workflow/scheduler.mjs';

const spec = (id, deps = [], writes = []) => ({
  id,
  deps,
  title: id,
  writes,
  kind: 'fixed',
  owner: 'data',
  expected: 'result',
  verifier: 'platform',
  rollback: 'drop',
  status: 'pending',
});

test('router releases only ready independent work, serializes overlapping writes and respects holds', () => {
  const jobs = [
    spec('table', [], ['out']),
    spec('image', [], ['out/names']),
    spec('docs'),
    spec('deliver', ['image']),
  ];
  assert.deepEqual(
    decideBatch(jobs, { width: 3 }).map((t) => t.id),
    ['table', 'docs'],
  );
  jobs[0].status = 'running';
  assert.deepEqual(
    decideBatch(jobs, { width: 3 }).map((t) => t.id),
    ['docs'],
  );
  jobs[0].status = 'waiting';
  assert.deepEqual(
    decideBatch(jobs, { width: 1 }).map((t) => t.id),
    ['image'],
  );
  jobs[1].status = 'completed';
  assert.throws(() => decideBatch(jobs, { width: 2 }), /证据/);
  jobs[1].evidence = { digest: 'b'.repeat(64) };
  assert.deepEqual(
    decideBatch(jobs, { width: 2 }).map((t) => t.id),
    ['docs', 'deliver'],
  );
});

test('nested tickets inherit capabilities, bound depth and reject cycles and dangling edges', () => {
  const graph = [spec('root', [], ['data'])];
  const kids = expandTickets(graph, [spec('first', ['root'], ['data/tables'])], 'root');
  assert.equal(kids[0].depth, 1);
  assert.throws(() => expandTickets(graph, [spec('bad', ['root'], ['elsewhere'])], 'root'), /权限/);
  assert.throws(() => expandTickets(graph, [spec('bad', ['root'], ['data/../a'])], 'root'), /权限/);
  assert.throws(() => expandTickets(graph, [spec('bad', ['root'], ['data'])], 'root', { maxDepth: 0 }), /深度/);
  assert.throws(() => expandTickets(graph, [spec('x', ['root', 'zz'])], 'root'), /依赖/);
  assert.throws(() => expandTickets(graph, [spec('a', ['b']), spec('b', ['a'])], 'root'), /环/);
  assert.throws(() => expandTickets(graph, [spec('root')], 'root'), /重复/);
  assert.throws(() => expandTickets(graph, [spec('b')], 'root', { maxNodes: 1 }), /数量/);
  assert.deepEqual(
    [...affectedBy([spec('a'), spec('b'), spec('c', ['a', 'b']), spec('d', ['c'])], 'a')],
    ['a', 'c', 'd'],
  );
});

test('baseline router observes existing ordering, skip and terminal without dispatching another step', async () => {
  const layers = [['spec', 'planning'], ['coding'], ['api_test']];
  assert.deepEqual(
    serialDecisions(layers).map((d) => d.id),
    layers.flat(),
  );
  const recorded = [],
    ran = [];
  const handlersById = Object.fromEntries(
    layers.flat().map((id) => [
      id,
      {
        shouldRun: () => id !== 'planning',
        run: (c) => {
          ran.push(id);
          return { ...c, terminalResult: id === 'coding' };
        },
      },
    ]),
  );
  await runWorkflowSchedule({ layers, handlersById, ctx: {}, onRouting: (d) => recorded.push(d.id) });
  assert.deepEqual(ran, ['spec', 'coding']);
  assert.deepEqual(recorded, ['spec', 'planning', 'coding']);
});

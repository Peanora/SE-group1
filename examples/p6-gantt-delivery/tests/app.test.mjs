import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.mjs';
import { validateDocument, updateTask, addTask, reorderTasks } from '../src/model.mjs';

const task = (id, start, end, dependencies = [], locked = false) => ({
  id,
  name: id,
  group: '计划',
  start,
  end,
  dependencies,
  locked,
  order: id.charCodeAt(0),
});

test('static preview serves offline assets without business routes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'gantt-test-'));
  const app = await createApp({
    databasePath: path.join(directory, 'isolated.sqlite'),
  });
  try {
    for (const route of [
      '/',
      '/index.html',
      '/styles.css',
      '/app.js',
      '/model.js',
    ]) {
      const response = await app.handle({
        method: 'GET',
        path: route,
        headers: {},
        body: '',
      });
      assert.equal(response.status, 200, route);
      assert.ok(response.body.length > 0);
      assert.ok(
        response.headers['content-type'].includes(
          route.endsWith('.css')
            ? 'text/css'
            : route.endsWith('.js')
              ? 'text/javascript'
              : 'text/html',
        ),
      );
    }
    assert.equal(
      (
        await app.handle({
          method: 'GET',
          path: '/missing.js',
          headers: {},
          body: '',
        })
      ).status,
      404,
    );
    assert.equal(
      (await app.handle({ method: 'POST', path: '/', headers: {}, body: '' }))
        .status,
      405,
    );
    assert.equal(
      (
        await app.handle({
          method: 'GET',
          path: '/%2e%2e/%2e%2e/server.mjs',
          headers: {},
          body: '',
        })
      ).status,
      404,
    );
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('old array migrates to versioned tasks with empty dependencies', () => {
  const migrated = validateDocument([
    {
      id: 'a',
      name: '旧任务',
      group: '',
      start: '2026-01-01',
      end: '2026-01-02',
    },
  ]);
  assert.equal(migrated.schemaVersion, 2);
  assert.deepEqual(migrated.tasks[0].dependencies, []);
  assert.equal(migrated.tasks[0].order, 0);
});

test('cycles and invalid imported references are rejected', () => {
  assert.throws(
    () =>
      validateDocument({
        schemaVersion: 2,
        tasks: [
          task('a', '2026-01-01', '2026-01-01', ['c']),
          task('b', '2026-01-02', '2026-01-02', ['a']),
          task('c', '2026-01-03', '2026-01-03', ['b']),
        ],
      }),
    /成环/,
  );
  assert.throws(
    () =>
      validateDocument({
        schemaVersion: 2,
        tasks: [task('a', '2026-01-01', '2026-01-01', ['absent'])],
      }),
    /不存在/,
  );
  assert.throws(
    () => validateDocument([task('a', '2026-02-30', '2026-03-01')]),
    /日期无效/,
  );
});

test('editing a dependency rejects a multi-hop cycle without changing tasks', () => {
  const initial = validateDocument({
    schemaVersion: 2,
    tasks: [
      task('a', '2026-01-01', '2026-01-01'),
      task('b', '2026-01-02', '2026-01-02', ['a']),
      task('c', '2026-01-03', '2026-01-03', ['b']),
    ],
  });
  assert.throws(() => updateTask(initial, 'a', { dependencies: ['c'] }), /成环/);
  assert.deepEqual(initial.tasks[0].dependencies, []);
});

test('delaying a predecessor cascades through unlocked chain', () => {
  const initial = validateDocument({
    schemaVersion: 2,
    tasks: [
      task('a', '2026-01-01', '2026-01-02'),
      task('b', '2026-01-03', '2026-01-04', ['a']),
      task('c', '2026-01-05', '2026-01-06', ['b']),
    ],
  });
  const changed = updateTask(initial, 'a', { end: '2026-01-05' });
  assert.equal(changed.tasks[1].start, '2026-01-06');
  assert.equal(changed.tasks[2].start, '2026-01-08');
  assert.equal(initial.tasks[1].start, '2026-01-03');
});

test('locked downstream conflict rejects entire transition', () => {
  const initial = validateDocument({
    schemaVersion: 2,
    tasks: [
      task('a', '2026-01-01', '2026-01-02'),
      task('b', '2026-01-03', '2026-01-04', ['a']),
      task('c', '2026-01-05', '2026-01-06', ['b'], true),
    ],
  });
  assert.throws(
    () => updateTask(initial, 'a', { end: '2026-01-05' }),
    /已锁定任务/,
  );
  assert.equal(initial.tasks[0].end, '2026-01-02');
  assert.equal(initial.tasks[1].start, '2026-01-03');
});

test('new dependent task moves to the first available day', () => {
  const initial = validateDocument({
    schemaVersion: 2,
    tasks: [task('a', '2026-01-01', '2026-01-05')],
  });
  const changed = addTask(
    initial,
    task('b', '2026-01-02', '2026-01-03', ['a']),
  );
  assert.equal(changed.tasks[1].start, '2026-01-06');
  assert.equal(changed.tasks[1].end, '2026-01-07');
});

test('reorder targets IDs in a filtered view and keeps hidden task position', () => {
  const initial = validateDocument([
    { ...task('a', '2026-01-01', '2026-01-01'), order: 0 },
    { ...task('b', '2026-01-01', '2026-01-01'), order: 0 },
    { ...task('c', '2026-01-01', '2026-01-01'), order: 0 },
    { ...task('d', '2026-01-01', '2026-01-01'), order: 0 },
  ]);
  const changed = reorderTasks(initial, ['d', 'a', 'c'], 'd', 'c');
  const ordered = [...changed.tasks].sort((left, right) => left.order - right.order);
  assert.deepEqual(ordered.map((item) => item.id), ['a', 'b', 'd', 'c']);
  assert.deepEqual(initial.tasks.map((item) => item.order), [0, 0, 0, 0]);
  assert.throws(() => reorderTasks(initial, ['a', 'missing'], 'a', 'missing'), /不存在/);
});

test('reorder swaps adjacent visible tasks downward without moving hidden slots', () => {
  const initial = validateDocument([
    { ...task('a', '2026-01-01', '2026-01-01'), order: 0 },
    { ...task('b', '2026-01-01', '2026-01-01'), order: 1 },
    { ...task('c', '2026-01-01', '2026-01-01'), order: 2 },
  ]);
  const changed = reorderTasks(initial, ['a', 'c'], 'a', 'c');
  const ordered = [...changed.tasks].sort((left, right) => left.order - right.order);
  assert.deepEqual(ordered.map((item) => item.id), ['c', 'b', 'a']);
  assert.equal(changed.tasks.find((item) => item.id === 'b').order, 1);
});

test('import rejects null dependencies rather than silently dropping them', () => {
  assert.throws(
    () => validateDocument([{ ...task('a', '2026-01-01', '2026-01-01'), dependencies: null }]),
    /依赖无效/,
  );
});

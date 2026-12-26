import assert from 'node:assert/strict';
import { bfs, dfs, dijkstra, aStar, findPath } from 'pathfinder-local';

const grid = [[0, 9, 9, 0], [0, 0, 0, 0]];
const start = { x: 0, y: 0 };
const end = { x: 3, y: 0 };
const original = structuredClone(grid);

function checkPath(result, map, source, target) {
  assert.equal(result.found, true);
  assert.deepEqual(result.path[0], source);
  assert.deepEqual(result.path.at(-1), target);
  assert.equal(result.steps, result.path.length - 1);
  assert.equal(result.visitedCount, result.visited.length);
  assert.equal(new Set(result.visited.map(p => `${p.x},${p.y}`)).size, result.visitedCount);
  let cost = 0;
  for (let i = 1; i < result.path.length; i++) {
    const a = result.path[i - 1], b = result.path[i];
    assert.equal(Math.abs(a.x - b.x) + Math.abs(a.y - b.y), 1);
    assert.notEqual(map[b.y][b.x], 1);
    cost += map[b.y][b.x] || 1;
  }
  assert.equal(result.cost, cost);
  assert.notStrictEqual(result.path[0], source);
  assert.notStrictEqual(result.path.at(-1), target);
}

for (const fn of [bfs, dfs, dijkstra, aStar]) checkPath(fn(grid, start, end), grid, start, end);
assert.equal(bfs(grid, start, end).steps, 3);
assert.equal(bfs(grid, start, end).cost, 19);
assert.equal(dijkstra(grid, start, end).cost, 5);
assert.equal(aStar(grid, start, end).cost, 5);
for (const [algorithm, fn] of Object.entries({ bfs, dfs, dijkstra, astar: aStar })) {
  assert.deepEqual(findPath(grid, start, end, { algorithm }), fn(grid, start, end));
}
assert.deepEqual(grid, original);
assert.deepEqual(start, { x: 0, y: 0 });
assert.deepEqual(end, { x: 3, y: 0 });

const blocked = [[0, 1, 0], [0, 1, 0]];
for (const fn of [bfs, dfs, dijkstra, aStar]) {
  const unreachable = fn(blocked, { x: 0, y: 0 }, { x: 2, y: 0 });
  assert.equal(unreachable.found, false);
  assert.deepEqual(unreachable.path, []);
  assert.equal(unreachable.cost, Infinity);
  assert.equal(unreachable.steps, 0);
  assert.equal(unreachable.visitedCount, unreachable.visited.length);
  assert.ok(unreachable.visitedCount > 0);
  const same = fn(blocked, { x: 0, y: 0 }, { x: 0, y: 0 });
  assert.equal(same.found, true);
  assert.deepEqual(same.path, [{ x: 0, y: 0 }]);
  assert.equal(same.steps, 0);
  assert.equal(same.cost, 0);
}
assert.throws(() => bfs([], start, end), TypeError);
assert.throws(() => bfs([[0]], { x: 0.5, y: 0 }, { x: 0, y: 0 }), TypeError);
assert.throws(() => bfs([[0]], { x: 1, y: 0 }, { x: 0, y: 0 }), RangeError);
assert.throws(() => bfs([[10]], { x: 0, y: 0 }, { x: 0, y: 0 }), RangeError);
assert.throws(() => findPath([[0]], { x: 0, y: 0 }, { x: 0, y: 0 }, { algorithm: 'invalid' }), TypeError);

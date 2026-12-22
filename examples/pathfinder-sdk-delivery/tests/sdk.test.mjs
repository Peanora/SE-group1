import test from 'node:test';
import assert from 'node:assert/strict';
import { bfs, dfs, dijkstra, aStar, findPath } from '../src/index.mjs';

const methods = { bfs, dfs, dijkstra, astar: aStar };
function legal(grid, start, end, result) {
  assert.equal(result.visitedCount, result.visited.length);
  assert.equal(new Set(result.visited.map(p => `${p.x},${p.y}`)).size, result.visited.length);
  if (!result.found) { assert.deepEqual(result.path, []); assert.equal(result.cost, Infinity); assert.equal(result.steps, 0); return; }
  assert.deepEqual(result.path[0], start); assert.deepEqual(result.path.at(-1), end);
  assert.equal(result.steps, result.path.length - 1);
  let cost = 0;
  for (let i = 1; i < result.path.length; i++) {
    const a = result.path[i - 1], b = result.path[i];
    assert.equal(Math.abs(a.x - b.x) + Math.abs(a.y - b.y), 1);
    assert.notEqual(grid[b.y][b.x], 1);
    cost += grid[b.y][b.x] || 1;
  }
  assert.equal(result.cost, cost);
}
test('all algorithms return valid paths without mutating inputs', () => {
  const grid = [[0,0,0,0],[0,1,1,0],[0,0,0,0]];
  const start = {x:0,y:0}, end = {x:3,y:2}, copy = structuredClone(grid);
  for (const fn of Object.values(methods)) {
    const r = fn(grid,start,end); legal(grid,start,end,r); assert.notStrictEqual(r.path[0],start); assert.notStrictEqual(r.path.at(-1),end);
    assert.deepEqual(grid,copy); assert.deepEqual(start,{x:0,y:0}); assert.deepEqual(end,{x:3,y:2});
  }
  assert.equal(bfs(grid,start,end).steps,5);
});
test('weighted terrain distinguishes shortest steps from minimum cost', () => {
  const grid = [[0,9,9,0],[0,0,0,0]], start = {x:0,y:0}, end = {x:3,y:0};
  assert.equal(bfs(grid,start,end).steps,3);
  assert.equal(bfs(grid,start,end).cost,19);
  for (const fn of [dijkstra,aStar]) { const r = fn(grid,start,end); legal(grid,start,end,r); assert.equal(r.cost,5); }
});
test('maze, unreachable and same endpoint', () => {
  const maze = [[0,1,0],[0,1,0],[0,0,0]], start = {x:0,y:0}, end = {x:2,y:0};
  for (const fn of Object.values(methods)) { const r = fn(maze,start,end); legal(maze,start,end,r); assert.equal(r.steps,6); }
  const blocked = [[0,1,0],[0,1,0]];
  for (const fn of Object.values(methods)) { const r = fn(blocked,{x:0,y:0},{x:2,y:0}); legal(blocked,{x:0,y:0},{x:2,y:0},r); assert.ok(r.visitedCount > 0); const same = fn(blocked,{x:0,y:0},{x:0,y:0}); assert.equal(same.cost,0); assert.deepEqual(same.path,[{x:0,y:0}]); }
});
test('input errors and dispatcher', () => {
  assert.throws(() => bfs([], {x:0,y:0}, {x:0,y:0}), TypeError);
  assert.throws(() => bfs([[0],[0,0]], {x:0,y:0}, {x:0,y:0}), TypeError);
  assert.throws(() => bfs([[0]], {x:.5,y:0}, {x:0,y:0}), TypeError);
  assert.throws(() => bfs([[0]], {x:1,y:0}, {x:0,y:0}), RangeError);
  assert.throws(() => bfs([[1]], {x:0,y:0}, {x:0,y:0}), RangeError);
  assert.throws(() => bfs([[10]], {x:0,y:0}, {x:0,y:0}), RangeError);
  assert.throws(() => findPath([[0]], {x:0,y:0}, {x:0,y:0}, {algorithm:'bad'}), TypeError);
  for (const name of Object.keys(methods)) assert.deepEqual(findPath([[0]],{x:0,y:0},{x:0,y:0},{algorithm:name}),methods[name]([[0]],{x:0,y:0},{x:0,y:0}));
});

import * as sdk from 'pathfinder-local';
import assert from 'node:assert/strict';
import fs from 'node:fs';
let assertions = 0,
  seed = 20261222;
const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
const eq = (a, b) => {
  assertions++;
  assert.deepEqual(a, b);
};
const point = (x, y) => ({ x, y }),
  names = ['bfs', 'dfs', 'dijkstra', 'aStar'];
const results = [];
function run(name, fn) {
  let before = assertions;
  try {
    fn();
    results.push({ name, ok: true, count: assertions - before });
  } catch (e) {
    results.push({ name, ok: false, error: e.stack.slice(0, 700) });
    process.exitCode = 1;
  }
}
function check(g, s = point(0, 0), t = point(g[0].length - 1, g.length - 1)) {
  const h = g.length,
    w = g[0].length,
    key = (p) => p.y * w + p.x,
    legal = (p) =>
      Number.isInteger(p.x) &&
      Number.isInteger(p.y) &&
      p.x >= 0 &&
      p.x < w &&
      p.y >= 0 &&
      p.y < h &&
      g[p.y][p.x] !== 1;
  const original = structuredClone([g, s, t]);
  // Repeated edge relaxation, independent of traversal order
  function reference(weighted) {
    let d = Array(w * h).fill(Infinity);
    d[key(s)] = 0;
    for (let i = 1; i < w * h; i++) {
      let changed = false;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          if (g[y][x] === 1) continue;
          const k = y * w + x,
            v =
              Math.min(
                x ? d[k - 1] : Infinity,
                x + 1 < w ? d[k + 1] : Infinity,
                d[k - w] ?? Infinity,
                d[k + w] ?? Infinity,
              ) + (weighted ? g[y][x] || 1 : 1);
          if (v < d[k]) {
            d[k] = v;
            changed = true;
          }
        }
      if (!changed) break;
    }
    return d[key(t)];
  }
  const steps = reference(false),
    cost = reference(true);
  for (const n of names) {
    const r = sdk[n](g, s, t);
    eq([g, s, t], original);
    eq(r.found, isFinite(cost));
    eq(r.visitedCount, r.visited.length);
    eq(new Set(r.visited.map(key)).size, r.visitedCount);
    eq(r.visited[0], s);
    for (const p of [...r.path, ...r.visited]) {
      eq(legal(p), true);
      eq(p !== s && p !== t, true);
    }
    if (r.found) {
      eq(r.path[0], s);
      eq(r.path.at(-1), t);
      eq(r.steps, r.path.length - 1);
      let sum = 0;
      for (let i = 1; i < r.path.length; i++) {
        let a = r.path[i - 1],
          b = r.path[i];
        eq(Math.abs(a.x - b.x) + Math.abs(a.y - b.y), 1);
        sum += g[b.y][b.x] || 1;
      }
      eq(r.cost, sum);
      if (n === 'bfs') eq(r.steps, steps);
      if (['aStar', 'dijkstra'].includes(n)) eq(r.cost, cost);
    } else eq([r.path, r.steps, r.cost], [[], 0, Infinity]);
    eq(sdk.findPath(g, s, t, { algorithm: n.toLowerCase() }), r);
    eq([g, s, t], original);
  }
}
run('exports', () => {
  for (const n of [...names, 'findPath']) eq(typeof sdk[n], 'function');
});
const grid = (rows) => rows.split('/').map((row) => [...row].map(Number));
for (const rows of [
  '0',
  '9',
  '000000',
  '0/0/0/0',
  '0000/0000',
  '000/000/000',
  '010/111/010',
  '001/100/110',
  '00000/11110/00000/01111/00000',
  '0000000/0111110/0001010/1101010/0001000',
  '090/000',
  '09990/00000',
  '0920/0300/0090',
  '02987',
  '0/2/9',
  '010/010/010',
  '01010/01010/00000',
  '000/010/000',
  '909/999/900',
  '00/00',
  '01/10',
  '000000000/111111110',
])
  run(rows, () => check(grid(rows)));
run('same', () => check(grid('000/020'), point(1, 1), point(1, 1)));
run('reverse', () => check(grid('020/000'), point(2, 1), point(0, 0)));
run('repeat', () => {
  let g = grid('000/090');
  check(g);
  check(g);
});
for (const [label, g, s, t, E] of [
  ['empty', []],
  ['ragged', [[0], [0, 0]]],
  ['null', null],
  ['row', [0]],
  ['fraction', [[0]], point(0.1, 0)],
  ['badY', [[0]], point(0, '0')],
  ['missing', [[0]], {}],
  ['negative', [[0]], point(-1, 0), null, RangeError],
  ['right', [[0]], point(1, 0), null, RangeError],
  ['bottom', [[0]], null, point(0, 1), RangeError],
  ['wallStart', [[1, 0]], null, point(1, 0), RangeError],
  ['wallEnd', [[0, 1]], null, point(1, 0), RangeError],
  ['terrain', [[10]], null, null, RangeError],
  ['minus', [[-1]], null, null, RangeError],
])
  run(label, () => {
    for (const n of names) {
      assertions++;
      assert.throws(() => sdk[n](g, s ?? point(0, 0), t ?? point(0, 0)), E ?? TypeError);
    }
  });
const fixed = results.length,
  seen = new Set();
while (seen.size < 200) {
  let w = 5 + Math.floor(rand() * 13),
    h = 5 + Math.floor(rand() * 12),
    g = Array.from({ length: h }, () =>
      Array.from({ length: w }, () =>
        rand() < 0.29 ? 1 : seen.size % 2 && rand() < 0.5 ? 2 + Math.floor(rand() * 8) : 0,
      ),
    );
  g[0][0] = g[h - 1][w - 1] = 0;
  let k = JSON.stringify(g);
  if (seen.has(k)) continue;
  seen.add(k);
  run('random-' + seen.size, () => check(g));
}
const perf = [];
for (let size of [20, 50, 100]) {
  let g = Array.from({ length: size }, () => Array(size).fill(0));
  run('large-' + size, () => check(g));
  for (let n of names) {
    let times = [],
      visited;
    for (let i = 0; i < 9; i++) {
      let start = performance.now();
      let r = sdk[n](g, point(0, 0), point(size - 1, size - 1));
      times.push(performance.now() - start);
      visited = r.visitedCount;
    }
    perf.push({ size, n, visited, median: times.slice().sort((a, b) => a - b)[4], times });
  }
}
fs.writeFileSync(
  'results.json',
  JSON.stringify({ fixed, random: seen.size, large: 3, assertions, results, perf }, null, 2),
);

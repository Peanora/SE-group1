function buildResult(grid, width, point, parent, source, target, found, visited) {
  const path = [];
  let cost = Infinity;
  if (found) {
    cost = 0;
    for (let n = target; n !== -1; n = parent[n]) {
      path.push(point(n));
      if (n !== source) cost += grid[Math.floor(n / width)][n % width] || 1;
    }
    path.reverse();
  }
  return { found, path, visited, cost, steps: found ? path.length - 1 : 0, visitedCount: visited.length };
}
function validateEndpoints(grid, start, end, width) {
  for (const point of [start, end]) {
    if (!point || typeof point !== 'object' || !Number.isInteger(point.x) || !Number.isInteger(point.y))
      throw new TypeError('坐标必须包含整数 x、y');
    if (point.x < 0 || point.x >= width || point.y < 0 || point.y >= grid.length)
      throw new RangeError('坐标越界');
    if (grid[point.y][point.x] === 1) throw new RangeError('起点和终点不能是障碍物');
  }
}
const directions = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

function validate(grid, start, end) {
  if (!Array.isArray(grid) || !grid.length || !Array.isArray(grid[0]) || !grid[0].length)
    throw new TypeError('地图必须是非空矩形二维数组');
  const width = grid[0].length;
  for (const row of grid) {
    if (!Array.isArray(row) || row.length !== width) throw new TypeError('地图必须是矩形');
    for (const value of row)
      if (!Number.isInteger(value) || value < 0 || value > 9)
        throw new RangeError('地形值必须是 0 至 9 的整数');
  }
  validateEndpoints(grid, start, end, width);
  return width;
}

class Heap {
  items = [];
  push(item) {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].priority <= item.priority) break;
      a[i] = a[p];
      i = p;
    }
    a[i] = item;
  }
  pop() {
    const a = this.items;
    const top = a[0],
      last = a.pop();
    if (a.length) {
      let i = 0;
      while (2 * i + 1 < a.length) {
        let child = 2 * i + 1;
        if (child + 1 < a.length && a[child + 1].priority < a[child].priority) child++;
        if (a[child].priority >= last.priority) break;
        a[i] = a[child];
        i = child;
      }
      a[i] = last;
    }
    return top;
  }
  get size() {
    return this.items.length;
  }
}

function search(grid, start, end, algorithm) {
  const width = validate(grid, start, end),
    height = grid.length,
    size = width * height;
  const id = (x, y) => y * width + x;
  const point = (n) => ({ x: n % width, y: Math.floor(n / width) });
  const source = id(start.x, start.y),
    target = id(end.x, end.y);
  const parent = new Int32Array(size).fill(-1),
    distance = new Float64Array(size).fill(Infinity);
  const discovered = new Uint8Array(size),
    expanded = new Uint8Array(size),
    visited = [];
  distance[source] = 0;
  discovered[source] = 1;
  const weighted = algorithm === 'dijkstra' || algorithm === 'astar';
  const frontier = weighted ? new Heap() : [source];
  const heuristic = (n) => Math.abs((n % width) - end.x) + Math.abs(Math.floor(n / width) - end.y);
  if (weighted)
    frontier.push({ n: source, priority: algorithm === 'astar' ? heuristic(source) : 0, cost: 0 });
  let head = 0,
    found = false;
  function expand(current) {
    const x = current % width,
      y = Math.floor(current / width);
    for (const [dx, dy] of directions) {
      const nx = x + dx,
        ny = y + dy;
      if (nx < 0 || nx >= width || ny < 0 || ny >= height || grid[ny][nx] === 1) continue;
      const next = id(nx, ny),
        cost = grid[ny][nx] || 1;
      if (weighted) {
        const candidate = distance[current] + cost;
        if (candidate < distance[next]) {
          distance[next] = candidate;
          parent[next] = current;
          frontier.push({
            n: next,
            cost: candidate,
            priority: candidate + (algorithm === 'astar' ? heuristic(next) : 0),
          });
        }
      } else if (!discovered[next]) {
        discovered[next] = 1;
        parent[next] = current;
        frontier.push(next);
      }
    }
  }
  function takeNext() {
    const entry = weighted ? frontier.pop() : null;
    const current = weighted ? entry.n : algorithm === 'dfs' ? frontier.pop() : frontier[head++];
    if (expanded[current] || (weighted && entry.cost !== distance[current])) return null;
    return current;
  }
  while (weighted ? frontier.size : algorithm === 'dfs' ? frontier.length : head < frontier.length) {
    const current = takeNext();
    if (current === null) continue;
    expanded[current] = 1;
    visited.push(point(current));
    if (current === target) {
      found = true;
      break;
    }
    expand(current);
  }
  return buildResult(grid, width, point, parent, source, target, found, visited);
}

export const bfs = (grid, start, end) => search(grid, start, end, 'bfs');
export const dfs = (grid, start, end) => search(grid, start, end, 'dfs');
export const dijkstra = (grid, start, end) => search(grid, start, end, 'dijkstra');
export const aStar = (grid, start, end) => search(grid, start, end, 'astar');
export function findPath(grid, start, end, options = {}) {
  if (
    !options ||
    typeof options !== 'object' ||
    !['bfs', 'dfs', 'dijkstra', 'astar'].includes(options.algorithm)
  )
    throw new TypeError('options.algorithm 必须是 bfs、dfs、dijkstra 或 astar');
  return search(grid, start, end, options.algorithm);
}

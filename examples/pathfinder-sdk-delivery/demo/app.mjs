function addWeights(kind, g, w, h) {
  if (kind === 'weighted') {
    for (let y = 4; y < h - 3; y++)
      for (let x = 5; x < w - 4; x++) if (y > 5 && y < h - 5) g[y][x] = 2 + ((x + y) % 7);
    for (let x = 7; x < w - 5; x++) if (x % 6 !== 0) g[Math.floor(h / 2)][x] = 1;
  }
}
function validateEndpoints(data, w) {
  for (const p of [data.start, data.end])
    if (
      !p ||
      !Number.isInteger(p.x) ||
      !Number.isInteger(p.y) ||
      p.x < 0 ||
      p.y < 0 ||
      p.x >= w ||
      p.y >= data.grid.length ||
      data.grid[p.y][p.x] === 1
    )
      throw Error('起点或终点无效');
}
import { bfs, dfs, dijkstra, aStar } from '../src/index.mjs';

const $ = (id) => document.getElementById(id);
const canvas = $('map'),
  ctx = canvas.getContext('2d');
const algorithms = { bfs, dfs, dijkstra, astar: aStar };
const names = { bfs: 'BFS', dfs: 'DFS', dijkstra: 'Dijkstra', astar: 'A*' };
const key = (p) => `${p.x},${p.y}`;
let grid,
  start,
  end,
  tool = 'wall',
  dragging = false,
  result = null,
  comparison = null;
let visited = new Set(),
  path = new Set(),
  phase = 'visited',
  index = 0,
  timer = null,
  running = false,
  elapsed = 0;
const blank = (w, h) => Array.from({ length: h }, () => Array(w).fill(0));
const inside = (p) => p && p.x >= 0 && p.y >= 0 && p.y < grid.length && p.x < grid[0].length;
function validateMap(data) {
  if (
    !data ||
    !Array.isArray(data.grid) ||
    !data.grid.length ||
    !Array.isArray(data.grid[0]) ||
    !data.grid[0].length ||
    data.grid.length > 60 ||
    data.grid[0].length > 80
  )
    throw Error('地图尺寸无效，最多 80 列 × 60 行');
  const w = data.grid[0].length;
  if (
    data.grid.some(
      (row) =>
        !Array.isArray(row) || row.length !== w || row.some((v) => !Number.isInteger(v) || v < 0 || v > 9),
    )
  )
    throw Error('地图必须是矩形，地形只能为 0 至 9 的整数');
  validateEndpoints(data, w);
}
function preset(kind, w = 30, h = 20) {
  const g = blank(w, h),
    s = { x: kind === 'blocked' ? 1 : 2, y: 2 },
    e = { x: kind === 'blocked' ? w - 2 : w - 3, y: h - 3 };
  if (kind === 'maze')
    for (let x = 5; x < w - 3; x += 5)
      for (let y = 0; y < h; y++) if (y !== ((x * 3) % (h - 2)) + 1) g[y][x] = 1;
  addWeights(kind, g, w, h);
  if (kind === 'blocked') for (let y = 0; y < h; y++) g[y][Math.floor(w / 2)] = 1;
  g[s.y][s.x] = 0;
  g[e.y][e.x] = 0;
  return { grid: g, start: s, end: e };
}
function setMap(data) {
  validateMap(data);
  stop();
  grid = data.grid.map((r) => [...r]);
  start = { ...data.start };
  end = { ...data.end };
  $('cols').value = grid[0].length;
  $('rows').value = grid.length;
  $('dimensions').textContent = `${grid[0].length} × ${grid.length}`;
  comparison = null;
  $('comparison').replaceChildren();
  clearResult();
  draw();
}
function clearResult() {
  stop();
  result = null;
  visited.clear();
  path.clear();
  index = 0;
  phase = 'visited';
  for (const id of ['statSteps', 'statCost', 'statVisited', 'statTime']) $(id).textContent = '—';
  $('status').textContent = '准备就绪';
  draw();
}
function stop() {
  running = false;
  if (timer) clearTimeout(timer);
  timer = null;
}
function draw() {
  if (!grid) return;
  const cell = 25,
    w = grid[0].length,
    h = grid.length;
  canvas.width = w * cell;
  canvas.height = h * cell;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = grid[y][x],
        k = `${x},${y}`;
      ctx.fillStyle =
        v === 1
          ? '#33485a'
          : path.has(k)
            ? '#ffbd4a'
            : visited.has(k)
              ? '#66c8df'
              : v > 1
                ? `hsl(176 28% ${94 - v * 4}%)`
                : '#f6fafb';
      ctx.fillRect(x * cell, y * cell, cell, cell);
      ctx.strokeStyle = '#d9e6eb';
      ctx.strokeRect(x * cell + 0.5, y * cell + 0.5, cell, cell);
      if (v > 1) {
        ctx.fillStyle = '#41656a';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(v, x * cell + cell / 2, y * cell + cell / 2);
      }
    }
  for (const [p, color, label] of [
    [start, '#16b878', 'S'],
    [end, '#ec6670', 'E'],
  ]) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(p.x * cell + 12.5, p.y * cell + 12.5, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, p.x * cell + 12.5, p.y * cell + 12.5);
  }
}
function edit(p) {
  if (!inside(p)) return;
  if (tool === 'start' || tool === 'end') {
    if (grid[p.y][p.x] === 1) grid[p.y][p.x] = 0;
    if (tool === 'start') start = p;
    else end = p;
  } else if (key(p) !== key(start) && key(p) !== key(end))
    grid[p.y][p.x] = tool === 'wall' ? 1 : tool === 'erase' ? 0 : Number($('weight').value);
  clearResult();
  comparison = null;
  $('comparison').innerHTML = '';
}
function cellAt(event) {
  const r = canvas.getBoundingClientRect();
  return {
    x: Math.floor(((event.clientX - r.left) / r.width) * grid[0].length),
    y: Math.floor(((event.clientY - r.top) / r.height) * grid.length),
  };
}
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  canvas.setPointerCapture(e.pointerId);
  edit(cellAt(e));
});
canvas.addEventListener('pointermove', (e) => {
  if (dragging && !['start', 'end'].includes(tool)) edit(cellAt(e));
});
canvas.addEventListener('pointerup', () => (dragging = false));
$('tools').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tool]');
  if (!b) return;
  tool = b.dataset.tool;
  for (const item of $('tools').querySelectorAll('button')) item.classList.toggle('active', item === b);
});
function finish() {
  stop();
  phase = 'done';
  $('status').textContent = result.found ? '搜索完成 · 已找到路径' : '搜索完成 · 终点不可达';
}
function tick() {
  if (!result) return;
  if (phase === 'visited' && index >= result.visited.length) {
    phase = 'path';
    index = 0;
  }
  const list = phase === 'visited' ? result.visited : result.path;
  if (index < list.length) {
    (phase === 'visited' ? visited : path).add(key(list[index++]));
    draw();
  }
  if (phase === 'path' && index >= list.length) finish();
  else if (phase === 'visited' && index >= list.length && !result.found) finish();
  else
    $('status').textContent =
      phase === 'visited'
        ? `搜索中 · ${index}/${result.visited.length}`
        : `绘制路径 · ${index}/${result.path.length}`;
}
function schedule() {
  if (!running || timer) return;
  timer = setTimeout(
    () => {
      timer = null;
      tick();
      if (running) schedule();
    },
    1000 / Number($('speed').value),
  );
}
function begin() {
  clearResult();
  const t = performance.now();
  result = algorithms[$('algorithm').value](grid, start, end);
  elapsed = performance.now() - t;
  $('statSteps').textContent = result.found ? result.steps : '—';
  $('statCost').textContent = result.found ? result.cost : '∞';
  $('statVisited').textContent = result.visitedCount;
  $('statTime').textContent = `${elapsed.toFixed(2)} ms`;
  running = true;
  schedule();
}
$('start').onclick = begin;
$('pause').onclick = () => {
  if (!result || phase === 'done') return;
  if (running) {
    stop();
    $('status').textContent = '已暂停';
  } else {
    running = true;
    schedule();
  }
};
$('step').onclick = () => {
  if (!result || phase === 'done') begin();
  stop();
  tick();
};
$('instant').onclick = () => {
  if (!result || phase === 'done') begin();
  stop();
  visited = new Set(result.visited.map(key));
  path = new Set(result.path.map(key));
  draw();
  finish();
};
$('stop').onclick = () => {
  stop();
  phase = 'done';
  $('status').textContent = '已停止';
};
$('reset').onclick = clearResult;
$('speed').oninput = () => ($('speedValue').textContent = $('speed').value);
function selectedSize() {
  const w = Number($('cols').value),
    h = Number($('rows').value);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 5 || w > 80 || h < 5 || h > 60) {
    alert('尺寸范围：5–80 列，5–60 行；请输入整数');
    return null;
  }
  return { w, h };
}
$('resize').onclick = () => {
  const size = selectedSize();
  if (size) setMap(preset('empty', size.w, size.h));
};
$('loadPreset').onclick = () => {
  const size = selectedSize();
  if (size) setMap(preset($('preset').value, size.w, size.h));
};
$('clear').onclick = () => setMap(preset('empty', grid[0].length, grid.length));
$('random').onclick = () => {
  const size = selectedSize();
  if (!size) return;
  const { w, h } = size,
    data = preset('empty', w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.random() < 0.24) data.grid[y][x] = 1;
  if ($('reachable').checked) {
    for (let x = data.start.x; x <= data.end.x; x++) data.grid[data.start.y][x] = 0;
    for (let y = data.start.y; y <= data.end.y; y++) data.grid[y][data.end.x] = 0;
  }
  data.grid[data.start.y][data.start.x] = data.grid[data.end.y][data.end.x] = 0;
  setMap(data);
};
function download(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const mapData = () => ({ grid, start, end });
$('exportMap').onclick = () => download('pathfinder-map.json', mapData());
$('importMap').onclick = () => $('importFile').click();
$('importFile').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    setMap(JSON.parse(await file.text()));
  } catch (error) {
    alert(`导入失败：${error.message}`);
  }
  e.target.value = '';
};
$('save').onclick = () => {
  try {
    localStorage.setItem('pathfinder-map', JSON.stringify(mapData()));
    $('status').textContent = '地图已保存到浏览器';
  } catch (error) {
    alert(`保存失败：${error.message}`);
  }
};
$('compare').onclick = () => {
  clearResult();
  comparison = Object.entries(algorithms).map(([algorithm, fn]) => {
    const t = performance.now(),
      r = fn(grid, start, end);
    return {
      algorithm,
      found: r.found,
      steps: r.steps,
      cost: r.cost,
      visitedCount: r.visitedCount,
      milliseconds: performance.now() - t,
    };
  });
  const max = Math.max(1, ...comparison.map((r) => r.visitedCount));
  $('comparison').replaceChildren(
    ...comparison.map((r) => {
      const tr = document.createElement('tr');
      const cells = [
        names[r.algorithm],
        r.found ? '找到' : '不可达',
        r.found ? r.steps : '—',
        r.found ? r.cost : '∞',
        r.visitedCount,
        `${r.milliseconds.toFixed(3)} ms`,
      ];
      for (const value of cells) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      const td = document.createElement('td'),
        bar = document.createElement('div'),
        fill = document.createElement('i');
      bar.className = 'bar';
      fill.style.width = `${(r.visitedCount / max) * 100}%`;
      bar.append(fill);
      td.append(bar);
      tr.append(td);
      return tr;
    }),
  );
  $('status').textContent = '四算法对比完成';
};
$('exportCompare').onclick = () =>
  comparison ? download('pathfinder-comparison.json', comparison) : alert('请先运行四算法对比');
try {
  const saved = localStorage.getItem('pathfinder-map');
  setMap(saved ? JSON.parse(saved) : preset('weighted'));
} catch {
  setMap(preset('weighted'));
}

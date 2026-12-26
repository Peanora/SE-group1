import test from 'node:test';
import assert from 'node:assert/strict';
import { bfs } from '../src/index.mjs';

test('comparison discards old playback and blocked presets remain unreachable at narrow sizes', async () => {
  const original = { document: globalThis.document, localStorage: globalThis.localStorage,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, alert: globalThis.alert };
  const elements = new Map();
  const makeElement = () => ({ value: '', textContent: '', children: [], style: {},
    classList: { toggle() {} }, addEventListener() {}, querySelectorAll() { return []; },
    append(child) { this.children.push(child); }, replaceChildren(...children) { this.children = children; },
    getContext() { return { fillRect() {}, strokeRect() {}, beginPath() {}, arc() {}, fill() {}, fillText() {} }; } });
  const get = id => { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); };
  const saved = new Map();
  const alerts = [];
  try {
    globalThis.document = { getElementById: get, createElement: makeElement };
    globalThis.localStorage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
    globalThis.setTimeout = () => 1;
    globalThis.clearTimeout = () => {};
    globalThis.alert = message => alerts.push(message);
    get('algorithm').value = 'bfs'; get('speed').value = '60';
    await import('../demo/app.mjs');

    get('start').onclick();
    get('pause').onclick();
    get('compare').onclick();
    assert.equal(get('comparison').children.length, 4);
    assert.equal(get('status').textContent, '四算法对比完成');
    get('pause').onclick();
    assert.equal(get('status').textContent, '四算法对比完成');

    for (const [w, h] of [[5, 5], [6, 5], [7, 8], [30, 20]]) {
      get('cols').value = String(w); get('rows').value = String(h); get('preset').value = 'blocked';
      get('loadPreset').onclick(); get('save').onclick();
      const map = JSON.parse(saved.get('pathfinder-map'));
      assert.equal(map.grid.length, h);
      assert.equal(map.grid[0].length, w);
      assert.notDeepEqual(map.start, map.end);
      assert.equal(bfs(map.grid, map.start, map.end).found, false);
      get('compare').onclick();
      assert.ok(get('comparison').children.every(row => row.children[1].textContent === '不可达'));
    }
    const oldMap = saved.get('pathfinder-map');
    const oldDimensions = get('dimensions').textContent;
    const oldStatus = get('status').textContent;
    for (const [w, h] of [['0', '20'], ['5.5', '20'], ['81', '20'], ['30', '61'], ['', '20']]) {
      get('cols').value = w; get('rows').value = h;
      for (const id of ['loadPreset', 'resize', 'random']) {
        const beforeAlerts = alerts.length;
        assert.doesNotThrow(() => get(id).onclick());
        assert.equal(alerts.length, beforeAlerts + 1);
        assert.match(alerts.at(-1), /尺寸范围/);
        assert.equal(get('dimensions').textContent, oldDimensions);
        assert.equal(get('status').textContent, oldStatus);
        assert.equal(get('comparison').children.length, 4);
        get('save').onclick();
        assert.equal(saved.get('pathfinder-map'), oldMap);
        get('status').textContent = oldStatus;
      }
    }
    get('cols').value = '5'; get('rows').value = '5'; get('reachable').checked = true;
    get('random').onclick(); get('save').onclick();
    const randomMap = JSON.parse(saved.get('pathfinder-map'));
    assert.equal(randomMap.grid.length, 5);
    assert.equal(randomMap.grid[0].length, 5);
    assert.equal(bfs(randomMap.grid, randomMap.start, randomMap.end).found, true);
    get('cols').value = '80'; get('rows').value = '60'; get('resize').onclick();
    assert.equal(get('dimensions').textContent, '80 × 60');
  } finally {
    for (const [name, value] of Object.entries(original)) globalThis[name] = value;
  }
});

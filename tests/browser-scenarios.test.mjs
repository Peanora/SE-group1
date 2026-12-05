import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { normalizeBrowserScenario, browserScenarioChecks, browserScenarioPolicyHash } from '../lib/browser-scenario-contract.mjs';

const definition = () => ({ version: 1, sessions: ['reader', 'writer'], steps: [
  { id: 'home', session: 'reader', requirementIds: ['R1'], op: 'goto', path: '/' },
  { id: 'other-home', session: 'writer', requirementIds: ['R1'], op: 'goto', path: '/' },
  { id: 'input', session: 'reader', requirementIds: ['R1'], op: 'fill', testId: 'name', value: 'typed' },
  { id: 'typed', session: 'reader', requirementIds: ['R1'], op: 'value', testId: 'name', value: 'typed' },
  { id: 'isolated', session: 'writer', requirementIds: ['R1'], op: 'value', testId: 'name', value: '' },
  { id: 'click', session: 'reader', requirementIds: ['R1'], op: 'click', testId: 'submit' },
  { id: 'text', session: 'reader', requirementIds: ['R1'], op: 'text', testId: 'message', value: 'submitted' },
  { id: 'visible', session: 'reader', requirementIds: ['R1'], op: 'visible', testId: 'message', value: true },
  { id: 'count', session: 'reader', requirementIds: ['R1'], op: 'count', testId: 'message', value: 1 },
] });
const dragDefinition = () => ({ version: 1, sessions: ['writer'], steps: [
  { id: 'home', session: 'writer', requirementIds: ['R1'], op: 'goto', path: '/' },
  { id: 'before', session: 'writer', requirementIds: ['R1'], op: 'text', testId: 'message', value: 'waiting' },
  { id: 'move', session: 'writer', requirementIds: ['R1'], op: 'drag', testId: 'task-card', targetTestId: 'drop-zone' },
  { id: 'after', session: 'writer', requirementIds: ['R1'], op: 'text', testId: 'message', value: 'dropped' },
] });
const cardClick = () => ({ id: 'edit-card', session: 'writer', requirementIds: ['R1'], op: 'click',
  testId: 'edit', itemTestId: 'task-card', sourceText: 'Task [A]' });
const digest = value => createHash('sha256').update(value).digest('hex');

if (!process.env.TASKFLOW_BROWSER_MOCK_CHILD) {
  async function nativeBrowserScenario(mode, files, browser) {
    const { createVerificationControl, compileManifest } = await import('../lib/verification-contract.mjs');
    const { runBrowserScenarios } = await import('../lib/browser-scenarios.mjs');
    const base = { projectId: 'readiness', runId: 'fixed', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
    const proposal = { version: 1, id: 'readiness', name: 'Browser fixture', sessions: [], steps: [{ id: 'http', type: 'request', dependsOn: [], requirementIds: ['R1'], request: { id: 'ready', method: 'GET', path: '/api/ready', assertions: [{ id: 'ok', op: 'status', value: 200 }] } }], browser }, control = createVerificationControl(), args = { proposal, requirements: ['R1'], binding: base }, approval = control.approve(args), manifest = compileManifest({ ...args, approval }); control.beginCoding(approval);
    const output = path.resolve('output/browser-action-readiness-tests'); await mkdir(output, { recursive: true }); const rootDir = await mkdtemp(path.join(output, mode + '-'));
    const report = await runBrowserScenarios({ rootDir, files, manifest, executable: process.env.EXECUTION_SANDBOX_EXE, binding: { ...base, taskId: 'fixture', attemptId: mode, candidateCommit: 'c'.repeat(40), sourceHash: digest(JSON.stringify(files)), manifestHash: manifest.manifestHash, browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: 'd'.repeat(64) } });
    await writeFile(path.join(rootDir, 'report.json'), JSON.stringify(report, null, 2)); return report;
  }
  async function nativeReadiness(mode) {
    const { validateProjectFiles } = await import('../lib/project-files.mjs');
    const app = `import{readFile}from'node:fs/promises';export async function createApp(){return{async handle(req){if(req.path==='/favicon.ico')return{status:204,headers:{},body:''};if(req.path==='/api/ready'||req.path==='/api/button-ready'){await new Promise(resolve=>setTimeout(resolve,150));return{status:200,headers:{'content-type':'application/json'},body:'{}'}}const file={'/':['index.html','text/html'],'/app.js':['app.js','text/javascript']}[req.path];return file?{status:200,headers:{'content-type':file[1]},body:await readFile(new URL('../public/'+file[0],import.meta.url),'utf8')}:{status:404,headers:{},body:''}},close(){}}}`;
    const files = validateProjectFiles([{ path: 'src/app.mjs', content: app }, { path: 'public/index.html', content: '<!doctype html><meta name="viewport" content="width=device-width"><section hidden><label>Name<input data-testid="name"></label>' + (mode === 'duplicate' ? '<input data-testid="name">' : '') + '</section><button hidden data-testid="submit">Submit</button><p data-testid="message"></p><script src="/app.js"></script>' },
      { path: 'public/app.js', content: `const panel=document.querySelector('section'),button=document.querySelector('button'),input=document.querySelector('input');fetch('/api/ready').then(()=>{${mode === 'never' ? '' : 'panel.hidden=false;'}});input.addEventListener('input',()=>{fetch('/api/button-ready').then(()=>{button.hidden=false})});button.addEventListener('click',()=>{document.querySelector('p').textContent=input.value})` }]);
    // Exercise normal native startup and navigation with the browser defaults.
    // The controlled mocks below verify small deadlines independently.
    const browser = { version: 1, sessions: ['reader'], steps: [
      { id: 'home', session: 'reader', requirementIds: ['R1'], op: 'goto', path: '/' }, { id: 'name', session: 'reader', requirementIds: ['R1'], op: 'fill', testId: 'name', value: 'ready' },
      { id: 'submit', session: 'reader', requirementIds: ['R1'], op: 'click', testId: 'submit' }, { id: 'result', session: 'reader', requirementIds: ['R1'], op: 'text', testId: 'message', value: 'ready' }] };
    return nativeBrowserScenario(mode, files, browser);
  }
  const nativeReadinessOptions = { skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1' || !process.env.EXECUTION_SANDBOX_EXE, timeout: 75000 };
  test('native readiness waits for delayed hidden fill and then delayed hidden click in real Edge', nativeReadinessOptions, async () => {
    const report = await nativeReadiness('delayed'); assert.equal(report.status, 'passed', JSON.stringify(report)); assert.equal(report.checks.length, 13); assert(report.checks.every(c => c.passed)); assert.equal(report.terminationConfirmed, true);
  });
  for (const mode of ['never', 'duplicate']) test(`native readiness ${mode} fails without choosing another control`, nativeReadinessOptions, async () => {
    const report = await nativeReadiness(mode); assert.equal(report.status, 'failed'); assert.equal(report.terminationConfirmed, true);
    for (const view of ['DESKTOP', 'MOBILE']) {
      const check = step => report.checks.find(item => item.id === `BROWSER-${view}-${step}`);
      assert.equal(check('home').passed, true, 'native setup and navigation must succeed before testing readiness');
      const action = check('name');
      assert.equal(action.passed, false);
      assert.notEqual(action.actual, '未执行，未获得通过结论', 'the readiness action must actually execute');
      const { observed, currentGuardSatisfied, guardFailures } = JSON.parse(action.actual);
      assert.equal(currentGuardSatisfied, true);
      assert.deepEqual(guardFailures, {});
      assert.equal(observed.count, mode === 'duplicate' ? 2 : 1);
      if (mode === 'never') assert.equal(observed.visible, false);
      assert.equal(check('submit').passed, false);
      assert.equal(check('submit').actual, '未执行，未获得通过结论');
    }
  });
  test('native Edge follows a declared same-origin HTTP redirect and asserts the destination in each viewport', nativeReadinessOptions, async () => {
    const { validateProjectFiles } = await import('../lib/project-files.mjs');
    const app = `export async function createApp() {
      return { handle(request) {
        if (request.path === '/tickets') return { status: 302, headers: { location: '/login' }, body: '' };
        if (request.path === '/login') return { status: 200, headers: { 'content-type': 'text/html' },
          body: '<!doctype html><meta name="viewport" content="width=device-width"><h1 data-testid="login">Sign in</h1>' };
        return { status: 204, headers: {}, body: '' };
      } };
    }`;
    const browser = { version: 1, sessions: ['guest'], steps: [
      { id: 'tickets', session: 'guest', requirementIds: ['R1'], op: 'goto', path: '/tickets', expectedPath: '/login' },
      { id: 'login', session: 'guest', requirementIds: ['R1'], op: 'text', testId: 'login', value: 'Sign in' },
    ] };
    const report = await nativeBrowserScenario('declared-redirect', validateProjectFiles([{ path: 'src/app.mjs', content: app }]), browser);
    assert.equal(report.status, 'passed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    for (const view of ['DESKTOP', 'MOBILE']) {
      assert.equal(report.checks.find(item => item.id === `BROWSER-${view}-tickets`).actual, '/login');
      assert.equal(report.checks.find(item => item.id === `BROWSER-${view}-login`).actual, 'Sign in');
    }
  });
  test('native select, labeled rich-card drag, same-column drop and exact item order in both Edge viewports', nativeReadinessOptions, async () => {
    const { validateProjectFiles } = await import('../lib/project-files.mjs');
    const app = `import { readFile } from 'node:fs/promises';
      export async function createApp() { return { async handle({ path }) {
        const file = { '/': ['index.html', 'text/html'], '/drag.js': ['drag.js', 'text/javascript'] }[path];
        return file ? { status: 200, headers: { 'content-type': file[1] }, body: await readFile(new URL('../public/' + file[0], import.meta.url), 'utf8') }
          : { status: 204, headers: {}, body: '' };
      } }; }`;
    const markup = `<!doctype html><meta name="viewport" content="width=device-width">
      <main data-testid="board"><label>Priority <select data-testid="priority"><option value="low">Low</option><option value="high">High</option></select></label>
      <p data-testid="selected">low</p><button data-testid="reverse-order">Reverse order</button><section data-testid="todo-zone"><h2>To do</h2>
      <article draggable="true" data-testid="task-card"><strong>Task [A]</strong><p>High priority · 2026-12-05</p></article>
      <article draggable="true" data-testid="task-card"><strong>Task [AB]</strong><p>Low priority</p></article></section>
      <hr><section data-testid="drop-zone"><h2>Completed</h2><article data-testid="task-card"><strong>Already complete</strong></article></section></main>
      <p data-testid="message">waiting</p><script src="/drag.js"></script>`;
    const script = `const cards = Array.from(document.querySelectorAll('[data-testid=task-card]'));
      document.querySelector('[data-testid=priority]').addEventListener('change', e => { document.querySelector('[data-testid=selected]').textContent = e.target.value; });
      const todo = document.querySelector('[data-testid=todo-zone]');
      document.querySelector('[data-testid=reverse-order]').addEventListener('click', () => todo.append(cards[0]));
      const zone = document.querySelector('[data-testid=drop-zone]');
      for (const card of cards) card.addEventListener('dragstart', e => { if (e.isTrusted) e.dataTransfer.setData('text/plain', card.querySelector('strong').textContent); });
      zone.addEventListener('dragover', e => e.preventDefault());
      zone.addEventListener('drop', e => {
        e.preventDefault();
        if (e.isTrusted && e.dataTransfer.getData('text/plain') === 'Task [A]') {
          const alreadyInside = zone.contains(cards[0]);
          zone.append(cards[0]);
          document.querySelector('[data-testid=message]').textContent = alreadyInside ? 'stayed' : 'dropped';
        }
      });`;
    const files = validateProjectFiles([{ path: 'src/app.mjs', content: app }, { path: 'public/index.html', content: markup }, { path: 'public/drag.js', content: script }]);
    const browser = dragDefinition(); browser.steps[2].sourceText = 'Task [A]';
    const order = (id, values) => ({ id, session: 'writer', requirementIds: ['R1'], op: 'itemOrder', testId: 'todo-zone', itemTestId: 'task-card', values });
    browser.steps.splice(1, 0,
      { id: 'select-priority', session: 'writer', requirementIds: ['R1'], op: 'select', testId: 'priority', value: 'high' },
      { id: 'selected', session: 'writer', requirementIds: ['R1'], op: 'text', testId: 'selected', value: 'high' },
      order('initial-order', ['Task [A]', 'Task [AB]']),
      { id: 'reverse-order', session: 'writer', requirementIds: ['R1'], op: 'click', testId: 'reverse-order' },
      order('changed-order', ['Task [AB]', 'Task [A]']),
      { id: 'source-membership', session: 'writer', requirementIds: ['R1'], op: 'containsItem', testId: 'todo-zone', itemTestId: 'task-card', value: 'Task [A]' });
    browser.steps.push({ id: 'target-membership', session: 'writer', requirementIds: ['R1'], op: 'containsItem', testId: 'drop-zone', itemTestId: 'task-card', value: 'Task [A]' });
    browser.steps.push({ id: 'stay', session: 'writer', requirementIds: ['R1'], op: 'drag', testId: 'task-card', targetTestId: 'drop-zone', sourceText: 'Task [A]', expect: 'stay' });
    browser.steps.push({ id: 'stayed', session: 'writer', requirementIds: ['R1'], op: 'text', testId: 'message', value: 'stayed' });
    browser.steps.push({ id: 'fits', session: 'writer', requirementIds: ['R1'], op: 'fitsViewport', testId: 'board' });
    const report = await nativeBrowserScenario('select-drag-viewport', files, browser);
    assert.equal(report.status, 'passed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    for (const view of ['DESKTOP', 'MOBILE']) {
      const check = id => report.checks.find(item => item.id === `BROWSER-${view}-${id}`);
      assert.equal(check('before').actual, 'waiting');
      assert.equal(check('select-priority').actual, 'high');
      assert.equal(check('selected').actual, 'high');
      assert.deepEqual(JSON.parse(check('move').actual), { source: 'task-card', target: 'drop-zone', sourceText: 'Task [A]' });
      assert.deepEqual(JSON.parse(check('stay').actual), { source: 'task-card', target: 'drop-zone', sourceText: 'Task [A]', expect: 'stay' });
      assert.deepEqual(check('stay').expected, JSON.parse(check('stay').actual));
      assert.equal(check('stayed').actual, 'stayed');
      for (const [id, values] of [['initial-order', ['Task [A]', 'Task [AB]']], ['changed-order', ['Task [AB]', 'Task [A]']]]) {
        assert.deepEqual(check(id).expected, { container: 'todo-zone', item: 'task-card', values });
        assert.deepEqual(JSON.parse(check(id).actual), { container: 'todo-zone', item: 'task-card', values });
      }
      for (const [id, container] of [['source-membership', 'todo-zone'], ['target-membership', 'drop-zone']]) {
        assert.deepEqual(JSON.parse(check(id).actual), { container, item: 'task-card', label: 'Task [A]' });
        assert.deepEqual(check(id).expected, { container, item: 'task-card', label: 'Task [A]' });
      }
      assert.equal(check('fits').actual, true);
      assert.equal(check('after').actual, 'dropped');
    }
    const noNativeDrag = { ...browser, steps: [browser.steps[0], {
      id: 'non-draggable', session: 'writer', requirementIds: ['R1'], op: 'drag', testId: 'task-card', targetTestId: 'drop-zone', sourceText: 'Already complete', expect: 'stay',
    }] };
    const rejected = await nativeBrowserScenario('same-column-without-native-drag', files, noNativeDrag);
    assert.equal(rejected.status, 'failed', JSON.stringify(rejected));
    assert.equal(rejected.terminationConfirmed, true);
    for (const view of ['DESKTOP', 'MOBILE']) {
      const check = rejected.checks.find(item => item.id === `BROWSER-${view}-non-draggable`);
      assert.equal(check.passed, false);
      const { observed, currentGuardSatisfied } = JSON.parse(check.actual);
      assert.equal(currentGuardSatisfied, true);
      assert.equal(observed.startedInTarget, true);
      assert.equal(observed.dragStarted, false);
      assert.equal(observed.dragEnded, false);
    }
  });
  test('native drag starts on the named card before scrolling partially visible desktop or stacked mobile columns', nativeReadinessOptions, async () => {
    const { validateProjectFiles } = await import('../lib/project-files.mjs');
    const app = `import { readFile } from 'node:fs/promises';
      export async function createApp() { return { async handle({ path }) {
        const file = { '/': ['index.html', 'text/html'], '/drag.js': ['drag.js', 'text/javascript'], '/board.css': ['board.css', 'text/css'] }[path];
        return file ? { status: 200, headers: { 'content-type': file[1] }, body: await readFile(new URL('../public/' + file[0], import.meta.url), 'utf8') }
          : { status: 204, headers: {}, body: '' };
      } }; }`;
    const markup = `<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/board.css">
      <header>Task board</header><main><section data-testid="todo"><h2>To do</h2>${['First', 'Second', 'Third'].map((title, id) =>
        `<article data-id="${id}" data-testid="task-card" draggable="true"><strong>${title}</strong><p>Card details</p></article>`).join('')}
      </section><section data-testid="doing"><h2>Doing</h2></section><section><h2>Complete</h2></section></main><footer>End</footer><script src="/drag.js"></script>`;
    const css = `header { min-height: 560px } main { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px }
      section { min-height: 180px; padding: 12px; box-sizing: border-box } article { height: 146px; background: #e0e0e0; margin-block: 8px }
      footer { min-height: 180px } @media (max-width: 700px) { main { grid-template-columns: 1fr; } }`;
    const script = `const target = document.querySelector('[data-testid=doing]');
      for (const card of document.querySelectorAll('[data-testid=task-card]')) card.addEventListener('dragstart', e => {
        if (e.isTrusted) e.dataTransfer.setData('text/plain', card.dataset.id);
      });
      target.addEventListener('dragover', e => { if (e.isTrusted) e.preventDefault(); });
      target.addEventListener('drop', e => { e.preventDefault(); if (!e.isTrusted) return;
        const card = [...document.querySelectorAll('[data-testid=task-card]')].find(el => el.dataset.id === e.dataTransfer.getData('text/plain'));
        if (card) target.append(card);
      });`;
    const files = validateProjectFiles([{ path: 'src/app.mjs', content: app }, { path: 'public/index.html', content: markup },
      { path: 'public/board.css', content: css }, { path: 'public/drag.js', content: script }]);
    const step = (id, op, fields) => ({ id, op, session: 'writer', requirementIds: ['R1'], ...fields });
    const member = (id, testId, value) => step(id, 'containsItem', { testId, itemTestId: 'task-card', value });
    const browser = { version: 1, sessions: ['writer'], steps: [step('home', 'goto', { path: '/' }), member('before', 'todo', 'Second'),
      step('move', 'drag', { testId: 'task-card', targetTestId: 'doing', sourceText: 'Second' }),
      member('moved', 'doing', 'Second'), member('untouched', 'todo', 'First'), member('also_untouched', 'todo', 'Third')] };
    const report = await nativeBrowserScenario('stacked-column-drag', files, browser);
    assert.equal(report.status, 'passed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    for (const view of ['DESKTOP', 'MOBILE']) {
      const ids = ['move', 'moved', 'untouched', 'also_untouched'];
      assert.ok(ids.every(id => report.checks.find(item => item.id === `BROWSER-${view}-${id}`).passed));
    }
  });
  test('native card-scoped click selects one exact visible card and rejects both forms of ambiguity', nativeReadinessOptions, async () => {
    const { validateProjectFiles } = await import('../lib/project-files.mjs');
    const app = `import { readFile } from 'node:fs/promises';
      export async function createApp() { return { async handle({ path }) {
        const file = { '/': ['index.html', 'text/html'], '/edit.js': ['edit.js', 'text/javascript'] }[path];
        return file ? { status: 200, headers: { 'content-type': file[1] }, body: await readFile(new URL('../public/' + file[0], import.meta.url), 'utf8') }
          : { status: 204, headers: {}, body: '' };
      } }; }`;
    const script = `for (const button of document.querySelectorAll('[data-testid=edit]')) {
      button.addEventListener('click', event => { if (event.isTrusted) document.querySelector('[data-testid=result]').textContent = button.dataset.label; });
    }`;
    const button = label => `<button data-testid="edit" data-label="${label}">Edit</button>`;
    const card = (label, contents, hidden = '') => `<article ${hidden} data-testid="task-card"><strong>${label}</strong><p>Task metadata</p>${contents}</article>`;
    for (const mode of ['exact', 'duplicate_card', 'duplicate_control', 'indexed', 'wrong_count']) {
      const markup = `<!doctype html><meta name="viewport" content="width=device-width">
        ${card('Task [A]', button('first') + (mode === 'duplicate_control' ? button('ambiguous') : '<button hidden data-testid="edit">Hidden</button>'))}
        ${card(['duplicate_card', 'indexed', 'wrong_count'].includes(mode) ? 'Task [A]' : 'Task [AB]', button('second'))}
        ${card('Task [A]', button('hidden'), 'hidden')}${button('outside')}
        <p data-testid="result">waiting</p><script src="/edit.js"></script>`;
      const files = validateProjectFiles([{ path: 'src/app.mjs', content: app }, { path: 'public/index.html', content: markup }, { path: 'public/edit.js', content: script }]);
      const browser = { ...dragDefinition(), steps: [dragDefinition().steps[0], cardClick(),
        { id: 'result', session: 'writer', requirementIds: ['R1'], op: 'text', testId: 'result', value: 'first' }] };
      const indexed = ['indexed', 'wrong_count'].includes(mode);
      if (indexed) { Object.assign(browser.steps[1], { itemIndex: 1, expectedItemCount: mode === 'wrong_count' ? 3 : 2 }); browser.steps[2].value = 'second'; }
      const report = await nativeBrowserScenario(`scoped-click-${mode}`, files, browser);
      assert.equal(report.status, ['exact', 'indexed'].includes(mode) ? 'passed' : 'failed', JSON.stringify(report));
      assert.equal(report.terminationConfirmed, true);
      for (const view of ['DESKTOP', 'MOBILE']) {
        const check = id => report.checks.find(item => item.id === `BROWSER-${view}-${id}`);
        const evidence = { control: 'edit', item: 'task-card', label: 'Task [A]', ...(indexed ? { itemIndex: 1, expectedItemCount: mode === 'wrong_count' ? 3 : 2 } : {}) };
        assert.deepEqual(check('edit-card').expected, evidence);
        if (['exact', 'indexed'].includes(mode)) {
          assert.deepEqual(JSON.parse(check('edit-card').actual), evidence);
          assert.equal(check('result').actual, indexed ? 'second' : 'first');
        } else {
          const failure = JSON.parse(check('edit-card').actual);
          assert.equal(failure.observed[['duplicate_card', 'wrong_count'].includes(mode) ? 'itemCount' : 'controlCount'], 2);
          assert.equal(check('result').passed, false);
        }
      }
    }
  });
  test('browser definition is normalized, detached, deeply frozen and creates a complete unique check list', () => {
    const raw = definition(), checked = normalizeBrowserScenario(raw, ['R1']); raw.steps[0].path = '/changed';
    assert.equal(checked.steps[0].path, '/'); assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked.steps[0]) && Object.isFrozen(checked.limits));
    assert.deepEqual(checked.limits, { timeoutMs: 60000, actionTimeoutMs: 5000 });
    const checks = browserScenarioChecks(checked); assert.equal(checks.length, 5 + 2 * checked.steps.length); assert.equal(new Set(checks.map(item => item.id)).size, checks.length); assert.ok(checks.every(Object.isFrozen));
    assert.deepEqual(checks.filter(item => !item.id.startsWith('BROWSER-DESKTOP') && !item.id.startsWith('BROWSER-MOBILE')).map(item => item.id), ['BROWSER-SNAPSHOT', 'BROWSER-ENGINE', 'BROWSER-FINAL']);
  });
  test('browser policy hashes the trusted contract, runner, delayed-load action and network diagnostics', () => {
    const bytes = Buffer.concat(['browser-scenario-contract.mjs', 'browser-scenarios.mjs', 'browser-create-race.mjs', 'browser-network-diagnostics.mjs']
      .map(file => readFileSync(new URL('../lib/' + file, import.meta.url))));
    assert.equal(browserScenarioPolicyHash, digest(bytes));
  });
  const race = () => ({ version: 1, sessions: ['writer'], steps: [{ id: 'create-race', session: 'writer', requirementIds: ['R1'], op: 'createWithDelayedLoad', path: '/items.html', loadPath: '/api/items', inputTestId: 'item-name', submitTestId: 'item-create', listTestId: 'item-list', countTestId: 'item-count', value: 'new item', expectedCount: 1 }] });
  test('delayed-load create is an approved frozen self-contained assertion and cannot navigate the ordinary session', () => {
    const raw = race(), normalized = normalizeBrowserScenario(raw, ['R1']); raw.steps[0].expectedCount = 2;
    assert.equal(normalized.steps[0].expectedCount, 1); assert.ok(Object.isFrozen(normalized.steps[0]));
    assert.deepEqual(browserScenarioChecks(normalized).find(check => check.id === 'BROWSER-DESKTOP-create-race').expected, { count: 1, listIncludes: 'new item', delayedGet: '/api/items' });
    const ordinary = race(); ordinary.steps.push({ id: 'unsafe-followup', session: 'writer', requirementIds: ['R1'], op: 'fill', testId: 'item-name', value: 'later' });
    assert.throws(() => normalizeBrowserScenario(ordinary, ['R1'])); ordinary.steps.splice(1, 0, { id: 'main-home', session: 'writer', requirementIds: ['R1'], op: 'goto', path: '/items.html' });
    assert.equal(normalizeBrowserScenario(ordinary, ['R1']).steps.length, 3);
  });
  test('delayed-load create rejects external/encoded paths, active input, unknown fields and unsupported expectations', () => {
    for (const mutate of [step => { step.path = '//external.invalid/'; }, step => { step.loadPath = 'https://external.invalid/'; }, step => { step.loadPath = '/a/%2e%2e/b'; }, step => { step.loadPath = '/a/../b'; }, step => { step.loadPath = '/a\\b'; }, step => { step.loadPath = '/a#hash'; }, step => { step.inputTestId = 'input[name=x]'; }, step => { step.submitTestId = step.inputTestId; }, step => { step.value = ''; }, step => { step.value = ' padded '; }, step => { step.value = 'x'.repeat(4097); }, step => { step.value = '\n'; }, step => { step.expectedCount = 0; }, step => { step.expectedCount = 1001; }, step => { step.expectedCount = '1'; }, step => { step.expectedCount = 1.5; }, step => { step.requestBody = { name: 'invented' }; }, step => { step.delayMs = 1; }, step => { step.requirementIds = ['UNKNOWN']; }]) {
      const raw = race(); mutate(raw.steps[0]); assert.throws(() => normalizeBrowserScenario(raw, ['R1']));
    }
    let invoked = 0; const raw = race(); Object.defineProperty(raw.steps[0], 'loadPath', { enumerable: true, get() { invoked++; return '/api/items'; } });
    assert.throws(() => normalizeBrowserScenario(raw, ['R1'])); assert.equal(invoked, 0);
  });
  for (const badPath of ['https://external.invalid/', '//external.invalid/', '/a/../b', '/%2e%2e/b', '/a%252fb', '/a\\b', '/a#b', '/ a', '/a\0', '/a:b', '/a/./b']) test(`browser goto rejects unsafe path ${JSON.stringify(badPath)}`, () => {
    const raw = definition(); raw.steps[0].path = badPath; assert.throws(() => normalizeBrowserScenario(raw, ['R1']));
    raw.steps[0].path = '/'; raw.steps[0].expectedPath = badPath; assert.throws(() => normalizeBrowserScenario(raw, ['R1']));
  });
  test('expectedPath is frozen, appears as the expected browser destination and applies only to goto', () => {
    const raw = definition(); raw.steps[0].path = '/tickets'; raw.steps[0].expectedPath = '/login';
    const normalized = normalizeBrowserScenario(raw, ['R1']); raw.steps[0].expectedPath = '/changed';
    assert.equal(normalized.steps[0].expectedPath, '/login');
    assert.equal(browserScenarioChecks(normalized).find(check => check.id === 'BROWSER-DESKTOP-home').expected, '/login');
    raw.steps[2].expectedPath = '/login';
    assert.throws(() => normalizeBrowserScenario(raw, ['R1']));
  });
  test('drag requires distinct exact source and target IDs and cannot count as a result assertion', () => {
    const raw = dragDefinition(), normalized = normalizeBrowserScenario(raw, ['R1']);
    raw.steps[2].targetTestId = 'other';
    assert.deepEqual(browserScenarioChecks(normalized).find(check => check.id === 'BROWSER-DESKTOP-move').expected, { source: 'task-card', target: 'drop-zone' });
    for (const change of [step => { delete step.targetTestId; }, step => { step.targetTestId = step.testId; },
      step => { step.targetTestId = '.drop-zone'; }, step => { step.targetTestId = 'constructor'; }, step => { step.value = 'dropped'; }]) {
      const invalid = dragDefinition(); change(invalid.steps[2]);
      assert.throws(() => normalizeBrowserScenario(invalid, ['R1']), { code: 'invalid_browser_scenario' });
    }
    const noAssertion = dragDefinition(); noAssertion.steps = noAssertion.steps.filter(step => ['goto', 'drag'].includes(step.op));
    assert.throws(() => normalizeBrowserScenario(noAssertion, ['R1']), { code: 'invalid_browser_scenario' });
  });
  test('same-column drag requires an exact named card and records its explicit assertion mode', () => {
    const raw = dragDefinition();
    raw.steps = [raw.steps[0], { ...raw.steps[2], expect: 'stay', sourceText: 'Task A' }];
    const expected = browserScenarioChecks(normalizeBrowserScenario(raw, ['R1'])).find(check => check.id === 'BROWSER-DESKTOP-move').expected;
    assert.deepEqual(expected, { source: 'task-card', target: 'drop-zone', sourceText: 'Task A', expect: 'stay' });
    for (const change of [step => { delete step.sourceText; }, step => { step.sourceText = '\u200b'; }, step => { step.expect = 'move'; }]) {
      const invalid = structuredClone(raw); change(invalid.steps[1]);
      assert.throws(() => normalizeBrowserScenario(invalid, ['R1']), { code: 'invalid_browser_scenario' });
    }
  });
  test('scoped click validates paired selectors and exact title without becoming a result assertion', () => {
    const raw = dragDefinition(); raw.steps[2] = cardClick();
    const expected = browserScenarioChecks(normalizeBrowserScenario(raw, ['R1'])).find(check => check.id === 'BROWSER-DESKTOP-edit-card').expected;
    assert.deepEqual(expected, { control: 'edit', item: 'task-card', label: 'Task [A]' });
    for (const edit of [step => { delete step.itemTestId; }, step => { delete step.sourceText; }, step => { step.itemTestId = step.testId; },
      step => { step.itemTestId = '.card > button'; }, step => { step.sourceText = ' '; }, step => { step.sourceText = '\u200b'; },
      step => { step.sourceText = 'x'.repeat(513); }, step => { step.index = 0; }]) {
      const invalid = structuredClone(raw); edit(invalid.steps[2]);
      assert.throws(() => normalizeBrowserScenario(invalid, ['R1']), { code: 'invalid_browser_scenario' });
    }
    raw.steps = [raw.steps[0], raw.steps[2]];
    assert.throws(() => normalizeBrowserScenario(raw, ['R1']), { code: 'invalid_browser_scenario' });
  });
  test('select and repeated drag are bounded actions and fitsViewport is a value-free result', () => {
    const raw = dragDefinition(); raw.steps[2].sourceText = 'Task [A]';
    raw.steps.splice(1, 1, { id: 'choose', session: 'writer', requirementIds: ['R1'], op: 'select', testId: 'priority', value: 'high' });
    raw.steps.splice(3, 1, { id: 'fits', session: 'writer', requirementIds: ['R1'], op: 'fitsViewport', testId: 'board' });
    const checked = normalizeBrowserScenario(raw, ['R1']);
    assert.equal(browserScenarioChecks(checked).find(check => check.id === 'BROWSER-MOBILE-fits').expected, true);
    assert.equal(browserScenarioChecks(checked).find(check => check.id === 'BROWSER-DESKTOP-choose').expected, 'high');
    assert.equal(browserScenarioChecks(checked).find(check => check.id === 'BROWSER-DESKTOP-move').expected.sourceText, 'Task [A]');
    for (const change of [step => { step[1].value = ['high']; }, step => { step[1].sourceText = 'forbidden'; },
      step => { step[2].sourceText = ''; }, step => { step[2].sourceText = ' padded '; }, step => { step[2].sourceText = 'x'.repeat(513); },
      step => { step[3].value = true; }, step => { step[3].expectedPath = '/'; }, step => { step.pop(); }]) {
      const invalid = structuredClone(raw); change(invalid.steps);
      assert.throws(() => normalizeBrowserScenario(invalid, ['R1']), { code: 'invalid_browser_scenario' });
    }
  });
  test('containsItem is a result assertion with distinct bounded selectors and a nonempty label', () => {
    const raw = dragDefinition(), membership = { id: 'in-column', session: 'writer', requirementIds: ['R1'], op: 'containsItem',
      testId: 'drop-zone', itemTestId: 'task-card', value: 'Task [A]' };
    raw.steps = [raw.steps[0], membership];
    const definition = normalizeBrowserScenario(raw, ['R1']);
    for (const view of ['DESKTOP', 'MOBILE']) assert.deepEqual(browserScenarioChecks(definition).find(check => check.id === `BROWSER-${view}-in-column`).expected,
      { container: 'drop-zone', item: 'task-card', label: 'Task [A]' });
    for (const invalid of [{ itemTestId: 'drop-zone' }, { itemTestId: '.task-card' }, { itemTestId: undefined },
      { value: '   ' }, { value: 'x'.repeat(513) }, { present: false }, { value: 'in\0valid' }]) {
      assert.throws(() => normalizeBrowserScenario({ ...raw, steps: [raw.steps[0], { ...membership, ...invalid }] }, ['R1']), { code: 'invalid_browser_scenario' });
    }
  });
  test('itemOrder only accepts two to twenty distinct bounded labels', () => {
    const raw = dragDefinition(), step = { id: 'order', session: 'writer', requirementIds: ['R1'], op: 'itemOrder',
      testId: 'drop-zone', itemTestId: 'task-card', values: ['Task [A]', 'Task [AB]'] };
    raw.steps = [raw.steps[0], step];
    assert.deepEqual(browserScenarioChecks(normalizeBrowserScenario(raw, ['R1'])).find(check => check.id === 'BROWSER-MOBILE-order').expected,
      { container: 'drop-zone', item: 'task-card', values: step.values });
    for (const invalid of [{ values: ['One'] }, { values: Array.from({ length: 21 }, (_, i) => String(i)) }, { values: ['A B', 'A  B'] },
      { values: ['One', 'x'.repeat(513)] }, { values: ['One', ''] }, { values: ['One', '\u200b'] }, { values: 'One' },
      { itemTestId: 'drop-zone' }, { value: 'unsupported' }]) {
      assert.throws(() => normalizeBrowserScenario({ ...raw, steps: [raw.steps[0], { ...step, ...invalid }] }, ['R1']), { code: 'invalid_browser_scenario' });
    }
  });
  test('browser input rejects unsupported operations, JavaScript, arbitrary selectors and malformed references', () => {
    for (const mutate of [raw => { raw.steps[0].op = 'evaluate'; }, raw => { raw.steps[2].selector = 'input'; }, raw => { raw.steps[2].testId = 'input[name=x]'; }, raw => { raw.steps[0].session = 'unknown'; }, raw => { raw.steps[0].requirementIds = ['UNKNOWN']; }, raw => { raw.steps[0].id = 'GUARD'; }, raw => { raw.steps[1].id = raw.steps[0].id; }, raw => { raw.sessions = []; }, raw => { raw.steps = raw.steps.slice(0, 1); }, raw => { raw.steps[6].value = '   '; }, raw => { raw.steps[7].value = 1; }, raw => { raw.steps[8].value = 1001; }, raw => { raw.steps[3].value = {}; }, raw => { raw.limits = { timeoutMs: null }; }, raw => { raw.limits = { timeoutMs: 120001 }; }, raw => { raw.limits = { actionTimeoutMs: 10001 }; }]) {
      const raw = definition(); mutate(raw); assert.throws(() => normalizeBrowserScenario(raw, ['R1']));
    }
  });
  test('browser input has bounded steps/sessions/text, and rejects active objects without invoking them', () => {
    const tooMany = definition(); tooMany.steps = Array.from({ length: 61 }, (_, i) => ({ ...tooMany.steps[7], id: `step${i}` })); assert.throws(() => normalizeBrowserScenario(tooMany, ['R1']));
    const sessions = definition(); sessions.sessions = ['a', 'b', 'c', 'd', 'e']; assert.throws(() => normalizeBrowserScenario(sessions, ['R1']));
    const text = definition(); text.steps[2].value = 'x'.repeat(4097); assert.throws(() => normalizeBrowserScenario(text, ['R1']));
    let invoked = 0; const accessor = definition(); Object.defineProperty(accessor.steps[0], 'path', { enumerable: true, get() { invoked++; return '/'; } });
    assert.throws(() => normalizeBrowserScenario(accessor, ['R1']));
    const jsonify = definition(); jsonify.toJSON = () => { invoked++; return {}; }; assert.throws(() => normalizeBrowserScenario(jsonify, ['R1']));
    const cycle = definition(); cycle.self = cycle; assert.throws(() => normalizeBrowserScenario(cycle, ['R1']));
    const sparse = definition(); delete sparse.steps[0]; assert.throws(() => normalizeBrowserScenario(sparse, ['R1'])); assert.equal(invoked, 0);
  });
  test('a missing element on about:blank cannot serve as a browser assertion', () => {
    assert.throws(() => normalizeBrowserScenario({ version: 1, sessions: ['reader'], steps: [{ id: 'absent', session: 'reader', requirementIds: ['R1'], op: 'visible', testId: 'missing', value: false }] }, ['R1']));
    const raw = definition(); raw.sessions.push('unused'); assert.throws(() => normalizeBrowserScenario(raw, ['R1']));
  });
  test('trusted infrastructure mocks are isolated from the production manifest module', () => {
    const environment = { ...process.env, TASKFLOW_BROWSER_MOCK_CHILD: '1' }; delete environment.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', '--test-reporter=tap', import.meta.filename], { env: environment, encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /# fail 0/u);
  });
test('native duplicate membership checks explicit matching quantity and rejects wrong quantity or an outside duplicate', {skip:process.env.TASKFLOW_TEST_REAL_SANDBOX!=='1'||!process.env.EXECUTION_SANDBOX_EXE,timeout:75000}, async()=>{
 const {validateProjectFiles}=await import('../lib/project-files.mjs');
 const app=`import{readFile}from'node:fs/promises';export async function createApp(){return{async handle({path}){return path==='/'?{status:200,headers:{'content-type':'text/html'},body:await readFile(new URL('../public/index.html',import.meta.url),'utf8')}:{status:204,headers:{},body:''};}};}`;
 for(const mode of ['exact','wrong_count','outside']){
  const row='<article data-testid="row"><strong>苹果</strong><button>删除</button></article>';
  const files=validateProjectFiles([{path:'src/app.mjs',content:app},{path:'public/index.html',content:'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><section data-testid="list">'+row+(mode==='outside'?'':row)+'</section>'+(mode==='outside'?row:'')}]);
  const raw={version:1,sessions:['u'],steps:[{id:'open',session:'u',requirementIds:['R1'],op:'goto',path:'/'},{id:'members',session:'u',requirementIds:['R1'],op:'containsItem',testId:'list',itemTestId:'row',value:'苹果',expectedItemCount:mode==='wrong_count'?3:2}]};
  const report=await nativeBrowserScenario('duplicate-member-'+mode,files,raw);assert.equal(report.status,mode==='exact'?'passed':'failed',JSON.stringify(report));assert.equal(report.terminationConfirmed,true);
  for(const view of ['DESKTOP','MOBILE'])assert.equal(report.checks.find(check=>check.id===`BROWSER-${view}-members`).passed,mode==='exact');
 }
});

} else {
  // Only this child process brands synthetic manifests. Production still imports
  // the real WeakMap verifier and has no API for injected verdicts or adapters.
  const brands = new WeakSet(), revoked = new WeakSet();
  mock.module(new URL('../lib/verification-contract.mjs', import.meta.url).href, { namedExports: {
    compiledManifestDefinition: manifest => { assert.ok(brands.has(manifest)); return manifest; },
    assertCompiledManifest: (manifest, binding) => { assert.ok(brands.has(manifest) && !revoked.has(manifest)); assert.deepEqual(binding, manifest.binding); return manifest; },
  } });
  const { createBrowserScenarioService, runBrowserScenarios } = await import('../lib/browser-scenarios.mjs');
  const files = [{ path: 'src/app.mjs', content: 'export async function createApp(){ throw new Error("mock tests do not run candidate code") }\n' }];
  async function fixture(t, behavior = {}) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'browser-scenario-test-'));
    t.after(async () => { assert.equal(path.dirname(rootDir), path.resolve(os.tmpdir())); assert.ok(path.basename(rootDir).startsWith('browser-scenario-test-')); await rm(rootDir, { recursive: true, force: true }); });
    const base = { projectId: 'project', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
    const scenario = definition(); scenario.limits = { timeoutMs: 5000, actionTimeoutMs: behavior.actionTimeoutMs ?? 100 }; behavior.modifyScenario?.(scenario);
    const manifest = { binding: base, browser: normalizeBrowserScenario(scenario, ['R1']), requirements: ['R1'], manifestHash: 'c'.repeat(64) }; brands.add(manifest);
    const binding = { ...base, taskId: 'task', attemptId: 'attempt', candidateCommit: 'd'.repeat(40), sourceHash: digest(JSON.stringify(files)), manifestHash: manifest.manifestHash, browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: 'e'.repeat(64) };
    const seen = { runtimes: [], stops: 0, launched: 0, closed: 0, contexts: [], worlds: 0, actions: [], inspections: [], dragPresses: 0 }; let connected = true;
    const launchBrowser = async () => {
      seen.launched++; behavior.onLaunch?.(manifest);
      return { version: 'trusted-fixture-edge', browser: { isConnected: () => connected, newContext: async options => {
        const handlers = new Map(), pageHandlers = new Map();
        const context = { options, value: '', message: '', routeHandler: null, socketHandler: null, setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
          on: (name, handler) => handlers.set(name, handler), route: async (_pattern, handler) => { context.routeHandler = handler; }, routeWebSocket: async (_pattern, handler) => { context.socketHandler = handler; },
          close: async () => { context.closed = true; },
          newPage: async () => {
            let dragAction, held = false, movedWhileHeld = false;
            const sourceLocator = selection => ({
              hover: async ({ timeout }) => { dragAction = { op: 'drag', ...selection, timeout }; },
              boundingBox: async () => ({ x: 100, y: 100, width: 100, height: 40 }),
            });
            const page = { current: 'about:blank', on: (name, handler) => pageHandlers.set(name, handler), url: () => page.current, isClosed: () => context.closed === true, close: async () => { context.closed = true; },
              goto: async target => { page.current = target; await context.routeHandler({ request: () => ({ url: () => target }), continue: async () => {}, abort: async () => {} });
                return await behavior.onGoto?.({ context, page, pageHandlers, manifest, target }) ?? { status: () => 200 }; },
              getByText: (label, { exact }) => ({ filter: ({ visible }) => ({ label, exact, visible }) }),
              getByTestId: testId => ({ testId, fill: async (value, options) => { seen.actions.push({ op: 'fill', testId, timeout: options.timeout }); context.value = value; await behavior.onFill?.({ context, manifest, timeout: options.timeout }); }, click: async options => { seen.actions.push({ op: 'click', testId, timeout: options.timeout }); assert.equal(testId, 'submit'); await behavior.onClick?.({ context, manifest, timeout: options.timeout }); if (behavior.delayedSubmit) setTimeout(() => { context.message = 'submitted'; }, 35); else context.message = 'submitted'; },
                selectOption: async ({ value }, options) => { seen.actions.push({ op: 'select', testId, value, timeout: options.timeout }); context.value = value; return [value]; },
                and: label => ({ ...label, self: true }),
                 filter: ({ has }) => ({ or: self => ({ filter: ({ visible }) => sourceLocator({ testId, label: has.label, exact: has.exact && self.exact,
                   visible: visible && has.visible && self.visible, self: self.self }) }) }),
                 ...sourceLocator({ testId }),
                 scrollIntoViewIfNeeded: async () => {
                   assert.ok(held && movedWhileHeld, 'target must scroll after the source drag starts');
                   dragAction.targetTestId = testId;
                 },
               }),
               mouse: {
                 move: async () => { if (held) movedWhileHeld = true; },
                 down: async () => { seen.dragPresses++; held = true; movedWhileHeld = false; },
                 up: async () => { assert.ok(dragAction.targetTestId); seen.actions.push(dragAction); held = false; context.message = 'dropped'; },
               },
            }; context.page = page; handlers.get('page')?.(page); return page;
          },
          newCDPSession: async () => ({ detach: async () => {}, send: async (method, options) => {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
            if (method === 'Page.createIsolatedWorld') { seen.worlds++; return { executionContextId: seen.worlds }; }
            const testId = options.arguments[0].value, sourceText = options.arguments[1]?.value, targetTestId = options.arguments[2]?.value;
            const expectedOrder = options.arguments[3]?.value;
             const point = options.arguments[5]?.value;
             if (point) return { result: { value: { hit: !behavior.wrongDragHit } } };
            const value = { count: testId === null ? 0 : behavior.duplicate ? 2 : 1, visible: testId !== null, text: behavior.wrongText ? 'different' : context.message, value: context.value, width: context.options.viewport.width, scroll: context.options.viewport.width + (behavior.overflow ? 100 : 0), left: 0, right: context.options.viewport.width, boxWidth: context.options.viewport.width };
            seen.inspections.push({ testId }); const override = await behavior.onInspect?.({ context, testId, sourceText, targetTestId, expectedOrder, value, manifest, pageHandlers });
            return { result: { value: { ...value, ...override } } };
          } }),
        }; seen.contexts.push(context); return context;
      } }, close: async () => { seen.closed++; connected = false; behavior.onClose?.(manifest); return { kind: 'browser', status: 'stopped', pid: 11, exitCode: behavior.browserExit ?? 0, terminationConfirmed: !behavior.browserUnknown }; } };
    };
    const startRuntime = async options => {
      seen.runtimes.push(options); behavior.onRuntime?.(); if (behavior.holdRuntime) await behavior.holdRuntime;
      if (behavior.changeSource) await writeFile(path.join(options.workspace, 'src/app.mjs'), '// modified\n');
      return { url: `http://localhost:${45000 + seen.runtimes.length}`, pid: 51, stop: async () => { seen.stops++;
        if (behavior.stopThrows) throw Object.assign(new Error('private stop failure'), { result: { pid: 51, stopReason: 'unknown', terminationConfirmed: false } });
        return { pid: 50 + seen.stops, status: 'stopped', exitCode: behavior.runtimeExit ?? 0, stopAcknowledged: !behavior.noAck, sourceUnchanged: true, terminationConfirmed: !behavior.runtimeUnknown }; } };
    };
    return { rootDir, manifest, binding, files, seen, service: createBrowserScenarioService({ startRuntime, launchBrowser }) };
  }
  const run = f => f.service({ rootDir: f.rootDir, files: f.files, manifest: f.manifest, binding: f.binding });
  test('trusted mock: complete checks bind both independent runtime snapshots, sessions, source and manifest', async t => {
    const f = await fixture(t), report = await run(f);
    assert.equal(report.status, 'passed', JSON.stringify(report)); assert.deepEqual(report.binding, f.binding); assert.equal(report.manifestHash, f.manifest.manifestHash); assert.equal(report.sourceHash, f.binding.sourceHash);
    assert.deepEqual(report.checks.map(item => item.id), browserScenarioChecks(f.manifest.browser).map(item => item.id)); assert.ok(report.checks.every(item => item.passed)); assert.equal(report.coverage, 'structural_only');
    assert.equal(f.seen.runtimes.length, 2); assert.notEqual(f.seen.runtimes[0].workspace, f.seen.runtimes[1].workspace); assert.equal(f.seen.contexts.length, 4); assert.ok(f.seen.worlds > 0);
    assert.equal(report.terminationConfirmed, true); assert.equal(report.browser.closed, true); assert.equal(f.seen.closed, 1); assert.equal(f.seen.stops, 2);
  });
  for (const duplicate of [null, 'task-card', 'drop-zone']) test(`trusted mock checks drag locator uniqueness (${duplicate ?? 'both exact'})`, async t => {
    const f = await fixture(t, {
      modifyScenario: scenario => Object.assign(scenario, dragDefinition()),
      onInspect: ({ context, testId }) => {
        if (duplicate && testId === duplicate) return { count: 2 };
        if (testId === 'message') return { text: context.message || 'waiting' };
      },
    });
    const report = await run(f);
    assert.equal(report.status, duplicate ? 'failed' : 'passed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    assert.equal(f.seen.actions.length, duplicate ? 0 : 2);
    for (const action of f.seen.actions) {
      assert.deepEqual({ op: action.op, testId: action.testId, targetTestId: action.targetTestId }, { op: 'drag', testId: 'task-card', targetTestId: 'drop-zone' });
      assert.ok(action.timeout > 0 && action.timeout <= 100);
    }
    for (const view of ['DESKTOP', 'MOBILE']) {
      assert.equal(report.checks.find(check => check.id === `BROWSER-${view}-move`).passed, !duplicate);
      assert.equal(report.checks.find(check => check.id === `BROWSER-${view}-after`).passed, !duplicate);
    }
  });
  for (const mode of ['declared', 'legacy', 'wrong-destination', 'client-navigation', 'non-redirect-status', 'external-intermediate']) test(`trusted mock checks the exact approved server redirect (${mode})`, async t => {
    const f = await fixture(t, { modifyScenario: scenario => {
      scenario.steps[0].path = '/tickets';
      if (mode !== 'legacy') scenario.steps[0].expectedPath = '/login';
    }, onGoto: ({ page, target }) => {
      if (!target.endsWith('/tickets')) return;
      const responseOf = (url, status, from = null) => {
        const request = { url: () => url, redirectedFrom: () => from?.request() ?? null, response: async () => response };
        const response = { url: () => url, status: () => status, request: () => request };
        return response;
      };
      const initial = responseOf(target, mode === 'non-redirect-status' ? 200 : 302);
      const prior = mode === 'client-navigation' ? null : mode === 'external-intermediate' ? responseOf('http://blocked.invalid/private', 307, initial) : initial;
      page.current = new URL(mode === 'wrong-destination' ? '/other' : '/login', target).href;
      return responseOf(page.current, 200, prior);
    } });
    const report = await run(f);
    assert.equal(report.status, mode === 'declared' ? 'passed' : 'failed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    for (const view of ['DESKTOP', 'MOBILE']) assert.equal(report.checks.find(check => check.id === `BROWSER-${view}-home`).passed, mode === 'declared');
    assert.doesNotMatch(JSON.stringify(report), /blocked\.invalid|\/private/u);
  });
  for (const behavior of [{ wrongText: true }, { duplicate: true }, { overflow: true }, { runtimeExit: 1 }, { noAck: true }, { browserExit: 1 }, { changeSource: true }]) test(`trusted mock rejects failing actions or shutdown ${JSON.stringify(behavior)}`, async t => {
    const f = await fixture(t, behavior), report = await run(f); assert.equal(report.status, 'failed'); assert.ok(report.checks.some(item => !item.passed)); assert.equal(report.terminationConfirmed, true);
  });
  for (const behavior of [{ runtimeUnknown: true }, { browserUnknown: true }]) test(`trusted mock preserves unconfirmed stop ${JSON.stringify(behavior)}`, async t => {
    const f = await fixture(t, behavior), report = await run(f); assert.equal(report.status, 'reconciliation_required'); assert.equal(report.terminationConfirmed, false);
  });
  for (const behavior of [{ runtimeUnknown: true }, { stopThrows: true }]) test(`unknown runtime stop preserves PID and forbids the next viewport ${JSON.stringify(behavior)}`, async t => {
    const f = await fixture(t, behavior), report = await run(f);
    assert.equal(report.status, 'reconciliation_required'); assert.equal(report.terminationConfirmed, false);
    assert.equal(f.seen.runtimes.length, 1); assert.ok(report.processes.some(item => item.kind === 'runtime' && item.pid === 51 && item.terminationConfirmed === false));
    assert.doesNotMatch(JSON.stringify(report), /private stop failure/u);
  });
  test('trusted mock forbids public adapters, forged manifests and mismatched policies before resource allocation', async t => {
    const f = await fixture(t);
    for (const raw of [{ rootDir: f.rootDir, files, manifest: {}, binding: f.binding }, { rootDir: f.rootDir, files, manifest: f.manifest, binding: { ...f.binding, browserPolicyHash: 'f'.repeat(64) } }, { rootDir: f.rootDir, files, manifest: f.manifest, binding: { ...f.binding, sourceHash: 'f'.repeat(64) } }, { rootDir: f.rootDir, files, manifest: f.manifest, binding: f.binding, expected: true }, { runtimeFactory: () => {} }]) assert.notEqual((await f.service(raw)).status, 'passed');
    assert.equal(f.seen.launched, 0); assert.equal(f.seen.runtimes.length, 0);
    assert.notEqual((await runBrowserScenarios({ runtimeFactory: () => {} })).status, 'passed');
  });
  test('trusted mock rechecks approval after browser-close callbacks before final publication', async t => {
    const f = await fixture(t, { onClose: manifest => revoked.add(manifest) }), report = await run(f);
    assert.equal(report.status, 'failed'); assert.equal(report.checks.at(-1).passed, false); assert.equal(report.terminationConfirmed, true);
  });
  test('trusted mock waits within the declared action budget for asynchronous UI state', async t => {
    const f = await fixture(t, { delayedSubmit: true }), report = await run(f); assert.equal(report.status, 'passed');
  });
  const staleObservation = 'cdpSession.send: Protocol error (Runtime.callFunctionOn): Cannot find context with specified id';
  test('the first same-origin document observation can lose its context without repeating the click', async t => {
    const f = await fixture(t, { actionTimeoutMs: 250, onInspect: ({ context, testId }) => {
      if (testId !== 'message' || context.replaced) return;
      context.replaced = true;
      context.page.current = new URL('/after-submit', context.page.current).href;
      throw new Error(staleObservation);
    } });
    const report = await run(f);
    assert.equal(report.status, 'passed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    assert.equal(f.seen.actions.filter(action => action.op === 'click').length, 2);
    assert.equal(f.seen.contexts.filter(context => context.replaced).length, 2);
  });
  test('browser context recovery leaves closed pages, other origins, and other CDP errors failed', async t => {
    for (const failure of ['closed', 'origin', 'unexpected', 'different-protocol']) {
      let observations = 0;
      const f = await fixture(t, { actionTimeoutMs: 250, onInspect: ({ context, testId, pageHandlers }) => {
        if (testId !== 'message') return;
        observations++;
        if (failure === 'closed') context.closed = true;
        if (failure === 'origin') context.page.current = 'http://blocked.invalid/';
        if (failure === 'unexpected') pageHandlers.get('framenavigated')({ url: () => 'http://blocked.invalid/' });
        if (observations > 2) assert.fail('Failed observations may not repeat');
        throw new Error(failure === 'different-protocol' ? staleObservation.replace('Runtime.callFunctionOn', 'Page.getFrameTree') : staleObservation);
      } });
      assert.equal((await run(f)).status, 'failed', failure);
      assert.equal(observations, 2, failure);
    }
  });
  test('repeated stale browser contexts cannot exceed the original action deadline', async t => {
    let observations = 0;
    const actionTimeoutMs = 120;
    const f = await fixture(t, { actionTimeoutMs, onInspect: ({ testId }) => {
      if (testId === 'message') {
        observations++;
        throw new Error(staleObservation);
      }
    } });
    const report = await run(f);
    assert.equal(report.status, 'failed');
    assert.equal(report.terminationConfirmed, true);
    assert.ok(observations > 2 && observations <= 2 * Math.ceil(actionTimeoutMs / 25) + 2);
    assert.equal(f.seen.actions.filter(action => action.op === 'click').length, 2);
  });
  test('trusted mock exact drag text permits one repeated card and keeps native selection within the action budget', async t => {
    const f = await fixture(t, { modifyScenario: scenario => {
      Object.assign(scenario, dragDefinition()); scenario.steps[2].sourceText = 'Task [A]';
      scenario.steps.push({ id: 'choose', session: 'writer', requirementIds: ['R1'], op: 'select', testId: 'priority', value: 'high' },
        { id: 'fits', session: 'writer', requirementIds: ['R1'], op: 'fitsViewport', testId: 'board' });
    }, onInspect: ({ context, testId, sourceText }) => {
      if (testId === 'task-card') return { count: sourceText === 'Task [A]' ? 1 : 2, visible: true, withinTarget: context.message === 'dropped' };
      if (testId === 'message' && !context.message) return { text: 'waiting' };
    } });
    const report = await run(f);
    assert.equal(report.status, 'passed', JSON.stringify(report));
    for (const action of f.seen.actions.filter(x => x.op === 'drag')) {
      assert.equal(action.label, 'Task [A]'); assert.equal(action.exact, true); assert.equal(action.visible, true); assert.equal(action.self, true);
    }
    assert.equal(f.seen.actions.filter(x => x.op === 'select' && x.value === 'high' && x.timeout <= 100).length, 2);
  });
  test('trusted mock duplicate exact drag text dispatches no action', async t => {
    const f = await fixture(t, { modifyScenario: scenario => { Object.assign(scenario, dragDefinition()); scenario.steps[2].sourceText = 'Task [A]'; },
      onInspect: ({ testId, sourceText }) => testId === 'task-card' && sourceText === 'Task [A]' ? { count: 2, visible: false } : {} });
    assert.equal((await run(f)).status, 'failed');
    assert.deepEqual(f.seen.actions, []);
  });
  test('trusted mock rejects drag if the pointer no longer hits the approved source', async t => {
    const f = await fixture(t, { wrongDragHit: true, modifyScenario: scenario => Object.assign(scenario, dragDefinition()),
      onInspect: ({ testId }) => testId === 'message' ? { text: 'waiting' } : {} });
    const report = await run(f);
    assert.equal(report.status, 'failed');
    assert.equal(report.checks.find(item => item.id === 'BROWSER-DESKTOP-before').passed, true);
    assert.equal(report.checks.find(item => item.id === 'BROWSER-DESKTOP-move').passed, false);
    assert.equal(f.seen.dragPresses, 0);
    assert.deepEqual(f.seen.actions, []);
  });
  test('containsItem rejects matches outside the container, hidden targets, and ambiguous cards', async t => {
    for (const problem of [{ withinTarget: false }, { targetVisible: false }, { count: 2 }]) {
      const f = await fixture(t, { actionTimeoutMs: 120, modifyScenario: scenario => {
        scenario.sessions = ['reader'];
        scenario.steps = [scenario.steps[0], { id: 'in-column', session: 'reader', requirementIds: ['R1'], op: 'containsItem',
          testId: 'drop-zone', itemTestId: 'task-card', value: 'Task [A]' }];
      }, onInspect: ({ context, testId, sourceText, targetTestId }) => {
        if (testId !== 'task-card') return {};
        assert.equal(targetTestId, 'drop-zone'); assert.equal(sourceText, 'Task [A]');
        return { count: 1, visible: true, targetCount: 1, targetVisible: true, withinTarget: true,
          ...(context.options.viewport.width === 390 ? problem : {}) };
      } });
      const report = await run(f);
      assert.equal(report.status, 'failed');
      assert.equal(report.checks.find(check => check.id === 'BROWSER-DESKTOP-in-column').passed, true);
      const mobile = report.checks.find(check => check.id === 'BROWSER-MOBILE-in-column');
      assert.equal(mobile.passed, false);
      assert.notEqual(mobile.actual, '未执行，未获得通过结论');
      assert.deepEqual(f.seen.actions, []);
    }
  });
  test('itemOrder rejects reversed or missing cards, unexpected extra cards, and ambiguous targets', async t => {
    for (const problem of [{ values: ['Task B', 'Task A'] }, { count: 1 }, { count: 3 }, { targetCount: 2 }]) {
      const f = await fixture(t, { actionTimeoutMs: 110, modifyScenario: scenario => {
        scenario.sessions = ['reader'];
        scenario.steps = [scenario.steps[0], { id: 'order', session: 'reader', requirementIds: ['R1'], op: 'itemOrder',
          testId: 'drop-zone', itemTestId: 'task-card', values: ['Task A', 'Task B'] }];
      }, onInspect: ({ context, testId, targetTestId, expectedOrder }) => {
        if (testId !== 'task-card') return {};
        assert.equal(targetTestId, 'drop-zone'); assert.deepEqual(expectedOrder, ['Task A', 'Task B']);
        return { count: 2, targetCount: 1, targetVisible: true, values: ['Task A', 'Task B'],
          ...(context.options.viewport.width === 390 ? problem : {}) };
      } });
      const report = await run(f);
      assert.equal(report.status, 'failed');
      assert.equal(report.checks.find(check => check.id === 'BROWSER-DESKTOP-order').passed, true);
      const mobile = report.checks.find(check => check.id === 'BROWSER-MOBILE-order');
      assert.equal(mobile.passed, false);
      assert.notEqual(mobile.actual, '未执行，未获得通过结论');
      assert.deepEqual(f.seen.actions, []);
    }
  });
  test('viewport fit rejects an overflowing or hidden element even if page width is valid', async t => {
    for (const problem of [{ right: 450 }, { visible: false }]) {
      const f = await fixture(t, { actionTimeoutMs: 70, modifyScenario: scenario => {
        scenario.steps = [scenario.steps[0], { id: 'fits', session: 'reader', requirementIds: ['R1'], op: 'fitsViewport', testId: 'board' }, scenario.steps[1]];
      }, onInspect: ({ context, testId }) => testId === 'board' && context.options.viewport.width === 390 ? problem : {} });
      const report = await run(f);
      assert.equal(report.status, 'failed');
      assert.equal(report.checks.find(x => x.id === 'BROWSER-DESKTOP-fits').passed, true);
      assert.equal(report.checks.find(x => x.id === 'BROWSER-MOBILE-fits').passed, false);
      assert.equal(report.terminationConfirmed, true);
    }
  });
  test('trusted mock fill and click wait for a unique visible control and give the operation only the remaining action budget', async t => {
    const f = await fixture(t, { actionTimeoutMs: 300, onInspect: ({ context, testId }) => {
      if (!['name','submit'].includes(testId)) return;
      context.probes ??= new Map(); const count = (context.probes.get(testId) ?? 0) + 1; context.probes.set(testId, count);
      return count === 1 ? { count: 0, visible: false } : count === 2 ? { visible: false } : {};
    } }), report = await run(f);
    assert.equal(report.status, 'passed'); assert.equal(f.seen.actions.length, 4); assert(f.seen.actions.every(a => a.timeout > 0 && a.timeout < 280));
  });
  test('trusted mock never-ready and duplicate hidden targets never dispatch fill or click', async t => {
    for (const duplicate of [false,true]) {
      const f = await fixture(t, { actionTimeoutMs: 60, onInspect: ({ testId }) => testId === 'name' ? { count: duplicate ? 2 : 1, visible: false } : {} }), report = await run(f);
      assert.equal(report.status, 'failed'); assert.equal(report.terminationConfirmed, true); assert.equal(f.seen.actions.length, 0);
      if (duplicate) assert.equal(f.seen.inspections.filter(i => i.testId === 'name').length, 2, 'duplicates fail on the first probe in each viewport');
    }
  });
  test('trusted mock blocked readonly observation is bounded by the same action deadline', async t => {
    const f = await fixture(t, { actionTimeoutMs: 60, onInspect: ({ testId }) => testId === 'name' ? new Promise(() => {}) : {} }), started = performance.now(), report = await run(f);
    assert.equal(report.status, 'failed'); assert.equal(report.terminationConfirmed, true); assert.equal(f.seen.actions.length, 0); assert(performance.now() - started < 2000);
  });
  test('trusted mock readiness wait and operation cannot each consume a fresh full action budget', async t => {
    const f = await fixture(t, { actionTimeoutMs: 140, onInspect: async ({ context, testId }) => {
      if (testId === 'name' && !context.probed) { context.probed = true; await new Promise(resolve => setTimeout(resolve, 35)); return { visible: false }; }
    }, onFill: async ({ timeout }) => { await new Promise(resolve => setTimeout(resolve, timeout + 25)); } }), report = await run(f);
    assert.equal(report.status, 'failed'); assert.equal(report.terminationConfirmed, true); assert.equal(f.seen.actions.length, 2); assert(f.seen.actions.every(a => a.op === 'fill' && a.timeout > 0 && a.timeout < 110));
    assert.equal(report.checks.find(c => c.id === 'BROWSER-DESKTOP-input').passed, false);
  });
  test('trusted mock cancellation, revoked approval and console guard during readiness cannot dispatch actions', async t => {
    for (const kind of ['cancel','revoke','console']) {
      const controller = new AbortController(), f = await fixture(t, { onInspect: ({ testId, manifest, pageHandlers }) => {
        if (testId !== 'name') return;
        if (kind === 'cancel') controller.abort();
        if (kind === 'revoke') revoked.add(manifest);
        if (kind === 'console') pageHandlers.get('console')({ text: () => 'SECRET-console-url-query-business-stack', type: () => 'error' });
        return { visible: false };
      } }), report = await f.service({ rootDir: f.rootDir, files: f.files, manifest: f.manifest, binding: f.binding, signal: controller.signal });
      assert.equal(report.status, kind === 'cancel' ? 'cancelled' : 'failed'); assert.equal(report.terminationConfirmed, true); assert.equal(f.seen.actions.length, 0);
      assert.equal(JSON.stringify(report).includes('SECRET-'), false);
      if (kind === 'console') assert.deepEqual(JSON.parse(report.checks.find(c => c.id === 'BROWSER-DESKTOP-input').actual).guardFailures, { console_error: 1 });
    }
  });
  test('trusted mock total budget still terminates a longer declared action readiness wait', async t => {
    const f = await fixture(t, { actionTimeoutMs: 1000, onInspect: ({ testId }) => testId === 'name' ? { visible: false } : {} }), report = await f.service({ rootDir: f.rootDir, files: f.files, manifest: f.manifest, binding: f.binding, timeoutMs: 200 });
    assert.equal(report.status, 'timed_out'); assert.equal(report.terminationConfirmed, true); assert.equal(f.seen.actions.length, 0);
  });
  test('trusted mock guard diagnostics expose only fixed codes and bounded counts, never messages or URLs', async t => {
    for (const [event,code] of [['console','console_error'],['pageerror','page_error'],['dialog','dialog'],['download','download'],['framenavigated','navigation']]) {
      const f = await fixture(t, { onInspect: ({ testId, pageHandlers }) => {
        if (testId !== 'name') return;
        const privateText = 'SECRET-business-path-query-stack', value = event === 'console' ? { text:()=>privateText,type:()=> 'error' } : event === 'pageerror' ? { message:privateText } : event === 'framenavigated' ? { url:()=> 'https://external.invalid/'+privateText } : { dismiss:async()=>{},cancel:async()=>{} };
        pageHandlers.get(event)(value); return { visible:false };
      } }), report = await run(f);
      assert.equal(report.status,'failed'); assert.equal(JSON.stringify(report).includes('SECRET-'),false);
      assert.deepEqual(JSON.parse(report.checks.find(c=>c.id==='BROWSER-DESKTOP-input').actual).guardFailures,{[code]:1}); assert.equal(f.seen.actions.length,0);
    }
  });
  test('trusted mock diagnostic flood is a failure with bounded shutdown rather than user cancellation', async t => {
    const f = await fixture(t, { onGoto: ({ pageHandlers }) => { for (let index = 0; index < 300; index++) pageHandlers.get('console')({ text: () => 'diagnostic', type: () => 'log' }); } });
    const report = await run(f); assert.equal(report.status, 'failed'); assert.equal(report.terminationConfirmed, true); assert.equal(report.checks.at(-1).passed, false);
  });
  test('trusted mock blocks external routes, websocket, unexpected console and download events', async t => {
    for (const kind of ['request', 'websocket', 'console', 'download']) {
      const f = await fixture(t, { onGoto: async ({ context, pageHandlers }) => {
        if (kind === 'request') await context.routeHandler({ request: () => ({ url: () => 'https://external.invalid/' }), abort: async () => {} });
        if (kind === 'websocket') await context.socketHandler({ close: async () => {} });
        if (kind === 'console') pageHandlers.get('console')({ text: () => 'private candidate details', type: () => 'error' });
        if (kind === 'download') pageHandlers.get('download')({ cancel: async () => {} });
      } });
      const report = await run(f); assert.equal(report.status, 'failed'); assert.ok(report.checks.some(item => !item.passed)); assert.equal(JSON.stringify(report).includes('private candidate details'), false);
    }
  });
  test('trusted mock cancellation before launch and during a blocked action cannot pass', async t => {
    const controller = new AbortController(); controller.abort(); const f = await fixture(t);
    const before = await f.service({ rootDir: f.rootDir, manifest: f.manifest, binding: f.binding, files, signal: controller.signal }); assert.equal(before.status, 'cancelled'); assert.equal(f.seen.launched, 0);
    const during = new AbortController(); const g = await fixture(t, { onFill: async () => { during.abort(); await new Promise(() => {}); } });
    const report = await g.service({ rootDir: g.rootDir, manifest: g.manifest, binding: g.binding, files, signal: during.signal }); assert.equal(report.status, 'cancelled'); assert.equal(report.terminationConfirmed, true);
  });
  test('trusted mock late uncooperative runtime is stopped and cannot replace a returned unknown result', async t => {
    let release, entered; const held = new Promise(done => { release = done; }), ready = new Promise(done => { entered = done; });
    const f = await fixture(t, { holdRuntime: held, onRuntime: entered }), controller = new AbortController();
    const pending = f.service({ rootDir: f.rootDir, manifest: f.manifest, binding: f.binding, files, signal: controller.signal }); await ready; controller.abort(); const report = await pending;
    assert.equal(report.status, 'reconciliation_required'); const serialized = JSON.stringify(report);
    release(); await new Promise(done => setTimeout(done, 20)); assert.equal(JSON.stringify(report), serialized); assert.equal(f.seen.stops, 1);
  });
}

test('ordinal card clicks bind an exact matching count and reject partial, unscoped or out-of-range coordinates',()=>{
 const raw=definition();raw.steps[5]={...raw.steps[5],itemTestId:'row',sourceText:'苹果',itemIndex:1,expectedItemCount:2};
 const result=normalizeBrowserScenario(raw,['R1']);assert.deepEqual(browserScenarioChecks(result).find(check=>check.id==='BROWSER-DESKTOP-click').expected,{control:'submit',item:'row',label:'苹果',itemIndex:1,expectedItemCount:2});
 for(const change of[{itemIndex:-1},{itemIndex:2},{itemIndex:0.5},{itemIndex:100,expectedItemCount:101},{expectedItemCount:0},{expectedItemCount:1001},{sourceText:undefined},{itemIndex:undefined},{expectedItemCount:undefined}]){const bad=structuredClone(raw);Object.assign(bad.steps[5],change);assert.throws(()=>normalizeBrowserScenario(bad,['R1']));}
 const unscoped=structuredClone(raw);delete unscoped.steps[5].itemTestId;delete unscoped.steps[5].sourceText;assert.throws(()=>normalizeBrowserScenario(unscoped,['R1']));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startBenchmarkSite, startStaticWebRuntime } from '../lib/runtime/static-web-runtime.mjs';
import { WEB_CSP } from '../lib/runtime/web-protocol.mjs';
import { parseOptions, runBenchmark } from '../scripts/benchmark-webtest.mjs';
import { readSample, validateAsset, checkedFiles } from '../scripts/webtestbench/dataset.mjs';
import { evaluate, predictions, renderResults, matchIntents } from '../scripts/webtestbench/report.mjs';
import { planBlackBox } from '../lib/agentic/acceptance/playwright-direct.mjs';

const sample = {
  index: 'WebTestBench_0049', instruction: 'Implement a reservation calendar.',
  checklist: [
    { id: 1, content: 'Hidden criterion', pass: false, bug: 'Secret bug description' },
    { id: 2, content: 'Submit', pass: true },
    { id: 3, content: 'Cancel', pass: false },
  ],
};

test('WebTestBench defaults to non-billable smoke and rejects unsafe or ambiguous selections', () => {
  assert.equal(parseOptions(['--case', '0049']).live, false);
  for (const argv of [['--case', '../0049'], ['--case', '0'], ['--case', '0101'], ['--judge'], ['--live', '--smoke']]) {
    assert.throws(() => parseOptions(argv));
  }
  assert.equal(typeof runBenchmark, 'function');
  assert.throws(() => readSample([sample], '0040'));
  assert.throws(() => validateAsset(Buffer.from('corrupted'), 'abcd'));
  assert.throws(() => checkedFiles({ 'WebTestBench_0049/src/../../file': Buffer.alloc(2) }, sample.index));
});

test('WebTestBench planner and generator only receive instruction and live page, never gold or source', async () => {
  const { instruction } = readSample([sample], '0049');
  const calls = [];
  const chat = async ({ purpose, messages }) => {
    calls.push(JSON.stringify(messages));
    if (purpose === 'playwright_planner') return { content: '{"tests":[{"name":"Can reserve"}]}' };
    return { content: 'import { test, expect } from "./fixtures.mjs";\ntest("Can reserve", async ({ page }) => { await expect(page.getByText("Book")).toBeVisible(); });' };
  };
  const plan = await planBlackBox({ requirements: instruction, dom: 'Book button', chat });
  assert.equal(plan.scenarios.length, 1);
  assert.match(plan.code, /getByText/);
  assert.equal(calls.length, 2);
  for (const prompt of calls) {
    assert.match(prompt, /reservation calendar/);
    assert.match(prompt, /Book button/);
    assert.doesNotMatch(prompt, /Hidden criterion|Secret bug|WebTestBench_0049|## Frontend UI Source/);
  }
});

test('WebTestBench separates skipped, setup failures and empty assertions from product failures', () => {
  const scenarios = ['Add', 'Conflict', 'Timeout', 'Skipped', 'Missing'].map(name => ({ name }));
  const cases = scenarios.slice(0, 4).map(({ name }, i) => ({
    title: name, name: name + ' (desktop)', caseId: 'case-' + (i + 1), passed: i === 0,
    skipped: i === 3, assertions: i < 2 ? 1 : 0, pageChecked: true,
  }));
  const rows = predictions(scenarios, { cases, failures: [
    { name: cases[1].name, message: 'Error: expect(received).toEqual(expected)' },
    { name: cases[2].name, message: 'TimeoutError: locator.click' },
  ] });
  assert.deepEqual(rows.map(row => row.status), ['pass', 'fail', 'unknown', 'unknown', 'unknown']);
  assert.equal(renderResults(rows), '- [x] case-1: Add\n- [ ] case-2: Conflict\n');
});

test('WebTestBench aggregates by unique gold ID, unmatched bugs stay missed and unmapped alerts are visible', () => {
  const rows = ['fail', 'fail', 'fail', 'unknown', 'fail'].map((status, i) => ({ id: 'case-' + (i + 1), status }));
  const links = { 'case-1': 1, 'case-2': 1, 'case-3': 2, 'case-4': 3, 'case-5': null };
  const score = evaluate(sample.checklist, rows, links);
  assert.deepEqual([score.tp, score.fp, score.fn, score.coverage, score.recall, score.precision, score.f1],
    [1, 1, 1, 2 / 3, 0.5, 0.5, 0.5]);
  assert.deepEqual(score.unmatchedAlerts, ['case-5']);
  assert.throws(() => evaluate(sample.checklist, rows, { ...links, 'case-1': 9 }));
  assert.throws(() => evaluate(sample.checklist, rows, {}));
});

test('WebTestBench scoring never gives the semantic matcher gold outcomes or predicted verdicts', async () => {
  const rows = [{ id: 'case-1', name: 'Duplicate', status: 'fail' }, { id: 'case-2', name: 'Timeout', status: 'unknown' }];
  const links = await matchIntents(async ({ messages }) => {
    const payload = JSON.parse(messages[1].content);
    assert.deepEqual(payload.predicted, [{ id: 'case-1', name: 'Duplicate' }]);
    assert.deepEqual(payload.reference, sample.checklist.map(({ id, content }) => ({ id, content })));
    return { content: '{"case-1":1}' };
  }, rows, sample.checklist);
  assert.equal(links['case-1'], 1);
  assert.equal(evaluate(sample.checklist, rows, links).recall, 0.5);
});

test('WebTestBench keeps production CSP intact and serves samples on a distinct loopback port', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'wtb-site-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(path.join(workspace, 'index.html'), '<h1>sample</h1>');
  const normal = await startStaticWebRuntime({ workspace, staticDir: '.' });
  const benchmark = await startBenchmarkSite(workspace);
  try {
    assert.notEqual(normal.url, benchmark.url);
    const csp = async rt => (await fetch(rt.url)).headers.get('content-security-policy');
    assert.equal(await csp(normal), WEB_CSP);
    assert.equal(await csp(benchmark), WEB_CSP.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"));
  } finally {
    await Promise.all([normal.stop(), benchmark.stop()]);
  }
});

test('WebTestBench offline cache miss records zero usage, preserves old runs and cleans scratch', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wtb-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = parseOptions(['--case', '0049', '--offline', '--root', root]);
  await assert.rejects(runBenchmark(options), /缓存缺失/);
  await assert.rejects(runBenchmark(options), /缓存缺失/);
  assert.deepEqual(await readdir(path.join(root, 'work')), []);
  const runs = await readdir(path.join(root, 'outputs'));
  assert.equal(runs.length, 2);
  const report = JSON.parse(await readFile(path.join(root, 'outputs', runs[0], sample.index, 'report.json'), 'utf8'));
  assert.equal(report.usage.calls, 0);
  assert.equal(report.status, 'error');
});

test('WebTestBench rejects untrusted generated JS and does not award mismatched test titles', async () => {
  const chat = async ({ purpose }) => purpose === 'playwright_planner'
    ? { content: '{"tests":[{"name":"View"}]}' }
    : { content: 'import {test,expect} from "./fixtures.mjs"; test("View",async({page})=>{console.log(process.env);});' };
  await assert.rejects(planBlackBox({ requirements: 'View', dom: 'Home', chat }), /Forbidden host access/);
  const rows = predictions([{ name: 'View' }], { cases: [{
    caseId: 'case-1', assertions: 1, pageChecked: true, passed: true, title: 'View', playwrightTitle: 'Other',
  }], failures: [] });
  assert.equal(rows[0].status, 'unknown');
  assert.equal(renderResults(rows), '');
});

test('WebTestBench supports explicitly selected parallel Astra cases with isolated account routing', async () => {
  const { codexConfig } = await import('../scripts/benchmark-webtest.mjs');
  const opts = parseOptions(['--case', '0049,0040,0042', '--parallel', '3', '--live', '--codex', '--judge']);
  assert.deepEqual(opts.ids, ['0049', '0040', '0042']);
  assert.equal(opts.parallel, 3);
  const config = await codexConfig(opts, { CODEX_APP_RUNTIME_CLI_PATH: process.execPath, LLM_API_KEY: 'ignored' },
    async exe => exe === process.execPath);
  assert.equal(config.model, 'gpt-6.3-astra');
  assert.equal(config.apiKey, '');
  assert.equal(config.baseUrl, 'https://codex.taskflow.invalid');
  await assert.rejects(codexConfig(opts, {}, async () => false), /Codex/);
  for (const args of [['--codex'], ['--case', '0049,0049'], ['--case', '0040,0049', '--dist', '.'],
    ['--case', '0040,0000'], ['--parallel', '0'], ['--parallel', '2.5'], ['--live', '--model', 'ignored']]) {
    assert.throws(() => parseOptions(args));
  }
});

test('WebTestBench keeps sibling runs and respects parallelism when one fails', async () => {
  const { runBatch } = await import('../scripts/benchmark-webtest.mjs');
  const opts = parseOptions(['--case', '0049,0040,0042', '--parallel', '2']);
  let active = 0, peak = 0;
  const ids = [];
  const results = await runBatch(opts, new AbortController().signal, async ({ id }) => {
    ids.push(id);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (id === '0040') throw new Error('fixture');
    return { status: 'completed' };
  });
  assert.equal(peak, 2);
  assert.deepEqual(ids, opts.ids);
  assert.deepEqual(results.map(r => r.status), ['completed', 'error', 'completed']);
  assert.equal(results[1].error, 'fixture');
});

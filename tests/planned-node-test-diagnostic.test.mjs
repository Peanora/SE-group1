import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { diagnosePlannedNodeTests } from '../lib/planned-node-test-diagnostic.mjs';
import { createWindowsSandbox } from '../lib/windows-sandbox.mjs';
import { minimalEnv, runProcess } from '../lib/managed-process.mjs';

const artifact = { kind: 'node-tests', paths: ['tests/core.test.mjs', 'tests/missing-report.test.mjs'] };
const files = [
  { path: 'tests/core.test.mjs', content: "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('visible only to the fixture', () => {\n  assert.equal(1, 2, 'private assertion text');\n});\n" },
  { path: 'tests/ignored.test.mjs', content: "throw new Error('This file is outside the approved checklist');\n" },
  { path: 'tests/missing-report.test.mjs', content: "throw new Error('private module load error');\n" },
];

async function fixture(t) {
  const temp = path.resolve(os.tmpdir());
  const prefix = 'planned-node-test-probe-';
  const workspace = await mkdtemp(path.join(temp, prefix));
  t.after(async () => {
    assert.equal(path.dirname(workspace), temp);
    assert.ok(path.basename(workspace).startsWith(prefix));
    await rm(workspace, { recursive: true, force: true });
  });
  return { artifact, files, workspace };
}

function failedReport(overrides = {}) {
  return {
    exitCode: 1, stopReason: null, truncated: false, terminationConfirmed: true,
    stdout: JSON.stringify({ success: false, reports: ['tests/core.test.mjs'], diagnostics: [
      { file: 'tests/core.test.mjs', reason: 'assertion_failed', line: 4, caseLine: 3, detail: 'private Stack' },
      { file: 'tests/ignored.test.mjs', reason: 'test_file_failed', line: 1 },
      { file: 'tests/missing-report.test.mjs', reason: 'test_file_failed', line: 10000, caseLine: 1 },
    ] }),
    ...overrides,
  };
}

test('repair diagnostics expose only approved file identifiers and bounded line hints', async t => {
  const input = await fixture(t);
  const result = await diagnosePlannedNodeTests({ ...input, timeoutMs: 10000, sandbox: {
    preflight: async () => {},
    async run({ runnerFile, workspace, input: selected, timeoutMs, maxOutputBytes }) {
      assert.ok(timeoutMs > 0 && timeoutMs <= 10000);
      assert.equal(maxOutputBytes, 64 * 1024);
      assert.equal(runnerFile, path.join(workspace, '.platform', 'runner.cjs'));
      assert.notEqual(workspace, input.workspace);
      assert.deepEqual(JSON.parse(selected), artifact.paths);
      return failedReport();
    },
  } });
  assert.deepEqual(result, { missingReports: ['tests/missing-report.test.mjs'], diagnostics: [
    { file: 'tests/core.test.mjs', reason: 'assertion_failed', line: 4, caseLine: 3 },
    { file: 'tests/missing-report.test.mjs', reason: 'test_file_failed', caseLine: 1 },
  ] });
  assert.deepEqual(await readdir(input.workspace), []);
});

test('native Node test events distinguish missing exceptions and mismatches without leaking values or messages', async t => {
  const input = await fixture(t);
  const file = 'tests/core.test.mjs';
  const content = [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('private-title', () => assert.equal(1, 2, 'private-message'));",
    "test('expected throw', () => assert.throws(() => {}, /private-regexp/));",
    "test('wrong throw', () => assert.throws(() => { throw undefined; }, /private-regexp/));",
    "test('wrong string', () => assert.equal('private-actual', 'private-expected'));",
    "test('wrong value', () => assert.equal(false, null));",
    "test('expected rejection', () => assert.rejects(Promise.resolve(), /private-regexp/));",
  ].join('\n');
  let wireReport;
  const result = await diagnosePlannedNodeTests({ ...input, artifact: { kind: 'node-tests', paths: [file] }, files: [{ path: file, content }],
    sandbox: {
      preflight: async () => {},
      async run({ workspace, runnerFile, ...options }) {
        const command = await runProcess(process.execPath, [runnerFile], { ...options, cwd: workspace, env: minimalEnv() });
        wireReport = command.stdout;
        return command;
      },
    },
  });
  assert.deepEqual(result.missingReports, []);
  assert.deepEqual(result.diagnostics.map(({ file, reason, line, caseLine }) => ({ file, reason, line: line ?? caseLine })), [3, 4, 5, 6, 7, 8]
    .map(line => ({ file, reason: 'assertion_failed', line })));
  assert.deepEqual(result.diagnostics.map(item => item.assertion), [
    { subtype: 'comparison_failed', operator: 'strictEqual', actual: { type: 'number', value: 1 }, expected: { type: 'number', value: 2 } },
    { subtype: 'missing_expected_exception', operator: 'throws', actual: { type: 'undefined' }, expected: { type: 'regexp' } },
    { subtype: 'exception_mismatch', operator: 'throws', actual: { type: 'undefined' }, expected: { type: 'regexp' } },
    { subtype: 'comparison_failed', operator: 'strictEqual', actual: { type: 'string' }, expected: { type: 'string' } },
    { subtype: 'comparison_failed', operator: 'strictEqual', actual: { type: 'boolean', value: false }, expected: { type: 'null', value: null } },
    { subtype: 'missing_expected_rejection', operator: 'rejects', actual: { type: 'undefined' }, expected: { type: 'regexp' } },
  ]);
  assert.doesNotMatch(wireReport, /private-|node-test-diagnostic-|\\\\/u);
  assert.doesNotMatch(JSON.stringify(result), /private-|node-test-diagnostic-|\\\\/u);
});

test('the host independently constrains assertion fields received from the runner', async t => {
  const input = await fixture(t);
  const file = 'tests/core.test.mjs';
  const result = await diagnosePlannedNodeTests({ ...input, sandbox: {
    preflight: async () => {},
    run: async () => failedReport({ stdout: JSON.stringify({ success: false, reports: artifact.paths, diagnostics: [
      { file, reason: 'assertion_failed', line: 4, assertion: { subtype: 'comparison_failed', operator: 'strictEqual',
        actual: { type: 'string', value: 'private-string' }, expected: { type: 'number', value: { extra: 'private-object' } }, extra: 'private-field' } },
      { file, reason: 'assertion_failed', line: 2, assertion: { subtype: 'comparison_failed', operator: 'private-operator' } },
      { file, reason: 'test_file_failed', line: 1, assertion: { subtype: 'comparison_failed', operator: 'strictEqual' } },
    ] }) }),
  } });
  assert.deepEqual(result.diagnostics, [
    { file, reason: 'assertion_failed', line: 4, assertion: { subtype: 'comparison_failed', operator: 'strictEqual',
      actual: { type: 'string' }, expected: { type: 'number' } } },
    { file, reason: 'assertion_failed', line: 2 },
    { file, reason: 'test_file_failed', line: 1 },
  ]);
});

test('diagnostic replay is ignored on cancellation, bad output, incomplete setup or unexpected source changes', async t => {
  const input = await fixture(t);
  let launches = 0;
  const cancelled = new AbortController();
  const diagnose = (command, options = {}) => diagnosePlannedNodeTests({ ...input, ...options, sandbox: {
    preflight: async () => {},
    async run({ workspace }) {
      launches++;
      return command(workspace);
    },
  } });
  assert.equal(await diagnose(() => failedReport(), { files: [files[0]] }), null);
  assert.equal(launches, 0);
  for (const result of [
    failedReport({ exitCode: 0 }),
    failedReport({ stopReason: 'timeout' }),
    failedReport({ truncated: true }),
    failedReport({ stdout: 'not a JSON report' }),
  ]) assert.equal(await diagnose(() => result), null);
  assert.equal(await diagnose(() => {
    cancelled.abort();
    return failedReport();
  }, { signal: cancelled.signal }), null);
  assert.equal(await diagnose(async workspace => {
    await writeFile(path.join(workspace, 'tests', 'core.test.mjs'), 'export {};');
    return failedReport();
  }), null);
  assert.deepEqual(await readdir(input.workspace), []);
});

test('unconfirmed diagnostic termination interrupts the caller and preserves the scratch', async t => {
  const input = await fixture(t);
  for (const failDuringPreflight of [false, true]) {
    const noStop = { terminationConfirmed: false, pid: 42, startedAt: '2026-12-01T00:00:00Z', stopReason: 'timeout', stdout: 'private output' };
    await assert.rejects(diagnosePlannedNodeTests({ ...input, sandbox: {
      preflight: async () => {
        if (failDuringPreflight) throw Object.assign(new Error('private exception'), { result: noStop, reconciliationRequired: true });
      },
      run: async () => noStop,
    } }), fault => {
      assert.equal(fault.reconciliationRequired, true);
      assert.deepEqual(fault.result, { terminationConfirmed: false, pid: 42, startedAt: '2026-12-01T00:00:00.000Z', stopReason: 'timeout' });
      assert.doesNotMatch(fault.message, /private/);
      return true;
    });
  }
  assert.equal((await readdir(input.workspace)).length, 2);
});

test('Windows MXC emits real test failure locations and missing file reports', {
  skip: process.platform !== 'win32' || !process.env.EXECUTION_SANDBOX_EXE,
}, async t => {
  const input = await fixture(t);
  const result = await diagnosePlannedNodeTests({ ...input, sandbox: createWindowsSandbox() });
  assert.deepEqual(result, { missingReports: ['tests/missing-report.test.mjs'], diagnostics: [
    { file: 'tests/core.test.mjs', reason: 'assertion_failed', line: 4, caseLine: 3,
      assertion: { subtype: 'comparison_failed', operator: 'strictEqual', actual: { type: 'number', value: 1 }, expected: { type: 'number', value: 2 } } },
    { file: 'tests/missing-report.test.mjs', reason: 'test_file_failed', caseLine: 1 },
  ] });
  assert.deepEqual(await readdir(input.workspace), []);
});

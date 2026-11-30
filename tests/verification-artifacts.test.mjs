import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv, runProcess } from '../lib/managed-process.mjs';
import { normalizeVerificationArtifact, verificationArtifactPaths, verifyArtifact } from '../lib/verification-artifacts.mjs';

const readme = { kind: 'readme', path: 'README.md' };
const layout = { kind: 'layout', readme: 'README.md', paths: ['src/routes/tasks.mjs', 'src/app.mjs', 'public/index.html', 'README.md'] };
const nodeTests = { kind: 'node-tests', paths: ['tests/core.test.mjs'] };
const readmeText = [
  '# 项目结构',
  '- \x60src/\x60 是应用入口目录。',
  '- \x60src/routes/\x60 处理业务接口。',
  '- \x60public/\x60 存放用户界面。',
  '# 技术选型',
  '前端 HTML、CSS、JavaScript，后端 Node.js 与 SQLite。',
  '# 启动',
  '配置 EXECUTION_SANDBOX_EXE 后，在项目根目录运行命令。',
  '',
  'npm start',
  '',
  '打开终端输出的访问地址。',
].join('\n');
const files = [
  { path: 'README.md', content: readmeText },
  { path: 'src/app.mjs', content: 'export const value = 3;\n' },
  { path: 'src/routes/tasks.mjs', content: 'export const routes = [];\n' },
  { path: 'public/index.html', content: '<main>Board</main>\n' },
];
const normalTest = "import test from 'node:test'; import assert from 'node:assert/strict'; import { value } from '../src/app.mjs'; test('project module',()=>assert.equal(value,3));\n";

test('artifact definitions only admit exact bounded project file descriptors', () => {
  const normalized = normalizeVerificationArtifact(layout);
  assert.deepEqual(normalized.paths, ['README.md', 'public/index.html', 'src/app.mjs', 'src/routes/tasks.mjs']);
  assert.deepEqual(verificationArtifactPaths(normalized), normalized.paths);
  assert.deepEqual(verificationArtifactPaths(normalizeVerificationArtifact(readme)), ['README.md']);
  assert.deepEqual(verificationArtifactPaths(normalizeVerificationArtifact(nodeTests)), ['tests/core.test.mjs']);
  for (const invalid of [
    { ...layout, paths: ['README.md'] },
    { ...layout, paths: ['src/../../outside.mjs'] },
    { ...layout, paths: ['src/a.mjs', 'src/A.mjs'] },
    { ...layout, readme: 'docs/README.md' },
    { ...nodeTests, paths: ['tests/*.test.mjs'] },
    { ...nodeTests, paths: ['tests/core.test.mjs', 'src/app.mjs'] },
    { ...nodeTests, paths: ['tests/fixtures/core.test.mjs'] },
    { ...nodeTests, args: ['--eval'] },
    { ...readme, path: '../README.md' },
  ]) assert.throws(() => normalizeVerificationArtifact(invalid), { code: 'invalid_contract' });
  let accessed = false;
  const accessor = Object.defineProperty({}, 'kind', { enumerable: true, get() { accessed = true; return 'readme'; } });
  assert.throws(() => normalizeVerificationArtifact(accessor), { code: 'invalid_contract' });
  assert.equal(accessed, false);
});

test('layout checks confirmed file paths and truthful documented directories on the same snapshot', async () => {
  const checked = await verifyArtifact({ artifact: layout, files });
  assert.deepEqual(checked, { passed: true, actual: { missingPaths: [], undocumentedPaths: [], invalidReferenceCount: 0 } });
  const missing = await verifyArtifact({ artifact: layout, files: files.filter(file => file.path !== 'src/routes/tasks.mjs') });
  assert.equal(missing.passed, false);
  assert.deepEqual(missing.actual.missingPaths, ['src/routes/tasks.mjs']);
  const misleading = files.map(file => file.path === 'README.md' ? { ...file, content: file.content + '\nSee \x60src/other.mjs\x60.\n' } : file);
  const mismatch = await verifyArtifact({ artifact: layout, files: misleading });
  assert.equal(mismatch.passed, false);
  assert.equal(mismatch.actual.invalidReferenceCount, 1);
});

test('layout resolves exact files in fenced indented and branch-drawn directory trees', async () => {
  const complete = [
    ...files,
    { path: 'public/scripts/board.js', content: 'export const board = [];\n' },
    { path: 'public/styles/app.css', content: ':root { color: black; }\n' },
  ];
  const artifact = { ...layout, paths: complete.map(file => file.path) };
  const indented = ['```text', '.', '  public/', '    index.html', '    scripts/', '      board.js', '    styles/', '      app.css',
    '  src/', '    app.mjs', '    routes/', '      tasks.mjs', '```'];
  const drawn = ['~~~text', '.', '├── public', '│   ├── index.html', '│   ├── scripts', '│   │   └── board.js', '│   └── styles',
    '│       └── app.css', '└── src', '    ├── app.mjs', '    └── routes', '        └── tasks.mjs  # task endpoints', '~~~'];
  for (const tree of [indented, drawn]) {
    const snapshot = complete.map(file => file.path === 'README.md' ? { ...file, content: tree.join('\r\n') } : file);
    assert.deepEqual(await verifyArtifact({ artifact, files: snapshot }),
      { passed: true, actual: { missingPaths: [], undocumentedPaths: [], invalidReferenceCount: 0 } });
  }
});

test('a nested tree cannot borrow a basename from another directory, prose, a hidden comment or traversal', async () => {
  const snapshots = [
    ['```', 'src/', '  app.mjs', '  archive/', '    tasks.mjs', '  routes/', '    other.mjs', 'public/', '  index.html', '```',
      'The routes module uses tasks.mjs.', '<!--', '```text', 'src/', '  routes/', '    tasks.mjs', '```', '-->'],
    ['```', 'src/', '  app.mjs', '  routes/', '    other.mjs', '    ../routes/', '      tasks.mjs', 'public/', '  index.html', '```'],
    ['```', 'src/', '  app.mjs', '    routes/', '      tasks.mjs', 'public/', '  index.html', '```'],
  ];
  for (const lines of snapshots) {
    const snapshot = [...files.map(file => file.path === 'README.md' ? { ...file, content: lines.join('\n') } : file),
      { path: 'src/archive/tasks.mjs', content: 'export const oldTasks = [];\n' },
      { path: 'src/routes/other.mjs', content: 'export const otherTasks = [];\n' }];
    const checked = await verifyArtifact({ artifact: layout, files: snapshot });
    assert.equal(checked.passed, false);
    assert.deepEqual(checked.actual.undocumentedPaths, ['src/routes/tasks.mjs']);
    if (lines.includes('    ../routes/')) assert.equal(checked.actual.invalidReferenceCount, 1);
  }
});

test('README startup and technology evidence must be present in visible documentation and a concrete entry must exist', async () => {
  assert.equal((await verifyArtifact({ artifact: readme, files })).passed, true);
  const hidden = files.map(file => file.path === 'README.md' ? { ...file, content: '<!--\n' + file.content + '\n-->' } : file);
  const checked = await verifyArtifact({ artifact: readme, files: hidden });
  assert.equal(checked.passed, false);
  assert.equal(checked.actual.command, false);
  assert.equal(checked.actual.technology, false);
  assert.equal(checked.actual.projectStructure, false);
  const hardcoded = files.map(file => file.path === 'README.md'
    ? { ...file, content: file.content.replace('打开终端输出的访问地址。', '启动后访问 http://localhost:12345。') } : file);
  const brokenAddress = await verifyArtifact({ artifact: readme, files: hardcoded });
  assert.equal(brokenAddress.passed, false);
  assert.equal(brokenAddress.actual.address, false);
  const missingEntry = await verifyArtifact({ artifact: readme, files: files.filter(file => file.path !== 'src/app.mjs') });
  assert.equal(missingEntry.passed, false);
  assert.equal(missingEntry.actual.entry, false);
});

async function fixture(t) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'artifact-verification-test-'));
  t.after(async () => {
    assert.equal(path.dirname(workspace), path.resolve(os.tmpdir()));
    assert.ok(path.basename(workspace).startsWith('artifact-verification-test-'));
    await rm(workspace, { recursive: true, force: true });
  });
  const launches = [];
  const sandbox = {
    preflight: async () => {},
    run: async ({ workspace, runnerFile, input, signal, timeoutMs, maxOutputBytes }) => {
      launches.push({ workspace, runnerFile, input });
      return runProcess(process.execPath, [runnerFile], { cwd: workspace, env: minimalEnv(), input, signal, timeoutMs, maxOutputBytes });
    },
  };
  return { workspace, sandbox, launches };
}

test('runs exact candidate test files with the trusted Node test runner and ignores undisclosed files and candidate output', async t => {
  const f = await fixture(t);
  const source = [...files, { path: 'tests/core.test.mjs', content: normalTest + "console.log('private test log');\n" },
    { path: 'tests/ignore.test.mjs', content: "throw new Error('not an approved test file');\n" }];
  const checked = await verifyArtifact({ ...f, artifact: nodeTests, files: source, timeoutMs: 10000 });
  assert.equal(checked.passed, true, JSON.stringify(checked));
  assert.deepEqual(checked.actual, { files: 1, tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0 });
  assert.equal(checked.process.terminationConfirmed, true);
  assert.equal(checked.process.sourceUnchanged, true);
  assert.equal(checked.process.exitCode, 0);
  assert.equal(JSON.stringify(checked).includes('private test log'), false);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(JSON.parse(f.launches[0].input), nodeTests.paths);
  assert.deepEqual(await readdir(f.workspace), []);
});

test('rejects failing, skipped or empty test files even when the trusted Node process exits cleanly', async t => {
  const f = await fixture(t);
  for (const body of [
    normalTest.replace('equal(value,3)', 'equal(value,4)'),
    normalTest.replace("test('project module'", "test.skip('project module'"),
    "console.log(JSON.stringify({success:true,reports:[{file:'tests/core.test.mjs'}]}));\n",
  ]) {
    const checked = await verifyArtifact({ ...f, artifact: nodeTests, files: [...files, { path: 'tests/core.test.mjs', content: body }], timeoutMs: 10000 });
    assert.equal(checked.passed, false);
    assert.equal(checked.process.terminationConfirmed, true);
  }
  assert.equal(f.launches.length, 3);
  assert.deepEqual(await readdir(f.workspace), []);
});

test('reports the exact approved test line with a bounded assertion category and keeps exception text private', async t => {
  const f = await fixture(t), body = ["import test from 'node:test';", "import assert from 'node:assert/strict';",
    "test('private case name', () => {", "  assert.equal(2, 3, 'private assertion text');", '});'].join('\n');
  const checked = await verifyArtifact({ ...f, artifact: nodeTests, files: [...files, { path: 'tests/core.test.mjs', content: body }], timeoutMs: 10000 });
  assert.equal(checked.passed, false);
  assert.deepEqual(checked.actual.diagnostics, [{ file: 'tests/core.test.mjs', line: 4, reason: 'assertion_failed' }]);
  assert.equal(checked.actual.failed, 1);
  assert.equal(checked.process.terminationConfirmed, true);
  assert.doesNotMatch(JSON.stringify(checked), /private case name|private assertion text/u);
});

test('distinguishes a failed test file with no summary from a passing designated suite', async t => {
  const f = await fixture(t), artifact = { ...nodeTests, paths: ['tests/core.test.mjs', 'tests/loader.test.mjs'] };
  const checked = await verifyArtifact({ ...f, artifact, files: [...files,
    { path: 'tests/core.test.mjs', content: normalTest },
    { path: 'tests/loader.test.mjs', content: "import '../public/boot.js';\n" },
    { path: 'public/boot.js', content: "document.body.textContent = 'private loader details';\n" },
  ], timeoutMs: 10000 });
  assert.equal(checked.passed, false);
  assert.equal(checked.actual.files, 1);
  assert.equal(checked.actual.tests, 1);
  assert.equal(checked.actual.passed, 1);
  assert.deepEqual(checked.actual.missingReports, ['tests/loader.test.mjs']);
  assert.deepEqual(checked.actual.diagnostics, [{ file: 'tests/loader.test.mjs', caseLine: 1, reason: 'test_file_failed' }]);
  assert.equal(checked.process.terminationConfirmed, true);
  assert.doesNotMatch(JSON.stringify(checked), /document is not defined|private loader details|public\/boot\.js/u);
});

test('candidate diagnostics cannot insert foreign paths, strings or out-of-bounds locations', async t => {
  const f = await fixture(t);
  f.sandbox.run = async () => ({ terminationConfirmed: true, stopReason: null, truncated: false, exitCode: 1, stdout: JSON.stringify({
    success: false, reports: [{ file: 'tests/core.test.mjs', success: false, counts: { tests: 1, passed: 0, failed: 1, skipped: 0, cancelled: 0, todo: 0 } }],
    diagnostics: [
      { file: 'tests/private.test.mjs', reason: 'assertion_failed', line: 1 },
      { file: 'tests/core.test.mjs', reason: 'private_error', line: 1 },
      { file: 'tests/core.test.mjs', reason: 'assertion_failed', line: 10000, output: 'private text' },
    ],
  }) });
  const checked = await verifyArtifact({ ...f, artifact: nodeTests, files: [...files, { path: 'tests/core.test.mjs', content: normalTest }] });
  assert.equal(checked.passed, false);
  assert.deepEqual(checked.actual.diagnostics, [{ file: 'tests/core.test.mjs', reason: 'assertion_failed' }]);
  assert.doesNotMatch(JSON.stringify(checked), /private|10000/u);
});

test('unconfirmed termination preserves the test scratch directory and never reports a pass', async t => {
  const f = await fixture(t);
  f.sandbox.run = async () => ({ terminationConfirmed: false, pid: 42, exitCode: null, stopReason: 'timeout', stdout: 'private output' });
  const checked = await verifyArtifact({ ...f, artifact: nodeTests, files: [...files, { path: 'tests/core.test.mjs', content: normalTest }] });
  assert.equal(checked.passed, false);
  assert.deepEqual(checked.actual, { reason: 'test_process_unconfirmed' });
  assert.equal(checked.process.terminationConfirmed, false);
  assert.equal(checked.process.pid, 42);
  assert.equal(JSON.stringify(checked).includes('private output'), false);
  assert.equal((await readdir(f.workspace)).length, 1);
});

test('rejects candidate changes in the check snapshot and refuses a missing designated test before launch', async t => {
  const f = await fixture(t);
  const missing = await verifyArtifact({ ...f, artifact: nodeTests, files });
  assert.deepEqual(missing, { passed: false, actual: { missingPaths: ['tests/core.test.mjs'] } });
  assert.equal(f.launches.length, 0);
  const run = f.sandbox.run;
  f.sandbox.run = async input => {
    const command = await run(input);
    await writeFile(path.join(input.workspace, 'src', 'app.mjs'), 'export const value = 100;\n');
    return command;
  };
  const changed = await verifyArtifact({ ...f, artifact: nodeTests, files: [...files, { path: 'tests/core.test.mjs', content: normalTest }] });
  assert.equal(changed.passed, false);
  assert.equal(changed.process.sourceUnchanged, false);
});

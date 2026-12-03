import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createLightweightArchive, createLightweightCandidate, lightweightSourceHash, lightweightStarterFiles,
  preflightLightweightCandidate } from '../lib/lightweight-candidate.mjs';
import { applyProjectFiles } from '../lib/project-files.mjs';

const app = { path: 'src/app.mjs', content: `
export const calculate = (left, right) => left + right;
export function createApp() {
  return { handle({ method, path }) {
    if (method === 'GET' && path === '/') return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'ready' };
    return { status: 404, headers: {}, body: '' };
  } };
}
` };
const targetTest = { path: 'tests/math.test.mjs', content: `
import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate } from '../src/app.mjs';
test('adds both operands', () => assert.equal(calculate(11, -2), 9));
` };

function zipNames(archive) {
  const files = [];
  let offset = 0;
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const dataLength = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    files.push(archive.toString('utf8', offset + 30, offset + 30 + nameLength));
    offset += 30 + nameLength + extraLength + dataLength;
  }
  return files;
}

async function directory(t, safeToRemove = () => true) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'taskflow-lightweight-candidate-test-'));
  t.after(async () => {
    if (!safeToRemove()) return t.diagnostic(`Preserved unconfirmed test workspace ${workspace}`);
    assert.equal(path.dirname(workspace), path.resolve(os.tmpdir()));
    assert.ok(path.basename(workspace).startsWith('taskflow-lightweight-candidate-test-'));
    await rm(workspace, { recursive: true, force: true });
  });
  return workspace;
}

test('unsafe paths, protected startup files and invalid tests are rejected before creating a workspace', async t => {
  const rootDir = await directory(t);
  const fakeCredential = 'sk-' + 'test-fixture'.repeat(3);
  for (const { file, diagnosticPath, reason } of [
    { file: { path: '../outside.mjs', content: app.content }, reason: /不安全目录/u },
    { file: { path: 'package.json', content: '{}' }, diagnosticPath: 'package.json', reason: /平台启动外壳/u },
    { file: { path: 'server.mjs', content: app.content }, diagnosticPath: 'server.mjs', reason: /平台启动外壳/u },
    { file: { path: 'runtime/web-worker.cjs', content: app.content }, diagnosticPath: 'runtime/web-worker.cjs', reason: /平台启动外壳/u },
    { file: { path: 'src/state.ts', content: '' }, diagnosticPath: 'src/state.ts', reason: /扩展名/u },
    { file: { path: 'tests/nested/math.test.mjs', content: targetTest.content },
      diagnosticPath: 'tests/nested/math.test.mjs', reason: /必须使用 tests/u },
    { file: { path: 'src/.env.json', content: '{}' }, reason: /本地环境配置/u },
    { file: { path: `src/${fakeCredential}.ts`, content: '' }, reason: /扩展名/u },
    { file: { path: 'src/settings.mjs', content: `const value = '${fakeCredential}';` },
      diagnosticPath: 'src/settings.mjs', reason: /凭据或宿主绝对路径/u },
  ]) {
    const result = await createLightweightCandidate({ rootDir, files: [app, file] });
    assert.equal(result.failure?.owner, 'development');
    assert.match(result.failure?.key, /^invalid_candidate_files:[a-f0-9]{12}$/u);
    assert.match(result.failure.message, reason);
    assert.equal(result.failure.evidence.path, diagnosticPath);
    assert.match(result.failure.message, /第 \d+ 项/u);
    if (diagnosticPath === undefined) assert.equal(JSON.stringify(result.failure).includes(file.path), false);
    assert.equal(JSON.stringify(result.failure).includes(fakeCredential), false);
    assert.equal(result.workspace, null);
  }
  assert.deepEqual(await readdir(rootDir), []);
});

test('starter exposes a minimal application bridge with only explicit page routes', async t => {
  const workspace = await directory(t);
  const files = lightweightStarterFiles();
  assert.deepEqual(files.map(file => file.path), ['src/app.mjs', 'public/index.html']);
  await applyProjectFiles({ workspace, files });
  files[0].content = '';
  assert.notEqual(lightweightStarterFiles()[0].content, '');
  const { createApp } = await import(pathToFileURL(path.join(workspace, 'src', 'app.mjs')).href);
  const starter = await createApp({ databasePath: path.join(workspace, 'not-created.sqlite') });
  const response = await starter.handle({ method: 'GET', path: '/?origin=test', headers: {}, body: '' });
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^text\/html/u);
  assert.match(response.body.toString(), /<main><\/main>/u);
  assert.equal((await starter.handle({ method: 'HEAD', path: '/index.html' })).body, '');
  assert.equal((await starter.handle({ method: 'GET', path: '/package.json' })).status, 404);
  assert.equal((await starter.handle({ method: 'POST', path: '/' })).status, 404);
  assert.deepEqual((await readdir(workspace)).sort(), ['public', 'src']);
});

test('without sandbox a frozen candidate never passes development', async t => {
  const rootDir = await directory(t);
  await assert.rejects(preflightLightweightCandidate({ rootDir, executable: '' }), /MXC/u);
  const result = await createLightweightCandidate({ rootDir, files: [app], executable: '' });
  assert.match(result.candidateCommit, /^[a-f0-9]{40}$/u);
  assert.equal(result.sourceHash, lightweightSourceHash([app]));
  assert.equal(result.failure?.owner, 'environment');
  assert.equal(result.development.status, 'failed');
  assert.equal(result.terminationConfirmed, true);
});

test('native MXC executes target Node tests and application; archives only the attested source snapshot', {
  skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1',
}, async t => {
  let safe = true;
  const rootDir = await directory(t, () => safe);
  const environment = await preflightLightweightCandidate({ rootDir }).catch(error => {
    safe = error.reconciliationRequired !== true;
    throw error;
  });
  assert.equal(environment.kind, 'windows-mxc');
  const starter = await createLightweightCandidate({ rootDir, files: lightweightStarterFiles() });
  safe = starter.terminationConfirmed;
  assert.equal(starter.failure, undefined, JSON.stringify(starter.development));
  assert.equal(starter.development.smoke.status, 200);
  assert.equal(starter.development.smoke.process.terminationConfirmed, true);

  const result = await createLightweightCandidate({ rootDir, files: [app, targetTest] });
  safe = result.terminationConfirmed;
  assert.equal(result.failure, undefined, JSON.stringify(result.development));
  assert.match(result.candidateCommit, /^[a-f0-9]{40}$/u);
  assert.equal(result.development.nodeTests[0].actual.passed, 1);
  assert.equal(result.development.smoke.status, 200);
  assert.equal(result.development.smoke.process.terminationConfirmed, true);
  const archive = await createLightweightArchive(result);
  assert.equal(archive.readUInt32LE(), 0x04034b50);
  assert.ok(archive.includes(Buffer.from(result.candidateCommit)));
  const entries = zipNames(archive);
  assert.ok(entries.includes('package.json'));
  assert.ok(!entries.some(name => name.startsWith('.platform/') || name.endsWith('.sqlite')));
  await assert.rejects(createLightweightArchive({ ...result, files: [app] }), /不一致/u);

  const repaired = await createLightweightCandidate({ rootDir, previousFiles: result.files,
    files: [{ ...app, content: app.content.replace('left + right', 'left - right') }] });
  safe = repaired.terminationConfirmed;
  assert.equal(repaired.development.status, 'failed');
  assert.equal(repaired.development.nodeTests[0]?.actual.failed, 1);
  assert.equal(repaired.failure?.owner, 'development');
  assert.ok(repaired.failure?.key.startsWith('candidate_node_tests_failed'));
  assert.notEqual(repaired.candidateCommit, result.candidateCommit);
  assert.equal(repaired.files.find(file => file.path === targetTest.path)?.content, targetTest.content);
  assert.equal(lightweightSourceHash(result.files), result.sourceHash);
});

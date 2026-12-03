import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLightweightArchive, createLightweightCandidate, lightweightSourceHash, preflightLightweightCandidate } from '../lib/lightweight-candidate.mjs';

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
  for (const file of [
    { path: '../outside.mjs', content: app.content },
    { path: 'package.json', content: '{}' },
    { path: 'tests/nested/math.test.mjs', content: targetTest.content },
    { path: 'src/.env.json', content: '{}' },
  ]) {
    const result = await createLightweightCandidate({ rootDir, files: [app, file] });
    assert.equal(result.failure?.owner, 'development');
    assert.match(result.failure?.key, /^invalid_candidate_files:[a-f0-9]{12}$/u);
    assert.equal(result.workspace, null);
  }
  assert.deepEqual(await readdir(rootDir), []);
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

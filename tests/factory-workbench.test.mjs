import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFactoryWorkbench } from '../lib/integrations/factory-workbench.mjs';
import { FACTORY_VERSION } from '../lib/integrations/factory-release.mjs';

const plan = { objective: 'Build a demo', runId: 'run-1', specRevision: 'a'.repeat(64) };
const url = 'http://127.0.0.1:32123';

function mockProcesses(t, repositoryPath, binary) {
  const spawn = t.mock.method(childProcess, 'spawn', (command, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const operation = args[0];
    assert.equal(command, operation === 'rev-parse' ? 'git' : binary);
    queueMicrotask(() => {
      if (operation === 'start') {
        child.stdout.write('Agentic Software Factory running at ' + url + '\n');
        return;
      }
      if (operation === 'rev-parse') {
        child.stdout.write(args.includes('--show-toplevel') ? repositoryPath : join(repositoryPath, '.git'));
      } else if (operation === '--version') {
        child.stdout.write('factory ' + FACTORY_VERSION);
      } else {
        assert.equal(operation, 'init');
      }
      child.emit('close', 0, null);
    });
    return child;
  });
  // Both the launcher and managed-process import spawn as a named ESM binding.
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
}

async function fixture(t, respond) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'factory-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repositoryPath = join(root, 'repo');
  const binary = join(root, 'factory-fixture');
  await mkdir(join(repositoryPath, '.git'), { recursive: true });
  await mkdir(join(repositoryPath, '.factory'));
  await writeFile(join(repositoryPath, '.factory', 'db.sqlite3'), '');
  await writeFile(binary, '');
  mockProcesses(t, repositoryPath, binary);
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    if (address === url + '/api/health') return Response.json({ status: 'ok' });
    return respond(address, options);
  });
  const workbench = createFactoryWorkbench({ dataDir: join(root, 'data'), binary, env: {} });
  t.after(() => workbench.close());
  await workbench.start('demo', { repositoryPath });
  return { workbench, repositoryPath };
}

test('E8 Factory reserves a repository until stop and rejects planning after stop', async t => {
  const { workbench, repositoryPath } = await fixture(t, assert.fail);
  assert.equal(workbench.status('demo').state, 'running');
  assert.equal(workbench.hasActivity('demo'), true);
  await assert.rejects(workbench.start('other', { repositoryPath }), { status: 409 });
  await workbench.stop('demo');
  assert.equal(workbench.hasActivity('demo'), false);
  await assert.rejects(workbench.plan('demo', plan), { status: 409 });
  assert.equal((await workbench.start('other', { repositoryPath })).state, 'running');
});

test('E8 Factory binds the native plan to its specification and blocks stale starts', async t => {
  const run = { id: 7, createdAt: '2026-01-02T00:00:00Z', status: 'planning' };
  const starts = [];
  const { workbench } = await fixture(t, (address, options) => {
    if (address === url + '/api/runs' && options.method === 'POST') {
      run.objective = JSON.parse(options.body).objective;
      return Response.json(run, { status: 202 });
    }
    if (address === url + '/api/runs/7') return Response.json({ run });
    starts.push([address, options.method]);
    return new Response(null, { status: 202 });
  });
  assert.deepEqual(await workbench.plan('demo', plan), { id: 7, status: 'planning' });
  assert.ok(run.objective.startsWith(plan.objective));
  run.status = 'planned';
  const current = await workbench.result('demo', plan.runId);
  assert.equal(current.nativeRunId, 7);
  assert.equal(current.specRevision, plan.specRevision);
  const start = { runId: plan.runId, nativeRunId: 7, specRevision: plan.specRevision };
  await assert.rejects(workbench.startWorkflow('demo', { ...start, specRevision: 'b'.repeat(64) }), { status: 409 });
  assert.deepEqual(starts, []);
  await workbench.startWorkflow('demo', start);
  assert.deepEqual(starts, [[url + '/api/runs/7/start', 'POST']]);
});

test('E8 Factory preserves an uncertain handoff and prevents duplicate submissions after network failure', async t => {
  let submissions = 0;
  const { workbench } = await fixture(t, (address, options) => {
    if (options.method === 'POST') {
      submissions += 1;
      throw new Error('connection lost');
    }
    return Response.json([]);
  });
  await assert.rejects(workbench.plan('demo', plan), { status: 503 });
  assert.equal((await workbench.result('demo', plan.runId)).state, 'unknown');
  await assert.rejects(workbench.plan('demo', plan), { status: 409 });
  assert.equal(submissions, 1);
});

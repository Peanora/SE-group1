import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';

test('one workbench consent starts the candidate runner from the original source and stop uses the same run', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskflow-candidate-http-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let dispatches = 0;
  const entered = Promise.withResolvers();
  const app = await createApp({
    dataDir: directory, candidateDeliveryEnabled: true, candidateDeliveryExecutable: process.execPath, teamEnabled: false,
    agentEnvironment: { LLM_BASE_URL: 'https://fixture.invalid/v1', LLM_MODEL: 'fixture', LLM_API_KEY: 'fixture-test-secret' },
    candidateDeliveryModelFetch: () => assert.fail('fixture must never contact the configured model'),
    candidateDeliveryRun: async params => {
      dispatches++;
      entered.resolve(params);
      if (!params.signal.aborted) await new Promise(resolve => params.signal.addEventListener('abort', resolve, { once: true }));
      throw params.signal.reason;
    },
  });
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const request = (route, body) => fetch(base + route, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const health = await (await request('/api/health')).json();
    assert.equal(health.automaticDelivery.engine, 'candidate');
    assert.equal(health.automaticDelivery.ready, true);
    const requirements = '# Board\nCreate, edit, and move issues.';
    const { project } = await (await request('/api/projects', { filename: 'board.md', content: requirements })).json();
    const runs = `/api/projects/${project.id}/runs`;
    const consent = { mode: 'model', specificationReview: 'required', expectedSourceRevision: project.sourceVersion.revision,
      expectedSourceGeneration: project.sourceVersion.generation, automaticDelivery: { modelUsageConfirmed: true } };
    const persisted = (await (await request(`/api/projects/${project.id}`)).json()).project;
    assert.deepEqual(persisted.sourceVersion, project.sourceVersion);
    assert.equal((await request(runs, { ...consent, automaticDelivery: { modelUsageConfirmed: false } })).status, 400);
    assert.equal(dispatches, 0);
    const response = await request(runs, consent);
    assert.equal(response.status, 201, await response.clone().text());
    const { run } = await response.json();
    assert.equal(run.automaticDelivery.engine, 'candidate');
    const params = await Promise.race([entered.promise, delay(3000, undefined, { ref: false }).then(() => assert.fail('candidate did not dispatch'))]);
    assert.equal(params.requirements, requirements);
    assert.equal(run.sourceRevision, project.sourceVersion.revision);
    assert.equal((await request(runs, consent)).status, 409);
    assert.equal((await request(runs, { mode: 'local' })).status, 409);
    const progress = `${runs}/${run.id}/automatic-delivery`;
    const current = await (await request(progress)).json();
    assert.equal(current.engine, 'candidate');
    assert.equal(current.downloadAvailable, false);
    assert.equal(current.canRequestStop, true);
    assert.equal((await request(`${progress}/download`)).ok, false);
    assert.equal((await request(`${progress}/stop`, {})).status, 202);
    assert.equal(params.signal.aborted, true);
    assert.equal(dispatches, 1);
  } finally {
    await app.close();
  }
});

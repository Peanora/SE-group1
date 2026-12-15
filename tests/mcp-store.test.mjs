import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpStore } from '../lib/integrations/mcp-store.mjs';

const http = { id: 'web', name: 'Web', transport: 'http', url: 'https://example.invalid/mcp' };

async function fixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mcp-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, store: await createMcpStore({ directory }) };
}

test('E8 MCP store encrypts secrets, redacts diagnostics and retains secrets across edits until cleared', async t => {
  const { directory, store } = await fixture(t);
  const token = 'test-bearer-123456';
  const envValue = 'test-env-987654';
  const stdio = { id: 'cli', name: 'CLI', transport: 'stdio', command: 'node', args: [], enabled: false };
  await store.save({ revision: 0, servers: [{ ...http, bearerToken: token }, { ...stdio, env: { TEST_KEY: envValue } }] });
  const view = await store.recordTestResult('web', { ok: false, error: 'failed: ' + token + ' ' + envValue });
  assert.equal(view.servers[0].hasToken, true);
  assert.deepEqual(view.servers[1].envKeys, ['TEST_KEY']);
  assert.deepEqual(store.listEnabledServers().map(server => server.id), ['web']);
  const disk = await readFile(join(directory, 'mcp-servers.json'), 'utf8');
  for (const secret of [token, envValue]) {
    assert.equal(disk.includes(secret), false);
    assert.equal(JSON.stringify(view).includes(secret), false);
  }
  await store.save({ revision: view.revision, servers: [{ ...http, name: 'Renamed' }, stdio] });
  const reopened = await createMcpStore({ directory });
  assert.equal(reopened.resolveServer('web').bearerToken, token);
  assert.equal(reopened.resolveServer('cli').env.TEST_KEY, envValue);
  const cleared = await reopened.save({
    revision: reopened.view().revision,
    servers: [{ ...http, clearToken: true }, { ...stdio, clearEnvKeys: ['TEST_KEY'] }],
  });
  assert.equal(cleared.servers[0].hasToken, false);
  assert.deepEqual(cleared.servers[1].envKeys, []);
});

test('E8 MCP store serializes competing saves and rejects stale revisions without overwriting the winner', async t => {
  const { directory, store } = await fixture(t);
  const other = await createMcpStore({ directory });
  const results = await Promise.allSettled([
    store.save({ revision: 0, servers: [http] }),
    other.save({ revision: 0, servers: [] }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'mcp_settings_conflict');
  assert.deepEqual((await createMcpStore({ directory })).view(), results[0].value);
});

test('E8 MCP store rejects duplicate IDs and credentials in URLs without advancing revision', async t => {
  const { store } = await fixture(t);
  for (const servers of [[http, { ...http, name: 'Duplicate' }], [{ ...http, url: 'https://user:pass@example.invalid/' }]]) {
    await assert.rejects(store.save({ revision: 0, servers }), { status: 400 });
  }
  assert.deepEqual(store.view(), { revision: 0, servers: [] });
});

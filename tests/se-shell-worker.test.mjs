import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getWebShellFiles } from '../lib/runtime/web-delivery.mjs';

test('the cold-start and host runtimes use the same worker bytes on Windows checkouts', async () => {
  // A cold start leaves this exact worker in .platform. The host compares it
  // byte-for-byte when it starts the frozen acceptance suite in that workspace.
  const local = await readFile(new URL('../lib/runtime/web-worker.cjs', import.meta.url));
  const shell = await getWebShellFiles();
  const worker = shell.find(file => file.path === 'runtime/web-worker.cjs');
  assert.ok(worker);
  assert.ok(!worker.content.includes('\r\n'), 'package worker must be canonical LF');
  assert.ok(local.equals(Buffer.from(worker.content)), 'host and package must agree before running application code');
});

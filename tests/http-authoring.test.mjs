import test from 'node:test';
import assert from 'node:assert/strict';
import { checkScriptPart } from '../lib/agentic/acceptance/batches.mjs';

const validate = args => checkScriptPart([
  "import { test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { requestJson as send } from './harness.mjs';",
  "test('[REQ-008] unauthorized', async () => {",
  "  const result = await send('/api/records', " + args + ");",
  '  assert.equal(result.status, 401);',
  '});',
].join('\n'), { kind: 'http' });

test('HTTP batches catch unreadable GET and HEAD bodies at authoring time without weakening assertions', () => {
  for (const args of ["{ method: 'GET', body: {} }", "{ body: {} }", "{ method: 'head', body: 'test' }"]) {
    assert.throws(() => validate(args), /GET\/HEAD.*body.*assertions/iu);
  }
  for (const args of ["{ method: 'GET' }", "{ method: 'GET', body: undefined }",
    "{ method: 'POST', body: {} }", "{ method: options.method, body: value }", "{ ...options, body: {} }"]) {
    assert.doesNotThrow(() => validate(args));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { runCandidateNodeTests } from '../lib/agentic/coder/self-check.mjs';
import { dispatchCoderToolCall } from '../lib/agentic/coder/tool-handlers.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';

const cases = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'test("one", () => assert.ok(true));',
  'test("two", () => assert.equal(2, 2));',
];
const name = 'tests/app.test.mjs';
const initial = { path: name, content: cases.join('\n') };
async function workspaceFor(t, files = [initial]) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'quality-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
  await applyProjectFiles({ workspace, files });
  return workspace;
}

test('candidate node tests report actual case names and never pass skipped checks', async t => {
  const files = [{ ...initial, content: initial.content + '\ntest.skip("later", () => {});' }];
  const workspace = await workspaceFor(t, files);
  const result = await runCandidateNodeTests({ workspace, files });
  assert.equal(result.passed, 2);
  assert.equal(result.ok, false);
  assert.equal(result.skippedCount, 1);
  assert.deepEqual(result.cases.map(c => c.name), ['one', 'two', 'later']);
  assert.ok(result.cases.at(-1).skipped);
  assert.ok(result.cases[0].durationMs >= 0);
});

test('protected regression files cannot silently shrink through rewrite, edit or delete', async t => {
  const workspace = await workspaceFor(t);
  const ctx = { workspace, verifiedTests: new Map([[name, initial.content]]) };
  for (const [operation, args] of [
    ['write_file', { content: cases.slice(0, 3).join('\n') }],
    ['edit_file', { target: cases[3], replacement: '/* ' + cases[3] + ' */' }],
    ['delete_file', {}],
  ]) {
    const { output } = await dispatchCoderToolCall(ctx, { name: operation, arguments: { path: name, ...args } }, {}, {});
    assert.equal(output.ok, false, operation);
    assert.match(output.error, /regression/iu);
    assert.equal(await readFile(path.join(workspace, name), 'utf8'), initial.content);
  }
  const content = initial.content + '\ntest("three", () => assert.equal(3,3));';
  const { output } = await dispatchCoderToolCall(ctx, { name: 'write_file', arguments: { path: name, content } }, {}, {});
  assert.equal(output.ok, true);
});

test('literal newline encoding mistakes do not replace valid JavaScript and failed browser probes block finish', async t => {
  const workspace = await workspaceFor(t, [{ path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
  const ctx = { workspace, browserSmoke: true, pendingProbeError: 'console error on logout' };
  const result = await dispatchCoderToolCall(ctx, { name: 'write_file',
    arguments: { path: 'src/app.mjs', content: 'export async function createApp() {\\n return {};\\n}\\n' } }, {}, {});
  assert.equal(result.output.ok, false);
  assert.match(result.output.error, /newline/iu);
  assert.equal(await readFile(path.join(workspace, 'src/app.mjs'), 'utf8'), 'export async function createApp() {}');
  const finish = await dispatchCoderToolCall(ctx, { name: 'finish', arguments: {} }, {}, { requireFullSelfCheck: true });
  assert.equal(finish.output.ok, false);
  assert.match(finish.output.error, /probe_browser.*console error on logout/u);
});

test('node logs and handoff diagnostics redact opaque session and credential values', () => {
  const tracer = createPipelineTracer();
  const privateMessage = 'tf_442_app_session=abcdefghijklmnop123456; Cookie: app_session=session-cookie-value; x=1\n' +
    'Authorization: Bearer auth-private-value\nX-API-Key: my-private-token';
  tracer.startNode('coding', { inputContext: { feedback: privateMessage } });
  tracer.log('coding', 'warn', 'runtime', privateMessage, privateMessage);
  tracer.finishNode('coding', { summary: privateMessage, handoffToNext: { summary: privateMessage } });
  const data = JSON.stringify(tracer.snapshot().coding);
  assert.doesNotMatch(data, /abcdefghijklmnop|session-cookie-value|auth-private-value|my-private-token/u);
  assert.match(data, /redacted/u);
});

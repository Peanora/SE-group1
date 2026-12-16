import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { dispatchCoderToolCall } from '../lib/agentic/coder/tool-handlers.mjs';
import { CODER_TOOLS } from '../lib/agentic/prompts/coder.mjs';

async function harness(t) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'tf-submit-'));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  await mkdir(path.join(workspace, 'src'));
  const source = { path: 'src/test.mjs', content: 'export const a = 3;' };
  await writeFile(path.join(workspace, source.path), source.content);
  const stage = { before: new Map(), requireFullSelfCheck: false };
  let checks = 0;
  const ctx = { workspace, async executeIncrementalLayerCheck() {
    checks++;
    return { ok: true, sourceHash: computeSourceHash([source]), syntax: { ok: true }, tests: { ok: true, passed: 2 } };
  } };
  const call = (name, args = {}) => {
    const tool = { id: 'test', name, arguments: args };
    return dispatchCoderToolCall(ctx, tool, { toolCalls: [tool] }, stage);
  };
  return { workspace, source, call, stage, ctx, checks: () => checks };
}

test('a developer can request conditional completion in the last action, still subject to runtime checks', async t => {
  const { call, stage, checks } = await harness(t);
  const result = await call('run_self_check', { submit: true });
  assert.equal(result.output.accepted, true);
  assert.equal(stage.finished, true);
  assert.equal(checks(), 1);
  for (const key of ['run_self_check', 'probe_browser']) {
    assert.equal(CODER_TOOLS.find(x => x.function.name === key).function.parameters.properties.submit.type, 'boolean');
  }
});

test('a successful preflight can only be reused on finish of this stage and exact source', async t => {
  const { call, stage, checks, workspace, source } = await harness(t);
  await call('run_self_check');
  await call('finish');
  assert.equal(checks(), 1);
  stage.finished = false;
  await writeFile(path.join(workspace, source.path), 'export const a = 4;');
  await call('finish');
  assert.equal(checks(), 2);
});

test('failed preflight, unchanged incremental draft and skipped browser all prohibit conditional completion', async t => {
  const { call, stage, ctx, source } = await harness(t);
  stage.before.set(source.path, source.content);
  const unchanged = await call('run_self_check', { submit: true });
  assert.equal(unchanged.output.ok, false);
  stage.before.clear();
  ctx.executeIncrementalLayerCheck = async () => ({ ok: false, tests: { failed: 1 } });
  await call('run_self_check', { submit: true });
  stage.requireFullSelfCheck = true;
  await call('probe_browser', { submit: true, steps: [] });
  assert.ok(!stage.finished);
});

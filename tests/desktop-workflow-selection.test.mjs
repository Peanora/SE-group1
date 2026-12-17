import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';

const codex = { key: 'codex', name: 'Codex', id: 'codex-local', role: true, configured: true,
  model: 'codex-default', defaultModel: 'gpt-local', supportedEfforts: ['low', 'medium', 'high'] };
const registry = {
  view: () => [codex, { id: 'terminal', role: false, configured: true }],
  resolve(id, { model, reasoningEffort } = {}) {
    assert.equal(id, codex.id);
    return { baseUrl: 'https://codex.taskflow.invalid', model, reasoningEffort, cliKey: 'codex' };
  },
  requireLaunch: () => ({ key: 'codex', command: 'codex.exe', prefix: [] }),
};
const api = { baseUrl: 'https://example.invalid/v1', apiKey: 'do-not-persist', model: 'model-a' };
const settings = {
  view: () => ({ roles: { spec: 'env' }, providers: [{ id: 'saved', model: api.model, name: 'Lab' }] }),
  resolveProvider(id) { if (id !== 'saved') throw Error('unavailable'); return api; },
  resolve() { throw Error('API 基础地址无效。'); },
};
test('desktop run bindings isolate projects, carry model and effort, and enable full-role native mode when selected', () => {
  const routes = createDesktopWorkflows(registry, settings);
  const a = routes.select({ targetId: codex.id, executor: 'native', model: 'gpt-explicit', reasoningEffort: 'medium' });
  const b = routes.select({ targetId: 'saved' });
  assert.equal(routes.resolve('spec', a).model, 'gpt-explicit');
  assert.equal(routes.resolve('verification', b).model, 'model-a');
  assert.equal(routes.resolve('coding', a).nativeAgent, true);
  assert.equal(routes.resolve('review', a).nativeAgent, true);
  assert.equal(routes.resolve('review', a).readOnly, true);
  assert.ok(!routes.resolve('coding', b).nativeAgent);
  assert.equal(a.reasoningEffort, 'medium');
  assert.equal(routes.select({targetId: codex.id}).model, 'gpt-local');
  assert.doesNotMatch(JSON.stringify([a,b]), /do-not-persist|https:|\.exe/);
  assert.throws(() => routes.select({ targetId: 'spec' }), /角色|模型/);
  assert.throws(() => routes.select({ targetId: 'saved', executor: 'native' }), /Codex/);
  assert.throws(() => routes.select({ targetId: 'terminal' }));
  assert.throws(() => routes.select({ targetId: 'codex-local', model: '--bad' }));
  assert.throws(() => routes.select({ targetId: 'codex-local', executable: 'other' }));
  assert.throws(() => routes.select({ targetId: 'codex-local', reasoningEffort: 'whatever' }));
  assert.throws(() => routes.select({ targetId: 'saved', model: 'override' }));
  const restored = JSON.parse(JSON.stringify(b));
  assert.throws(() => createDesktopWorkflows(registry, { ...settings, resolveProvider: () => ({ ...api, model: 'model-b' }) })
    .resolve('spec', restored), /变更|变化|已更改/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFallbackTaskPlan } from '../lib/agentic/planning.mjs';
import { buildSpecSystemPrompt } from '../lib/agentic/prompts/spec.mjs';
import { buildCoderSystemPrompt } from '../lib/agentic/prompts/coder.mjs';

const spec = {
  title: '排班',
  summary: '浏览器离线运行，仅使用 localStorage 保存任务',
  persistenceRequired: false,
  requirements: [{ id: 'REQ-001', title: '保存任务' }],
  apiRoutes: [],
};

test('offline persistence stays in browser through fast planning and native coding', () => {
  assert.match(
    buildSpecSystemPrompt(),
    /localStorage.*persistenceRequired=false/,
  );
  assert.match(
    buildCoderSystemPrompt(null, false, { nativeAgent: true }),
    /localStorage.*static preview/,
  );
  const { architecture, tasks } = buildFallbackTaskPlan(spec);
  assert.match(architecture.dataFlow, /localStorage/);
  assert.doesNotMatch(JSON.stringify(tasks), /从后端|4xx|服务端 HTTP API/);
  assert.deepEqual(tasks[0].writePaths, ['public/model.js']);
  assert.ok(tasks.every((t) => t.requirementIds.includes('REQ-001')));
});

test('server persistence and HTTP contracts retain their original plans', () => {
  const db = buildFallbackTaskPlan({ ...spec, persistenceRequired: true });
  assert.deepEqual(db.tasks[0].writePaths, ['src/db.mjs']);
  for (const change of [
    { apiRoutes: ['GET /api/tasks'] },
    { summary: 'localStorage theme preference' },
  ]) {
    const { architecture } = buildFallbackTaskPlan({ ...spec, ...change });
    assert.match(architecture.dataFlow, /JSON API/);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TASK_WRITE_PATHS,
  analyzeTaskDag,
  buildFallbackTaskPlan,
  generatePmTaskPlan,
  validateRequirementCoverage,
  validateTaskDagStructure,
} from '../lib/agentic/planning.mjs';
import { buildPmPlanSystemPrompt } from '../lib/agentic/prompts/planning.mjs';

test('development tasks end at an integrated candidate, separate from independent checks and ZIP release', () => {
  const plan = buildFallbackTaskPlan({ requirements: [{ id: 'REQ-001' }] });
  const integration = plan.tasks.at(-1);
  assert.deepEqual(integration.dependsOn, ['TASK-002', 'TASK-003']);
  assert.deepEqual(integration.writePaths, ['tests/app.test.mjs']);
  assert.doesNotMatch(JSON.stringify(integration), /独立验收|独立代码审查|ZIP/u);
  assert.match(integration.title, /自测/u);
  assert.match(buildPmPlanSystemPrompt(), /independent.*Playwright.*ZIP/u);
});

const task = (id, dependsOn = [], writePaths = ['src/app.mjs'], requirementIds = ['REQ-001']) => ({
  id,
  title: id,
  description: id,
  dependsOn,
  requirementIds,
  writePaths,
});

test('PM prompt no longer hardcodes the diamond template', () => {
  const prompt = buildPmPlanSystemPrompt();

  assert.doesNotMatch(prompt, /Layer 0 \(1 task\)/u);
  assert.doesNotMatch(prompt, /2 to 3 PARALLEL/u);
  assert.doesNotMatch(prompt, /Layer 2 \(1 convergence task\)/u);
  assert.match(prompt, /product.*feature.*module/iu);
  assert.match(prompt, /never a fixed template/iu);
});

test('long sequential requirements produce a DAG deeper than 3 layers', () => {
  const tasks = [
    task('TASK-001', []),
    task('TASK-002', ['TASK-001']),
    task('TASK-003', ['TASK-002']),
    task('TASK-004', ['TASK-003']),
    task('TASK-005', ['TASK-004']),
  ];

  const analysis = analyzeTaskDag(tasks);

  assert.equal(analysis.acyclic, true);
  assert.equal(analysis.depth, 5);
  assert.equal(analysis.width, 1);
  assert.deepEqual(analysis.layers, [['TASK-001'], ['TASK-002'], ['TASK-003'], ['TASK-004'], ['TASK-005']]);
});

test('wide parallel requirements produce at least 4 tasks in one layer', () => {
  const tasks = [
    task('TASK-001', []),
    task('TASK-002', ['TASK-001']),
    task('TASK-003', ['TASK-001']),
    task('TASK-004', ['TASK-001']),
    task('TASK-005', ['TASK-001']),
    task('TASK-006', ['TASK-002', 'TASK-003', 'TASK-004', 'TASK-005']),
  ];

  const analysis = analyzeTaskDag(tasks);

  assert.equal(analysis.depth, 3);
  assert.equal(analysis.width, 4);
  assert.deepEqual(analysis.layers[1], ['TASK-002', 'TASK-003', 'TASK-004', 'TASK-005']);
});

test('analyzeTaskDag reports cycles instead of pretending the DAG is valid', () => {
  const analysis = analyzeTaskDag([
    task('TASK-001', ['TASK-003']),
    task('TASK-002', ['TASK-001']),
    task('TASK-003', ['TASK-002']),
  ]);

  assert.equal(analysis.acyclic, false);
  assert.equal(analysis.depth, 0);
  assert.deepEqual(analysis.cyclicTaskIds, ['TASK-001', 'TASK-002', 'TASK-003']);
});

test('requirement coverage is measured from the model output, not the repaired plan', () => {
  const spec = {
    requirements: [
      { id: 'REQ-001', title: 'A', description: 'A' },
      { id: 'REQ-002', title: 'B', description: 'B' },
    ],
  };
  const rawTasks = [task('TASK-001', [], ['src/app.mjs'], ['REQ-001'])];

  const coverage = validateRequirementCoverage(rawTasks, spec);

  assert.deepEqual(coverage.required, ['REQ-001', 'REQ-002']);
  assert.deepEqual(coverage.covered, ['REQ-001']);
  assert.deepEqual(coverage.uncovered, ['REQ-002']);
});

test('structure validation flags oversized tasks and reports depth and width', () => {
  const spec = { requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }] };
  const normalized = [
    task('TASK-001', [], ['src/a.mjs', 'src/b.mjs', 'src/c.mjs']),
    task('TASK-002', ['TASK-001'], ['src/d.mjs', 'src/e.mjs', 'src/f.mjs', 'src/g.mjs']),
  ];

  const report = validateTaskDagStructure({ rawTasks: normalized, tasks: normalized, spec });

  assert.equal(MAX_TASK_WRITE_PATHS, 3);
  assert.equal(report.ok, false);
  assert.deepEqual(report.oversizedTaskIds, ['TASK-002']);
  assert.deepEqual(report.uncoveredRequirementIds, []);
  assert.equal(report.depth, 2);
  assert.equal(report.width, 1);
});

test('analyzeTaskDag keeps self-loops instead of filtering them away', () => {
  const analysis = analyzeTaskDag([
    task('TASK-001', ['TASK-001']),
    task('TASK-002', []),
  ]);

  assert.equal(analysis.acyclic, false);
  assert.deepEqual(analysis.cyclicTaskIds, ['TASK-001']);
});

test('generatePmTaskPlan detects cycles from raw model output after normalization', async () => {
  const llm = {
    async chat() {
      return {
        content: JSON.stringify({
          architecture: { overview: 'cyclic plan' },
          tasks: [
            task('TASK-001', ['TASK-002'], ['src/a.mjs'], ['REQ-001']),
            task('TASK-002', ['TASK-001'], ['src/b.mjs'], ['REQ-001']),
          ],
        }),
        receipt: { model: 'mock' },
      };
    },
  };
  const spec = {
    title: 'D3 cycle',
    persistenceRequired: false,
    requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }],
  };

  const plan = await generatePmTaskPlan({ llm, requirements: 'A', spec });

  assert.equal(plan.structure.ok, false);
  assert.equal(plan.structure.acyclic, false);
  assert.deepEqual(new Set(plan.structure.cyclicTaskIds), new Set(['TASK-001', 'TASK-002']));
  assert.equal(plan.structure.status, 'invalid');
});

test('generatePmTaskPlan exposes a wide parallel layer for the fixed wide sample', async () => {
  const llm = {
    async chat() {
      return {
        content: JSON.stringify({
          architecture: { overview: 'wide plan' },
          tasks: [
            task('TASK-001', [], ['src/a.mjs'], ['REQ-001']),
            task('TASK-002', ['TASK-001'], ['src/b.mjs'], ['REQ-001']),
            task('TASK-003', ['TASK-001'], ['src/c.mjs'], ['REQ-001']),
            task('TASK-004', ['TASK-001'], ['src/d.mjs'], ['REQ-001']),
            task('TASK-005', ['TASK-001'], ['src/e.mjs'], ['REQ-001']),
            task('TASK-006', ['TASK-002', 'TASK-003', 'TASK-004', 'TASK-005'], ['src/f.mjs'], ['REQ-001']),
          ],
        }),
        receipt: { model: 'mock' },
      };
    },
  };
  const spec = {
    title: 'D3 wide',
    persistenceRequired: false,
    requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }],
  };

  const plan = await generatePmTaskPlan({ llm, requirements: 'A', spec });

  assert.equal(plan.structure.ok, true);
  assert.equal(plan.structure.depth, 3);
  assert.equal(plan.structure.width, 4);
  assert.equal(plan.structure.layers[1].length, 4);
});

test('generatePmTaskPlan exposes the measured DAG structure for the model plan', async () => {
  const llm = {
    async chat({ purpose }) {
      assert.equal(purpose, 'pm_task_plan');
      return {
        content: JSON.stringify({
          architecture: { overview: 'free-form DAG' },
          tasks: [
            task('TASK-001', [], ['src/a.mjs'], ['REQ-001']),
            task('TASK-002', ['TASK-001'], ['src/b.mjs'], ['REQ-001']),
            task('TASK-003', ['TASK-002'], ['src/c.mjs'], ['REQ-001']),
            task('TASK-004', ['TASK-003'], ['src/d.mjs'], ['REQ-001']),
            task('TASK-005', ['TASK-004'], ['src/e.mjs'], ['REQ-001']),
          ],
        }),
        receipt: { model: 'mock' },
      };
    },
  };
  const spec = {
    title: 'D3 chain',
    persistenceRequired: false,
    requirements: [{ id: 'REQ-001', title: 'A', description: 'A' }],
  };

  const plan = await generatePmTaskPlan({ llm, requirements: 'A', spec });

  assert.equal(plan.source, 'model');
  assert.equal(plan.structure.depth, 5);
  assert.equal(plan.structure.width, 1);
  assert.equal(plan.structure.ok, true);
  assert.deepEqual(plan.structure.uncoveredRequirementIds, []);
});

test('a truncated PM response gets a compact complete replan with both calls visible before deterministic fallback', async () => {
  const spec = { title: 'Delivery', persistenceRequired: true, requirements: Array.from({ length: 9 },
    (_, i) => ({ id: 'REQ-00' + (i + 1), title: 'Scenario ' + i })) };
  const calls = [], prompts = [], warnings = [];
  const tracer = {
    recordPrompt: (node, item) => prompts.push([node, item.purpose]),
    log: (node, level, code) => warnings.push([node, level, code]),
  };
  const res = { content: '{"tasks":[', finishReason: 'length', receipt: { finishReason: 'length' } };
  const plan = await generatePmTaskPlan({ llm: { async chat(input) {
    calls.push(input);
    if (calls.length === 1) return res;
    return { content: JSON.stringify({ tasks: [
      task('TASK-001', [], ['src/app.mjs'], spec.requirements.slice(0, 5).map(r => r.id)),
      task('TASK-002', ['TASK-001'], ['public/app.js'], spec.requirements.slice(5).map(r => r.id)),
    ] }) };
  } }, spec, requirements: 'Nine business scenarios', tracer });
  assert.equal(plan.source, 'model');
  assert.equal(plan.structure.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].maxOutputTokens > 4096);
  assert.ok(calls[1].maxOutputTokens >= calls[0].maxOutputTokens);
  assert.equal(calls[1].messages.some(m => m.content.includes(res.content)), false);
  assert.deepEqual(prompts, [['planning', 'pm_task_plan'], ['planning', 'pm_task_plan_recover']]);
  assert.deepEqual(warnings[0], ['planning', 'warn', 'plan_truncated']);

  let attempts = 0;
  const fallback = await generatePmTaskPlan({ llm: { async chat() { attempts++; return res; } }, tracer, spec, requirements: 'A' });
  assert.equal(attempts, 2);
  assert.equal(fallback.source, 'fallback');
  assert.deepEqual(warnings.at(-1), ['planning', 'warn', 'plan_fallback']);
});

test('plan review cannot mark a normalized cycle, invented coverage or oversized integration as passed', async () => {
  const { buildPlanReview, normalizeTaskDag } = await import('../lib/agentic/planning.mjs');
  const spec = { requirements: [{ id: 'REQ-001' }, { id: 'REQ-002' }] };
  const rawTasks = [
    task('TASK-001', ['TASK-002']),
    task('TASK-002', ['TASK-001'], ['public/index.html', 'public/app.js', 'public/style.css', 'tests/app.test.mjs']),
  ];
  const tasks = normalizeTaskDag(rawTasks, spec);
  const structure = validateTaskDagStructure({ tasks, rawTasks, spec });
  const review = buildPlanReview(spec, tasks, structure);
  assert.equal(review.passed, false);
  assert.equal(review.hasCycles, true);
  assert.deepEqual(review.oversizedTaskIds, ['TASK-002']);
  assert.deepEqual(review.uncoveredRequirements, ['REQ-002']);
  assert.match(review.summary, /TASK-002.*REQ-002/u);
});

test('a final task combining all UI files with unit tests goes back to planning before coding', async () => {
  const { generateCheckedTaskPlan } = await import('../lib/agentic/planning.mjs');
  const files = ['public/index.html', 'public/app.js', 'public/styles.css', 'tests/app.test.mjs'];
  const spec = { title: 'Integration', requirements: [{ id: 'REQ-001', title: 'First flow' }] };
  const broken = [task('TASK-001'), task('TASK-002', ['TASK-001'], files)];
  const repaired = [task('TASK-001'), task('TASK-002', ['TASK-001'], files.slice(0, 3)),
    task('TASK-003', ['TASK-002'], files.slice(3))];
  const calls = [];
  const plan = await generateCheckedTaskPlan({ spec, requirements: 'Flow', llm: { async chat(input) {
    calls.push(input);
    return { content: JSON.stringify({ tasks: calls.length === 1 ? broken : repaired }) };
  } } });
  assert.equal(plan.structure.ok, true);
  assert.deepEqual(plan.tasks.map(t => t.writePaths.length), [1, 3, 1]);
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(calls[1].messages), /TASK-002.*tests\/app.test.mjs/u);
  await assert.rejects(generateCheckedTaskPlan({ spec, requirements: 'Flow',
    llm: { async chat() { return { content: JSON.stringify({ tasks: broken }) }; } } }), /TASK-002/u);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { generatePmTaskPlan, normalizeTaskDag } from '../lib/agentic/planning.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';

const spec = { title:'Clock',requirements:[{id:'REQ-001',title:'Duration'}],persistenceRequired:false };
const repository = { techStack:'Node.js', existingPaths:['clock.mjs','clock.test.mjs'], testCommands:['npm test'] };
test('existing repository plans preserve a single task and real root-level paths without injecting a web app', async () => {
  const llm = {async chat({messages}) {
    assert.match(messages[1].content,/clock\.test\.mjs/);
    assert.doesNotMatch(messages[0].content,/src\/app\.mjs|full-stack web app/);
    return {content:JSON.stringify({ architecture:{layers:[{name:'lib',files:repository.existingPaths}]},
      tasks:[{id:'TASK-001', title:'Update', requirementIds:['REQ-001'],writePaths:repository.existingPaths}] })};
  }};
  const plan = await generatePmTaskPlan({llm,requirements:'新增分钟换算函数',spec,repository});
  assert.equal(plan.tasks.length,1);
  assert.equal(plan.executionMode,'single_dev');
  assert.deepEqual(plan.tasks[0].writePaths,repository.existingPaths);
  assert.deepEqual(plan.architecture.layers[0].files,repository.existingPaths);
  assert.doesNotMatch(JSON.stringify(plan.architecture),/SQLite|src\/app\.mjs/);
  const review = buildDesignReviewMessages({spec,taskPlan:plan,executionMode:'brownfield'});
  assert.doesNotMatch(review[0].content,/src\/app\.mjs/);
  assert.match(review[0].content,/existing repository/i);
});

test('repository tasks keep safe relative paths and never convert blocked paths into a web entry', () => {
  const raw = [{title:'demo',writePaths:['clock.mjs','/root/escape','C:\\work\\note','../outside','notes/.Git/config','.git','src/.env.local','.codex/config.toml','test/unit.test.js']}];
  assert.deepEqual(normalizeTaskDag(raw,spec,{repository})[0].writePaths,['clock.mjs','test/unit.test.js']);
  assert.deepEqual(normalizeTaskDag(raw,spec)[0].writePaths,['src/app.mjs']);
});

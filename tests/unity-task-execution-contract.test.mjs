import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSpec,validateTaskExecutionContracts } from '../lib/agentic/planning.mjs';
import { runDesignReviewGate,requiredCoverage } from '../lib/agentic/design-review.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';

const file='Assets/Tests/PlayMode/CourtyardJourneyTests.cs';
const tasks=[{id:'TASK-001',milestone:'M1',acceptance:['run CourtyardJourneyTests.cs'],writePaths:['Assets/A.cs']},
  {id:'TASK-007',milestone:'M2',writePaths:[file,'Assets/B.cs']}];

test('journey writer moves forward exclusively and existing paths stay untouched',()=>{
  const result=validateTaskExecutionContracts({tasks});
  assert.ok(result.tasks[0].writePaths.includes(file));
  assert.ok(!result.tasks[1].writePaths.includes(file));
  assert.deepEqual(result.tasks[1].dependsOn,['TASK-001']);
  assert.deepEqual(validateTaskExecutionContracts({tasks,existingPaths:[file]}).tasks,tasks);
  assert.throws(()=>validateTaskExecutionContracts({tasks:[...tasks,{id:'other',writePaths:[file]}]}),{code:'planning_contract_error'});
  assert.throws(()=>validateTaskExecutionContracts({tasks:[{...tasks[0],verification:'Assets/Missing.cs'}]}),{code:'planning_contract_error'});
});

test('runtime verification artifacts in acceptance criteria do not require static git writePaths owners', () => {
  const unityTasks = [{
    id: 'TASK-008',
    milestone: 'M1',
    acceptance: [
      '更新 visual-qa/runtime-proof.json 并无损保留 EXP-01..EXP-06',
      '输出 runtime-proof.json 与 Build/windows-receipt.json 回执',
    ],
    writePaths: ['Assets/Tests/PlayMode/RuntimeProofTests.cs'],
  }];
  const result = validateTaskExecutionContracts({
    tasks: unityTasks,
    repositoryProfile: { engine: 'unity', techStack: 'Unity 6 URP' },
  });
  assert.equal(result.tasks.length, 1);
});

test('fast coverage ignores metadata and distinguishes numeric and behavioral intent',()=>{
  const display={category:'presentation',title:'HUD 显示移动按键控制交互',metadata:'权限'};
  assert.deepEqual(requiredCoverage(display,true),['positive']);
  assert.deepEqual(requiredCoverage({kind:'input',statement:'按键移动'},true),['positive','negative']);
  assert.deepEqual(requiredCoverage({title:'容量上限 10'},true),['positive','boundary']);
  assert.deepEqual(requiredCoverage({category:'ledger'},true),requiredCoverage(display,false));
});

test('retry accurately identifies unchanged plan and carries prior rows',()=>{
  const messages=buildDesignReviewMessages({spec:{},taskPlan:{tasks:[]},priorBlockingFindings:[{code:'qa_coverage'}],
    priorTestPlan:{testMatrix:[{id:'TM-001'}]},planChanged:false,evidenceChanged:true,matrixChanged:true});
  assert.doesNotMatch(messages[0].content,/re-checking a revised plan/u);
  const payload=JSON.parse(messages[1].content);
  assert.equal(payload.changes.planChanged,false);
  assert.equal(payload.priorTestPlan.testMatrix[0].id,'TM-001');
});

test('normalized intent and valid baseline survive mixed matrix repair',async()=>{
  const {spec}=normalizeSpec({title:'Game',requirements:[{id:'REQ-001',title:'HUD',kind:'input',acceptance:['点击按键']}]});
  assert.deepEqual(requiredCoverage(spec.requirements[0],true),['positive','negative']);
  const row={id:'TM-001',reqId:'REQ-001',dimension:'action',scenario:'tap button',expectedResult:'counter increments',viewport:'api',inputType:'positive'};
  const patch={...row,id:'TM-002',inputType:'negative',scenario:'tap disabled button',expectedResult:'counter unchanged'};
  const planning={id:'DR-05',target:'planning',detail:'missing task ownership'};
  const replies={
    design_review_gate:{verdict:'revise',blockingFindings:[planning],testPlan:{testMatrix:[]}},
    design_review_test_plan_audit:{verdict:'pass'},
    design_review_test_plan_repair:{additions:[patch]},
  };
  const llm={async chat({purpose}) { return {content:JSON.stringify(replies[purpose])}; }};
  const taskPlan={tasks:[{id:'TASK-001',requirementIds:['REQ-001'],writePaths:['src/app.mjs']}]};
  const dr=await runDesignReviewGate({llm,spec,taskPlan,workflowTemplate:'fast',priorTestPlan:{testMatrix:[row]}});
  assert.deepEqual(dr.testPlan.testMatrix,[row,patch]);
  assert.ok(dr.blockingFindings.some(f=>f.id==='DR-05'));
  assert.equal(dr.verdict,'revise');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAutoReworkPlan,advanceAutoReworkRound } from '../lib/agentic/workflow/brownfield-runner.mjs';
import { windowsFault, classifyBuildFailure } from '../lib/runtime/unity-windows.mjs';

const snapshot={code:'snapshot_required',path:'Assets/foo.cs'};
const planning={target:'TASK-001.writePaths'};
const spec={target:'spec'};
const qa={code:'qa_coverage'};
const layers=[['planning','spec','design_review','coding','api_test']];
function context(findings) {
  return {state:{designReview:{blockingFindings:findings},brownfield:{worktreePath:'test'}},graph:{sourceCommit:'abc'},
    ac:new AbortController(),run:{},loadSnapshot:async()=>new Map([[snapshot.path,Buffer.from('x'.repeat(8000)+'more')]])};
}
const route=(ctx,counts={},error=Error('review'),node='design_review')=>
  resolveAutoReworkPlan(ctx,node,layers,error,counts,{preCoding:2,postCoding:2});

test('mixed findings supplement without changing ownership',async()=>{
  for (const [items,target] of [[[planning,snapshot,qa],'planning'],[[spec,snapshot],'spec'],[[qa],'design_review']]) {
    const ctx=context(items);
    assert.equal((await route(ctx)).targetNodeId,target);
    if (items.includes(snapshot)) assert.ok(ctx.supplement);
  }
  const ctx=context([spec,snapshot]);
  ctx.state.specFrozen=true;
  assert.equal(await route(ctx),null);
});

test('independent counters allow spec, supplement, planning and QA',async()=>{
  const counts={preCoding:0};
  const ctx=context([]);
  ctx.tracer={log(){}};
  const failures={};
  for (const [finding,bucket] of [[spec,'specRework'],[snapshot,'snapshotExpansion'],[planning,'planningRework'],[qa,'qaRepair']]) {
    ctx.state.designReview={blockingFindings:[finding]};
    const plan=await route(ctx,counts);
    assert.equal(plan.bucket,bucket);
    advanceAutoReworkRound(ctx,plan,'design_review',Error('review'),counts,failures);
    assert.equal(counts[bucket],1);
    assert.equal(ctx.run.topologyDecision.action,'continue');
    if (finding===snapshot) {
      assert.equal(plan.targetNodeId,'design_review');
      ctx.state.snapshotHashes={[snapshot.path]:JSON.parse(ctx.supplement).files[0].evidenceHash};
      await assert.rejects(route(ctx,counts),{code:'platform_evidence_gap'});
    }
  }
  assert.equal(ctx.run.designReworkCount,4);
  assert.deepEqual(ctx.state.preCodingRounds,{specRework:1,planningRework:1,qaRepair:1,snapshotExpansion:1});
});

test('Windows failure ownership precedes message heuristics',async()=>{
  for (const code of ['unity_editor_missing','windows_module_missing','archive_failed','receipt_binding_mismatch','player_capture_unavailable']) {
    assert.equal(await route(context([]),{},windowsFault(Error('compile'),code),'api_test'),null);
  }
  const error=classifyBuildFailure(Error('error CS1002'));
  assert.equal(error.code,'unity_compile_failed');
  assert.equal((await route(context([]),{},error,'api_test')).targetNodeId,'coding');
});

test('milestone_blocked at coding triggers targeted coding auto-rework',async()=>{
  const err=Object.assign(Error('M1 验收阻塞'),{code:'milestone_blocked',recoverable:true});
  const plan=await route(context([]),{postCoding:0},err,'coding');
  assert.equal(plan?.targetNodeId,'coding');
  assert.equal(plan?.phase,'post_coding');
});

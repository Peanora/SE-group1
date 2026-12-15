import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { normalizeWorkflowGraphDraft } from '../lib/agentic/workflow-validator.mjs';
import { repositoryDefaultsForRetry, draftForRepository } from '../lib/agentic/workflow/repository-defaults.mjs';

const projectId = 'temp';
const original = createDefaultWorkflowGraphDraft({ projectId });
const git = {projectId, executionMode: 'brownfield', targetRepoPath: 'D:/demo',sourceCommit:'a'.repeat(40)};
const generated = normalizeWorkflowGraphDraft({...original,...git});
const legacy = {...git,workflowGraph:generated,id:'run-1',status:'failed'};
const lookup = existing => ({store:{getWorkflowDraft:()=>existing},getOrInitDraft:()=>existing ?? original});
const byId = (graph,id) => graph.nodes.find(n=>n.id===id);
test('an unconfigured repository launch uses repository gates, not the default new web application template', () => {
  const graph=draftForRepository(lookup(null),projectId);
  assert.equal(graph.executionMode,'brownfield');
  assert.equal(byId(graph,'e2e_test').enabled,false);
  assert.deepEqual(byId(graph,'review').dependsOn,['api_test']);
  assert.equal(byId(graph,'api_test').enabled,true);
  assert.equal(byId(graph,'release').enabled,true);
  assert.equal(byId(original,'e2e_test').enabled,true);
  assert.deepEqual(draftForRepository(lookup(generated),projectId),generated);
});
test('only a known old generated graph without a custom draft or locked version can be repaired', () => {
  const result = repositoryDefaultsForRetry(lookup(null).store,legacy);
  assert.equal(result.sourceCommit,generated.sourceCommit);
  assert.equal(byId(result,'e2e_test').enabled,false);
  assert.equal(byId(generated,'e2e_test').enabled,true);
  assert.equal(repositoryDefaultsForRetry(lookup(generated).store,legacy),null);
  assert.equal(repositoryDefaultsForRetry(lookup(null).store,{...legacy,workflowVersionId:'locked'}),null);
  const customized=structuredClone(legacy);
  byId(customized.workflowGraph,'review').requireHumanApproval=true;
  assert.equal(repositoryDefaultsForRetry(lookup(null).store,customized),null);
});

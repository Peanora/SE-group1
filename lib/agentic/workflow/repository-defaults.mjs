import { createDefaultWorkflowGraphDraft } from '../../core/contracts.mjs';
import { hashWorkflowGraph, normalizeWorkflowGraphDraft } from '../workflow-validator.mjs';

export function draftForRepository(engine, projectId) {
  if (engine.store.getWorkflowDraft?.(projectId)) return engine.getOrInitDraft(projectId);
  return { ...createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield' }), continuousRework: true };
}

// Older direct launches overlaid the repository coordinates on the default
// greenfield graph. Only recognize that exact shape, never a saved workflow.
export function repositoryDefaultsForRetry(store, run) {
  const graph = run?.workflowGraph;
  if (run?.executionMode !== 'brownfield' || !graph || run.workflowVersionId ||
      graph.baseVersionTag || store.getWorkflowDraft?.(run.projectId)) return null;
  const { projectId, targetRepoPath, sourceCommit } = graph;
  const requirePrdApproval = graph.nodes.find(n => n.id === 'meeting')?.requireHumanApproval;
  const coordinates = { projectId, executionMode: 'brownfield', targetRepoPath, sourceCommit };
  const generated = normalizeWorkflowGraphDraft({
    ...createDefaultWorkflowGraphDraft({ projectId, requirePrdApproval }),
    ...coordinates,
  });
  if (hashWorkflowGraph(generated) !== hashWorkflowGraph(graph)) return null;
  return normalizeWorkflowGraphDraft(createDefaultWorkflowGraphDraft({ ...coordinates, requirePrdApproval }));
}

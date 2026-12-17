import { readPrompt } from './prompt-archive.mjs';
import { stageControlHandlers } from './stage-control.mjs';
import { createServiceState } from './service-state.mjs';
import { createLifecycleHandlers } from './lifecycle.mjs';
import { createPrdApprovalHandlers } from './prd-approval.mjs';
import { createPreviewAndArchiveHandlers } from './preview-service.mjs';
import { createIterationAndCheckpointHandlers } from './iteration.mjs';

/**
 * Stateful server service wrapper for server.mjs (engine: 'agentic').
 * Composes lifecycle, PRD/gate approval, preview/archive, and iteration handlers.
 *
 * @param {import('./service-state.mjs').DeliveryServiceOptions} [options]
 */
export function createAgenticDeliveryService(options = {}) {
  const state = createServiceState(options);
  const lifecycle = createLifecycleHandlers(state);
  const prdApproval = createPrdApprovalHandlers(state, lifecycle.status);
  const previewAndArchive = createPreviewAndArchiveHandlers(state);
  const iterationAndCheckpoints = createIterationAndCheckpointHandlers(state);

  return {
    ...lifecycle,
    ...prdApproval,
    ...previewAndArchive,
    ...iterationAndCheckpoints,
    ...stageControlHandlers(state),
    prompt(run, id, index) {
      return readPrompt(state.archivePaths(run.id).dir, run.nodeTraces?.[id], index);
    },
  };
}

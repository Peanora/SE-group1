import { AGENTIC_WORKFLOW_TEMPLATES } from './planning.mjs';
import {
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
} from './delivery/archive.mjs';
import { createAgenticDeliveryService as createBaseAgenticDeliveryService } from './delivery/service.mjs';
import {
  AGENTIC_BUDGET,
  cleanupDeliveryContext,
  collectDeliveryResult,
  createDeliveryContext,
} from './nodes/context.mjs';
import { EXECUTION_HANDLERS, PRE_CODING_HANDLERS } from './nodes/index.mjs';

export {
  AGENTIC_BUDGET,
  AGENTIC_WORKFLOW_TEMPLATES,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
};

async function runStageHandlers(ctx, handlers) {
  let current = ctx;
  for (const handler of handlers) {
    current = handler.shouldRun(current)
      ? await handler.run(current)
      : (handler.onSkip ? await handler.onSkip(current) : current);
    if (current.terminalResult) return current.terminalResult;
  }
  return null;
}

async function runExecutionAttempts(ctx, handlers) {
  let current = ctx;
  for (let attemptNumber = 1; attemptNumber <= current.limits.maxCodeAttempts; attemptNumber += 1) {
    current.combinedSignal.throwIfAborted();
    current.attemptNumber = attemptNumber;
    current.attemptId = `attempt-${attemptNumber}`;
    current.lastCoding = null;
    current.lastAcceptance = null;
    current.lastSelf = null;
    for (const handler of handlers) {
      if (!handler.shouldRun(current)) continue;
      current = await handler.run(current);
      if (current.terminalResult) return current.terminalResult;
    }
  }
  return collectDeliveryResult(current, {
    status: 'failed',
    phase: 'acceptance',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: `Reached max coding attempts (${current.limits.maxCodeAttempts}) without passing independent acceptance.`,
  });
}

/**
 * Full single-authorization end-to-end white-box SE delivery pipeline scheduler.
 * Delegates each pipeline stage to its node handler under `lib/agentic/nodes/`.
 *
 * @param {import('./nodes/context.mjs').DeliveryOptions} [options]
 * @returns {Promise<Object>}
 */
export async function runAgenticDelivery(options = {}) {
  const ctx = await createDeliveryContext(options);
  try {
    const earlyResult = await runStageHandlers(ctx, PRE_CODING_HANDLERS);
    if (earlyResult) return earlyResult;
    return await runExecutionAttempts(ctx, EXECUTION_HANDLERS);
  } catch (cause) {
    return collectDeliveryResult(ctx, {
      status: 'failed',
      phase: 'error',
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: cause?.message ?? 'Agentic delivery failed.',
    });
  } finally {
    await cleanupDeliveryContext(ctx);
  }
}

/**
 * Create the stateful agentic delivery service bound to `runAgenticDelivery`.
 * @param {Object} [options]
 */
export function createAgenticDeliveryService(options = {}) {
  return createBaseAgenticDeliveryService({
    budget: AGENTIC_BUDGET,
    ...options,
    runDelivery: options.runDelivery ?? runAgenticDelivery,
  });
}

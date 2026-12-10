/**
 * Normalized adapter over the optional greenfield delivery controller.
 * Avoids ad-hoc runtime `typeof` duck-typing across workflow control handlers.
 *
 * @typedef {Object} DeliveryControllerAdapter
 * @property {boolean} available
 * @property {(projectId: string, runId: string) => boolean} requestPause
 * @property {(projectId: string, runId: string) => Promise<Object|null>} resumeFromCheckpoint
 * @property {(projectId: string, runId: string, input: Object, subject?: Object|null) => Promise<Object|null>} approvePrd
 * @property {(projectId: string, runId: string, input: Object, subject?: Object|null) => Promise<Object|null>} approveNodeGate
 * @property {(projectId: string, runId: string, input: Object) => Promise<Object|null>} retryStageNode
 * @property {(projectId: string, runId: string) => Promise<Object|null>} stop
 */

/**
 * Wrap an optional delivery service into a consistent controller interface.
 * @param {Object|null} [service]
 * @returns {DeliveryControllerAdapter}
 */
export function createDeliveryController(service = null) {
  const available = Boolean(service);
  return {
    available,
    requestPause(projectId, runId) {
      return service?.requestPause ? service.requestPause(projectId, runId) : false;
    },
    async resumeFromCheckpoint(projectId, runId) {
      return service?.resumeFromCheckpoint ? service.resumeFromCheckpoint(projectId, runId) : null;
    },
    async approvePrd(projectId, runId, input, subject = null) {
      return service?.approvePrd ? service.approvePrd(projectId, runId, input, subject) : null;
    },
    async approveNodeGate(projectId, runId, input, subject = null) {
      return service?.approveNodeGate ? service.approveNodeGate(projectId, runId, input, subject) : null;
    },
    async retryStageNode(projectId, runId, input) {
      return service?.retryStageNode ? service.retryStageNode(projectId, runId, input) : null;
    },
    async stop(projectId, runId) {
      return service?.stop ? service.stop(projectId, runId) : null;
    },
  };
}

/**
 * Deterministic SE report aggregation facade.
 * Implementation is decomposed under `lib/agentic/reports/{shared,rtm,psp,summary}.mjs`.
 */
export { computeLatencyStats } from './reports/shared.mjs';
export {
  DEFAULT_ENVIRONMENT_FACTORS,
  aggregateRequirementTestResults,
  buildIntegrationTestReport,
  buildRtmMatrix,
  extractReqIdsFromTestName,
  generatePairwiseMatrix,
} from './reports/rtm.mjs';
export {
  DEFECT_AMPLIFICATION_PHASES,
  buildDefectAmplificationStats,
  buildPspPostmortemReport,
  classifyErrorsAndDefects,
  resolveDefectOriginPhase,
} from './reports/psp.mjs';
export {
  buildConsolidatedAppendices,
  buildDeliverySummary,
  buildDiagnosticItems,
  stripSummaryMarkdown,
} from './reports/summary.mjs';
export {
  buildReleaseReceipt,
  projectConsolidatedAppendices,
  projectVerificationAppendix,
} from './reports/projector.mjs';

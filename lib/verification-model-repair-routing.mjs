import { normalizeBrowserScenario } from './browser-scenario-contract.mjs';
import { repairBrowserScenarioShape } from './browser-scenario-repair.mjs';
import { createVerificationModel, verificationModelPolicy } from './verification-model.mjs';
import { verifiedDragResultId } from './verification-obligations.mjs';

export function describeUnverifiedInferredDrag(browser, approvedDragRequirements = []) {
  const approved = new Set(approvedDragRequirements);
  const steps = browser.steps.filter(step => step.op === 'drag' && step.expect !== 'stay' && step.requirementIds.length === 1
    && !approved.has(step.requirementIds[0]) && !verifiedDragResultId(browser, step.requirementIds[0])).slice(0, 3);
  if (!steps.length) return null;
  const labels = steps.map(step => `${step.id}（${step.requirementIds[0]}）`).join('、');
  return `步骤 ${labels} 被解释为换列，但缺少可验证的换列结果。请对照已批准的需求。仅当该需求明确要求同列拖放保留卡片时，使用 expect:"stay" 和精确 sourceText，保留真实拖拽并核对同一卡片仍在原列及适用的数量断言。若需求要求移动，保留默认拖拽并核对目标列中出现同一卡片。保留其他步骤、已批准的换列要求和依赖。`;
}

function proposalAdvice(proposal, request) {
  if (!proposal) return null;
  try {
    const browser = normalizeBrowserScenario(repairBrowserScenarioShape(proposal) ?? proposal, request.requirements.map(({ id }) => id));
    return describeUnverifiedInferredDrag(browser, request.dragRequirements);
  } catch { return null; }
}

export function createVerificationRepairRoutingModel(options) {
  const model = createVerificationModel(options);
  return async request => {
    if (request?.generationStage !== 'browser' || request.task?.dependencyExecution !== true || typeof request.onReceipt !== 'function') {
      return model(request);
    }
    const previousAdvice = proposalAdvice(request.repair?.proposal, request);
    const feedback = previousAdvice && typeof request.retryFeedback === 'string' && request.retryFeedback.trim()
      ? `${request.retryFeedback}\n${previousAdvice}` : null;
    const result = await model(feedback && Buffer.byteLength(feedback) <= verificationModelPolicy.retryFeedbackBytes
      ? { ...request, retryFeedback: feedback } : request);
    // The native adapter has structurally checked the browser draft and saved its original receipt.
    // The controller can now send this specific failure to its regular, receipt-bound repair Agent.
    const advice = proposalAdvice(result.proposal, request);
    if (advice) throw Object.assign(new Error(advice), { code: 'invalid_model_response' });
    return result;
  };
}

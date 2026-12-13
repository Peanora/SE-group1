import { intakeNode } from './intake.mjs';
import { meetingNode } from './meeting.mjs';
import { specNode } from './spec.mjs';
import { planningNode } from './planning.mjs';
import { designReviewNode } from './design-review.mjs';
import { codingNode } from './coding.mjs';
import { acceptanceNode } from './acceptance.mjs';
import { releaseNode } from './release.mjs';
import { createCustomHumanGateHandler } from './human-gate.mjs';

export { createCustomHumanGateHandler };

export const PRE_CODING_HANDLERS = Object.freeze([
  intakeNode,
  meetingNode,
  specNode,
  planningNode,
  designReviewNode,
]);

export const EXECUTION_HANDLERS = Object.freeze([
  codingNode,
  acceptanceNode,
  releaseNode,
]);

export const NODE_HANDLERS_BY_ID = Object.freeze({
  intake: intakeNode,
  meeting: meetingNode,
  spec: specNode,
  planning: planningNode,
  design_review: designReviewNode,
  coding: codingNode,
  acceptance: acceptanceNode,
  release: releaseNode,
});

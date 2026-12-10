import { intakeNode } from './intake.mjs';
import { meetingNode } from './meeting.mjs';
import { specNode } from './spec.mjs';
import { planningNode } from './planning.mjs';
import { designReviewNode } from './design-review.mjs';
import { changeImpactNode } from './change-impact.mjs';
import { codingNode } from './coding.mjs';
import { apiTestNode } from './api-test.mjs';
import { e2eTestNode } from './e2e-test.mjs';
import { reviewNode } from './review.mjs';
import { releaseNode } from './release.mjs';

export const PRE_CODING_HANDLERS = Object.freeze([
  intakeNode,
  meetingNode,
  specNode,
  planningNode,
  designReviewNode,
  changeImpactNode,
]);

export const EXECUTION_HANDLERS = Object.freeze([
  codingNode,
  apiTestNode,
  e2eTestNode,
  reviewNode,
  releaseNode,
]);

export const NODE_HANDLERS_BY_ID = Object.freeze({
  intake: intakeNode,
  meeting: meetingNode,
  spec: specNode,
  planning: planningNode,
  design_review: designReviewNode,
  change_impact: changeImpactNode,
  coding: codingNode,
  api_test: apiTestNode,
  e2e_test: e2eTestNode,
  review: reviewNode,
  release: releaseNode,
});

import { recordBrowserComplete } from '../acceptance.mjs';
import { REVIEW_SEATS } from '../prompts/review.mjs';
import { hasVerificationCandidate, skipVerificationNode, useReviewPanel } from './acceptance.mjs';
import { runVerificationSuite } from './verification-suites.mjs';

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const e2eTestNode = {
  id: 'e2e_test',

  shouldRun(ctx) {
    return hasVerificationCandidate(ctx) && ctx.runE2eTest && !ctx.attemptVerification?.skipE2eForTriage;
  },

  onSkip(ctx) {
    if (!hasVerificationCandidate(ctx)) return ctx;
    if (ctx.attemptVerification?.skipE2eForTriage) {
      return skipVerificationNode(ctx, 'e2e_test', 'L1 api_test 连续两轮相同失败：本轮跳过 e2e_test，转交独立评审甄别代码缺陷与测试脚本问题。');
    }
    return skipVerificationNode(ctx, 'e2e_test', '端到端浏览器测试已按工作流配置跳过（未验证）。');
  },

  run(ctx) {
    const attempt = ctx.attemptNumber;
    const scriptName = `e2e-tests-r${attempt}.test.mjs`;
    ctx.tracer.startNode('e2e_test', {
      attempt,
      summary: '运行 Microsoft Edge 桌面和窄屏端到端测试。',
      inputContext: {
        fromNode: ctx.runApiTest ? 'api_test' : 'coding',
        candidateCommit: ctx.lastCoding.candidateCommit,
        scriptArtifact: scriptName,
      },
    });
    return runVerificationSuite(ctx, {
      id: 'e2e_test', suiteKey: 'browserSuite', scriptName, title: '端到端集成测试样例',
      record(current, browserResult, nodeMetrics) {
        recordBrowserComplete({
          tracer: current.tracer, attempt, round: current.attemptVerification.round, candidateCommit: current.lastCoding.candidateCommit,
          httpScriptName: `http-tests-r${attempt}.test.mjs`, browserScriptName: scriptName,
          scripts: current.attemptVerification.scripts, browserResult,
          reviewEnabled: current.runReview && browserResult.ok,
          seatsCount: useReviewPanel(current) ? REVIEW_SEATS.length : 1, nodeMetrics,
        });
      },
    });
  },
};

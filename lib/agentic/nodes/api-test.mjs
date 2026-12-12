import { recordHttpComplete } from '../acceptance.mjs';
import { hasVerificationCandidate, skipVerificationNode } from './acceptance.mjs';
import { prepareAttemptWorkspace, runVerificationSuite } from './verification-suites.mjs';

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const apiTestNode = {
  id: 'api_test',

  shouldRun(ctx) {
    return hasVerificationCandidate(ctx) && ctx.runApiTest !== false;
  },

  async onSkip(ctx) {
    if (!hasVerificationCandidate(ctx)) return ctx;
    await prepareAttemptWorkspace(ctx);
    return skipVerificationNode(ctx, 'api_test', '自动化接口测试已按工作流配置跳过（未验证）。');
  },

  run(ctx) {
    const attempt = ctx.attemptNumber;
    const scriptName = `http-tests-r${attempt}.test.mjs`;
    ctx.tracer.startNode('api_test', {
      attempt,
      summary: '准备冻结候选的独立验收副本并运行 HTTP/SQLite 测试。',
      inputContext: {
        fromNode: 'coding',
        candidateCommit: ctx.lastCoding.candidateCommit,
        sourceHash: ctx.lastCoding.sourceHash,
        fileList: ctx.lastCoding.files.map(file => file.path),
        reusingPreviousScripts: Boolean(ctx.attemptVerification.scripts?.httpTestCode && !ctx.attemptVerification.suites.api_test?.feedback),
      },
    });
    return runVerificationSuite(ctx, {
      id: 'api_test', suiteKey: 'http', scriptName, title: '自动化接口测试样例',
      record(current, httpResult, nodeMetrics) {
        recordHttpComplete({
          tracer: current.tracer, attempt, round: current.attemptVerification.round, httpScriptName: scriptName,
          browserScriptName: `e2e-tests-r${attempt}.test.mjs`, scripts: current.attemptVerification.scripts,
          httpResult, runE2eTest: ctx.runE2eTest && httpResult.ok, nodeMetrics,
        });
      },
    });
  },
};

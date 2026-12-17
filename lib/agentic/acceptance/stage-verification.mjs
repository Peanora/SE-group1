import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { runPostMergeContractCheck } from '../coder/contract-check.mjs';
import { computeSourceHash, scrubHostPaths } from '../coder/workspace.mjs';
import { executeSelfCheck } from '../coder/stage-loop.mjs';
import { runRuntimeSmoke } from '../coder/self-check.mjs';
import { safeTrace } from '../diagnostics.mjs';
import { runAcceptanceSuiteOnWorkspace } from './runner.mjs';
import { validateAcceptanceScript, ACCEPTANCE_POLICY_HASH } from './validation.mjs';
import { stageFailureType } from '../review/impact.mjs';
import { reviewStageDiff } from '../review/stage-diff-review.mjs';
import { testInventory } from '../test-inventory.mjs';

const brief = (v, workspace) => safeTrace(scrubHostPaths(String(v ?? ''), workspace)).slice(0, 1200);

async function prepareIsolatedWorkspace(ctx, workspace, base, signal, isLegacyWeb, policy) {
  if (isLegacyWeb) await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: base.files, policy });
  if (isLegacyWeb && ctx.sandboxReady && ctx.sandbox && !ctx.runTests) {
    await ctx.sandbox.preflight({ workspace, signal });
  }
}

async function verifyIsolatedWorkspace(workspace, digest, isLegacyWeb, policy) {
  if (isLegacyWeb) await verifyWebShell({ workspace });
  if (computeSourceHash(await readProjectFiles(workspace, policy), policy) !== digest) {
    throw new Error('阶段检查读取的源码与锁定版本不同。');
  }
}

async function isolated(ctx, job, run) {
  const { base, signal } = job;
  signal.throwIfAborted();
  const isLegacyWeb = !ctx.stackProfile || ctx.stackProfile.isLegacyNodeWeb !== false;
  const policy = ctx.stackProfile ? ctx.stackProfile.filePolicy : undefined;
  const workspace = await mkdtemp(path.join(path.dirname(ctx.workspace), 'agentic-stage-check-'));
  let firstFailure;
  try {
    await prepareIsolatedWorkspace(ctx, workspace, base, signal, isLegacyWeb, policy);
    await verifyIsolatedWorkspace(workspace, base.digest, isLegacyWeb, policy);
    const result = await run(workspace);
    if (!result.ok) firstFailure = new Error(result.error || '阶段检查未通过。');
    await verifyIsolatedWorkspace(workspace, base.digest, isLegacyWeb, policy);
    return { ...result, digest: base.digest, commit: base.commit };
  } catch (error) {
    firstFailure ??= error;
    throw firstFailure;
  } finally {
    try {
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
    } catch (cleanupError) {
      if (!firstFailure) throw cleanupError;
      ctx.tracer?.log?.('coding', 'warn', 'stage_cleanup', '检查结束后未能清理临时目录，保留原始失败。', brief(cleanupError.message, workspace));
    }
  }
}

function quickFailure(report, workspace) {
  const problems = [...(report.syntax?.errors ?? []), ...(report.tests?.failures ?? []), ...(report.staticBlockers ?? [])];
  const details = problems.map(p => [p.file, p.name, p.message, p.stack].filter(Boolean).join(' '));
  return {
    error: brief([...details, report.error, report.smoke?.error].filter(Boolean).join('\n') || '缺少真实自测或运行时快检证据。', workspace),
    issue: { paths: problems.map(p => p.file).filter(Boolean) },
  };
}

function browserSmokeRow(browserSmoke) {
  if (!browserSmoke || browserSmoke.skipped) return [];
  return [{
    name: '页面入口与浏览器冒烟',
    passed: !!browserSmoke.ok,
    detail: browserSmoke.ok
      ? `可交互控件 ${browserSmoke.interactiveControls ?? 0} 个，无报错、无溢出`
      : (browserSmoke.error || '浏览器冒烟失败'),
  }];
}

function quickChecks({ syntax = {}, staticBlockers = [], tests = {}, smoke = {} }) {
  return [
    { name: '语法与静态检查', passed: !!syntax.ok && !staticBlockers.length, detail: String(syntax.checked ?? 0) + ' 个文件' },
    { name: '开发自测', passed: !!tests.ok && !tests.skipped, detail: (tests.passed ?? 0) + ' 通过，' + (tests.failed ?? 0) + ' 失败' },
    { name: '启动与冒烟', passed: !!smoke.ok, detail: String(smoke.status ?? '未运行') },
    ...browserSmokeRow(smoke.browserSmoke),
  ];
}

function stageUiPaths(stage, taskPlan) {
  const ids = new Set(stage?.taskIds ?? []);
  const tasks = (taskPlan?.tasks ?? []).filter(t => ids.has(t.id));
  return [...new Set(tasks.flatMap(t => t.writePaths ?? []).filter(p => /^public\/.*\.(?:html?|js|mjs)$/iu.test(p)))];
}

function quickResult(report, job, checks, workspace) {
  const ok = !!(report.ok && report.sourceHash === job.base.digest && report.tests?.passed > 0
    && !report.tests.skipped && report.tests.terminationConfirmed !== false && report.smoke?.terminationConfirmed !== false);
  checks.push(...quickChecks(report));
  return { ok, checks, ...(!ok ? quickFailure(report, workspace) : {}) };
}

export async function quickStageCheck(ctx, job) {
  return isolated(ctx, job, async workspace => {
    const contract = runPostMergeContractCheck({ files: job.base.files, crossModuleContract: ctx.crossModuleContract });
    const checks = [{ name: '模块接口与导入', passed: contract.ok, detail: contract.summary }];
    if (!contract.ok) {
      return { ok: false, checks, error: brief(contract.issues.map(i => i.file + ' ' + i.message).join('\n'), workspace),
        issue: { kind: 'integration', paths: contract.issues.map(i => i.file).filter(Boolean) } };
    }
    const isolatedContext = {
      ...ctx, workspace, combinedSignal: job.signal, signal: job.signal, attempt: 1, adaptive: true,
      taskStatuses: {}, initialFiles: [], feedback: null, selfCheckHistory: [], requireUnitTests: true,
      stageHooks: { reportFailure: job.reportFailure }, lastSelfCheckHash: null, lastSelfCheckPassed: false,
    };
    const report = await executeSelfCheck(isolatedContext);
    ctx.selfCheckHistory.push({ ...report, stage: job.stage.id, commit: job.base.commit });
    return quickResult(report, job, checks, workspace);
  });
}

function collectPreviousTags(previousSuites) {
  const tags = new Set();
  let hasRestart = false;
  for (const suite of previousSuites ?? []) {
    if (!suite?.httpTestCode) continue;
    if (/\brestartApp\s*\(/u.test(suite.httpTestCode)) hasRestart = true;
    for (const name of testInventory(suite.httpTestCode).names) {
      for (const m of name.matchAll(/\[([A-Za-z0-9_-]+)\]/gu)) tags.add(m[1].toUpperCase());
    }
  }
  return { tags, hasRestart };
}

function finalStageMatrix(ctx, stage, ids, previousSuites) {
  const allRows = ctx.testPlan?.testMatrix ?? [];
  const { tags, hasRestart } = collectPreviousTags(previousSuites);
  const rows = allRows.filter(r => {
    if (ids.has(r.reqId)) return true;
    const isNfr = /^NFR-/iu.test(String(r.reqId || ''));
    const isHttp = r.viewport === 'api' || (r.expectedChannel && r.expectedChannel === 'http');
    return isNfr && isHttp && r.id && !tags.has(String(r.id).toUpperCase());
  });
  const needRestart = Boolean(ctx.spec?.persistenceRequired && !hasRestart);
  return { testMatrix: rows, needRestart };
}

function isFinalMilestone(ctx, stage, job) {
  return Boolean(job && (job.isFinalStage || stage.index === (ctx.taskPlan?.stages?.length ?? 1) - 1));
}

function stageDescription(stage, requirements, isFinal, needRestart) {
  const lead = isFinal
    ? '这是最终里程碑的独立黑盒接口验收。除核对本期目标与契约外，请一并覆盖列出的剩余 HTTP 矩阵用例（包含 NFR 持久化/重启核验），以便最终交付直接复用本套用例无需重复生成。'
    : '这是限定里程碑的独立黑盒验收。只核对本期目标、已承诺的接口与验收条件。不要以尚未引入的后续功能为失败依据。严禁对后续阶段才会实现的预留/占位路由编写 501 或 404 占位断言（例如禁止断言未来阶段的 POST/PUT/DELETE 接口必须返回 501），因为这些路由将在后续阶段正式实现，写占位断言会导致跨阶段回归必然失败！';
  return [
    lead, stage.goal, stage.contract, ...stage.acceptance, JSON.stringify(requirements),
    needRestart ? '必须包含至少一条调用 restartApp() 的真实重启持久化接口用例，验证数据与状态在服务重启后完整保持。' : '',
    '针对目标提供真实成功用例和可证伪反例。优先验证约束、失败前后数据及相互作用。每条用例标题必须标注对应的 [REQ-xxx]、[TM-xxx] 及适用 [NFR-xxx] 编号，以便最终验收直接复用本阶段用例。',
  ].filter(Boolean).join('\n');
}

function verificationScope(ctx, stage, job = null, includeFinalNfrs = false) {
  const ids = new Set(stage.requirementIds);
  const requirements = ctx.spec.requirements.filter(r => ids.has(r.id));
  const explicit = new Set(stage.contract.match(/\/api\/[\w/:{}.-]+/gu) ?? []);
  const stageRoutes = (ctx.spec.apiRoutes ?? []).filter(route => [...explicit].some(p => String(route).includes(p)));
  const isFinal = includeFinalNfrs && isFinalMilestone(ctx, stage, job);
  const finalScope = isFinal ? finalStageMatrix(ctx, stage, ids, job.previousSuites) : null;
  const testMatrix = finalScope ? finalScope.testMatrix : (ctx.testPlan?.testMatrix ?? []).filter(r => ids.has(r.reqId));
  const spec = {
    title: ctx.spec.title + ' · ' + stage.id,
    requirements,
    apiRoutes: isFinal ? (ctx.spec.apiRoutes ?? stageRoutes) : stageRoutes,
    features: [stage.goal],
    persistenceRequired: ctx.spec.persistenceRequired,
    technicalConstraints: ctx.spec.technicalConstraints ?? [],
  };
  return { spec, requirements: stageDescription(stage, requirements, isFinal, finalScope?.needRestart), testPlan: { testMatrix } };
}

async function lockSuite(ctx, job, options) {
  if (job.suite) return job.suite;
  const { generateAcceptanceScripts } = await import('../acceptance.mjs');
  const llm = options.verifier(job.base);
  const includeFinalNfrs = Boolean(options.policy?.adaptiveIntake === true || llm?.nativeAgent || llm?.verificationNative);
  const generated = await generateAcceptanceScripts({
    ...verificationScope(ctx, job.stage, job, includeFinalNfrs), llm,
    candidateFiles: job.base.files, signal: job.signal, tracer: ctx.tracer, failFast: options.policy.failFast,
  });
  const suite = {
    id: job.stage.id, policyHash: ACCEPTANCE_POLICY_HASH, httpTestCode: generated.httpTestCode,
    httpHash: generated.httpHash, coverage: generated.coverageSummary, requirementIds: job.stage.requirementIds,
  };
  await job.saveSuite(suite);
  return suite;
}

function checkHttpEvidence(run, suite, cases, missing) {
  return !run.sourceUnchanged || !run.terminationConfirmed ? 'environment'
    : run.scriptSyntaxError || !cases.length || cases.some(c => c.skipped)
      || run.allPassed && missing.length > 0 || run.http?.testedScriptHash !== suite.httpHash
      || run.http?.testedSourceHash !== run.sourceHash ? 'fixture' : null;
}

function passedHttpCases(run, cases, failures) {
  return Boolean(run.allPassed && run.http.passed > 0 && !run.http.failed && !failures.length
    && cases.every(c => c.passed && !c.skipped) && cases.length === run.http.passed);
}

function describeFailure(run, missing, fault, failure, workspace) {
  return fault === 'environment' ? '独立验收环境未确认退出或版本发生变化。'
    : run.allPassed && missing.length ? '独立用例缺少本期主责需求凭据 ' + missing.join('、')
    : brief([failure?.name, failure?.message, run.http?.error].filter(Boolean).join(' ') || '独立验收缺少完整的有效用例。', workspace);
}

function summarizeHttp(run, suite, workspace) {
  const failures = run.http?.failures ?? [];
  const cases = run.http?.cases ?? [];
  const failure = failures[0];
  const missing = suite.requirementIds.filter(id => !cases.some(c => String(c.name).includes('[' + id + ']')));
  const fault = checkHttpEvidence(run, suite, cases, missing);
  const error = describeFailure(run, missing, fault, failure, workspace);
  const requirementIds = suite.requirementIds.filter(id => error.includes(id));
  const ok = !fault && passedHttpCases(run, cases, failures);
  const checks = cases.map(c => ({
    name: brief(c.name, workspace), passed: !!c.passed && !c.skipped, skipped: !!c.skipped,
    stage: suite.id, detail: brief(failures.find(f => f.name === c.name)?.message, workspace),
    steps: (c.requestLog ?? []).slice(-10).map(req => ({
      method: req.method, path: brief(req.path?.split('?')[0], workspace), status: req.status, index: req.stepIndex,
    })),
  }));
  return { ok, checks, error: ok ? null : error, issue: {
    ...(fault ? { kind: fault } : {}), requirementIds: requirementIds.length ? requirementIds : suite.requirementIds,
  } };
}

async function runStageBrowserCheck(ctx, job, active, uiPaths) {
  return isolated(ctx, job, async workspace => {
    const smoke = await runRuntimeSmoke({
      workspace, executable: ctx.executable, startRuntime: ctx.startRuntime,
      browserSmoke: true, signal: job.signal,
    });
    const hasInteractive = !uiPaths.some(p => /\.(?:js|mjs)$/iu.test(p)) || (smoke.browserSmoke?.interactiveControls ?? 0) > 0;
    const ok = Boolean(smoke.ok && smoke.browserSmoke?.ok && hasInteractive);
    const detail = ok
      ? `页面正常加载（控件 ${smoke.browserSmoke?.interactiveControls ?? 0} 个，无报错、无溢出）`
      : brief(smoke.error || smoke.browserSmoke?.error || '页面缺少可交互控件，疑似前端入口未接通。', workspace);
    return {
      ok,
      check: { name: `${active.id} 阶段浏览器页面检查`, passed: ok, stage: active.id, detail },
      error: ok ? null : `阶段浏览器检查未通过：${detail}`,
      issue: ok ? null : { kind: 'business', requirementIds: active.requirementIds, paths: uiPaths },
    };
  });
}

async function confirmStageFailure(result, job, options, execute) {
  const kind = stageFailureType({ ...result.issue, error: result.error });
  if (options.policy.failFast || job.finalReplay || !['business', 'integration'].includes(kind)) return;
  job.signal.throwIfAborted();
  const replay = await execute();
  const failed = result.checks.filter(c => !c.passed && !c.skipped);
  const repeated = !replay.ok && !replay.issue.kind && failed.length > 0 && failed.every(original =>
    replay.checks.some(c => !c.passed && !c.skipped && c.name === original.name && c.detail === original.detail));
  result.reproduction = { confirmed: repeated, receipt: replay.receipt, checks: replay.checks,
    digest: replay.digest, commit: replay.commit, error: replay.error };
  if (!repeated) {
    result.issue.kind = replay.issue.kind === 'environment' ? 'environment' : 'fixture';
    result.error = '同一候选上的独立复现不一致，需先核查用例或环境。原始失败 ' + result.error;
  }
}

async function runStageHttpQa(ctx, job, options, deferred) {
  const suite = await lockSuite(ctx, job, options);
  const checks = [];
  const evidence = [];
  for (const active of [suite, ...(job.previousSuites ?? [])]) {
    if (active.policyHash !== ACCEPTANCE_POLICY_HASH || !validateAcceptanceScript(active.httpTestCode, 'http').ok
      || createHash('sha256').update(active.httpTestCode).digest('hex') !== active.httpHash)
      throw new Error('阶段测试脚本或验收策略已变更，拒绝重放。');
    const execute = () => isolated(ctx, job, async workspace => {
      const stage = ctx.taskPlan.stages.find(s => s.id === active.id);
      const run = await runAcceptanceSuiteOnWorkspace({
        workspace, testPlan: verificationScope(ctx, stage).testPlan, httpTestCode: active.httpTestCode,
        browserTestCode: '', runBrowser: false, executable: ctx.executable, startRuntime: ctx.startRuntime,
        signal: job.signal, onHttpComplete: http => {
          if (!http.ok && options.policy.failFast) job.reportFailure(new Error(brief(
            http.failures?.[0]?.message || http.error || '阶段独立验收未通过', workspace)));
        },
      });
      if (run.sourceHash !== job.base.digest) throw new Error('独立验收使用了不同的源码。');
      const summary = summarizeHttp(run, active, workspace);
      return { ...summary, receipt: {
        stage: active.id, script: active.httpHash, source: run.sourceHash, passed: run.http?.passed ?? 0,
        failed: run.http?.failed ?? 0, sourceUnchanged: run.sourceUnchanged, terminationConfirmed: run.terminationConfirmed,
        requirements: active.requirementIds, names: (run.http?.cases ?? []).filter(c => c.passed && !c.skipped)
          .map(c => String(c.name).match(/\[[A-Za-z0-9_-]+\]/gu)?.join('') || ''),
      } };
    });
    const result = await execute();
    evidence.push(result.receipt);
    checks.push(...result.checks);
    if (!result.ok) {
      await confirmStageFailure(result, job, options, execute);
      return { ...result, checks, suite, evidence, deferred };
    }
    const uiPaths = active.id === suite.id ? stageUiPaths(job.stage, ctx.taskPlan) : [];
    if (uiPaths.length && ctx.browserSmoke) {
      const browserRes = await runStageBrowserCheck(ctx, job, active, uiPaths);
      checks.push(browserRes.check);
      if (!browserRes.ok) return { ...browserRes, checks, suite, evidence, deferred };
    }
  }
  return { ok: true, checks, suite, evidence, deferred, digest: job.base.digest, commit: job.base.commit };
}

function shouldRunStageDiffReview(ctx, job, options) {
  if (isFinalMilestone(ctx, job.stage, job) || options.policy?.failFast || typeof options.reviewer !== 'function') return false;
  const flag = options.policy?.stageDiffReview;
  if (flag === false) return false;
  if (flag === true || options.policy?.adaptiveIntake === true) return true;
  return Boolean(options.reviewer(job.base)?.nativeAgent);
}

function shouldPreAuthorFinalBrowser(ctx, job, options) {
  return isFinalMilestone(ctx, job.stage, job) && !options.policy?.failFast && typeof options.preAuthorBrowser === 'function';
}

// Each suite gets its own process, database and report. A later stage must
// also keep previous milestones working. For non-final stages, a scoped
// read-only diff review runs in parallel with stage HTTP QA so defects surface
// early while the next stage develops in parallel. For the final stage,
// browser E2E script authoring overlaps with final stage HTTP QA on the same
// frozen immutable snapshot.
export async function verifyStage(ctx, job, options) {
  const deferred = [
    ...ctx.taskPlan.stages.slice(job.stage.index + 1).map(s => s.id + ' ' + s.goal),
    '全量浏览器场景、独立审查和交付包复验',
  ];
  const diffPromise = shouldRunStageDiffReview(ctx, job, options)
    ? reviewStageDiff(ctx, job, options)
    : Promise.resolve(null);
  const browserPreAuthorPromise = shouldPreAuthorFinalBrowser(ctx, job, options)
    ? options.preAuthorBrowser(job.base, job.signal).catch(() => null)
    : Promise.resolve(null);
  const [qaResult, diffResult] = await Promise.all([
    runStageHttpQa(ctx, job, options, deferred),
    diffPromise,
    browserPreAuthorPromise,
  ]);
  if (!qaResult.ok) return qaResult;
  if (!diffResult) return qaResult;
  const checks = [...qaResult.checks, diffResult.check];
  if (!diffResult.ok) {
    return {
      ok: false, checks, suite: qaResult.suite, evidence: qaResult.evidence, deferred,
      diffReview: diffResult.diffReview, error: diffResult.error, issue: diffResult.issue,
      digest: job.base.digest, commit: job.base.commit,
    };
  }
  return { ...qaResult, checks, diffReview: diffResult.diffReview };
}

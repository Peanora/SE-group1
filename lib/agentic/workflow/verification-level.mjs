import { VERIFICATION_LEVELS } from '../../core/contracts.mjs';

export const VERIFICATION_LEVEL_LABELS = Object.freeze({
  L1_EXECUTION: 'L1 · 通用执行（仅完成代码修改或静态检查，未运行业务行为验收）',
  L2_ENGINEERING: 'L2 · 工程验证（通过构建、单元测试、原仓回归或探活检查）',
  L3_DOMAIN_ACCEPTANCE: 'L3 · 独立领域验收（通过真实浏览器交互、业务接口契约或独立黑盒契约验收）',
});

const SMOKE_RUNNERS = new Set(['http-smoke-probe', 'static-web', 'browser-extension-mv3']);

function isBrowserHealthProbeSuite(browser) {
  if (!browser || browser.skipped) return false;
  if (browser.probeOnly === true) return true;
  if (browser.verificationKind === 'browser_health_probe') return true;
  return String(browser.runner || '') === 'playwright-universal' && browser.interactionVerified !== true;
}

function isUnverifiedRepoE2eCommand(browser) {
  if (!browser || browser.skipped) return false;
  return String(browser.runner || '') === 'repo-e2e-command' && browser.interactionVerified !== true;
}

function isRealBrowserSuite(browser) {
  if (!browser || browser.skipped || browser.realBrowserExecuted === false) return false;
  if (SMOKE_RUNNERS.has(String(browser.runner || ''))) return false;
  if (isBrowserHealthProbeSuite(browser) || isUnverifiedRepoE2eCommand(browser)) return false;
  if (browser.interactionVerified === false) return false;
  return browser.ok !== false && Number(browser.passed || 0) > 0 && Number(browser.failed || 0) === 0;
}

function isPassingBrowserHealthProbe(browser) {
  if (!isBrowserHealthProbeSuite(browser)) return false;
  return browser.ok !== false && Number(browser.passed || 0) > 0 && Number(browser.failed || 0) === 0;
}

function isPassingRepoCommandE2e(browser) {
  if (!isUnverifiedRepoE2eCommand(browser)) return false;
  return browser.ok !== false && Number(browser.passed || 0) > 0 && Number(browser.failed || 0) === 0;
}

function isSmokeBrowserSuite(browser) {
  if (!browser || browser.skipped) return false;
  if (isBrowserHealthProbeSuite(browser) || isUnverifiedRepoE2eCommand(browser)) return false;
  return browser.realBrowserExecuted === false || SMOKE_RUNNERS.has(String(browser.runner || ''));
}

function isBusinessHttpCase(item) {
  if (!item || item.skipped || item.passed === false || item.ok === false) return false;
  if (item.isReadinessProbe || item.isSmokeProbe) return false;
  return item.evidencePurpose !== 'readiness' && item.evidencePurpose !== 'smoke_probe';
}

function hasVerifiedBusinessHttp(http) {
  if (!http || http.skipped || http.ok === false || Number(http.failed || 0) > 0) return false;
  const cases = Array.isArray(http.cases) ? http.cases : [];
  return cases.some(isBusinessHttpCase);
}

function hasVerifiedContract(contract) {
  if (!contract || contract.skipped) return false;
  return contract.ok === true && Number(contract.passed || 0) > 0 && Number(contract.failed || 0) === 0;
}

function hasUnitTestsPassed(attempt) {
  const tests = attempt && attempt.selfCheck ? attempt.selfCheck.tests : null;
  return Boolean(tests && tests.ok && !tests.skipped && Number(tests.passed || 0) > 0);
}

function hasBrownfieldPassed(brownfieldState) {
  if (!brownfieldState) return false;
  const nested = brownfieldState.brownfield || null;
  return Boolean(
    (brownfieldState.testResult && brownfieldState.testResult.ok)
    || (nested && nested.testResult && nested.testResult.ok)
    || (brownfieldState.releaseVerification && brownfieldState.releaseVerification.ok)
    || (brownfieldState.releaseVerification && brownfieldState.releaseVerification.commitSha),
  );
}

function hasManifestDryRunPassed(projectManifest) {
  const dryRun = projectManifest ? projectManifest.dryRun : null;
  return Boolean(dryRun && (dryRun.testOk || dryRun.buildOk));
}

function hasEngineeringChecks(attempt, brownfieldState, projectManifest) {
  return hasUnitTestsPassed(attempt)
    || hasBrownfieldPassed(brownfieldState)
    || hasManifestDryRunPassed(projectManifest);
}

function collectBrowserScopes(browser, expectsBrowser, verified, unverified, degraded) {
  if (isRealBrowserSuite(browser)) {
    verified.push(`真实浏览器端到端交互（${Number(browser.passed || 0)} 项通过）`);
    return { interactiveOk: true, engineeringOk: true };
  }
  if (isBrowserHealthProbeSuite(browser)) {
    const ok = isPassingBrowserHealthProbe(browser);
    if (ok) verified.push('真实浏览器页面加载与白屏/报错健康探针通过（未执行业务交互）');
    degraded.push('通用浏览器探针仅验证首页加载、无白屏与无脚本报错，未替代业务交互 E2E');
    unverified.push('未执行真实浏览器业务交互（点击、表单提交、持久化）端到端验收');
    return { interactiveOk: false, engineeringOk: ok };
  }
  if (isUnverifiedRepoE2eCommand(browser)) {
    const ok = isPassingRepoCommandE2e(browser);
    if (ok) verified.push(`仓库自定义 E2E 命令通过（${browser.command || 'repo-e2e'}，未确认为真实浏览器交互）`);
    unverified.push('仓库 E2E 命令未声明为真实浏览器交互验收');
    return { interactiveOk: false, engineeringOk: ok };
  }
  if (isSmokeBrowserSuite(browser)) {
    const label = browser.runner === 'browser-extension-mv3' ? 'MV3 Manifest 与 CSP 静态校验' : '首页 HTTP 探活';
    verified.push(`${label}（非真实浏览器交互）`);
    degraded.push(`${label}替代了真实浏览器交互 E2E`);
    unverified.push('未执行真实浏览器渲染、点击与页面报错检测（白屏或脚本异常未被验证）');
    return { interactiveOk: false, engineeringOk: true };
  }
  if (expectsBrowser) unverified.push('未执行真实浏览器端到端交互验收');
  return { interactiveOk: false, engineeringOk: false };
}

function collectHttpScope(http, expectsHttp, verified, unverified) {
  if (hasVerifiedBusinessHttp(http)) {
    verified.push(`独立 HTTP 业务接口验收（${Number(http.passed || 0)} 项通过）`);
    return true;
  }
  if (!expectsHttp) return false;
  if (http && http.readinessOk) verified.push('服务健康检查 / 就绪探活');
  unverified.push('未完成独立 HTTP 业务接口验收');
  return false;
}

function collectContractScope(suite, engines, verified, unverified) {
  if (hasVerifiedContract(suite)) {
    verified.push(`独立黑盒契约验收（${suite.engine || 'contract'}，${Number(suite.passed || 0)} 项通过）`);
    return true;
  }
  if (engines.includes('cli') || engines.includes('package')) {
    unverified.push(`未完成独立 ${engines.includes('cli') ? 'CLI' : 'SDK 装包'} 黑盒契约验收`);
  }
  return false;
}

function collectReleaseScope(releaseVerification, verified, unverified) {
  const cold = releaseVerification ? releaseVerification.coldStart : null;
  if (!cold) return;
  if (cold.passed) verified.push('独立冷启动复验通过');
  else if (cold.skipped) unverified.push('冷启动复验已跳过');
}

function appendManifestUnverified(projectManifest, unverified) {
  const items = projectManifest && Array.isArray(projectManifest.unverifiedScopes) ? projectManifest.unverifiedScopes : [];
  for (const item of items) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (trimmed && !unverified.includes(trimmed)) unverified.push(trimmed);
  }
}

function resolveDeclaredEngines(profile, projectManifest) {
  if (profile && Array.isArray(profile.verificationEngines)) return profile.verificationEngines;
  const caps = projectManifest ? projectManifest.capabilities : null;
  return caps && Array.isArray(caps.verificationEngines) ? caps.verificationEngines : [];
}

function extractSuites(attempt) {
  if (!attempt) return { browser: null, http: null, contract: null };
  return {
    browser: attempt.browser || attempt.browserSuite || null,
    http: attempt.http || null,
    contract: attempt.contract || attempt.contractSuite || null,
  };
}

function resolveLevelCode(hasDomain, hasL2) {
  if (hasDomain) return VERIFICATION_LEVELS[2];
  if (hasL2) return VERIFICATION_LEVELS[1];
  return VERIFICATION_LEVELS[0];
}

function collectMcpScope(mcpVerification, verified, unverified) {
  if (!mcpVerification || mcpVerification.skipped || !mcpVerification.executed) {
    return { domainOk: false, engineeringOk: false };
  }
  const ids = (mcpVerification.results || []).map(r => r.id).join(', ');
  if (!mcpVerification.ok || mcpVerification.failedCount > 0) {
    unverified.push(`MCP 外部宿主验收未通过（${ids || 'mcp'}）`);
    return { domainOk: false, engineeringOk: false };
  }
  if (mcpVerification.highestLevel === 'L3_DOMAIN_ACCEPTANCE') {
    verified.push(`MCP 外部宿主领域验收通过（${ids}）`);
    return { domainOk: true, engineeringOk: true };
  }
  verified.push(`MCP 外部宿主工程验收通过（${ids}）`);
  return { domainOk: false, engineeringOk: true };
}

function extractMcpVerification(input, brownfieldState, attempt) {
  if (input.mcpVerification) return input.mcpVerification;
  if (brownfieldState && brownfieldState.mcpVerification) return brownfieldState.mcpVerification;
  return attempt && attempt.mcpVerification ? attempt.mcpVerification : null;
}

function normalizeLevelInput(input) {
  const src = input || {};
  return {
    profile: src.profile || null,
    attempt: src.attempt || null,
    brownfieldState: src.brownfieldState || null,
    releaseVerification: src.releaseVerification || null,
    projectManifest: src.projectManifest || null,
    mcpVerification: extractMcpVerification(src, src.brownfieldState || null, src.attempt || null),
  };
}

/**
 * Compute honest L1/L2/L3 verification level and explicitly list unverified scopes.
 * @param {any} [input]
 */
export function evaluateVerificationLevel(input = {}) {
  const { profile, attempt, brownfieldState, releaseVerification, projectManifest, mcpVerification } = normalizeLevelInput(input);
  const engines = resolveDeclaredEngines(profile, projectManifest);
  const verifiedScopes = [];
  const unverifiedScopes = [];
  const degradedChecks = [];

  const { browser, http, contract } = extractSuites(attempt);
  const browserScope = collectBrowserScopes(browser, engines.includes('browser'), verifiedScopes, unverifiedScopes, degradedChecks);
  const realBrowserExecuted = browserScope.interactiveOk;
  const httpOk = collectHttpScope(http, engines.includes('http'), verifiedScopes, unverifiedScopes);
  const contractOk = collectContractScope(contract, engines, verifiedScopes, unverifiedScopes);
  const mcp = collectMcpScope(mcpVerification, verifiedScopes, unverifiedScopes);
  const baseEngineeringOk = hasEngineeringChecks(attempt, brownfieldState, projectManifest);

  if (baseEngineeringOk) verifiedScopes.push('工程构建 / 单元测试 / 仓库验证命令通过');
  collectReleaseScope(releaseVerification, verifiedScopes, unverifiedScopes);
  appendManifestUnverified(projectManifest, unverifiedScopes);

  const hasDomain = realBrowserExecuted || httpOk || contractOk || mcp.domainOk;
  const hasL2 = baseEngineeringOk || mcp.engineeringOk || browserScope.engineeringOk || Boolean(http && http.readinessOk);
  const level = resolveLevelCode(hasDomain, hasL2);
  if (level === 'L1_EXECUTION' && unverifiedScopes.length === 0) {
    unverifiedScopes.push('尚未通过可执行构建、单元测试或独立黑盒验收');
  }

  return {
    level,
    label: VERIFICATION_LEVEL_LABELS[level],
    verifiedScopes,
    unverifiedScopes,
    degradedChecks,
    realBrowserExecuted,
    browserHealthProbeExecuted: isPassingBrowserHealthProbe(browser),
  };
}

export function formatVerificationLevelMarkdown(assessment) {
  if (!assessment) return '';
  const lines = [
    '## 诚实验收等级与未验证范围',
    '',
    `- **当前验收等级**：\`${assessment.level}\` — ${assessment.label}`,
    `- **已实测验证**：${assessment.verifiedScopes && assessment.verifiedScopes.length ? assessment.verifiedScopes.join('；') : '无'}`,
    `- **未验证范围**：${assessment.unverifiedScopes && assessment.unverifiedScopes.length ? assessment.unverifiedScopes.join('；') : '无（声明范围内均已实测）'}`,
  ];
  if (assessment.degradedChecks && assessment.degradedChecks.length) {
    lines.push(`- **降级检查说明**：${assessment.degradedChecks.join('；')}`);
  }
  return lines.join('\n');
}

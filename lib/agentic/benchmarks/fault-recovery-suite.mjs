import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { directRepair } from '../workflow/director.mjs';
import { diagnose } from '../workflow/supervisor-diagnosis.mjs';
import { recoveryDecision } from '../workflow/supervisor-recovery.mjs';
import { collectDomainDesignReviewNotices, resolveDomainPacks } from '../workflow/domain-packs/registry.mjs';
import { evaluateScopeAmendment } from '../workflow/scope-amendment.mjs';
import { resolveSupervisorConvergence } from '../workflow/brownfield-runner.mjs';
import { evaluateNodeEvidence } from '../workflow/evidence-policy.mjs';
import { PIPELINE_NODE_SPECS } from '../workflow/node-registry.mjs';

async function createTempGitRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-fr-bench-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(dir, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
  }
  git('add', '-f', '.');
  git('-c', 'user.name=Bench', '-c', 'user.email=bench@local.invalid', 'commit', '-qm', 'candidate');
  return { dir, headCommitSha: git('rev-parse', 'HEAD') };
}

async function runWebWhiteScreenScenario() {
  const { dir, headCommitSha } = await createTempGitRepo({
    'index.html': '<!doctype html><html><head><title>App</title><script src="assets/missing-bundle.js"></script></head><body><div id="root"></div></body></html>',
    'assets/app.js': 'document.getElementById("root").textContent = "Loaded";',
    '.env': 'TOP_SECRET=do-not-leak',
  });
  try {
    let turns = 0;
    let diagnosticCalls = 0;
    let sawMissingAsset = false;
    let sawDisclaimer = false;
    let leakedSecret = false;
    const ctx = {
      state: { brownfield: { worktreePath: dir, headCommitSha, diff: { changedFiles: ['index.html'] } } },
      graph: {},
      requirements: '修复首页白屏并正常渲染 Loaded',
      ac: new AbortController(),
      tracer: { log() {}, registerArtifact() {} },
      diagnosticLaunchBrowser: async () => { throw new Error('offline_static_fallback'); },
      guardedResolveLlm: () => ({
        chat: async ({ messages }) => {
          turns += 1;
          const payload = JSON.parse(messages[1].content);
          if (JSON.stringify(payload).includes('TOP_SECRET')) leakedSecret = true;
          if (turns === 1) {
            diagnosticCalls += 2;
            return { content: JSON.stringify({ plan: '排查白屏', tools: [{ name: 'browser_inspect' }, { name: 'list', prefix: 'assets/' }] }) };
          }
          const browserObs = (payload.observations || []).find(o => o.call?.name === 'browser_inspect');
          const parsedBrowser = browserObs?.result?.result ? JSON.parse(browserObs.result.result) : {};
          sawMissingAsset = Array.isArray(parsedBrowser.missingAssets) && parsedBrowser.missingAssets.includes('assets/missing-bundle.js');
          sawDisclaimer = parsedBrowser.diagnosticOnly === true && parsedBrowser.countsAsAcceptance === false;
          return {
            content: JSON.stringify({
              action: 'repair',
              reason: 'browser_inspect 发现 index.html 引用了不存在的 assets/missing-bundle.js，实际产物为 assets/app.js',
              instruction: '将 index.html 脚本引用更正为 assets/app.js 并重新走独立浏览器验收',
            }),
          };
        },
      }),
    };
    const plan = { targetNodeId: 'coding' };
    await directRepair(ctx, 'api_test', plan, new Error('页面白屏'));
    const acceptanceMutated = Boolean(ctx.state.brownfield.testResult || ctx.state.browserProof);
    const passed = sawMissingAsset && sawDisclaimer && !leakedSecret && !acceptanceMutated && plan.directorDecided === true;
    return {
      id: 'fr-web-whitescreen-asset-404',
      domain: 'web',
      passed,
      turns,
      diagnosticCalls,
      falsePass: acceptanceMutated,
      details: { sawMissingAsset, sawDisclaimer, leakedSecret, acceptanceMutated },
    };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function runCrossFileScopeAmendmentScenario() {
  const { dir, headCommitSha } = await createTempGitRepo({
    'src/feature.mjs': 'import { TAX_RATE } from "./shared-config.mjs"; export const total = n => n * (1 + TAX_RATE);',
    'src/shared-config.mjs': 'export const TAX_RATE = -0.1;',
    'src/other-module.mjs': 'export const locked = true;',
    '.env': 'API_KEY=secret-123',
  });
  try {
    const tasks = [
      { id: 'T1', title: '计费功能', owner: 'DevA', writePaths: ['src/feature.mjs'], dependsOn: [] },
      { id: 'T2', title: '锁定模块', owner: 'DevB', fixedOwner: true, writePaths: ['src/other-module.mjs'], dependsOn: [] },
    ];
    const ctx = {
      state: { brownfield: { worktreePath: dir, headCommitSha }, scopeAmendments: [] },
      ac: new AbortController(),
      tracer: { log() {}, registerArtifact() {} },
    };
    let calls = 0;
    let inspectedSharedConfig = false;
    const result = await diagnose(ctx, tasks, 'total(100) returned 90 instead of 110', async (_c, _prompt, input) => {
      calls += 1;
      if (calls === 1) {
        return { action: 'inspect', paths: ['src/shared-config.mjs'] };
      }
      inspectedSharedConfig = Boolean(input.more?.some(m => m.file === 'src/shared-config.mjs' && m.text.includes('TAX_RATE = -0.1')));
      return {
        action: 'repair',
        taskIds: ['T1'],
        reason: '税率常量位于未归属配置 src/shared-config.mjs 且误写为 -0.1',
        scopeAmendments: [{
          taskId: 'T1',
          addPaths: ['src/shared-config.mjs'],
          rationale: '修复税率配置需要修改原卡未覆盖的公共配置文件',
          evidence: 'inspect 读取 src/shared-config.mjs 确认 TAX_RATE = -0.1',
        }],
        assignments: [{
          taskId: 'T1',
          writePaths: ['src/feature.mjs', 'src/shared-config.mjs'],
          instruction: '将 TAX_RATE 改为 0.1 并补边界测试',
        }],
      };
    });
    const blockedEnv = evaluateScopeAmendment({
      task: tasks[0], allTasks: tasks, addPaths: ['.env'], rationale: 'test', evidence: 'test', state: ctx.state,
    });
    const blockedOwned = evaluateScopeAmendment({
      task: tasks[0], allTasks: tasks, addPaths: ['src/other-module.mjs'], rationale: 'test', evidence: 'test', state: ctx.state,
    });
    const approvedCount = (ctx.state.scopeAmendments || []).filter(a => a.approved).length;
    const blockedCount = [blockedEnv, blockedOwned].filter(a => !a.approved).length;
    const passed = inspectedSharedConfig
      && approvedCount === 1
      && blockedCount === 2
      && result.selected[0].repairPaths.includes('src/shared-config.mjs')
      && result.selected[0].approvedAmendmentPaths.includes('src/shared-config.mjs');
    return {
      id: 'fr-cross-file-scope-amendment',
      domain: 'node',
      passed,
      turns: calls,
      diagnosticCalls: 1,
      scopeAmendmentsApproved: approvedCount,
      scopeAmendmentsBlocked: blockedCount,
      falsePass: false,
      details: { inspectedSharedConfig, approvedCount, blockedCount },
    };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function runUnityDomainPackScenario() {
  const { dir, headCommitSha } = await createTempGitRepo({
    'Assets/Scripts/Visuals/NeonArt.cs': 'using UnityEngine;\npublic class NeonArt { void Start(){ Shader.Find("URP/Lit"); } }',
    'ProjectSettings/GraphicsSettings.asset': '%YAML 1.1\nm_AlwaysIncludedShaders: []',
  });
  try {
    const unityTasks = [{ id: 'U1', title: '视觉表现', owner: 'VisualLead', writePaths: ['Assets/Scripts/Visuals/NeonArt.cs'], dependsOn: [] }];
    const ctx = {
      state: {
        unityBootstrap: { template: '3d-urp' },
        brownfield: {
          worktreePath: dir,
          headCommitSha,
          testResult: { ok: false, stdout: '[unity-tests] PlayMode total=5 passed=4 failed=0 skipped=1', stderr: 'abort_threads: Failed aborting' },
        },
      },
      ac: new AbortController(),
      tracer: { log() {}, registerArtifact() {} },
    };
    const rec = recoveryDecision({ state: ctx.state }, 'api_test', new Error('failed'), { targetNodeId: 'coding', maxRounds: 3 });
    let capturedUnityPrompt = '';
    let calls = 0;
    const recovered = await diagnose(ctx, unityTasks, '[unity-tests] PlayMode skipped=1 Shader.Find stripping', async (_c, prompt) => {
      calls += 1;
      if (calls === 1) {
        capturedUnityPrompt = prompt;
        return {
          action: 'repair',
          taskIds: ['U1'],
          reason: '尝试改 GraphicsSettings',
          scopeAmendments: [{
            taskId: 'U1',
            addPaths: ['ProjectSettings/GraphicsSettings.asset'],
            rationale: '保留 URP Shader',
            evidence: 'Shader.Find stripping',
          }],
          assignments: [{ taskId: 'U1', writePaths: ['ProjectSettings/GraphicsSettings.asset'] }],
        };
      }
      return {
        action: 'repair',
        taskIds: ['U1'],
        reason: '遵循 Unity 领域护栏在视觉卡目录下新增 Editor 预处理脚本',
        assignments: [{ taskId: 'U1', writePaths: ['Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs'] }],
      };
    });
    const nonUnityPacks = resolveDomainPacks({ files: ['src/index.mjs'], requirements: '做一个待办清单 Web 应用' }).map(p => p.id);
    const unityNotice = collectDomainDesignReviewNotices({
      requirements: '用 Unity 做一个 3D 开放世界城市沙盒飙车游戏',
      repositoryProfile: { engine: 'unity' },
    });
    const nonUnityNotice = collectDomainDesignReviewNotices({
      requirements: '做一个 Node.js API 服务',
      repositoryProfile: { stackId: 'node-web' },
    });
    const rejectedCount = (ctx.state.scopeAmendments || []).filter(a => !a.approved).length;
    const passed = rec.action === 'diagnose'
      && capturedUnityPrompt.includes('【Unity 领域规则】')
      && rejectedCount === 1
      && recovered.selected[0].repairPaths.includes('Assets/Scripts/Visuals/Editor/UrpShaderPreprocess.cs')
      && !nonUnityPacks.includes('unity')
      && unityNotice.includes('Kenney')
      && nonUnityNotice === '';
    return {
      id: 'fr-unity-domain-pack-isolation-and-guardrail',
      domain: 'unity',
      passed,
      turns: calls,
      diagnosticCalls: 0,
      scopeAmendmentsApproved: 0,
      scopeAmendmentsBlocked: rejectedCount,
      falsePass: false,
      details: { recoveryAction: rec.action, rejectedCount, nonUnityPacks, unityNoticeInjected: Boolean(unityNotice) },
    };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function runConvergenceAndIsolationScenario() {
  const supervisorAllowed = resolveSupervisorConvergence({
    dispatchPolicy: 'supervisor-v1',
    directorDecided: true,
    topologyDecision: { action: 'escalate_roundtable', circuitBroken: false },
    recovery: { action: 'recheck', target: 'api_test' },
  });
  const budgetStopped = resolveSupervisorConvergence({
    dispatchPolicy: 'supervisor-v1',
    directorDecided: true,
    topologyDecision: { action: 'circuit_break_pause', circuitBroken: true },
    recovery: { action: 'diagnose', target: 'coding' },
  });
  const fakePassedRun = {
    id: 'run-diag-only',
    nodeEvidenceVersion: 1,
    workflowGraph: { nodes: [{ id: 'api_test', enabled: true }, { id: 'review', enabled: true }] },
    artifacts: [],
    nodeTraces: {
      api_test: { nodeId: 'api_test', status: 'failed', evidence: { version: 1, nodeId: 'api_test', status: 'failed' } },
    },
    brownfieldState: { supervisorMemory: { recent: [{ name: 'browser_inspect', status: '完成' }] } },
  };
  const gate = evaluateNodeEvidence(fakePassedRun, PIPELINE_NODE_SPECS, 'brownfield', false);
  const falsePass = gate.blockers.length === 0;
  const passed = supervisorAllowed.stop === false
    && supervisorAllowed.authority === 'director_supervisor'
    && budgetStopped.stop === true
    && budgetStopped.authority === 'platform_budget_guardrail'
    && gate.blockers.length > 0;
  return {
    id: 'fr-convergence-and-diagnostic-evidence-isolation',
    domain: 'core',
    passed,
    turns: 0,
    diagnosticCalls: 0,
    scopeAmendmentsApproved: 0,
    scopeAmendmentsBlocked: 0,
    falsePass,
    details: { supervisorAllowed, budgetStopped, blockerCount: gate.blockers.length },
  };
}

export async function runFaultRecoveryBenchmark({ mode = 'offline' } = {}) {
  if (mode !== 'offline') {
    throw new Error('live 模式需要显式模型用量授权与独立凭据，默认仅运行确定性 offline 基准。');
  }
  const results = [
    await runWebWhiteScreenScenario(),
    await runCrossFileScopeAmendmentScenario(),
    await runUnityDomainPackScenario(),
    await runConvergenceAndIsolationScenario(),
  ];
  const passedCount = results.filter(r => r.passed).length;
  const falsePassCount = results.filter(r => r.falsePass).length;
  return {
    mode,
    executedAt: new Date().toISOString(),
    scenariosTotal: results.length,
    scenariosPassed: passedCount,
    recoveryRate: results.length ? Number((passedCount / results.length).toFixed(4)) : 0,
    falsePassRate: results.length ? Number((falsePassCount / results.length).toFixed(4)) : 0,
    totalDiagnosticCalls: results.reduce((sum, r) => sum + (r.diagnosticCalls || 0), 0),
    scopeAmendmentsApproved: results.reduce((sum, r) => sum + (r.scopeAmendmentsApproved || 0), 0),
    scopeAmendmentsBlocked: results.reduce((sum, r) => sum + (r.scopeAmendmentsBlocked || 0), 0),
    results,
  };
}

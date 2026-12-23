import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  classifyDomainFailure,
  collectDomainDesignReviewNotices,
  collectDomainDiagnosisHints,
  registerDomainPack,
  resolveDomainPacks,
  unregisterDomainPack,
} from '../lib/agentic/workflow/domain-packs/registry.mjs';
import { unityDomainPack } from '../lib/agentic/workflow/domain-packs/unity.mjs';
import {
  effectiveTaskWritePaths,
  evaluateScopeAmendment,
  recordScopeAmendment,
} from '../lib/agentic/workflow/scope-amendment.mjs';
import {
  runDiagnosticBrowserInspect,
  runDiagnosticCommand,
  validateDiagnosticCommand,
} from '../lib/agentic/workflow/diagnostic-sandbox.mjs';
import { runSupervisorAgent } from '../lib/agentic/workflow/supervisor-agent.mjs';
import { buildDiagnosisPrompt, diagnose, inspectSources } from '../lib/agentic/workflow/supervisor-diagnosis.mjs';
import { operateTeam } from '../lib/agentic/workflow/company-supervisor.mjs';
import { resolveSupervisorConvergence } from '../lib/agentic/workflow/brownfield-runner.mjs';
import { runFaultRecoveryBenchmark } from '../lib/agentic/benchmarks/fault-recovery-suite.mjs';

async function createRepo(t, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-autonomy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(dir, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
  }
  git('add', '-f', '.');
  git('-c', 'user.name=QA', '-c', 'user.email=qa@local.invalid', 'commit', '-qm', 'base');
  return { dir, headCommitSha: git('rev-parse', 'HEAD') };
}

test('Unity Domain Pack activates only for Unity signals and keeps non-Unity diagnosis prompts clean', () => {
  const nonUnity = buildDiagnosisPrompt({ state: {} }, [{ id: 'T1', writePaths: ['src/app.mjs'] }], 'TypeError: x is undefined');
  assert.deepEqual(nonUnity.activeDomainPacks, []);
  assert.doesNotMatch(nonUnity.prompt, /UrpShaderPreprocess|GraphicsSettings|\.asmdef|松绳|【Unity 领域规则】/u);

  const unity = buildDiagnosisPrompt(
    { state: { unityBootstrap: { template: '3d-urp' } } },
    [{ id: 'U1', writePaths: ['Assets/Scripts/Player.cs'] }],
    'Assets/Scripts/Player.cs(10,2): error CS0103',
  );
  assert.deepEqual(unity.activeDomainPacks, ['unity']);
  assert.match(unity.prompt, /【Unity 领域规则】/u);
  assert.match(unity.prompt, /IPreprocessBuildWithReport/u);

  const verdict = classifyDomainFailure({
    state: {},
    text: '[unity-tests] PlayMode total=4 passed=3 failed=0 skipped=1',
    result: { ok: false },
  });
  assert.equal(verdict?.packId, 'unity');
  assert.equal(verdict?.kind, 'source_error');
  assert.equal(verdict?.needsDiagnosis, true);

  const unityNotice = collectDomainDesignReviewNotices({
    requirements: '用 Unity 做一个 3D 开放世界城市沙盒飙车游戏',
    repositoryProfile: { engine: 'unity' },
  });
  assert.match(unityNotice, /Kenney/u);
  assert.equal(collectDomainDesignReviewNotices({ requirements: '纯 Node 工具库', repositoryProfile: { stackId: 'node-cli' } }), '');
});

test('custom Domain Pack can be registered and unregistered without touching core code', () => {
  registerDomainPack({
    id: 'custom-rust-test',
    name: 'Rust Test Pack',
    priority: 50,
    detect: ({ files = [] }) => files.some(f => f.endsWith('.rs')),
    diagnosisHints: () => ['【Rust 测试规则】核对 Cargo.toml feature flags。'],
  });
  try {
    const packs = resolveDomainPacks({ files: ['src/main.rs'] }).map(p => p.id);
    assert.ok(packs.includes('custom-rust-test'));
    const { hints } = collectDomainDiagnosisHints({ files: ['src/main.rs'] });
    assert.ok(hints.some(h => h.includes('Cargo.toml')));
  } finally {
    unregisterDomainPack('custom-rust-test');
  }
  assert.ok(!resolveDomainPacks({ files: ['src/main.rs'] }).some(p => p.id === 'custom-rust-test'));
  assert.equal(unityDomainPack.id, 'unity');
});

test('scope amendment approves unowned repo files with evidence and rejects secrets, harness, owned cards, and Unity protected configs', () => {
  const t1 = { id: 'T1', owner: 'DevA', writePaths: ['src/feature.mjs'] };
  const t2 = { id: 'T2', owner: 'DevB', fixedOwner: true, writePaths: ['src/auth.mjs'] };
  const ok = evaluateScopeAmendment({
    task: t1,
    allTasks: [t1, t2],
    addPaths: ['vite.config.ts'],
    rationale: '修复构建资源 base 路径',
    evidence: 'browser_inspect 检测到 assets/app.js 404',
  });
  assert.equal(ok.approved, true);
  assert.deepEqual(ok.approvedPaths, ['vite.config.ts']);

  const missingEvidence = evaluateScopeAmendment({ task: t1, allTasks: [t1, t2], addPaths: ['vite.config.ts'], rationale: 'fix', evidence: '' });
  assert.equal(missingEvidence.approved, false);
  assert.equal(missingEvidence.rejected[0].code, 'missing_evidence');

  for (const forbidden of ['.env', '../escape.mjs', '.git/config', 'scripts/run-unity-tests.mjs', '_taskflow_supplement.test.mjs']) {
    const res = evaluateScopeAmendment({ task: t1, allTasks: [t1, t2], addPaths: [forbidden], rationale: 'r', evidence: 'e' });
    assert.equal(res.approved, false, `expected ${forbidden} to be rejected`);
  }

  const ownedConflict = evaluateScopeAmendment({ task: t1, allTasks: [t1, t2], addPaths: ['src/auth.mjs'], rationale: 'r', evidence: 'e' });
  assert.equal(ownedConflict.approved, false);
  assert.equal(ownedConflict.rejected[0].code, 'owned_by_other_card');

  const unityCard = { id: 'U1', owner: 'Visual', writePaths: ['Assets/Scripts/Visuals/Art.cs'] };
  const unityBlocked = evaluateScopeAmendment({
    task: unityCard,
    allTasks: [unityCard],
    addPaths: ['ProjectSettings/GraphicsSettings.asset'],
    rationale: 'fix shader',
    evidence: 'Shader.Find missing',
  });
  assert.equal(unityBlocked.approved, false);
  assert.equal(unityBlocked.rejected[0].code, 'domain_guardrail_blocked');
  assert.match(unityBlocked.rejected[0].suggestion || '', /IPreprocessBuildWithReport/u);

  const artifacts = [];
  const ctx = { state: {}, tracer: { log() {}, registerArtifact: a => artifacts.push(a) } };
  recordScopeAmendment(ctx, ok);
  assert.equal(ctx.state.scopeAmendments.length, 1);
  assert.equal(artifacts[0].name, 'scope-amendments.json');
  assert.deepEqual(effectiveTaskWritePaths({ ...t1, approvedAmendmentPaths: ok.approvedPaths }), ['src/feature.mjs', 'vite.config.ts']);
});

test('diagnostic sandbox runs isolated read-only commands and browser asset inspection without touching live repo or acceptance', async t => {
  const { dir, headCommitSha } = await createRepo(t, {
    'index.html': '<!doctype html><html><head><title>Broken</title><script src="assets/missing.js"></script></head><body></body></html>',
    'src/calc.mjs': 'export const add = (a, b) => a + b;\n',
    '.env': 'SECRET_TOKEN=hidden',
  });
  await writeFile(path.join(dir, 'src/calc.mjs'), 'export const add = () => 999;\n', 'utf8');

  assert.throws(() => validateDiagnosticCommand('rm', ['-rf', '.']), /不允许执行命令/u);
  assert.throws(() => validateDiagnosticCommand('node', ['-e', 'fetch("https://evil.example")']), /拒绝/u);
  assert.throws(() => validateDiagnosticCommand('git', ['commit', '-m', 'x']), /只读 git/u);

  const cmdRes = await runDiagnosticCommand({
    repoPath: dir,
    commit: headCommitSha,
    command: 'node',
    args: ['-e', 'import("./src/calc.mjs").then(m => console.log("SUM=" + m.add(2, 3)))'],
  });
  assert.equal(cmdRes.diagnosticOnly, true);
  assert.equal(cmdRes.countsAsAcceptance, false);
  assert.equal(cmdRes.exitCode, 0);
  assert.match(cmdRes.stdout, /SUM=5/u);

  const browserRes = await runDiagnosticBrowserInspect({
    repoPath: dir,
    commit: headCommitSha,
    launchBrowser: async () => { throw new Error('use_static_fallback'); },
  });
  assert.equal(browserRes.diagnosticOnly, true);
  assert.equal(browserRes.countsAsAcceptance, false);
  assert.equal(browserRes.staticFallback, true);
  assert.deepEqual(browserRes.missingAssets, ['assets/missing.js']);
});

test('supervisor agent can invoke inspect_failure, diagnose_command, and browser_inspect in ReAct turns and stays safe on blocked commands', async t => {
  const { dir, headCommitSha } = await createRepo(t, {
    'index.html': '<!doctype html><script src="missing.js"></script>',
    'src/lib.mjs': 'export const value = 42;\n',
    '.env': 'PRIVATE_KEY=do_not_expose',
  });
  const ctx = {
    state: {
      brownfield: {
        worktreePath: dir,
        headCommitSha,
        diff: { changedFiles: ['index.html'] },
        testResult: { ok: false, exitCode: 1, stderr: 'white screen' },
      },
    },
    ac: new AbortController(),
    tracer: { log() {} },
    diagnosticLaunchBrowser: async () => { throw new Error('fallback'); },
  };
  let turn = 0;
  let capturedObs = [];
  const llm = {
    async chat({ messages }) {
      turn += 1;
      assert.doesNotMatch(messages[1].content, /do_not_expose/u);
      if (turn === 1) {
        return {
          content: JSON.stringify({
            plan: '检查失败摘要、浏览器资源和沙箱诊断命令',
            tools: [
              { name: 'inspect_failure' },
              { name: 'browser_inspect' },
              { name: 'diagnose_command', command: 'node', args: ['--check', 'src/lib.mjs'] },
              { name: 'diagnose_command', command: 'rm', args: ['-rf', '.'] },
            ],
          }),
        };
      }
      capturedObs = JSON.parse(messages[1].content).observations || [];
      return { content: JSON.stringify({ action: 'repair', reason: 'missing.js 404' }) };
    },
  };
  const { answer } = await runSupervisorAgent(ctx, { llm, revision: { repoPath: dir, commit: headCommitSha } });
  assert.equal(answer.action, 'repair');
  assert.equal(capturedObs.length, 4);
  assert.match(capturedObs[0].result.result, /"diagnosticOnly":true/u);
  assert.match(capturedObs[1].result.result, /missing\.js/u);
  assert.match(capturedObs[2].result.result, /"exitCode":0/u);
  assert.match(capturedObs[3].result.error, /不允许执行命令/u);
});

test('diagnose can inspect non-card config files, approve scope amendment, and flow amended paths into operateTeam worker assignment', async t => {
  const { dir, headCommitSha } = await createRepo(t, {
    'src/app.mjs': 'export const ok = true;\n',
    'config/routes.json': '{"basePath":"/broken"}\n',
    '.env': 'SECRET=1',
  });
  const tasks = [{ id: 'T1', title: '页面路由', owner: 'DevA', writePaths: ['src/app.mjs'], dependsOn: [] }];
  const ctx = {
    state: { brownfield: { worktreePath: dir, headCommitSha } },
    ac: new AbortController(),
    tracer: { log() {}, registerArtifact() {} },
  };

  const inspected = await inspectSources(ctx, tasks, 'basePath broken', ['config/routes.json']);
  assert.equal(inspected.length, 1);
  assert.match(inspected[0].text, /"basePath":"\/broken"/u);
  await assert.rejects(() => inspectSources(ctx, tasks, 'x', ['.env']), /范围/u);

  const repaired = await diagnose(ctx, tasks, '404 on /broken', async () => ({
    action: 'repair',
    taskIds: ['T1'],
    reason: 'basePath 配置错误',
    scopeAmendments: [{
      taskId: 'T1',
      addPaths: ['config/routes.json'],
      rationale: '需修正路由配置文件中的 basePath',
      evidence: 'inspectSources 确认 config/routes.json 中 basePath 为 /broken',
    }],
    assignments: [{ taskId: 'T1', writePaths: ['src/app.mjs', 'config/routes.json'], instruction: '修正 basePath' }],
  }));

  let dispatchedWritePaths = [];
  const teamState = { workers: [], receipts: [], fallbackIds: [], completedTaskIds: new Set() };
  const failure = await operateTeam({
    state: teamState,
    tasks: repaired.selected,
    width: 1,
    select: xs => xs,
    cleanup() {},
    dispatch() {},
    save() {},
    summary: w => w,
    merge: () => [],
    head: () => headCommitSha,
    run: async assigned => {
      dispatchedWritePaths = assigned.writePaths;
      return { taskId: assigned.id, status: 'passed', receipts: [] };
    },
  });
  assert.equal(failure, null);
  assert.deepEqual(dispatchedWritePaths.sort(), ['config/routes.json', 'src/app.mjs']);
});

test('resolveSupervisorConvergence honors supervisor-v1 decisions while preserving hard budget circuit breaks', () => {
  const nonV1 = resolveSupervisorConvergence({
    dispatchPolicy: 'default',
    directorDecided: false,
    topologyDecision: { action: 'escalate_roundtable', circuitBroken: false },
    recovery: { action: 'recheck', target: 'api_test' },
  });
  assert.equal(nonV1.stop, true);

  const v1 = resolveSupervisorConvergence({
    dispatchPolicy: 'supervisor-v1',
    directorDecided: true,
    topologyDecision: { action: 'escalate_roundtable', circuitBroken: false },
    recovery: { action: 'recheck', target: 'api_test' },
  });
  assert.equal(v1.stop, false);
  assert.equal(v1.authority, 'director_supervisor');

  const budgetHardStop = resolveSupervisorConvergence({
    dispatchPolicy: 'supervisor-v1',
    directorDecided: true,
    topologyDecision: { action: 'circuit_break_pause', circuitBroken: true },
    recovery: { action: 'diagnose', target: 'coding' },
  });
  assert.equal(budgetHardStop.stop, true);
  assert.equal(budgetHardStop.authority, 'platform_budget_guardrail');
});

test('offline fault-recovery benchmark suite passes 4/4 scenarios with 0% false pass rate', async () => {
  const report = await runFaultRecoveryBenchmark({ mode: 'offline' });
  assert.equal(report.scenariosTotal, 4);
  assert.equal(report.scenariosPassed, 4);
  assert.equal(report.recoveryRate, 1);
  assert.equal(report.falsePassRate, 0);
  assert.ok(report.totalDiagnosticCalls >= 3);
  assert.ok(report.scopeAmendmentsApproved >= 1);
  assert.ok(report.scopeAmendmentsBlocked >= 3);
});

test('isInspectableRepoPath allows read-only inspection of verification scripts while isProtectedOrSensitivePath still blocks write amendments', async () => {
  const { isInspectableRepoPath, isProtectedOrSensitivePath } = await import('../lib/agentic/workflow/scope-amendment.mjs');
  assert.equal(isInspectableRepoPath('scripts/run-unity-tests.mjs').blocked, false);
  assert.equal(isProtectedOrSensitivePath('scripts/run-unity-tests.mjs').blocked, true);
  assert.equal(isInspectableRepoPath('.env').blocked, true);
  assert.equal(isInspectableRepoPath('../outside.mjs').blocked, true);
});

test('Unity Domain Pack routes missing runtime-proof.json to PlayMode capture diagnosis and hints TASKFLOW_CANDIDATE_COMMIT', () => {
  const verdict = classifyDomainFailure({
    state: { unityBootstrap: true },
    text: '运行态证明未通过 缺少有效运行态证明 visual-qa/runtime-proof.json',
    result: { ok: true },
  });
  assert.equal(verdict?.packId, 'unity');
  assert.equal(verdict?.kind, 'source_error');
  assert.equal(verdict?.needsDiagnosis, true);

  const { hints } = collectDomainDiagnosisHints({
    state: { unityBootstrap: true },
    feedback: '缺少有效运行态证明 visual-qa/runtime-proof.json',
  });
  assert.ok(hints.some(h => h.includes('TASKFLOW_CANDIDATE_COMMIT') && h.includes('visual-qa/runtime-proof.json')));
});

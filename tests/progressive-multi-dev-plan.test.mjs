import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assessScopeProfile, formatScopeGuidance } from '../lib/agentic/spec/scope-profile.mjs';
import {
  analyzeParallelPlan,
  isSharedEntryPath,
  normalizeMaxParallelDevs,
  selectDisjointParallelBatch,
} from '../lib/agentic/coder/parallel-plan.mjs';
import { buildPlanReview, generatePmTaskPlan } from '../lib/agentic/planning.mjs';
import { runPostMergeContractCheck } from '../lib/agentic/coder/contract-check.mjs';
import { buildRepoMap, implementedReturnIndex } from '../lib/agentic/coder/interface-index.mjs';
import { resolveWorktreeAllocation, WIN_MAX_WORKTREE_GIT_DIR_BYTES } from '../lib/runtime/git-worktree.mjs';
import {
  createAsyncSemaphore,
  runCommandInDocker,
  startDockerHttpRuntime,
} from '../lib/runtime/docker-runtime.mjs';
import { planBrownfieldParallelLayers } from '../lib/agentic/parallel-coder.mjs';

test('Stage 0: assessScopeProfile distinguishes light, medium, and complex tiers without breaking existing sizing', () => {
  const light = assessScopeProfile({ requirements: '个人待办清单，增删改查。' });
  assert.equal(light.tier, 'light');
  assert.equal(light.recommendedMaxParallelDevs, 1);

  const medium = assessScopeProfile({
    requirements: '共享设备预约与候补调度系统，支持普通成员和调度员登录、并发预约冲突控制与候补队列自动晋升。',
  });
  assert.equal(medium.tier, 'medium');
  assert.equal(medium.recommendedMaxParallelDevs, 1);

  const complex = assessScopeProfile({
    requirements: '企业多模块运营管理平台，含后台管理与多角色权限认证、审批工作流与派单队列、库存与账单子系统。' + '详细规则说明。'.repeat(50),
    spec: {
      requirements: Array.from({ length: 14 }, (_, i) => ({ id: `REQ-${String(i + 1).padStart(3, '0')}` })),
      apiRoutes: Array.from({ length: 14 }, (_, i) => `GET /api/mod${i}`),
    },
  });
  assert.equal(complex.tier, 'complex');
  assert.equal(complex.parallelRecommended, true);
  assert.equal(complex.recommendedMaxParallelDevs, 2);
  assert.match(formatScopeGuidance(complex, 'planning'), /diamond-shaped DAG/u);
});

test('Stage 0: analyzeParallelPlan identifies diamond-compliant parallel groups and blocks shared-entry / overlapping paths', () => {
  const diamondTasks = [
    { id: 'TASK-001', title: 'DB schema', dependsOn: [], writePaths: ['src/db.mjs'] },
    { id: 'TASK-002', title: 'Orders module', dependsOn: ['TASK-001'], writePaths: ['src/orders.mjs', 'tests/orders.test.mjs'] },
    { id: 'TASK-003', title: 'Users module', dependsOn: ['TASK-001'], writePaths: ['src/users.mjs', 'tests/users.test.mjs'] },
    { id: 'TASK-004', title: 'App integration', dependsOn: ['TASK-002', 'TASK-003'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/app.test.mjs'] },
  ];
  const diamond = analyzeParallelPlan({ tasks: diamondTasks });
  assert.equal(diamond.eligible, true);
  assert.equal(diamond.diamondCompliant, true);
  assert.equal(diamond.maxSuggestedConcurrency, 2);
  assert.equal(diamond.parallelTaskCount, 2);
  assert.equal(diamond.taskRolesById['TASK-001'], 'foundation');
  assert.equal(diamond.taskRolesById['TASK-002'], 'module');
  assert.equal(diamond.taskRolesById['TASK-003'], 'module');
  assert.equal(diamond.taskRolesById['TASK-004'], 'integration');
  assert.deepEqual(diamond.parallelEligibleGroups[0].taskIds, ['TASK-002', 'TASK-003']);

  const unsafeTasks = [
    { id: 'TASK-001', title: 'DB', dependsOn: [], writePaths: ['src/db.mjs'] },
    { id: 'TASK-002', title: 'Orders + Entry', dependsOn: ['TASK-001'], writePaths: ['src/orders.mjs', 'src/app.mjs'] },
    { id: 'TASK-003', title: 'Case overlap', dependsOn: ['TASK-001'], writePaths: ['src/Orders.mjs'] },
    { id: 'TASK-004', title: 'Final', dependsOn: ['TASK-002', 'TASK-003'], writePaths: ['tests/app.test.mjs'] },
  ];
  const unsafe = analyzeParallelPlan({ tasks: unsafeTasks });
  assert.equal(unsafe.eligible, false);
  assert.ok(unsafe.warnings.some(w => w.code === 'shared_entry_in_parallel_layer'));
  assert.ok(unsafe.warnings.some(w => w.code === 'overlapping_write_paths'));

  const doubleDiamond = analyzeParallelPlan({
    tasks: [
      { id: 'TASK-001', title: 'DB + Auth', taskRole: 'foundation', dependsOn: [], writePaths: ['src/db.mjs', 'src/auth.mjs', 'tests/db_auth.test.mjs'] },
      { id: 'TASK-002', title: 'Devices BE', taskRole: 'module', dependsOn: ['TASK-001'], writePaths: ['src/devices.mjs', 'tests/devices.test.mjs'] },
      { id: 'TASK-003', title: 'Repairs BE', taskRole: 'module', dependsOn: ['TASK-001'], writePaths: ['src/repairs.mjs', 'tests/repairs.test.mjs'] },
      { id: 'TASK-004', title: 'Backend HTTP Closure', taskRole: 'integration', dependsOn: ['TASK-002', 'TASK-003'], writePaths: ['src/app.mjs', 'tests/app.test.mjs'] },
      { id: 'TASK-005', title: 'Thin Frontend Shell', taskRole: 'foundation', dependsOn: ['TASK-004'], writePaths: ['public/index.html', 'public/styles.css', 'public/api.js'] },
      { id: 'TASK-006', title: 'Devices UI', taskRole: 'module', dependsOn: ['TASK-005'], writePaths: ['public/devices.js'] },
      { id: 'TASK-007', title: 'Repairs UI', taskRole: 'module', dependsOn: ['TASK-005'], writePaths: ['public/repairs.js'] },
      { id: 'TASK-008', title: 'Thin App Entry', taskRole: 'integration', dependsOn: ['TASK-006', 'TASK-007'], writePaths: ['public/app.js'] },
    ],
  });
  assert.equal(doubleDiamond.eligible, true);
  assert.equal(doubleDiamond.diamondCompliant, true);
  assert.equal(doubleDiamond.warnings.length, 0);
  assert.equal(doubleDiamond.parallelEligibleGroups.length, 2);
  assert.deepEqual(doubleDiamond.parallelEligibleGroups[0].taskIds, ['TASK-002', 'TASK-003']);
  assert.deepEqual(doubleDiamond.parallelEligibleGroups[1].taskIds, ['TASK-006', 'TASK-007']);
});

test('Stage 0: isSharedEntryPath covers legacy and multi-stack manifests and normalizeMaxParallelDevs clamps safely', () => {
  assert.equal(isSharedEntryPath('src/app.mjs'), true);
  assert.equal(isSharedEntryPath('public/index.html'), true);
  assert.equal(isSharedEntryPath('src/orders.mjs'), false);
  assert.equal(isSharedEntryPath('pyproject.toml', { isLegacyNodeWeb: false, filePolicy: {} }), true);
  assert.equal(isSharedEntryPath('src/services/billing.py', { isLegacyNodeWeb: false, filePolicy: {} }), false);

  assert.equal(normalizeMaxParallelDevs(undefined, { scopeProfile: { recommendedMaxParallelDevs: 1 }, env: {} }), 1);
  assert.equal(normalizeMaxParallelDevs(undefined, { scopeProfile: { recommendedMaxParallelDevs: 2 }, env: {} }), 2);
  assert.equal(normalizeMaxParallelDevs(3, { env: {} }), 3);
  assert.equal(normalizeMaxParallelDevs(99, { env: {} }), 3);
  assert.equal(normalizeMaxParallelDevs(false, { env: {} }), 1);
  assert.equal(normalizeMaxParallelDevs('auto', { scopeProfile: { recommendedMaxParallelDevs: 2 }, env: {} }), 2);
  assert.equal(normalizeMaxParallelDevs(undefined, { env: { TASKFLOW_MAX_PARALLEL_DEVS: '3' } }), 3);
});

test('Stage 0: generatePmTaskPlan and buildPlanReview attach parallelPlan and preserve taskRole', async () => {
  const spec = {
    title: 'Multi-module ERP',
    persistenceRequired: true,
    requirements: [
      { id: 'REQ-001', title: 'Schema', description: 'SQLite tables' },
      { id: 'REQ-002', title: 'Orders', description: 'Order management' },
      { id: 'REQ-003', title: 'Inventory', description: 'Stock management' },
    ],
  };
  const llm = {
    async chat({ purpose }) {
      return {
        content: JSON.stringify({
          executionMode: 'layered',
          tasks: [
            { id: 'TASK-001', title: 'Schema', taskRole: 'foundation', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/db.mjs'] },
            { id: 'TASK-002', title: 'Orders', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'], writePaths: ['src/orders.mjs', 'tests/orders.test.mjs'] },
            { id: 'TASK-003', title: 'Inventory', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-003'], writePaths: ['src/inventory.mjs', 'tests/inventory.test.mjs'] },
            { id: 'TASK-004', title: 'Integrate', taskRole: 'integration', dependsOn: ['TASK-002', 'TASK-003'], requirementIds: ['REQ-001', 'REQ-002', 'REQ-003'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/app.test.mjs'] },
          ],
        }),
        receipt: { role: 'engineering', purpose, model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5, usageKnown: true, error: null },
      };
    },
  };
  const plan = await generatePmTaskPlan({ llm, requirements: 'ERP system', spec });
  assert.equal(plan.parallelPlan.eligible, true);
  assert.equal(plan.parallelPlan.diamondCompliant, true);
  assert.equal(plan.tasks[1].taskRole, 'module');

  const review = buildPlanReview(spec, plan.tasks, plan.structure, plan.parallelPlan);
  assert.equal(review.passed, true);
  assert.equal(review.parallelPlan.eligible, true);

  const selected = selectDisjointParallelBatch([plan.tasks[1], plan.tasks[2]], { maxParallelDevs: 2 });
  assert.deepEqual(selected.parallelTasks.map(t => t.id), ['TASK-002', 'TASK-003']);
  assert.deepEqual(selected.serialRemainder, []);
});

test('Stage 2: runPostMergeContractCheck catches ESM export drift, Python symbol drift, and frontend route drift while honoring futureWritePaths', () => {
  const clean = runPostMergeContractCheck({
    files: [
      { path: 'src/orders.mjs', content: 'export function listOrders() { return []; }\nexport default { listOrders };\n' },
      { path: 'src/reports.mjs', content: 'import orders, { listOrders } from "./orders.mjs";\nimport { futureHelper } from "./future.mjs";\nexport const run = () => [orders, listOrders, futureHelper];\n' },
    ],
    futureWritePaths: ['src/future.mjs'],
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.issues.length, 0);

  const drift = runPostMergeContractCheck({
    files: [
      { path: 'src/orders.mjs', content: 'export function listOrders() { return []; }\n' },
      { path: 'src/app.mjs', content: 'export const routes = ["/api/orders", "/api/orders/:id"];\n' },
      { path: 'src/reports.mjs', content: 'import defOrders, { getOrders } from "./orders.mjs";\nimport { x } from "./missing.mjs";\n' },
      { path: 'public/app.js', content: 'fetch(`/api/orders/${id}`); fetch("/api/nonexistent");\n' },
      { path: 'src/model.py', content: 'def calc_total():\n    return 1\n' },
      { path: 'src/service.py', content: 'from model import missing_fn\n' },
    ],
    futureWritePaths: [],
  });
  assert.equal(drift.ok, false);
  assert.ok(drift.issues.some(i => i.code === 'missing_named_export' && i.imported === 'getOrders' && i.availableExports.includes('listOrders')));
  assert.ok(drift.issues.some(i => i.code === 'missing_default_export'));
  assert.ok(drift.issues.some(i => i.code === 'missing_import_target' && i.target === 'src/missing.mjs'));
  assert.ok(drift.issues.some(i => i.code === 'missing_python_symbol' && i.imported === 'missing_fn'));
  assert.equal(drift.routeHints.length, 1);
  assert.equal(drift.routeHints[0].route, '/api/nonexistent');
});

test('Stage 2: buildRepoMap summarizes TS, Python, Go, Rust, and Java modules alongside JS/HTML', () => {
  const map = buildRepoMap([
    { path: 'src/api.ts', content: 'export interface Order { id: string }\nexport function fetchOrders() { return "/api/orders"; }\n' },
    { path: 'app/routes.py', content: '@app.get("/api/health")\ndef health_check():\n    return {"ok": True}\n' },
    { path: 'internal/handler.go', content: 'package internal\nfunc HandleOrders() { _ = "/api/orders" }\n' },
    { path: 'src/lib.rs', content: 'pub struct Engine {}\npub fn start_engine() {}\n' },
    { path: 'src/OrderController.java', content: 'public class OrderController { @GetMapping("/api/items") void list() {} }\n' },
  ]);
  assert.match(map, /src\/api\.ts.*exports:\[Order,fetchOrders\]/u);
  assert.match(map, /app\/routes\.py.*defs:\[health_check\].*routes:\[\/api\/health\]/u);
  assert.match(map, /internal\/handler\.go.*exports:\[HandleOrders\]/u);
  assert.match(map, /src\/lib\.rs.*pub:\[Engine,start_engine\]/u);
  assert.match(map, /OrderController\.java.*types:\[OrderController\].*routes:\[\/api\/items\]/u);

  const pubFiles = [
    { path: 'src/auth.mjs', content: 'export function login() { return { user: { id: 1 } }; }\n' },
    {
      path: 'public/analytics.js',
      content: [
        'export function createAnalyticsController() {',
        '  async function refresh() { return { ok: true }; }',
        '  return { refresh, renderSummary };',
        '}',
        'export const analyticsMeta = { tabId: "analytics", pollMs: 5000 };',
      ].join('\n'),
    },
  ];
  const retIdx = implementedReturnIndex(pubFiles);
  assert.match(retIdx, /src\/auth\.mjs:\d+ login → \{user\}/u);
  assert.match(retIdx, /public\/analytics\.js:\d+ createAnalyticsController → \{refresh, renderSummary\}/u);
  assert.match(retIdx, /public\/analytics\.js:\d+ analyticsMeta → \{tabId, pollMs\}/u);
  const pubMap = buildRepoMap(pubFiles);
  assert.match(pubMap, /public\/analytics\.js.*returns:\[createAnalyticsController:\{refresh,renderSummary\};analyticsMeta:\{tabId,pollMs\}\]/u);
});

test('Stage 3: resolveWorktreeAllocation enforces Windows 215-byte GIT_DIR limit for deep and CJK paths', () => {
  const posix = resolveWorktreeAllocation({
    worktreesRoot: '/tmp/wt',
    runId: 'normal-run-1',
    platform: 'linux',
  });
  assert.equal(posix.shortened, false);

  const deepCjkRoot = path.win32.join(
    'E:\\', '学习资料（绝密）', '不要点开', '超长子目录名称测试路径',
    '工作区隔离目录', '深层嵌套工程目录', '多工作树并发目录测试', 'worktrees',
  );
  const win = resolveWorktreeAllocation({
    worktreesRoot: deepCjkRoot,
    runId: 'very-long-run-identifier-0123456789abcdef-worker-task-001-extra-segment',
    platform: 'win32',
    tmpDir: 'C:\\Temp',
  });
  assert.equal(win.shortened, true);
  assert.ok(Buffer.byteLength(path.join(win.worktreePath, '.git'), 'utf8') <= WIN_MAX_WORKTREE_GIT_DIR_BYTES);
  assert.match(win.branchName, /^taskflow\//u);

  const tooDeepRoot = path.win32.join('E:\\', '超长工程路径目录'.repeat(12), 'worktrees');
  const tmpFallback = resolveWorktreeAllocation({
    worktreesRoot: tooDeepRoot,
    runId: 'run-needs-tmp-fallback',
    platform: 'win32',
    tmpDir: 'C:\\Temp',
  });
  assert.equal(tmpFallback.shortened, true);
  assert.ok(tmpFallback.worktreePath.toLowerCase().includes('tf-wt'));
  assert.ok(Buffer.byteLength(path.join(tmpFallback.worktreePath, '.git'), 'utf8') <= WIN_MAX_WORKTREE_GIT_DIR_BYTES);

  assert.throws(
    () => resolveWorktreeAllocation({
      worktreesRoot: tooDeepRoot,
      runId: 'run-too-deep',
      platform: 'win32',
      tmpDir: 'C:\\' + '超长临时路径'.repeat(20),
    }),
    err => err.status === 500,
  );
});

test('Stage 3: Docker async semaphore caps concurrent executions, handles aborts cleanly, and releases on runtime stop', async () => {
  const sem = createAsyncSemaphore(2);
  let inFlight = 0;
  let peak = 0;
  const mockRunCmd = async (_exe, _args, _opts) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await delay(25);
    inFlight -= 1;
    return { exitCode: 0, stdout: 'ok', stderr: '', terminationConfirmed: true };
  };

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) => runCommandInDocker({
      workspace: process.cwd(),
      stack: { dockerBaseId: 'node22' },
      command: `echo ${i}`,
      runCmd: mockRunCmd,
      semaphore: sem,
    })),
  );
  assert.equal(results.every(r => r.ok), true);
  assert.equal(peak, 2);
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.stats().peakActive, 2);

  // Abort while queued must not leak semaphore permits
  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  const ac = new AbortController();
  const waiting = sem.acquire(ac.signal);
  ac.abort(new Error('cancelled_waiter'));
  await assert.rejects(() => waiting, /cancelled_waiter/u);
  r1();
  r2();
  assert.equal(sem.stats().active, 0);
  assert.equal(sem.stats().queued, 0);

  // startDockerHttpRuntime holds slot while running and releases on stop()
  const runtimeSem = createAsyncSemaphore(1);
  const dockerCmd = async (_exe, args) => {
    if (args[0] === 'port') return { exitCode: 0, stdout: '127.0.0.1:45678\n', stderr: '' };
    return { exitCode: 0, stdout: 'cid', stderr: '' };
  };
  const rt = await startDockerHttpRuntime({
    workspace: process.cwd(),
    stack: { dockerBaseId: 'node22', commands: { defaultPort: 3000, healthcheckPath: '/' } },
    runCmd: dockerCmd,
    fetchImpl: async () => new Response('ok', { status: 200 }),
    semaphore: runtimeSem,
  });
  assert.equal(runtimeSem.stats().active, 1);
  await rt.stop();
  assert.equal(runtimeSem.stats().active, 0);
});

test('Stage 3: planBrownfieldParallelLayers preserves all downstream layers instead of dropping Layer 1+', () => {
  const layers = planBrownfieldParallelLayers([
    { id: 'T1', writePaths: ['src/a.mjs'], dependsOn: [] },
    { id: 'T2', writePaths: ['src/b.mjs'], dependsOn: [] },
    { id: 'T3', writePaths: ['src/a.mjs'], dependsOn: [] },
    { id: 'T4', writePaths: ['src/index.mjs'], dependsOn: ['T1', 'T2', 'T3'] },
  ], 3);
  assert.equal(layers.length, 2);
  assert.deepEqual(layers[0].parallelBatch.map(t => t.id), ['T1', 'T2']);
  assert.deepEqual(layers[0].serialTasks.map(t => t.id), ['T3']);
  assert.deepEqual(layers[1].parallelBatch, []);
  assert.deepEqual(layers[1].serialTasks.map(t => t.id), ['T4']);
});

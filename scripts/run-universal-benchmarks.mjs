import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { createRegistry } from '../desktop/cli/catalog.mjs';
import { createNativeCoder, createNativeReader, createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { ProjectStore } from '../lib/core/store.mjs';
import { createWorkflowEngine } from '../lib/agentic/workflow-engine.mjs';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import { onboardProject } from '../lib/runtime/project-onboarder.mjs';
import { createProjectAdapter } from '../lib/runtime/project-adapter.mjs';
import { freezeAndVerifyPublicContract } from '../lib/agentic/workflow/contract-freeze.mjs';
import { runUniversalBrowserProbe } from '../lib/agentic/acceptance/playwright-universal.mjs';
import { inspectWorkerOutput } from '../lib/agentic/workflow/worker-supervisor.mjs';
import { selectInitialTopology } from '../lib/agentic/workflow/topology-router.mjs';
import { scoreUniversalBenchmarkRuns, renderBenchmarkScorecardMarkdown } from '../lib/agentic/benchmarks/universal-suite.mjs';
import { installedPython } from '../lib/runtime/python-installation.mjs';
import { scaffoldBenchA, scaffoldBenchB, scaffoldBenchC } from './benchmarks/bench-fixtures.mjs';

const execFileAsync = promisify(execFile);

let cachedPythonBin = null;
async function resolvePythonBin() {
  if (!cachedPythonBin) {
    cachedPythonBin = (await installedPython()) || (process.platform === 'win32' ? 'python' : 'python3');
  }
  return cachedPythonBin;
}

async function applyChanges(workspace, changes) {
  for (const file of changes || []) {
    const dest = path.join(workspace, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, 'utf8');
  }
}

async function verifyBenchBHidden(worktreePath) {
  const ledgerMod = await import(pathToFileURL(path.join(worktreePath, 'src', 'ledger.mjs')).href + `?t=${Date.now()}`);
  const filterMod = await import(pathToFileURL(path.join(worktreePath, 'src', 'filter.mjs')).href + `?t=${Date.now()}`);
  const reportMod = await import(pathToFileURL(path.join(worktreePath, 'src', 'report.mjs')).href + `?t=${Date.now()}`);

  const ledger = ledgerMod.createLedger();
  ledger.addEntry({ id: 'H1', category: 'coffee', amount: 0.1, date: '2026-02-01' });
  ledger.addEntry({ id: 'H2', category: 'coffee', amount: 0.2, date: '2026-02-10' });
  ledger.addEntry({ id: 'H3', category: 'books', amount: 15.55, date: '2026-02-20' });
  assert.equal(ledger.totalAmount(), 15.85);
  assert.throws(() => ledger.addEntry({ id: 'H1', category: 'coffee', amount: 1, date: '2026-02-02' }));

  const ranged = filterMod.filterByDateRange(ledger.listEntries(), '2026-02-01', '2026-02-10');
  assert.equal(ranged.length, 2);
  assert.throws(() => filterMod.filterByDateRange(ledger.listEntries(), '2026-02-15', '2026-02-01'));
  assert.throws(() => filterMod.filterByDateRange(ledger.listEntries(), 'not-a-date', '2026-02-10'));

  const summary = reportMod.summarizeByCategory(ledger.listEntries());
  assert.deepEqual(summary, [
    { category: 'books', count: 1, total: 15.55 },
    { category: 'coffee', count: 2, total: 0.3 },
  ]);
  return { passed: 4, total: 4 };
}

async function runBenchBLive(launch, model) {
  const startedAt = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-live-bench-b-'));
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  const worktreesRoot = path.join(root, 'worktrees');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(worktreesRoot, { recursive: true });

  const memoryStore = openProjectMemoryStore(path.join(dataDir, 'project-memory.sqlite'));
  const nativeSessions = createNativeSessions({ memoryStore });
  const store = new ProjectStore(dataDir);
  await store.init();
  const receipts = [];

  try {
    const { commit, requirements } = await scaffoldBenchB(repoDir);
    const onboarded = await onboardProject(repoDir, { dryRun: true });
    const project = await store.create({ name: 'Bench B Expense Ledger', source: { content: requirements, filename: 'requirements.md' } });
    const engine = createWorkflowEngine({
      store,
      worktreesRoot,
      memoryStore,
      resolveLlm: (role, runObj, scope = {}) => {
        const activeRun = runObj || { projectId: project.id, id: 'bench-b' };
        const base = role === 'coding'
          ? createNativeCoder({ launch, model, run: activeRun, nativeSessions })
          : createNativeReader({ launch, model, run: activeRun, role, scope, nativeSessions });
        return {
          ...base,
          async chat(opts) {
            const out = await base.chat(opts);
            if (out.receipt) receipts.push(out.receipt);
            return out;
          },
        };
      },
    });
    const { draft } = engine.getWorkflowDraftState(project.id);
    draft.executionMode = 'brownfield';
    draft.targetRepoPath = repoDir;
    draft.sourceCommit = commit;
    for (const node of draft.nodes) {
      node.enabled = ['intake', 'planning', 'coding', 'api_test', 'review', 'release'].includes(node.id);
    }
    engine.saveWorkflowDraftState(project.id, { draft });
    const started = await engine.startBrownfieldRun(project.id, { requirements, awaitCompletion: true });
    const run = store.getRun(project.id, started.id).run;

    const worktreePath = run.worktreePath;
    let hiddenOk = false;
    let hiddenError = null;
    if (run.status === 'completed' && worktreePath) {
      try {
        await verifyBenchBHidden(worktreePath);
        hiddenOk = true;
      } catch (err) {
        hiddenError = err.message;
      }
    }
    const memories = memoryStore.recall({ projectId: project.id });
    const persistedSeat = memoryStore.getRoleSession(project.id, 'dev:coding');
    return {
      id: 'bench-b-brownfield-repo',
      archetype: 'generic-repo',
      runId: run.id,
      status: run.status,
      error: run.automaticDelivery?.error || hiddenError || null,
      platformReportedPass: run.status === 'completed',
      hiddenAcceptancePassed: hiddenOk,
      verificationLevel: run.verificationLevel?.level || onboarded.verificationLevel.level,
      attempts: 1,
      humanInterventions: 0,
      modelCalls: receipts.length,
      unknownUsageCalls: receipts.filter(r => !r.usageKnown).length,
      inputTokens: receipts.reduce((s, r) => s + Number(r.inputTokens || 0), 0),
      outputTokens: receipts.reduce((s, r) => s + Number(r.outputTokens || 0), 0),
      durationMs: Date.now() - startedAt,
      memoryPersistedCount: memories.length,
      seatHandlePersisted: Boolean(persistedSeat?.sessionId),
      candidateCommit: run.brownfieldState?.brownfield?.headCommitSha || null,
    };
  } finally {
    memoryStore.close();
    store.close?.();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function verifyBenchCHidden(workspace) {
  const py = await resolvePythonBin();
  const dataCsv = path.join(workspace, 'hidden_input.csv');
  const outCsv = path.join(workspace, 'hidden_filtered.csv');
  await writeFile(dataCsv, [
    'id,dept,score,note',
    '1,eng,90,"hello, world"',
    '2,ops,,blank score',
    '3,eng,80,second eng',
    '4,sales,100,top',
  ].join('\n') + '\n', 'utf8');

  const ins = await execFileAsync(py, ['src/csvclean.py', 'inspect', dataCsv, '--json'], { cwd: workspace });
  const insJson = JSON.parse(ins.stdout.trim());
  assert.equal(insJson.rows, 4);
  assert.deepEqual(insJson.columns, ['id', 'dept', 'score', 'note']);
  assert.equal(insJson.missing.score, 1);

  await execFileAsync(py, ['src/csvclean.py', 'filter', dataCsv, '--column', 'dept', '--equals', 'eng', '-o', outCsv], { cwd: workspace });
  const filteredText = await readFile(outCsv, 'utf8');
  assert.match(filteredText, /hello, world/u);
  assert.equal(filteredText.trim().split(/\r?\n/u).length, 3);

  const stats = await execFileAsync(py, ['src/csvclean.py', 'stats', dataCsv, '--column', 'score', '--json'], { cwd: workspace });
  const statsJson = JSON.parse(stats.stdout.trim());
  assert.equal(statsJson.count, 3);
  assert.equal(statsJson.min, 80);
  assert.equal(statsJson.max, 100);
  assert.equal(statsJson.sum, 270);
  assert.equal(statsJson.avg, 90);

  let badColFailed = false;
  try {
    await execFileAsync(py, ['src/csvclean.py', 'stats', dataCsv, '--column', 'dept', '--json'], { cwd: workspace });
  } catch {
    badColFailed = true;
  }
  assert.equal(badColFailed, true);
}

async function runBenchCLive(launch, model) {
  const startedAt = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-live-bench-c-'));
  const repoDir = path.join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  const memoryStore = openProjectMemoryStore(path.join(root, 'memory.sqlite'));
  const nativeSessions = createNativeSessions({ memoryStore });

  try {
    const { requirements } = await scaffoldBenchC(repoDir);
    const onboarded = await onboardProject(repoDir, { dryRun: false });
    const topology = selectInitialTopology({ tasks: [{ id: 'CLI-1', writePaths: ['src/csvclean.py', 'tests/test_csvclean.py'] }] });
    const coder = createNativeCoder({ launch, model, run: { projectId: 'bench-c', id: 'run-c-1' }, nativeSessions });
    const allowed = new Set(['src/csvclean.py', 'tests/test_csvclean.py']);
    const out = await coder.chat({
      purpose: 'bench_c_coding',
      messages: [{ role: 'user', content: requirements }],
      nativeTask: {
        taskId: 'CLI-1',
        workspace: repoDir,
        writePaths: [...allowed],
        canWrite: p => allowed.has(p),
      },
    });
    await applyChanges(repoDir, out.changes);
    const py = await resolvePythonBin();
    let unitOk = false;
    try {
      await execFileAsync(py, ['-m', 'unittest', 'discover', '-s', 'tests'], { cwd: repoDir });
      unitOk = true;
    } catch {
      unitOk = false;
    }
    const supervision = inspectWorkerOutput({
      task: { writePaths: [...allowed] },
      touchedPaths: out.changes.map(c => c.path),
      diffText: out.changes.map(c => `+${c.content.slice(0, 120)}`).join('\n'),
      verificationRun: { executed: true, ok: unitOk },
    });
    let hiddenOk = false;
    let hiddenError = null;
    try {
      await verifyBenchCHidden(repoDir);
      hiddenOk = true;
    } catch (err) {
      hiddenError = err.message;
    }
    return {
      id: 'bench-c-python-cli',
      archetype: 'cli-tool',
      runId: 'run-c-1',
      status: unitOk && supervision.ok && hiddenOk ? 'completed' : 'failed',
      error: hiddenError,
      topology: topology.mode,
      onboardedArchetype: onboarded.manifest.archetype,
      platformReportedPass: unitOk && supervision.ok,
      hiddenAcceptancePassed: hiddenOk,
      verificationLevel: hiddenOk ? 'L3_DOMAIN_ACCEPTANCE' : (unitOk ? 'L2_ENGINEERING' : 'L1_EXECUTION'),
      attempts: 1,
      humanInterventions: 0,
      modelCalls: 1,
      unknownUsageCalls: out.receipt?.usageKnown ? 0 : 1,
      inputTokens: Number(out.receipt?.inputTokens || 0),
      outputTokens: Number(out.receipt?.outputTokens || 0),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    memoryStore.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function verifyBenchAHidden(adapter) {
  let runtime = await adapter.start({ timeoutMs: 15_000 });
  let browser = null;
  try {
    const health = await runtime.request({ method: 'GET', path: '/healthz' });
    assert.equal(health.status, 200);

    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true });
    } catch {
      browser = await chromium.launch({ headless: true });
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(runtime.url, { waitUntil: 'networkidle' });

    await page.fill('[data-testid="sku-input"]', 'SKU-101');
    await page.fill('[data-testid="name-input"]', 'Mechanical Keyboard');
    await page.fill('[data-testid="qty-input"]', '4');
    await page.click('[data-testid="add-btn"]');
    await page.waitForSelector('text=SKU-101');

    // Duplicate SKU must return 409 via API
    const dup = await runtime.request({ method: 'POST', path: '/api/items', body: { sku: 'SKU-101', name: 'Dup', qty: 2 } });
    assert.equal(dup.status, 409);

    // Adjust stock via UI (+1 -> 5) and test negative guard via API
    await page.click('[data-testid="inc-btn"]');
    await page.waitForFunction(() => document.body.innerText.includes('5'));
    const listRes = await runtime.request({ method: 'GET', path: '/api/items' });
    const listData = JSON.parse(listRes.body);
    assert.equal(listData.items.length, 1);
    const negRes = await runtime.request({ method: 'PATCH', path: `/api/items/${listData.items[0].id}/adjust`, body: { delta: -99 } });
    assert.equal(negRes.status, 400);

    // Restart Python server with SAME SQLite DB & reload page to verify persistence!
    runtime = await runtime.restart();
    await page.goto(runtime.url, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=SKU-101');
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (runtime) await runtime.stop().catch(() => {});
  }
}

async function runPythonUnittest(cwd) {
  try {
    await execFileAsync(await resolvePythonBin(), ['-m', 'unittest', 'discover', '-s', 'tests'], { cwd });
    return true;
  } catch {
    return false;
  }
}

function buildBenchAResult({ frozen, unitOk, probe, hiddenOk, hiddenError, out, startedAt }) {
  const probeOk = Boolean(probe && probe.ok);
  const platformPass = Boolean(unitOk && probeOk);
  const receipt = out.receipt || {};
  return {
    id: 'bench-a0-python-stdlib-web',
    archetype: 'web-fullstack',
    stackActual: 'python-http.server-sqlite-vanilla-js',
    executionPath: 'direct-native-coder-harness',
    runId: 'run-a-1',
    status: platformPass && hiddenOk ? 'completed' : 'failed',
    error: hiddenError,
    contractHash: frozen.contractHash,
    unitOk,
    universalBrowserProbeOk: probeOk,
    platformReportedPass: platformPass,
    hiddenAcceptancePassed: hiddenOk,
    verificationLevel: hiddenOk ? 'L3_DOMAIN_ACCEPTANCE' : (probeOk || unitOk ? 'L2_ENGINEERING' : 'L1_EXECUTION'),
    attempts: 1,
    humanInterventions: 0,
    modelCalls: 1,
    unknownUsageCalls: receipt.usageKnown ? 0 : 1,
    inputTokens: Number(receipt.inputTokens || 0),
    outputTokens: Number(receipt.outputTokens || 0),
    durationMs: Date.now() - startedAt,
  };
}

async function runBenchALive(launch, model) {
  const startedAt = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-live-bench-a-'));
  const repoDir = path.join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  const memoryStore = openProjectMemoryStore(path.join(root, 'memory.sqlite'));
  const nativeSessions = createNativeSessions({ memoryStore });

  try {
    const { requirements } = await scaffoldBenchA(repoDir);
    const frozen = await freezeAndVerifyPublicContract({ workspace: repoDir, contractFiles: ['shared/api-contract.json'] });
    assert.equal(frozen.frozen, true);

    const coder = createNativeCoder({ launch, model, run: { projectId: 'bench-a', id: 'run-a-1' }, nativeSessions });
    const allowed = new Set(['backend/server.py', 'frontend/index.html', 'frontend/app.js', 'frontend/styles.css', 'tests/test_backend.py']);
    const out = await coder.chat({
      purpose: 'bench_a_coding',
      messages: [{ role: 'user', content: requirements }],
      nativeTask: { taskId: 'FULLSTACK-1', workspace: repoDir, writePaths: [...allowed], canWrite: p => allowed.has(p) },
    });
    await applyChanges(repoDir, out.changes);
    const unitOk = await runPythonUnittest(repoDir);

    const adapter = createProjectAdapter({
      workspace: repoDir,
      extraEnv: { DATABASE_PATH: path.join(root, 'inventory.sqlite') },
      manifest: {
        name: 'bench-a-inventory',
        archetype: 'web-fullstack',
        commands: { start: 'python backend/server.py', healthcheckPath: '/healthz' },
      },
    });
    let probe = null;
    let hiddenOk = false;
    let hiddenError = null;
    try {
      probe = await runUniversalBrowserProbe({ adapter, timeoutMs: 20_000 });
      await verifyBenchAHidden(adapter);
      hiddenOk = true;
    } catch (err) {
      hiddenError = err.message;
    } finally {
      await adapter.stop().catch(() => {});
    }
    return buildBenchAResult({ frozen, unitOk, probe, hiddenOk, hiddenError, out, startedAt });
  } finally {
    memoryStore.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (!args.has('--live')) {
    console.log('Dry-run guard: pass --live to run authorized real model benchmarks.');
    return;
  }
  const modelIdx = process.argv.indexOf('--model');
  const model = modelIdx > -1 && process.argv[modelIdx + 1] ? process.argv[modelIdx + 1] : 'gemini-4-neon-medium';
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx > -1 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : null;

  const registry = createRegistry();
  await registry.refresh();
  const launch = registry.requireLaunch('agy');

  const results = [];
  console.log(`[bench] Running Bench B (Brownfield Node Git Repo) with cli-agy / ${model}...`);
  results.push(await runBenchBLive(launch, model));
  console.log(`[bench] Bench B done: status=${results.at(-1).status}, hidden=${results.at(-1).hiddenAcceptancePassed}`);

  console.log(`[bench] Running Bench C (Python CLI) with cli-agy / ${model}...`);
  results.push(await runBenchCLive(launch, model));
  console.log(`[bench] Bench C done: status=${results.at(-1).status}, hidden=${results.at(-1).hiddenAcceptancePassed}`);

  console.log(`[bench] Running Bench A (Cross-Language Python+JS Split Web App) with cli-agy / ${model}...`);
  results.push(await runBenchALive(launch, model));
  console.log(`[bench] Bench A done: status=${results.at(-1).status}, hidden=${results.at(-1).hiddenAcceptancePassed}`);

  const scorecard = scoreUniversalBenchmarkRuns(results);
  const report = { model, executor: 'cli-agy', ranAt: new Date().toISOString(), results, scorecard, markdown: renderBenchmarkScorecardMarkdown(scorecard) };
  if (outPath) {
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

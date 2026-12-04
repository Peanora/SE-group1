import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createVerificationControl, compileManifest } from '../lib/verification-contract.mjs';
import { browserScenarioChecks, browserScenarioPolicyHash } from '../lib/browser-scenario-contract.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';
import { retryReviewEvidenceHash } from '../lib/planned-retry-sources.mjs';

// Real core/receipts/Git/source/SQLite. Only execution infrastructure and model
// response transports are inert. This does not validate a business application.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const binding = { projectId: 'rework', runId: 'same-plan', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
const tasks = [{ id: 'BASE', title: '基础', description: '基础程序', requirementIds: ['R1'], dependsOn: [], inputs: ['规格'], outputs: ['程序'], acceptance: ['程序可用'], writePaths: ['src/app.mjs'] },
  { id: 'FINAL', title: '集成', description: '完整独立验证', requirementIds: ['R1', 'R2'], dependsOn: ['BASE'], inputs: ['基础程序'], outputs: ['说明'], acceptance: ['完整通过'], writePaths: ['docs/integration.md'] }];
function approved(definitions = tasks) {
  const nodes = definitions.length === 2 ? ['base', 'final'] : ['base', 'patch', 'final'];
  const proposal = { version: 1, id: 'rework-observations', name: '返工机制观察', sessions: [],
    steps: nodes.map((id, i) => ({ id, type: 'request', dependsOn: i ? [nodes[i - 1]] : [], requirementIds: [`R${i + 1}`], request: { id: `${id}_request`, method: 'GET', path: `/${id}`, assertions: [{ id: `${id}_ok`, op: 'status', value: 200 }] } })),
    browser: { version: 1, sessions: nodes, steps: nodes.flatMap((id, i) => [{ id: `${id}_go`, op: 'goto', session: id, requirementIds: [`R${i + 1}`], path: '/' }, { id: `${id}_visible`, op: 'visible', session: id, requirementIds: [`R${i + 1}`], testId: id, value: true }]) },
    taskScopes: nodes.map(id => {
      const steps = id === 'final' ? nodes : [id];
      return { taskId: id.toUpperCase(), httpStepIds: steps, browserStepIds: steps.map(item => `${item}_visible`) };
    }) };
  const control = createVerificationControl(), value = { proposal, tasks: definitions, requirements: nodes.map((_, i) => `R${i + 1}`), binding }, approval = control.approve(value);
  const manifest = compileManifest({ ...value, approval }); control.beginCoding(approval); return manifest;
}
if (!process.env.TASKFLOW_INTEGRATION_REWORK_CHILD) {
  test('integration rework uses actual private gates and task transactions with inert transports', () => {
    const env = { ...process.env, TASKFLOW_INTEGRATION_REWORK_CHILD: '1', LLM_BASE_URL: '', LLM_MODEL: '', LLM_API_KEY: '' }; delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', '--test-reporter=tap', import.meta.filename], { env, encoding: 'utf8', timeout: 420_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    assert.equal(child.status, 0, child.stdout + child.stderr); assert.match(child.stdout, /# fail 0/u);
  });
} else {
  const stop = { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true, stopAcknowledged: true };
  mock.module(new URL('../lib/windows-sandbox.mjs', import.meta.url).href, { namedExports: { createWindowsSandbox: () => ({ preflight: async () => ({ kind: 'inert-controller-fixture' }) }) } });
  mock.module(new URL('../lib/http-scenarios.mjs', import.meta.url).href, { namedExports: { runHttpScenarios: async input => ({ status: 'passed', binding: structuredClone(input.binding), sourceHash: digest(validateProjectFiles(input.files)), manifestHash: input.manifest.manifestHash,
    policyHash: input.manifest.policyHash, terminationConfirmed: true, processes: [{ ...stop, pid: 1 }], checks: input.manifest.checks.map(rule => ({ ...rule, passed: true })) }) } });
  mock.module(new URL('../lib/browser-scenarios.mjs', import.meta.url).href, { namedExports: { runBrowserScenarios: async input => ({ status: 'passed', binding: structuredClone(input.binding), sourceHash: digest(validateProjectFiles(input.files)), manifestHash: input.manifest.manifestHash,
    browserPolicyHash: browserScenarioPolicyHash, browser: { closed: true, version: 'inert-controller-edge' }, terminationConfirmed: true, processes: [{ ...stop, kind: 'runtime', pid: 2 }, { ...stop, kind: 'runtime', pid: 3 }, { ...stop, kind: 'browser', pid: 4 }], checks: browserScenarioChecks(input.manifest.browser).map(rule => ({ ...rule, passed: true })) }) } });
  const boundReview = new WeakMap();
  mock.module(new URL('../lib/planned-worker-seals.mjs', import.meta.url).href, { namedExports: {
    assertVerifiedWorkerReviewContinuation(capability, { retrySource, manifestHash }) {
      const proof = boundReview.get(capability);
      assert.ok(proof); assert.equal(proof.record.manifestHash, manifestHash); assert.equal(proof.record.candidateCommit, retrySource.candidateCommit);
      return proof;
    },
  } });
  const { startPlannedTaskExecution, isPlannedTaskRunAccepted } = await import('../lib/planned-task-executor.mjs');
  const { createProjectReviewModel } = await import('../lib/project-review-model.mjs');
  const { inspectPlannedSource, assertPlannedSource, plannedSourceReferenceFiles } = await import('../lib/planned-source.mjs');
  async function execute(mode = 'repair', limit = 3) {
    const parent = path.resolve(import.meta.dirname, '../output/integration-rework-tests'); await mkdir(parent, { recursive: true }); const outputDir = await mkdtemp(path.join(parent, 'case-'));
    const shared = mode.startsWith('shared');
    const graph = shared ? [{ ...tasks[0], writePaths: ['src/app.mjs', 'public/board.js'] },
      { ...tasks[0], id: 'PATCH', requirementIds: ['R2'], dependsOn: ['BASE'], writePaths: ['public/board.js'] },
      { ...tasks[1], requirementIds: ['R1', 'R2', 'R3'], dependsOn: ['PATCH'] }] : tasks;
    const manifest = approved(graph), code = [], reviews = []; let live = true, baseAttempts = 0, finalAttempts = 0, patchAttempts = 0;
    const provider = async input => {
      const id = JSON.parse(input.task).activeTask.id; code.push(id);
      const n = id === 'BASE' ? ++baseAttempts : id === 'PATCH' ? ++patchAttempts : ++finalAttempts;
      const file = mode === 'use-final-coding-budget' && id === 'FINAL' && n === 1 ? 'docs/outside.md' : graph.find(item => item.id === id).writePaths[0];
      const originalBoard = 'export const board = true;\n';
      const files = [{ path: file, content: id === 'BASE' ? `export const revision=${n};\nexport async function createApp(){return {handle:async()=>({status:200,body:'fixture'})}}\n`
        : id === 'PATCH' ? `${originalBoard}export const refreshAfterRejection = ${n > 1};\n` : `# Integration round ${n}\n` }];
      if (shared && id === 'BASE') files.push({ path: 'public/board.js', content: originalBoard });
      await input.onReceipt({ model: 'inert-code', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 3 }, content: JSON.stringify({ files }) }); return { files };
    };
    const reviewer = async input => {
      const id = JSON.parse(input.task).activeTask.id; reviews.push(id);
      if (mode === 'unknown' && id === 'FINAL') throw new Error('inert dispatched review without receipt');
      if (mode === 'truncated-history' && id === 'FINAL' && reviews.filter(item => item === 'FINAL').length === 1) {
        await input.onReceipt({ model: 'inert-review', finishReason: 'length', usage: { inputTokens: 3, outputTokens: 4096 }, content: '' });
        throw new Error('Review模型输出被截断。');
      }
      const issueFile = shared ? 'public/board.js' : 'src/app.mjs', issueLine = shared ? 2 : 1;
      const watched = input.files.find(file => file.path === issueFile).content;
      const fixed = shared ? watched.includes('refreshAfterRejection = true') : watched.includes('revision=2');
      const upstreamMessage = '上游业务文件存在需修复的阻塞。';
      const previousIssues = input.previousIssues ?? [];
      const knownUpstream = previousIssues.find(issue => issue.file === issueFile && issue.message === upstreamMessage);
      const upstreamStillOpen = id === 'FINAL' && (!fixed || mode === 'repeat');
      const issues = upstreamStillOpen && !knownUpstream ? [{ severity: 'blocking', file: issueFile, line: issueLine, message: upstreamMessage, evidence: watched.split('\n')[issueLine - 1].trim() }] : [];
      const guide = input.files.find(file => file.path === 'docs/integration.md')?.content;
      if (id === 'FINAL' && (['mixed', 'shared-mixed'].includes(mode) || mode === 'new-local-blocker' && fixed && guide.includes('round 1'))) {
        issues.push({ severity: 'blocking', file: 'docs/integration.md', line: 1, message: '集成自己负责的说明仍不完整。', evidence: guide.split('\n')[0].trim() });
      }
      const resolutions = previousIssues.map(issue => {
        const resolved = fixed && !(issue.id === knownUpstream?.id && upstreamStillOpen);
        return { id: issue.id, status: resolved ? 'resolved' : 'open', reason: resolved ? '该业务文件已实际变更并复核。' : '原阻塞仍存在。' };
      });
      const value = { summary: 'Inert independent review fixture', issues, resolutions };
      if (mode === 'native-repair') return createProjectReviewModel({ config: { baseUrl: 'https://native-review.synthetic.invalid/v1', model: 'native-local-review', apiKey: '', thinking: undefined, jsonMode: true }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ...value, issues: value.issues.map(({ evidence, ...issue }) => issue) }) } }], usage: { prompt_tokens: 3, completion_tokens: 4 } })) })(input);
      await input.onReceipt({ model: 'inert-review', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 4 }, content: JSON.stringify(value) }); return value;
    };
    const handle = startPlannedTaskExecution({ outputDir, binding, task: { title: 'Integration rework fixture', tasks: graph }, manifest, provider, reviewer, maxCalls: limit, maxReviewCalls: limit, timeoutMs: 90000, assertCurrent: () => live,
      onEvent: event => { if (mode === 'stale' && event.type === 'integration_rework') live = false; } });
    return { record: await handle.done, manifest, code, reviews, outputDir };
  }
  test('failed final returns exact owner, preserves both task histories, and fully rechecks new integration', async () => {
    const { record, manifest, code } = await execute();
    assert.equal(record.status, 'accepted', JSON.stringify(record.tasks.map(item => ({ id: item.id, status: item.status, error: item.record?.error }))));
    assert.deepEqual(code, ['BASE', 'FINAL', 'BASE']); assert.equal(record.reworks.length, 1); assert.deepEqual(record.reworks[0].affectedTaskIds, ['BASE', 'FINAL']);
    assert.equal(record.tasks[0].history.length, 1); assert.equal(record.tasks[1].history.length, 1); assert.equal(record.tasks[1].history[0].errorCode, 'integration_rework_required');
    assert.equal(record.tasks[0].baseCommit, record.reworks[0].failedCandidateCommit); assert.notEqual(record.tasks[0].attemptId, record.tasks[0].history[0].attemptId);
    assert.equal(record.totalModelCalls, 7); assert.deepEqual(record.usage, { inputTokens: 18, outputTokens: 25 }); assert.equal(record.modelCalls.length, 7);
    assert.equal(new Set(record.modelCalls.map(call => call.id)).size, 7); assert.equal(record.transaction.budget.committed.calls, 7); assert.equal(record.transaction.budget.unknown, 0);
    assert.equal(record.transactionEvents.filter(event => event.type === 'tasks_reopened').length, 1);
    assert.equal(record.integration.versions.at(-1).acceptance.review.openBlockingIssues, 0); assert.equal(isPlannedTaskRunAccepted(record, manifest), true); assert.equal(isPlannedTaskRunAccepted(structuredClone(record), manifest), false);
    assert.equal(record.tasks[0].record.budget.maxCalls, 2); assert.equal(record.tasks[1].record.budget.maxReviewCalls, 2);
    assert.equal(record.integration.revalidatedBase, true); assert.equal(record.integration.diff, '');
    assert.equal(record.integration.versions[0].attempt, 0); assert.deepEqual(record.integration.modelCalls.map(call => call.role), ['review']);
  });
  test('remaining original task budget cannot reset when final requests upstream repair', async () => {
    const { record, code } = await execute('repair', 1); assert.equal(record.status, 'failed'); assert.deepEqual(code, ['BASE', 'FINAL']); assert.equal(record.totalModelCalls, 4); assert.equal(record.reworks.length, 0);
    assert.equal(record.transaction.budget.committed.calls, 4); assert.equal(record.attempts.length, 2); assert.equal(record.terminationConfirmed, true);
  });
  test('a shared-file Review blocker reopens the task which introduced the exact line', async () => {
    const { record, manifest, code } = await execute('shared');
    assert.equal(isPlannedTaskRunAccepted(record, manifest), true, JSON.stringify(record.tasks.map(item => [item.id, item.status, item.record?.error])));
    assert.deepEqual(code, ['BASE', 'PATCH', 'FINAL', 'PATCH']);
    const [rework] = record.reworks;
    assert.deepEqual(rework.taskIds, ['PATCH']);
    assert.deepEqual(rework.affectedTaskIds, ['FINAL', 'PATCH']);
    assert.equal(record.tasks[0].history.length, 0);
    const origin = record.tasks[1].history[0];
    assert.deepEqual(rework.sharedFileProofs, [{ issueId: rework.issues[0].id, baseCommit: origin.baseCommit,
      originCommit: origin.candidateCommit, candidateCommit: origin.candidateCommit }]);
    assert.deepEqual(record.integration.versions.at(-1).acceptance.issues.map(issue => [issue.id, issue.status]), [[rework.issues[0].id, 'resolved']]);
  });
  test('mixed shared-file and integration blockers settle for scoped routing without a second final coding call', async () => {
    const { record, code } = await execute('shared-mixed');
    assert.equal(record.status, 'failed');
    assert.deepEqual(code, ['BASE', 'PATCH', 'FINAL']);
    assert.deepEqual(record.reworks, []);
    const final = record.tasks.at(-1).record;
    assert.equal(final.errorCode, 'integration_mixed_rework_required');
    const blockers = final.versions.at(-1).acceptance.issues;
    assert.deepEqual(blockers.map(issue => issue.status), ['open', 'open']);
    assert.equal(final.integrationReviewRouting.taskId, 'PATCH');
    assert.equal(final.integrationReviewRouting.sharedFileProofs[0].issueId, blockers.find(issue => issue.file === 'public/board.js').id);
    assert.deepEqual(final.integrationReviewRouting.remainingIntegrationIssueIds, [blockers.find(issue => issue.file === 'docs/integration.md').id]);
  });
  test('native wire v2 blocking opinions retain their fixed source evidence through exact upstream rework', async () => {
    const { record, manifest, code } = await execute('native-repair');
    assert.equal(record.status, 'accepted'); assert.equal(isPlannedTaskRunAccepted(record, manifest), true); assert.deepEqual(code, ['BASE', 'FINAL', 'BASE']);
    assert.equal(record.totalModelCalls, 7); assert.equal(record.reworks.length, 1); const prior = record.tasks.find(t => t.id === 'FINAL').history[0];
    assert.equal(prior.versions.at(-1).acceptance.review.evidenceOrigin, 'controller_fixed_source_line'); assert.equal(prior.versions.at(-1).acceptance.review.openBlockingIssues, 1);
    assert.equal(prior.modelCalls.find(c => c.role === 'review').reviewWireVersion, 2); assert.equal(record.integration.versions.at(-1).acceptance.review.openBlockingIssues, 0);
  });
  test('a non-stop final Review stops the original graph and retains owned source and fees for explicit intervention', async () => {
    const { record, manifest, code, outputDir } = await execute('truncated-history');
    assert.equal(record.status, 'failed'); assert.equal(isPlannedTaskRunAccepted(record, manifest), false); assert.deepEqual(code, ['BASE', 'FINAL']);assert.equal(record.reworks.length, 0);
    assert.equal(record.totalModelCalls, 4);assert.deepEqual(record.usage,{inputTokens:10,outputTokens:4106});assert.equal(record.transaction.budget.committed.calls,4);assert.equal(record.transaction.budget.unknown,0);
    const original=record.tasks.find(t=>t.id==='FINAL').record,failed=original.modelCalls.find(call=>call.finishReason==='length');assert.equal(original.versions.length,1);assert.equal(failed.usage.outputTokens,4096);assert.equal(failed.terminationConfirmed,true);
    const source=await inspectPlannedSource({rootDir:outputDir,reportPath:original.reportPath,binding,writablePaths:tasks.flatMap(t=>t.writePaths),expectedRecord:original});
    assert.ok(assertPlannedSource(source,binding,tasks.flatMap(t=>t.writePaths)).provenance.sourceModelReceiptHashes.includes(failed.receiptHash));
  });
  test('final revalidation can use the sole remaining Review slot after its Coding slots are consumed', async () => {
    const { record, manifest, code } = await execute('use-final-coding-budget', 2);
    assert.equal(record.status, 'accepted'); assert.equal(isPlannedTaskRunAccepted(record, manifest), true);
    assert.equal(record.totalModelCalls, 8); assert.equal(record.budget.maxModelCalls, 8); assert.equal(record.transaction.budget.available.calls, 0);
    assert.equal(record.tasks[0].record.budget.maxCalls, 1); assert.equal(record.tasks[1].record.budget.maxReviewCalls, 1);
    assert.equal(record.integration.budget.maxCalls, 0); assert.deepEqual(code, ['BASE', 'FINAL', 'FINAL', 'BASE']);
  });
  test('a freshly observed downstream blocker gets a targeted coding attempt after prior writes are revalidated', async () => {
    const { record, manifest, code } = await execute('new-local-blocker');
    assert.equal(record.status, 'accepted'); assert.equal(isPlannedTaskRunAccepted(record, manifest), true);
    assert.deepEqual(code, ['BASE', 'FINAL', 'BASE', 'FINAL']);
    assert.deepEqual(record.integration.modelCalls.map(call => call.role), ['review', 'coding', 'review']);
    const [carried, repaired] = record.integration.versions;
    assert.equal(carried.attempt, 0); assert.equal(carried.acceptance.review.openBlockingIssues, 1);
    assert.equal(repaired.attempt, 1); assert.equal(repaired.acceptance.review.openBlockingIssues, 0);
  });
  test('one rework round is bounded and a repeated independent blocker still denies delivery', async () => {
    const { record, code, manifest } = await execute('repeat'); assert.equal(record.status, 'failed'); assert.deepEqual(code, ['BASE', 'FINAL', 'BASE']); assert.equal(record.reworks.length, 1);
    assert.equal(record.totalModelCalls, 7); assert.equal(isPlannedTaskRunAccepted(record, manifest), false); assert.equal(record.tasks[1].record.errorCode, 'integration_rework_required');
    const [original] = record.tasks[1].history[0].versions.at(-1).acceptance.issues;
    const review = record.tasks[1].record.versions.at(-1).acceptance.review;
    assert.deepEqual(review.issues, []);
    assert.deepEqual(review.resolutions.map(({ id, status }) => [id, status]), [[original.id, 'open']]);
  });
  test('revocation at the integration handoff cannot schedule a repair', async () => {
    const { record, code } = await execute('stale'); assert.equal(record.status, 'failed'); assert.deepEqual(code, ['BASE', 'FINAL']); assert.equal(record.reworks.length, 0);
  });
  test('mixed integration and upstream blockers remain complete and do not dispatch an unsupported repair', async () => {
    const { record, code } = await execute('mixed'); assert.equal(record.status, 'failed'); assert.deepEqual(code, ['BASE', 'FINAL']);
    assert.equal(record.reworks.length, 0); assert.equal(record.totalModelCalls, 4);
    const issues = record.tasks[1].record.versions.at(-1).acceptance.issues;
    assert.deepEqual(issues.filter(issue => issue.severity === 'blocking' && issue.status === 'open').map(issue => issue.file).sort(), ['docs/integration.md', 'src/app.mjs']);
  });
  test('mixed upstream and current-owner blockers remain intact without automatic repair dispatch', async () => {
    const { record, code } = await execute('mixed'); assert.equal(record.status, 'failed'); assert.deepEqual(code, ['BASE', 'FINAL']);
    assert.equal(record.reworks.length, 0); assert.equal(record.totalModelCalls, 4); assert.equal(record.tasks[1].record.versions.at(-1).acceptance.issues.filter(issue => issue.severity === 'blocking' && issue.status === 'open').length, 2);
  });
  test('unknown review completion holds graph and cannot become an upstream repair', async () => {
    const { record, code } = await execute('unknown'); assert.equal(record.status, 'reconciliation_required'); assert.deepEqual(code, ['BASE', 'FINAL']); assert.equal(record.reworks.length, 0); assert.equal(record.terminationConfirmed, false); assert.equal(record.usage.inputTokens, null);
  });
  test('same-plan retry fixes only open blockers in the original source and reviews every original ID', async () => {
    await mkdir(path.resolve(import.meta.dirname, '../output/integration-rework-tests'), { recursive: true });
    const root = await mkdtemp(path.resolve(import.meta.dirname, '../output/integration-rework-tests/continuation-'));
    const graphTasks = [{ ...tasks[0], writePaths: ['src/app.mjs', 'src/shared.mjs', 'public/landing.js'] },
      { ...tasks[0], id: 'PATCH', requirementIds: ['R2'], dependsOn: ['BASE'], writePaths: ['src/shared.mjs', 'public/landing.js'] },
      { ...tasks[1], requirementIds: ['R1','R2','R3'], dependsOn: ['PATCH'] }];
    const manifest = approved(graphTasks), allPaths = [...new Set(graphTasks.flatMap(task => task.writePaths))];
    const paid = [], reviewed = [], sourceLine = 'export const revision = 1;', resolvedLine = 'export const revision = 2;';
    const useReference = 'TASKFLOW-FILES/1\nUSE-REFERENCE\nEND-TASKFLOW-FILES';
    const openLine = 'export const ready = true;', repairedLine = 'export const ready = false;';
    async function start(id, retrySource, verifiedRetryGrant) {
      const outputDir = path.join(root, 'workers', 'jobs', id); await mkdir(outputDir, { recursive: true });
      const provider = async input => {
        const task = JSON.parse(input.task).activeTask.id;
        paid.push({ id, task, input: structuredClone({ feedback: input.feedback, referenceFiles: input.referenceFiles }) });
        const attempt = paid.filter(call => call.id === id && call.task === task).length;
        const files = task === 'BASE' ? [{ path: 'src/app.mjs', content: '\nexport async function createApp(){return {handle:async()=>({status:200})}}\n' },
          { path: 'src/shared.mjs', content: `export const upstream = '${['original', 'same-source'].includes(id) ? 'old' : 'new'}';\n` }]
          : task === 'PATCH' ? [{ path: 'public/landing.js', content: `${id === 'original' && attempt === 2 ? resolvedLine : sourceLine}\n${openLine}\n` }]
            : [{ path: 'docs/integration.md', content: '# Integrated\n' }];
        if (id === 'conflict' && task === 'BASE') files.push({ path: 'public/landing.js', content: 'export const upstreamConflict = true;\n' });
        let content = JSON.stringify({ files });
        if (retrySource && task === 'PATCH') {
          const reference = input.referenceFiles[0];
          if (id === 'new-base' || id === 'same-source' && attempt === 1) {
            files[0].content = reference.content;
            content = useReference;
          } else {
            files[0].content = reference.content.replace(openLine, repairedLine);
            content = `TASKFLOW-EDITS/1\n${JSON.stringify([{ path: reference.path, find: openLine, replace: repairedLine }])}\nEND-TASKFLOW-EDITS`;
          }
        }
        await input.onReceipt({ model: 'inert-code', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 3 }, content }); return { files };
      };
      const reviewer = async input => {
        const task = JSON.parse(input.task).activeTask.id, files = input.files;
        const landing = files.find(file => file.path === 'public/landing.js');
        const issues = id === 'original' && task === 'PATCH' && input.previousIssues.length === 0 ? landing.content.trimEnd().split('\n').map((evidence, index) => ({ severity: 'blocking', file: landing.path, line: index + 1,
          evidence, message: `Original blocker ${index + 1}.` })) : [];
        const resolutions = input.previousIssues.map(issue => id === 'original' && issue.line === 2
          ? { id: issue.id, status: 'open', reason: 'The original readiness blocker remains.' }
          : { id: issue.id, status: 'resolved', reason: 'Fixed candidate checked.' });
        reviewed.push({ id, task, resolutions, shared: files.find(file => file.path === 'src/shared.mjs')?.content });
        const result = { summary: 'Inert review', issues, resolutions };
        const content = JSON.stringify({ ...result, issues: issues.map(({ evidence, ...issue }) => issue) });
        await input.onReceipt({ model: 'inert-review', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 4 }, content, reviewWireVersion: 2 }); return result;
      };
      return startPlannedTaskExecution({ outputDir, binding, task: { tasks: graphTasks }, manifest, provider, reviewer, ...(retrySource ? { retrySources: [retrySource], verifiedRetryGrant } : {}),
        maxCalls: ['original', 'same-source'].includes(id) ? 2 : 1, maxReviewCalls: id === 'original' ? 2 : 1, timeoutMs: 60000, assertCurrent: () => true }).done;
    }
    const original = await start('original'), record = original.tasks.find(task => task.id === 'PATCH').record;
    assert.equal(original.status, 'failed');
    const oldGate = record.versions.at(-1).acceptance;
    const originalIds = oldGate.issues.map(issue => issue.id); assert.equal(originalIds.length, 2);
    assert.deepEqual(oldGate.issues.map(issue => issue.status), ['resolved', 'open']);
    const handle = await inspectPlannedSource({ rootDir: root, reportPath: record.reportPath, binding, writablePaths: allPaths, expectedRecord: record });
    const old = assertPlannedSource(handle, binding, allPaths);
    const reference = { taskId: 'PATCH', sourceExecutionId: 'original', candidateCommit: record.candidateCommit, files: plannedSourceReferenceFiles(handle, graphTasks[1].writePaths),
      reviewContinuation: { baseSourceHash: record.initialSource.sourceHash, sourceHash: old.provenance.sourceHash, shellHash: record.shellHash,
        sourceReportHash: old.provenance.sourceReportHash, sourceTaskManifestHash: record.manifestHash,
        sourceReportPath: path.relative(root, record.reportPath).split(path.sep).join('/'), sourceEvidenceHash: retryReviewEvidenceHash(old) } };
    const cap = Object.freeze({}); boundReview.set(cap, { record, sourceRootDir: root, sourceReportPath: record.reportPath });
    const tampered = structuredClone(reference); tampered.reviewContinuation.sourceEvidenceHash = '0'.repeat(64);
    const stopped = await start('tampered', tampered, cap);
    assert.equal(stopped.status, 'failed'); assert.equal(stopped.tasks.find(task => task.id === 'PATCH').record.totalModelCalls, 0);
    const conflict = await start('conflict', reference, cap);
    assert.equal(conflict.status, 'failed'); assert.equal(conflict.tasks.find(task => task.id === 'PATCH').record.totalModelCalls, 0);
    assert.equal(conflict.tasks.find(task => task.id === 'PATCH').record.errorCode, 'review_continuation_conflict');
    const retry = await start('retry', reference, cap);
    assert.equal(retry.status, 'accepted', JSON.stringify(retry.tasks.map(item => [item.id, item.status, item.record?.errorCode])));
    assert.equal(isPlannedTaskRunAccepted(retry, manifest), true);
    const coding = paid.find(call => call.id === 'retry' && call.task === 'PATCH');
    const feedback = JSON.parse(coding.input.feedback);
    assert.deepEqual(feedback.previousIssues.map(issue => issue.id), [originalIds[1]]);
    assert.deepEqual(feedback.resolvedOnReference.map(issue => [issue.id, issue.status, issue.checkedCommit]), [[originalIds[0], 'resolved', record.candidateCommit]]);
    assert.match(coding.input.referenceFiles[0].content, /revision = 2/u);
    const fresh = reviewed.find(call => call.id === 'retry' && call.task === 'PATCH');
    assert.deepEqual(fresh.resolutions.map(issue => issue.id), originalIds);
    assert.match(fresh.shared, /'new'/u);
    const retained = retry.tasks.find(task => task.id === 'PATCH').record;
    assert.notEqual(retained.reviewContinuation.currentBaseSourceHash, reference.reviewContinuation.baseSourceHash);
    assert.deepEqual(retained.versions.at(-1).acceptance.issues.map(issue => [issue.id, issue.status]), originalIds.map(id => [id, 'resolved']));

    const exact = await start('same-source', reference, cap);
    const exactTask = exact.tasks.find(task => task.id === 'PATCH').record;
    assert.equal(isPlannedTaskRunAccepted(exact, manifest), true);
    assert.deepEqual(exactTask.versions.map(version => version.attempt), [2]);
    assert.equal(exactTask.modelCalls[0].proposalRejection.reason, 'unchanged_candidate');
    assert.equal(exactTask.modelCalls[0].proposalRejection.applied, false);
    assert.equal(exactTask.modelCalls[0].proposalRejection.baseCommit, exactTask.baseCommit);
    assert.equal(reviewed.filter(call => call.id === 'same-source' && call.task === 'PATCH').length, 1);
    const sourceOptions = { rootDir: root, reportPath: exactTask.reportPath, binding, writablePaths: allPaths };
    await inspectPlannedSource({ ...sourceOptions, expectedRecord: exactTask });
    const forged = structuredClone(exactTask), rejected = forged.modelCalls[0];
    const originalReceipt = await readFile(rejected.receiptPath), originalReport = await readFile(exactTask.reportPath);
    const differentEdit = `TASKFLOW-EDITS/1\n${JSON.stringify([{ path: reference.files[0].path, find: openLine, replace: repairedLine }])}\nEND-TASKFLOW-EDITS`;
    const forgedReceipt = JSON.stringify({ ...JSON.parse(originalReceipt), content: differentEdit });
    rejected.receiptHash = createHash('sha256').update(forgedReceipt).digest('hex');
    rejected.proposalRejection.receiptHash = rejected.receiptHash;
    try {
      await writeFile(rejected.receiptPath, forgedReceipt);
      await writeFile(exactTask.reportPath, JSON.stringify(forged, null, 2));
      await assert.rejects(inspectPlannedSource({ ...sourceOptions, expectedRecord: forged }), /无法完整核对/u);
    } finally {
      await writeFile(rejected.receiptPath, originalReceipt);
      await writeFile(exactTask.reportPath, originalReport);
    }

    const changedBase = await start('new-base', reference, cap);
    const changedTask = changedBase.tasks.find(task => task.id === 'PATCH').record;
    assert.equal(isPlannedTaskRunAccepted(changedBase, manifest), true);
    assert.notEqual(changedTask.versions[0].sourceHash, reference.reviewContinuation.sourceHash);
    assert.equal(changedTask.modelCalls[0].proposalRejection, undefined);
    assert.equal(reviewed.filter(call => call.id === 'new-base' && call.task === 'PATCH').length, 1);
  });
}

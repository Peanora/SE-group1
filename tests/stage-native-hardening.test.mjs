import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import { createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { runPostMergeContractCheck } from '../lib/agentic/coder/contract-check.mjs';
import { executeOneParallelWorker } from '../lib/agentic/coder/parallel-layer.mjs';
import { findUnmappedPrdItems, specNode } from '../lib/agentic/nodes/spec.mjs';
import { buildMeetingModeratorMessages } from '../lib/agentic/prompts/meeting.mjs';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { needsOverlapReview } from '../lib/agentic/workflow/stage-capacity.mjs';
import { createCliConfig } from '../desktop/cli/model.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';

test('Route 1 default: local native-capable CLIs default coding to native while honoring explicit managed mode', () => {
  const codex = { key: 'codex', name: 'Codex', id: 'codex-local', role: true, configured: true,
    model: 'codex-default', defaultModel: 'gpt-local', supportedEfforts: ['low', 'medium', 'high'] };
  const agy = { key: 'agy', name: 'Antigravity', id: 'cli-agy', role: true, configured: true,
    model: 'agy-default', defaultModel: 'gemini-local', supportedEfforts: ['low', 'medium', 'high'] };
  const registry = {
    view: () => [codex, agy],
    resolve: (id, { model, reasoningEffort } = {}) => ({ baseUrl: 'https://local.invalid', model, reasoningEffort, cliKey: id === 'cli-agy' ? 'agy' : 'codex' }),
    requireLaunch: key => ({ key, command: key + '.exe', prefix: [] }),
  };
  const routes = createDesktopWorkflows(registry, { view: () => ({ roles: {} }) });

  const agyDefault = routes.select({ targetId: 'cli-agy' });
  assert.equal(agyDefault.executor, 'native');
  assert.equal(routes.resolve('coding', agyDefault).nativeAgent, true);
  assert.equal(routes.resolve('review', agyDefault).nativeAgent, true);
  assert.equal(routes.resolve('review', agyDefault).readOnly, true);

  const codexDefault = routes.select({ targetId: 'codex-local' });
  assert.equal(codexDefault.executor, 'native');
  assert.equal(routes.resolve('coding', codexDefault).nativeAgent, true);
  assert.equal(routes.resolve('review', codexDefault).nativeAgent, true);

  const explicitManaged = routes.select({ targetId: 'cli-agy', executor: 'managed' });
  assert.equal(explicitManaged.executor, 'managed');
  assert.ok(!routes.resolve('coding', explicitManaged).nativeAgent);
  assert.ok(!routes.resolve('review', explicitManaged).nativeAgent);

  const mixed = routes.select({ targetId: 'cli-agy', overrides: { review: { targetId: 'cli-agy', executor: 'managed' } } });
  assert.equal(mixed.nodes.coding.executor, 'native');
  assert.equal(mixed.nodes.review.executor, 'managed');
});

test('Frontend entry wiring gate catches orphan public/*.js modules and passes once wired or deferred', () => {
  const baseHtml = '<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>';
  const appOnly = 'import { list } from "./api.js"; console.log(list);';
  const apiJs = 'export const list = () => [];';
  const orphanLoansUi = 'export function mountLoans() { return true; }';

  const broken = runPostMergeContractCheck({
    files: [
      { path: 'public/index.html', content: baseHtml },
      { path: 'public/app.js', content: appOnly },
      { path: 'public/api.js', content: apiJs },
      { path: 'public/loans-ui.js', content: orphanLoansUi },
    ],
  });
  assert.equal(broken.ok, false);
  assert.ok(broken.issues.some(i => i.code === 'unwired_frontend_asset' && i.file === 'public/loans-ui.js'));

  const wired = runPostMergeContractCheck({
    files: [
      { path: 'public/index.html', content: baseHtml },
      { path: 'public/app.js', content: 'import { list } from "./api.js"; import { mountLoans } from "./loans-ui.js"; console.log(list, mountLoans);' },
      { path: 'public/api.js', content: apiJs },
      { path: 'public/loans-ui.js', content: orphanLoansUi },
    ],
  });
  assert.equal(wired.ok, true);

  const deferred = runPostMergeContractCheck({
    files: [
      { path: 'public/index.html', content: baseHtml },
      { path: 'public/app.js', content: appOnly },
      { path: 'public/api.js', content: apiJs },
      { path: 'public/loans-ui.js', content: orphanLoansUi },
    ],
    futureWritePaths: ['public/app.js'],
  });
  assert.equal(deferred.ok, true);
});

test('needsOverlapReview evaluates 3+ stage plans with zero overlap tasks', () => {
  const plan = {
    stages: [{ id: 'V0' }, { id: 'V1' }, { id: 'V2' }],
    tasks: [{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }, { id: 'T4' }],
    parallelPlan: { overlapTaskIds: [] },
  };
  const spec = { requirements: [{ id: 'R1' }, { id: 'R2' }, { id: 'R3' }] };
  assert.equal(needsOverlapReview(plan, { policy: { enabled: true, startWhen: 'quick', failFast: false, stages: [] }, spec }), true);
});

test('native command loop breaker aborts runaway native sessions cleanly', () => {
  const sessions = createNativeSessions();
  const s = sessions.open({ id: 'r1', projectId: 'p1' }, { taskId: 'T1', maxCommands: 3 }, 'm', process.cwd(), 'Antigravity');
  s.onEvent({ type: 'commandExecution' });
  s.onEvent({ type: 'commandExecution' });
  assert.equal(s.signal.aborted, false);
  s.onEvent({ type: 'commandExecution' });
  assert.equal(s.signal.aborted, true);
  assert.equal(s.signal.reason?.code, 'native_command_loop');
  s.close();
});

test('native worker retries once on non-protected scope drift and hands off to supervisor on repeated stall', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-native-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

  // Case 1: Single non-protected scope drift retries cleanly on turn 2 and succeeds.
  {
    const config = stageFixture();
    const io = stageAdapters();
    const other = io.develop;
    let calls = 0;
    const seenPrompts = [];
    const rawLlm = {
      nativeAgent: true,
      async chat(opts) {
        calls++;
        seenPrompts.push(opts.messages.at(-1).content);
        if (calls === 1) {
          throw Object.assign(Error('原生 Agent 的变更超出任务写入范围，未导入。文件 src/other.mjs'), {
            code: 'native_out_of_scope', outOfScopePaths: ['src/other.mjs'],
          });
        }
        return { content: 'fixed in scope', changes: [{ path: 'src/f0.mjs', content: 'export const part = 1;' }], toolCalls: [] };
      },
    };
    io.develop = async job => {
      if (job.task.id !== 'T0') return other(job);
      const ctx = {
        rawLlm, workspace: path.join(root, 'case1'), signal: job.signal, combinedSignal: job.signal,
        attempt: 1, taskPlan: config.plan, spec: { title: 'Demo', requirements: [] }, requirements: 'Demo', onProgress() {},
        stageHooks: job, retryNote: job.note, lastCommittedSha: job.base.commit,
      };
      return executeOneParallelWorker(ctx, { task: job.task, layer: 0, index: 1, total: 3, baseFiles: job.base.files, stageMaxTurns: 4 });
    };
    const { state } = await runStageSchedule({ ...config, io });
    assert.equal(state.status, 'completed');
    assert.equal(calls, 2);
    assert.match(seenPrompts[1], /src\/other\.mjs/u);
  }

  // Case 2: Repeated native scope drift emits stall and triggers supervisor reassignment to another idle worker.
  {
    const config = stageFixture();
    const io = stageAdapters();
    const other = io.develop;
    let calls = 0;
    const jobs = [];
    const rawLlm = {
      nativeAgent: true,
      async chat() {
        calls++;
        if (calls <= 2) {
          throw Object.assign(Error('原生 Agent 的变更超出任务写入范围，未导入。文件 src/other.mjs'), {
            code: 'native_out_of_scope', outOfScopePaths: ['src/other.mjs'],
          });
        }
        return { content: 'clean handoff', changes: [{ path: 'src/f0.mjs', content: 'export const part = 2;' }], toolCalls: [] };
      },
    };
    io.develop = async job => {
      if (job.task.id !== 'T0') return other(job);
      jobs.push(job);
      const ctx = {
        rawLlm, workspace: path.join(root, 'case2'), signal: job.signal, combinedSignal: job.signal,
        attempt: 1, taskPlan: config.plan, spec: { title: 'Demo', requirements: [] }, requirements: 'Demo', onProgress() {},
        stageHooks: job, retryNote: job.note, lastCommittedSha: job.base.commit,
      };
      return executeOneParallelWorker(ctx, { task: job.task, layer: 0, index: 1, total: 3, baseFiles: job.base.files,
        stageMaxTurns: 6 - (job.correctionTurns ?? 0) });
    };
    const { state } = await runStageSchedule({ ...config, io });
    assert.equal(state.status, 'completed');
    assert.equal(jobs.length, 2);
    assert.equal(state.events.find(e => e.type === 'supervisor_reassign')?.code, 'native_out_of_scope');
    assert.notEqual(jobs[1].task.owner, jobs[0].task.owner);
  }
});

test('managed mode catches unverified README churn early and triggers supervisor reassignment', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-churn-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const config = stageFixture();
  config.plan.tasks[0].writePaths.push('README.md');
  const writeReadme = i => JSON.stringify({ calls: [{ name: 'write_file', arguments: { path: 'README.md', content: '# Note ' + i } }] });
  const finishGood = JSON.stringify({
    calls: [
      { name: 'write_file', arguments: { path: 'src/f0.mjs', content: 'export const ok = true;' } },
      { name: 'finish', arguments: { summary: 'done' } },
    ],
  });
  const replies = [writeReadme(1), writeReadme(2), writeReadme(3), writeReadme(4), finishGood];
  let idx = 0;
  const cli = createCliConfig({ key: 'agy', model: 'offline', command: 'never-launched', prefix: [] }, async () => ({
    terminationConfirmed: true, exitCode: 0,
    stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: replies[idx++], usage: { input_tokens: 10, output_tokens: 5 } } }),
  }));
  const rawLlm = createAgenticLlm({ config: cli });
  const io = stageAdapters();
  const other = io.develop;
  const jobs = [];
  io.develop = async job => {
    if (job.task.id !== 'T0') return other(job);
    jobs.push(job);
    const ctx = {
      rawLlm, workspace: path.join(root, 'main'), signal: job.signal, combinedSignal: job.signal,
      attempt: 1, taskPlan: config.plan, spec: { title: 'Demo', requirements: [] }, requirements: 'Demo', onProgress() {},
      stageHooks: job, retryNote: job.note, lastCommittedSha: job.base.commit,
    };
    return executeOneParallelWorker(ctx, { task: job.task, layer: 0, index: 1, total: 3, baseFiles: job.base.files,
      stageMaxTurns: 12 - (job.correctionTurns ?? 0) });
  };
  const { state } = await runStageSchedule({ ...config, io });
  assert.equal(state.status, 'completed');
  assert.equal(jobs.length, 2);
  assert.equal(state.events.find(e => e.type === 'supervisor_reassign')?.code, 'unverified_churn');
});

test('spec node catches unmapped PRD items early with one bounded repair and fails closed if still unmapped', async () => {
  const convergePrompt = buildMeetingModeratorMessages({ requirements: '交付后在原会话给我交接说明', seatOutputs: [], critiques: [] })[0].content;
  assert.match(convergePrompt, /post-release handoff/iu);
  assert.match(convergePrompt, /NEVER as a separate `inScope` `PRD-xxx`/u);

  const meeting = {
    mode: 'meeting',
    prdHash: 'h1',
    prd: {
      projectTitle: '借用台',
      inScope: [
        { id: 'PRD-001', title: '器材登记', priority: 'P0', requirement: '登记器材' },
        { id: 'PRD-009', title: '实机操作测试验证与交接说明', priority: 'P0', requirement: '提供交接说明' },
      ],
    },
  };
  const missingSpec = {
    title: '借用台', summary: 'x', persistenceRequired: true,
    requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: '器材登记', description: '登记器材', sourceQuote: '登记器材' }],
    nonFunctionalRequirements: [], features: [], dataModel: [], apiRoutes: ['GET /api/equipment'], uiFlows: [], edgeCases: [],
  };
  const fixedSpec = {
    ...missingSpec,
    requirements: [
      ...missingSpec.requirements,
      { id: 'REQ-002', prdId: 'PRD-009', title: '实机操作测试验证与交接说明', description: '确认操作并输出交接说明', sourceQuote: '交接说明' },
    ],
  };
  assert.deepEqual(findUnmappedPrdItems(missingSpec, meeting).map(p => p.id), ['PRD-009']);
  assert.deepEqual(findUnmappedPrdItems(fixedSpec, meeting), []);

  const makeCtx = (replies) => {
    let i = 0;
    const purposes = [];
    const logs = [];
    return {
      purposes, logs,
      ctx: {
        template: 'standard',
        trimmedIteration: '',
        reqHash: 'r1',
        rawRequirements: '借用台需求',
        effectiveRequirements: '借用台需求',
        requirements: '借用台需求',
        meetingResult: meeting,
        combinedSignal: new AbortController().signal,
        runDesignReview: true,
        nodeEnabled: () => true,
        needsHumanGate: () => false,
        onProgress() {},
        guardedLlm: () => ({
          async chat({ purpose }) {
            purposes.push(purpose);
            return { content: JSON.stringify(replies[i++]), receipt: { model: 'test' } };
          },
        }),
        tracer: {
          startNode() {},
          finishNode() {},
          log: (_n, _l, code, msg) => logs.push({ code, msg }),
          recordPrompt() {},
          registerArtifact: () => ({ sha256: 'a' }),
          snapshot: () => ({}),
          listArtifacts: () => [],
        },
        emitSnapshot: async () => {},
      },
    };
  };

  // Case 1: One bounded repair maps PRD-009 cleanly and passes.
  const okRun = makeCtx([missingSpec, fixedSpec]);
  await specNode.run(okRun.ctx);
  assert.deepEqual(okRun.purposes, ['design_spec', 'design_spec_prd_repair']);
  assert.equal(okRun.ctx.specResult.spec.requirements.length, 2);
  assert.ok(okRun.logs.some(l => l.code === 'spec_prd_gap'));

  // Case 2: If repair still leaves PRD-009 unmapped, spec fails early instead of wasting downstream stages.
  const failRun = makeCtx([missingSpec, missingSpec]);
  await assert.rejects(specNode.run(failRun.ctx), /PRD-009/u);
  assert.deepEqual(failRun.purposes, ['design_spec', 'design_spec_prd_repair']);
});

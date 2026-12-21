import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentDesk } from '../lib/agentic/assistant/hub.mjs';
import { inspectLocalGitRepo } from '../lib/runtime/git-worktree.mjs';
import { matchesUnityBaseline, recordUnityBaseline } from '../lib/runtime/unity-baseline.mjs';
import { digest } from '../lib/agentic/workspace/library.mjs';

const answer = (...actions) => ({ actions, answer: '已核对' });
const write = (name, content) => ({ tool: 'write', path: name, content });
const build = { id: 'build', goal: '开发借用台', develop: { request: '借用台', template: 'fast' } };
const graph = (...tasks) => ({ tool: 'route', tasks });
const direct = { tool: 'develop', request: '借用台', template: 'fast' };
const rev = { revision: 'r1', generation: 1 };

test('workflow reports distinguish an actual parallel batch from a shared plan layer', async () => {
  const { createDevelopmentAccess } = await import('../desktop/development.mjs');
  const run = {
    id: 'r',
    projectId: 'p',
    status: 'running',
    tasks: [
      { id: 'A', title: '基础' },
      { id: 'B', title: '登记', dependsOn: ['A'] },
      { id: 'C', title: '台账', dependsOn: ['A'] },
    ],
    schedule: {
      layers: [
        { layer: 0, taskIds: ['A'] },
        { layer: 1, taskIds: ['B', 'C'] },
      ],
    },
    taskStatuses: { A: { status: 'passed', commitSha: 'a'.repeat(40) } },
  };
  const access = createDevelopmentAccess({ store: { getPersistedRunSnapshot: () => run } });
  const read = () => access.read('p', 'r');
  const planned = (await read()).work;
  assert.equal(planned.total, 3);
  assert.equal(planned.passed, 1);
  assert.equal(planned.parallelBatches, 0);
  const result = {
    status: 'passed',
    executionMode: 'parallel',
    parallelBatchId: 'batch-1',
    commitSha: 'b'.repeat(40),
  };
  run.taskStatuses.B = result;
  run.taskStatuses.C = { ...result, status: 'failed' };
  const updated = await read();
  assert.equal(updated.work.parallelBatches, 1);
  assert.equal(updated.work.passed, 2);
  assert.equal(updated.work.tasks[2].status, 'failed');
  assert.deepEqual(updated.work.tasks[1].after, ['A']);
  assert.equal(updated.verified, false);
});

test('a full repair retains actual prior batch commits even when the desk missed the incremental version', async () => {
  const { createDevelopmentAccess } = await import('../desktop/development.mjs');
  const older = 'a'.repeat(40);
  const final = 'b'.repeat(40);
  const run = {
    id: 'r', projectId: 'p', status: 'failed',
    tasks: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    taskStatuses: { A: { status: 'passed', commitSha: final }, B: { status: 'passed', commitSha: final } },
    parallelIntegration: {
      batches: [
        { batchId: 'first', appliedTaskIds: ['A', 'B'], fallbackTaskIds: ['C'], commitSha: older },
        { batchId: 'skipped', requestedTaskIds: ['A', 'C'], appliedTaskIds: [], fallbackTaskIds: ['A', 'C'] },
      ],
    },
  };
  const access = createDevelopmentAccess({ store: { getPersistedRunSnapshot: () => run } });
  const { work, priorBatches } = await access.read('p', 'r');
  assert.equal(work.parallelBatches, 0);
  assert.equal(work.tasks[0].commit, final);
  assert.deepEqual(priorBatches, [{ id: 'first', tasks: ['A', 'B'], commit: older }]);
  run.taskStatuses.A = { status: 'passed', executionMode: 'parallel', parallelBatchId: 'first', commitSha: older };
  assert.deepEqual((await access.read('p', 'r')).priorBatches, []);
});

test('failed acceptance reports the actual review and candidate checks separately from release proof', async () => {
  const { createDevelopmentAccess } = await import('../desktop/development.mjs');
  const commit = 'd'.repeat(40);
  const run = {
    id: 'r', projectId: 'p', status: 'failed', currentNodeId: 'coding',
    nodeTraces: {
      coding: { status: 'passed' }, api_test: { status: 'failed' }, e2e_test: { status: 'passed' },
      review: { status: 'failed' }, release: { status: 'pending' }, acceptance: { status: 'pending', attempt: 0 },
    },
    automaticDelivery: {
      status: 'failed', phase: 'acceptance', error: 'Reached max coding attempts (3) without passing independent acceptance.',
      attempts: [
        { candidateCommit: 'a'.repeat(40) },
        {
          candidateCommit: commit, http: { passed: 4, failed: 1 }, browser: { passed: 2, failed: 0 },
          review: { complete: true, issues: [
            { title: '提示', severity: 'advisory' },
            { title: '写入失败', severity: 'blocking', category: 'code_defect' },
            { title: '缺少断言', severity: 'blocking', category: 'verification_gap' },
          ] },
        },
      ],
    },
  };
  const access = createDevelopmentAccess({ store: { getPersistedRunSnapshot: () => run } });
  const report = await access.read('p', 'r');
  assert.equal(report.phase, 'review');
  assert.deepEqual(report.nodes.map(n => n.id), ['coding', 'api_test', 'e2e_test', 'review', 'release']);
  assert.match(report.message, /3.*未通过/u);
  assert.equal(report.lastAttempt.commit, commit);
  assert.deepEqual(report.lastAttempt.checks.map(c => [c.id, c.passed, c.failed]), [['http', 4, 1], ['browserSuite', 2, 0]]);
  assert.deepEqual(report.lastAttempt.blockers.map(item => item.title), ['写入失败', '缺少断言']);
  assert.deepEqual(report.checks, []);
  assert.equal(report.verified, false);
  assert.equal(report.archive, undefined);
  assert.equal(report.commit, undefined);
  run.workflowGraph = { nodes: [{ id: 'acceptance', title: '自定义检查' }] };
  assert.deepEqual((await access.read('p', 'r')).nodes.map(n => n.title), ['自定义检查']);
});

test('saved workflow reports follow actual progress, list blockers and distinguish skipped checks', async () => {
  const { createDevelopmentAccess } = await import('../desktop/development.mjs');
  const run = {
    id: 'build',
    projectId: 'test',
    currentNodeId: 'meeting',
    status: 'failed',
    nodeTraces: {
      meeting: { status: 'passed', meetingAudit: { blockers: ['核对来源'] } },
      spec: { status: 'failed', logs: [{ level: 'warn', message: '缺失映射 SRC-24' }] },
    },
    automaticDelivery: { phase: 'spec', status: 'failed' },
    modelSelection: { nodes: { spec: { executor: 'managed' }, coding: { executor: 'native' } } },
  };
  const access = createDevelopmentAccess({ store: { getPersistedRunSnapshot: () => run } });
  const read = () => access.read('test', 'build');
  assert.equal((await read()).phase, 'spec');
  assert.deepEqual((await read()).warnings, ['缺失映射 SRC-24']);
  assert.equal((await read()).executor, 'mixed');
  run.automaticDelivery = { phase: 'awaiting_prd_approval', status: 'awaiting_prd_approval' };
  assert.deepEqual((await read()).warnings, ['核对来源']);
  run.status = 'completed';
  run.automaticDelivery = {
    phase: 'completed',
    status: 'completed',
    usage: { calls: 58, unknownUsageCalls: 1 },
    releaseVerification: {
      coldStart: { skipped: true, passed: true },
      browserSuite: { skipped: true, passed: 0, failed: 0, cases: [] },
    },
  };
  const report = await read();
  assert.equal(report.verified, false);
  assert.equal(report.calls, 58);
  assert.equal(report.unknownUsageCalls, 1);
  assert.equal(report.coldStart, undefined);
  assert.ok(report.warnings.some((w) => w.includes('冷启动')));
  assert.ok(report.warnings.some((w) => w.includes('浏览器')));
});
const options = { ...rev, mode: 'greenfield', template: 'fast' };
async function fixture(t, reply, access = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'tf-merge-'));
  const root = path.join(home, 'original');
  await mkdir(root);
  let report,
    truncate = false;
  const calls = [];
  const config = {
    base: path.join(home, 'state', 'agent'),
    development: {
      source: () => rev,
      repository: (repoPath) => ({ repoPath, sourceCommit: 'a'.repeat(40) }),
      ...access,
      versions: () => [{ id: 'v-1', tag: 'v1', label: '协作验收', digest: digest('locked') }],
      find: (owner, ticket) =>
        report?.link.ticket === ticket && report.owner === owner ? report.id : undefined,
      read: async (owner, id) => {
        assert.equal(id, report.id);
        return structuredClone(report);
      },
    },
    bind: () =>
      Object.fromEntries(
        ['lead', 'spec', 'planning', 'review'].map((k) => [
          k,
          { model: 'offline', executor: 'managed', targetId: 'test' },
        ]),
      ),
    async invoke(p) {
      calls.push(p);
      const out = await reply(p, calls.length);
      return {
        finishReason: truncate && calls.length === 1 ? 'length' : 'stop',
        content: JSON.stringify(out),
        receipt: { model: 'offline', inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  let desk = createAgentDesk(config);
  t.after(async () => {
    await desk.close();
    await rm(home, { recursive: true, force: true });
  });
  const send = (verb, params = {}) => desk.dispatch(root, { projectId: 'test', verb, ...params });
  async function run(params = {}) {
    const grant = { limit: 3, text: '做借用台', workers: true, contribute: true, ...params };
    const q = await send('estimate', grant);
    let row = await send('start', { ...grant, confirmed: true, grant: q.id });
    for (let i = 0; i < 3000 && row.status === 'running'; i++) {
      await delay(10);
      row = await send('status', { id: row.id });
    }
    return row;
  }
  const claim = (ref, opts = options) => desk.claimDevelopment('test', ref, opts);
  async function launch(id) {
    const ref = await send('prepareDevelopment', { id, ...options });
    report = {
      ...options,
      owner: 'test',
      id: 'run1',
      link: claim(ref),
      status: 'running',
      verified: false,
      message: '开发中',
    };
    return { ref, report };
  }
  function release() {
    Object.assign(report, {
      status: 'completed',
      verified: true,
      archive: digest('zip'),
      evidence: digest('pass'),
      message: '交付复验通过',
    });
  }
  return {
    truncateFirst() {
      truncate = true;
    },
    send,
    run,
    launch,
    release,
    claim,
    calls,
    root,
    home,
    async restart() {
      await desk.close();
      desk = createAgentDesk(config);
    },
  };
}

test('only a verified Unity seed can replace the empty directory inventory across restart', async t => {
  const sourceCommit = 'b'.repeat(40);
  const f = await fixture(t, () => answer({ ...direct, request: 'Unity 3D 港口' }), {
    repository: repoPath => ({ repoPath, sourceCommit, techStack: 'unity' }),
    unityBaseline: (root, commit) => matchesUnityBaseline(f.home, root, commit),
  });
  const { id } = await f.run({ limit: 1 });
  const options = { ...rev, mode: 'brownfield', template: 'standard', targetRepoPath: f.root, sourceCommit };
  const prepare = () => f.send('prepareDevelopment', { id, ...options });
  const file = path.join(f.root, 'scene');
  await writeFile(file, 'seed');
  await assert.rejects(prepare(), /目录清单已变化/u);
  await recordUnityBaseline(f.home, f.root, sourceCommit, f.root);
  assert.equal(await matchesUnityBaseline(f.home, f.root, 'a'.repeat(40)), false);
  await writeFile(file, 'edit');
  await assert.rejects(prepare(), /目录清单已变化/u);
  await writeFile(file, 'seed');
  await f.restart();
  assert.equal(f.claim(await prepare(), options).turnId, id);
  await writeFile(file, 'edit');
  await assert.rejects(prepare(), /初始工程已变化/u);
});

test('development node preserves prior artifacts, waits for approved release, then resumes dependent work on a fresh grant', async (t) => {
  const f = await fixture(t, ({ agent, messages }, n) => {
    if (n === 1)
      return answer(
        graph(
          { id: 'input', goal: '梳理', actions: [write('约定.md', '同日允许借还')] },
          { ...build, develop: { ...build.develop, include: ['约定.md'] }, after: ['input'] },
          {
            id: 'confirm',
            role: 'review',
            needs: ['review', 'workflow'],
            after: ['build'],
            goal: '对照批准版',
            calls: 1,
          },
        ),
      );
    assert.match(messages[1].content, /交付复验通过/u);
    if (agent.depth)
      return answer(
        { tool: 'workflow' },
        { tool: 'read', path: '@/约定.md' },
        { tool: 'verdict', accept: true, reason: '已对照登记版本' },
      );
    return answer(write('交接.md', '正式交付'));
  });
  const initial = await f.run({ limit: 1 });
  assert.equal(initial.status, 'approval', initial.issue);
  const id = initial.id;
  assert.match(initial.proposal.request, /同日允许借还/u);
  assert.deepEqual(
    initial.routes.map((x) => x.status),
    ['passed', 'approval', 'blocked'],
  );
  const { ref, report } = await f.launch(id);
  assert.throws(() => f.claim(ref), /匹配/u);
  report.work = { total: 2, passed: 2, parallelBatches: 1, tasks: [{ id: 'old', commit: 'a'.repeat(40) }] };
  await f.restart();
  const linked = await f.send('sync', { id });
  assert.equal(linked.proposal.runId, 'run1');
  assert.equal(linked.status, 'handed');
  report.work = { total: 2, passed: 0, parallelBatches: 0, tasks: [{ id: 'new' }] };
  const rewind = await f.send('sync', { id });
  assert.equal(rewind.workflow.previousWork.parallelBatches, 1);
  assert.equal(rewind.workflow.report.work.passed, 0);
  assert.equal(rewind.workflow.report.verified, false);
  report.work = { total: 2, passed: 2, parallelBatches: 0, tasks: [{ id: 'middle', commit: 'b'.repeat(40) }] };
  await f.send('sync', { id });
  report.work = { total: 2, passed: 0, parallelBatches: 0, tasks: [{ id: 'last' }] };
  const nextRewind = await f.send('sync', { id });
  assert.equal(nextRewind.workflow.previousWork.parallelBatches, 1);
  for (const status of ['awaiting_prd_approval', 'failed', 'stopped', 'completed']) {
    report.status = status;
    const pending = await f.send('sync', { id });
    assert.equal(pending.status, 'handed');
    assert.equal(pending.routes.at(-1).status, 'blocked');
    await assert.rejects(f.run({ id }));
  }
  f.release();
  const ready = await f.send('sync', { id });
  assert.equal(ready.status, 'ready');
  assert.equal(f.calls.length, 1);
  assert.equal(ready.routes[1].status, 'passed');
  await f.restart();
  const done = await f.run({ id, limit: 2 });
  assert.equal(done.status, 'completed', done.issue);
  assert.equal(done.workflow.previousWork.tasks[0].id, 'old');
  assert.equal(f.calls.length, 3);
  assert.equal(done.workersLog[0].verdict.accept, true);
  assert.equal(done.verification.proofs.filter((p) => p.source === 'workflow').length, 1);
  assert.deepEqual(
    done.files.map((x) => x.path),
    ['约定.md', '交接.md'],
  );
  assert.equal(done.routes[2].dependencies[0], done.routes[1].evidence);
  assert.equal(done.routes[2].wave, 2);
  assert.ok((await f.send('export', { id })).hash);
  report.evidence = digest('other');
  await assert.rejects(f.send('export', { id }), /验收/u);
  assert.equal((await f.send('status', { id })).invalidated, true);
  assert.equal((await f.send('history'))[0].status, 'invalidated');
  assert.equal((await f.send('sync', { id })).invalidated, true);
  f.release();
  assert.equal((await f.send('status', { id })).status, 'completed');
  assert.equal(f.calls.length, 3);
});

test('a new development request cannot reuse a release produced before the proposal', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const initial = await f.run({ limit: 1 });
  const { report } = await f.launch(initial.id);
  report.updated = '2026-01-01T00:00:00Z';
  f.release();
  await f.send('sync', { id: initial.id });
  const next = await f.run({ runId: report.id, limit: 1 });
  assert.equal(next.status, 'approval');
  const link = () => f.send('link', { id: next.id, runId: report.id });
  await assert.rejects(link(), /匹配/u);
  Object.assign(report, { status: 'running', updated: new Date().toISOString(), verified: false });
  assert.equal((await link()).status, 'handed');
  f.release();
  assert.equal((await f.send('sync', { id: next.id })).status, 'completed');
});

test('direct develop binds the confirmed edition and recovers even if the desktop misses the launch response', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const { id } = await f.run({ limit: 1 });
  await assert.rejects(f.send('prepareDevelopment', { ...options, generation: 4, id }));
  const ticket = await f.send('prepareDevelopment', { id, ...options });
  assert.throws(() => f.claim(ticket, { ...options, template: 'standard' }), /匹配/u);
  assert.throws(() => f.claim(ticket, { ...options, mode: 'brownfield' }), /匹配/u);
  assert.throws(() => f.claim(ticket, { ...options, versionId: 'old' }), /匹配/u);
  assert.throws(() => f.claim(ticket, { ...options, modelSelection: { executor: 'native' } }), /匹配/u);
  assert.throws(() => f.claim(ticket, { ...options, requirePrdApproval: true }), /匹配/u);
  const { report } = await f.launch(id);
  assert.throws(() => f.claim(ticket), /匹配/u);
  report.owner = 'other';
  await assert.rejects(f.send('link', { id, runId: report.id }));
  report.owner = 'test';
  f.release();
  await f.restart();
  const result = await f.send('sync', { id });
  assert.equal(result.status, 'completed', result.issue);
  assert.equal(result.workflow.report.archive, report.archive);
  assert.equal((await f.send('sync', { id })).updated, result.updated);
  assert.equal(f.calls.length, 1);
});

test('a repository proposal pins the inspected directory and commit before launch', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const { id } = await f.run({ limit: 1 });
  const repo = {
    ...rev,
    mode: 'brownfield',
    template: 'standard',
    targetRepoPath: f.root,
    sourceCommit: 'a'.repeat(40),
    modelSelection: { executor: 'managed', targetId: 'sample' },
    requirePrdApproval: true,
  };
  await assert.rejects(f.send('prepareDevelopment', { id, ...repo, sourceCommit: null }));
  await assert.rejects(f.send('prepareDevelopment', { id, ...repo, targetRepoPath: f.root + '-other' }));
  const ticket = await f.send('prepareDevelopment', { id, ...repo });
  for (const changed of [
    { targetRepoPath: f.root + '-other' },
    { sourceCommit: 'b'.repeat(40) },
    { requirePrdApproval: false },
    { modelSelection: { executor: 'native', targetId: 'sample' } },
  ])
    assert.throws(() => f.claim(ticket, { ...repo, ...changed }), /匹配/u);
  assert.equal(f.claim(ticket, repo).turnId, id);
});

test('untrusted workflow cannot be fabricated by a graph or skip a failed predecessor', async (t) => {
  const f = await fixture(t, () =>
    answer(
      graph(
        { id: 'missing', goal: '检查', actions: [{ tool: 'read', path: 'missing.md' }] },
        { ...build, after: ['missing'], verified: true },
      ),
      write('bad.md', 'bad'),
    ),
  );
  const row = await f.run({ limit: 1 });
  assert.equal(row.proposal, undefined);
  assert.equal(row.files.length, 0);
  assert.equal(row.routes.at(-1).status, 'blocked');
  await assert.rejects(f.send('prepareDevelopment', { id: row.id, ...options }));
});

test('development rejects changed source inputs before any formal request', async (t) => {
  const f = await fixture(t, () => answer({ tool: 'read', path: 'input.md' }, direct));
  await writeFile(path.join(f.root, 'input.md'), 'v1');
  const { id } = await f.run({ limit: 1 });
  await writeFile(path.join(f.root, 'input.md'), 'v2');
  await assert.rejects(f.send('prepareDevelopment', { ...options, id }), /输入已发生变化/u);
});

test('a length receipt discards even well formed partial actions and returns feedback within the remaining grant', async (t) => {
  const f = await fixture(t, ({ messages }, n) => {
    if (n === 1) return answer(write('bad.md', '不要采纳'));
    assert.match(messages[1].content, /超过单次输出长度/u);
    return answer(write('ok.md', '已拆分'));
  });
  f.truncateFirst();
  const turn = await f.run({ limit: 2 });
  assert.equal(turn.status, 'completed', turn.issue);
  assert.deepEqual(
    turn.files.map((x) => x.path),
    ['ok.md'],
  );
  assert.equal(turn.calls[0].finishReason, 'length');
  assert.equal(turn.calls[0].unknown, false);
});

test('the lead can recommend only an existing workflow, with final selection bound by the user', async (t) => {
  const f = await fixture(t, ({ messages }, n) => {
    assert.match(messages[1].content, /协作验收/u);
    return answer({ ...direct, versionId: n === 1 ? 'invented' : 'v-1' });
  });
  const row = await f.run({ limit: 2 });
  assert.equal(row.status, 'approval', row.issue);
  assert.equal(f.calls.length, 2);
  assert.equal(row.workflow.recommended.id, 'v-1');
  const ref = await f.send('prepareDevelopment', { id: row.id, ...options });
  assert.throws(() => f.claim(ref, { ...options, versionId: 'v-1' }), /匹配/u);
  assert.equal(f.claim(ref).turnId, row.id);
});

test('a selected failed workflow is readable for diagnosis without converting failure to a delivery', async (t) => {
  const f = await fixture(t, ({ messages }, n) => {
    if (n === 1) return answer(direct);
    if (n === 2) return { actions: [{ tool: 'workflow' }] };
    assert.match(messages[1].content, /规格校验未通过/u);
    assert.doesNotMatch(messages[1].content, /proposalHash/u);
    return answer();
  });
  const { id } = await f.run({ limit: 1 });
  const { report } = await f.launch(id);
  Object.assign(report, { status: 'failed', message: '规格校验未通过' });
  assert.equal((await f.send('sync', { id })).status, 'handed');
  const answerRow = await f.run({ runId: report.id, text: '为什么失败？', readOnly: true, limit: 2 });
  assert.equal(answerRow.status, 'completed', answerRow.issue);
  assert.equal(answerRow.verification.proofs.length, 0);
  assert.equal((await f.send('status', { id })).status, 'handed');
});

test('a successful status without a release digest cannot unlock dependent work', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const { id } = await f.run({ limit: 1 });
  const { report } = await f.launch(id);
  f.release();
  delete report.evidence;
  const row = await f.send('sync', { id });
  assert.equal(row.workflow.report.verified, false);
  assert.equal(row.routes.at(-1).status, 'failed');
  assert.equal(row.status, 'handed');
});

const form =
  '<!doctype html><html lang="zh"><meta charset="utf-8"><body><label>名称<input id="title"></label>' +
  '<label>类别<select id="kind"><option>书</option><option>笔</option></select></label>' +
  "<button onclick=\"localStorage.setItem('row',document.querySelector('#title').value+document.querySelector('#kind').value)\">提交</button>" +
  '<p id="saved"></p><script>document.querySelector("#saved").textContent=localStorage.getItem("row")||"暂无";</script></body></html>';
const scenario = (steps) => ({ tool: 'browser', path: 'index.html', steps });
for (const change of [false, true])
  test(
    'offline page replays independent form and navigation checks, regression=' + change,
    { skip: process.platform !== 'win32', timeout: 60000 },
    async (t) => {
      const f = await fixture(t, () =>
        answer(
          write('index.html', form),
          scenario([
            { label: '名称', fill: '红色' },
            { label: '类别', select: '笔' },
            { text: '提交', click: true },
            { reload: true },
            { text: '红色笔' },
          ]),
          scenario([{ text: '暂无' }]),
          write('index.html', change ? form.replace('setItem', 'getItem') : form + '\n'),
        ),
      );
      const row = await f.run({ limit: 1 });
      assert.equal(
        row.status,
        change ? 'failed' : 'completed',
        row.issue + ' ' + JSON.stringify(row.steps.slice(-3)),
      );
      assert.equal(row.pageTests[0].successful.length, 2);
      if (change) assert.match(row.issue, /红色笔/u);
      else
        for (const screen of row.pages[0].checks) {
          assert.ok(screen.checked.includes('可见 红色笔'));
          assert.ok(screen.checked.includes('可见 暂无'));
        }
    },
  );

const realIsolation = { skip: !process.env.EXECUTION_SANDBOX_EXE && process.platform !== 'darwin' };
for (const [description, value, publish, pass] of [
  ['a sealed peer module can be tested before adoption', 42, true, true],
  ['the integrated test still rejects an incorrect module', 41, true, false],
  ['private peer drafts are never supplied to tests', 42, false, false],
])
  test(description, realIsolation, async (t) => {
    const f = await fixture(t, async ({ agent }, n) => {
      if (n === 1)
        return answer(
          graph(
            { id: 'core', goal: '实现计算', role: 'spec', needs: ['write'], outputs: ['core.cjs'], publish },
            {
              id: 'suite',
              goal: '验证结果',
              role: 'planning',
              needs: ['write'],
              outputs: ['core.test.cjs'],
              publish: true,
            },
          ),
        );
      if (agent.role === 'spec') {
        await delay(60);
        return answer(write('core.cjs', 'module.exports=' + value));
      }
      if (agent.role === 'planning')
        return answer(
          write(
            'core.test.cjs',
            "const value=require('./core.cjs'); console.log('loaded='+value); require('node:test')('value',()=>require('node:assert/strict').equal(value,42))",
          ),
        );
      return answer();
    });
    const row = await f.run({ execute: true, limit: 4 });
    const suite = row.workersLog.find((w) => w.name === 'suite');
    assert.equal(row.routes[0].status, 'passed', row.issue);
    assert.equal(suite.status === 'completed', pass, suite.answer);
    assert.equal(
      row.files.some((file) => file.path === 'core.test.cjs'),
      pass,
    );
    assert.equal(row.status === 'completed', pass, row.issue);
    if (pass) {
      assert.ok(suite.runs.some((r) => r.command === 'node-test' && r.status === 'passed'));
      assert.ok(row.runs.some((r) => r.command === 'node-test' && r.status === 'passed'));
    } else assert.match(suite.answer, publish ? /loaded=41/u : /Cannot find module/u);
  });

test('direct development returns an evidence-bound handoff without another model turn', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const { id } = await f.run({ text: '交付后给我实际检查结果、版本和未验证事项。', limit: 1 });
  const { report } = await f.launch(id);
  f.release();
  Object.assign(report, {
    commit: 'a'.repeat(40), coldStart: true,
    checks: [{ id: 'http', passed: 13, failed: 0 }, { id: 'browserSuite', passed: 4, failed: 0, notRun: 0 }],
  });
  const result = await f.send('sync', { id });
  assert.equal(result.status, 'completed');
  assert.ok(result.answer.includes(report.archive) && result.answer.includes(report.commit));
  assert.match(result.answer, /冷启动通过/u);
  assert.match(result.answer, /接口.*13.*通过/u);
  assert.match(result.answer, /浏览器.*4.*通过/u);
  assert.match(result.answer, /未验证/u);
  await f.restart();
  for (const item of [await f.send('status', { id }), (await f.send('history'))[0], await f.send('sync', { id })]) {
    assert.equal(item.answer, result.answer);
    assert.equal(item.updated, result.updated);
  }
  report.evidence = digest('other release');
  const changed = await f.send('sync', { id });
  assert.equal(changed.status, 'invalidated');
  assert.ok(!changed.answer.includes(report.archive));
  assert.equal(f.calls.length, 1);
});

test('the automatic handoff distinguishes skipped and omitted suites from passes', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const { id } = await f.run({ limit: 1 });
  const { report } = await f.launch(id);
  f.release();
  report.checks = [{ id: 'browserSuite', passed: 3, skipped: true, cases: ['malformed instruction'] }];
  const { answer: text } = await f.send('sync', { id });
  assert.match(text, /浏览器.{0,10}跳过/u);
  assert.match(text, /冷启动.{0,8}未/u);
  assert.match(text, /接口.{0,8}未/u);
  assert.doesNotMatch(text, /3 项通过|malformed instruction/u);
  assert.equal(f.calls.length, 1);
});

test('auto-initializing Git in the workspace folder after a develop proposal does not cause inventory drift', async (t) => {
  const f = await fixture(t, () => answer(direct));
  const { id } = await f.run({ limit: 1 });
  const repo = await inspectLocalGitRepo({ repoPath: f.root, autoInit: true });
  assert.equal(repo.initialized, true);
  const ticket = await f.send('prepareDevelopment', {
    id,
    ...rev,
    mode: 'brownfield',
    template: 'standard',
    modelSelection: { targetId: 'spec' },
    requirePrdApproval: false,
    targetRepoPath: f.root,
    sourceCommit: 'a'.repeat(40),
  });
  assert.ok(ticket.ticket);
});

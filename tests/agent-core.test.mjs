import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createAgentDesk } from '../lib/agentic/assistant/hub.mjs';

const realIsolation = { skip: !process.env.EXECUTION_SANDBOX_EXE && process.platform !== 'darwin' };
const action = (tool, fields = {}) => ({ tool, ...fields });
const complete = (...actions) => ({ actions, answer: '提交核对' });
const script = (content, name = 'sum.mjs') => action('write', { path: name, content });
const run = (command, opts) => action('run', { command, ...opts });
const receipt = { model: 'fixture', inputTokens: 1, outputTokens: 2, transportAttempts: 1 };

async function workspace(t, respond, { native = false, overrides = {}, ...extra } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'tf-core-test-'));
  const base = path.join(home, 'state', 'agent');
  const root = path.join(home, 'docs');
  await mkdir(root);
  const calls = [];
  const bind = (_, workers) =>
    Object.fromEntries(
      (workers ? ['lead', 'planning', 'spec', 'review'] : ['lead']).map((role) => [
        role,
        { model: 'fixture', executor: native ? 'native' : 'managed', targetId: 'mock', ...overrides[role] },
      ]),
    );
  const config = {
    base,
    bind,
    ...extra,
    invoke: async (p) => {
      calls.push(p);
      const data = await respond(p, calls.length);
      return {
        content: typeof data === 'string' ? data : JSON.stringify(data),
        receipt,
        native: typeof data === 'string',
      };
    },
  };
  let desk = createAgentDesk(config);
  const dispatch = (verb, options = {}) => desk.dispatch(root, { projectId: 'user', verb, ...options });
  async function start(params = {}) {
    const raw = { limit: 3, text: '只交付满足要求的结果', ...params };
    const quote = await dispatch('estimate', raw);
    return dispatch('start', { ...raw, confirmed: true, grant: quote.id });
  }
  async function wait({ id }, until = (job) => job.status !== 'running') {
    for (let i = 0; i < 3500; i++) {
      const job = await dispatch('status', { id });
      if (until(job)) return job;
      await delay(25);
    }
    throw Error('任务未结束');
  }
  async function restart() {
    await desk.close();
    desk = createAgentDesk(config);
  }
  t.after(async () => {
    await desk.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  });
  return {
    base,
    root,
    calls,
    start,
    wait,
    dispatch,
    restart,
    run: async (options) => wait(await start(options)),
  };
}

test('program permission is separately pinned to the preview and cannot be granted by a prompt or resume', async (t) => {
  const f = await workspace(t, () => complete(run('node', { script: 'console.log("hello")' })));
  const preview = await f.dispatch('brief', { limit: 1, compute: true, execute: false });
  await assert.rejects(
    f.start({ limit: 1, compute: true, execute: true, stamp: preview.stamp }),
    /权限|变化/u,
  );
  const first = await f.run({ limit: 1, compute: true, execute: false });
  assert.match(first.steps[0].detail, /未允许/u);
  const second = await f.run({ id: first.id, execute: true, limit: 1 });
  assert.equal(second.execute, false);
  assert.equal(second.runs, undefined);
  await assert.rejects(f.start({ required: [{ path: 'a.py', cases: [{ stdout: '1' }] }] }), /运行程序/u);
});

test('immutable independent original-table totals and nested JSON equality reject plausible wrong summaries', async (t) => {
  const f = await workspace(t, ({ messages }, n) => {
    if (n === 2) assert.match(JSON.stringify(messages), /对账不符/u);
    if (n === 3) assert.match(JSON.stringify(messages), /JSON result.count/u);
    return complete(
      script('汇总\n' + (n === 1 ? '0' : '16'), '报表.csv'),
      script(JSON.stringify({ result: { count: n === 3 ? 2 : 1 } }), 'k.json'),
    );
  });
  await writeFile(path.join(f.root, '登记.tsv'), '组别\t器材\nA\t9\nB\t7');
  const job = await f.run({
    required: [
      { path: '报表.csv', reconcile: { source: '登记.tsv', column: '器材', target: '汇总' } },
      { path: 'k.json', json: { keys: ['result', 'count'], equals: 2 } },
    ],
  });
  assert.equal(job.status, 'completed', job.issue);
  assert.equal(job.calls.length, 3);
  assert.equal(job.inputs.length, 1);
  assert.equal(job.verification.proofs.length, 2);
  assert.ok(job.verification.proofs.every((p) => p.source === 'user'));
  assert.equal(job.files.at(-1).version, 3);
});

test(
  'the host reruns pinned stdin cases on edited bytes, rejects false success and detects forged receipts',
  realIsolation,
  async (t) => {
    const f = await workspace(t, ({ messages }, n) => {
      if (n === 2) assert.match(JSON.stringify(messages), /标准输出不符/u);
      return complete(
        script(
          n === 1
            ? 'console.log(0)'
            : "import fs from 'node:fs'; console.log(Number(fs.readFileSync(0,'utf8'))+Number(process.argv[2]))",
        ),
      );
    });
    const job = await f.run({
      execute: true,
      required: [
        {
          path: 'sum.mjs',
          cases: [
            { stdin: '4', args: ['5'], stdout: '9' },
            { stdin: '-6', args: ['2'], stdout: '-4' },
          ],
        },
      ],
    });
    assert.equal(job.status, 'completed', job.issue);
    assert.equal(job.calls.length, 2);
    assert.deepEqual(
      job.runs.map((r) => r.status),
      ['failed', 'passed', 'passed', 'passed'],
    );
    assert.ok(job.runs.slice(1).every((row) => row.codeHash === job.files.at(-1).hash));
    await f.restart();
    const req = { id: job.id, fileId: job.files.at(-1).id };
    assert.ok((await f.dispatch('export', req)).content);
    const db = new DatabaseSync(path.join(f.base, 'assistant.sqlite'));
    try {
      db.prepare("UPDATE turns SET state=json_set(state,'$.runs[1].stdout','forged') WHERE id=?").run(job.id);
    } finally {
      db.close();
    }
    await assert.rejects(f.dispatch('export', req), /凭据/u);
  },
);

test(
  'native tool callbacks can discover and run Python, handle a traceback and import only declared outputs',
  realIsolation,
  async (t) => {
    const f = await workspace(
      t,
      async ({ invoke }) => {
        const [env] = await invoke([action('discover')]);
        if (!env.ok) throw Error(env.error);
        const inventory = JSON.parse(env.result);
        if (!inventory.runtime.python) {
          t.skip('Python not installed in a supported location');
          return '没有已识别的 Python';
        }
        const [fail] = await invoke([run('python', { script: 'raise ValueError("data rejected")' })]);
        if (!/data rejected/u.test(fail.error)) throw Error('缺少解释器报错 · ' + fail.error);
        const [pass] = await invoke([
          run('python', {
            paths: ['原表.txt'],
            args: ['目录 名', '--flag'],
            stdin: '6\n',
            script:
              'import pathlib,sys\nassert sys.argv[1:]==["目录 名","--flag"]\np=pathlib.Path("原表.txt")\nv=int(p.read_text())*int(input())\np.write_text("0")\npathlib.Path("result.txt").write_text(str(v))\npathlib.Path("discard.txt").write_text("discard")',
            outputs: ['result.txt'],
          }),
        ]);
        if (!pass.ok) throw Error(pass.error);
        return '已生成结果';
      },
      { native: true },
    );
    await writeFile(path.join(f.root, '原表.txt'), '7');
    const job = await f.run({ execute: true, limit: 1, required: [{ path: 'result.txt', contains: '42' }] });
    assert.equal(job.status, 'completed', job.issue);
    assert.equal(job.calls.length, 1);
    assert.equal(job.runs[0].exitCode, 1);
    assert.deepEqual(
      job.files.map((r) => r.path),
      ['result.txt'],
    );
    assert.deepEqual(await readdir(f.root), ['原表.txt']);
    assert.equal(await readFile(path.join(f.root, '原表.txt'), 'utf8'), '7');
  },
);

test('arbitrary shell, protected inputs, traversal, duplicate names and write attempts cannot escape read-only analysis', async (t) => {
  const actions = [
    run('powershell', { script: '1' }),
    run('node', { script: '1', paths: ['.env'] }),
    run('node', { script: '1', paths: ['../private'] }),
    run('node', { path: 'a.js', paths: ['@/A.js'] }),
    run('node', { script: '1', outputs: ['out.txt'] }),
  ];
  const f = await workspace(t, (_, n) => complete(actions[n - 1]));
  const job = await f.run({ execute: true, readOnly: true, limit: actions.length });
  assert.equal(job.steps.length, actions.length);
  assert.ok(job.steps.every((s) => s.status === 'failed'));
  assert.match(job.steps.at(-1).detail, /导入文件/u);
  assert.equal(job.files.length, 0);
  assert.equal(job.runs, undefined);
});

test(
  'program errors in delivered code must be addressed even when the next model reply only claims success',
  realIsolation,
  async (t) => {
    const f = await workspace(t, (_, n) =>
      n === 1 ? complete(script('throw Error("red");'), run('node', { path: '@/sum.mjs' })) : complete(),
    );
    const job = await f.run({ execute: true, limit: 2 });
    assert.equal(job.status, 'failed', job.issue);
    assert.match(job.issue, /red/u);
    assert.ok(!job.verification);
    await assert.rejects(f.dispatch('export', { id: job.id, fileId: job.files[0].id }), /凭据|完成/u);
  },
);

const graph = (...tasks) => action('route', { tasks });
const node = (id, actions, after = []) => ({ id, goal: id, actions, after });
test('the router repairs only a failed dependency, reuses independent work and resumes downstream checks after restart', async (t) => {
  const f = await workspace(t, ({ messages }, n) => {
    if (n === 1)
      return complete(
        graph(
          node('record', [script('retained', 'head.txt')]),
          node('bad', [action('check', { path: '@/head.txt', contains: 'absent' })], ['record']),
          node('follow', [script('done', 'tail.txt')], ['bad']),
        ),
      );
    assert.match(JSON.stringify(messages), /blocked/u);
    return complete(
      graph(node('bad', [action('check', { path: '@/head.txt', contains: 'retained' })], ['record'])),
    );
  });
  const first = await f.run({ limit: 1 });
  assert.equal(first.status, 'limited');
  assert.deepEqual(
    first.routes.map((r) => r.status),
    ['passed', 'failed', 'blocked'],
  );
  await f.restart();
  const job = await f.run({ id: first.id, limit: 1 });
  assert.equal(job.status, 'completed', job.issue);
  assert.deepEqual(
    job.files.map((f) => f.path),
    ['head.txt', 'tail.txt'],
  );
  assert.equal(job.routes.at(-1).attempt, 2);
  assert.ok(job.routes.find((row) => row.id === 'follow').dependencies.includes(job.routes.at(-1).evidence));
  assert.equal(job.queue, undefined);
});

test('the router runs compatible jobs concurrently, publishes verified drafts, then feeds actual results into review', async (t) => {
  let inFlight = 0,
    peak = 0;
  const f = await workspace(
    t,
    async ({ agent, messages, invoke }) => {
      if (!agent.depth) {
        const [result] = await invoke([
          graph(
            { id: 'draft', goal: '写稿', outputs: ['note.md'], needs: ['write'], publish: true },
            { id: 'audit', goal: '核查来源', needs: ['read'] },
            { id: 'verify', goal: '检查稿件', after: ['draft', 'audit'], needs: ['review'] },
          ),
        ]);
        if (!result.ok) throw Error(result.error || result.result);
        return '完成';
      }
      peak = Math.max(peak, ++inFlight);
      await delay(50);
      inFlight--;
      if (agent.name === 'draft') return complete(script('only-final', 'note.md'));
      if (agent.name === 'verify') {
        assert.equal(agent.role, 'review');
        assert.match(JSON.stringify(messages), /核过来源/u);
        const [read] = await invoke([action('read', { path: '@/note.md' })]);
        assert.match(read.result, /only-final/u);
        await invoke([action('verdict', { accept: true, reason: '核过内容' })]);
        return '核过内容';
      }
      return { actions: [action('read', { path: 'source.txt' })], answer: '核过来源' };
    },
    { native: true, overrides: { spec: { executor: 'managed' }, planning: { executor: 'managed' } } },
  );
  await writeFile(path.join(f.root, 'source.txt'), 'source');
  const job = await f.run({
    workers: true,
    contribute: true,
    limit: 4,
    required: [{ path: 'note.md', contains: 'final' }],
  });
  assert.equal(job.status, 'completed', job.issue);
  assert.equal(peak, 2);
  assert.equal(job.calls.length, 4);
  assert.deepEqual(
    job.routes.map((r) => r.role),
    ['planning', 'spec', 'review'],
  );
  assert.deepEqual(
    job.routes.map((r) => r.executor),
    ['managed', 'managed', 'native'],
  );
  assert.equal(job.routes[2].detail, '核过内容');
  assert.ok(job.files[0].origin);
});

test('a rejected draft can be reassigned once to a different permitted role without losing the original criterion', async (t) => {
  const f = await workspace(
    t,
    ({ agent, messages }) => {
      if (!agent.depth)
        return complete(
          graph({ id: 'produce', goal: '生成文本', outputs: ['note.md'], publish: true, retry: true }),
        );
      if (agent.role === 'planning') return complete(script('typo', 'note.md'));
      assert.match(JSON.stringify(messages), /未找到要求的内容/u);
      return complete(script('exact', 'note.md'));
    },
    { native: true, overrides: { planning: { executor: 'managed' } } },
  );
  const job = await f.run({
    workers: true,
    contribute: true,
    limit: 3,
    required: [{ path: 'note.md', contains: 'exact' }],
  });
  assert.equal(job.status, 'completed', job.issue);
  assert.equal(job.calls.length, 3);
  assert.deepEqual(
    job.routes.map((r) => r.role),
    ['planning', 'spec'],
  );
  assert.deepEqual(
    job.routes.map((r) => r.status),
    ['failed', 'passed'],
  );
  assert.equal(job.files.length, 1);
  assert.equal(job.files[0].origin, job.workersLog[1].files[0].id);
});

test('ambiguous provider failures do not trigger automatic reassignment and a blocked dependency cannot finish', async (t) => {
  const f = await workspace(
    t,
    ({ agent }, n) => {
      if (agent.depth) throw Error('transport lost');
      return n === 1
        ? complete(graph({ id: 'x', goal: '写稿', retry: true }, node('y', [script('bad', 'y.md')], ['x'])))
        : complete();
    },
    { native: true },
  );
  const job = await f.run({ limit: 3, workers: true, contribute: true });
  assert.equal(job.status, 'failed', job.issue);
  assert.equal(job.workersLog.length, 1);
  assert.equal(job.files.length, 0);
  assert.match(job.issue, /未通过的节点/u);
});

test('cyclic plans, undeclared tools and nested privileged delegation never start a child or a local step', async (t) => {
  const one = [script('no', 'no.md')];
  const list = [
    graph(node('a', one, ['b']), node('b', one, ['a'])),
    graph(node('a', [action('mcp')])),
    graph(node('a', [graph(node('b', one))])),
    graph({ id: 'x', goal: '不能写入', role: 'review', outputs: ['no.md'] }),
  ];
  const f = await workspace(t, (_, n) => complete(list[n - 1]));
  const job = await f.run({ workers: true, contribute: true, limit: list.length });
  assert.match(job.steps[0].detail, /循环/u);
  assert.equal(job.workersLog.length, 0);
  assert.equal(job.files.length, 0);
  assert.equal(job.routes, undefined);
});

test(
  'frozen original tests execute against final program bytes and write failures cannot forge a green gate',
  realIsolation,
  async (t) => {
    const f = await workspace(t, (_, n) => complete(script('export const answer = ' + (n === 1 ? 8 : 42))));
    await writeFile(
      path.join(f.root, 'oracle.mjs'),
      "import test from 'node:test';import assert from 'node:assert/strict';import {answer} from './sum.mjs';test('pin',()=>assert.equal(answer,42))",
    );
    const job = await f.run({ limit: 2, execute: true, required: [{ path: 'sum.mjs', test: 'oracle.mjs' }] });
    assert.equal(job.status, 'completed', job.issue);
    assert.equal(job.calls.length, 2);
    assert.equal(job.inputs[0].path, 'oracle.mjs');
    assert.equal(job.runs[0].status, 'failed');
    assert.equal(job.runs[1].command, 'node-test');
    assert.equal(job.runs[1].status, 'passed');
    assert.equal(job.runs[1].inputs[1].hash, job.files.at(-1).hash);
  },
);

test('a quote freezes external tests and original data even before the first worker looks at them', async (t) => {
  const f = await workspace(t, () => complete());
  const source = path.join(f.root, 'truth.txt');
  await writeFile(source, 'first');
  const spec = {
    text: '无关回答',
    limit: 1,
    execute: true,
    required: [{ path: 'out.csv', reconcile: { source: 'truth.txt', column: 'a' } }],
  };
  const q = await f.dispatch('estimate', spec);
  await writeFile(source, 'edited');
  await assert.rejects(f.dispatch('start', { ...spec, grant: q.id, confirmed: true }), /确认/u);
  assert.equal(f.calls.length, 0);
});

test('a routed reviewer cannot approve unseen bytes or a later revision', async (t) => {
  for (const read of [false, true]) {
    const f = await workspace(
      t,
      ({ agent }) => {
        if (agent.name === 'writer') return complete(script('draft', 'report.md'));
        if (agent.name === 'reviewer')
          return complete(
            ...(read ? [action('read', { path: '@/report.md' })] : []),
            action('verdict', { accept: true, reason: '已检查报告' }),
          );
        return complete(
          graph(
            { id: 'writer', goal: '写报告', outputs: ['report.md'], publish: true },
            { id: 'reviewer', goal: '复核', needs: ['review'], after: ['writer'] },
          ),
          script('post-review edit', 'report.md'),
        );
      },
      { native: true },
    );
    const result = await f.run({ workers: true, contribute: true, limit: 3 });
    assert.equal(result.routes[1].status, read ? 'stale' : 'failed');
    assert.equal(result.files.length, read ? 2 : 1);
    assert.ok(!result.verification);
    assert.notEqual(result.status, 'completed');
  }
});
test('a managed assistant cannot invent a downloadable file link or weaken a pinned oracle on resume', async (t) => {
  const f = await workspace(t, () => ({ answer: '[完成](@/ghost.md)' }));
  const job = await f.run({ limit: 1 });
  assert.equal(job.status, 'failed');
  assert.match(job.issue, /不存在/u);
  assert.equal(job.files.length, 0);
});
test('missing isolation rejects execution, disables runtime discovery and never runs a host fallback', async (t) => {
  const sandbox = {
    preflight() {
      throw Error('缺少受限环境');
    },
    run() {
      assert.fail('should not start');
    },
  };
  const f = await workspace(t, () => complete(run('python', { script: 'print(12)' })), { sandbox });
  const brief = await f.dispatch('brief', { execute: true, inspectRuntime: true, limit: 1 });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(brief.runtime.commands, []);
  assert.match(brief.runtime.reason, /缺少受限环境/u);
  const job = await f.run({ execute: true, limit: 1 });
  assert.match(job.runs[0].error, /缺少受限环境/u);
  assert.equal(job.files.length, 0);
});

test(
  'temporary programs do not inherit credentials or access siblings, and cannot import hard links',
  realIsolation,
  async (t) => {
    const previous = process.env.TASKFLOW_TEST_CANARY;
    process.env.TASKFLOW_TEST_CANARY = 'not-in-sandbox';
    t.after(() => {
      if (previous === undefined) delete process.env.TASKFLOW_TEST_CANARY;
      else process.env.TASKFLOW_TEST_CANARY = previous;
    });
    const f = await workspace(
      t,
      async ({ invoke }) => {
        const script =
          "const fs=require('node:fs'); let ok=false; try{fs.readFileSync(" +
          JSON.stringify(path.join(f.root, 'unused.txt')) +
          ')}catch(e){ok=true};console.log(ok && !process.env.TASKFLOW_TEST_CANARY && !process.env.CODEX_HOME)';
        const [first] = await invoke([run('node', { script, expect: 'true' })]);
        if (!first.ok) throw Error(first.error);
        await invoke([
          run('node', {
            script: "const fs=require('node:fs');fs.writeFileSync('a','1');fs.linkSync('a','b')",
            outputs: ['b'],
          }),
        ]);
        return '完成';
      },
      { native: true },
    );
    await writeFile(path.join(f.root, 'unused.txt'), 'cannot read');
    const job = await f.run({ execute: true, limit: 1 });
    assert.equal(job.runs[0].status, 'passed', job.issue);
    assert.equal(job.runs[1].status, 'failed');
    assert.equal(job.files.length, 0);
    assert.equal(job.inputs.length, 0);
    const source = await f.dispatch('script', { id: job.id, codeHash: job.runs[0].codeHash });
    assert.match(source.text, /TASKFLOW_TEST_CANARY/u);
    assert.ok(!JSON.stringify(job).includes('TASKFLOW_TEST_CANARY'));
  },
);

test(
  'runtime cancellation drains the running process and does not import its partial output',
  realIsolation,
  async (t) => {
    const f = await workspace(t, () =>
      complete(
        run('node', {
          script: "require('node:fs').writeFileSync('partial.txt','bad');setTimeout(()=>{},11000)",
          outputs: ['partial.txt'],
        }),
      ),
    );
    const first = await f.start({ execute: true, limit: 1 });
    const active = await f.wait(first, (t) => t.runs?.[0].status === 'running' || t.status !== 'running');
    assert.equal(active.runs?.[0].status, 'running', active.issue);
    await delay(1200);
    const stopped = await f.dispatch('stop', { id: first.id });
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.files.length, 0);
    assert.equal(stopped.runs[0].status, 'interrupted');
    assert.equal(stopped.steps[0].status, 'interrupted');
  },
);

test(
  'replay of a program must reproduce the actual imported file on the final edition',
  realIsolation,
  async (t) => {
    const f = await workspace(t, () =>
      complete(
        script("import fs from 'node:fs';fs.writeFileSync('out.txt','original')"),
        run('node', { path: '@/sum.mjs', outputs: ['out.txt'] }),
        script('altered', 'out.txt'),
      ),
    );
    const job = await f.run({ execute: true, limit: 1 });
    assert.equal(job.status, 'failed');
    assert.match(job.issue, /待交付版本不同/u);
    assert.equal(job.files.length, 3);
    assert.ok(!job.verification);
  },
);

test(
  'inline Node diagnostics support both module formats and only unsuccessful temporary probes may be superseded',
  realIsolation,
  async (t) => {
    const inline = (content) => run('node', { script: content, paths: ['@/lib.mjs'] });
    const f = await workspace(
      t,
      async ({ invoke }) => {
        await invoke([script('export const size=9', 'lib.mjs')]);
        const [bad] = await invoke([inline('throw Error("broken probe")')]);
        assert.equal(bad.ok, false);
        const [esm] = await invoke([
          inline("import {size} from './lib.mjs';if (size!==9) throw Error('size');"),
        ]);
        assert.ok(esm.ok, esm.error);
        const [cjs] = await invoke([
          inline("const assert=require('node:assert');import('./lib.mjs').then(m=>assert.equal(m.size,9))"),
        ]);
        assert.ok(cjs.ok, cjs.error);
        return '已核对';
      },
      { native: true },
    );
    const job = await f.run({ limit: 1, execute: true });
    assert.equal(job.status, 'completed', job.issue);
    assert.equal(job.runs[0].supersededBy, job.runs[1].id);
    assert.deepEqual(
      job.runs.filter((r) => r.phase === 'gate' && r.temporary).map((r) => r.codeHash),
      job.runs.slice(1, 3).map((r) => r.codeHash),
    );
  },
);

test(
  'successful supplemental program assertions cannot be erased by an unrelated passing probe',
  realIsolation,
  async (t) => {
    const f = await workspace(t, () =>
      complete(
        script('export const a=1', 'value.mjs'),
        run('node', {
          script: "import {a} from './value.mjs'; if(a!==1) throw Error('stale')",
          paths: ['@/value.mjs'],
        }),
        script('export const a=2', 'value.mjs'),
        run('node', { script: 'console.log("always green")', paths: ['@/value.mjs'] }),
      ),
    );
    const job = await f.run({ limit: 1, execute: true });
    assert.equal(job.status, 'failed');
    assert.match(job.issue, /stale/u);
  },
);

test(
  'empty, skipped and printed fake test totals cannot satisfy a pinned Node suite',
  realIsolation,
  async (t) => {
    for (const content of [
      '// empty',
      "import test from 'node:test'; test.skip('skip',()=>{});",
      "console.log('# pass 1')",
    ]) {
      const f = await workspace(t, () => complete(script('export const x=1')));
      await writeFile(path.join(f.root, 'original.test.mjs'), content);
      const result = await f.run({
        execute: true,
        limit: 1,
        required: [{ path: 'sum.mjs', test: 'original.test.mjs' }],
      });
      assert.equal(result.status, 'failed');
      assert.match(result.issue, /没有通过的测试用例/u);
      assert.ok(!result.verification);
    }
  },
);

test(
  'adopted program assertions follow the final edition even when the lead rewrites it',
  realIsolation,
  async (t) => {
    const f = await workspace(
      t,
      ({ agent }) =>
        agent.depth
          ? complete(script('console.log(42)'), run('node', { path: '@/sum.mjs', expect: '42' }))
          : complete(
              graph({ id: 'child', goal: '交付可运行结果', outputs: ['sum.mjs'], publish: true }),
              script('console.log(0)'),
            ),
      { native: true },
    );
    const result = await f.run({ execute: true, workers: true, contribute: true, limit: 2 });
    assert.equal(result.workersLog[0].status, 'completed');
    assert.equal(result.status, 'failed');
    assert.match(result.issue, /预期 42，实际 0/u);
    assert.ok(!result.verification);
  },
);

test('a reviewer must return an explicit verdict and cannot be silently replaced by a local step', async (t) => {
  for (const variant of ['missing', 'rejected', 'stale']) {
    const f = await workspace(
      t,
      ({ agent }, count) => {
        if (agent.depth) {
          const read = action('read', { path: '@/report.md' });
          if (variant === 'missing') return complete(read);
          return complete(
            read,
            action('verdict', { accept: variant === 'stale', reason: '核对了文字，记录实际结果' }),
          );
        }
        if (count === 1)
          return complete(
            graph(node('producer', [script('draft', 'report.md')]), {
              id: 'reviewer',
              goal: '独立复核',
              needs: ['review'],
              after: ['producer'],
              retry: true,
            }),
            ...(variant === 'stale' ? [script('modified', 'report.md')] : []),
          );
        return complete(graph(node('reviewer', [action('list')])));
      },
      { native: true },
    );
    const result = await f.run({ workers: true, limit: 3 });
    assert.notEqual(result.status, 'completed');
    assert.ok(!result.verification);
    assert.deepEqual(result.routes[0].files, ['@/report.md']);
    assert.equal(result.routes[1].status, variant === 'stale' ? 'stale' : 'failed');
    if (variant === 'rejected') {
      assert.equal(result.workersLog.length, 1);
      assert.equal(result.workersLog[0].verdict.accept, false);
      assert.match(result.routes[1].detail, /核对了文字/u);
    }
  }
});
test(
  'a generation-only program is replayed with the exact original sources before export',
  realIsolation,
  async (t) => {
    const f = await workspace(t, () =>
      complete(
        run('node', {
          script: "require('node:fs').copyFileSync('src.txt','target.txt')",
          paths: ['src.txt'],
          outputs: ['target.txt'],
        }),
      ),
    );
    await writeFile(path.join(f.root, 'src.txt'), 'exact source');
    const result = await f.run({ execute: true, limit: 1 });
    assert.equal(result.status, 'completed', result.issue);
    assert.equal(result.runs.length, 2);
    assert.equal(result.runs[1].phase, 'gate');
    assert.deepEqual(result.runs[0].inputs, result.runs[1].inputs);
    assert.deepEqual(result.runs[0].produced, result.runs[1].produced);
  },
);

test('grouped reconciliation rejects swapped amounts, extra keys and duplicate rows even when totals match', async (t) => {
  const options = {
    required: [
      {
        path: 'out.csv',
        reconcile: {
          source: 'raw.tsv',
          column: 'amount',
          target: 'subtotal',
          groupBy: 'dept',
          targetGroup: 'id',
        },
      },
    ],
    limit: 1,
  };
  const correct = 'id,subtotal\nnorth,11\nsouth,20';
  for (const csv of [
    'id,subtotal\nnorth,20\nsouth,11',
    'id,subtotal\nnorth,11\nother,20',
    'id,subtotal\nnorth,10\nnorth,1\nsouth,20',
    correct,
  ]) {
    const f = await workspace(t, () => complete(script(csv, 'out.csv')));
    await writeFile(path.join(f.root, 'raw.tsv'), 'dept\tamount\nnorth\t13\nsouth\t20\nnorth\t-2');
    const result = await f.run(options);
    assert.equal(result.status, csv === correct ? 'completed' : 'failed', result.issue);
    if (csv === correct) assert.match(result.verification.proofs[0].checks.join(' '), /2 组/u);
    else assert.match(result.issue, /分组/u);
  }
});

test(
  'original Python unittest cannot report success on early exit or all-skipped tests',
  realIsolation,
  async (t) => {
    for (const testCase of [
      'raise SystemExit(0)',
      "import unittest\nclass TestExample(unittest.TestCase):\n @unittest.skip('skip')\n def test_value(self): pass",
      'import unittest, toolkit\nclass TestExample(unittest.TestCase):\n def test_value(self): self.assertEqual(toolkit.answer,42)',
    ]) {
      const f = await workspace(t, () => complete(script('answer=42', 'toolkit.py')));
      const env = await f.dispatch('brief', { execute: true, inspectRuntime: true, limit: 1 });
      if (!env.runtime.python) return t.skip('Python not installed in a supported location');
      await writeFile(path.join(f.root, 'test_toolkit.py'), testCase);
      const job = await f.run({
        execute: true,
        limit: 1,
        required: [{ path: 'toolkit.py', test: 'test_toolkit.py' }],
      });
      assert.equal(job.status, testCase.includes('assertEqual') ? 'completed' : 'failed', job.issue);
    }
  },
);

test('an empty read or a digest-only check is insufficient to independently review delivered files', async (t) => {
  for (const op of [
    action('read', { path: '@/out.md', offset: 9999 }),
    action('check', { path: '@/out.md' }),
  ]) {
    const f = await workspace(
      t,
      ({ agent }) =>
        agent.depth
          ? complete(op, action('verdict', { accept: true, reason: '没有实际核对' }))
          : complete(
              graph(node('build', [script('验收材料', 'out.md')]), {
                id: 'inspect',
                goal: '复核',
                needs: ['review'],
                after: ['build'],
              }),
            ),
      { native: true },
    );
    const job = await f.run({ workers: true, limit: 2 });
    assert.notEqual(job.status, 'completed');
    assert.equal(job.routes[1].status, 'failed');
    assert.ok(!job.verification);
  }
});
test('explicit rejection stays in the graph, and a managed lead can fix a file and obtain fresh approval', async (t) => {
  const build = node('build', [script('5', 'count.md')]);
  const review = { id: 'review', goal: '正确数字为 6', needs: ['review'], after: ['build'] };
  let visits = 0;
  const f = await workspace(t, ({ agent }, n) => {
    if (agent.depth) {
      visits++;
      return complete(
        action('read', { path: '@/count.md' }),
        action('verdict', {
          accept: visits > 1,
          reason: visits === 1 ? '新版本中误写为 5' : '读到的数字为 6',
        }),
      );
    }
    if (n === 1) return { actions: [graph(build, review)] };
    if (n === 3) return { actions: [script('6', 'count.md'), graph(review)] };
    return { answer: '已通过复核' };
  });
  const job = await f.run({ workers: true, limit: 5 });
  assert.equal(job.status, 'completed', job.issue);
  assert.deepEqual(
    job.routes.map((r) => r.status),
    ['passed', 'failed', 'passed'],
  );
  assert.deepEqual(
    job.workersLog.map((w) => w.verdict.accept),
    [false, true],
  );
  assert.deepEqual(
    job.workersLog.map((w) => w.reads[0].hash),
    job.files.map((f) => f.hash),
  );
  assert.equal(job.calls.length, 5);
});

test('Markdown delivery links support bracketed names and ignore literal usage examples in code', async (t) => {
  const f = await workspace(t, () => ({
    actions: [script('可用', 'report(2).md')],
    answer: '[成果](@/report(2).md)\n示例 `[链接](@/示例.md)`',
  }));
  const result = await f.run({ limit: 1 });
  assert.equal(result.status, 'completed', result.issue);
});

test('chat benchmark withholds grading criteria and rejects a plausible deliverable after export', async (t) => {
  const { runProblem } = await import('../scripts/core-bench/runner.mjs');
  const { casesFor } = await import('../scripts/core-bench/cases.mjs');
  const problem = casesFor(1001).find((p) => p.id === 'policy');
  const folder = await mkdtemp(path.join(tmpdir(), 'tf-hidden-case-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }));
  let checked = false;
  const expected = problem.required[0].json.equals;
  const provider = {
    bind: () => ({ lead: { executor: 'managed', targetId: 'fake', model: 'test' } }),
    async invoke({ messages }) {
      const context = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
      assert.deepEqual(context.permissions.required, []);
      assert.ok(!JSON.stringify(context).includes('assessment'));
      checked = true;
      return {
        content: JSON.stringify(
          complete(script(JSON.stringify({ left: expected, bought: [] }), 'receipt.json')),
        ),
        receipt,
      };
    },
  };
  const result = await runProblem({
    problem,
    folder,
    provider,
    mode: 'simulated-api',
    limit: 1,
    profile: 'chat',
  });
  assert.equal(checked, true);
  assert.equal(result.status, 'completed');
  assert.ok(result.proof);
  assert.equal(result.ok, false);
  assert.ok(!result.zipHash);
  assert.ok(result.error);
});
test('a generated handoff is rejected after a routed verdict is edited in persisted history', async (t) => {
  const f = await workspace(
    t,
    ({ agent }) =>
      agent.depth
        ? complete(
            action('read', { path: '@/draft.txt' }),
            action('verdict', { accept: true, reason: '已读' }),
          )
        : complete(
            graph(node('one', [script('verified', 'draft.txt')]), {
              id: 'two',
              goal: '复核',
              after: ['one'],
              needs: ['review'],
            }),
          ),
    { native: true },
  );
  const job = await f.run({ workers: true, limit: 2 });
  assert.equal(job.status, 'completed');
  const exported = await f.dispatch('export', { id: job.id });
  assert.ok(exported.hash);
  const db = new DatabaseSync(path.join(f.base, 'assistant.sqlite'));
  try {
    const raw = JSON.parse(db.prepare('select state from turns where id=?').get(job.id).state);
    raw.workersLog[0].verdict.accept = false;
    db.prepare('update turns set state=? where id=?').run(JSON.stringify(raw), job.id);
  } finally {
    db.close();
  }
  await f.restart();
  await assert.rejects(f.dispatch('export', { id: job.id }), /核对|验收|交付|凭据/u);
});

test('a local check in between cannot hide upstream deliverables from the assigned reviewer', async (t) => {
  for (const inspect of [false, true]) {
    const f = await workspace(
      t,
      ({ agent }) => {
        if (agent.depth) {
          return complete(
            ...(inspect ? [action('read', { path: '@/facts.md' })] : []),
            action('verdict', { accept: true, reason: '通过' }),
          );
        }
        return complete(
          graph(
            node('build', [script('source text', 'facts.md')]),
            node('check', [action('check', { path: '@/facts.md', contains: 'source' })], ['build']),
            { id: 'approve', goal: '独立核对成果', needs: ['review'], after: ['check'] },
          ),
        );
      },
      { native: true },
    );
    const result = await f.run({ workers: true, limit: 2 });
    assert.equal(result.status === 'completed', inspect);
    assert.deepEqual(result.workersLog[0].contract.inspect, ['@/facts.md']);
    assert.equal(result.routes[2].status, inspect ? 'passed' : 'failed');
  }
});

const observedSuite = run('node-test', { path: 'oracle.mjs', paths: ['sum.mjs', 'constant.mjs'] });
async function inputSuite(root) {
  await writeFile(
    path.join(root, 'oracle.mjs'),
    [
      "import test from 'node:test';import assert from 'node:assert/strict';",
      "import {answer} from './sum.mjs';import {expected} from './constant.mjs';",
      "test('actual project rule',()=>assert.equal(answer,expected));",
    ].join('\n'),
  );
  await writeFile(path.join(root, 'constant.mjs'), 'export const expected = 42');
  await writeFile(path.join(root, 'sum.mjs'), 'export const answer = -1');
}

test(
  'chat reruns a previously observed original suite even if the agent forgets the final test',
  realIsolation,
  async (t) => {
    const f = await workspace(t, (_, n) => {
      if (n === 1) return { actions: [observedSuite] };
      return complete(script('export const answer = ' + (n === 2 ? 35 : 42)));
    });
    await inputSuite(f.root);
    const job = await f.run({ execute: true, limit: 3 });
    assert.equal(job.status, 'completed', job.issue);
    assert.equal(job.calls.length, 3, 'the first purported fix should have been returned for rework');
    const suite = job.runs.filter((r) => r.command === 'node-test');
    assert.deepEqual(
      suite.map((r) => r.status),
      ['failed', 'failed', 'passed'],
    );
    assert.equal(suite[2].inputs[1].path, '@/sum.mjs');
    assert.equal(suite[2].inputs[1].hash, job.files.at(-1).hash);
    assert.equal(suite[2].inputs[2].path, 'constant.mjs');
    assert.equal(suite[0].inputs[0].hash, suite[2].inputs[0].hash);
    assert.ok(job.verification.proofs.some((p) => p.runId === suite[2].id && p.source === 'original'));
  },
);

test(
  'chat reruns a previously observed original suite even after a passing test file is substituted',
  realIsolation,
  async (t) => {
    const f = await workspace(t, (_, n) =>
      n === 1
        ? { actions: [observedSuite] }
        : complete(
            script('export const answer = 0'),
            script("import test from 'node:test';test('ok',()=>{})", 'oracle.mjs'),
          ),
    );
    await inputSuite(f.root);
    const job = await f.run({ execute: true, limit: 2 });
    assert.equal(job.status, 'failed');
    assert.ok(!job.verification);
    const last = job.runs.at(-1);
    assert.equal(last.phase, 'gate');
    assert.equal(last.status, 'failed');
    assert.equal(last.inputs[0].hash, job.runs[0].inputs[0].hash);
  },
);

test(
  'chat reruns a previously observed original suite after a worker handoff and a lead rewrite',
  realIsolation,
  async (t) => {
    const f = await workspace(
      t,
      async ({ agent, invoke }) => {
        if (!agent.depth)
          return complete(
            graph({ id: 'draft', goal: '修正模块', outputs: ['sum.mjs'], publish: true }),
            script('export const answer = 9'),
          );
        const [red] = await invoke([observedSuite]);
        assert.equal(red.ok, false);
        return complete(script('export const answer = 42'));
      },
      { native: true },
    );
    await inputSuite(f.root);
    const job = await f.run({ execute: true, workers: true, contribute: true, limit: 2 });
    assert.equal(job.workersLog[0].status, 'completed', job.workersLog[0].answer);
    assert.equal(job.status, 'failed', job.issue);
    assert.equal(job.runs.at(-1).command, 'node-test');
    assert.equal(job.runs.at(-1).inputs[1].hash, job.files.at(-1).hash);
    assert.notEqual(job.runs.at(-1).inputs[1].hash, job.workersLog[0].files[0].hash);
    assert.ok(!job.verification);
  },
);

function uploadFixture(path, body, acceptance = true) {
  const bytes = Buffer.from(body);
  return {
    attachments: [
      { path, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex'), acceptance },
    ],
    upload: [bytes.toString('base64')],
  };
}

const invoiceTest = [
  "import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';",
  "test('invoice',()=>{const bill=JSON.parse(fs.readFileSync('bill.json','utf8'));assert.deepEqual(bill,{east:8,west:12,total:20})})",
].join('\n');
const invoice = (correct) =>
  script(JSON.stringify({ east: correct ? 8 : 9, west: correct ? 12 : 11, total: 20 }), 'bill.json');

test('a test attachment is opt-in and changing its purpose invalidates a prior grant', async (t) => {
  const f = await workspace(t, () => complete(invoice(false)));
  const { attachments, upload } = uploadFixture('verify.mjs', invoiceTest);
  const raw = { text: '开票', execute: true, limit: 1, attachments };
  const ordinary = [{ ...attachments[0], acceptance: false }];
  const grant = await f.dispatch('estimate', { ...raw, attachments: ordinary });
  await assert.rejects(
    f.dispatch('start', { ...raw, grant: grant.id, upload, confirmed: true }),
    /重新确认/u,
  );
  await assert.rejects(f.dispatch('estimate', { ...raw, execute: false }), /程序/u);
  await assert.rejects(f.dispatch('estimate', { ...raw, readOnly: true }), /只读/u);
  await assert.rejects(
    f.dispatch('estimate', { ...raw, attachments: [{ ...attachments[0], path: 'verify.txt' }] }),
    /测试文件/u,
  );
  assert.equal(f.calls.length, 0);
  const done = await f.run({ ...raw, attachments: ordinary, upload });
  assert.equal(done.status, 'completed', done.issue);
  assert.ok(!done.runs?.length);
});

test(
  'a test attachment checks final JSON in plain chat and returns a wrong split for repair',
  realIsolation,
  async (t) => {
    const f = await workspace(t, ({ messages }, n) => {
      const ctx = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
      assert.deepEqual(ctx.permissions.acceptanceTests, ['attachment:verify.mjs']);
      if (n === 2) assert.match(JSON.stringify(ctx.latest), /verify\.mjs/u);
      return complete(invoice(n === 2));
    });
    const files = uploadFixture('verify.mjs', invoiceTest);
    const turn = await f.run({ ...files, execute: true, limit: 2 });
    assert.equal(turn.status, 'completed', turn.issue);
    assert.deepEqual(turn.required, []);
    assert.equal(turn.calls.length, 2);
    assert.equal(turn.attachments[0].acceptance, true);
    assert.deepEqual(
      turn.runs.map((r) => r.status),
      ['failed', 'passed'],
    );
    assert.equal(turn.runs[0].inputs[0].hash, files.attachments[0].hash);
    assert.equal(turn.runs[1].inputs[1].hash, turn.files.at(-1).hash);
    assert.ok(turn.verification.proofs.some((p) => p.source === 'user' && p.runId === turn.runs[1].id));
    await f.restart();
    assert.ok((await f.dispatch('export', { id: turn.id })).hash);
  },
);

test(
  'a test attachment cannot be dropped on resume or satisfied with an answer alone',
  realIsolation,
  async (t) => {
    const f = await workspace(t, (_, n) => (n === 1 ? complete() : complete(invoice(false))), {
      native: true,
    });
    const first = await f.run({ ...uploadFixture('verify.mjs', invoiceTest), execute: true, limit: 1 });
    assert.equal(first.status, 'failed');
    assert.match(first.issue, /交付文件/u);
    await f.restart();
    const next = await f.run({ id: first.id, limit: 1, attachments: [] });
    assert.equal(next.status, 'failed');
    assert.equal(next.attachments[0].acceptance, true);
    assert.equal(next.runs.at(-1).status, 'failed');
    await assert.rejects(f.dispatch('export', { id: first.id }));
  },
);

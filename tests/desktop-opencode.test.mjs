import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agents, createRegistry } from '../desktop/cli/catalog.mjs';
import {
  discoverOpenCodeMeta,
  parseOpenCodeApiModels,
  parseOpenCodeModelsOutput,
} from '../desktop/cli/discovery-meta.mjs';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import { createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { runOpenCode } from '../desktop/cli/opencode.mjs';
import { getExecutorCapability } from '../lib/agentic/executors/executor-protocol.mjs';

const item = {
  ...agents.find((a) => a.key === 'opencode'),
  command: process.execPath,
  prefix: [],
  model: 'google-ai-plan/gemini-4-neon',
};

const mock = async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-opencode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = path.join(root, 'opencode.cjs');
  await writeFile(
    cli,
    `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    const arg = (name) => {
      const idx = args.indexOf(name);
      return idx >= 0 ? args[idx + 1] : null;
    };
    assert.equal(args[0], 'run');
    assert.equal(arg('--format'), 'json');
    assert(args.includes('--archived'));
    assert(
      arg('--model') === 'google-ai-plan/gemini-4-neon' ||
        arg('--model') === 'google-ai-plan/gemini-4-neon#high',
    );
    assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
    assert.equal(process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS, 'true');
    const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
    const input = fs.readFileSync(0, 'utf8');
    assert(input.includes('用户需求'));
    const emit = (x) => console.log(JSON.stringify(x));
    const sid = arg('--session') || 'ses-opencode-1';
    if (args.includes('--auto') && cfg.permission?.['*'] === 'allow') {
      assert(!fs.existsSync('.opencode'));
      assert(!fs.existsSync('opencode.json'));
      fs.writeFileSync('app.js', 'updated-by-opencode');
      emit({
        type: 'tool_use',
        sessionID: sid,
        part: { callID: 'c1', tool: 'bash', state: { status: 'completed', metadata: { exit: 0 } } },
      });
      emit({
        type: 'tool_use',
        sessionID: sid,
        part: { callID: 'c2', tool: 'write', state: { status: 'completed', input: { filePath: 'app.js' } } },
      });
      emit({ type: 'text', sessionID: sid, part: { text: '已完成修改' } });
    } else if (args.includes('--auto') && cfg.permission?.['*'] === 'deny' && cfg.permission?.read === 'allow') {
      emit({ type: 'text', sessionID: sid, part: { text: '只读审查通过' } });
    } else {
      assert.equal(cfg.permission?.['*'], 'deny');
      emit({ type: 'text', sessionID: sid, part: { text: '托管回复' } });
    }
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 24, output: 11, cache: { read: 9 } } },
    });
  `,
  );
  return { root, launch: { ...item, prefix: [cli] } };
};

test('OpenCode metadata discovery parses opencode models output and V2 JSONC config without leaking secrets', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'tf-oc-meta-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ocCfgDir = path.join(home, '.config', 'opencode');
  const ocDataDir = path.join(home, '.local', 'share', 'opencode');
  await mkdir(ocCfgDir, { recursive: true });
  await mkdir(ocDataDir, { recursive: true });
  await writeFile(path.join(ocDataDir, 'auth.json'), JSON.stringify({ google: { token: 'SECRET-TOKEN' } }));
  await writeFile(
    path.join(ocCfgDir, 'opencode.jsonc'),
    `{
      // V2 JSONC config
      "model": "google-ai-plan/gemini-4-neon",
      "providers": {
        "opencode": {
          "models": {
            "big-pickle": { "name": "Big Pickle" }
          }
        }
      }
    }`,
  );
  const meta = discoverOpenCodeMeta({ homeDir: home, env: {} });
  assert.equal(meta.authReady, true);
  assert.equal(meta.defaultModel, 'google-ai-plan/gemini-4-neon');
  assert.ok(meta.models.some((m) => m.id === 'opencode/big-pickle'));
  assert.equal(JSON.stringify(meta).includes('SECRET-TOKEN'), false);

  const parsed = parseOpenCodeModelsOutput(
    'google-ai-plan/gemini-4-neon\nopencode/big-pickle\ninvalid line\n',
    'google-ai-plan/gemini-4-neon',
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, 'google-ai-plan/gemini-4-neon');
  assert.equal(parsed[0].provider, 'google-ai-plan');
  assert.equal(parsed[0].isUserDefault, true);
  assert.equal(parsed[1].id, 'opencode/big-pickle');

  const apiModels = parseOpenCodeApiModels(
    JSON.stringify({
      data: [
        {
          id: 'gemini-4-neon',
          providerID: 'google-ai-plan',
          name: 'Gemini 4 Neon',
          type: 'chat',
          enabled: true,
          limit: { context: 1048576 },
          variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }],
        },
        {
          id: 'big-pickle',
          providerID: 'opencode',
          name: 'Big Pickle',
          type: 'chat',
          enabled: true,
          limit: { context: 200000 },
          variants: [],
        },
      ],
    }),
    'google-ai-plan/gemini-4-neon',
  );
  assert.equal(apiModels.length, 2);
  assert.equal(apiModels[0].contextK, 1049);
  assert.deepEqual(apiModels[0].supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(apiModels[0].isUserDefault, true);
  assert.deepEqual(apiModels[1].supportedEfforts, []);
});

test('OpenCode runs coding and read-only steps natively, imports scoped changes, and enforces boundaries', async (t) => {
  const { root, launch } = await mock(t);
  const registry = createRegistry({ scan: async () => [launch] });
  const row = (await registry.refresh()).find((x) => x.key === 'opencode');
  assert.ok(row.role && row.configured);

  const sessions = createNativeSessions();
  const routes = createDesktopWorkflows(registry, {}, sessions);

  // Default selection for cli-opencode auto-matches native executor and supports reasoningEffort variants
  const plan = routes.select({ targetId: 'cli-opencode', model: item.model, reasoningEffort: 'high' });
  assert.equal(plan.executor, 'native');
  assert.equal(plan.reasoningEffort, 'high');

  const reviewer = routes.resolve('review', plan, { id: 'r1', projectId: 'p1' });
  assert.equal(reviewer.nativeAgent, true);
  assert.equal(reviewer.readOnly, true);

  const managedPlan = routes.select({ targetId: 'cli-opencode', executor: 'managed', model: item.model });
  assert.ok(!routes.resolve('review', managedPlan).nativeAgent);

  const coder = routes.resolve('coding', plan, { id: 'r1', projectId: 'p1' });
  const workspace = await mkdtemp(path.join(root, 'repo-'));
  for (const file of ['app.js', '.opencode', 'opencode.json']) {
    await writeFile(path.join(workspace, file), 'original');
  }
  const activity = [];
  const opts = {
    messages: [{ role: 'user', content: '用户需求' }],
    purpose: 'test',
    nativeTask: {
      taskId: 'coding',
      workspace,
      canWrite: (p) => p === 'app.js',
      onActivity: (event) => activity.push(event),
    },
  };
  const reply = await coder.chat(opts);
  assert.deepEqual(reply.changes, [{ path: 'app.js', content: 'updated-by-opencode' }]);
  assert.equal(reply.receipt.transport, 'opencode-cli');
  assert.equal(reply.receipt.inputTokens, 24);
  assert.equal(reply.receipt.outputTokens, 11);
  assert.equal(reply.receipt.cachedInputTokens, 9);
  assert.equal(activity.at(-1).commands, 1);
  assert.deepEqual(activity.at(-1).files, ['app.js']);
  assert.equal(await readFile(path.join(workspace, 'app.js'), 'utf8'), 'original');
  assert.deepEqual(sessions.list('p1', 'r1'), []);

  // Out-of-scope write is rejected
  await assert.rejects(
    coder.chat({ ...opts, nativeTask: { ...opts.nativeTask, canWrite: () => false } }),
    /范围/,
  );

  // Read-only review runs cleanly
  const reviewReply = await reviewer.chat({
    messages: [{ role: 'user', content: '用户需求' }],
    purpose: 'review',
  });
  assert.equal(reviewReply.content, '只读审查通过');
  assert.equal(reviewReply.receipt.transport, 'opencode-cli');

  // Non-native mode rejects tool calls
  await assert.rejects(
    runOpenCode({
      launch: item,
      cwd: root,
      env: {},
      model: item.model,
      prompt: '用户需求',
      native: false,
      run: async () => ({
        terminationConfirmed: true,
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'tool_use', part: { tool: 'bash' } }),
          JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        ].join('\n'),
      }),
    }),
    /工具/,
  );

  // Executor protocol includes opencode-native
  const cap = getExecutorCapability('opencode-native');
  assert.equal(cap?.kind, 'native');
  assert.equal(cap?.supportsResume, true);
});

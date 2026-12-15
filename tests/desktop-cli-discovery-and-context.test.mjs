import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  discoverCodexMeta,
  discoverClaudeMeta,
  discoverPiMeta,
  discoverOpenCodeMeta,
  discoverGeminiMeta,
  parsePiListModelsOutput,
  parseAgyModelsOutput,
  unwrapWindowsCmdShim,
} from '../desktop/cli/discovery-meta.mjs';
import { createRegistry } from '../desktop/cli/catalog.mjs';
import { createCliConfig, normalizeUsageObject } from '../desktop/cli/model.mjs';
import { buildContextSnapshot, consult } from '../desktop/supervisor.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-cli-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('zero-config metadata discovery reads Codex, Claude, Pi, OpenCode, and Gemini models without leaking secrets', async (t) => {
  const home = await tempDir(t);

  // Codex fixture
  const codexDir = path.join(home, '.codex');
  await mkdir(codexDir, { recursive: true });
  await writeFile(path.join(codexDir, 'auth.json'), JSON.stringify({ access_token: 'SECRET-CODEX-TOKEN' }));
  await writeFile(
    path.join(codexDir, 'config.toml'),
    'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\nreview_model = "gpt-5.4-mini"\n',
  );
  await writeFile(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-5.4', display_name: 'GPT-5.4', context_window: 400000 },
        { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', context_window: 272000 },
        { slug: 'hidden-model', visibility: 'hide', context_window: 128000 },
      ],
    }),
  );

  const codex = discoverCodexMeta({ homeDir: home, env: {} });
  assert.equal(codex.authReady, true);
  assert.equal(codex.defaultModel, 'gpt-5.4');
  assert.equal(codex.defaultEffort, 'high');
  assert.deepEqual(
    codex.models.map((m) => m.id),
    ['gpt-5.4', 'gpt-5.4-mini'],
  );
  assert.equal(codex.models[0].contextK, 400);
  assert.equal(codex.models[0].isUserDefault, true);
  assert.equal(JSON.stringify(codex).includes('SECRET-CODEX-TOKEN'), false);

  // Claude fixture
  const claudeDir = path.join(home, '.claude');
  await mkdir(claudeDir, { recursive: true });
  await writeFile(path.join(claudeDir, '.credentials.json'), JSON.stringify({ oauth: 'SECRET-CLAUDE-OAUTH' }));
  await writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      additionalModelOptionsCache: [
        { value: 'claude-sonnet-4-6[1m]', label: 'Claude Sonnet 4.6 (1M)' },
        { value: 'disabled-model', disabled: true },
      ],
      modelAccessCache: [{ apiName: 'claude-opus-4-6', entitled: true }],
    }),
  );
  await writeFile(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({
      model: 'claude-opus-4-6',
      env: { ANTHROPIC_API_KEY: 'sk-ant-SECRET' },
    }),
  );
  const claude = discoverClaudeMeta({ homeDir: home, env: {} });
  assert.equal(claude.authReady, true);
  assert.equal(claude.models.find((m) => m.id === 'claude-sonnet-4-6')?.contextK, 1000);
  assert.equal(claude.models.some((m) => m.id === 'claude-opus-4-6'), true);
  assert.equal(JSON.stringify(claude).includes('SECRET'), false);

  // Claude clean login falls back to official aliases
  const cleanHome = await tempDir(t);
  const claudeClean = discoverClaudeMeta({ homeDir: cleanHome, env: {} });
  assert.deepEqual(
    claudeClean.models.map((m) => m.id),
    ['sonnet', 'opus', 'haiku'],
  );

  // Pi fixture
  const piDir = path.join(home, '.pi', 'agent');
  await mkdir(piDir, { recursive: true });
  await writeFile(path.join(piDir, 'auth.json'), JSON.stringify({ openrouter: { key: 'SECRET-PI-KEY' } }));
  await writeFile(
    path.join(piDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'openrouter', defaultModel: 'deepseek-v3' }),
  );
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        openrouter: {
          apiKey: 'SECRET-MODEL-KEY',
          models: [{ id: 'deepseek-v3', name: 'DeepSeek V3', contextWindow: 128000, reasoning: true }],
        },
      },
    }),
  );
  const pi = discoverPiMeta({ homeDir: home });
  assert.equal(pi.authReady, true);
  assert.equal(pi.defaultModel, 'openrouter/deepseek-v3');
  assert.equal(pi.models[0].contextK, 128);
  assert.equal(JSON.stringify(pi).includes('SECRET'), false);

  // OpenCode + Gemini fixtures
  const ocDir = path.join(home, '.config', 'opencode');
  const ocData = path.join(home, '.local', 'share', 'opencode');
  await mkdir(ocDir, { recursive: true });
  await mkdir(ocData, { recursive: true });
  await writeFile(path.join(ocData, 'auth.json'), JSON.stringify({ anthropic: { token: 'SECRET-OC' } }));
  await writeFile(path.join(ocDir, 'opencode.json'), JSON.stringify({ model: 'anthropic/claude-sonnet-4-6' }));
  const oc = discoverOpenCodeMeta({ homeDir: home, env: {} });
  assert.equal(oc.authReady, true);
  assert.equal(oc.defaultModel, 'anthropic/claude-sonnet-4-6');
  assert.equal(JSON.stringify(oc).includes('SECRET'), false);

  const geminiDir = path.join(home, '.gemini');
  await mkdir(geminiDir, { recursive: true });
  await writeFile(path.join(geminiDir, 'oauth_creds.json'), '{}');
  await writeFile(path.join(geminiDir, 'settings.json'), JSON.stringify({ model: 'gemini-2.5-pro' }));
  const gemini = discoverGeminiMeta({ homeDir: home, env: {} });
  assert.equal(gemini.authReady, true);
  assert.equal(gemini.defaultModel, 'gemini-2.5-pro');
});

test('Pi and Agy CLI table parsers extract models and context windows', () => {
  const piModels = parsePiListModelsOutput(
    'provider model context maxOut reasoning images\nopenrouter deepseek-v3 128K 16K yes no\nanthropic claude-sonnet-4 1M 32K yes yes\n',
    'openrouter/deepseek-v3',
  );
  assert.equal(piModels.length, 2);
  assert.equal(piModels[0].contextK, 128);
  assert.equal(piModels[0].isUserDefault, true);
  assert.equal(piModels[1].contextK, 1000);

  const agyModels = parseAgyModelsOutput('Fetching models...\ngemini-3-pro\tGemini 3 Pro\nclaude-sonnet-4\tClaude Sonnet 4\n');
  assert.equal(agyModels.length, 2);
  assert.equal(agyModels[0].id, 'gemini-3-pro');
  assert.deepEqual(parsePiListModelsOutput('Taskflow terminal test - offline\n'), []);
});

test('Windows .cmd shim unwrapping resolves local JS entries and rejects plain shell scripts', async (t) => {
  if (process.platform !== 'win32') return;
  const dir = await tempDir(t);
  const targetDir = path.join(dir, 'node_modules', 'demo');
  await mkdir(targetDir, { recursive: true });
  const jsEntry = path.join(targetDir, 'cli.js');
  await writeFile(jsEntry, '');
  const validCmd = path.join(dir, 'demo.cmd');
  await writeFile(validCmd, '@ECHO off\r\n"%dp0%\\node_modules\\demo\\cli.js" %*\r\n');
  const unsafeCmd = path.join(dir, 'unsafe.cmd');
  await writeFile(unsafeCmd, '@ECHO off\r\necho nope\r\n');
  const traversalCmd = path.join(dir, 'escape.cmd');
  await writeFile(traversalCmd, '@ECHO off\r\n"%dp0%\\..\\outside.js" %*\r\n');

  assert.equal(unwrapWindowsCmdShim(validCmd), jsEntry);
  assert.equal(unwrapWindowsCmdShim(unsafeCmd), null);
  assert.equal(unwrapWindowsCmdShim(traversalCmd), null);
});

test('CLI adapters pass selected model, reasoning effort, and preserve prompt cache usage', async () => {
  const receipt = (stdout) => ({
    exitCode: 0,
    terminationConfirmed: true,
    stopReason: null,
    truncated: false,
    stdout,
    stderr: '',
  });

  // Claude adapter with explicit model + effort + cache_read/write tokens
  let claudeArgs = [];
  const claudeConfig = createCliConfig(
    {
      key: 'claude',
      name: 'Claude Code',
      command: process.execPath,
      prefix: [],
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
    },
    async (_cmd, args) => {
      claudeArgs = args;
      return receipt(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: '完成分析',
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 150,
          },
        }),
      );
    },
  );
  const claudeLlm = createAgenticLlm({ config: claudeConfig, fetchImpl: () => assert.fail('no HTTP') });
  const claudeReply = await claudeLlm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.ok(claudeArgs.includes('--model') && claudeArgs.includes('claude-sonnet-4-6'));
  assert.ok(claudeArgs.includes('--effort') && claudeArgs.includes('high'));
  assert.equal(claudeReply.usage.cachedInputTokens, 900);

  // Pi adapter splits provider/model and passes --thinking
  let piArgs = [];
  const piConfig = createCliConfig(
    {
      key: 'pi',
      name: 'Pi',
      command: process.execPath,
      prefix: [],
      model: 'openrouter/deepseek-v3',
      reasoningEffort: 'medium',
    },
    async (_cmd, args) => {
      piArgs = args;
      return receipt(
        JSON.stringify({
          type: 'agent_end',
          messages: [
            {
              role: 'assistant',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'ok' }],
              usage: { input: 500, output: 50, cacheRead: 350, cacheWrite: 20 },
            },
          ],
        }),
      );
    },
  );
  const piLlm = createAgenticLlm({ config: piConfig, fetchImpl: () => assert.fail('no HTTP') });
  const piReply = await piLlm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.ok(piArgs.includes('--provider') && piArgs.includes('openrouter'));
  assert.ok(piArgs.includes('--model') && piArgs.includes('deepseek-v3'));
  assert.ok(piArgs.includes('--thinking') && piArgs.includes('medium'));
  assert.equal(piReply.usage.cachedInputTokens, 350);

  // Registry resolve supports model + reasoningEffort overrides
  const registry = createRegistry({
    scan: async () => [{ key: 'pi', name: 'Pi', command: process.execPath, prefix: [], model: 'pi-default' }],
    check: async (item) => ({ ...item, status: 'ready', models: [] }),
  });
  await registry.refresh();
  const overridden = registry.resolve('cli-pi', { model: 'openrouter/deepseek-v3', reasoningEffort: 'high' });
  assert.equal(overridden.model, 'openrouter/deepseek-v3');
  assert.equal(overridden.reasoningEffort, 'high');
});

test('context snapshot & HTTP supervisor consult report honest token breakdown and prompt cache metrics', async () => {
  const result = await consult({
    confirmed: true,
    config: { baseUrl: 'https://example.test/v1', model: 'gpt-5.4', apiKey: 'test-key', reasoningEffort: 'high' },
    text: '检查缓存',
    history: [],
    context: { project: '测试项目' },
    onChunk: () => {},
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.reasoning_effort, 'high');
      return new Response(
        'data: {"choices":[{"delta":{"content":"已收到"}}],"usage":{"prompt_tokens":1000,"completion_tokens":80,"prompt_tokens_details":{"cached_tokens":750}}}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  });
  assert.equal(result.usage.inputTokens, 1000);
  assert.equal(result.usage.cacheReadTokens, 750);
  assert.equal(result.usage.contextWindow, 400000);

  const snap = buildContextSnapshot({
    project: { name: '期刊系统', source: { filename: 'req.md', content: '允许提交初稿与修改稿，并生成独立回执。' } },
    run: { id: 'r1', tasks: [{ id: 'T1', title: '回执接口' }], spec: { summary: '投稿回执系统' } },
    history: [
      { role: 'user', text: '现在进度如何？' },
      {
        role: 'assistant',
        text: '目前在需求分析阶段。',
        model: 'gpt-5.4',
        providerName: 'Codex',
        time: '2026-12-15T00:00:00Z',
        usage: normalizeUsageObject(
          { prompt_tokens: 1000, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 750 } },
          'gpt-5.4',
        ),
      },
    ],
    modelId: 'gpt-5.4',
    providerName: 'Codex',
    contextWindow: 400000,
  });

  assert.equal(snap.contextWindow, 400000);
  assert.ok(snap.totalEstimatedTokens > 0);
  assert.equal(snap.sessionTotals.calls, 1);
  assert.equal(snap.sessionTotals.cacheReadTokens, 750);
  assert.equal(snap.sessionTotals.cacheHitRate, 75);
  assert.ok(snap.previewItems.some((item) => item.kind === 'source'));
  assert.ok(snap.previewItems.some((item) => item.kind === 'history'));

  // Without cache telemetry, cacheHitRate stays null (never fabricated as 0%)
  const noCacheSnap = buildContextSnapshot({
    project: { name: '空缓存测试', source: { content: 'abc' } },
    history: [{ role: 'assistant', text: 'ok', usage: { inputTokens: 100, outputTokens: 20 } }],
    modelId: 'custom-model',
  });
  assert.equal(noCacheSnap.sessionTotals.cacheReadTokens, null);
  assert.equal(noCacheSnap.sessionTotals.cacheHitRate, null);
});

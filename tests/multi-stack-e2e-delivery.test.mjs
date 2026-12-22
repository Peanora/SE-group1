import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { hasVerifiedArchive } from '../lib/agentic/delivery/release-policy.mjs';

function makeMockLlmFactory({ specObj, filesToWrite, acceptancePayload }) {
  let codingStep = 0;
  return () => ({
    async chat({ purpose, role }) {
      const receipt = { role, purpose, model: 'mock-model', inputTokens: 100, outputTokens: 80, durationMs: 5 };
      if (purpose === 'design_spec') {
        return { content: JSON.stringify(specObj), toolCalls: [], receipt };
      }
      if (role === 'coding') {
        if (codingStep < filesToWrite.length) {
          const f = filesToWrite[codingStep++];
          return {
            content: '',
            toolCalls: [{ id: `call_w_${codingStep}`, name: 'write_file', arguments: { path: f.path, content: f.content } }],
            receipt,
          };
        }
        if (codingStep === filesToWrite.length) {
          codingStep += 1;
          return { content: '', toolCalls: [{ id: 'call_check', name: 'run_self_check', arguments: {} }], receipt };
        }
        return { content: '', toolCalls: [{ id: 'call_fin', name: 'finish', arguments: { summary: 'Implemented and verified.' } }], receipt };
      }
      if (purpose === 'generate_cli_acceptance_cases' || purpose === 'generate_package_contract') {
        return { content: JSON.stringify(acceptancePayload), toolCalls: [], receipt };
      }
      // Independent review pass verdict
      return {
        content: JSON.stringify({
          verdict: 'pass',
          routing: 'accepted',
          complete: true,
          summary: '所有功能需求、单元测试与独立契约验收均已通过，无阻塞缺陷。',
          issues: [],
        }),
        toolCalls: [],
        receipt,
      };
    },
  });
}

test('End-to-End Delivery: cli-tool (node-ts-cli) runs full pipeline to sealed & verified ZIP', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-e2e-cli-'));
  try {
    const appProfile = { archetypeId: 'cli-tool', stackId: 'node-ts-cli', runtimeMode: 'auto' };
    const result = await runAgenticDelivery({
      projectId: 'proj-cli',
      runId: 'run-cli-1',
      appProfile,
      workflowTemplate: 'fast',
      requirements: '实现命令行工具 upper：将输入文件转为大写写入输出文件；参数无效返回非 0 退出码。',
      rootDir,
      executable: null,
      useSandbox: false,
      runBrowser: false,
      verifyArchive: true,
      coldStartCheck: true,
      llmForRole: makeMockLlmFactory({
        specObj: {
          title: '文本大写转换 CLI',
          summary: '读取文本文件并转为大写输出。',
          persistenceRequired: false,
          requirements: [{ id: 'REQ-001', title: '转换输入文件为大写', description: '将输入文件内容转为大写并写入输出文件', sourceQuote: '将输入文件转为大写写入输出文件' }],
          features: ['upper 子命令'],
          dataModel: [],
          apiRoutes: [],
          uiFlows: [],
          edgeCases: ['非法参数返回退出码 2'],
        },
        filesToWrite: [
          { path: 'README.md', content: 'Usage: node src/cli.mjs upper a.txt b.txt\n' },
          {
            path: 'src/cli.mjs',
            content: [
              "import { readFileSync, writeFileSync } from 'node:fs';",
              'export function toUpper(s) { return String(s).toUpperCase(); }',
              'const args = process.argv.slice(2);',
              "if (args[0] === 'upper' && args[1] && args[2]) {",
              "  const out = toUpper(readFileSync(args[1], 'utf8'));",
              "  writeFileSync(args[2], out, 'utf8');",
              "  console.log('OK:' + out.trim());",
              '} else if (import.meta.url === `file:///${process.argv[1]?.replace(/\\\\/g, "/")}`) {',
              "  process.stderr.write('usage error\\n');",
              '  process.exit(2);',
              '}',
            ].join('\n') + '\n',
          },
          {
            path: 'tests/cli.test.mjs',
            content: [
              "import test from 'node:test';",
              "import assert from 'node:assert/strict';",
              "import { toUpper } from '../src/cli.mjs';",
              "test('toUpper converts lowercase to uppercase', () => { assert.equal(toUpper('abc'), 'ABC'); });",
            ].join('\n') + '\n',
          },
        ],
        acceptancePayload: {
          cases: [
            {
              id: 'CLI-001',
              name: '[REQ-001] converts file to uppercase',
              args: ['upper', 'a.txt', 'b.txt'],
              setupFiles: [{ path: 'a.txt', content: 'hello cli\n' }],
              expectedExitCode: 0,
              stdoutIncludes: ['OK:HELLO CLI'],
              stderrEmpty: true,
              expectedProjectFiles: [{ path: 'README.md', includes: ['node src/cli.mjs upper'] }],
              expectedFiles: [{ path: 'b.txt', exact: 'HELLO CLI\n' }],
            },
          ],
        },
      }),
    });

    assert.equal(result.status, 'completed', `CLI delivery failed: ${result.error}`);
    assert.equal(result.integrationReport?.overallPassed, true);
    assert.equal(result.delivery?.manifest?.format, 'taskflow-multistack-delivery-v2');
    assert.equal(result.delivery?.manifest?.appProfile?.archetypeId, 'cli-tool');
    assert.equal(result.releaseVerification?.status, 'checks_passed');
    assert.equal(hasVerifiedArchive(result.delivery, result.releaseVerification, appProfile), true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('End-to-End Delivery: sdk-library (ts-npm-sdk) passes clean-room package install & ZIP reverify', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-e2e-sdk-'));
  try {
    const appProfile = { archetypeId: 'sdk-library', stackId: 'ts-npm-sdk', runtimeMode: 'auto' };
    const result = await runAgenticDelivery({
      projectId: 'proj-sdk',
      runId: 'run-sdk-1',
      appProfile,
      workflowTemplate: 'fast',
      requirements: '封装数学工具库 mini-calc-sdk，导出 sum(a, b) 函数。',
      rootDir,
      executable: null,
      useSandbox: false,
      runBrowser: false,
      verifyArchive: true,
      coldStartCheck: true,
      llmForRole: makeMockLlmFactory({
        specObj: {
          title: 'Mini Calc SDK',
          summary: '轻量加法工具库。',
          persistenceRequired: false,
          requirements: [{ id: 'REQ-001', title: '导出 sum 函数', description: '提供 sum(a, b) 计算两数之和', sourceQuote: '导出 sum(a, b) 函数' }],
          features: ['sum'],
          dataModel: [],
          apiRoutes: [],
          uiFlows: [],
          edgeCases: [],
        },
        filesToWrite: [
          { path: 'package.json', content: JSON.stringify({ name: 'mini-calc-sdk', version: '1.0.0', type: 'module', exports: './src/index.mjs' }, null, 2) + '\n' },
          { path: 'src/index.mjs', content: 'export function sum(a, b) { return Number(a) + Number(b); }\n' },
          {
            path: 'tests/sdk.test.mjs',
            content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/index.mjs';\ntest('sum adds numbers', () => { assert.equal(sum(4, 5), 9); });\n",
          },
        ],
        acceptancePayload: {
          consumerScript: "import assert from 'node:assert/strict';\nimport { sum } from 'mini-calc-sdk';\nassert.equal(sum(10, 25), 35);\n",
        },
      }),
    });

    assert.equal(result.status, 'completed', `SDK delivery failed: ${result.error}`);
    assert.equal(result.releaseVerification?.status, 'checks_passed');
    assert.equal(result.releaseVerification?.contractSuite?.artifactName, 'mini-calc-sdk@1.0.0');
    assert.equal(hasVerifiedArchive(result.delivery, result.releaseVerification, appProfile), true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('End-to-End Delivery: browser-extension (edge-chrome-extension) reports L2 MV3 static check honestly instead of faking L3 E2E', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-e2e-ext-'));
  try {
    const appProfile = { archetypeId: 'browser-extension', stackId: 'edge-chrome-extension', runtimeMode: 'auto' };
    const result = await runAgenticDelivery({
      projectId: 'proj-ext',
      runId: 'run-ext-1',
      appProfile,
      workflowTemplate: 'fast',
      requirements: '构建 Manifest V3 速记弹窗插件，提供外部脚本与纯函数格式化。',
      rootDir,
      executable: null,
      useSandbox: false,
      runBrowser: false,
      verifyArchive: true,
      coldStartCheck: true,
      llmForRole: makeMockLlmFactory({
        specObj: {
          title: '速记浏览器插件',
          summary: 'MV3 浏览器弹窗扩展。',
          persistenceRequired: false,
          requirements: [{ id: 'REQ-001', title: 'MV3 弹窗与文本格式化', description: '提供符合 MV3 CSP 的弹窗与格式化函数', sourceQuote: '构建 Manifest V3 速记弹窗插件' }],
          features: ['MV3 popup'],
          dataModel: [],
          apiRoutes: [],
          uiFlows: [],
          edgeCases: [],
        },
        filesToWrite: [
          { path: 'manifest.json', content: JSON.stringify({ manifest_version: 3, name: 'QuickNote', version: '1.0.0', action: { default_popup: 'popup/index.html' } }, null, 2) + '\n' },
          { path: 'popup/index.html', content: '<!doctype html><html><body><div id="app">QuickNote</div><script src="popup.js"></script></body></html>\n' },
          { path: 'popup/popup.js', content: 'export function formatNote(t) { return String(t).trim(); }\n' },
          {
            path: 'tests/ext.test.mjs',
            content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { formatNote } from '../popup/popup.js';\ntest('formatNote trims spaces', () => { assert.equal(formatNote(' hi '), 'hi'); });\n",
          },
        ],
        acceptancePayload: {},
      }),
    });

    assert.equal(result.status, 'failed');
    assert.match(result.error || '', /核心需求验证/u);
    assert.equal(result.integrationReport?.layers?.[2]?.isRealBrowserE2e, false);
    assert.doesNotMatch(result.integrationReport?.layers?.[2]?.name || '', /真实 Edge 桌面端到端/u);
    assert.equal(result.integrationReport?.verificationLevel?.level, 'L2_ENGINEERING');
    assert.equal(result.releaseVerification?.status, 'checks_passed');
    assert.equal(hasVerifiedArchive(result.delivery, result.releaseVerification, appProfile), true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('End-to-End Delivery: web-game (web-canvas-game) smoke probe without real Playwright reports L2 honestly and blocks fake L3 release', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-e2e-game-'));
  try {
    const appProfile = { archetypeId: 'web-game', stackId: 'web-canvas-game', runtimeMode: 'auto' };
    const result = await runAgenticDelivery({
      projectId: 'proj-game',
      runId: 'run-game-1',
      appProfile,
      workflowTemplate: 'fast',
      requirements: '制作 Canvas 2D 计分小游戏，包含纯函数计分模块与 HTML5 首页。',
      rootDir,
      executable: null,
      useSandbox: false,
      runBrowser: false,
      verifyArchive: true,
      coldStartCheck: true,
      llmForRole: makeMockLlmFactory({
        specObj: {
          title: '星际打砖块',
          summary: 'HTML5 Canvas 2D 小游戏。',
          persistenceRequired: false,
          requirements: [{ id: 'REQ-001', title: '游戏计分与画布渲染', description: '提供计分规则模块与 Canvas 页面入口', sourceQuote: '制作 Canvas 2D 计分小游戏' }],
          features: ['计分引擎', 'Canvas 渲染'],
          dataModel: [],
          apiRoutes: [],
          uiFlows: [],
          edgeCases: [],
        },
        filesToWrite: [
          { path: 'public/index.html', content: '<!doctype html><html><body><canvas id="stage" width="640" height="400"></canvas><script type="module" src="/game.js"></script></body></html>\n' },
          { path: 'public/game.js', content: 'const c = document.getElementById("stage"); if (c) c.dataset.ready = "1";\n' },
          { path: 'src/engine.mjs', content: 'export function nextScore(cur, combo) { return cur + 10 * Math.max(1, combo); }\n' },
          {
            path: 'tests/game.test.mjs',
            content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { nextScore } from '../src/engine.mjs';\ntest('nextScore applies combo multiplier', () => { assert.equal(nextScore(0, 3), 30); });\n",
          },
        ],
        acceptancePayload: {},
      }),
    });

    assert.equal(result.status, 'failed');
    assert.match(result.error || '', /核心需求验证/u);
    assert.equal(result.integrationReport?.layers?.[2]?.isRealBrowserE2e, false);
    assert.match(result.integrationReport?.layers?.[2]?.name || '', /首页 HTTP 探活检查/u);
    assert.equal(result.integrationReport?.verificationLevel?.level, 'L2_ENGINEERING');
    assert.equal(result.releaseVerification?.status, 'checks_passed');
    assert.equal(result.releaseVerification?.coldStart?.httpStatus, 200);
    assert.equal(hasVerifiedArchive(result.delivery, result.releaseVerification, appProfile), true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

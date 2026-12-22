import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import {
  PLATFORM_MEMORY_PROJECT_ID,
  buildSelfImprovingPromptFeedback,
  distillAndRecordRunLessons,
} from '../lib/agentic/memory/self-improving-loop.mjs';
import { runAntigravity } from '../desktop/cli/antigravity.mjs';
import {
  unityEditorBinaryPath,
  unityHubEditorRoot,
  unityProjectTemplatesDir,
  unityVersionFromEditorPath,
} from '../lib/runtime/unity-bootstrap.mjs';

test('distillAndRecordRunLessons records actionable PIP, bugs, and failure root causes with deduplication', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'taskflow-self-loop-'));
  const store = openProjectMemoryStore(path.join(dir, 'memory.sqlite'));
  try {
    const input = {
      memoryStore: store,
      projectId: 'proj-alpha',
      runId: 'run-1',
      stackId: 'node-zero-dep-web',
      releasePassed: false,
      failureReason: '冷启动复验失败：未监听 PORT 环境变量导致 500 超时',
      bugTracker: [
        { severity: 'high', rootCause: 'auth-403', summary: '普通成员审批接口未返回 403', blocking: true },
        { severity: 'high', rootCause: 'auth-403', summary: '普通成员审批接口未返回 403', blocking: true },
        { severity: 'low', rootCause: 'typo', summary: '按钮文案拼写', status: 'resolved' },
      ],
      pspReport: {
        pipRecommendations: [
          '【高频根因】记录缺陷最高频根因：「auth-403」（2 次），建议纳入后续检查清单。',
          '【测试规模指标】单元测试 20 SLOC / 业务源码 300 SLOC（测试代码比 0.07），低于 0.2 阈值，建议补充边界与异常单测。',
          '【数据缺失】暂无执行轮次、缺陷与代码规模证据，未生成过程改进建议（未提供）。',
        ],
      },
    };

    const first = distillAndRecordRunLessons(input);
    assert.equal(first.projectRecorded.length, 4);
    assert.equal(first.platformRecorded.length, 4);
    assert.equal(first.skippedDuplicates, 0);

    const second = distillAndRecordRunLessons({ ...input, runId: 'run-2' });
    assert.equal(second.projectRecorded.length, 0);
    assert.equal(second.platformRecorded.length, 0);
    assert.ok(second.skippedDuplicates >= 8);

    const sameProjectFeedback = buildSelfImprovingPromptFeedback({
      memoryStore: store,
      projectId: 'proj-alpha',
      role: 'coding',
      stackId: 'node-zero-dep-web',
    });
    assert.equal(sameProjectFeedback.entries.length, 4);
    assert.match(sameProjectFeedback.block, /历史复盘与平台防踩坑约束/);
    assert.match(sameProjectFeedback.block, /本项目历史/);
    assert.match(sameProjectFeedback.block, /auth-403/);
    assert.doesNotMatch(sameProjectFeedback.block, /数据缺失/);

    const crossProjectFeedback = buildSelfImprovingPromptFeedback({
      memoryStore: store,
      projectId: 'proj-beta',
      role: 'coding',
      stackId: 'node-zero-dep-web',
    });
    assert.equal(crossProjectFeedback.entries.length, 4);
    assert.match(crossProjectFeedback.block, /平台经验/);
    assert.match(crossProjectFeedback.block, /冷启动复验失败/);

    const differentStackFeedback = buildSelfImprovingPromptFeedback({
      memoryStore: store,
      projectId: 'proj-gamma',
      role: 'coding',
      stackId: 'python-fastapi',
    });
    assert.equal(differentStackFeedback.entries.length, 0);
    assert.equal(differentStackFeedback.block, '');
    assert.ok(store.recall({ projectId: PLATFORM_MEMORY_PROJECT_ID }).length >= 4);

    const retiredId = first.projectRecorded[0].id;
    store.retireMemory(retiredId);
    assert.ok(!store.recall({ projectId: 'proj-alpha' }).some(item => item.id === retiredId));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runAntigravity omits --effort when model ID already encodes effort suffix', async () => {
  const captured = [];
  const fakeRun = async (_cmd, args, opts) => {
    captured.push(args);
    const init = JSON.stringify({ event: 'init', init: { permission_mode: 'strict' } });
    const res = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK', usage: { input_tokens: 1, output_tokens: 1 } } });
    opts.onStdout?.(Buffer.from(`${init}\n${res}\n`));
    return { exitCode: 0, terminationConfirmed: true, stopReason: null, truncated: false, stdout: '', stderr: '' };
  };
  await runAntigravity({
    launch: { command: 'agy', prefix: [] },
    cwd: os.tmpdir(),
    env: {},
    model: 'gemini-4-neon-high',
    reasoningEffort: 'medium',
    prompt: 'hi',
    run: fakeRun,
  });
  assert.ok(captured[0].includes('--model'));
  assert.ok(captured[0].includes('gemini-4-neon-high'));
  assert.ok(!captured[0].includes('--effort'));
  const settingsIdx = captured[0].indexOf('--settings');
  assert.ok(settingsIdx >= 0);
  const parsedSettings = JSON.parse(captured[0][settingsIdx + 1]);
  assert.ok(parsedSettings.permissions.deny.includes('write_to_file(*)'));
  assert.ok(parsedSettings.permissions.deny.includes('list_dir(*)'));
  assert.ok(parsedSettings.permissions.deny.includes('run_command(*)'));
});

test('unity-bootstrap resolves macOS and Windows Unity 6 editor and template paths cleanly', () => {
  const macHub = unityHubEditorRoot('darwin');
  assert.equal(macHub, '/Applications/Unity/Hub/Editor');
  const macEditor = unityEditorBinaryPath(macHub, '6000.0.42f1', 'darwin');
  assert.equal(macEditor, '/Applications/Unity/Hub/Editor/6000.0.42f1/Unity.app/Contents/MacOS/Unity');
  assert.equal(unityVersionFromEditorPath(macEditor, 'darwin'), '6000.0.42f1');
  assert.equal(
    unityProjectTemplatesDir(macEditor, 'darwin'),
    '/Applications/Unity/Hub/Editor/6000.0.42f1/Unity.app/Contents/Resources/PackageManager/ProjectTemplates',
  );

  const winHub = unityHubEditorRoot('win32', { ProgramFiles: 'C:\\Program Files' });
  assert.match(winHub, /Unity[\\/]Hub[\\/]Editor$/);
  const winEditor = unityEditorBinaryPath('/Unity/Hub/Editor', '6000.0.42f1', 'win32');
  assert.equal(unityVersionFromEditorPath(winEditor, 'win32'), '6000.0.42f1');
  assert.match(unityProjectTemplatesDir(winEditor, 'win32'), /Data[\\/]Resources[\\/]PackageManager[\\/]ProjectTemplates$/);
});



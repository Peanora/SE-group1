import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectCodeModel, decodeProjectCodeResponse, getProjectCodeTransportFailure } from '../lib/project-code-model.mjs';
import { getModelRequestEvidence, runModelRequestWithEvidence } from '../lib/model-request-evidence.mjs';

test('reference reuse is explicit, bound to supplied files and reproducible with literal overrides', () => {
  const referenceFiles = [{ path: 'src/app.mjs', content: 'original\n' }, { path: 'public/a.js', content: 'keep\n' }];
  const options = { literalFiles: true, referenceFiles };
  const use = 'TASKFLOW-FILES/1\nUSE-REFERENCE\nEND-TASKFLOW-FILES';
  const edit = 'FILE src/app.mjs\nfixed\nEND-TASKFLOW-FILE\n';
  assert.deepEqual(decodeProjectCodeResponse(use, options).map(f => f.content).sort(), ['keep\n', 'original\n']);
  assert.throws(() => decodeProjectCodeResponse(use, { literalFiles: true }));
  const merged = decodeProjectCodeResponse(use.replace('END-TASKFLOW-FILES', edit + 'END-TASKFLOW-FILES'), options);
  assert.deepEqual(merged.map(f => f.content).sort(), ['fixed\n', 'keep\n']);
  assert.deepEqual(decodeProjectCodeResponse('TASKFLOW-FILES/1\n' + edit + 'END-TASKFLOW-FILES', options), [{ path: 'src/app.mjs', content: 'fixed\n' }]);
  assert.throws(() => decodeProjectCodeResponse(use.replace('END-TASKFLOW-FILES', edit + edit + 'END-TASKFLOW-FILES'), options));
});

test('small repairs apply only unique exact edits to verified reference files', () => {
  const first = { path: 'public/app.js', content: 'start();\r\ninitSettings();\r\nrender();\r\n' };
  const other = { path: 'src/app.mjs', content: 'export const routes = {};\n' };
  const options = { literalFiles: true, referenceFiles: [first, other] };
  const edit = { path: first.path, find: 'initSettings();\r\n', replace: '' };
  const wire = edits => `TASKFLOW-EDITS/1\n${JSON.stringify(edits)}\nEND-TASKFLOW-EDITS`;
  assert.deepEqual(decodeProjectCodeResponse(wire([edit]), options), [
    { path: first.path, content: 'start();\r\nrender();\r\n' }, other,
  ]);
  for (const invalid of [[], [{ ...edit, path: 'src/unapproved.mjs' }], [{ ...edit, find: '\r\n' }],
    [{ ...edit, find: 'missing();' }], [{ ...edit, replace: edit.find }], [edit, edit]]) {
    assert.throws(() => decodeProjectCodeResponse(wire(invalid), options), { code: 'invalid_model_response' });
  }
  assert.throws(() => decodeProjectCodeResponse(wire([edit]), { literalFiles: true }), { code: 'invalid_model_response' });
});

const config = { baseUrl: 'https://model.invalid/v1', model: 'project-model', apiKey: 'secret-project-key' };
const task = { id: 'web-1', specRevision: 'spec-confirmed', planRevision: 'plan-confirmed', requirements: '实现输入中指定的工单管理 Web 应用', design: { frontend: '原生 HTML', database: 'SQLite' } };
const files = [{ path: 'src/app.mjs', content: 'export async function createApp() { return {handle: async () => ({status: 503, headers: {}, body: "pending"})}; }' }];
const replacement = [
  { path: 'src/app.mjs', content: 'export async function createApp({databasePath}) { return {handle: async () => ({status: 200, headers: {}, body: "ok"})}; }' },
  { path: 'public/index.html', content: '<!doctype html><script src="/app.js" defer></script><link rel="stylesheet" href="/app.css">' },
  { path: 'public/app.js', content: 'document.title = "工单";' },
  { path: 'public/app.css', content: 'body { color: #333; }' },
];
const normalized = value => [...value].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

test('literal file responses may repeat only the exact ordinal at a closed file boundary', () => {
  const response = 'TASKFLOW-FILES/1\nFILE src/app.mjs\nexport const ok = true;\nEND-TASKFLOW-FILE\nTASKFLOW-FILES/2\nFILE public/app.js\ndocument.title = "Work";\nEND-TASKFLOW-FILE\nEND-TASKFLOW-FILES';
  assert.deepEqual(decodeProjectCodeResponse(response, { literalFiles: true }), [
    { path: 'public/app.js', content: 'document.title = "Work";\n' },
    { path: 'src/app.mjs', content: 'export const ok = true;\n' },
  ]);
  assert.throws(() => decodeProjectCodeResponse(response.replace('TASKFLOW-FILES/2', 'TASKFLOW-FILES/3'), { literalFiles: true }), { code: 'invalid_model_response' });
  assert.throws(() => decodeProjectCodeResponse(response.replace('public/app.js', '../public/app.js'), { literalFiles: true }));
});

function responseFor(proposal = { files: replacement }, extra = {}) {
  return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal) } }], ...extra }));
}

test('related state failures give the repair model both evidence-based consistency checks', async () => {
  let system;
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    system = JSON.parse(options.body).messages[0].content;
    return responseFor();
  } });
  await model({ task, files, feedback: JSON.stringify({ previousIssues: [
    { severity: 'blocking', status: 'open', message: 'POST 创建结果未知，恢复把同字段记录当作成功。' },
    { severity: 'blocking', status: 'open', message: '转入新查询后，刷新失败时显示的仍是旧列表。' },
  ] }) });
  assert.match(system, /同字段、新出现的 ID 或相近时间均不能证明/u);
  assert.match(system, /窄查询的已有列表无法推导较宽查询的完整结果/u);
  await model({ task, files, feedback: JSON.stringify({ previousIssues: [{ severity: 'blocking', status: 'resolved', message: 'POST 结果未知。' }] }) });
  assert.doesNotMatch(system, /同字段、新出现的 ID 或相近时间均不能证明/u);
});

test('scoped numeric status wiring advice follows applicable source references without treating source as a browser result', async () => {
  const view = { path: 'public/stats.js', content: [
    'export function createStatsView(doc) {',
    '  const el = doc.querySelector(\'[data-testid="completion-rate"]\');',
    '  function render(items) { el.textContent = items.length; }',
    '  return { render };',
    '}',
  ].join('\n') };
  const html = { path: 'public/index.html', content: '<output data-testid="completion-rate">0%</output>' };
  const board = { path: 'public/board.js', content: 'export function render(tasks) {}' };
  const step = { op: 'text', testId: 'completion-rate', value: '33%' };
  const context = {
    writablePaths: [view.path, board.path], engineeringContract: { views: [{ selectors: [{ testId: step.testId, role: 'status' }] }] },
    acceptedVerification: { browser: { steps: [step] } },
  };
  let system, user;
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    system = messages[0].content;
    user = JSON.parse(messages[1].content);
    return responseFor();
  } });
  const ask = (files, referenceFiles = [], current = context) =>
    model({ task: JSON.stringify(current), files, referenceFiles, literalFiles: referenceFiles.length > 0 });
  await ask([board, html, view]);
  assert.match(system, /public\/stats\.js 导出 createStatsView/u);
  assert.match(system, /完整任务集合/u);
  await ask([board], [html, view]);
  assert.match(system, /若采用这份实现/u);
  assert.deepEqual(user.files, [board]);
  assert.deepEqual(user.referenceFiles, normalized([html, view]));
  for (const [files, references, selected] of [
    [[{ ...board, content: 'import { createStatsView } from "./stats.js";' }, html], [view], context],
    [[board, { ...html, content: html.content.replace('0%', '33%') }, view], [], context],
    [[board, html, view], [], { ...context, writablePaths: [board.path] }],
    [[board, html, view], [], { ...context, acceptedVerification: { browser: { steps: [{ ...step, value: '0%' }] } } }],
    [[board, html, view], [], { ...context, engineeringContract: { views: [] } }],
  ]) {
    await ask(files, references, selected);
    assert.doesNotMatch(system, /请核对统计渲染接线/u);
  }
});

test('numeric readback examples reach the prompt before instructions to reuse verified files', async () => {
  const reference = [{ path: 'src/stats.mjs', content: 'export const rate = (n, total) => Math.round(n / total * 100);\n' }];
  const context = { ...task, writablePaths: [reference[0].path], httpReadbackExamples: [{ stepId: 'after_update', requestId: 'stats_after_done',
    method: 'GET', path: '/api/stats', fields: [{ path: '$.completionRate', type: 'number', value: 1 / 3 }] }] };
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^httpReadbackExamples .*GET \/api\/stats 的 \$\.completionRate \(number\) = 0\.3333333333333333/u);
    assert.match(messages[0].content, /使用 USE-REFERENCE 前逐项核对参考文件.*存在差异时须用 FILE 块完整覆盖/u);
    assert.deepEqual(JSON.parse(messages[1].content).referenceFiles, reference);
    return responseFor();
  } });
  await model({ task: JSON.stringify(context), files, referenceFiles: reference, literalFiles: true });
});

test('scoped query instructions lead the request when the fixed helpers ignore arguments', async () => {
  const queryTask = JSON.stringify({ ...task, readonlyQueryHelpers: [
    { file: 'public/scripts/api.js', name: 'getTasks', endpoint: '/api/tasks' },
  ] });
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^当前查询任务的固定前置 API/u);
    assert.match(messages[0].content, /requestJson\(tasksPath\)/u);
    assert.deepEqual(JSON.parse(messages[1].content), { task: queryTask, files, feedback: null });
    return responseFor();
  } });
  await model({ task: queryTask, files });
});

test('the prompt names the required entrypoint when it is absent from a writable base', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^当前固定源码还没有 Web 应用入口/u);
    assert.match(messages[0].content, /完整 src\/app\.mjs/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['src/app.mjs'] }) });
});

test('a verified parent option supplies both the native value and unfiltered semantics', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^browserSelectOptions /u);
    assert.match(messages[0].content, /priority-filter 的“全部”选项须使用 value="all"/u);
    assert.match(messages[0].content, /从 API URL 省略 priority 参数/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, browserSelectOptions: [{ testId: 'priority-filter', values: ['high', 'all'] }] }), files });
});

test('the scoped completion percent belongs inside its approved visible element', async () => {
  let leading;
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    leading = messages[0].content.split('\n', 1)[0];
    return responseFor();
  } });
  const step = { op: 'text', testId: 'completion-rate', value: '33%' };
  const run = () => model({ task: JSON.stringify({ ...task, writablePaths: ['public/js/board.js'],
    acceptedVerification: { browser: { steps: [step] } } }), files });
  await run();
  assert.match(leading, /^批准清单直接读取 data-testid="completion-rate"/u);
  assert.match(leading, /接口的数值类型/u);
  step.value = '33';
  await run();
  assert.doesNotMatch(leading, /completion-rate/u);
});

test('the coding prompt preserves inherited controls and stable card nodes only for relevant frontend scope', async () => {
  const board = { path: 'public/scripts/board.js', content: 'export const savedBoard = true;' };
  const existingTask = { id: 'board', writePaths: [board.path] };
  const activeTask = { id: 'stats', writePaths: [board.path] };
  const context = { ...task, activeTask, tasks: [existingTask, activeTask], writablePaths: [board.path],
    acceptedVerification: { browser: { steps: [{ op: 'click', itemTestId: 'task-card', sourceText: 'existing issue' }] } } };
  let prompt;
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    prompt = JSON.parse(options.body).messages[0].content;
    return responseFor();
  } });
  await model({ task: JSON.stringify(context), files: [...files, board] });
  assert.match(prompt, /当前已有且与其他任务共享的前端文件：public\/scripts\/board.js/u);
  assert.match(prompt, /按记录 ID 更新现有节点/u);
  assert.match(prompt, /保留原有控件和事件绑定/u);
  await model({ task: JSON.stringify({ ...context, writablePaths: ['src/app.mjs'] }), files: [...files, board] });
  assert.doesNotMatch(prompt, /当前已有且与其他任务共享的前端文件|按记录 ID 更新现有节点/u);
});

test('only files missing from the fixed source and unbuildable in this stage are excluded from page mounts', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    const leading = messages[0].content.split('\n', 1)[0];
    assert.match(leading, /^当前尚不存在且本任务无权创建的资源是 \/scripts\/drag\.js、\/scripts\/query\.js/u);
    assert.match(leading, /可保留映射供后继挂载/u);
    assert.doesNotMatch(leading, /theme\.js|board\.js/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['public/index.html', 'public/scripts/theme.js'],
    sharedIngressAssets: ['drag', 'query', 'theme', 'board'].map(name => ({ file: `public/scripts/${name}.js`, url: `/scripts/${name}.js` })) }),
  files: [...files, { path: 'public/scripts/board.js', content: 'export const board = true;' }] });
});

test('task-action coding receives exact edit and deletion recovery behavior', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^本轮负责编辑及删除。按 ID 从实际任务读取全部四个预填字段/u);
    assert.match(messages[0].content, /编辑只能更新原记录，不能回退为新增 POST/u);
    assert.match(messages[0].content, /DELETE 失败恢复操作；DELETE 成功立即从本地状态和视图移除这条记录/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['public/scripts/task-actions.js'] }), files });
});

test('an exact fixed prior edit-id mismatch precedes other implementation guidance', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^固定前置源码的隐藏编辑字段/u);
    assert.match(messages[0].content, /data-testid="task-edit-id"/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, editIdentityBinding: { id: 'task-edit-id' } }), files });
});

test('the approved card root opens edit and the scoped direct delete completes in one action', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^批准清单点击的是.*data-testid="task-item"/u);
    assert.match(messages[0].content, /保存时使用原记录 ID 发出 PUT/u);
    assert.match(messages[0].content, /该次点击应立即发出一次实际 DELETE/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, browserCardActions: {
    edit: { itemTestId: 'task-item' },
    remove: { testId: 'task-delete-button' },
  } }), files });
});

test('the approved same-control delete is the first instruction for its coding task', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^本轮负责批准清单的同控件两步删除。/u);
    assert.match(messages[0].content, /唯一可见的 data-testid="task-delete-button" 改显示“确认删除”/u);
    assert.match(messages[0].content, /第二次点击同一标识才发送一次 DELETE/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, browserDeleteConfirmation: { testId: 'task-delete-button' } }), files });
});

test('drag coding makes the approved empty list itself a usable drop target', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^本轮负责真实拖放。已批准的投放目标是 column-doing/u);
    assert.match(messages[0].content, /设置外层列高度不会撑开空列表/u);
    assert.match(messages[0].content, /用可写的外部 drag.js 对真实列表设置 element.style.minBlockSize/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['public/scripts/drag.js'],
    acceptedVerification: { browser: { steps: [{ op: 'drag', targetTestId: 'column-doing' }] } } }), files });
});

test('initial board coding receives scoped drag wiring even when no dedicated drag file is writable', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /当前固定源码还没有 Web 应用入口/u);
    assert.match(messages[0].content, /投放目标是 in-progress.*dragstart.*dragover.*drop.*持久化/u);
    assert.doesNotMatch(messages[0].content, /用可写的外部 drag\.js/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['src/app.mjs', 'public/main.js'],
    acceptedVerification: { browser: { steps: [{ op: 'drag', targetTestId: 'in-progress' }] } } }), files: [] });
});

test('scoped HTTP page checks name the engineering controls a writable page must render', async () => {
  const page = { type: 'request', id: 'board', request: { method: 'GET', path: '/board', assertions: [
    { id: 'ok', op: 'status', value: 200 }, { id: 'one', op: 'textIncludes', value: 'find-input' },
    { id: 'two', op: 'textIncludes', value: 'data-testid="mode-button"' }, { id: 'other', op: 'textIncludes', value: 'private prose' },
  ] } };
  const contract = { views: [{ path: '/board', selectors: [{ role: 'textbox', testId: 'find-input' }, { role: 'button', testId: 'mode-button' }] }] };
  const context = { ...task, writablePaths: ['src/app.mjs', 'public/board.html'], acceptedVerification: { steps: [page] }, engineeringContract: contract };
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const prompt = JSON.parse(options.body).messages[0].content;
    assert.match(prompt, /GET \/board 的 textbox（find-input）.*button（data-testid="mode-button"）.*可见控件/u);
    assert.doesNotMatch(prompt, /private prose/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify(context), files: [] });
  await model({ task: JSON.stringify(context), files });
});

test('query coding immediately clears local state before a subsequent sort', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^本轮负责查询控件。输入事件立即同步当前关键词/u);
    assert.match(messages[0].content, /只延迟网络请求，不延迟本地输入状态/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['public/scripts/query.js'] }), files });
});

test('a concatenating readonly API receives the exact optional query separator', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^固定前置 API 中的 query_suffix 方法/u);
    assert.match(messages[0].content, /非空参数必须以一个且仅一个 \? 开头/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, writablePaths: ['public/scripts/query.js'],
    readonlyQueryHelpers: [{ name: 'getTasks', endpoint: '/api/tasks', convention: 'query_suffix' }] }), files });
});

test('integration coding distinguishes empty HTML from controls rendered in a browser', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^最终集成。/u);
    assert.match(messages[0].content, /README 的项目结构请用代码块外的 Markdown 列表/u);
    assert.match(messages[0].content, /Node\.js、SQLite、HTML、CSS、JavaScript/u);
    assert.match(messages[0].content, /task-card、task-edit-button、task-delete-button/u);
    assert.match(messages[0].content, /不应强制出现在空页面的 HTTP 正文/u);
    assert.match(messages[0].content, /不得直接导入到没有 DOM 的 Node 测试/u);
    return responseFor();
  } });
  await model({ task: JSON.stringify({ ...task, executionScope: { kind: 'integration' } }), files });
});

async function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('项目模型发送完整任务资料及固定Web契约，只返回规范化多文件建议', async () => {
  await withEnv({ LLM_THINKING: 'disabled', LLM_JSON_MODE: '1', LLM_MAX_TOKENS: '99999' }, async () => {
    const controller = new AbortController();
    const feedback = [{ message: '需要修复工单权限' }];
    const model = createProjectCodeModel({ config, fetchImpl: async (url, options) => {
      assert.equal(String(url), 'https://model.invalid/v1/chat/completions');
      assert.equal(options.signal, controller.signal);
      assert.equal(options.headers.Authorization, `Bearer ${config.apiKey}`);
      const body = JSON.parse(options.body);
      assert.equal(body.model, config.model);
      assert.equal(body.max_tokens, 32768);
      assert.deepEqual(body.thinking, { type: 'disabled' });
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.deepEqual(JSON.parse(body.messages[1].content), { task, files, feedback });
      const system = body.messages[0].content;
      for (const required of ['src/app.mjs', 'createApp({databasePath})', 'body:string|Buffer', 'SQLite', 'stdout', 'console.log', 'public', 'self', 'Shell', '.platform',
        'app_', 'app_session', 'HttpOnly', 'Authorization 不会透传', '256KiB', 'img-src 仅允许同源图片', '不能嵌入 data: URL', '逐任务候选要在当前文件集内启动', '与静态表完全一致的 URL 键', '返回完整的 404 响应',
        '不能在基础任务顶层导入、预加载或引用尚未产出的下游文件', '下游任务使用已交付的扩展接口', '保留已确认的选择器']) assert.ok(system.includes(required), required);
      assert.ok(!options.body.includes(config.apiKey));
      return responseFor({ files: replacement, commands: ['ignored'], passed: true, status: 'accepted' }, { usage: { prompt_tokens: 100, completion_tokens: 80 } });
    } });
    assert.deepEqual(await model({ task, files, feedback, signal: controller.signal }), {
      files: normalized(replacement), usage: { inputTokens: 100, outputTokens: 80 }, model: config.model,
    });
  });
});

test('默认复用LLM配置，首次可不提供文件，未知或非法用量保留null', async () => {
  await withEnv({ LLM_BASE_URL: config.baseUrl, LLM_MODEL: config.model, LLM_API_KEY: config.apiKey, LLM_THINKING: '', LLM_JSON_MODE: '0' }, async () => {
    const model = createProjectCodeModel({ fetchImpl: async (_url, options) => {
      assert.equal(options.headers.Authorization, `Bearer ${config.apiKey}`);
      const request = JSON.parse(options.body);
      assert.equal('response_format' in request, false);
      assert.deepEqual(JSON.parse(request.messages[1].content).files, []);
      return responseFor(undefined, { usage: { prompt_tokens: -1, completion_tokens: '40' } });
    } });
    assert.deepEqual((await model({ task })).usage, { inputTokens: null, outputTokens: null });
  });
  for (const usage of [undefined, {}, { prompt_tokens: 0, completion_tokens: 0 }, { prompt_tokens: 12, completion_tokens: 1.5 }, { prompt_tokens: Number.MAX_SAFE_INTEGER + 1, completion_tokens: null }]) {
    const result = await createProjectCodeModel({ config, fetchImpl: async () => responseFor(undefined, { usage }) })({ task, files });
    assert.deepEqual(result.usage, { inputTokens: Number.isSafeInteger(usage?.prompt_tokens) && usage.prompt_tokens >= 0 ? usage.prompt_tokens : null, outputTokens: Number.isSafeInteger(usage?.completion_tokens) && usage.completion_tokens >= 0 ? usage.completion_tokens : null });
  }
});

test('非法配置和不可序列化资料在发送前拒绝，不回显秘密', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return responseFor(); };
  for (const invalid of [{ ...config, baseUrl: 'file:///secret-project-key' }, { ...config, baseUrl: 'invalid secret-project-key' }, { ...config, baseUrl: 'https://secret-project-key@model.invalid/' }, { ...config, model: '' }]) {
    await assert.rejects(createProjectCodeModel({ config: invalid, fetchImpl })({ task, files }), error => !error.message.includes(config.apiKey));
  }
  await withEnv({ LLM_THINKING: 'bad-secret-project-key' }, async () => {
    await assert.rejects(createProjectCodeModel({ config, fetchImpl })({ task, files }), error => /LLM_THINKING/u.test(error.message) && !error.message.includes(config.apiKey));
  });
  const circular = {};
  circular.self = circular;
  await assert.rejects(createProjectCodeModel({ config, fetchImpl })({ task: circular, files }), /无法序列化/u);
  assert.equal(calls, 0);
});

test('输入不允许平台文件或越界路径，不向模型发送未授权资料', async () => {
  let calls = 0;
  const model = createProjectCodeModel({ config, fetchImpl: async () => { calls++; return responseFor(); } });
  for (const path of ['package.json', '.platform/secret-project-key.json', '../secret-project-key.txt', 'public/../data.json', 'src\\app.mjs', 'src/%2e%2e/secret.txt']) {
    await assert.rejects(model({ task, files: [{ path, content: 'sensitive input' }] }), error => /输入文件/u.test(error.message) && !error.message.includes(config.apiKey) && !error.message.includes('sensitive input'));
  }
  assert.equal(calls, 0);
});

test('输出路径、纯文本、数量和大小在模型响应后继续受校验，整批拒绝', async () => {
  for (const invalid of [
    { path: 'package.json', content: '{}' },
    { path: 'server.mjs', content: 'console.log(1)' },
    { path: '.platform/disallowed.json', content: 'candidate data' },
    { path: '../outside-project.txt', content: 'outside' },
    { path: 'public/CON.txt', content: 'reserved' },
    { path: 'src/app.mjs', content: '\0' },
    { path: 'public/large.txt', content: 'x'.repeat(128 * 1024 + 1) },
  ]) {
    const model = createProjectCodeModel({ config, fetchImpl: async () => responseFor({ files: [{ path: 'README.md', content: 'valid' }, invalid] }) });
    await assert.rejects(model({ task, files }), error => /输出文件/u.test(error.message) && !error.message.includes(config.apiKey));
  }
  const duplicate = [{ path: 'public/a.js', content: '' }, { path: 'public/A.js', content: '' }];
  const overCount = Array.from({ length: 61 }, (_, index) => ({ path: `src/file-${index}.js`, content: '' }));
  for (const rejected of [duplicate, overCount]) await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => responseFor({ files: rejected }) })({ task, files }), /输出文件/u);
});

test('空建议、非法JSON、无正常结束和截断结果不被当作已完成', async () => {
  for (const proposal of [null, {}, [], { files: [] }, { files: 'done' }, { files: [{ path: 1, content: '' }] }, { files: [{ path: 'src/app.mjs', content: null }] }]) {
    await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => responseFor(proposal) })({ task, files }), /文件建议|输出文件/u);
  }
  for (const [finish_reason, pattern] of [['length', /截断/u], ['content_filter', /未正常结束/u], [null, /未正常结束/u], ['tool_calls', /未正常结束/u]]) {
    await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => responseFor(undefined, { choices: [{ finish_reason, message: { content: '{"files":' } }] }) })({ task, files }), pattern);
  }
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => new Response('{"choices":') })({ task, files }), /有效 JSON 响应/u);
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => responseFor(undefined, { choices: [{ finish_reason: 'stop', message: { content: '{"files":' } }] }) })({ task, files }), /有效 JSON 文件建议/u);
});

test('服务错误、读取异常和响应正文中的URL与秘密不进入错误', async () => {
  const secret = `${config.apiKey} https://private.invalid/?token=secret-url`;
  for (const fetchImpl of [
    async () => new Response(secret, { status: 401 }),
    async () => { throw new Error(secret); },
    async () => new Response(secret),
    async () => responseFor(undefined, { error: { message: secret } }),
    async () => responseFor(undefined, { choices: [{ finish_reason: 'stop', message: { content: secret } }] }),
    async () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error(secret)); } })),
    async () => ({ ok: true, body: { getReader() { throw new Error(secret); } } }),
  ]) {
    await assert.rejects(createProjectCodeModel({ config, fetchImpl })({ task, files }), error => {
      assert.ok(!error.message.includes(config.apiKey));
      assert.ok(!error.message.includes('private.invalid'));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('多文件大于旧128KiB响应仍能读取，实际流超过512KiB立即停止', async () => {
  const large = [{ path: 'src/one.txt', content: 'x'.repeat(100 * 1024) }, { path: 'src/two.txt', content: 'y'.repeat(100 * 1024) }];
  assert.deepEqual((await createProjectCodeModel({ config, fetchImpl: async () => responseFor({ files: large }) })({ task, files })).files, large);
  let cancelled = false;
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) { pulls++; controller.enqueue(new Uint8Array(280 * 1024).fill(97)); },
    cancel() { cancelled = true; },
  });
  const model = createProjectCodeModel({ config, fetchImpl: async () => new Response(stream, { headers: { 'Content-Length': '1' } }) });
  await assert.rejects(model({ task, files }), /超过 512 KiB/u);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 3);
});

test('无可读正文与无效UTF8都失败，错误不包含流内容', async () => {
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => ({ ok: true, body: null }) })({ task, files }), /缺少可读取/u);
  const bytes = new Uint8Array([0xc3, 0x28]);
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => new Response(bytes) })({ task, files }), /有效的 UTF-8/u);
});

test('请求前或请求期间取消会停止，不回显取消原因', async () => {
  const before = new AbortController();
  before.abort(config.apiKey);
  let calls = 0;
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => { calls++; } })({ task, files, signal: before.signal }), { name: 'AbortError', message: '项目编码模型请求已取消。' });
  assert.equal(calls, 0);
  const during = new AbortController();
  const pending = createProjectCodeModel({ config, fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error(config.apiKey)), { once: true });
    queueMicrotask(() => during.abort(config.apiKey));
  }) })({ task, files, signal: during.signal });
  await assert.rejects(pending, { name: 'AbortError', message: '项目编码模型请求已取消。' });
});

test('读取挂起响应期间取消会关闭流，响应返回时已取消同样拒绝', async () => {
  const controller = new AbortController();
  let cancelled = false;
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  const stream = new ReadableStream({
    pull() { reading(); },
    cancel() { cancelled = true; },
  });
  const pending = createProjectCodeModel({ config, fetchImpl: async () => new Response(stream) })({ task, files, signal: controller.signal });
  await started;
  controller.abort(config.apiKey);
  await assert.rejects(pending, { name: 'AbortError', message: '项目编码模型请求已取消。' });
  assert.equal(cancelled, true);
  const after = new AbortController();
  let bodyCancelled = false;
  const late = createProjectCodeModel({ config, fetchImpl: async () => {
    after.abort(config.apiKey);
    return { ok: true, body: { cancel: async () => { bodyCancelled = true; } } };
  } });
  await assert.rejects(late({ task, files, signal: after.signal }), { name: 'AbortError', message: '项目编码模型请求已取消。' });
  assert.equal(bodyCancelled, true);
});

test('malformed, blank and missing model content save only the fixed receipt before format rejection', async () => {
  for (const content of ['{"files":', ' \t\n ', '', '```json\n{"files":[]}\n```', null, undefined]) {
    const receipts = [];
    const model = createProjectCodeModel({ config, fetchImpl: async () => responseFor(undefined, {
      model: 'untrusted-provider-model', url: 'https://private.invalid', headers: { authorization: 'private' },
      choices: [{ finish_reason: 'stop', message: { content } }], usage: { prompt_tokens: 31, completion_tokens: 'invalid' },
    }) });
    await assert.rejects(model({ task, files, onReceipt: async receipt => { receipts.push(receipt); } }), { code: 'invalid_model_response' });
    assert.deepEqual(receipts, [{ model: config.model, finishReason: 'stop', usage: { inputTokens: 31, outputTokens: null }, content: typeof content === 'string' ? content : '' }]);
    assert.deepEqual(Object.keys(receipts[0]), ['model', 'finishReason', 'usage', 'content']);
    assert.equal(Object.getPrototypeOf(receipts[0]), Object.prototype);
    assert.equal(Object.getPrototypeOf(receipts[0].usage), Object.prototype);
  }
  for (const proposal of [null, {}, [], { files: [] }, { files: 'wrong' }, { files: [null] }, { files: [{ path: 1, content: '' }] }, { files: [{ path: 'src/app.mjs' }] }]) {
    let receipt;
    await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => responseFor(proposal) })({ task, files, onReceipt: async value => { receipt = value; } }), { code: 'invalid_model_response' });
    assert.equal(receipt.content, JSON.stringify(proposal));
  }
});

test('receipt sink is per call, never sent to the provider, and mutations cannot change the proposal or usage', async () => {
  let release, received, providerCalls = 0, sinkCalls = 0;
  const barrier = new Promise(resolve => { release = resolve; });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const sink = async receipt => {
    sinkCalls++; received = receipt; entered(); await barrier;
    receipt.content = '{"files":[]}'; receipt.usage.inputTokens = 999; receipt.model = 'changed';
  };
  sink.toJSON = () => { throw new Error('sink must not be serialized'); };
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    providerCalls++; assert.equal(Object.hasOwn(options, 'onReceipt'), false);
    assert.deepEqual(Object.keys(options.headers).sort(), ['Authorization', 'Content-Type']);
    const sent = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.deepEqual(sent, { task, files, feedback: null });
    return responseFor(undefined, { usage: { prompt_tokens: 7, completion_tokens: 9 } });
  } });
  let accepted = false;
  const pending = model({ task, files, onReceipt: sink }).then(result => { accepted = true; return result; });
  await started; assert.equal(accepted, false); assert.equal(received.content, JSON.stringify({ files: replacement }));
  release();
  assert.deepEqual(await pending, { files: normalized(replacement), usage: { inputTokens: 7, outputTokens: 9 }, model: config.model });
  await model({ task, files });
  assert.equal(providerCalls, 2); assert.equal(sinkCalls, 1);
});

test('configured credential echoes are fully redacted in receipts and reject proposals even without a sink', async () => {
  const content = JSON.stringify({ files: [{ path: 'src/app.mjs', content: `// ${config.apiKey} and ${config.apiKey}` }] });
  const model = createProjectCodeModel({ config, fetchImpl: async () => responseFor(undefined, { choices: [{ finish_reason: 'stop', message: { content } }] }) });
  let receipt;
  await assert.rejects(model({ task, files, onReceipt: async value => { receipt = value; } }), error => {
    assert.equal(error.code, 'credential_response'); assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(config.apiKey)); return true;
  });
  assert.equal(receipt.content.includes(config.apiKey), false);
  assert.equal(receipt.content, '[REDACTED]');
  await assert.rejects(model({ task, files }), { code: 'credential_response' });
  let boundedReceipt;
  const tinyKey = { ...config, apiKey: '!' };
  await assert.rejects(createProjectCodeModel({ config: tinyKey, fetchImpl: async () => responseFor(undefined, { choices: [{ finish_reason: 'stop', message: { content: '!'.repeat(70_000) } }] }) })({ task, files, onReceipt: async value => { boundedReceipt = value; } }), { code: 'credential_response' });
  assert.ok(Buffer.byteLength(boundedReceipt.content) <= 512 * 1024);
  assert.equal(boundedReceipt.content.includes('!'), false);
});

test('JSON-escaped credentials in file content or object keys reject before saving recoverable receipts, including abnormal finishes', async () => {
  const escape = value => value.split('').map(letter => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const raw = { files: [{ path: 'src/app.mjs', content: '// ' + config.apiKey + ' ' + config.apiKey }] };
  const encoded = JSON.stringify(raw).replaceAll(config.apiKey, escape(config.apiKey));
  const mixed = JSON.stringify(raw).replace(config.apiKey, escape(config.apiKey));
  const key = JSON.stringify({ files: replacement, [config.apiKey]: 'also rejected' }).replaceAll(config.apiKey, escape(config.apiKey));
  for (const content of [encoded, mixed, key, encoded.slice(0, -1)]) {
    for (const finish_reason of ['stop', 'length', 'content_filter', null]) {
      let receipt, calls = 0;
      const model = createProjectCodeModel({ config, fetchImpl: async () => { calls++; return responseFor(undefined, { choices: [{ finish_reason, message: { content } }], usage: { prompt_tokens: 7, completion_tokens: 9 } }); } });
      await assert.rejects(model({ task, files, onReceipt: value => { receipt = value; } }), error => error.code === 'credential_response' && !error.message.includes(config.apiKey) && !error.cause);
      assert.equal(calls, 1); assert.deepEqual(receipt.usage, { inputTokens: 7, outputTokens: 9 }); assert.equal(receipt.finishReason, finish_reason ?? 'unknown');
      const stored = JSON.parse(JSON.stringify(receipt)); assert.equal(stored.content, '[REDACTED]'); assert.equal(stored.content.includes(escape(config.apiKey)), false);
      await assert.rejects(model({ task, files }), { code: 'credential_response' });
    }
  }
});

test('nonleaking escaped file JSON keeps the exact receipt while the normal proposal still validates', async () => {
  const content = JSON.stringify({ files: replacement }).replaceAll('content', '\\u0063ontent'); let receipt;
  const result = await createProjectCodeModel({ config, fetchImpl: async () => responseFor(undefined, { choices: [{ finish_reason: 'stop', message: { content } }] }) })({ task, files, onReceipt: value => { receipt = value; } });
  assert.deepEqual(result.files, normalized(replacement)); assert.equal(receipt.content, content);
});

test('stray quote and escape framing cannot retain encoded coding credentials or turn them into format retries', async () => {
  const escaped = config.apiKey.split('').map(letter => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const body = JSON.stringify({ files: [{ path: 'src/app.mjs', content: config.apiKey }] }).replaceAll(config.apiKey, escaped);
  for (const [prefix, suffix] of [['"', ''], ['"', '"'], ['\\"', '\\'], ['"\\', '"\\"'], ["'", "'"]]) {
    for (const finish_reason of ['stop', 'length', null]) {
      let receipt, calls = 0;
      const model = createProjectCodeModel({ config, fetchImpl: async () => { calls++; return responseFor(undefined, { choices: [{ finish_reason, message: { content: prefix + body + suffix } }], usage: { prompt_tokens: 5, completion_tokens: 7 } }); } });
      await assert.rejects(model({ task, files, onReceipt: value => { receipt = value; } }), error => error.code === 'credential_response' && !error.message.includes(config.apiKey));
      assert.equal(calls, 1); assert.deepEqual(receipt.usage, { inputTokens: 5, outputTokens: 7 }); assert.equal(receipt.finishReason, finish_reason ?? 'unknown');
      const stored = JSON.parse(JSON.stringify(receipt)); assert.equal(stored.content, '[REDACTED]'); assert.equal(stored.content.includes(escaped), false);
    }
  }
});

test('receipt failures and cancellation fail closed, hide sink errors and never become format retries', async () => {
  const model = createProjectCodeModel({ config, fetchImpl: async () => responseFor() });
  await assert.rejects(model({ task, files, onReceipt: async () => { throw new Error(`${config.apiKey} https://private.invalid`); } }), error => {
    assert.equal(error.code, 'receipt_failed'); assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(config.apiKey) && !error.message.includes('private.invalid')); return true;
  });
  let providerCalls = 0;
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => { providerCalls++; return responseFor(); } })({ task, files, onReceipt: true }), { code: 'receipt_failed' });
  assert.equal(providerCalls, 0);
  const controller = new AbortController();
  let entered, release, accepted = false;
  const started = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  const pending = model({ task, files, signal: controller.signal, onReceipt: async () => { entered(); await barrier; } }).then(value => { accepted = true; return value; });
  await started; controller.abort(config.apiKey);
  await assert.rejects(pending, { name: 'AbortError', message: '项目编码模型请求已取消。' });
  release(); await new Promise(resolve => setImmediate(resolve)); assert.equal(accepted, false);
  let sinkCalls = 0;
  const before = new AbortController(); before.abort();
  await assert.rejects(model({ task, files, signal: before.signal, onReceipt: () => { sinkCalls++; } }), { name: 'AbortError' });
  assert.equal(sinkCalls, 0);
});

test('path, permission, HTTP and truncated responses do not receive a format retry code', async () => {
  for (const [fetchImpl, finishReason] of [
    [async () => responseFor({ files: [{ path: '../escape.mjs', content: 'outside' }] }), 'stop'],
    [async () => responseFor(undefined, { choices: [{ finish_reason: 'length', message: { content: '{"files":' } }], usage: { prompt_tokens: 2, completion_tokens: 3 } }), 'length'],
    [async () => responseFor(undefined, { choices: [{ message: { content: '{}' } }] }), 'unknown'],
  ]) {
    let receipt;
    await assert.rejects(createProjectCodeModel({ config, fetchImpl })({ task, files, onReceipt: value => { receipt = value; } }), error => error.code !== 'invalid_model_response');
    assert.equal(receipt.finishReason, finishReason);
  }
  let sinkCalled = false;
  await assert.rejects(createProjectCodeModel({ config, fetchImpl: async () => new Response('provider rejected', { status: 401 }) })({ task, files, onReceipt: () => { sinkCalled = true; } }), error => error.code !== 'invalid_model_response');
  assert.equal(sinkCalled, false);
});

test('unrecognized finish metadata is unknown in receipts and never exposes provider secrets or grants a proposal', async () => {
  const content = JSON.stringify({ files: replacement });
  for (const finish_reason of [config.apiKey, 'provider-private-details', 'STOP', 'stop ', { secret: config.apiKey }, null, undefined]) {
    let receipt, calls = 0;
    const model = createProjectCodeModel({ config, fetchImpl: async () => {
      calls++;
      return responseFor(undefined, { model: config.apiKey, choices: [{ finish_reason, message: { content } }], usage: { prompt_tokens: 2, completion_tokens: 5 } });
    } });
    await assert.rejects(model({ task, files, onReceipt: async value => { receipt = value; } }), error => {
      assert.equal(error.code, undefined);
      assert.ok(!error.message.includes(config.apiKey) && !error.message.includes('provider-private-details'));
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(receipt, { model: config.model, finishReason: 'unknown', usage: { inputTokens: 2, outputTokens: 5 }, content });
    assert.equal(JSON.stringify(receipt).includes(config.apiKey), false);
  }
});

test('all non-stop finishes reject before null, missing, blank or malformed content can become format retries', async () => {
  for (const finish_reason of ['length', 'content_filter', 'tool_calls', 'function_call', 'insufficient_system_resource', null, undefined]) {
    for (const content of [null, undefined, '', '{"files":']) {
      let receipt, calls = 0;
      const model = createProjectCodeModel({ config, fetchImpl: async () => {
        calls++; return responseFor(undefined, { choices: [{ finish_reason, message: { content } }] });
      } });
      await assert.rejects(model({ task, files, onReceipt: async value => { receipt = value; } }), error => error.code !== 'invalid_model_response');
      assert.equal(calls, 1);
      assert.equal(receipt.finishReason, typeof finish_reason === 'string' ? finish_reason : 'unknown');
      assert.equal(receipt.content, typeof content === 'string' ? content : '');
    }
  }
});

test('project-only output budget is 32768 while a reported 8192-token truncation remains evidence and cannot retry as JSON', async () => {
  // Synthetic replay of the reported live counters/size; private model text is neither copied nor invented here.
  const content = 'x'.repeat(26_601);
  let receipt;
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    assert.equal(JSON.parse(options.body).max_tokens, 32768);
    return responseFor(undefined, { choices: [{ finish_reason: 'length', message: { content } }], usage: { prompt_tokens: 2068, completion_tokens: 8192 } });
  } });
  await assert.rejects(model({ task, files, onReceipt: async value => { receipt = value; } }), error => {
    assert.equal(error.code, undefined); assert.match(error.message, /截断/u); return true;
  });
  assert.equal(receipt.finishReason, 'length');
  assert.equal(Buffer.byteLength(receipt.content), 26_601);
  assert.deepEqual(receipt.usage, { inputTokens: 2068, outputTokens: 8192 });
});

async function codeEvidence(operation, expected) {
  let failure;
  try { await operation; } catch (error) { failure = error; }
  assert.ok(failure instanceof Error, '该场景必须拒绝模型结果');
  const evidence = getModelRequestEvidence(failure);
  assert.deepEqual(evidence, expected);
  assert.equal(Object.isFrozen(evidence), true);
  assert.equal(getModelRequestEvidence(failure), evidence);
  assert.equal(failure.message.includes(config.apiKey), false);
  return failure;
}

test('shared request evidence is private, immutable and keeps the sanitized error identity', async () => {
  const failure = new Error('safe native diagnostic'); let state;
  await assert.rejects(runModelRequestWithEvidence(value => { state = value; value.dispatched = true; throw failure; }), error => error === failure);
  const proof = getModelRequestEvidence(failure);
  assert.deepEqual(proof, { dispatched: true, responseComplete: false });
  assert.throws(() => { proof.responseComplete = true; }, TypeError);
  state.responseComplete = true;
  assert.deepEqual(getModelRequestEvidence(failure), { dispatched: true, responseComplete: false });
  for (const fake of [null, undefined, 'error', 1, { dispatched: true, responseComplete: true }, Object.assign(new Error('fake'), { dispatched: false, responseComplete: true })]) assert.equal(getModelRequestEvidence(fake), null);
  let invoked = 0;
  assert.equal(getModelRequestEvidence({ get responseComplete() { invoked++; return true; } }), null);
  assert.equal(invoked, 0);
});

test('code native wrapper covers URL, input and cancellation checks before any HTTP dispatch', async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; return responseFor(); };
  await codeEvidence(createProjectCodeModel({ config: { ...config, baseUrl: 'not a URL' }, fetchImpl })({ task, files }), { dispatched: false, responseComplete: false });
  const model = createProjectCodeModel({ config, fetchImpl });
  await codeEvidence(model(null), { dispatched: false, responseComplete: false });
  await codeEvidence(model({ task, files: [{ path: '../outside.mjs', content: 'unsafe' }] }), { dispatched: false, responseComplete: false });
  const controller = new AbortController(); controller.abort();
  await codeEvidence(model({ task, files, signal: controller.signal }), { dispatched: false, responseComplete: false });
  const serializeAbort = new AbortController();
  await codeEvidence(model({ task: { toJSON() { serializeAbort.abort(); return {}; } }, files, signal: serializeAbort.signal }), { dispatched: false, responseComplete: false });
  assert.equal(requests, 0);
});

test('code reset and locally settled cancellation do not acknowledge a remote terminal', async () => {
  const providerError = Object.assign(new Error(config.apiKey),
    { code: 'model_http_error', httpStatus: 504, responseComplete: true, dispatched: false });
  const reset = createProjectCodeModel({ config, fetchImpl: async () => { throw providerError; } });
  const connectionFailure = await codeEvidence(reset({ task, files }), { dispatched: true, responseComplete: false });
  assert.deepEqual(getProjectCodeTransportFailure(connectionFailure), { code: 'model_connection_error' });
  assert.equal(getProjectCodeTransportFailure(providerError), null);
  const controller = new AbortController(); let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const model = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
    entered(); return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error(config.apiKey)), { once: true }));
  } });
  const pending = model({ task, files, signal: controller.signal }); await ready; controller.abort();
  const failure = await codeEvidence(pending, { dispatched: true, responseComplete: false });
  assert.equal(failure.name, 'AbortError');
  assert.equal(getProjectCodeTransportFailure(failure), null);
});

for (const status of [200, 401, 504]) test(`code HTTP ${status} interrupted body stays incomplete and hides provider diagnostics`, async () => {
  let read = 0;
  const model = createProjectCodeModel({ config, fetchImpl: async () => new Response(new ReadableStream({ pull(controller) {
    if (read++ === 0) controller.enqueue(new TextEncoder().encode('{"choices":['));
    else controller.error(new Error(config.apiKey));
  } }), { status }) });
  const failure = await codeEvidence(model({ task, files }), { dispatched: true, responseComplete: false });
  assert.deepEqual(getProjectCodeTransportFailure(failure), { code: 'model_connection_error' });
});

test('code complete HTTP errors, invalid JSON and invalid UTF-8 carry terminal evidence without accepting files', async () => {
  const invalid = { code: 'model_response_invalid' };
  for (const [response, expected] of [
    [new Response(config.apiKey, { status: 401 }), { code: 'model_http_error', httpStatus: 401 }],
    [new Response(null, { status: 401 }), { code: 'model_http_error', httpStatus: 401 }],
    [new Response(config.apiKey, { status: 504 }), { code: 'model_http_error', httpStatus: 504 }],
    [new Response(null, { status: 200 }), invalid],
    [new Response('{ incomplete JSON'), invalid],
    [new Response(new Uint8Array([0xff])), invalid],
    [new Response('[]'), invalid],
    [new Response(JSON.stringify({ error: config.apiKey, httpStatus: 504 })), invalid],
  ]) {
    let receipts = 0;
    const model = createProjectCodeModel({ config, fetchImpl: async () => response });
    const failure = await codeEvidence(model({ task, files, onReceipt: () => { receipts++; } }), { dispatched: true, responseComplete: true });
    const diagnostic = getProjectCodeTransportFailure(failure);
    assert.deepEqual(diagnostic, expected);
    assert.equal(Object.isFrozen(diagnostic), true);
    assert.equal(receipts, 0);
  }
});

test('code bounds error bodies and model JSON cannot forge transport evidence', async () => {
  const oversized = createProjectCodeModel({ config, fetchImpl: async () => new Response('x'.repeat(512 * 1024 + 1), { status: 504 }) });
  const failure = await codeEvidence(oversized({ task, files }), { dispatched: true, responseComplete: false });
  assert.deepEqual(getProjectCodeTransportFailure(failure), { code: 'model_response_too_large' });
  const result = await createProjectCodeModel({ config, fetchImpl: async () => responseFor({ files: replacement,
    responseComplete: true, dispatched: false, code: 'model_http_error', httpStatus: 504 }) })({ task, files });
  assert.equal(getModelRequestEvidence(result), null);
  assert.equal(getProjectCodeTransportFailure(result), null);
  assert.equal(Object.hasOwn(result, 'responseComplete'), false);
  assert.deepEqual(result.files, normalized(replacement));
});

test('code configuration or input credential collisions fail before any request or receipt', async () => {
  for (const where of ['model', 'task', 'feedback', 'file']) {
    let requests = 0, receipts = 0;
    const model = createProjectCodeModel({ config: { ...config, ...(where === 'model' ? { model: `model-${config.apiKey}` } : {}) }, fetchImpl: async () => { requests++; throw new Error('must not send'); } });
    const input = { task: where === 'task' ? config.apiKey : task, files: where === 'file' ? [{ path: 'src/app.mjs', content: config.apiKey }] : files,
      feedback: where === 'feedback' ? config.apiKey : null, onReceipt: () => { receipts++; } };
    await codeEvidence(model(input), { dispatched: false, responseComplete: false }); assert.equal(requests, 0); assert.equal(receipts, 0);
  }
});

test('bounded complete large code is receipted while even complete JSON with length finish is never accepted', async () => {
  const proposed = [{ path: 'src/app.mjs', content: '// public application source\n'.repeat(2100) }];
  for (const finishReason of ['stop', 'length']) {
    let requests = 0, receipt;
    const content = JSON.stringify({ files: proposed });
    const native = createProjectCodeModel({ config, fetchImpl: async (_url, options) => {
      requests++; assert.equal(JSON.parse(options.body).max_tokens, 32768);
      return responseFor(undefined, { choices: [{ finish_reason: finishReason, message: { content } }], usage: { prompt_tokens: 23, completion_tokens: 20000 } });
    } });
    const pending = native({ task, files, onReceipt: value => { receipt = value; } });
    if (finishReason === 'stop') assert.deepEqual((await pending).files, normalized(proposed));
    else await assert.rejects(pending, /截断/u);
    assert.equal(requests, 1); assert.equal(receipt.finishReason, finishReason);
    assert.equal(receipt.content, content); assert.deepEqual(receipt.usage, { inputTokens: 23, outputTokens: 20000 });
  }
});

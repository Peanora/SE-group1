import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assessScopeProfile, SINGLE_DEV_MAX_WRITE_PATHS } from '../lib/agentic/spec/scope-profile.mjs';
import { generatePmTaskPlan, validateTaskDagStructure } from '../lib/agentic/planning.mjs';
import { buildMeetingSeatMessages, buildMeetingModeratorMessages, MEETING_SEATS } from '../lib/agentic/prompts/meeting.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';
import { buildCoderSystemPrompt, buildCoderUserPrompt } from '../lib/agentic/prompts/coder.mjs';
import { authorCases } from '../lib/agentic/acceptance/playwright-agents.mjs';
import { buildReworkFeedback } from '../lib/agentic/nodes/acceptance.mjs';
import { codingNode } from '../lib/agentic/nodes/coding.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';

const header = 'import { test, expect } from "./fixtures.mjs";\n';
const tool = (args, name = 'generator_write_test') => ({
  finishReason: 'tool_calls',
  toolCalls: [{ id: 'op', name, arguments: args, argumentsText: JSON.stringify(args) }],
});

function createLocalMockRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const dbPath = path.join(workspace, '.platform', 'tmp', 'test.sqlite');
    const app = await mod.createApp({ databasePath: dbPath });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

test('assessScopeProfile selects light single_dev for concise single-user apps and medium layered for complex workflows', () => {
  const todo = assessScopeProfile({
    requirements: '可以编辑个人的每日TODO_list，方便查看，可以清晰看到每日的任务和完成情况。',
  });
  assert.equal(todo.tier, 'light');
  assert.equal(todo.codingMode, 'single_dev');
  assert.equal(todo.maxWritePathsPerTask, SINGLE_DEV_MAX_WRITE_PATHS);

  const reservation = assessScopeProfile({
    requirements: '共享设备预约与候补调度系统，支持普通成员和调度员登录、并发预约冲突控制与候补队列自动晋升。',
  });
  assert.equal(reservation.tier, 'medium');
  assert.equal(reservation.codingMode, 'layered');
  assert.equal(reservation.maxWritePathsPerTask, 3);
  assert.ok(reservation.signals.hasAuthOrRoles);
  assert.ok(reservation.signals.hasComplexWorkflow);
});

test('meeting, spec, and design-review prompts inject scope-aware anti-creep rules', () => {
  const reqs = '可以编辑个人的每日TODO_list，方便查看，可以清晰看到每日的任务和完成情况。';
  const seatMsgs = buildMeetingSeatMessages({ seat: MEETING_SEATS[0], requirements: reqs });
  assert.match(seatMsgs[0].content, /Scope Profile: LIGHT/u);
  assert.match(seatMsgs[0].content, /micro-interactions|unrequested/iu);

  const modMsgs = buildMeetingModeratorMessages({ requirements: reqs, seatOutputs: [] });
  assert.match(modMsgs[0].content, /Scope Profile: LIGHT/u);

  const specMsgs = buildSpecMessages({ requirements: reqs });
  assert.match(specMsgs[0].content, /Scope Profile: LIGHT/u);
  assert.match(specMsgs[0].content, /3-6 cohesive/u);

  const drMsgs = buildDesignReviewMessages({
    requirements: reqs,
    spec: { title: '每日 TODO', requirements: [{ id: 'REQ-001', title: '管理任务', description: '增删改查' }] },
    taskPlan: { tasks: [] },
  });
  assert.match(drMsgs[0].content, /Scope Profile: LIGHT/u);
  assert.match(drMsgs[0].content, /8-16/u);
  assert.match(drMsgs[0].content, /business outcome/iu);
});

test('PM planning accepts a single cohesive TASK-001 with up to 8 writePaths in light single_dev mode', async () => {
  const requirements = '可以编辑个人的每日TODO_list，方便查看，可以清晰看到每日的任务和完成情况。';
  const spec = {
    title: '个人每日 TODO',
    summary: '极简每日待办列表与统计',
    persistenceRequired: true,
    requirements: [
      { id: 'REQ-001', title: '每日任务管理', description: '新增、编辑、删除、完成切换' },
      { id: 'REQ-002', title: '每日统计看板', description: '展示总数、已完成与完成率' },
    ],
    apiRoutes: ['GET /api/todos', 'POST /api/todos', 'PATCH /api/todos/:id', 'DELETE /api/todos/:id'],
    dataModel: ['todos(id, task_date, title, completed)'],
    uiFlows: ['创建与勾选任务'],
  };
  const llm = {
    async chat({ messages, purpose }) {
      assert.match(messages[0].content, /SINGLE-DEV LIGHTWEIGHT MODE/u);
      return {
        content: JSON.stringify({
          executionMode: 'single_dev',
          architecture: {
            overview: '单 Dev 紧凑全栈应用',
            layers: [{ name: 'App', responsibility: 'Fullstack', files: ['src/app.mjs', 'public/index.html', 'public/styles.css', 'public/app.js', 'tests/app.test.mjs'] }],
            dataFlow: 'UI -> API -> SQLite',
            persistence: 'node:sqlite',
            verificationStrategy: 'Unit + HTTP + Edge',
          },
          tasks: [
            {
              id: 'TASK-001',
              title: '实现个人每日 TODO 全栈与单元测试',
              description: '一次性完成后端、前端和单元测试',
              phase: '全栈实现',
              owner: '全栈开发',
              dependsOn: [],
              requirementIds: ['REQ-001', 'REQ-002'],
              acceptance: ['增删改查与统计通过'],
              writePaths: ['src/app.mjs', 'public/index.html', 'public/styles.css', 'public/app.js', 'tests/app.test.mjs'],
            },
          ],
        }),
        receipt: { role: 'engineering', purpose, model: 'mock', durationMs: 5, usageKnown: true, inputTokens: 10, outputTokens: 10, error: null },
      };
    },
  };

  const plan = await generatePmTaskPlan({ llm, requirements, spec, workflowTemplate: 'standard' });
  assert.equal(plan.source, 'model');
  assert.equal(plan.executionMode, 'single_dev');
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.structure.ok, true);
  assert.equal(plan.structure.maxWritePathsPerTask, SINGLE_DEV_MAX_WRITE_PATHS);

  const oversizedDefault = validateTaskDagStructure({ rawTasks: plan.tasks, tasks: plan.tasks, spec });
  assert.equal(oversizedDefault.ok, false, 'default multi-task cap remains 3 writePaths');
});

test('codingNode executes single-Dev pass when taskPlan.executionMode is single_dev and injects aligned testPlan checkpoints', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'single-dev-node-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const seenPurposes = [];
  let seenPrompt = '';
  const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>TODO</h1>" }; }, close(){} }; }';
  const testSource = 'import test from "node:test"; import assert from "node:assert/strict"; import { createApp } from "../src/app.mjs"; test("home", async () => { const a = await createApp({ databasePath: ":memory:" }); const r = await a.handle({ method: "GET", path: "/", headers: {}, body: "" }); assert.equal(r.status, 200); a.close(); });';
  let turn = 0;
  const ctx = await createDeliveryContext({
    requirements: '个人每日TODO列表',
    workflowTemplate: 'standard',
    rootDir,
    useSandbox: false,
    runBrowser: false,
    startRuntime: createLocalMockRuntime(),
    llmForRole: () => ({
      async chat({ purpose, messages }) {
        seenPurposes.push(purpose);
        if (!seenPrompt) seenPrompt = messages[1]?.content || '';
        turn += 1;
        const receipt = { role: 'coding', purpose, model: 'mock', durationMs: 5, usageKnown: true, inputTokens: 20, outputTokens: 10, error: null };
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'c1', name: 'write_file', arguments: { path: 'src/app.mjs', content: appSource }, argumentsText: '{}', parseError: null },
              { id: 'c2', name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: testSource }, argumentsText: '{}', parseError: null },
              { id: 'c3', name: 'run_self_check', arguments: {}, argumentsText: '{}', parseError: null },
            ],
            finishReason: 'tool_calls',
            receipt,
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'c4', name: 'finish', arguments: { summary: 'Done in single Dev mode' }, argumentsText: '{}', parseError: null }],
          finishReason: 'tool_calls',
          receipt,
        };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctx));

  ctx.attemptNumber = 1;
  ctx.attemptId = 'attempt-1';
  ctx.specResult = { spec: { title: 'TODO', requirements: [{ id: 'REQ-001', title: '管理任务', description: '增删改查' }] }, specHash: 'h1' };
  ctx.taskPlan = {
    planRevision: 'rev1',
    executionMode: 'single_dev',
    tasks: [
      { id: 'TASK-001', title: '后端', writePaths: ['src/app.mjs'], requirementIds: ['REQ-001'], dependsOn: [] },
      { id: 'TASK-002', title: '测试', writePaths: ['tests/app.test.mjs'], requirementIds: ['REQ-001'], dependsOn: ['TASK-001'] },
    ],
  };
  ctx.planSchedule = { layers: [{ layer: 0, taskIds: ['TASK-001'] }, { layer: 1, taskIds: ['TASK-002'] }] };
  ctx.designReview = {
    testPlan: {
      testMatrix: [
        { id: 'TM-001', reqId: 'REQ-001', viewport: 'desktop', scenario: '创建并勾选任务', expectedResult: '统计实时更新' },
      ],
    },
  };

  await codingNode.run(ctx);
  assert.equal(ctx.lastCoding.status, 'completed', ctx.lastCoding.error);
  assert.ok(seenPurposes.every(p => !p.startsWith('coding_layer_')), `expected single-Dev turns, got: ${seenPurposes.join(', ')}`);
  assert.match(seenPrompt, /Aligned Acceptance Checkpoints/u);
  assert.match(seenPrompt, /TM-001.*创建并勾选任务/u);
});

test('coder prompts and rework feedback omit raw browserTestCode and forbid fake source.includes regressions', () => {
  const sys = buildCoderSystemPrompt(null, true);
  assert.match(sys, /SEPARATE, clearly labeled Confirm and Cancel/u);
  assert.match(sys, /NEVER write fake frontend regression tests/u);

  const feedback = buildReworkFeedback(2, {
    review: { blockingCodeDefects: [{ target: 'public/todos.js', title: '删除确认按钮矛盾', detail: '点击取消误删' }] },
    execution: {
      http: { passed: 10, failures: [] },
      browserSuite: {
        failures: [{ name: '删除任务 (desktop)', message: 'BUSINESS DEFECT: 无法确认删除' }],
        applicationFailures: [{ name: '删除任务 (desktop)', stage: 'debug', message: 'BUSINESS DEFECT' }],
      },
    },
    scripts: {
      browserTestCode: 'const deleteButton = taskRow(t).getByRole("button", { name: /删除|取消删除/ });',
    },
  });
  assert.equal(Object.hasOwn(feedback, 'reproduction'), false, 'raw browserTestCode must NOT be fed back to coding agent');
  assert.match(feedback.guidance, /separate Confirm and Cancel/iu);
  assert.match(feedback.guidance, /probe_browser/u);

  const user = buildCoderUserPrompt({
    requirements: '个人 TODO',
    feedback,
    testPlan: {
      testMatrix: [{ id: 'TM-002', reqId: 'REQ-001', viewport: 'desktop', scenario: '删除确认与取消', expectedResult: '取消保留、确认移除' }],
    },
  });
  assert.match(user, /Aligned Acceptance Checkpoints/u);
  assert.doesNotMatch(user, /getByRole\("button", \{ name: \/删除\|取消删除\/ \}\)/u);
});

test('authorCases runs all remaining independent E2E scenarios after a BUSINESS DEFECT and revisits all defects on next revision with UI-adaptation guidance', async () => {
  const scenarios = [
    { name: 'Case 1: List', file: 'tests/case-1.spec.mjs', steps: [{ perform: 'Open', expect: ['0'] }] },
    { name: 'Case 2: Edit', file: 'tests/case-2.spec.mjs', steps: [{ perform: 'Edit', expect: ['Moved'] }] },
    { name: 'Case 3: Delete', file: 'tests/case-3.spec.mjs', steps: [{ perform: 'Delete', expect: ['Removed'] }] },
  ];
  const makeSpec = title => header + `test(${JSON.stringify(title)}, async ({ page }) => {\n  await expect(page.getByTestId("v")).toHaveText("ok");\n});`;
  const ranFiles = [];
  const tools = () => ['generator_write_test', 'planner_save_plan'].map(name => ({ function: { name, parameters: { properties: {} } } }));
  const session = {
    tools,
    async setup() { return {}; },
    async savePlan() { return '# plan'; },
    async journal() { return '# Steps\n'; },
    async write() {},
    async runCase(file) {
      ranFiles.push(file);
      if (file === 'tests/case-2.spec.mjs' || file === 'tests/case-3.spec.mjs') {
        return { project: 'desktop', snapshot: 'broken UI', completed: { test_run: 'Error: expected ok', test_debug: 'Paused' } };
      }
      return null;
    },
  };

  const savedDrafts = [];
  const input1 = {
    requirements: '个人每日TODO',
    batch: { rows: [] },
    sourceHash: 'hash-r1',
    repairNotes: [],
    applicationFailures: [],
    onBrowserDraft: d => savedDrafts.push(d),
    async chat({ purpose }) {
      if (purpose === 'playwright_planner') return tool({ suites: [{ tests: scenarios }] }, 'planner_save_plan');
      if (purpose === 'playwright_generator') {
        const nextIdx = savedDrafts.at(-1)?.blocks?.length ?? 0;
        return tool({ code: makeSpec(scenarios[nextIdx].name) });
      }
      return { finishReason: 'stop', content: 'BUSINESS DEFECT: missing action', toolCalls: [] };
    },
  };

  const r1 = await authorCases(session, input1);
  assert.deepEqual(ranFiles, ['tests/case-1.spec.mjs', 'tests/case-2.spec.mjs', 'tests/case-3.spec.mjs'], 'must execute ALL scenarios instead of stopping at Case 2');
  assert.equal(r1.titles.length, 3);
  assert.equal(input1.applicationFailures.length, 2, 'must capture BOTH Case 2 and Case 3 business defects in round 1');
  assert.ok(r1.browserDraft, 'must preserve browserDraft for revisit on next coding revision');
  assert.equal(r1.browserDraft.applicationFailures.length, 2);

  // Round 2: candidate sourceHash changed after coding fixed both defects (including UI refactor to Confirm+Cancel buttons)
  const healerPrompts = [];
  const revisitCalls = [];
  const sessionR2 = {
    ...session,
    async runCase(file) {
      revisitCalls.push(file);
      // First replay fails due to refactored UI controls; second replay after Healer updates locators passes
      const count = revisitCalls.filter(f => f === file).length;
      return count === 1
        ? { project: 'desktop', snapshot: 'button "确认删除" button "取消"', completed: { test_run: 'Error: old selector missing', test_debug: 'Paused' } }
        : null;
    },
  };
  const input2 = {
    requirements: '个人每日TODO',
    draft: r1.browserDraft,
    sourceHash: 'hash-r2',
    repairNotes: [],
    applicationFailures: [...r1.browserDraft.applicationFailures],
    onBrowserDraft: d => savedDrafts.push(d),
    async chat({ purpose, messages }) {
      assert.equal(purpose, 'playwright_healer');
      healerPrompts.push(messages[0].content);
      const targetFile = revisitCalls.at(-1);
      const matched = scenarios.find(s => s.file === targetFile);
      return tool({ code: makeSpec(matched.name).replace('"v"', '"confirm-delete"') });
    },
  };

  const r2 = await authorCases(sessionR2, input2);
  assert.equal(healerPrompts.length, 2, 'both prior debug defects must be revisited on the new candidate');
  assert.match(healerPrompts[0], /candidate application was updated/iu);
  assert.match(healerPrompts[0], /separate Confirm and Cancel buttons/iu);
  assert.deepEqual(input2.applicationFailures, []);
  assert.equal(r2.browserDraft, null);
});

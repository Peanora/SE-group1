import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { createCliConfig } from '../desktop/cli/model.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { createZip } from '../lib/core/zip.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';
import { buildMockMeetingReply } from './helpers/meeting-fixtures.mjs';
import { createLocalProtocolRuntime } from './helpers/eval-local-runtime.mjs';
import { withBrowserJourney, checkLocalColdStart } from './helpers/native-delivery.mjs';
import { writeHomeTest } from './helpers/coding-fixtures.mjs';

const brief = 'Build persistent Notes. Reject empty notes and text longer than 80 characters. Return a count and helper label on list.';
const goals = ['Store and list persistent notes', 'Reject notes longer than 80 characters', 'Return a count and helper label on list'];
const reqIds = ['REQ-001', 'REQ-002', 'REQ-003'];
const stages = goals.map(goal => ({ goal, contract: 'GET /api/notes and POST /api/notes. ' + goal }));
const plan = {
  stages,
  tasks: goals.map((title, i) => ({
    title, stageIndex: i, id: 'TASK-00' + (i + 1), owner: i === 0 ? 'Author A' : 'Author B',
    description: title, acceptance: [title], requirementIds: [reqIds[i]],
    writePaths: i === 0 ? ['src/app.mjs', 'src/db.mjs', 'src/help.mjs', 'public/index.html', 'tests/app.test.mjs'] : ['src/app.mjs'],
    dependsOn: i ? ['TASK-00' + i] : [], sharedEntities: ['note'],
  })),
};

const helper = 'Limit: 80 characters';
plan.tasks.push({
  id: 'TASK-004', stageIndex: 2, title: 'Independent helper label', owner: 'Author C',
  description: 'Show the static helper label on the list', acceptance: ['Return the helper label'],
  requirementIds: ['REQ-003'], writePaths: ['src/help.mjs'], dependsOn: ['TASK-001'], sharedEntities: ['label'],
});

const dbSource = [
  'import { DatabaseSync } from "node:sqlite";',
  'export function openNotesDb(databasePath) {',
  '  const db = new DatabaseSync(databasePath);',
  '  db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL)");',
  '  return {',
  '    list: () => db.prepare("SELECT id, text FROM notes").all(),',
  '    create: text => Number(db.prepare("INSERT INTO notes (text) VALUES (?)").run(text).lastInsertRowid),',
  '    close: () => db.close(),',
  '  };',
  '}',
].join('\n');

const appSource = [
  'import { help } from "./help.mjs";',
  'import { openNotesDb } from "./db.mjs";',
  'export async function createApp({ databasePath }) {',
  '  const store = openNotesDb(databasePath);',
  '  return {',
  '    async handle(req) {',
  '      const url = new URL(req.path, "http://localhost");',
  '      if (req.method === "GET" && url.pathname === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<main>Layered Notes</main>" };',
  '      if (req.method === "GET" && url.pathname === "/api/notes") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ help, notes: store.list() }) };',
  '      if (req.method === "POST" && url.pathname === "/api/notes") {',
  '        const body = JSON.parse(req.body || "{}");',
  '        if (!String(body.text || "").trim()) return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "text required" }) };',
  '        const id = store.create(String(body.text));',
  '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id, text: String(body.text) }) };',
  '      }',
  '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
  '    },',
  '    close() { store.close(); },',
  '  };',
  '}',
].join('\n');

function codeForStage(index, repaired, receipt) {
  const constrained = appSource.replace('if (!String(body.text || "").trim())',
    'if (!String(body.text || "").trim() || String(body.text).length > ' + (repaired ? 80 : 81) + ')');
  const content = index === 2
    ? constrained.replace('{ help, notes: store.list() }', '{ help, notes: store.list(), count: store.list().length }')
    : index === 1 ? constrained : appSource;
  const files = [{ path: 'src/app.mjs', content }];
  if (!index) files.push({ path: 'src/db.mjs', content: dbSource },
    { path: 'src/help.mjs', content: 'export const help = "Notes";' },
    { path: 'public/index.html', content: '<!doctype html><html lang="en"><title>Notes</title><main>Layered Notes</main></html>' },
    writeHomeTest(receipt).toolCalls[0].arguments);
  return submitFiles(files, goals[index], receipt);
}

function submitFiles(files, summary, receipt) {
  const toolCalls = files.map((args, i) => ({ id: 'w' + i, name: 'write_file', arguments: args, argumentsText: '{}', parseError: null }));
  toolCalls.push({ id: 'end', name: 'finish', arguments: { summary }, argumentsText: '{}', parseError: null });
  return { content: '', finishReason: 'tool_calls', receipt, toolCalls };
}

function suite(index) {
  const lines = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson, restartApp } from "./harness.mjs";',
  ];
  // The final two HTTP parts run serially against one database. The second
  // owns the list assertions and must not submit the first batch's edit again.
  if (index === 4) return [...lines,
    'test("[REQ-003][TM-003][TM-015] count and label with a single persisted note", async () => {',
    '  await restartApp();',
    '  const list = await requestJson("/api/notes");',
    '  assert.equal(list.status, 200); assert.equal(list.json.count, 1);',
    '  assert.equal(list.json.notes.length, 1); assert.equal(list.json.notes[0].text, "b".repeat(80));',
    '  assert.equal(list.json.help, "Limit: 80 characters");',
    '});',
    'test("[REQ-003][TM-014] count stable on rejected text", async () => {',
    '  const bad = await requestJson("/api/notes", { method: "POST", body: { text: "" } });',
    '  assert.equal(bad.status, 400);',
    '  const after = await requestJson("/api/notes");',
    '  assert.equal(after.status, 200); assert.equal(after.json.count, 1);',
    '  assert.equal(after.json.notes.length, 1); assert.equal(after.json.notes[0].text, "b".repeat(80));',
    '});',
  ].join('\n');
  if (index === 3) lines.push(
    'test("[REQ-001] empty list before first save", async () => {',
    '  const list = await requestJson("/api/notes");',
    '  assert.equal(list.status, 200); assert.equal(list.json.count, 0);',
    '  assert.equal(list.json.help, "Limit: 80 characters");',
    '});',
    'test("[REQ-001][TM-010] rejected empty note leaves count unchanged", async () => {',
    '  const before = await requestJson("/api/notes");',
    '  const bad = await requestJson("/api/notes", { method: "POST", body: { text: "" } });',
    '  assert.equal(bad.status, 400);',
    '  const after = await requestJson("/api/notes");',
    '  assert.equal(after.status, 200); assert.equal(after.json.count, before.json.count);',
    '  assert.deepEqual(after.json.notes, before.json.notes);',
    '});',
    'test("[REQ-002][TM-012] reject 81 characters", async () => {',
    '  const bad = await requestJson("/api/notes", { method: "POST", body: { text: "a".repeat(81) } });',
    '  assert.equal(bad.status, 400); assert.equal(bad.json.error, "text required");',
    '});',
  );
  lines.push(
    'test("' + (index < 3 ? '[' + reqIds[index] + ']' : '[REQ-001][REQ-002][TM-001][TM-002][TM-011][TM-013]') + ' Notes behavior", async () => {',
    '  const bad = await requestJson("/api/notes", { method: "POST", body: { text: "" } });',
    '  assert.equal(bad.status, 400);',
  );
  if (index > 0) lines.push(
    '  const long = await requestJson("/api/notes", { method: "POST", body: { text: "a".repeat(81) } });',
    '  assert.equal(long.status, 400, "81 characters must be rejected");',
    '  assert.equal(long.json.error, "text required", "Expected error field for rejected note");');
  lines.push(
    '  const created = await requestJson("/api/notes", { method: "POST", body: { text: "b".repeat(80) } });',
    '  assert.equal(created.status, 201);',
    '  await restartApp();',
    '  const listed = await requestJson("/api/notes");',
    '  assert.equal(listed.status, 200);',
    '  assert.equal(listed.json.notes.length, 1);',
    '  assert.equal(listed.json.notes[0].text, "b".repeat(80));',
  );
  if (index >= 2) lines.push('  assert.equal(listed.json.count, 1);', '  assert.equal(listed.json.help, "Limit: 80 characters");');
  return [...lines, '});'].join('\n');
}

function response(payload, receipt) {
  return { content: JSON.stringify(payload), toolCalls: [], finishReason: 'stop', receipt };
}

function mockSpec(purpose) {
  return buildMockMeetingReply(purpose, {
    projectTitle: 'Layered Notes', summary: brief,
    items: [{ id: 'PRD-001', title: 'Notes app', priority: 'P0', requirement: brief, sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
  }) || {
    title: 'Layered Notes', summary: brief, persistenceRequired: true,
    requirements: goals.map((title, i) => ({ id: reqIds[i], prdId: 'PRD-001', title, description: title, priority: 'P0' })),
    dataModel: ['notes(id, text)'], apiRoutes: ['GET /api/notes', 'POST /api/notes'], uiFlows: ['Open homepage'],
    edgeCases: ['Reject empty or long text with 400'],
  };
}

function mockDesignReviewReply(purpose, receipt, ids) {
  if (purpose === 'design_review_test_plan_repair') {
    const examples = [
      ['submit empty text', '400 and no new entry'], ['restart after saving', 'existing entry remains'],
      ['submit 81 characters', '400'], ['submit 80 characters', '201 and identical text'],
      ['count after rejected empty text', 'no increase'], ['list after one insert and restart', 'exactly one note and helper label'],
    ];
    return response({ additions: examples.map(([scenario, expectedResult], i) => ({
      id: 'TM-01' + i, reqId: ids[Math.floor(i / 2)], inputType: i % 2 ? 'boundary' : 'negative',
      dimension: 'API', viewport: 'api', scenario, expectedResult,
    })) }, receipt);
  }
  if (purpose === 'design_review_test_plan_audit') {
    return { content: JSON.stringify({ verdict: 'pass', summary: 'QA ok.', findings: [] }), toolCalls: [], finishReason: 'stop', receipt };
  }
  if (purpose !== 'design_review_gate') return null;
  return {
    content: JSON.stringify({
      verdict: 'pass', summary: 'Design ok.', checklist: [], blockingFindings: [],
      testPlan: {
        testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge' },
        testMatrix: ids.map((reqId, idx) => ({ id: `TM-00${idx + 1}`, reqId, dimension: 'API', scenario: `Verify ${reqId}`, inputType: 'positive', viewport: 'api', expectedResult: '200/201' })),
        exitCriteria: [],
      },
    }),
    toolCalls: [], finishReason: 'stop', receipt,
  };
}

function codingReplies(evidence) {
  let v1Attempts = 0;
  return async (purpose, messages, receipt) => {
    const index = Number(/^coding_layer_(\d+)_/u.exec(purpose)?.[1]);
    assert.ok(Number.isInteger(index), purpose);
    if (index === 1 && ++v1Attempts === 2) evidence.repairStarted.resolve();
    // Make the overlap deterministic. C holds an independent write until B
    // has been recalled. The initial V2 count must be drafted before V1 fails.
    if (index === 2 && JSON.stringify(messages).includes('TASK-004 · 执行人 Author C')) {
      evidence.helperStarted.resolve();
      await evidence.repairStarted.promise;
      return submitFiles([{ path: 'src/help.mjs', content: 'export const help = "' + helper + '";' }], helper, receipt);
    }
    if (index === 2) await evidence.helperStarted.promise;
    return codeForStage(index, v1Attempts > 1, receipt);
  };
}

// Run the real managed CLI decoder without spawning a CLI or contacting any model.
// A complete file is saved before two rejected batches. The new lease must
// finish without being sent a second copy of the saved database file.
function brokenThenSplit() {
  let n = 0;
  const pieces = codeForStage(0, false, {}).toolCalls;
  const saved = pieces.splice(1, 1);
  const config = createCliConfig({ key: 'agy', model: 'fixture-stage', command: 'unused', prefix: [] }, async () => {
    n++;
    const batch = n === 1 ? saved : pieces.splice(0, pieces.length === 2 ? 2 : 1);
    if (n === 2 || n === 3) pieces.unshift(...batch);
    const text = n === 2 || n === 3
      ? '{"calls":[{"name":"write_file","arguments":{"content":"x\\.css"}}]}'
      : JSON.stringify({ calls: batch.map(c => ({ name: c.name, arguments: c.arguments })) });
    return { terminationConfirmed: true, exitCode: 0, stdout: JSON.stringify({ event: 'result',
      result: { status: 'SUCCESS', response: text, usage: { input_tokens: 60, output_tokens: 40 } } }) };
  });
  return createAgenticLlm({ config });
}

function fixedReplies(evidence) {
  let generation = 0;
  const coding = codingReplies(evidence);
  const mvp = brokenThenSplit();
  const factory = withBrowserJourney(role => ({
    async chat(input) {
      const { purpose, messages } = input;
      const receipt = { role, purpose, model: 'fixture-stage', finishReason: 'stop', inputTokens: 60,
        outputTokens: 40, usageKnown: true, durationMs: 4, error: null };
      if (role === 'spec') return response(mockSpec(purpose), receipt);
      if (purpose === 'supervisor_stage_plan') return response(plan, receipt);
      if (role === 'coding' && purpose.startsWith('coding_layer_0_')) return mvp.chat(input);
      if (role === 'coding') return coding(purpose, messages, receipt);
      if (role === 'verification') {
        const index = generation++;
        if (index === 1) await evidence.releaseV1.promise;
        return response({ coverageSummary: goals[index] || brief, httpTestCode: suite(index) }, receipt);
      }
      return mockDesignReviewReply(purpose, receipt, reqIds) ??
        response({ verdict: 'pass', summary: 'Passed', checklist: buildValidReviewChecklist(), issues: [] }, receipt);
    },
  }));
  return role => {
    const delegate = factory(role);
    return { ...delegate, chat(input) {
      evidence.requests.push(input.purpose);
      return delegate.chat(input);
    } };
  };
}

async function json(url, input) {
  const result = await fetch(url, input && { method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' } });
  const body = await result.json();
  assert.ok(result.ok, result.status + ' ' + JSON.stringify(body).slice(0, 400));
  return body;
}

async function waitForDelivery(url, evidence) {
  const end = Date.now() + 240000;
  let run;
  while (Date.now() < end) {
    ({ run } = await json(url));
    const view = run.coordination;
    const draft = view?.stages[2]?.tasks[0].draft;
    if (!evidence.overlap && draft) {
      assert.equal(view.stages[1].status, 'testing');
      const frozen = view.stages[1].candidate;
      const body = await json(url + '/stage-evidence/' + draft.digest);
      assert.ok(body.files.find(f => f.path === 'src/app.mjs')?.content.includes('count: store.list().length'));
      assert.notEqual(frozen.digest, draft.digest);
      evidence.overlap = { before: frozen.digest, draft: draft.digest, sequence: view.sequence };
      evidence.releaseV1.resolve();
    }
    if (!['running', 'queued'].includes(run.status)) return run;
    await wait(200);
  }
  throw Error('Delivery timeout at ' + run?.currentNodeId + ' · ' + run?.coordination?.events?.at(-1)?.text);
}

async function checkReplacement(dataDir, runId, url, entries, bytes) {
  const archive = path.join(dataDir, 'agentic-deliveries', runId, 'delivery.zip');
  const other = createZip([...entries].map(([name, file]) => ({
    name, content: name === 'src/app.mjs' ? file.content + '\n// unverified version' : file.content,
  })));
  assert.equal(readWebArchiveEntries(other).entries.size, entries.size);
  try {
    await writeFile(archive, other);
    const response = await fetch(url + '/automatic-delivery/download');
    assert.equal(response.status, 409);
    assert.match(await response.text(), /校验和/u);
  } finally {
    await writeFile(archive, bytes);
  }
  const restored = await fetch(url + '/automatic-delivery/download');
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
}

function verifyOverlap(view) {
  const { leases } = view;
  const count = leases.find(l => l.taskId === 'TASK-003');
  const label = leases.find(l => l.taskId === 'TASK-004');
  const qa = leases.find(l => l.kind === 'verify' && l.stageIndex === 1);
  const repair = leases.find(l => l.taskId === 'FIX-D1');
  const concurrent = [count, label, qa];
  const started = Math.max(...concurrent.map(l => Date.parse(l.startedAt)));
  const ended = Math.min(...concurrent.map(l => Date.parse(l.endedAt)));
  assert.ok(ended > started, 'V1 QA and both V2 developers must overlap');
  assert.ok(Date.parse(label.endedAt) >= Date.parse(repair.startedAt), 'C continued during repair');
  assert.deepEqual(view.stages[2].tasks.map(t => t.attempts), [2, 1]);
  return ended - started;
}

test('T01/T03/T09 · staged delivery through HTTP repairs a late failure and independently verifies the ZIP', { timeout: 280000 }, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'stage-http-'));
  const evidence = { requests: [], releaseV1: Promise.withResolvers(), helperStarted: Promise.withResolvers(),
    repairStarted: Promise.withResolvers() };
  const runtime = createLocalProtocolRuntime();
  const app = await createApp({
    dataDir, agenticLlmForRole: fixedReplies(evidence), agenticUseSandbox: false,
    agenticStartRuntime: runtime, agenticRunBrowser: true,
    agenticColdStartCheck: checkLocalColdStart(runtime), agenticVerifyArchive: true,
  });
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port + '/api/projects';
    const { project } = await json(base, { name: 'Milestones', filename: 'req.md', content: brief });
    const runs = base + '/' + project.id + '/runs';
    const { run } = await json(runs, { mode: 'model', automaticDelivery: {
      modelUsageConfirmed: true, workflowTemplate: 'standard',
      stagePolicy: { enabled: true, stages: goals.map(goal => ({ goal })) },
    } });
    const url = runs + '/' + run.id;
    const done = await waitForDelivery(url, evidence);
    const view = done.coordination;
    const status = await json(url + '/automatic-delivery');
    if (done.status !== 'completed') t.diagnostic(JSON.stringify({
      errors: status.attempts?.map(a => ({ phase: a.status, error: a.error,
        http: a.http?.error, missing: a.missingMatrixItems, failures: a.http?.failures })),
      recovery: done.automaticDelivery?.recoveries,
    }).slice(0, 3800));
    t.diagnostic(JSON.stringify({ runId: run.id, calls: status.usage?.calls, overlap: evidence.overlap,
      status: status.status, last: view?.events.slice(-4), requests: evidence.requests }));
    assert.equal(done.status, 'completed', status.phase + ' · ' + (status.error || done.error || view?.pauseReason));
    assert.ok(evidence.overlap);
    assert.equal(evidence.requests.filter(p => p === 'design_review_test_plan_repair').length, 1);
    assert.equal(evidence.requests.filter(p => p === 'design_review_test_plan_audit').length, 2);
    const repairedPlan = done.automaticDelivery.recoveries.find(d => d.action === 'repair_test_plan');
    assert.equal(repairedPlan.status, 'passed');
    assert.equal(repairedPlan.gapCount, 6);
    assert.equal(repairedPlan.added.length, 6);
    assert.equal(view.stages[0].tasks[0].attempts, 2);
    assert.equal(view.activity.corrections, 1);
    assert.equal(view.activity.reassignments, 1);
    assert.equal(view.activity.peak, 2);
    assert.deepEqual(view.activity.concurrentQa, ['V1']);
    assert.equal(status.usage.calls, evidence.requests.length);
    assert.equal(status.usage.unknownUsageCalls, 0);
    assert.deepEqual(view.stages.map(s => s.candidate.version), ['V0', 'V1.1', 'V2']);
    assert.equal(view.issues.length, 1);
    const [issue] = view.issues;
    assert.equal(issue.before.digest, evidence.overlap.before);
    assert.equal(issue.before.reproduction.confirmed, true);
    assert.equal(issue.impact.causeTask, 'TASK-002');
    assert.deepEqual(issue.impact.recalled, ['TASK-003']);
    assert.deepEqual(issue.impact.continues, ['TASK-004']);
    assert.equal(issue.assignedTo, 'Author B');
    assert.equal(issue.status, 'resolved');
    assert.equal(issue.after.version, 'V1.1');
    assert.equal(issue.after.suiteHash, issue.before.suiteHash);
    assert.notEqual(issue.after.digest, issue.before.digest);
    assert.equal(view.stages[2].base.commit, view.stages[1].candidate.commit);
    assert.equal(view.stages[2].qa.evidence.length, 3);
    const overlapMilliseconds = verifyOverlap(view);
    assert.equal(status.releaseVerification.status, 'checks_passed');
    assert.equal(status.releaseVerification.terminationConfirmed, true);
    assert.equal(status.releaseVerification.sourceUnchanged, true);
    assert.equal(status.releaseVerification.candidateCommit, view.stable.commit);
    assert.equal(status.delivery.candidateCommit, view.stable.commit);
    assert.equal(status.delivery.sourceHash, view.stable.digest);
    assert.equal(status.downloadReady, true);
    const zip = await fetch(url + '/automatic-delivery/download');
    assert.equal(zip.status, 200);
    const bytes = Buffer.from(await zip.arrayBuffer());
    const zipHash = createHash('sha256').update(bytes).digest('hex');
    assert.equal(zipHash, status.delivery.sha256);
    assert.equal(zipHash, status.releaseVerification.archiveHash);
    const { entries } = readWebArchiveEntries(bytes);
    assert.ok(entries.has('src/app.mjs'));
    assert.ok(entries.get('src/help.mjs').content.includes(helper));
    await checkReplacement(dataDir, run.id, url, entries, bytes);
    t.diagnostic(JSON.stringify({ runId: run.id, zipHash, overlapMilliseconds, replacementRejected: true, originalRestored: true,
      stable: view.stable, checks: view.stages.map(s => s.qa.evidence.length),
      fixed: { before: issue.before.version, after: issue.after.version } }));
  } finally {
    evidence.releaseV1.resolve();
    evidence.helperStarted.resolve();
    evidence.repairStarted.resolve();
    await app.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildMachineHandoff } from '../lib/agentic/context.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { persistCheckpointArtifacts, restoreCheckpointArtifacts } from '../lib/agentic/delivery/checkpoint-artifacts.mjs';
import { captureStageSnapshot, cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { renderTasksMarkdown } from '../lib/agentic/planning.mjs';
import { buildExecutiveSummaryReport } from '../lib/agentic/reports.mjs';
import { computeCpmSchedule } from '../lib/agentic/schedule.mjs';
import { runStaticAudit } from '../lib/agentic/static-audit.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

async function tempDir(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-w2-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return rootDir;
}

test('task.md includes PERT/CPM, task contracts and linked design-review evidence', () => {
  const tasks = [{
    id: 'TASK-001', title: 'Read notes', phase: 'API', owner: 'Backend',
    dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/notes.mjs'],
    estimate: { optimisticHours: 1, mostLikelyHours: 4, pessimisticHours: 7 },
    inputs: ['Notes schema'], outputs: ['Note list response'], apiContracts: ['GET /api/notes → 200'],
    acceptance: ['Returns all saved notes'], dod: ['Independent test passes'],
  }];
  const markdown = renderTasksMarkdown(tasks, { title: 'Notes' }, {
    schedule: computeCpmSchedule(tasks),
    testCases: [{ id: 'TC-007', reqIds: ['REQ-001'] }, { id: 'TC-008', reqIds: ['REQ-002'] }],
    risks: [{ id: 'RSK-003', taskIds: ['TASK-001'] }, { id: 'RSK-004', taskIds: ['TASK-002'] }],
  });
  assert.match(markdown, /\| O\/M\/P \(h\) \| PERT 期望工期 \(h\) \| σ \(h\) \| ES–EF \(h\) \| 总浮动 TF \(h\) \| 关键路径 \| TC 编号 \|/u);
  assert.match(markdown, /\| REQ-001 \| 1 \/ 4 \/ 7 \| 4 \| 1 \| 0–4 \| 0 \| 是 \| TC-007 \|/u);
  assert.match(markdown, /O\/M\/P 1h \/ 4h \/ 7h/u);
  assert.match(markdown, /PERT 期望工期 4h，σ 1h，ES–EF 0h–4h，总浮动 TF 0h，关键路径 是/u);
  for (const [label, value] of [
    ['输入产物', 'Notes schema'], ['输出产物', 'Note list response'], ['接口/数据契约', 'GET /api/notes → 200'],
    ['完成定义（DoD）', 'Independent test passes'], ['绑定测试用例', 'TC-007'], ['关联风险', 'RSK-003'],
  ]) {
    assert.ok(markdown.includes(`**${label}**：\n  - ${value}`), `Missing ${label} and its value`);
  }
  assert.doesNotMatch(markdown, /TC-008|RSK-004/u);
});

test('machine handoff strips Markdown at any heading level and caps serialized UTF-8 bytes', () => {
  const payload = {
    requirements: [{ id: 'REQ-001', description: '查询 notes' }],
    specMarkdown: 'report text with no heading',
    documents: ['# Design\nFull content', 'See details below\n### Arbitrary heading\nFull content'],
  };
  const options = { fromNode: 'spec', toNode: 'planning' };
  assert.deepEqual(buildMachineHandoff({ ...options, payload }).payload, { requirements: payload.requirements, documents: [] });
  const maxBytes = 384;
  const capped = buildMachineHandoff({ ...options, maxBytes, payload: { ...payload, description: '汉字🙂\t"'.repeat(200) } });
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.payload.requirements, payload.requirements);
  assert.ok(capped.payload.description.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= maxBytes);
  assert.doesNotMatch(JSON.stringify(capped), /Design|Arbitrary heading|report text/u);
  assert.deepEqual(buildMachineHandoff({ ...options, maxBytes: 18, payload }), { truncated: true });
});

test('checkpoint round-trip stores large Markdown by hash and restores it into the resumed context', async t => {
  const rootDir = await tempDir(t);
  const options = { rootDir, requirements: 'Browse notes' };
  const ctx = await createDeliveryContext(options);
  t.after(() => cleanupDeliveryContext(ctx));
  const specMarkdown = `# Notes spec\r\n\r\n${'保留原始 Markdown 字节。\r\n'.repeat(150)}`;
  const spec = { title: 'Notes', requirements: [] };
  ctx.specResult = { spec, specMarkdown };
  const specArtifact = ctx.tracer.registerArtifact({ nodeId: 'spec', name: 'spec.md', title: 'Spec', content: specMarkdown });
  const shortArtifact = ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'task.md', title: 'Tasks', content: '# Tasks\n' });
  ctx.tasksMarkdown = shortArtifact.content;
  const snapshot = captureStageSnapshot(ctx);
  const saved = JSON.stringify({
    mode: 'resume_greenfield_gate', greenfieldSnapshot: snapshot,
    priorArtifacts: await persistCheckpointArtifacts(rootDir, ctx.tracer.listArtifacts()),
  });
  const checkpoint = JSON.parse(saved);
  const ref = checkpoint.greenfieldSnapshot.specResult.specMarkdown;
  assert.deepEqual(ref, { artifactRef: 'spec.md', sha256: specArtifact.sha256, bytes: Buffer.byteLength(specMarkdown), summary: '# Notes spec' });
  assert.equal(checkpoint.priorArtifacts[0].sha256, ref.sha256);
  assert.equal(checkpoint.priorArtifacts[0].artifactRef, ref.artifactRef);
  assert.ok(saved.length < Buffer.byteLength(specMarkdown));
  assert.doesNotMatch(saved, /保留原始 Markdown 字节/u);
  assert.equal(await readFile(path.join(rootDir, 'checkpoint-artifacts', ref.sha256), 'utf8'), specMarkdown);
  assert.equal(checkpoint.greenfieldSnapshot.tasksMarkdown, shortArtifact.content);
  const resumeFrom = await restoreCheckpointArtifacts(rootDir, checkpoint);
  const resumed = await createDeliveryContext({ ...options, resumeFrom });
  t.after(() => cleanupDeliveryContext(resumed));
  assert.deepEqual(resumed.specResult, { spec, specMarkdown });
  assert.deepEqual(resumed.tracer.listArtifacts(), [specArtifact, shortArtifact]);
});

test('executive summary stays within 120 lines and reports verdict, coverage, tests and usage', () => {
  const warnings = ['Cold start skipped', ...Array.from({ length: 150 }, (_, i) => `Warning ${i}\nadditional detail`)];
  const summary = buildExecutiveSummaryReport({
    runId: 'w2-summary', status: 'completed', phase: 'completed',
    releaseGate: { status: 'conditional_passed', warnings },
    rtmReport: { summary: { designCoveragePct: 100, implCoveragePct: 80, verificationPassPct: 60, verifiedCount: 3, totalReqs: 5, untestedReqIds: ['REQ-004'] } },
    integrationReport: {
      layers: [
        { status: 'passed', passed: 10, failed: 0, skipped: 1 },
        { status: 'failed', passed: 3, failed: 2, skipped: 4 },
        { status: 'skipped', passed: 0, failed: 0, skipped: 1 },
        { status: 'pending', passed: 0, failed: 0 },
      ],
    },
    risks: Array.from({ length: 150 }, (_, i) => ({ id: `RSK-${i}`, description: 'Open risk\nfollow-up' })),
    usage: { calls: 9, unknownUsageCalls: 2 }, durationMs: 400,
  });
  assert.ok(summary.split('\n').length <= 120);
  assert.match(summary, /\*\*Conditional Passed\*\*/u);
  assert.match(summary, /Cold start skipped/u);
  assert.match(summary, /设计 100%，实现 80%，验证 60%（3\/5）/u);
  assert.match(summary, /未测需求（1）：REQ-004/u);
  assert.match(summary, /\| API \| 3 \| 2 \| 4 \| failed \|/u);
  assert.match(summary, /\| E2E \| 0 \| 0 \| 1 \| skipped \|/u);
  assert.match(summary, /模型调用 9 次，未知用量（unknownUsageCalls）2 次/u);
});

const app = 'export function createApp() { return { handle: () => ({ status: 200, body: "{}" }) }; }';
const httpTest = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'test("[REQ-001] reads notes", async () => { assert.equal((await requestJson("/")).status, 200); });',
].join('\n');

async function startLocalRuntime() {
  const server = createServer((_request, response) => response.end('{}'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, stopAcknowledged: true, terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}

function modelFixture(role) {
  if (role === 'spec') return { content: JSON.stringify({ requirements: [{ id: 'REQ-001', title: 'Notes', description: 'GET / returns HTTP 200' }] }) };
  if (role === 'coding') return {
    content: '', finishReason: 'tool_calls', toolCalls: [
      { id: 'write', name: 'write_file', arguments: { path: 'src/app.mjs', content: app } },
      { id: 'finish', name: 'finish', arguments: { summary: 'Done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', app) } },
    ],
  };
  if (role === 'verification') return { content: JSON.stringify({ httpTestCode: httpTest }) };
  if (role === 'review') return { content: JSON.stringify({ verdict: 'pass', summary: 'OK', checklist: buildValidReviewChecklist(), issues: [] }) };
  assert.fail(`Unexpected model role ${role}`);
}

for (const status of ['completed', 'failed']) {
  test(`delivery registers executive-summary.md when ${status}`, async t => {
    const result = await runAgenticDelivery({
      rootDir: await tempDir(t), requirements: 'GET / returns HTTP 200', workflowTemplate: 'fast',
      executable: null, useSandbox: false, runBrowser: false, verifyArchive: false, startRuntime: startLocalRuntime,
      llmForRole: role => ({
        async chat() {
          if (status === 'failed') throw new Error('Spec fixture failed');
          return modelFixture(role);
        },
      }),
    });
    assert.equal(result.status, status, result.error);
    const summaries = result.artifacts.filter(artifact => artifact.name === 'executive-summary.md');
    assert.equal(summaries.length, 1);
    const [summary] = summaries;
    assert.equal(summary.stageId, 'export');
    assert.ok(summary.content.split('\n').length <= 120);
    if (status === 'failed') {
      assert.match(summary.content, /\*\*Failed\*\*[\s\S]+Spec fixture failed/u);
      assert.equal(result.zipBytes, null);
    } else {
      assert.match(summary.content, /\*\*Conditional Passed\*\*/u);
      assert.equal(readWebArchiveEntries(result.zipBytes).entries.get('delivery/executive-summary.md').content, summary.content);
    }
  });
}

test('Acorn finds executable audit violations and ignores comment and string lookalikes', () => {
  const clean = [
    '// eval(x); db.exec(`SELECT ${x}`);',
    '/* db.exec(`SELECT ${x}`); eval(x); */',
    'const example = "eval(x); db.exec(`SELECT ${x}`); element.innerHTML = input";',
    'db.prepare("SELECT * FROM notes WHERE id = ?").get(1);',
  ];
  const audited = [
    'import "node:child_process";',
    'db.exec(`SELECT ${x}`);',
    'db.prepare("SELECT " + x);',
    'eval(x);',
    'new Function(x);',
    'element.innerHTML = x;',
    'element["outerHTML"] = x;',
    'document.write(x);',
    'const apiKey = "sk-a1B2c3D4e5F6g7H8i9J0";',
    'try { doWork(); } catch { /* ignored */ }',
    ...Array.from({ length: 6 }, () => 'console.log(x);'),
    'function complex() {',
    ...Array.from({ length: 15 }, () => '  if (x) doWork();'),
    '}',
    'function long() {',
    ...Array.from({ length: 149 }, () => '  doWork();'),
    '}',
  ];
  const { findings } = runStaticAudit([
    { path: 'src/clean.mjs', content: clean.join('\n') },
    { path: 'src/audited.mjs', content: [...clean, ...audited].join('\n') },
    { path: 'src/unparseable.mjs', content: [...clean, 'const invalid = ;'].join('\n') },
  ]);
  assert.deepEqual(findings.filter(finding => finding.file === 'src/clean.mjs'), []);
  assert.deepEqual(findings.filter(finding => finding.file === 'src/unparseable.mjs').map(finding => finding.ruleId), ['PARSE_ERROR']);
  const auditedRules = findings.filter(finding => finding.file === 'src/audited.mjs').map(finding => finding.ruleId).sort();
  assert.deepEqual(auditedRules, [
    'DANGEROUS_CALL', 'DANGEROUS_CALL', 'DANGEROUS_CALL', 'EMPTY_CATCH', 'EXCESSIVE_CONSOLE_LOG',
    'HARDCODED_SECRET', 'HIGH_COMPLEXITY', 'LONG_FUNCTION', 'SQL_STRING_CONCAT', 'SQL_TEMPLATE_CONCAT',
    'UNSAFE_DOM_HTML', 'UNSAFE_DOM_HTML', 'UNSAFE_DOM_HTML',
  ]);
});

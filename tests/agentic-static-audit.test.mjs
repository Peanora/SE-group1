import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStaticAuditMarkdown, runStaticAudit } from '../lib/agentic/static-audit.mjs';
import {
  markBugTrackerResolvedForRework,
  updateBugTracker,
} from '../lib/agentic/acceptance/review.mjs';

test('runStaticAudit accurately flags SQL concat, inline script, inline handler, external CDN, dangerous calls, third-party imports, and empty catch', () => {
  const dirtyFiles = [
    {
      path: 'src/app.mjs',
      content: [
        'import express from "express";',
        'export function bad(db, id) {',
        '  db.prepare(`SELECT * FROM notes WHERE id = ${id}`).all();',
        '  try { eval("1+1"); } catch (e) {}',
        '}',
      ].join('\n'),
    },
    {
      path: 'public/index.html',
      content: [
        '<!doctype html><html><head>',
        '<script src="https://cdn.example.com/lib.js"></script>',
        '</head><body>',
        '<button onclick="doIt()">Click</button>',
        '<script>window.x = 1;</script>',
        '</body></html>',
      ].join('\n'),
    },
  ];

  const audit = runStaticAudit(dirtyFiles);
  assert.equal(audit.passed, false);
  const ruleIds = new Set(audit.findings.map(f => f.ruleId));
  for (const expected of [
    'THIRD_PARTY_IMPORT',
    'SQL_TEMPLATE_CONCAT',
    'DANGEROUS_CALL',
    'EMPTY_CATCH',
    'CSP_EXTERNAL_CDN',
    'CSP_INLINE_HANDLER',
    'CSP_INLINE_SCRIPT',
  ]) {
    assert.ok(ruleIds.has(expected), `Expected static audit rule ${expected} to trigger`);
  }
  const md = renderStaticAuditMarkdown(audit, { attempt: 1 });
  assert.match(md, /SQL_TEMPLATE_CONCAT/u);
  assert.match(md, /CSP_INLINE_SCRIPT/u);
});

test('runStaticAudit has zero false positives on clean code and computes accurate LOC/SLOC/KLOC and test ratio', () => {
  const cleanFiles = [
    {
      path: 'src/app.mjs',
      content: [
        '// Clean SQLite module',
        'import { DatabaseSync } from "node:sqlite";',
        '',
        'export function createStore(dbPath) {',
        '  const db = new DatabaseSync(dbPath);',
        '  return db.prepare("SELECT * FROM notes WHERE id = ?").all(1);',
        '}',
      ].join('\n'),
    },
    {
      path: 'public/index.html',
      content: '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><main>OK</main><script src="/app.js"></script></body></html>',
    },
    {
      path: 'tests/app.test.mjs',
      content: 'import test from "node:test";\ntest("ok", () => {});\n',
    },
  ];

  const audit = runStaticAudit(cleanFiles);
  assert.equal(audit.passed, true);
  assert.equal(audit.errorCount, 0);
  assert.equal(audit.warnCount, 0);
  assert.equal(audit.metrics.totalFiles, 2);
  // src/app.mjs has 7 LOC, 5 SLOC (excluding comment + blank); index.html has 1 LOC, 1 SLOC
  assert.equal(audit.metrics.totalLoc, 8);
  assert.equal(audit.metrics.totalSloc, 6);
  assert.equal(audit.metrics.kloc, 0.006);
  assert.equal(audit.metrics.testSloc, 2);
});

test('Bug lifecycle tracker requires verified linked regression on a new commit before closing and supports reopened on regression', () => {
  const originCommit = '1'.repeat(40);
  const fixedCommit = '2'.repeat(40);
  let tracker = updateBugTracker([], {
    attempt: 1,
    issues: [{
      bugId: 'BUG-R1-01',
      key: 'empty_note_400',
      sev: 'Sev2',
      category: 'code_defect',
      severity: 'blocking',
      title: 'Reject empty note',
      target: 'src/app.mjs',
      symptom: 'POST /api/notes returns 201 on empty text',
      fault: 'Missing trim check',
      rootCause: 'Input validation omitted',
      evidenceStatus: 'verified',
      evidence: { candidateCommit: originCommit, sourceHash: 'a'.repeat(64) },
      regressionTests: [{ suite: 'http', name: 'rejects empty note with 400' }],
    }],
  });
  assert.equal(tracker.length, 1);
  assert.equal(tracker[0].status, 'open');

  tracker = markBugTrackerResolvedForRework(tracker, 2);
  assert.equal(tracker[0].status, 'resolved_unverified');

  // Disappearing without passing linked regression tests on a new commit keeps the bug resolved_unverified
  tracker = updateBugTracker(tracker, { attempt: 2, issues: [] });
  assert.equal(tracker[0].status, 'resolved_unverified');

  // Passing the linked regression test on a new commit with complete review closes the bug
  tracker = updateBugTracker(tracker, {
    attempt: 2,
    issues: [],
    closureEvidence: {
      reviewComplete: true,
      candidateCommit: fixedCommit,
      sourceHash: 'b'.repeat(64),
      executionResult: {
        sourceHash: 'b'.repeat(64),
        sourceUnchanged: true,
        terminationConfirmed: true,
        allPassed: true,
        http: {
          ok: true,
          skipped: false,
          failed: 0,
          cases: [{ name: 'rejects empty note with 400', passed: true, skipped: false, todo: false }],
          failures: [],
        },
        browserSuite: { ok: true, skipped: false, failed: 0, cases: [], failures: [] },
      },
    },
  });
  assert.equal(tracker[0].status, 'closed');
  assert.deepEqual(tracker[0].history.map(h => h.status), ['open', 'resolved_unverified', 'closed']);

  // Regression on attempt 3 reopens the same bug
  tracker = updateBugTracker(tracker, {
    attempt: 3,
    issues: [{
      bugId: 'BUG-R3-01',
      key: 'empty_note_400',
      sev: 'Sev2',
      category: 'code_defect',
      severity: 'blocking',
      title: 'Reject empty note',
      target: 'src/app.mjs',
      symptom: 'Regressed',
      fault: 'Check removed',
      rootCause: 'Refactor regression',
      evidenceStatus: 'verified',
    }],
  });
  assert.equal(tracker[0].status, 'reopened');
  assert.equal(tracker[0].history.at(-1).status, 'reopened');
});

test('brownfield audit separates root tests and ignores generated files',()=>{
  const paths=['main.mjs','acceptance.test.mjs','RULES.md','brownfield-diff.patch','lib/dist/foo.js','node_modules/x.js'];
  const {metrics}=runStaticAudit(paths.map(path=>({path,content:'export const x=1;'})));
  assert.deepEqual([metrics.totalFiles,metrics.totalLoc,metrics.totalSloc,metrics.testLoc,metrics.testSloc],[1,1,1,1,1]);
  assert.equal(metrics.maxFilePath,'main.mjs');
});
import * as nodes from '../lib/agentic/workflow/brownfield-nodes.mjs';
import * as prompts from '../lib/agentic/prompts/review.mjs';

test('review forwards only current MCP evidence and the repository log tail', () => {
  const result = { id: 'editor', tool: 'editor.status', ok: true, summary: 'ready' };
  const evidence = { ok: true, executed: 1, passedCount: 1, failedCount: 0,
    candidateCommit: 'abc', editorVersion: '6000', results: [result] };
  const state = { brownfield: { headCommitSha: 'abc' },
    mcpVerification: { ...evidence, results: [{ ...result, raw: 'omit' }] } };
  const stdout = 'x'.repeat(1400) + '[unity-tests] EditMode total=29 passed=29\nPlayMode total=3 passed=3';
  const summary = () => prompts.buildExecutionSummary(nodes.buildBrownfieldReviewExecution({ ok: true, stdout }, state));
  assert.deepEqual(summary().mcpVerification, evidence);
  assert.equal(summary().repoTest.output, stdout.slice(-1200));
  state.brownfield.headCommitSha = 'def';
  assert.equal('mcpVerification' in summary(), false);
  delete state.mcpVerification.candidateCommit;
  assert.equal(summary().mcpVerification.ok, true);
});

test('brownfield audit counts Unity tests and scans runners only when changed', () => {
  const app = 'Assets/Scripts/App.cs';
  const runner = 'scripts/run-unity-tests.mjs';
  const files = [{ path: app, content: 'class App {}' },
    { path: 'Assets/Tests/EditMode/BootstrapEditMode.cs', content: 'class Check {}' },
    { path: runner, content: "import cp from 'node:child_process';" }];
  assert.equal(runStaticAudit(files).metrics.testSloc, 1);
  const audit = nodes.brownfieldReviewAudit(files, [app]);
  assert.equal(audit.metrics.totalSloc, 1);
  assert.equal(audit.metrics.testSloc, 1);
  const dangerous = finding => finding.ruleId === 'DANGEROUS_CALL';
  assert.equal(audit.findings.some(dangerous), false);
  assert.ok(nodes.brownfieldReviewAudit(files, [app, runner]).findings.some(dangerous));
});

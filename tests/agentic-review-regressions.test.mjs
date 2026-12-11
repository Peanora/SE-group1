import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewCandidateAndTests, updateBugTracker } from '../lib/agentic/acceptance/review.mjs';
import { REVIEW_SEATS, buildReviewMessages, buildReviewSourceContext } from '../lib/agentic/prompts/review.mjs';
import { buildAcceptanceTestSystemPrompt } from '../lib/agentic/prompts/acceptance.mjs';
import { buildReviewScope } from '../lib/agentic/review/scope.mjs';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';

const executionResult = { allPassed: true, sourceUnchanged: true, terminationConfirmed: true,
  http: { ok: true, passed: 1, failed: 0, cases: [], failures: [] },
  browserSuite: { ok: true, passed: 1, failed: 0, cases: [], failures: [] } };
const candidateFiles = [{ path: 'src/app.mjs', content: 'export const value = 1;\n' }];
const llm = parsed => ({ chat: async () => ({ content: JSON.stringify(parsed) }) });

test('B-2 a missing checklist is not_provided and cannot authorize delivery', async () => {
  const result = await reviewCandidateAndTests({ llm: llm({ verdict: 'pass', issues: [] }),
    requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult, parallelSeats: false });
  assert.equal(result.verdict, 'incomplete');
  assert.equal(result.seats[0].checklistStatus, 'not_provided');
  assert.equal(result.seats[0].checklist[0].status, 'not_provided');
  assert.equal(result.openBlockingIssues, 0);
  assert.notEqual(result.routing, 'accepted');
});

test('B-3 an ungrounded blocking finding is unverified and is not counted as a defect', async () => {
  const result = await reviewCandidateAndTests({ llm: llm({ verdict: 'fail',
    checklist: [{ item: '边界', status: 'pass', note: '检查源码' }],
    issues: [{ key: 'made-up', severity: 'blocking', target: 'src/app.mjs', title: '错误',
      evidence: { path: 'src/app.mjs', startLine: 900, endLine: 900, quote: 'not present' } }] }),
    requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult, parallelSeats: false });
  assert.equal(result.issues[0].evidenceStatus, 'unverified');
  assert.equal(result.openBlockingIssues, 0);
  assert.equal(result.metrics.errTotal, 0);
  assert.notEqual(result.routing, 'accepted');
});

test('B-8 disappearance without same-candidate passing tests cannot close a bug', () => {
  const old = [{ key: 'empty', status: 'open', openedInAttempt: 1, history: [] }];
  const next = updateBugTracker(old, { attempt: 2, issues: [] });
  assert.equal(next[0].status, 'resolved_unverified');
  assert.equal(next[0].closedInAttempt, undefined);
  assert.equal(old[0].status, 'open');
});

test('unverified non-blocking documentation advice does not invalidate a complete review', async () => {
  const result = await reviewCandidateAndTests({ llm: llm({ verdict: 'fail',
    checklist: [{ item: '接口实现', status: 'pass', note: '固定夹具的 value 导出与需求一致；仅建议补文档。' }],
    issues: [{ category: 'documentation_evidence', severity: 'blocking', key: 'readme',
      title: '补充文档示例', target: 'README.md' }] }),
    requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult, parallelSeats: false });
  assert.equal(result.complete, true);
  assert.equal(result.routing, 'accepted');
  assert.equal(result.advisories[0].evidenceStatus, 'unverified');
  assert.equal(result.advisories[0].severity, 'advisory');
  assert.equal(result.metrics.errTotal, 0);
});

test('a disappeared blocking code defect cannot authorize delivery until its linked regression passes on a new commit', async () => {
  const sourceHash = 'c'.repeat(64), candidateCommit = 'b'.repeat(40);
  const bug = { key: 'missing_validation', category: 'code_defect', severity: 'blocking',
    status: 'open', originCommit: 'a'.repeat(40), history: [],
    regressionTests: [{suite:'http',name:'rejects empty input'}] };
  const input = {llm:llm({verdict:'pass',issues:[],checklist:[{item:'边界',status:'pass',note:'固定夹具代码已复核。'}]}),
    requirements:'返回数字',candidateFiles,httpTestCode:'',browserTestCode:'',executionResult:{...executionResult,sourceHash},
    parallelSeats:false,bugTracker:[bug],candidateCommit,sourceHash,attempt:2};
  const unresolved = await reviewCandidateAndTests(input);
  assert.equal(unresolved.bugTracker[0].status,'resolved_unverified');
  assert.equal(unresolved.complete,false);
  assert.notEqual(unresolved.routing,'accepted');
  assert.equal(unresolved.pendingBugVerification[0].key,bug.key);
  assert.match(unresolved.reportMarkdown,/missing_validation/u);
  assert.match(unresolved.reportMarkdown,/不得自动改写源码或测试/u);
  assert.equal(unresolved.blockingCodeDefects.length,0,'缺少关闭证据不应凭空派发编码返工');
  const resolved = await reviewCandidateAndTests({...input,executionResult:{...input.executionResult,
    http:{...executionResult.http,cases:[{name:'rejects empty input',passed:true}]}}});
  assert.equal(resolved.bugTracker[0].status,'closed');
  assert.equal(resolved.pendingBugVerification.length,0);
  assert.equal(resolved.routing,'accepted');
});

test('compact review context preserves line-numbered failing browser/http test excerpts on large candidates', () => {
  const largeCandidateFiles = Array.from({ length: 12 }, (_, idx) => ({
    path: `src/module-${idx + 1}.mjs`,
    content: Array.from({ length: 90 }, (__, line) => `export const m${idx + 1}_${line + 1} = "${'x'.repeat(30)}";`).join('\n'),
  }));
  const browserLines = Array.from({ length: 90 }, (_, idx) => {
    if (idx + 1 === 77) return '  await page.reload(); // failing line 77';
    return `  const filler_${idx + 1} = "${'y'.repeat(140)}";`;
  });
  const browserTestCode = browserLines.join('\n');
  const httpTestCode = 'import test from "node:test";\ntest("[REQ-001] ok", async () => {});\n';
  const failedExecution = {
    allPassed: false,
    sourceUnchanged: true,
    terminationConfirmed: true,
    http: { ok: true, passed: 1, failed: 0, cases: [], failures: [] },
    browserSuite: {
      ok: false,
      passed: 1,
      failed: 1,
      cases: [],
      failures: [{
        name: '[TC-009] reload after restart',
        message: 'page.reload: net::ERR_CONNECTION_REFUSED',
        stack: 'Error: net::ERR_CONNECTION_REFUSED\n    at TestContext.<anonymous> (browser.test.mjs:77:14)',
      }],
    },
  };
  const evidenceFiles = [
    ...largeCandidateFiles,
    { path: 'http.test.mjs', content: httpTestCode },
    { path: 'browser.test.mjs', content: browserTestCode },
  ];
  const ctx = buildReviewSourceContext({ candidateFiles: evidenceFiles, executionResult: failedExecution });
  assert.equal(ctx.compact, true);
  const browserExcerpt = ctx.candidateFiles.find(file => file.path === 'browser.test.mjs');
  const httpExcerpt = ctx.candidateFiles.find(file => file.path === 'http.test.mjs');
  assert.ok(browserExcerpt, 'browser.test.mjs excerpt must not be dropped in compact mode');
  assert.ok(httpExcerpt, 'http.test.mjs excerpt must not be dropped in compact mode');
  assert.ok(browserExcerpt.startLine <= 77 && browserExcerpt.endLine >= 77, 'failing line 77 must be visible despite long preceding lines');
  assert.match(browserExcerpt.content, /77:\s+await page\.reload\(\); \/\/ failing line 77/u);
});

test('incremental review includes failing unchanged test excerpt while keeping passing unchanged tests out', () => {
  const prevFiles = [
    { path: 'src/app.mjs', content: 'export const v = 1;\n' },
    { path: 'http.test.mjs', content: 'HUGE-PASSING-HTTP\n' },
    { path: 'browser.test.mjs', content: Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n') },
  ];
  const nextFiles = structuredClone(prevFiles);
  nextFiles[0].content = 'export const v = 2;\n';
  const scope = buildReviewScope({ candidateFiles: nextFiles, previousFiles: prevFiles, baseCommit: 'a'.repeat(40), candidateCommit: 'b'.repeat(40) });
  const messages = buildReviewMessages({
    requirements: 'check',
    candidateFiles: nextFiles,
    httpTestCode: prevFiles[1].content,
    browserTestCode: prevFiles[2].content,
    reviewScope: scope,
    executionResult: {
      allPassed: false,
      http: { ok: true, failures: [] },
      browserSuite: { ok: false, failures: [{ name: 't', message: 'fail', stack: 'at browser.test.mjs:32:5' }] },
    },
  });
  const payload = JSON.parse(messages[1].content);
  assert.doesNotMatch(messages[1].content, /HUGE-PASSING-HTTP/u);
  const browserEntry = payload.candidateFiles.find(file => file.path === 'browser.test.mjs');
  assert.ok(browserEntry, 'failing unchanged browser.test.mjs must be excerpted in incremental mode');
  assert.match(browserEntry.content, /32: \/\/ line 32/u);
});

test('checklist fail without blocking issues stays strictly incomplete on every seat, while prompt guides advisories to pass', async () => {
  const code = 'export function app() {\n  const bad_name = 1;\n  return bad_name;\n}\n';
  const files = [{ path: 'src/app.mjs', content: code }];
  const advisoryIssue = {
    category: 'documentation_evidence',
    severity: 'advisory',
    level: 'minor',
    sev: 'Sev3',
    key: 'MAINT-NAMING',
    title: '局部变量命名建议',
    detail: 'bad_name 建议使用 camelCase',
    target: 'src/app.mjs',
    evidence: { path: 'src/app.mjs', startLine: 2, endLine: 2, quote: '  const bad_name = 1;' },
  };
  const lintWithWarnings = { lint: { status: 'completed', errorCount: 0, findings: [{ ruleId: 'camelcase', severity: 'major', path: 'src/app.mjs', startLine: 2, endLine: 2, message: 'Identifier bad_name is not in camel case.' }] } };
  const baseOpts = {
    requirements: '返回数字',
    candidateFiles: files,
    httpTestCode: '',
    browserTestCode: '',
    executionResult,
    previousIssues: [],
    bugTracker: [],
    receipts: [],
    resolvedStaticAudit: lintWithWarnings,
  };

  const maintSeat = REVIEW_SEATS.find(seat => seat.id === 'code_maintainability');
  assert.match(maintSeat.focus, /checklist.*pass/u);

  const maintPassWithAdvisory = await runReviewSeat({
    ...baseOpts,
    seat: maintSeat,
    llm: llm({
      verdict: 'pass',
      summary: '仅有非阻塞可维护性警告',
      checklist: [{ item: '命名规范 (REV-CLEAN)', status: 'pass', note: '无阻塞缺陷；仅记录 src/app.mjs 非阻塞 camelCase 告警。' }],
      issues: [advisoryIssue],
    }),
  });
  assert.equal(maintPassWithAdvisory.complete, true);
  assert.equal(maintPassWithAdvisory.verdict, 'pass');

  for (const seat of REVIEW_SEATS) {
    const failedChecklistOnlyAdvisory = await runReviewSeat({
      ...baseOpts,
      seat,
      llm: llm({
        verdict: 'pass',
        summary: '非阻塞告警',
        checklist: [{ item: '命名规范 (REV-CLEAN)', status: 'fail', note: 'src/app.mjs 存在 camelCase 警告' }],
        issues: [advisoryIssue],
      }),
    });
    assert.equal(failedChecklistOnlyAdvisory.complete, false, `${seat.id} failed checklist without blocking issue must stay incomplete`);
    assert.equal(failedChecklistOnlyAdvisory.verdict, 'incomplete');
  }
});

test('distant dual failures in one suite are both preserved, multi-frame stacks do not crowd out failure #2, and asymmetric line lengths share budget', () => {
  const largeCandidateFiles = Array.from({ length: 12 }, (_, idx) => ({
    path: `src/module-${idx + 1}.mjs`,
    content: `export function fn${idx + 1}() {\n  return ${idx + 1};\n}\n`,
  }));
  const longBrowser = Array.from({ length: 200 }, (_, i) => (
    i + 1 === 40 ? `  const longAssertion = "${'x'.repeat(2200)}";` : `  // b-line-${i + 1}: short`
  )).join('\n');
  const ctx = buildReviewSourceContext({
    candidateFiles: [
      ...largeCandidateFiles,
      { path: 'http.test.mjs', content: 'test("[REQ-1] ok", () => {});\n' },
      { path: 'browser.test.mjs', content: longBrowser },
    ],
    executionResult: {
      allPassed: false,
      http: { ok: true, failures: [] },
      browserSuite: {
        ok: false,
        failures: [
          {
            name: 'f1',
            message: 'garbage browser.test.mjs:2garbage and oob /other/browser.test.mjs:999:1',
            stack: 'at /other/browser.test.mjs:999:1\n    at helper (browser.test.mjs:40:5)\n    at Test (browser.test.mjs:50:5)',
          },
          { name: 'f2', message: 'boom2', stack: 'at Test (browser.test.mjs:180:5)' },
        ],
      },
    },
  });
  const browserExcerpts = ctx.candidateFiles.filter(f => f.path === 'browser.test.mjs');
  assert.ok(browserExcerpts.some(e => !e.omittedOverBudget && e.content.includes('40:   const longAssertion =')), '2200-char failure line 40 must fit alongside short failure line 180');
  assert.ok(browserExcerpts.some(e => !e.omittedOverBudget && e.content.includes('180:   // b-line-180: short')), 'failure #2 line 180 must not be crowded out by failure #1 second frame line 50');

  // Tightly packed pair (1800 + 1620 chars = 3570 serialized <= 3600 budget) must keep both verbatim without context starving #2
  const tightBrowser = Array.from({ length: 200 }, (_, i) => (
    i + 1 === 40 ? `// ${'x'.repeat(1797)}` : (i + 1 === 180 ? `// ${'y'.repeat(1617)}` : `// filler line ${i + 1}`)
  )).join('\n');
  const tightCtx = buildReviewSourceContext({
    candidateFiles: [
      ...largeCandidateFiles,
      { path: 'browser.test.mjs', content: tightBrowser },
    ],
    executionResult: {
      allPassed: false,
      http: { ok: true, failures: [] },
      browserSuite: {
        ok: false,
        failures: [
          { name: 'f1', message: 'm1', stack: 'at Test (browser.test.mjs:40:1)' },
          { name: 'f2', message: 'm2', stack: 'at Test (browser.test.mjs:180:1)' },
        ],
      },
    },
  });
  const tightExcerpts = tightCtx.candidateFiles.filter(f => f.path === 'browser.test.mjs');
  assert.ok(tightExcerpts.some(e => !e.omittedOverBudget && e.content.includes(`40: // ${'x'.repeat(1797)}`)));
  assert.ok(tightExcerpts.some(e => !e.omittedOverBudget && e.content.includes(`180: // ${'y'.repeat(1617)}`)));

  // Digit-boundary pair (line 99 -> 100 adds a digit to endLine) must stay strictly <= 3600 serialized chars
  const boundaryBrowser = Array.from({ length: 200 }, (_, i) => (
    i + 1 === 99 ? `// ${'a'.repeat(1797)}` : (i + 1 === 100 ? '// a' : (i + 1 === 180 ? `// ${'b'.repeat(1629)}` : `// f${i + 1}`))
  )).join('\n');
  const boundaryCtx = buildReviewSourceContext({
    candidateFiles: [...largeCandidateFiles, { path: 'browser.test.mjs', content: boundaryBrowser }],
    executionResult: {
      allPassed: false,
      http: { ok: true, failures: [] },
      browserSuite: {
        ok: false,
        failures: [
          { name: 'f1', message: 'm1', stack: 'at Test (browser.test.mjs:99:1)' },
          { name: 'f2', message: 'm2', stack: 'at Test (browser.test.mjs:180:1)' },
        ],
      },
    },
  });
  const boundaryExcerpts = boundaryCtx.candidateFiles.filter(f => f.path === 'browser.test.mjs');
  assert.ok(boundaryExcerpts.some(e => !e.omittedOverBudget && e.content.includes(`99: // ${'a'.repeat(1797)}`)));
  assert.ok(boundaryExcerpts.some(e => !e.omittedOverBudget && e.content.includes(`180: // ${'b'.repeat(1629)}`)));
  const totalSerialized = boundaryExcerpts.reduce((sum, e) => sum + JSON.stringify(e).length, 0);
  assert.ok(totalSerialized <= 3_600, `serialized excerpts (${totalSerialized}) must stay within 3600 budget`);
});

test('incremental review on >10-file repo preserves B-4 patches, excludes unrelated source, and handles file URL frames', () => {
  const prevFiles = [
    ...Array.from({ length: 12 }, (_, idx) => ({
      path: `src/module-${idx + 1}.mjs`,
      content: `export function fn${idx + 1}() {\n  return ${idx + 1};\n}\n`,
    })),
    { path: 'http.test.mjs', content: 'HUGE-PASSING-HTTP\n' },
    { path: 'browser.test.mjs', content: Array.from({ length: 140 }, (_, i) => `// b-line ${i + 1}`).join('\n') },
  ];
  const nextFiles = structuredClone(prevFiles);
  nextFiles[0].content = nextFiles[0].content.replace('return 1;', 'return 99;');
  const scope = buildReviewScope({ candidateFiles: nextFiles, previousFiles: prevFiles, baseCommit: 'a'.repeat(40), candidateCommit: 'b'.repeat(40) });
  const messages = buildReviewMessages({
    requirements: 'check',
    candidateFiles: nextFiles,
    httpTestCode: prevFiles[12].content,
    browserTestCode: prevFiles[13].content,
    reviewScope: scope,
    executionResult: {
      allPassed: false,
      http: { ok: true, failures: [] },
      browserSuite: {
        ok: false,
        failures: [
          { name: 'f1', message: 'boom', stack: 'at file:///C:/tmp/run/browser.test.mjs:120:1' },
          { name: 'f2', message: 'boom2', stack: 'at /tmp/browser.test.mjs:10:3' },
        ],
      },
    },
  });
  const payload = JSON.parse(messages[1].content);
  assert.equal(payload.reviewScope.mode, 'incremental');
  assert.match(payload.reviewScope.changes[0].patch, /\+  return 99;/u);
  assert.equal(payload.candidateFiles.some(f => f.path === 'src/module-2.mjs'), false, 'unrelated module must stay excluded in incremental B-4');
  assert.doesNotMatch(messages[1].content, /HUGE-PASSING-HTTP/u);
  const browserExcerpts = payload.candidateFiles.filter(f => f.path === 'browser.test.mjs');
  assert.ok(browserExcerpts.some(e => e.content.includes('120: // b-line 120')), 'file:/// browser frame line 120 must be extracted');
  assert.ok(browserExcerpts.some(e => e.content.includes('10: // b-line 10')), 'second failure line 10 must also be covered');
});

test('over-budget failing line reports explicit omission notice and dual failing suites do not starve each other', () => {
  const largeCandidateFiles = Array.from({ length: 12 }, (_, idx) => ({
    path: `src/m${idx + 1}.mjs`,
    content: `export const v${idx + 1} = "${'a'.repeat(400)}";\n`,
  }));
  const overBudgetBrowser = Array.from({ length: 85 }, (_, i) => (
    i + 1 === 77 ? `const huge = "${'z'.repeat(4000)}";` : `// line ${i + 1}`
  )).join('\n');
  const heavyHttp = Array.from({ length: 30 }, (_, i) => (
    i + 1 === 15 ? `const httpFail = "${'h'.repeat(2400)}";` : `// h-line ${i + 1}`
  )).join('\n');
  const dualFailCtx = buildReviewSourceContext({
    candidateFiles: [
      ...largeCandidateFiles,
      { path: 'http.test.mjs', content: heavyHttp },
      { path: 'browser.test.mjs', content: overBudgetBrowser },
    ],
    executionResult: {
      allPassed: false,
      http: { ok: false, failures: [{ name: 'h', message: 'fail', stack: 'at http.test.mjs:15:5' }] },
      browserSuite: { ok: false, failures: [{ name: 'b', message: 'fail', stack: 'at browser.test.mjs:77:5' }] },
    },
  });
  const browserEntry = dualFailCtx.candidateFiles.find(f => f.path === 'browser.test.mjs');
  const httpEntry = dualFailCtx.candidateFiles.find(f => f.path === 'http.test.mjs');
  assert.equal(browserEntry.omittedOverBudget, true);
  assert.equal(browserEntry.startLine, 77);
  assert.equal(browserEntry.endLine, 77);
  assert.match(browserEntry.content, /exceeds .*excerpt budget/u);
  assert.ok(httpEntry && httpEntry.startLine <= 15 && httpEntry.endLine >= 15, 'HTTP failing line must not be starved by failing browser suite');
  assert.match(httpEntry.content, /15: const httpFail =/u);
});

test('acceptance test system prompt warns against page.reload after restartApp', () => {
  const prompt = buildAcceptanceTestSystemPrompt();
  assert.match(prompt, /NEW ephemeral port/u);
  assert.match(prompt, /NEVER call `page\.reload\(\)`.*restartApp/u);
  assert.match(prompt, /sign in again/u);
});

test('a blocking code_defect without model-supplied regressionTests binds to executed suite cases and closes cleanly on rework', async () => {
  const commit1 = 'a'.repeat(40), commit2 = 'b'.repeat(40);
  const hash1 = '1'.repeat(64), hash2 = '2'.repeat(64);
  const files1 = [{ path: 'src/app.mjs', content: 'export const secret = "weak";\n' }];
  const files2 = [{ path: 'src/app.mjs', content: 'export const secret = "strong";\n' }];
  const exec1 = {
    allPassed: true, sourceUnchanged: true, terminationConfirmed: true, sourceHash: hash1,
    http: { ok: true, passed: 1, failed: 0, cases: [{ name: '[REQ-001] health', passed: true }], failures: [] },
    browserSuite: { ok: true, skipped: true, passed: 0, failed: 0, cases: [], failures: [] },
  };
  const round1 = await reviewCandidateAndTests({
    llm: llm({
      verdict: 'fail',
      checklist: [{ item: '安全审查', status: 'fail', note: '发现弱密钥' }],
      issues: [{
        category: 'code_defect', severity: 'blocking', key: 'weak_secret', title: '弱密钥',
        target: 'src/app.mjs', detail: '需要强化',
        evidence: { path: 'src/app.mjs', startLine: 1, endLine: 1, quote: 'export const secret = "weak";' },
        regressionTests: [],
      }],
    }),
    requirements: '返回安全值', candidateFiles: files1, httpTestCode: '', browserTestCode: '',
    executionResult: exec1, parallelSeats: false, candidateCommit: commit1, sourceHash: hash1, attempt: 1,
  });
  assert.equal(round1.routing, 'rework_code');
  assert.deepEqual(round1.bugTracker[0].regressionTests, [{ suite: 'http', name: '[REQ-001] health' }]);

  const exec2 = { ...exec1, sourceHash: hash2 };
  const round2 = await reviewCandidateAndTests({
    llm: llm({ verdict: 'pass', checklist: [{ item: '安全审查', status: 'pass', note: '已修复' }], issues: [] }),
    requirements: '返回安全值', candidateFiles: files2, httpTestCode: '', browserTestCode: '',
    executionResult: exec2, parallelSeats: false, bugTracker: round1.bugTracker,
    candidateCommit: commit2, sourceHash: hash2, attempt: 2,
  });
  assert.equal(round2.complete, true);
  assert.equal(round2.routing, 'accepted');
  assert.equal(round2.bugTracker[0].status, 'closed');
});

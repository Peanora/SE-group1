import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendNfrRowsToRtm } from '../lib/agentic/design-review.mjs';
import { evaluateAcceptanceMatrixGaps } from '../lib/agentic/acceptance/matrix-gap.mjs';
import { requiresBrowserChannel } from '../lib/agentic/nfr-matrix-verification.mjs';
import { buildIntegrationTestReport, buildRtmMatrix } from '../lib/agentic/reports.mjs';
import { captureRequirements } from '../lib/agentic/spec/intake.mjs';
import { bindDesign } from '../lib/agentic/spec/design-basis.mjs';
import { deriveDesign, toRequirementsSpec } from '../lib/agentic/spec/requirements.mjs';

const text = '材料入库后可以查询。查询时可按类别筛选。';
function sourceInput() {
  const meeting = captureRequirements(text);
  const requirements = [
    { id: 'REQ-010', title: '登记', sourceQuote: '材料入库后可以查询。查询时' },
    { id: 'REQ-011', title: '筛选', sourceQuote: '查询时可按类别筛选。' },
  ];
  return { meetingMode: meeting.mode, prd: meeting.prd, spec: { requirements } };
}

test('source mapping recovers overlapping verbatim clauses in a frozen specification without mutating it', () => {
  const data = sourceInput();
  const before = structuredClone(data);
  const rows = buildRtmMatrix(data).rows;
  assert.deepEqual(rows.map(r => r.prdId), ['PRD-001', 'PRD-001']);
  assert.deepEqual(data, before);
  assert.equal(buildRtmMatrix({ ...data, meetingMode: 'meeting' }).rows.length, 3);
});

test('design binding and release retain the same source links and numbered anchors', () => {
  const spec = sourceInput().spec;
  const result = { spec, specMarkdown: '' };
  bindDesign(result, deriveDesign(toRequirementsSpec(captureRequirements(text))));
  assert.deepEqual(spec.designBasis.links[0].requirementIds, ['REQ-010', 'REQ-011']);
  assert.equal(spec.requirements[0].prdId, 'PRD-001');
  const numbered = captureRequirements('REQ-003：登记材料。\nREQ-007：查询材料。');
  const anchored = { spec: { requirements: [{ id: 'REQ-007', title: '查询' }] }, specMarkdown: '' };
  bindDesign(anchored, deriveDesign(toRequirementsSpec(numbered)));
  assert.equal(anchored.spec.requirements[0].prdId, 'PRD-002');
  assert.equal(buildRtmMatrix({ meetingMode: 'source', prd: numbered.prd, spec: anchored.spec }).rows[0].prdId, 'PRD-002');
});

test('partial quotes, ambiguous origin, matching titles and prefilled ids cannot mask an omitted source clause', () => {
  const mutations = [
    x => { x.spec.requirements[1].sourceQuote = '按类别筛选。'; },
    x => { x.spec.requirements[0].sourceQuote = null; },
    x => { x.spec.requirements[0].sourceQuote = { excerpt: text }; },
    x => { x.prd.inScope[0].evidenceVerified = false; },
    x => { x.prd.inScope[0].sourceBasis = 'changed'; },
    x => { x.prd.inScope.push({ ...x.prd.inScope[0], id: 'PRD-002' }); },
    x => { x.spec.requirements[1].prdId = 'PRD-404'; },
  ];
  for (const mutate of mutations) {
    const data = sourceInput();
    Object.assign(data.spec.requirements[0], { prdId: 'PRD-001', title: data.prd.inScope[0].title });
    mutate(data);
    assert.equal(buildRtmMatrix(data).rows[0].prdId, '—', String(mutate));
  }
});

test('resource delivery contract is HTTP only when it makes no display or client claims', () => {
  const nfr = { category: 'compatibility', requirement: '静态资源和文件布局', testableClause: 'createApp 提供 handle 和 close' };
  const row = { viewport: 'api', scenario: '请求页面、CSS 和脚本', expectedResult: '内容类型正确' };
  assert.equal(requiresBrowserChannel(nfr, [row]), false);
  for (const claim of ['样式正确显示', '手机布局', '可见按钮', '移动端', 'Chrome', '点击菜单']) {
    assert.equal(requiresBrowserChannel({ ...nfr, metric: claim }, [row]), true);
    assert.equal(requiresBrowserChannel(nfr, [{ ...row, expectedResult: '内容类型正确，' + claim }]), true);
  }
  assert.equal(requiresBrowserChannel(nfr, [{ ...row, viewport: 'desktop' }]), true);
  assert.equal(requiresBrowserChannel(nfr, [{ ...row, expectedResult: '可以访问' }]), true);
});

test('submitting mutually conflicting writes does not fabricate a UI interaction', () => {
  const needs = requirement => requiresBrowserChannel({ category: 'reliability', requirement });
  assert.equal(needs('同时提交互相冲突的两次写操作'), false);
  assert.equal(needs('提交互相冲突的申请，交互提示正确'), true);
  assert.equal(needs('提交交互反馈'), true);
});

const script = [
  'import { test, expect } from "./fixtures.mjs";',
  '{',
  'test("[TM-001] reload", async ({ page, restartApp }) => {',
  '  await page.reload();',
  '  await expect(page.locator("main")).toBeVisible();',
  '  await restartApp();',
  '  await expect(page.locator("main")).toBeVisible();',
  '});',
  '}',
].join('\n');
const hash = code => createHash('sha256').update(code).digest('hex');

function fixture(code = script) {
  const target = { candidateCommit: 'c'.repeat(40), sourceHash: 'a'.repeat(64) };
  const desktop = { caseId: 'case-1', name: '[TM-001] reload (desktop)', project: 'desktop', passed: true,
    title: '[TM-001] reload', line: 3, pageChecked: true, assertions: 2, observations: { restartReads: 1 } };
  const api = { name: '[REQ-001] [NFR-001] [TM-002] reboot', passed: true, recordedRequests: 3, observations: { restartReads: 1 } };
  return { ...target, browserTestCode: code,
    spec: { nonFunctionalRequirements: [{ id: 'NFR-001', category: 'reliability',
      requirement: '页面重新加载与重启后数据一致', testableClause: '重新加载页面，重启应用后数据保持' }] },
    testPlan: { testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', scenario: '重新加载页面', inputType: 'persistence', viewport: 'desktop' },
      { id: 'TM-002', reqId: 'NFR-001', scenario: '应用重启后查询', inputType: 'persistence', viewport: 'api' },
    ] },
    attempts: [{ ...target, http: { cases: [api] }, browser: { scriptHash: hash(code), cases: [desktop] } }],
  };
}

function check(input) {
  const { http, browser } = input.attempts[0];
  const rtm = appendNfrRowsToRtm({ rows: [] }, input);
  const gaps = evaluateAcceptanceMatrixGaps({ ...input, execution: { http, browserSuite: browser } });
  return { row: rtm.nfrRows[0], gaps: gaps.missingMatrixItems.map(r => r.id), rtm };
}

test('persistence combines same-version HTTP readback and the planned, observed desktop reload', () => {
  const { row, gaps } = check(fixture());
  assert.equal(row.status, 'verified');
  assert.equal(row.browserCompanion.id, 'TM-001');
  assert.equal(row.browserCompanion.scriptHash, hash(script));
  assert.deepEqual(row.verifiedMatrixIds, ['TM-002']);
  assert.deepEqual(gaps, []);
});

test('a missing or stale desktop companion stops both acceptance and release', () => {
  const mutations = [
    x => { x.browserTestCode += '\n// stale'; },
    x => { x.attempts[0].browser.cases[0].project = 'mobile'; },
    x => { x.attempts[0].browser.cases[0].passed = false; },
    x => { x.attempts[0].browser.cases[0].pageChecked = false; },
    x => { x.attempts[0].browser.cases[0].line++; },
    x => { x.attempts[0].browser.cases[0].observations = {}; },
    x => { x.attempts[0].browser.sourceHash = 'b'.repeat(64); },
    x => { x.attempts[0].http.cases[0].observations = {}; },
    x => { x.attempts[0].http.cases[0].name = '[REQ-002] [NFR-001] [TM-002] reboot'; },
    x => { x.spec.nonFunctionalRequirements[0].requirement += '并验证手机布局'; },
    x => { x.testPlan.testMatrix[0].inputType = 'positive'; },
  ];
  for (const mutate of mutations) {
    const data = fixture();
    mutate(data);
    const { row, gaps } = check(data);
    assert.notEqual(row.status, 'verified', String(mutate));
    assert.ok(gaps.includes('TM-002'), String(mutate));
  }
});

test('a comment, conditional reload, missing follow-up assertion or malformed code cannot prove a reload', () => {
  for (const code of [script.replace('await page.reload()', '// await page.reload()'),
    script.replace('await page.reload()', 'if (false) await page.reload()'),
    script.replace('await expect(page.locator("main")).toBeVisible();', ''),
    script.replace('await restartApp();', 'return; await restartApp();'), 'bad module(']) {
    const { row, gaps } = check(fixture(code));
    assert.equal(row.status, 'untested');
    assert.ok(gaps.includes('TM-002'));
  }
});

test('missing NFR evidence returns only the unfinished scenario in both gates', () => {
  const data = fixture();
  data.spec.nonFunctionalRequirements[0].requirement = '重启读回';
  data.spec.nonFunctionalRequirements[0].testableClause = '重启服务后数据一致';
  data.testPlan.testMatrix.push({ ...data.testPlan.testMatrix[1], id: 'TM-003', scenario: '第二项读回' });
  const { rtm, gaps } = check(data);
  assert.deepEqual(gaps, ['TM-003']);
  const report = buildIntegrationTestReport({ ...data, rtm });
  assert.deepEqual(report.missingMatrixItems.map(m => m.id), ['TM-003']);
});

test('Node module dependency compatibility stays local unless a browser obligation exists',()=>{
  const row = {viewport:'api',dimension:'零新增依赖',scenario:'核查 main.mjs 的依赖引用及项目清单',expectedResult:'函数可直接运行'};
  const nfr = {category:'compatibility',requirement:'仅使用 Node.js 内置功能，不引入依赖。',metric:'新增外部依赖数量为0。'};
  assert.equal(requiresBrowserChannel(nfr),false);
  const cli = {category:'compatibility',requirement:'保持现有模块接口及导入行为兼容。',testableClause:'从 main.mjs 导入后不处理命令行参数，不写入标准输出。'};
  assert.equal(requiresBrowserChannel(cli,[row]),false);
  assert.equal(requiresBrowserChannel({...cli,metric:'浏览器显示'},[row]),true);
  assert.equal(requiresBrowserChannel(nfr,[row]),false);
  assert.equal(requiresBrowserChannel({...nfr,requiredChannel:'browser'},[row]),true);
  assert.equal(requiresBrowserChannel(nfr,[{...row,viewport:'desktop'}]),true);
  assert.equal(requiresBrowserChannel({...nfr,metric:'在 Chrome 运行'},[row]),true);
  assert.equal(requiresBrowserChannel(nfr,[{...row,scenario:'点击界面按钮'}]),true);
  assert.equal(requiresBrowserChannel({...nfr,requirement:'不引入依赖'},[row]),true);
});

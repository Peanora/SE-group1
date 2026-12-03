import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { freezeProfileDesign, startDeliveryWorkflow } from '../lib/delivery-workflow.mjs';
import { bindDeliveryReview } from '../lib/delivery-workflow-contract.mjs';

const native = { skip: process.platform !== 'win32' || process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1'
  || !process.env.EXECUTION_SANDBOX_EXE, timeout: 120_000 };
const requirementId = 'R-001';
const requirements = '库存页面和 GET /api/stock 均显示数字 7，库存说明必须写明这是可售库存。';
const implementationContract = 'Use the protected src/app.mjs entry and the stock-refresh and stock-available DOM test IDs.';
const goodDescription = '可售库存';
const oldDescription = '库存总计（含预留）';
const sourceLine = description => 'const description = ' + JSON.stringify(description) + ';';

const design = {
  summary: '实现一个可打开的库存页面，以及与之使用同一库存值的接口。',
  requirements: [{ id: requirementId, sourceQuote: requirements, criterion: '页面和接口显示正确库存数值及可售库存说明。' }],
  tasks: [{ id: 'T-001', title: '库存页面和接口', requirementIds: [requirementId], dependsOn: [] }],
};

const acceptancePlan = {
  requirements: [{ id: requirementId, criterion: '使用独立接口和页面操作核对同一库存数值，并运行项目自检。',
    evidence: ['http', 'browser', 'artifact'] }],
  http: [{ id: 'stock-http', sessions: [], steps: [{
    id: 'read-stock', type: 'request', dependsOn: [], requirementIds: [requirementId],
    request: { id: 'stock-request', method: 'GET', path: '/api/stock', assertions: [
      { id: 'stock-status', op: 'status', value: 200 },
      { id: 'stock-value', op: 'jsonEquals', path: '$.available', value: 7 },
    ] },
  }] }],
  browser: [{ id: 'stock-browser', sessions: ['operator'], steps: [
    { id: 'open-stock', session: 'operator', requirementIds: [requirementId], op: 'goto', path: '/' },
    { id: 'refresh-stock', session: 'operator', requirementIds: [requirementId], op: 'click', testId: 'stock-refresh' },
    { id: 'shown-stock', session: 'operator', requirementIds: [requirementId], op: 'text', testId: 'stock-available', value: '7' },
  ] }],
  artifacts: [{ id: 'stock-unit-tests', requirementId, artifact: { kind: 'node-tests', paths: ['tests/stock.test.mjs'] } }],
};

function app(available, description) {
  return { path: 'src/app.mjs', content: `${sourceLine(description)}
import { readFile } from 'node:fs/promises';

export function currentStock() { return { available: 7 }; }

export async function createApp() {
  return { async handle({ path }) {
    if (path === '/') return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
      body: await readFile(new URL('../public/index.html', import.meta.url), 'utf8') };
    if (path === '/stock.js') return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' },
      body: await readFile(new URL('../public/stock.js', import.meta.url), 'utf8') };
    if (path === '/favicon.ico') return { status: 204, headers: {}, body: '' };
    if (path === '/api/stock') return { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ available: ${available === 7 ? 'currentStock().available' : '3'}, description }) };
    return { status: 404, headers: {}, body: '' };
  } };
}
` };
}

const publicFiles = [
  { path: 'public/index.html', content: `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>库存</title></head>
<body>
  <button type="button" data-testid="stock-refresh">读取库存</button>
  <output data-testid="stock-available"></output><p data-testid="stock-description"></p>
  <script src="/stock.js" defer></script>
</body>
</html>` },
  { path: 'public/stock.js', content: `const refresh = document.querySelector('[data-testid="stock-refresh"]');
refresh.addEventListener('click', async () => {
  const response = await fetch('/api/stock');
  const data = await response.json();
  document.querySelector('[data-testid="stock-available"]').textContent = String(data.available);
  document.querySelector('[data-testid="stock-description"]').textContent = data.description;
});
` },
  { path: 'tests/stock.test.mjs', content: `import assert from 'node:assert/strict';
import test from 'node:test';
import { currentStock } from '../src/app.mjs';

test('库存业务函数返回准确的可用数', () => assert.deepEqual(currentStock(), { available: 7 }));
` },
];

function finding(excerpt = sourceLine(oldDescription)) {
  return {
    code: 'misleading_stock_description', file: 'src/app.mjs', line: 1, excerpt,
    message: '接口及页面把可售库存标成包含预留的总库存，用户会误解库存值。', requirementIds: [requirementId],
  };
}

function offlineModel(respond) {
  const requests = [];
  const model = async ({ role, data, maxOutputTokens, reserve, settle }) => {
    const call = { role, data };
    requests.push(call);
    const inputBytes = Buffer.byteLength(JSON.stringify(data));
    const id = await reserve({ inputBytes, maxOutputTokens, model: 'offline-workflow-fixture' });
    const reply = respond(call, requests.length - 1);
    await settle(id, { dispatched: true, responseComplete: true, finishReason: 'stop', inputTokens: 20, outputTokens: 10, error: null });
    return reply;
  };
  return { model, requests };
}

async function temporary(t) {
  const tempRoot = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(tempRoot, 'tf-dw-'));
  const cleanup = { permitted: true };
  t.after(async () => {
    if (!cleanup.permitted || t.signal.aborted) return;
    const resolved = await realpath(root);
    const relative = path.relative(tempRoot, resolved);
    assert.ok(relative.startsWith('tf-dw-') && !path.isAbsolute(relative) && path.basename(relative) === relative);
    await rm(resolved, { recursive: true, force: true });
  });
  return { root, cleanup };
}

test('the same issue remains open on a new commit when observed again, and closing it requires current changed evidence', () => {
  const previousCommit = '1'.repeat(40);
  const candidateCommit = '2'.repeat(40);
  const context = (description, commit, openIssues = []) => {
    const files = [app(7, description)];
    return { files, candidateCommit: commit, sourceHash: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
      requirementIds: [requirementId], openIssues };
  };
  const { issues: [issue] } = bindDeliveryReview({ issues: [finding()], resolutions: [] }, context(oldDescription, previousCommit));
  const sameFinding = { id: issue.id, file: issue.file, line: issue.line, excerpt: issue.excerpt, message: issue.message };
  const persisted = bindDeliveryReview({ issues: [], resolutions: [{ ...sameFinding, status: 'open' }] },
    context(oldDescription, candidateCommit, [issue]));
  assert.equal(persisted.status, 'failed');
  assert.equal(persisted.issues[0].id, issue.id);
  assert.equal(persisted.issues[0].candidateCommit, candidateCommit);
  const invalid = { code: 'review_evidence_invalid' };
  assert.throws(() => bindDeliveryReview({ issues: [], resolutions: [{ ...sameFinding, status: 'open' }] },
    context(goodDescription, candidateCommit, [issue])), invalid);
  assert.throws(() => bindDeliveryReview({ issues: [], resolutions: [{ ...sameFinding, status: 'resolved' }] },
    context(oldDescription, candidateCommit, [issue])), invalid);
  const resolved = bindDeliveryReview({ issues: [], resolutions: [{ ...sameFinding, status: 'resolved',
    excerpt: sourceLine(goodDescription), message: '当前源码明确标记可售库存。' }] }, context(goodDescription, candidateCommit, [issue]));
  assert.equal(resolved.status, 'passed');
  assert.deepEqual(resolved.issues, []);
  assert.equal(resolved.resolutions[0].candidateCommit, candidateCommit);
});

test('runs fixed acceptance before review, repairs each observed blocker and verifies the delivered snapshot from a fresh extraction', native, async t => {
  const { root, cleanup } = await temporary(t);
  const fixture = offlineModel(({ role, data }, index) => {
    if (index === 0) {
      assert.equal(role, 'design');
      assert.equal(data.requirements, requirements);
      return design;
    }
    if (index === 1) {
      assert.equal(role, 'development');
      assert.equal(data.implementationContract, implementationContract);
      return { files: [app(3, oldDescription), ...publicFiles] };
    }
    if (index === 2) {
      assert.equal(role, 'development', 'a failed business assertion must route to coding before review');
      assert.equal(data.feedback.evidence.request.assertion.value, 7);
      return { files: [app(7, oldDescription)] };
    }
    if (index === 3) {
      assert.equal(role, 'review');
      return { issues: [finding()], resolutions: [] };
    }
    if (index === 4) {
      assert.equal(role, 'development');
      return { files: [app(7, goodDescription)] };
    }
    assert.equal(index, 5);
    assert.equal(role, 'review');
    assert.equal(data.openIssues.length, 1);
    const [{ id }] = data.openIssues;
    assert.match(id, /\S/u);
    return { issues: [], resolutions: [{ id, status: 'resolved', file: 'src/app.mjs', line: 1,
      excerpt: sourceLine(goodDescription), message: '当前源码将库存说明改为可售库存。' }] };
  });
  const result = await startDeliveryWorkflow({ requirements, implementationContract, acceptancePlan, outputDir: path.join(root, 'run'),
    signal: t.signal, model: fixture.model });
  const { record } = result;
  cleanup.permitted = record.status !== 'reconciliation_required' && record.attempts.every(attempt => attempt.terminationConfirmed !== false);
  assert.equal(record.status, 'delivered', JSON.stringify(record.failures));
  assert.deepEqual(fixture.requests.map(request => request.role), ['design', 'development', 'development', 'review', 'development', 'review']);
  const [failedAcceptance, openReview, delivered] = record.attempts;
  assert.equal(record.attempts.length, 3);
  assert.deepEqual(record.attempts.map(attempt => attempt.acceptance.status), ['failed', 'passed', 'passed']);
  assert.equal(failedAcceptance.development.nodeTests[0].actual.passed, 1);
  assert.equal(failedAcceptance.reviews.length, 0);
  assert.equal(openReview.reviews[0].issues[0].code, 'misleading_stock_description');
  assert.equal(new Set(record.attempts.map(attempt => attempt.candidateCommit)).size, 3);
  assert.equal(fixture.requests[3].data.candidateCommit, openReview.candidateCommit);
  assert.equal(fixture.requests[5].data.candidateCommit, delivered.candidateCommit);
  assert.ok(record.attempts.every(attempt => attempt.acceptance.planHash === record.plan.planHash));
  assert.equal(record.delivery.candidateCommit, delivered.candidateCommit);
  assert.equal(record.delivery.sourceHash, delivered.sourceHash);
  assert.equal(record.delivery.planHash, delivered.acceptance.planHash);
  assert.equal(record.delivery.attemptId, delivered.attemptId);
  assert.equal(record.releaseVerification.status, 'checks_passed');
  assert.equal(record.releaseVerification.binding.candidateCommit, delivered.candidateCommit);
  assert.equal(record.releaseVerification.coldStart.terminationConfirmed, true);

  const archiveFile = path.join(result.rootDir, record.delivery.archive);
  const archiveHash = createHash('sha256').update(await readFile(archiveFile)).digest('hex');
  assert.equal(record.delivery.sha256, archiveHash);
  assert.equal(JSON.parse(await readFile(result.filename, 'utf8')).delivery.candidateCommit, delivered.candidateCommit);
  const verified = JSON.parse(await readFile(record.releaseVerification.reportPath, 'utf8'));
  assert.equal(path.basename(verified.workspace), 'extracted');
  assert.notEqual(verified.workspace, delivered.workspace);
  assert.equal(verified.status, 'checks_passed', JSON.stringify({ status: verified.status, error: verified.error, failure: verified.acceptance?.failure }));
  assert.equal(verified.archiveHash, archiveHash);
  assert.equal(verified.binding.candidateCommit, delivered.candidateCommit);
  assert.equal(verified.sourceHash, delivered.sourceHash);
  assert.equal(verified.sourceUnchanged, true);
  assert.equal(verified.coldStart.terminationConfirmed, true);
  assert.equal(verified.coldStart.stopAcknowledged, true);
  assert.equal(verified.coldStart.portClosed, true);
  assert.equal(verified.coldStart.exitCode, 0);
  assert.equal(verified.acceptance.terminationConfirmed, true);
  assert.deepEqual(verified.acceptance.groups.map(group => group.channel), ['http', 'browser', 'artifact']);
  assert.ok(verified.acceptance.groups.every(group => group.report.checks.every(check => check.passed)));
});

test('a fixed design binds to the configured acceptance requirement IDs, criteria and current source', () => {
  const fixed = { ...design, requirements: [{ ...design.requirements[0], criterion: acceptancePlan.requirements[0].criterion }] };
  assert.equal(freezeProfileDesign(fixed, requirements, acceptancePlan).requirements[0].id, requirementId);
  assert.throws(() => freezeProfileDesign(design, requirements, acceptancePlan), { code: 'profile_design_coverage' });
  assert.throws(() => freezeProfileDesign(fixed, '不同的需求内容。', acceptancePlan), { code: 'design_invalid' });
});

test('a preflight rejection with no live process remains a settled failure', async t => {
  const { root } = await temporary(t);
  const { record } = await startDeliveryWorkflow({ requirements, outputDir: path.join(root, 'run'), executable: '',
    model: () => assert.fail('preflight must run before any model call') });
  assert.equal(record.status, 'failed');
  assert.equal(record.activeOperation, null);
  assert.equal(record.failures.at(-1).code, 'sandbox_preflight');
  assert.deepEqual(record.calls, []);
});

test('withholds an archive when a passing candidate only receives fabricated source evidence', native, async t => {
  const { root, cleanup } = await temporary(t);
  const fixture = offlineModel(({ role }) => {
    if (role === 'design') return design;
    if (role === 'development') return { files: [app(7, goodDescription), ...publicFiles] };
    assert.equal(role, 'review');
    // The quoted line belonged to a different candidate; the current line is independently observable below.
    return { issues: [finding()], resolutions: [] };
  });
  const result = await startDeliveryWorkflow({ requirements, implementationContract, acceptancePlan, outputDir: path.join(root, 'run'),
    signal: t.signal, model: fixture.model });
  const { record } = result;
  cleanup.permitted = record.status !== 'reconciliation_required' && record.attempts.every(attempt => attempt.terminationConfirmed !== false);
  assert.equal(record.attempts[0].acceptance.status, 'passed');
  assert.ok(fixture.requests.some(request => request.role === 'review'));
  assert.equal(fixture.requests.filter(request => request.role === 'development').length, 1,
    'an invalid review quotation must not send the candidate to coding');
  assert.equal(record.status, 'failed');
  const reviews = fixture.requests.filter(request => request.role === 'review');
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].data.correction, null);
  assert.match(reviews[1].data.correction, /逐字源码/u);
  const reviewFailures = record.failures.filter(failure => failure.owner === 'review');
  assert.deepEqual(reviewFailures.map(failure => failure.code), ['review_evidence_invalid', 'review_evidence_invalid']);
  assert.ok(reviewFailures.every(failure => failure.candidateCommit === record.attempts[0].candidateCommit));
  assert.equal(record.failures.at(-1).code, 'review_evidence_invalid');
  assert.ok(record.calls.length < record.budget.maxCalls);
  assert.deepEqual(record.openIssues, []);
  assert.equal(record.delivery, null);
  assert.ok(!(await readdir(result.rootDir)).includes('delivery.zip'));
});

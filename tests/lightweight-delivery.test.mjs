import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readLightweightRun, startLightweightDelivery } from '../lib/lightweight-delivery.mjs';
import { createLightweightModel } from '../lib/lightweight-model.mjs';
import { runProcess } from '../lib/managed-process.mjs';
import { readWebArchiveEntries } from '../lib/web-archive.mjs';
import { verifyWebShell } from '../lib/web-delivery.mjs';
import { startWebRuntime } from '../lib/web-runtime.mjs';

const native = { skip: process.platform !== 'win32' || process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1' || !process.env.EXECUTION_SANDBOX_EXE,
  timeout: 120_000 };
const entry = fileURLToPath(new URL('../scripts/lightweight-delivery.mjs', import.meta.url));
const requirements = 'GET /api/stock 返回 JSON，available 必须是数字 7。';
const secret = 'fixture-model-secret-do-not-persist';
const app = (available = 3) => ({ path: 'src/app.mjs', content: `
export function stock() { return { available: 7 }; }
export function createApp() {
  return { handle({ path }) {
    if (path === '/') return { status: 200, headers: {'content-type':'text/plain'}, body: 'Stock service' };
    if (path === '/api/stock') return { status: 200, headers: {'content-type':'application/json'}, body: JSON.stringify(${available === 7 ? 'stock()' : '{ available: 3 }'}) };
    return { status: 404, headers: {}, body: '' };
  } };
}
` });
const selfTest = { path: 'tests/stock.test.mjs', content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { stock } from '../src/app.mjs';
test('stock reports availability', () => assert.deepEqual(stock(), { available: 7 }));
` };
const assessment = { issues: [], plan: { requirements: [{ id: 'STOCK', criterion: requirements, evidence: ['http'] }],
  http: [{ id: 'stock', sessions: [], steps: [{ id: 'read-stock', type: 'request', dependsOn: [], requirementIds: ['STOCK'],
    request: { id: 'stock-request', method: 'GET', path: '/api/stock', assertions: [{ id: 'stock-status', op: 'status', value: 200 },
      { id: 'stock-value', op: 'jsonEquals', path: '$.available', value: 7 }] } }] }], browser: [], artifacts: [] } };
const validBody = content => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
  usage: { prompt_tokens: 42, completion_tokens: 12 } });

async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskflow-light-run-'));
  t.after(async () => {
    const child = path.relative(path.resolve(os.tmpdir()), root);
    assert.equal(path.basename(child), child);
    assert.ok(child.startsWith('taskflow-light-run-'));
    if (t.signal.aborted) return;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function modelWith(handler) {
  return createLightweightModel({ config: { baseUrl: 'http://127.0.0.1:1', model: 'offline-fixture', apiKey: secret },
    fetchImpl: async (_url, options) => new Response(await handler(JSON.parse(options.body), options)) });
}

test('CLI receives original input, executes independent HTTP, repairs failed assertion and delivers the new commit', native, async t => {
  const root = await temporary(t), outputDir = path.join(root, 'runs'), input = path.join(root, 'source.md');
  await writeFile(input, `${requirements}\n`);
  const expectedReplies = [{ files: [app(), selfTest] }, assessment, { files: [app(7)] }, { issues: [] }];
  const seen = [];
  const local = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const data = JSON.parse(body.messages[1].content);
      const [runDir] = await readdir(outputDir);
      const current = JSON.parse(await readFile(path.join(outputDir, runDir, 'run.json'), 'utf8'));
      seen.push({ data, phase: current.phase, reserved: current.calls.length, finish: current.calls.at(-1).receipt });
      response.setHeader('Content-Type', 'application/json');
      response.end(validBody(expectedReplies[seen.length - 1]));
    } catch { response.writeHead(500).end(); }
  });
  await new Promise((resolve, reject) => { local.once('error', reject); local.listen(0, '127.0.0.1', resolve); });
  t.after(() => { local.closeAllConnections(); return new Promise(resolve => local.close(resolve)); });
  const env = { ...process.env, LLM_BASE_URL: `http://127.0.0.1:${local.address().port}/v1`, LLM_MODEL: 'offline-fixture', LLM_API_KEY: secret, LLM_THINKING: '', LLM_JSON_MODE: '1' };
  const cli = await runProcess(process.execPath, [entry, 'start', '--requirements', input, '--output', outputDir,
    '--confirm-model-usage', '--legacy'], { env, timeoutMs: 90_000 });
  assert.equal(cli.exitCode, 0, cli.stderr + cli.stdout);
  const summary = JSON.parse(cli.stdout);
  assert.equal(summary.status, 'delivered');
  assert.equal(summary.dispatchedRequests, 4);
  assert.equal(summary.inputTokens, 168);
  assert.equal(summary.outputTokens, 48);
  const rawRecord = await readFile(summary.record, 'utf8');
  assert.ok(!rawRecord.includes(secret));
  const record = JSON.parse(rawRecord);
  assert.equal(record.input.sha256, createHash('sha256').update(`${requirements}\n`).digest('hex'));
  assert.deepEqual(record.events.map(event => event.phase), ['planning', 'development', 'acceptance', 'development', 'acceptance', 'delivery']);
  assert.deepEqual(seen.map(({ data, phase, reserved, finish }) => [data.requirements, phase, reserved, finish]),
    ['development', 'acceptance', 'development', 'acceptance'].map((phase, index) => [requirements, phase, index + 1, null]));
  assert.equal(seen[0].data.plan, undefined);
  assert.equal(seen[2].data.feedback.owner, 'development');
  assert.equal(seen[2].data.feedback.key, 'http/stock/read-stock');
  assert.equal(seen[2].data.feedback.evidence.request.assertion.value, 7);
  const [rejected, delivered] = record.attempts;
  assert.equal(rejected.development.nodeTests[0].actual.passed, 1);
  assert.equal(rejected.acceptance.status, 'failed');
  assert.equal(delivered.acceptance.status, 'passed');
  assert.notEqual(rejected.candidateCommit, delivered.candidateCommit);
  assert.equal(rejected.acceptance.planHash, delivered.acceptance.planHash);
  assert.equal(delivered.acceptance.binding.candidateCommit, record.delivery.candidateCommit);
  assert.deepEqual(delivered.acceptance.groups.map(group => group.channel), ['http']);
  const archive = await readFile(summary.archive);
  assert.equal(archive.readUInt32LE(), 0x04034b50);
  assert.equal(createHash('sha256').update(archive).digest('hex'), record.delivery.sha256);
  const { entries } = readWebArchiveEntries(archive);
  const manifest = JSON.parse(entries.get('delivery/manifest.json').content);
  assert.equal(manifest.candidateCommit, delivered.candidateCommit);
  assert.equal(manifest.sourceHash, delivered.sourceHash);
  const extracted = await mkdtemp(path.join(root, 'extracted-'));
  for (const [name, { content }] of entries) {
    const target = path.join(extracted, ...name.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx' });
  }
  assert.equal((await verifyWebShell({ workspace: extracted })).hash, manifest.shellHash);
  const runtime = await startWebRuntime({ workspace: extracted, timeoutMs: 15_000 });
  try {
    const response = await fetch(runtime.url + '/api/stock');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { available: 7 });
  } finally {
    const stopped = await runtime.stop();
    assert.equal(stopped.terminationConfirmed, true);
    assert.equal(stopped.stopAcknowledged, true);
  }
  const reread = await runProcess(process.execPath, [entry, 'status', '--run', path.dirname(summary.record)], { timeoutMs: 10_000 });
  assert.equal(reread.exitCode, 0, reread.stderr);
  assert.deepEqual(JSON.parse(reread.stdout), summary);
});

test('operator-fixed tests stay outside model context and gate an independently reviewed candidate', native, async t => {
  const replies = [{ files: [app(), selfTest] }, { issues: [] }, { files: [app(7)] }, { issues: [] }];
  const seen = [];
  const model = modelWith(body => {
    seen.push(JSON.parse(body.messages[1].content));
    return validBody(replies[seen.length - 1]);
  });
  const implementationContract = 'Use the existing protected src/app.mjs entry.';
  const result = await startLightweightDelivery({ requirements, outputDir: await temporary(t),
    acceptancePlan: assessment.plan, implementationContract, model });
  const { record } = result;
  assert.equal(record.status, 'delivered', JSON.stringify(record.failures));
  assert.equal(record.planning.acceptance, 'fixed_operator_plan');
  assert.deepEqual(record.calls.map(item => item.role), ['development', 'review', 'development', 'review']);
  assert.equal(seen[0].implementationContract, implementationContract);
  assert.ok(seen[0].files.some(file => file.path === 'src/app.mjs'));
  assert.equal(seen[0].plan, undefined);
  assert.equal(seen[1].plan, undefined);
  assert.equal(seen[2].feedback.key, 'http/stock/read-stock');
  assert.equal(record.attempts[0].acceptance.status, 'failed');
  assert.equal(record.attempts[1].acceptance.status, 'passed');
  assert.ok(record.attempts.every(item => item.acceptance.planHash === record.plan.planHash));
  assert.equal(record.delivery.planHash, record.plan.planHash);
});

test('malformed trusted tests fail before workspace setup or model allocation', async () => {
  await assert.rejects(startLightweightDelivery({ requirements, acceptancePlan: {}, model: () => assert.fail() }),
    { code: 'invalid_acceptance_plan' });
});

test('two identical observed business failures stop auto repair and leave both checks', native, async t => {
  let calls = 0;
  const model = modelWith(() => validBody([{ files: [app()] }, assessment, { files: [app()] }][calls++]));
  const result = await startLightweightDelivery({ requirements, outputDir: await temporary(t), model });
  assert.equal(result.record.status, 'repeated_failure', JSON.stringify(result.record.failures));
  assert.equal(calls, 3);
  assert.deepEqual(result.record.failures.map(issue => [issue.key, issue.consecutive]), [['http/stock/read-stock', 1], ['http/stock/read-stock', 2]]);
  assert.ok(result.record.attempts.every(candidate => candidate.acceptance.status === 'failed'));
  assert.ok(!(await readdir(result.rootDir)).includes('delivery.zip'));
});

test('distinct plan defects route to acceptance with the rejected draft and preserve the candidate', native, async t => {
  const missingProof = { ...assessment.plan, browser: undefined };
  const missingChannel = { ...assessment.plan, requirements: [{ id: 'STOCK', criterion: requirements, evidence: ['http', 'browser'] }] };
  const replies = [{ files: [app(7)] }, { issues: [], plan: missingProof }, { issues: [], plan: missingChannel }, assessment];
  const seen = [];
  const model = modelWith(body => { seen.push(JSON.parse(body.messages[1].content)); return validBody(replies[seen.length - 1]); });
  const { record } = await startLightweightDelivery({ requirements, outputDir: await temporary(t), model });
  assert.equal(record.status, 'delivered', JSON.stringify(record.failures));
  assert.deepEqual(record.failures.map(issue => [issue.owner, issue.key, issue.consecutive]),
    [['acceptance', 'plan-shape', 1], ['acceptance', 'coverage/STOCK/browser', 1]]);
  assert.equal(record.attempts.length, 1);
  assert.equal(seen[2].planFeedback.key, 'plan-shape');
  assert.deepEqual(seen[3].priorRejectedPlan, missingChannel);
  assert.equal(record.calls.filter(call => call.role === 'development').length, 1);
});

test('exhausted request budget preserves candidate and does not dispatch independent model', native, async t => {
  let calls = 0;
  const model = modelWith(() => { calls++; return validBody({ files: [app()] }); });
  const result = await startLightweightDelivery({ requirements, outputDir: await temporary(t), budget: { maxCalls: 1 }, model });
  const record = await readLightweightRun(result.rootDir);
  assert.equal(record.status, 'budget_exhausted');
  assert.equal(record.failures.at(-1).code, 'request_budget');
  assert.equal(calls, 1);
  assert.equal(record.calls[0].receipt.dispatched, true);
  assert.match(record.attempts[0].candidateCommit, /^[a-f0-9]{40}$/u);
  assert.equal(record.delivery, null);
});

test('settled coding truncation retries within the original run and its reserved output budget', native, async t => {
  const seen = [];
  const truncated = body => JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"files":[' } }],
    usage: { prompt_tokens: 5, completion_tokens: body.max_tokens } });
  const model = modelWith(body => {
    seen.push({ allowance: body.max_tokens, data: JSON.parse(body.messages[1].content) });
    if (seen.length === 1) return truncated(body);
    return validBody(seen.length === 2 ? { files: [app(7), selfTest] } : { issues: [] });
  });
  const { record } = await startLightweightDelivery({ requirements, outputDir: await temporary(t),
    acceptancePlan: assessment.plan, model });
  assert.equal(record.status, 'delivered', JSON.stringify(record.failures));
  assert.deepEqual(record.calls.map(call => call.role), ['development', 'development', 'review']);
  assert.equal(record.calls[0].receipt.finishReason, 'length');
  assert.equal(record.calls[0].receipt.responseComplete, true);
  assert.equal(record.attempts[0].candidateCommit, null);
  assert.equal(record.attempts[1].acceptance.status, 'passed');
  assert.ok(seen[1].allowance > seen[0].allowance);
  assert.equal(seen[1].data.feedback.code, 'model_output_limit');
  assert.deepEqual(seen[1].data.files, seen[0].data.files);
  assert.ok(record.calls.reduce((sum, call) => sum + call.maxOutputTokens, 0) <= record.budget.maxOutputTokens);

  let dispatches = 0;
  const noAllowance = await startLightweightDelivery({ requirements, outputDir: await temporary(t),
    acceptancePlan: assessment.plan, budget: { maxOutputTokens: seen[0].allowance },
    model: modelWith(body => { dispatches++; return truncated(body); }) });
  assert.equal(dispatches, 1);
  assert.equal(noAllowance.record.status, 'budget_exhausted');
  assert.deepEqual(noAllowance.record.failures.map(item => item.code), ['model_output_limit', 'request_budget']);
  assert.equal(noAllowance.record.delivery, null);
});

test('request body and reserved output ceilings reject dispatch before spending', native, async t => {
  const model = modelWith(() => assert.fail('request exceeded its budget'));
  const outputDir = await temporary(t);
  for (const budget of [{ maxInputBytes: 100 }, { maxOutputTokens: 4096 }]) {
    const { record } = await startLightweightDelivery({ requirements, outputDir, budget, model });
    assert.equal(record.status, 'budget_exhausted');
    assert.equal(record.failures.at(-1).code, 'request_budget');
    assert.deepEqual(record.calls, []);
  }
});

test('wall deadline aborts a dispatched model request and preserves unknown remote usage', native, async t => {
  const model = modelWith((_body, { signal }) => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const result = await startLightweightDelivery({ requirements, outputDir: await temporary(t), budget: { timeoutMs: 8000 }, model });
  assert.equal(result.record.status, 'reconciliation_required', JSON.stringify(result.record.failures));
  assert.equal(result.record.failures.at(-1).code, 'runtime_budget');
  assert.equal(result.record.calls.length, 1);
  assert.equal(result.record.calls[0].receipt.dispatched, true);
  assert.equal(result.record.calls[0].receipt.responseComplete, false);
  assert.equal(result.record.calls[0].receipt.inputTokens, null);
  assert.equal(result.record.delivery, null);
});

test('sandbox failure prevents model dispatch and interrupted runs remain readable', async t => {
  const outputDir = await temporary(t);
  const result = await startLightweightDelivery({ requirements, outputDir, executable: '', model: () => assert.fail('paid request before preflight') });
  assert.equal(result.record.status, 'failed');
  assert.equal(result.record.failures.at(-1).code, 'sandbox_preflight');
  assert.deepEqual(result.record.calls, []);
  const child = await runProcess(process.execPath, ['-p', 'process.pid']);
  const interrupted = { ...result.record, pid: Number(child.stdout.trim()), status: 'running', phase: 'delivery' };
  await writeFile(result.filename, JSON.stringify(interrupted));
  assert.equal((await readLightweightRun(result.rootDir)).status, 'interrupted');
  await writeFile(result.filename, JSON.stringify({ ...interrupted, phase: 'development', calls: [{ receipt: null }] }));
  assert.equal((await readLightweightRun(result.rootDir)).status, 'reconciliation_required');
  assert.equal(JSON.parse(await readFile(result.filename, 'utf8')).status, 'running');
});

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { inspectPlannedSource, inspectInterruptedReferenceFiles, assertPlannedSource, plannedSourceReferenceFiles, PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS } from '../lib/planned-source.mjs';
import { canonicalJSON } from '../lib/verification-contract.mjs';
import { installWebShell } from '../lib/web-delivery.mjs';
import { applyProjectFiles, validateProjectFiles } from '../lib/project-files.mjs';
import { reconcilePlannedReviewIssues } from '../lib/planned-review-issues.mjs';
import { projectReviewEvidenceOrigin, projectReviewPolicy, PROJECT_REVIEW_HISTORY_VERSION } from '../lib/project-review-model.mjs';

// Real local Git objects + synthetic native receipts, never a paid model,
// generated-business execution or a claim that the fixture software is accepted.
const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const sourceHash = files => hash(validateProjectFiles(files));
const binding = { projectId: 'project', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) }, writablePaths = ['src/app.mjs'];
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'planned-source-test-'));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('planned-source-test-')); await rm(root, { recursive: true, force: true }); });
  const records = [];
  async function create({ initial, blocking = false, suffix = 'first', acceptance = true, parent = root, message = 'synthetic candidate', extraFiles = [] } = {}) {
    const directory = path.join(parent, `planned-web-${randomUUID()}`), workspace = path.join(directory, 'workspace'); await mkdir(workspace, { recursive: true });
    const shell = await installWebShell({ workspace }); await mkdir(path.join(workspace, '.platform'), { recursive: true }); await writeFile(path.join(workspace, '.platform', 'gitconfig'), '');
    const git = args => execFileSync('git', ['-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Source fixture', '-c', 'user.email=fixture@localhost', ...args], { cwd: workspace, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'), GIT_TERMINAL_PROMPT: '0' } }).trim();
    if (initial) await applyProjectFiles({ workspace, files: initial.files });
    git(['init', '--quiet']); git(['add', '--', '.']); git(['commit', '--quiet', '-m', 'protected base']); const baseCommit = git(['rev-parse', 'HEAD']);
    const files = [{ path: 'src/app.mjs', content: `export async function createApp(){return {handle:async()=>({status:200,headers:{},body:'${suffix}'})}}\n` }, ...extraFiles];
    await applyProjectFiles({ workspace, files }); git(['add', '--', ...files.map(file => file.path)]); git(['commit', '--quiet', '-m', message]); const commit = git(['rev-parse', 'HEAD']);
    const identity = { id: randomUUID(), ...binding, runId: `run-${suffix}`, taskId: 'whole', attemptId: randomUUID(), manifestHash: 'e'.repeat(64) }, currentHash = sourceHash(files);
    const modelCalls = [];
    async function receipt(role, content) {
      const receiptPath = path.join(directory, `model-${role}-1.json`), raw = JSON.stringify({ model: `synthetic-${role}`, finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 }, content: JSON.stringify(content) }); await writeFile(receiptPath, raw);
      const call = { id: randomUUID(), role, kind: 'model', attempt: 1, ...Object.fromEntries(['projectId', 'runId', 'taskId', 'attemptId', 'specRevision', 'planRevision', 'manifestHash'].map(key => [key, identity[key]])), candidateCommit: role === 'review' ? commit : null, inputSourceHash: role === 'review' ? currentHash : sourceHash(initial?.files ?? []), usage: { inputTokens: 1, outputTokens: 1 }, model: `synthetic-${role}`, finishReason: 'stop', receiptConfirmed: true, receiptPath, receiptHash: hash(raw) };
      modelCalls.push(call); return call;
    }
    await receipt('coding', { files });
    const nativeIssue = { severity: 'blocking', file: 'src/app.mjs', line: 1, message: '必须修复原业务条件', evidence: files[0].content.split('\n')[0] };
    const issue = { ...nativeIssue, id: `ISSUE-${hash({ ...nativeIssue, commit }).slice(0, 20)}`, status: 'open', originCommit: commit };
    const version = { attempt: 1, commit, sourceHash: currentHash, selfCheck: { status: 'failed', checks: [{ id: 'business-check', passed: false, actual: 'synthetic failure' }] }, acceptance: null };
    if (acceptance) {
      const review = { summary: '合成Review，仅用于来源核对', issues: blocking ? [nativeIssue] : [], resolutions: [] }; await receipt('review', review);
      version.acceptance = { binding: { ...identity, candidateCommit: commit, sourceHash: currentHash }, status: blocking ? 'changes_requested' : 'error', issues: blocking ? [issue] : [], review: { ...review, status: 'completed', openBlockingIssues: blocking ? 1 : 0 } };
    }
    const parentSource = initial ? { sourceReportPath: initial.reportPath, sourceReportHash: hash(await readFile(initial.reportPath)),
      sourceCommit: initial.record.candidateCommit, sourceHash: sourceHash(initial.files) } : null;
    const reportPath = path.join(directory, 'execution.json');
    const record = { ...identity, profileId: 'planned-web-v1', providerKind: 'model', reviewerKind: 'model', status: 'failed', terminationConfirmed: true, reportPath, workspace, baseCommit, candidateCommit: commit, shellHash: shell.hash, versions: [version], modelCalls, totalModelCalls: modelCalls.length,
      ...(parentSource ? { initialSource: parentSource } : {}) };
    const save = () => writeFile(reportPath, JSON.stringify(record)); await save();
    const result = { directory, workspace, files, record, reportPath, issue, git, save, inspect: extra => inspectPlannedSource({ rootDir: root, reportPath, binding, writablePaths, ...extra }) }; records.push(result); return result;
  }
  return { root, records, create };
}

test('interrupted reference extraction rejects an arbitrary worker store', async () => {
  await assert.rejects(inspectInterruptedReferenceFiles({ interruptedWorker: { store: { interruptedOutcome() { return {}; } }, jobId: 'untrusted' } }));
});

test('reads a Git source batch by byte length including repeated, empty and multibyte blobs', async t => {
  const f = await fixture(t);
  const extraFiles = [
    { path: 'docs/a.txt', content: '\uFEFF看板 🚀\r\n没有结尾换行' },
    { path: 'docs/b.txt', content: '\uFEFF看板 🚀\r\n没有结尾换行' },
    { path: 'docs/empty.txt', content: '' },
  ];
  const candidate = await f.create({ extraFiles });
  const paths = [...writablePaths, ...extraFiles.map(file => file.path)];
  const checked = await candidate.inspect({ writablePaths: paths });
  assert.deepEqual(assertPlannedSource(checked, binding, paths).files, validateProjectFiles(candidate.files));
});

test('verified source replay audits the original Git, exact base and coding receipt without inventing a fresh coding call', async t => {
  const f = await fixture(t), job = randomUUID();
  const old = await f.create({ parent: path.join(f.root, 'workers', 'jobs', job) });
  const newJob = path.join(f.root, 'workers', 'jobs', randomUUID(), 'task-run-replayed');
  const replayed = await f.create({ parent: newJob, message: 'candidate: planned attempt 0' });
  for (const candidate of [old, replayed]) {
    const { record } = candidate;
    record.taskExecution = { integration: false, taskId: record.taskId, attemptId: record.attemptId, taskSetHash: '1'.repeat(64), taskDefinitionHash: '2'.repeat(64) };
    record.writablePaths = writablePaths;
  }
  old.record.status = 'accepted';
  old.record.versions[0].acceptance.status = 'passed';
  await old.save();
  const inspected = await old.inspect(), references = plannedSourceReferenceFiles(inspected, writablePaths);
  const { record, directory } = replayed;
  const coding = record.modelCalls.shift();
  await rm(path.join(directory, 'model-coding-1.json'));
  record.totalModelCalls = 1;
  record.versions[0].attempt = 0;
  record.sourceReplay = { version: 1, taskId: record.taskId, sourceExecutionId: job, sourceReportPath: old.reportPath, candidateCommit: old.record.candidateCommit,
    baseSourceHash: coding.inputSourceHash, sourceHash: record.versions[0].sourceHash, shellHash: record.shellHash,
    sourceReportHash: hash(await readFile(old.reportPath)), sourceTaskManifestHash: record.manifestHash, filesHash: hash(canonicalJSON(references)) };
  await replayed.save();
  const verified = assertPlannedSource(await replayed.inspect(), binding, writablePaths);
  const workerVerified = assertPlannedSource(await replayed.inspect({ rootDir: newJob }), binding, writablePaths);
  assert.deepEqual(verified.files, old.files);
  assert.deepEqual(workerVerified.files, verified.files);
  assert.equal(verified.provenance.sourceCommit, record.candidateCommit);
  assert.ok(verified.provenance.sourceModelReceiptHashes.includes(old.record.modelCalls[0].receiptHash));
  assert.ok(verified.provenance.sourceModelReceiptHashes.includes(record.modelCalls[0].receiptHash));
  const original = structuredClone(record.sourceReplay);
  for (const mutation of [{ baseSourceHash: 'd'.repeat(64) }, { filesHash: 'd'.repeat(64) }, { sourceExecutionId: randomUUID() }, { sourceReportPath: replayed.reportPath }]) {
    record.sourceReplay = { ...original, ...mutation };
    await replayed.save();
    await assert.rejects(replayed.inspect());
  }
  record.sourceReplay = original;
  await replayed.save();
  await writeFile(old.record.modelCalls[0].receiptPath, '{}');
  await assert.rejects(replayed.inspect());
});

test('sealed interruption recovers only the preceding receipted candidate as task reference files', async t => {
  if (!process.env.TASKFLOW_INTERRUPTED_SOURCE_FIXTURE) {
    const env = { ...process.env, TASKFLOW_INTERRUPTED_SOURCE_FIXTURE: '1' }; delete env.NODE_TEST_CONTEXT;
    const probe = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', '--test-name-pattern=sealed interruption recovers', import.meta.filename],
      { env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    assert.equal(probe.status, 0, probe.stdout + probe.stderr); return;
  }
  const f = await fixture(t), source = await f.create({ acceptance: false }), { record } = source;
  const [version] = record.versions, jobId = randomUUID();
  const ids = { ...binding, runId: record.runId, taskId: record.taskId, attemptId: record.attemptId, manifestHash: record.manifestHash };
  record.modelCalls[0].terminationConfirmed = true;
  record.writablePaths = writablePaths;
  record.taskExecution = { integration: false, taskId: record.taskId, attemptId: record.attemptId };
  Object.assign(version.selfCheck, { binding: { ...ids, sourceHash: version.sourceHash, candidateCommit: version.commit },
    manifestHash: record.manifestHash, sourceHash: version.sourceHash, terminationConfirmed: true });
  const tail = { ...ids, id: randomUUID(), role: 'coding', kind: 'model', attempt: 2, candidateCommit: null,
    inputSourceHash: version.sourceHash, usage: { inputTokens: null, outputTokens: null }, dispatched: true,
    terminationConfirmed: true, receiptConfirmed: false, requestState: 'completed', errorCode: 'receipt_failed' };
  record.modelCalls.push(tail); record.totalModelCalls++; await source.save();
  const graph = { ...binding, runId: record.runId, profileId: 'planned-task-run-v1', status: 'failed', terminationConfirmed: true, modelCalls: record.modelCalls,
    tasks: [{ id: record.taskId, status: 'failed', writePaths: writablePaths, attemptId: record.attemptId, candidateCommit: version.commit, record }] };
  let signed;
  const seal = () => { signed = { graph: structuredClone(graph), body: { purpose: 'taskflow/verified-local-interruption/v1', jobId,
    graphHash: hash(canonicalJSON(graph)), unknownCallIds: [tail.id] } }; }; seal();
  const store = Object.freeze({ interruptedOutcome: id => id === jobId ? signed : null, jobDirectory: () => f.root });
  mock.module(new URL('../lib/planned-worker-store.mjs', import.meta.url).href, { namedExports: {
    assertPlannedWorkerStore: object => { assert.equal(object, store); return store; },
  } });
  const options = { rootDir: f.root, reportPath: source.reportPath, expectedRecord: record, binding: ids,
    writablePaths, referencePaths: writablePaths, interruptedWorker: { store, jobId } };
  const get = extra => inspectInterruptedReferenceFiles({ ...options, ...extra });
  await assert.rejects(source.inspect({ interruptedWorker: options.interruptedWorker }));
  const actual = await get();
  assert.deepEqual(actual, { candidateCommit: version.commit, sourceHash: version.sourceHash,
    files: source.files.map(file => ({ ...file, contentHash: hash(file.content), baseHash: null })) });
  assert.throws(() => assertPlannedSource(actual, binding, writablePaths));
  assert.throws(() => plannedSourceReferenceFiles(actual, writablePaths));
  for (const extra of [{ expectedRecord: { ...record, status: 'accepted' } }, { binding: { ...ids, runId: 'other' } },
    { referencePaths: [...writablePaths, 'public/other.js'] }, { interruptedWorker: { store, jobId: 'other' } }]) await assert.rejects(get(extra));
  signed.body.unknownCallIds.push('second'); await assert.rejects(get()); seal();
  signed.body.graphHash = 'f'.repeat(64); await assert.rejects(get()); seal();
  graph.modelCalls = [tail, ...record.modelCalls]; seal(); await assert.rejects(get()); graph.modelCalls = record.modelCalls; seal();
  for (const change of [{ inputSourceHash: 'f'.repeat(64) }, { receiptConfirmed: true }, { candidateCommit: version.commit },
    { finishReason: 'stop' }, { errorCode: 'other' }, { attempt: 1 }]) {
    const original = { ...tail }; Object.assign(tail, change); seal(); await source.save(); await assert.rejects(get());
    for (const key of Object.keys(change)) delete tail[key]; Object.assign(tail, original);
  }
  seal(); await source.save();
  const late = path.join(source.directory, 'model-coding-2.json');
  await writeFile(late, '{}'); await assert.rejects(get()); await rm(late);
  if (process.platform === 'win32') {
    const alternate = path.join(source.directory, 'MODEL-CODING-2.JSON');
    await writeFile(alternate, '{}'); await assert.rejects(get()); await rm(alternate);
  }
  await writeFile(path.join(source.workspace, source.files[0].path), 'changed candidate'); await assert.rejects(get());
});

test('real Git/native-receipt source creates only an immutable reuse capability, never inherited acceptance', async t => {
  const f = await fixture(t), source = await f.create({ blocking: true }), handle = await source.inspect(), data = assertPlannedSource(handle, binding, writablePaths);
  assert.deepEqual(data.files, source.files); assert.equal(data.provenance.sourceCommit, source.record.candidateCommit); assert.equal(data.provenance.sourceReportHash, hash(await readFile(source.reportPath)));
  assert.deepEqual(plannedSourceReferenceFiles(handle, writablePaths), source.files.map(file => ({ ...file, baseHash: null, contentHash: hash(file.content) })));
  assert.deepEqual(plannedSourceReferenceFiles(handle, ['src/other.mjs']), []);
  assert.throws(() => plannedSourceReferenceFiles(structuredClone(handle), writablePaths));
  assert.equal(data.previousIssues.length, 1); assert.equal(data.previousIssues[0].status, 'open'); assert.equal(data.previousFailures.self[0].id, 'business-check');
  assert.equal(Object.hasOwn(data, 'accepted'), false); assert.equal(Object.hasOwn(data, 'acceptance'), false); assert.ok(Object.isFrozen(data) && Object.isFrozen(data.files[0]));
  for (const fake of [structuredClone(handle), JSON.parse(JSON.stringify(handle)), { id: handle.id, kind: 'owned_planned_source' }]) assert.throws(() => assertPlannedSource(fake, binding, writablePaths));
  assert.throws(() => assertPlannedSource(handle, { ...binding, projectId: 'foreign' }, writablePaths)); assert.throws(() => assertPlannedSource(handle, binding, []));
});

test('all ancestor blocking survives a later coding-only failure without a new Review', async t => {
  const f = await fixture(t), parent = await f.create({ blocking: true }), child = await f.create({ initial: parent, acceptance: false, suffix: 'child' });
  const childHandle = await child.inspect(), data = assertPlannedSource(childHandle, binding, writablePaths);
  assert.deepEqual(plannedSourceReferenceFiles(childHandle, writablePaths), child.files.map(file => ({ ...file, baseHash: hash(parent.files[0].content), contentHash: hash(file.content) })));
  assert.deepEqual(data.previousIssues.map(issue => issue.id), [parent.issue.id]); assert.ok(data.provenance.sourceModelReceiptHashes.includes(parent.record.modelCalls[0].receiptHash));
});

test('source inspection preserves receipts and obligations past the old sixteen-report depth', async t => {
  const f = await fixture(t), first = await f.create({ blocking: true });
  let latest = first;
  for (let depth = 2; depth <= 17; depth++) {
    latest = await f.create({ initial: latest, suffix: 'linked-' + depth, acceptance: false });
  }
  const verified = assertPlannedSource(await latest.inspect({ timeoutMs: PLANNED_WORKER_SOURCE_CHECK_TIMEOUT_MS }), binding, writablePaths);
  assert.deepEqual(verified.files, latest.files);
  assert.equal(verified.provenance.sourceCommit, latest.record.candidateCommit);
  assert.equal(verified.provenance.sourceModelReceiptHashes.length, 18);
  assert.deepEqual(verified.previousIssues.map(issue => issue.id), [first.issue.id]);
});

test('a legacy duplicated blocking finding remains one open obligation when its source is reused', async t => {
  const f = await fixture(t), source = await f.create({ blocking: true });
  const version = source.record.versions[0], call = source.record.modelCalls.at(-1);
  const receipt = JSON.parse(await readFile(call.receiptPath, 'utf8'));
  const opinion = JSON.parse(receipt.content);
  opinion.issues.push({ ...opinion.issues[0] });
  version.acceptance.review.issues = opinion.issues;
  version.acceptance.issues.push({ ...source.issue });
  receipt.content = JSON.stringify(opinion);
  const bytes = JSON.stringify(receipt);
  await writeFile(call.receiptPath, bytes);
  call.receiptHash = hash(bytes);
  await source.save();
  const historical = assertPlannedSource(await source.inspect(), binding, writablePaths);
  assert.deepEqual(historical.previousIssues.map(({ id, status }) => [id, status]), [[source.issue.id, 'open']]);

  source.record.reviewHistoryVersion = 2;
  await source.save();
  await assert.rejects(source.inspect());
});

test('source replay applies the withdrawal checks recorded by the original Review policy', async t => {
  const f = await fixture(t), source = await f.create({ blocking: true });
  const { record } = source, version = record.versions[0], call = record.modelCalls.at(-1);
  record.reviewHistoryVersion = 3;
  record.reviewPolicyHash = 'f'.repeat(64);
  call.reviewWireVersion = 2;
  call.errorCode = null;
  const receipt = JSON.parse(await readFile(call.receiptPath, 'utf8'));
  receipt.reviewWireVersion = 2;
  const evidence = source.issue.evidence, messages = [
    '现有查询与建表一致。撤回对表名不一致的断言后，本条不作为已证实缺陷。',
    '保存按钮仍会恢复，且不属本阶段拖拽范围，故不作为本阶段阻塞。',
  ];
  const saveReview = async opinions => {
    const wire = { summary: 'synthetic review', issues: opinions.map(message =>
      ({ severity: 'blocking', file: 'src/app.mjs', line: 1, message })), resolutions: [] };
    receipt.content = JSON.stringify(wire);
    const normalized = { ...wire, issues: wire.issues.map(item => ({ ...item, evidence })) };
    const gate = reconcilePlannedReviewIssues({ result: normalized, previousIssues: [], commit: version.commit });
    version.acceptance.issues = gate.issues;
    version.acceptance.review = { ...normalized, status: 'completed', openBlockingIssues: gate.openBlockingIssues,
      evidenceOrigin: projectReviewEvidenceOrigin, primaryCallId: call.id };
    const bytes = JSON.stringify(receipt);
    await writeFile(call.receiptPath, bytes);
    call.receiptHash = hash(bytes);
    await source.save();
  };
  await saveReview(messages);
  const historical = assertPlannedSource(await source.inspect(), binding, writablePaths);
  assert.deepEqual(historical.previousIssues.map(({ message, status }) => [message, status]), messages.map(message => [message, 'open']));
  record.reviewHistoryVersion = PROJECT_REVIEW_HISTORY_VERSION;
  await source.save();
  await assert.rejects(source.inspect());
  record.reviewHistoryVersion = 3;
  record.reviewPolicyHash = projectReviewPolicy.hash;
  await source.save();
  await assert.rejects(source.inspect());
  record.reviewPolicyHash = 'f'.repeat(64);
  await saveReview(['此问题并不成立，原表述有误，不应作为缺陷上报。']);
  await assert.rejects(source.inspect());
});

test('the stored parent report fingerprint cannot be replaced by another self-consistent source claim', async t => {
  const f = await fixture(t), parent = await f.create({ blocking: true }), child = await f.create({ initial: parent, acceptance: false, suffix: 'child' });
  child.record.initialSource = { ...child.record.initialSource, sourceReportHash: '0'.repeat(64) }; await child.save(); await assert.rejects(child.inspect());
});

for (const kind of ['receipt-hash', 'receipt-path', 'commit', 'provider', 'binding', 'cycle', 'duplicate-issue']) test(`source rejects inconsistent provenance: ${kind}`, async t => {
  const f = await fixture(t), source = await f.create({ blocking: true });
  if (kind === 'receipt-hash') source.record.modelCalls[0].receiptHash = '0'.repeat(64);
  if (kind === 'receipt-path') source.record.modelCalls[0].receiptPath = path.join(f.root, 'foreign-receipt.json');
  if (kind === 'commit') source.record.candidateCommit = 'c'.repeat(40);
  if (kind === 'provider') source.record.providerKind = 'trusted_fixture';
  if (kind === 'binding') source.record.projectId = 'foreign';
  if (kind === 'cycle') source.record.initialSource = { sourceReportPath: source.reportPath };
  if (kind === 'duplicate-issue') source.record.versions[0].acceptance.issues.push({ ...source.issue, message: 'same id different obligation' });
  await source.save(); await assert.rejects(source.inspect());
});

test('source rejects a hidden dirty file even if Git status reports clean', async t => {
  const f = await fixture(t), source = await f.create(); source.git(['update-index', '--assume-unchanged', 'src/app.mjs']);
  await writeFile(path.join(source.workspace, 'src/app.mjs'), 'export const altered = true;\n'); assert.equal(source.git(['status', '--porcelain']), ''); await assert.rejects(source.inspect());
});

test('Git symlink mode cannot be hidden behind matching regular working-file bytes', async t => {
  const f = await fixture(t), source = await f.create(), blob = source.git(['rev-parse', 'HEAD:src/app.mjs']);
  source.git(['update-index', '--cacheinfo', `120000,${blob},src/app.mjs`]); source.git(['commit', '--quiet', '-m', 'synthetic forbidden symlink mode']); source.git(['update-index', '--assume-unchanged', 'src/app.mjs']);
  const commit = source.git(['rev-parse', 'HEAD']); source.record.candidateCommit = commit; source.record.versions[0].commit = commit; await source.save();
  assert.equal(source.git(['status', '--porcelain']), ''); await assert.rejects(source.inspect());
});

test('matching blobs in an unrelated orphan commit cannot replace native candidate ancestry', async t => {
  const f = await fixture(t), source = await f.create(); source.git(['checkout', '--quiet', '--orphan', 'unrelated']); source.git(['commit', '--quiet', '-m', 'unrelated candidate']);
  const commit = source.git(['rev-parse', 'HEAD']); source.record.candidateCommit = commit; source.record.versions[0].commit = commit; await source.save();
  await assert.rejects(source.inspect());
});

test('coding call identity and attempt attribution cannot be replaced by a matching receipt hash', async t => {
  const f = await fixture(t), source = await f.create(); source.record.modelCalls[0].runId = 'foreign-run'; await source.save(); await assert.rejects(source.inspect());
});

test('a duplicate coding call for one version is ambiguous and must not pick the first receipt', async t => {
  const f = await fixture(t), source = await f.create(), duplicate = structuredClone(source.record.modelCalls[0]); duplicate.id = randomUUID();
  source.record.modelCalls.push(duplicate); source.record.totalModelCalls++; await source.save(); await assert.rejects(source.inspect());
});

test('a saved blocking Review receipt cannot be erased by deleting report issue metadata', async t => {
  const f = await fixture(t), source = await f.create({ blocking: true }); source.record.versions[0].acceptance.issues = []; source.record.versions[0].acceptance.review.issues = []; source.record.versions[0].acceptance.review.openBlockingIssues = 0; await source.save();
  let handle; try { handle = await source.inspect(); } catch { return; }
  assert.ok(assertPlannedSource(handle, binding, writablePaths).previousIssues.some(issue => issue.id === source.issue.id), 'either reject inconsistent report or retain the real blocking receipt obligation');
});

test('all raw Review blockers survive when the entire acceptance metadata is unavailable', async t => {
  const f = await fixture(t), source = await f.create({ blocking: true }); source.record.versions[0].acceptance = null; await source.save();
  const data = assertPlannedSource(await source.inspect(), binding, writablePaths);
  assert.deepEqual(data.previousIssues.map(issue => issue.id), [source.issue.id]);
});

test('a confirmed Review call cannot be detached from every candidate to hide its private blocking opinion', async t => {
  const f = await fixture(t), source = await f.create({ blocking: true }); source.record.modelCalls[1].candidateCommit = 'd'.repeat(40);
  source.record.versions[0].acceptance = null; await source.save();
  let handle; try { handle = await source.inspect(); } catch { return; }
  assert.ok(assertPlannedSource(handle, binding, writablePaths).previousIssues.some(issue => issue.id === source.issue.id), 'reject the unowned confirmed Review or retain its real blocking obligation');
});

test('coding receipt inputs must describe the exact prior Git source', async t => {
  const f = await fixture(t), source = await f.create(); source.record.modelCalls[0].inputSourceHash = '0'.repeat(64);
  await source.save(); await assert.rejects(source.inspect());
});

test('the controller-owned record must exactly match the saved report and cannot execute serialization hooks', async t => {
  const f = await fixture(t), source = await f.create();
  assertPlannedSource(await source.inspect({ expectedRecord: structuredClone(source.record) }), binding, writablePaths);
  const changed = structuredClone(source.record); changed.totalModelCalls++;
  await assert.rejects(source.inspect({ expectedRecord: changed }));
  let called = 0; const getter = structuredClone(source.record); Object.defineProperty(getter, 'status', { enumerable: true, get() { called++; return 'failed'; } });
  await assert.rejects(source.inspect({ expectedRecord: getter }));
  const toJSON = structuredClone(source.record); toJSON.toJSON = () => { called++; return source.record; };
  await assert.rejects(source.inspect({ expectedRecord: toJSON })); assert.equal(called, 0);
});

test('out-of-root report, obsolete target binding, narrowed write range and cancelled inspection are refused', async t => {
  const f = await fixture(t), source = await f.create();
  await assert.rejects(source.inspect({ reportPath: path.join(path.dirname(f.root), 'outside-source.json') }));
  await assert.rejects(source.inspect({ binding: { ...binding, planRevision: 'f'.repeat(64) } })); await assert.rejects(source.inspect({ writablePaths: ['src/other.mjs'] }));
  const controller = new AbortController(); controller.abort(); await assert.rejects(source.inspect({ signal: controller.signal }));
});
